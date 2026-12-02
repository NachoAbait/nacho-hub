// "react-dom/server" está bloqueado por Next en la capa server; la variante .browser sí se permite
import { renderToStaticMarkup } from "react-dom/server.browser";
import { supabaseAdmin } from "@/lib/supabase";
import { fetchExchangeRateConfig } from "@/lib/nexios";
import { computeEffectiveRate, isExchangeRateSource } from "@/lib/exchange-rates";
import { CATEGORIES, type Banner, type BannerSnapshot, type Category, type Product } from "@/lib/types";
import { launchBrowser, renderFittedBanner } from "@/lib/designer/render";
import type { Browser } from "playwright-core";
import { BANNER_FETCH_LIMIT, BANNER_SIZE, BANNER_TEMPLATE_VERSION, CategoryBanner, countVariantRows, MAX_VARIANT_ROWS } from "@/components/banners/category";

type SnapshotProduct = BannerSnapshot["products"][number];

/** Todas las categorías comparten la base visual; el template sabe adaptarse a cada una. */
export function hasTemplate(category: Category): boolean {
  return (CATEGORIES as readonly string[]).includes(category);
}

export class DesignerError extends Error {
  constructor(message: string, public status: number = 500) {
    super(message);
  }
}

/** Productos activos de una categoría, en el orden del banner. */
export async function activeProducts(category: Category): Promise<SnapshotProduct[]> {
  const db = supabaseAdmin();
  const { data, error } = await db
    .from("products")
    .select("id, model, capacity, price_usd, hero_image_url, attributes")
    .eq("category", category)
    .eq("is_active", true)
    .order("display_order", { ascending: true })
    .limit(BANNER_FETCH_LIMIT)
    .returns<Pick<Product, "id" | "model" | "capacity" | "price_usd" | "hero_image_url" | "attributes">[]>();
  if (error) throw new DesignerError(`Error leyendo products: ${error.message}`);
  return (data ?? []).map((p) => ({ ...p, price_usd: Number(p.price_usd) }));
}

/**
 * Pesos: la MISMA cotización, proveedor y recargo que ya usa NexiOS para mostrarle el precio en
 * pesos al cliente (Ajustes de la organización), con la misma lógica de fuentes
 * (lib/exchange-rates.ts, portada de resellerapp/src/lib/exchange-rates.ts) — así el banner nunca
 * dice un número distinto al que ve el cliente en el catálogo público.
 *
 * Nunca se inventa un precio en pesos: si no se puede resolver, se devuelve null. Reintenta una
 * vez (las fuentes en vivo tienen blips cortos) antes de rendirse — quien llama a esto
 * (generateBanner) NO publica el banner si queda en null: antes se publicaba igual sin el precio en
 * pesos, y eso es justo lo que Nacho pidió que no pase más.
 */
async function fetchUsdArsRate(): Promise<number | null> {
  try {
    const cfg = await fetchExchangeRateConfig();
    if (!cfg) return null;
    if (cfg.manual != null) return cfg.manual;
    if (!cfg.source || !isExchangeRateSource(cfg.source)) return null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 2000));
      const r = await computeEffectiveRate({
        type: cfg.source,
        provider: cfg.provider,
        markupPct: cfg.markupPct ?? 0,
        manual: cfg.manual,
      });
      if (r.rate != null) return r.rate;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Pipeline completo: productos activos → HTML → PNG → Storage → row en banners.
 * Lo usan el route handler, la server action del dashboard y el agente Designer.
 */
export async function generateBanner(
  category: Category,
  sharedBrowser?: Browser,
  // generateAllBanners pide la cotización UNA vez para las 6 categorías en vez de 6 veces (cada
  // fetch pega contra criptoya/dolarhoy/ambito con reintento propio): eso venía sumando tiempo real
  // y ayudó a que una corrida completa pasara el límite de 120s de la función en Vercel.
  prefetchedUsdArs?: number | null,
): Promise<Banner> {
  if (!hasTemplate(category)) throw new DesignerError(`Categoría desconocida "${category}"`, 400);
  const db = supabaseAdmin();

  const products = await activeProducts(category);
  if (products.length === 0) throw new DesignerError(`No hay productos activos en "${category}"`, 400);

  const usdArs = prefetchedUsdArs !== undefined ? prefetchedUsdArs : await fetchUsdArsRate();
  if (usdArs == null) {
    throw new DesignerError(`No pude obtener la cotización del dólar: no publico el banner de "${category}" sin el precio en pesos`, 502);
  }
  const snapshot: BannerSnapshot = { category, products, template_version: BANNER_TEMPLATE_VERSION };

  // No se fija un número de filas a mano: se prueba de verdad hasta encontrar el máximo que entra
  // sin que ninguna card recorte precios ni fotos (ver renderFittedBanner) — así nunca más vuelve
  // el bug de precios cortados, aunque cambie el CSS del template o el catálogo tenga muchos modelos.
  const buildHtml = (maxRows: number) =>
    "<!doctype html>" + renderToStaticMarkup(<CategoryBanner category={category} products={products} usdArs={usdArs} maxRows={maxRows} />);
  const maxPossibleRows = Math.min(MAX_VARIANT_ROWS, countVariantRows(category, products));
  const { png } = await renderFittedBanner(buildHtml, BANNER_SIZE, maxPossibleRows, sharedBrowser);

  const storagePath = `${category}/${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
  const { error: uploadError } = await db.storage
    .from("banners")
    .upload(storagePath, png, { contentType: "image/png", upsert: false });
  if (uploadError) throw new DesignerError(`Error subiendo a Storage: ${uploadError.message}`);

  const imageUrl = db.storage.from("banners").getPublicUrl(storagePath).data.publicUrl;

  const { data: banner, error: insertError } = await db
    .from("banners")
    .insert({
      category,
      image_url: imageUrl,
      storage_path: storagePath,
      width: BANNER_SIZE.width,
      height: BANNER_SIZE.height,
      snapshot_json: snapshot,
    })
    .select()
    .single<Banner>();

  if (insertError) throw new DesignerError(`Error insertando banner: ${insertError.message}`);
  return banner;
}

export interface GenerateAllResult {
  category: Category;
  ok: boolean;
  banner?: Banner;
  error?: string;
  products: number;
}

/**
 * Genera el banner de cada categoría que tenga productos. Una categoría que falla no frena a las
 * demás. Un solo Chromium para TODA la corrida (no uno por categoría): lanzar y cerrar el browser
 * repetidas veces en el mismo invocation serverless es lo que venía agotando memoria y tirando
 * "Unable to capture screenshot" a partir de la 2ª o 3ª categoría (visto en prod desde el
 * 2026-11-15).
 *
 * Ese mismo Chromium compartido a veces se cae solo a mitad de la corrida (visto en prod el
 * 25-11-2026: "browser has been closed" desde la 2ª categoría en adelante, aunque cada una sola
 * generaba bien por separado). Sin el relanzamiento de abajo, UNA categoría que lo tumbara
 * arrastraba a TODAS las que venían después en la lista.
 */
export async function generateAllBanners(only?: Category[]): Promise<GenerateAllResult[]> {
  const out: GenerateAllResult[] = [];
  const usdArs = await fetchUsdArsRate();
  let browser = await launchBrowser();
  try {
    for (const category of only ?? CATEGORIES) {
      const products = await activeProducts(category);
      if (products.length === 0) {
        out.push({ category, ok: false, error: "sin productos activos", products: 0 });
        continue;
      }
      try {
        const banner = await generateBanner(category, browser, usdArs);
        out.push({ category, ok: true, banner, products: products.length });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!/closed|disconnected/i.test(message)) {
          out.push({ category, ok: false, error: message, products: products.length });
          continue;
        }
        // El browser se cayó: relanzar una vez y reintentar esta misma categoría antes de darla
        // por perdida. Las categorías siguientes usan este browser nuevo.
        await browser.close().catch(() => {});
        browser = await launchBrowser();
        try {
          const banner = await generateBanner(category, browser, usdArs);
          out.push({ category, ok: true, banner, products: products.length });
        } catch (err2) {
          out.push({ category, ok: false, error: err2 instanceof Error ? err2.message : String(err2), products: products.length });
        }
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }
  return out;
}

export function selfOrigin(): string {
  // OJO: VERCEL_URL es la URL propia de ESTE deployment puntual (el hash), y Vercel la protege con
  // su propio gate ("Deployment Protection") aunque sea producción — llamarse a uno mismo por ahí
  // devuelve 401 "Protected deployment" (confirmado en vivo el 30-11-2026). El dominio de
  // producción del proyecto (VERCEL_PROJECT_PRODUCTION_URL, ej. nacho-hub.vercel.app) no tiene esa
  // protección, así que es la que hay que usar para la corrida de todos los días.
  if (process.env.VERCEL_ENV === "production" && process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  }
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return `http://localhost:${process.env.PORT ?? 3000}`;
}

/**
 * Como generateAllBanners, pero cada categoría corre en SU PROPIA invocación serverless (un POST a
 * /api/designer/generate) en vez de las 7 adentro del mismo proceso con un solo Chromium compartido.
 *
 * Por qué hizo falta: con el catálogo creciendo (iPhone ya tiene 15 variantes activas), la búsqueda
 * binaria de filas de renderFittedBanner se repite más veces por categoría, y las 7 categorías
 * seguidas en una sola invocación empezaron a superar el tiempo real de la función en Vercel. Un
 * timeout de la plataforma NO es un error de JS — mata el proceso en seco, nadie llega al catch de
 * runAgent, y la fila de agent_runs queda en "running" para siempre. Se vio empeorando día a día:
 * 7/7 categorías el 28-11, 6/7 el 29-11, 3/7 el 30-11 (2026), siempre la primera en faltar es la que
 * venía después de la última que llegó a tiempo.
 *
 * Separando cada categoría en su propia invocación, una que tarde de más solo se demora a sí misma:
 * no le come tiempo a las demás (corren en paralelo) ni cuelga la corrida entera si una sola falla
 * (Promise.allSettled) — así la fila de agent_runs siempre llega a cerrarse, aunque sea con alguna
 * categoría marcada como error.
 */
export async function generateAllBannersViaHttp(only?: Category[]): Promise<GenerateAllResult[]> {
  const secret = process.env.CRON_SECRET;
  const origin = selfOrigin();
  const categories = only ?? CATEGORIES;

  const settled = await Promise.allSettled(
    categories.map(async (category): Promise<GenerateAllResult> => {
      const products = await activeProducts(category);
      if (products.length === 0) return { category, ok: false, error: "sin productos activos", products: 0 };

      const res = await fetch(`${origin}/api/designer/generate`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(secret ? { authorization: `Bearer ${secret}` } : {}),
        },
        body: JSON.stringify({ category }),
      });
      const body = (await res.json().catch(() => null)) as { ok?: boolean; banner?: Banner; error?: unknown } | null;
      if (!res.ok || !body?.ok || !body.banner) {
        // body.error puede no ser un string (ej. la página de protección de Vercel devuelve
        // {code, message} en vez de nuestro {error: string} — así se vio el 30-11-2026, antes de
        // arreglar selfOrigin()). Nunca lo metemos crudo en un template string ("[object Object]").
        const message = typeof body?.error === "string" ? body.error : body?.error ? JSON.stringify(body.error) : `HTTP ${res.status}`;
        return { category, ok: false, error: message, products: products.length };
      }
      return { category, ok: true, banner: body.banner, products: products.length };
    }),
  );

  return settled.map((r, i) =>
    r.status === "fulfilled"
      ? r.value
      : { category: categories[i], ok: false, error: r.reason instanceof Error ? r.reason.message : String(r.reason), products: 0 },
  );
}

/** Último banner generado de una categoría, o null. */
export async function latestBanner(category: Category): Promise<Banner | null> {
  const { data, error } = await supabaseAdmin()
    .from("banners")
    .select()
    .eq("category", category)
    .order("generated_at", { ascending: false })
    .limit(1)
    .maybeSingle<Banner>();
  if (error) throw new DesignerError(`Error leyendo banners: ${error.message}`);
  return data;
}

/** Último banner de cada categoría. */
export async function latestBanners(): Promise<Partial<Record<Category, Banner>>> {
  const out: Partial<Record<Category, Banner>> = {};
  const { data } = await supabaseAdmin()
    .from("banners")
    .select()
    .order("generated_at", { ascending: false })
    .limit(60)
    .returns<Banner[]>();
  for (const b of data ?? []) if (!out[b.category]) out[b.category] = b;
  return out;
}
