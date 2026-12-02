import { launchBrowser } from "@/lib/designer/render";
import { supabaseAdmin } from "@/lib/supabase";

/** Un anuncio candidato, ya con su captura subida a Storage. */
export interface ScoutCandidate {
  libraryId: string;
  advertiser: string;
  /** ISO yyyy-mm-dd, o null si no se pudo leer "En circulación desde...". */
  startDate: string | null;
  /** Días corriendo sin parar: la señal de que el anuncio funciona. null si no hay startDate. */
  daysActive: number | null;
  hasVideo: boolean;
  bodyText: string;
  screenshotUrl: string;
  query: string;
}

const MESES: Record<string, string> = {
  ene: "01", feb: "02", mar: "03", abr: "04", may: "05", jun: "06",
  jul: "07", ago: "08", sep: "09", oct: "10", nov: "11", dic: "12",
};

/** "En circulación desde el 15 abr 2025" (UI en español, country=AR) → "2025-04-15". */
function parseStartDate(text: string): string | null {
  const m = text.match(/En circulaci[oó]n desde el (\d{1,2}) ([a-zA-Zé]{3,4}) (\d{4})/i);
  if (!m) return null;
  const mon = MESES[m[2].toLowerCase().slice(0, 3)];
  if (!mon) return null;
  return `${m[3]}-${mon}-${m[1].padStart(2, "0")}`;
}

function daysSince(iso: string): number {
  return Math.max(0, Math.round((Date.now() - new Date(`${iso}T00:00:00Z`).getTime()) / 86_400_000));
}

function cleanLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.replace(/​/g, "").trim())
    .filter(Boolean);
}

/** El nombre del anunciante y un extracto del copy, a partir del texto plano de la card. */
function extractCopy(text: string): { advertiser: string; bodyText: string } {
  const lines = cleanLines(text);
  const verDetallesIdx = lines.findIndex((l) => l.startsWith("Ver detalles"));
  const advertiser = verDetallesIdx >= 0 ? lines[verDetallesIdx + 1] ?? "Anunciante desconocido" : "Anunciante desconocido";
  // Salteamos "Publicidad" (línea fija debajo del anunciante) y nos quedamos con las líneas de copy.
  const bodyText = verDetallesIdx >= 0 ? lines.slice(verDetallesIdx + 3, verDetallesIdx + 10).join(" ").slice(0, 500) : "";
  return { advertiser, bodyText };
}

/**
 * Busca `query` en la Biblioteca de Anuncios de Meta (pública, sin login) para `country`, ordena
 * las cards por días en circulación (la señal de que un anuncio funciona: nadie paga por algo que
 * no vende) y devuelve las `topPerQuery` más longevas CON captura ya subida a Storage.
 *
 * Dos pasadas a propósito: la primera lee el texto de TODAS las cards cargadas (barato, un solo
 * page.evaluate), así elegimos cuáles vale la pena capturar ANTES de sacarles screenshot — sacar
 * foto y subirla a Storage de las ~40-70 cards que carga el scroll sería 10x más lento y caro por
 * nada, cuando al final solo nos quedamos con un puñado.
 */
export async function scrapeAdLibrary(
  query: string,
  opts: { country?: string; topPerQuery?: number } = {},
): Promise<ScoutCandidate[]> {
  const country = opts.country ?? "AR";
  const topPerQuery = opts.topPerQuery ?? 3;

  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 1400 }, locale: "es-AR" });
    const url =
      `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=${country}` +
      `&q=${encodeURIComponent(query)}&search_type=keyword_unordered&media_type=all`;
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(3000);
    for (let i = 0; i < 3; i++) {
      await page.mouse.wheel(0, 3000);
      await page.waitForTimeout(1200);
    }

    // Tagea el ancestro mínimo que contiene UNA sola ocurrencia de "Identificador de la
    // biblioteca": esa es la card completa de un anuncio (robusto a que Facebook cambie nombres
    // de clase, que son generados y no sirven como selector).
    await page.evaluate(() => {
      const MARK = "Identificador de la biblioteca";
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const leafEls = new Set<Element>();
      let n: Node | null;
      while ((n = walker.nextNode())) {
        if (n.textContent?.includes(MARK) && n.parentElement) leafEls.add(n.parentElement);
      }
      const occurrences = (el: Element) => ((el as HTMLElement).innerText.match(new RegExp(MARK, "g")) || []).length;
      let idx = 0;
      const seen = new Set<Element>();
      for (const leaf of leafEls) {
        let el: Element = leaf;
        while (el.parentElement && occurrences(el.parentElement) === 1) el = el.parentElement;
        if (seen.has(el)) continue;
        seen.add(el);
        el.setAttribute("data-adscout-idx", String(idx));
        idx++;
      }
    });

    const extracted = await page.evaluate(() =>
      Array.from(document.querySelectorAll("[data-adscout-idx]")).map((el) => ({
        idx: Number(el.getAttribute("data-adscout-idx")),
        text: (el as HTMLElement).innerText,
        hasVideo: !!el.querySelector("video"),
      })),
    );

    const parsed = extracted
      .map((c) => {
        const idMatch = c.text.match(/Identificador de la biblioteca:\s*(\d+)/);
        if (!idMatch) return null;
        const startDate = parseStartDate(c.text);
        const { advertiser, bodyText } = extractCopy(c.text);
        return {
          idx: c.idx,
          libraryId: idMatch[1],
          advertiser,
          bodyText,
          hasVideo: c.hasVideo,
          startDate,
          daysActive: startDate ? daysSince(startDate) : null,
        };
      })
      .filter((c): c is NonNullable<typeof c> => c !== null && c.daysActive !== null)
      .sort((a, b) => (b.daysActive ?? 0) - (a.daysActive ?? 0))
      .slice(0, topPerQuery);

    const db = supabaseAdmin();
    const results: ScoutCandidate[] = [];
    for (const c of parsed) {
      try {
        const png = await page.locator(`[data-adscout-idx="${c.idx}"]`).screenshot({ type: "png", timeout: 10_000 });
        const path = `${query.replace(/[^a-z0-9]+/gi, "-")}/${c.libraryId}.png`;
        const { error } = await db.storage.from("ads-scout").upload(path, png, { contentType: "image/png", upsert: true });
        if (error) throw new Error(error.message);
        const screenshotUrl = db.storage.from("ads-scout").getPublicUrl(path).data.publicUrl;
        results.push({
          libraryId: c.libraryId,
          advertiser: c.advertiser,
          startDate: c.startDate,
          daysActive: c.daysActive,
          hasVideo: c.hasVideo,
          bodyText: c.bodyText,
          screenshotUrl,
          query,
        });
      } catch {
        // Una card que no se pudo capturar/subir no frena a las demás.
        continue;
      }
    }
    return results;
  } finally {
    await browser.close();
  }
}
