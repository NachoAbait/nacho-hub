import type { SupabaseClient } from "@supabase/supabase-js";
import { averageMargin, entryKey } from "@/lib/agents/catalog-match";
import { CATEGORY_TO_DEVICE, catalogModelText, DEVICE_TO_CATEGORY, fetchCatalog, nexios, NEXIOS_ORG_ID, type NexiosCatalogRow } from "@/lib/nexios";
import { isCategory, type Category } from "@/lib/types";

export interface NewModelInput {
  id: string;
  category: Category;
  model: string;
  capacity: string | null;
  chip: string | null;
  cellular: boolean;
  inches: number | null;
  screen_mm: number | null;
  edition: string | null;
  ram_gb: number | null;
  detected_cost_usd: number;
}

export type CreateCatalogResult =
  | { ok: true; nexiosId: string; category: Category; model: string; cost: number; margin: number; price: number }
  | { ok: false; error: string };

/**
 * Atributos de NexiOS para un modelo nuevo, cuando no hay ninguna fila hermana de la que copiarlos.
 * NexiOS NUNCA guarda esto en el nombre: el diámetro de Apple Watch va en attributes.screen
 * ("40mm"), el chip y las pulgadas de iPad/MacBook en attributes.chip/screen, y la conectividad
 * celular (+Cell) en attributes.connectivity — "GPS"/"GPS + Cellular" para Watch, "WiFi"/"WiFi +
 * Cellular" para iPad.
 */
function buildAttributes(
  device: string,
  u: Pick<NewModelInput, "chip" | "cellular" | "inches" | "screen_mm" | "ram_gb" | "edition">,
): NexiosCatalogRow["attributes"] {
  const attrs: NonNullable<NexiosCatalogRow["attributes"]> = {};
  if (device === "apple_watch") {
    if (u.screen_mm) attrs.screen = `${u.screen_mm}mm`;
    attrs.connectivity = u.cellular ? "GPS + Cellular" : "GPS";
  } else if (device === "ipad" || device === "macbook") {
    if (u.chip) attrs.chip = u.chip;
    if (u.inches) attrs.screen = `${u.inches}"`;
    if (u.ram_gb) attrs.ram = `${u.ram_gb}GB`;
    if (device === "ipad" && u.cellular) attrs.connectivity = "WiFi + Cellular";
  } else if (device === "console") {
    if (u.edition) attrs.edition = u.edition;
  }
  return Object.keys(attrs).length ? attrs : null;
}

/**
 * Da de alta en NexiOS un modelo que un proveedor cotizó y que no matcheaba con nada del catálogo:
 * costo + margen promedio de la categoría = precio, visible desde que se crea (Nacho pidió que
 * crear/visibilizar sea automático, no manual — 02-12-2026). Usado tanto por el botón "Crear" del
 * panel de Bruno (createCatalogProduct, app/actions.ts) como por el propio agente cuando corre solo.
 *
 * Si ya hay otra fila del mismo modelo (misma familia, ignorando la capacidad — ej. "18 Pro" 256GB
 * y 512GB ya cargados, esto es el 1TB), usa el MISMO texto y atributos que esa fila en vez del texto
 * suelto que armó Lucas/Martín: si no, NexiOS guarda "iPhone 18 Pro" para el nuevo y "18 Pro" para
 * los viejos, y quedan como dos productos distintos en vez de variantes del mismo.
 */
export async function createCatalogRow(db: SupabaseClient, u: NewModelInput): Promise<CreateCatalogResult> {
  if (!isCategory(u.category)) return { ok: false, error: "Categoría inválida" };
  const nx = nexios();
  if (!nx) return { ok: false, error: "Falta la conexión con NexiOS" };

  const device = CATEGORY_TO_DEVICE[u.category];
  // onlyVisible: false — el "sibling" de la misma familia puede estar oculto hoy por falta de
  // cotización; si no lo vemos, se crea un producto duplicado en vez de reusar su texto.
  const catalog = (await fetchCatalog({ onlyVisible: false })) ?? [];
  const margin = averageMargin(catalog, u.category) ?? 0;
  const cost = Number(u.detected_cost_usd);
  const price = cost + margin;

  const familyKey = entryKey(u.category, u.model, null, u.chip, u.inches, u.cellular, u.screen_mm, u.edition);
  const sibling = catalog.find(
    (r) => DEVICE_TO_CATEGORY[r.device_type] === u.category && entryKey(u.category, catalogModelText(r), null) === familyKey,
  );
  const model = sibling?.model ?? u.model;
  const attributes = sibling?.attributes ?? buildAttributes(device, u);

  const { data: row, error } = await nx
    .from("price_catalog")
    .insert({
      organization_id: NEXIOS_ORG_ID, device_type: device, model, capacity: u.capacity, attributes,
      condition: "new_sealed", cost_usd: cost, margin_usd: margin, price_usd: price,
      is_active: true, public_visible: true,
    })
    .select("id")
    .single<{ id: string }>();
  if (error || !row) return { ok: false, error: `No pude crear en NexiOS: ${error?.message}` };

  await db
    .from("price_updates")
    .update({ nexios_catalog_id: row.id, status: "applied", review_status: "confirmed", new_price_usd: price, applied_at: new Date().toISOString() })
    .eq("id", u.id);

  return { ok: true, nexiosId: row.id, category: u.category, model, cost, margin, price };
}
