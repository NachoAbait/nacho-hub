import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { askJson } from "@/lib/claude";
import { getSetting, type AgentContext, type AgentModule } from "@/lib/agents/runtime";
import { systemPrompt } from "@/lib/agents/skills";
import { sanitizeWatchItem } from "@/lib/agents/catalog-sanity";
import type { Category } from "@/lib/types";

const ItemSchema = z.object({
  category: z.enum(["iphone", "ipad", "macbook", "watch", "airpods", "samsung", "console", "other"]),
  model: z.string(),
  /** SOLO consolas: "Digital" | "Física". Null para cualquier otra categoría. */
  edition: z.string().nullable(),
  /** Chip/procesador (M5, M5 Pro, A18 Pro…), SIEMPRE separado del modelo. Null si no lo menciona. */
  chip: z.string().nullable(),
  /** Conectividad celular/eSIM (iPad, Apple Watch): producto distinto del WiFi-only. */
  cellular: z.boolean(),
  /** Tamaño de pantalla en pulgadas (solo MacBook/iPad). Null si no aplica o es ambiguo. */
  inches: z.number().nullable(),
  /** Diámetro de caja en mm (SOLO Apple Watch): 38, 40, 41, 42, 44, 45, 46, 49. Null si no aplica. */
  screen_mm: z.number().nullable(),
  capacity: z.string().nullable(),
  /** RAM en GB, solo si el proveedor la menciona por separado del almacenamiento. Null si no. */
  ram_gb: z.number().nullable(),
  color: z.string().nullable(),
  condition: z.enum(["new", "used"]),
  price: z.number(),
  currency: z.enum(["USD", "ARS"]),
  /** "unit" si el proveedor publicó precio unitario explícito; "bulk_min" si solo había escalones por cantidad. */
  pricing_basis: z.enum(["unit", "bulk_min"]),
  /** Cantidad del escalón usado cuando pricing_basis es bulk_min (x3 → 3). */
  bulk_qty: z.number().nullable(),
  /** La línea original del mensaje de la que salió el ítem. */
  raw_line: z.string(),
  confidence: z.number(),
  note: z.string().nullable(),
});

const ParseSchema = z.object({
  supplier_name: z.string().nullable(),
  list_date: z.string().nullable(),
  items: z.array(ItemSchema),
  skipped: z.array(z.string()),
});

export type ParsedList = z.infer<typeof ParseSchema>;
export type ParsedItem = z.infer<typeof ItemSchema>;

interface SupplierMessage {
  id: string;
  source: string;
  sender: string | null;
  sender_name: string | null;
  received_at: string;
  body: string;
  supplier_id: string | null;
}

export interface SupplierRules {
  unit_discount_usd?: number;
  bulk_pricing?: string;
  notes?: string;
  examples?: { line: string; listed_unit_price: number; model: string; capacity: string | null; at: string }[];
}

interface SupplierRow {
  id: string;
  phone: string;
  name: string | null;
  rules: SupplierRules;
}

function supplierPrompt(supplier: SupplierRow | null): string {
  if (!supplier) return "";
  const r = supplier.rules ?? {};
  const lines: string[] = [`\nProveedor: ${supplier.name ?? supplier.phone}.`];
  if (r.bulk_pricing) lines.push(`Cómo publica por cantidad: ${r.bulk_pricing}.`);
  if (r.notes) lines.push(`Notas de Nacho sobre este proveedor: ${r.notes}`);
  if (r.unit_discount_usd) lines.push(`(El sistema le va a restar US$ ${r.unit_discount_usd} a cada precio unitario después: vos devolvé el precio tal como está publicado.)`);
  if (r.examples?.length) {
    lines.push("Correcciones anteriores de Nacho con este proveedor (aprendé de ellas):");
    for (const e of r.examples) lines.push(`- Línea "${e.line}" → ${e.model}${e.capacity ? " " + e.capacity : ""}: el precio unitario correcto publicado era US$ ${e.listed_unit_price}.`);
  }
  return lines.join("\n") + "\n";
}

/** Catálogo actual, solo como referencia para que el modelo reconozca nombres de productos (no se compara acá). */
async function catalogNames(db: SupabaseClient): Promise<string> {
  const { data } = await db.from("products").select("category, model, capacity").eq("is_active", true);
  return (data ?? []).map((p) => `${p.category} | ${p.model} | ${p.capacity ?? "-"}`).join("\n");
}

/** "Lo que ya aprendimos": correcciones de Nacho sobre modelos concretos, en lenguaje llano, que se
 * suman al prompt de todos los proveedores. Vive en hub_settings.model_hints, así que un hallazgo
 * nuevo (como "el MacBook NEO es siempre A18 Pro") se aprende con una fila en la base, sin deploy. */
function modelHintsBlock(hints: string[]): string {
  if (!hints.length) return "";
  return `\n\nLo que ya aprendimos de correcciones anteriores (aplicalo siempre, no son del catálogo):\n${hints.map((h) => `- ${h}`).join("\n")}`;
}

export async function parseSupplierMessage(
  ctx: AgentContext,
  msg: SupplierMessage,
  catalogSummary: string,
  supplier: SupplierRow | null,
  modelHints: string[],
): Promise<ParsedList> {
  return askJson({
    agent: "price-reader",
    role: "parser",
    system: systemPrompt("price-reader"),
    prompt: `Catálogo actual, para reconocer nombres (categoría | modelo | capacidad):\n${catalogSummary}\n${supplierPrompt(supplier)}${modelHintsBlock(modelHints)}\n` +
      `Mensaje recibido el ${msg.received_at} de ${msg.sender_name ?? msg.sender ?? "desconocido"}:\n\n"""\n${msg.body}\n"""\n\n` +
      `Extraé todos los ítems con precio.`,
    schema: ParseSchema,
    usage: ctx.usage,
    // Con muchos ítems en un solo mensaje (lista completa de un proveedor, 40-50+ productos), el
    // effort por defecto ("low") empezó a aflojar reglas nuevas y finas (separar pulgadas del
    // modelo, la excepción del iPad A16): a "medium" las sigue mejor sin perder mucha velocidad.
    effort: "medium",
    // Listas largas (muchos modelos, formato con emojis) necesitan más lugar: con 6000 se cortaba
    // a mitad del JSON en catálogos grandes (Kondor) y la respuesta quedaba inválida por completo.
    // Al sumar chip/inches/ram_gb y subir a effort "medium" volvió a pasar con 16000 (Kondor otra vez).
    maxTokens: 24000,
  });
}

function todayArt(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date());
}

/**
 * Price Reader (Lucas): SOLO lee las listas de proveedores y guarda lo que cada uno cotiza hoy.
 * No toca precios ni la app — compara y decide el Price Analyst (Martín) a las 11, cuando ya
 * llegaron las listas de todos los proveedores del día.
 */
export const priceReader: AgentModule = {
  id: "price-reader",
  contexts: ["BNB"],
  requiredEnv: ["ANTHROPIC_API_KEY"],
  async run(ctx) {
    const since = new Date(Date.now() - 3 * 86400_000).toISOString();
    const { data: messages, error } = await ctx.db
      .from("supplier_messages")
      .select("id, source, sender, sender_name, received_at, body, supplier_id")
      .is("parsed_at", null)
      .gte("received_at", since)
      .order("received_at", { ascending: true })
      .limit(20)
      .returns<SupplierMessage[]>();
    if (error) throw new Error(`supplier_messages: ${error.message}`);

    if (!messages?.length) {
      const today0 = todayArt();
      const { count: todayTotal0 } = await ctx.db
        .from("price_quotes")
        .select("id", { count: "exact", head: true })
        .eq("quote_date", today0);
      const already = todayTotal0 ?? 0;
      return {
        markdown: `# Listas de proveedores\n\nNo llegaron listas nuevas en los últimos 3 días.` +
          (already ? ` Ya tengo ${already} cotizaciones guardadas hoy de corridas anteriores.` : "") +
          `\n\nPara que lleguen solas, el puente de WhatsApp tiene que estar corriendo en la Mac (carpeta bridge/whatsapp). ` +
          `También podés pegar una lista a mano desde mi panel.\n\n## Para hoy\n- Nada nuevo que leer.`,
        summary: already ? `en espera, ${already} cotizaciones guardadas hoy en total` : "en espera, sin listas nuevas",
        data: { messages: 0, quotes: 0, quotes_today_total: already },
      };
    }

    const catalogSummary = await catalogNames(ctx.db);
    const modelHints = await getSetting<string[]>(ctx.db, "model_hints", []);
    const today = todayArt();

    const supplierCache = new Map<string, SupplierRow | null>();
    async function supplierOf(id: string | null): Promise<SupplierRow | null> {
      if (!id) return null;
      if (!supplierCache.has(id)) {
        const { data } = await ctx.db.from("suppliers").select("id, phone, name, rules").eq("id", id).maybeSingle<SupplierRow>();
        supplierCache.set(id, data ?? null);
      }
      return supplierCache.get(id) ?? null;
    }

    // Un mensaje por proveedor, cada uno independiente: en paralelo para no sumar sus tiempos
    // (con varios proveedores en la misma corrida, secuencial se acercaba al límite de 60s de la función).
    interface MsgResult { supplierLabel: string; items: number; skipped: number; quotes: number }
    const results = await Promise.all(
      messages.map(async (msg): Promise<MsgResult> => {
        const supplier = await supplierOf(msg.supplier_id);
        const supplierLabel = supplier?.name ?? supplier?.phone ?? msg.sender_name ?? "proveedor sin identificar";
        let parsed: ParsedList;
        try {
          parsed = await parseSupplierMessage(ctx, msg, catalogSummary, supplier, modelHints);
        } catch (err) {
          ctx.log(`no pude parsear ${msg.id}: ${err instanceof Error ? err.message : err}`);
          await ctx.db.from("supplier_messages").update({ parsed_at: new Date().toISOString(), parse_json: { error: String(err) }, run_id: ctx.runId }).eq("id", msg.id);
          return { supplierLabel, items: 0, skipped: 0, quotes: 0 };
        }
        await ctx.db.from("supplier_messages").update({ parsed_at: new Date().toISOString(), parse_json: parsed, run_id: ctx.runId }).eq("id", msg.id);
        const discount = Number(supplier?.rules?.unit_discount_usd ?? 0) || 0;

        const rows: Record<string, unknown>[] = [];
        const usedRows: Record<string, unknown>[] = [];
        for (const item of parsed.items) {
          // Usados: van a su propia tabla (referencia para canjes). No tocan price_quotes, así que el
          // flujo de precios nuevos (Martín, Bruno, Delfina) sigue exactamente igual.
          if (item.condition === "used" && item.category !== "other" && item.currency === "USD" && item.confidence >= 0.6) {
            // Mismo chequeo que las cotizaciones nuevas (ver más abajo): acá es solo prolijidad del
            // nombre para la tabla de referencia, no afecta ningún matcheo.
            const usedModel = item.category === "watch" ? sanitizeWatchItem({ model: item.model, cellular: item.cellular, screen_mm: item.screen_mm }).model : item.model;
            usedRows.push({
              message_id: msg.id,
              supplier_id: msg.supplier_id,
              category: item.category,
              model: usedModel,
              capacity: item.capacity,
              price_usd: Math.round(item.price),
              confidence: item.confidence,
              raw_line: item.raw_line,
              note: item.note,
              quote_date: today,
            });
            continue;
          }
          if (item.category === "other" || item.currency !== "USD" || item.condition !== "new" || item.confidence < 0.6) continue;
          const listed = Math.round(item.price);
          const cost = Math.max(0, listed - discount);
          // Chequeo propio antes de guardar (ver lib/agents/catalog-sanity.ts): para Apple Watch, si
          // lo que extrajo el modelo contradice sus propios campos separados (Cell/diámetro/material
          // pegados al nombre), se corrige acá — nunca llega así a Martín ni a Bruno.
          let model = item.model;
          let cellular = item.cellular;
          let screenMm = item.screen_mm;
          if (item.category === "watch") {
            const sane = sanitizeWatchItem({ model, cellular, screen_mm: screenMm });
            model = sane.model;
            cellular = sane.cellular;
            screenMm = sane.screen_mm;
            for (const w of sane.warnings) ctx.log(`[chequeo] ${w}`);
          }
          rows.push({
            message_id: msg.id,
            supplier_id: msg.supplier_id,
            category: item.category as Category,
            model,
            edition: item.edition,
            chip: item.chip,
            cellular,
            inches: item.inches,
            screen_mm: screenMm,
            capacity: item.capacity,
            ram_gb: item.ram_gb,
            cost_usd: cost,
            original_price_usd: listed,
            pricing_basis: item.pricing_basis,
            bulk_qty: item.pricing_basis === "bulk_min" ? item.bulk_qty : null,
            confidence: item.confidence,
            raw_line: item.raw_line,
            quote_date: today,
          });
        }
        let inserted = rows.length;
        if (rows.length) {
          const { error } = await ctx.db.from("price_quotes").insert(rows);
          if (error) {
            ctx.log(`no pude guardar ${rows.length} cotizaciones de ${supplierLabel}: ${error.message}`);
            inserted = 0;
          }
        }
        // Un error acá (p. ej. la tabla todavía no migrada) nunca debe frenar el guardado de los precios nuevos.
        if (usedRows.length) {
          const { error: usedErr } = await ctx.db.from("used_quotes").insert(usedRows);
          if (usedErr) ctx.log(`no pude guardar ${usedRows.length} cotizaciones de usados de ${supplierLabel}: ${usedErr.message}`);
        }
        return { supplierLabel, items: parsed.items.length, skipped: parsed.skipped.length, quotes: inserted };
      }),
    );

    const bySupplier = new Map<string, { name: string; items: number; skipped: number }>();
    let itemsTotal = 0;
    let quotesTotal = 0;
    for (const r of results) {
      itemsTotal += r.items;
      quotesTotal += r.quotes;
      const stat = bySupplier.get(r.supplierLabel) ?? { name: r.supplierLabel, items: 0, skipped: 0 };
      stat.items += r.quotes;
      stat.skipped += r.skipped;
      bySupplier.set(r.supplierLabel, stat);
    }

    // Si corrí más de una vez hoy (listas que llegan en tandas), "quotesTotal" es solo lo nuevo de esta
    // corrida. El total acumulado del día es lo que Martín compara después, así que lo reporto explícito
    // para que Ernesto (Chief of Staff) no marque como discrepancia dos números que miden cosas distintas.
    const { count: todayTotal } = await ctx.db
      .from("price_quotes")
      .select("id", { count: "exact", head: true })
      .eq("quote_date", today);
    const total = todayTotal ?? quotesTotal;

    const lines: string[] = ["# Listas de proveedores", ""];
    lines.push(
      `Hoy en total hay **${total} cotizaciones** guardadas para comparar` +
        (total !== quotesTotal ? ` (esta corrida sumó ${quotesTotal} nuevas, de ${itemsTotal} ítems en ${messages.length} ${messages.length === 1 ? "lista" : "listas"}).` : `, de ${itemsTotal} ítems en ${messages.length} ${messages.length === 1 ? "lista" : "listas"}.`),
    );
    lines.push("", "## Esta corrida, por proveedor");
    for (const s of bySupplier.values()) lines.push(`- **${s.name}**: ${s.items} cotizaciones${s.skipped ? `, ${s.skipped} líneas que no entendí` : ""}`);
    lines.push("", "## Para hoy");
    lines.push("- Todavía no toqué ningún precio: eso lo hace Martín (Price Analyst) a las 11, cuando compara estas cotizaciones entre todos los proveedores del día y elige la más barata de cada producto.");

    return {
      markdown: lines.join("\n"),
      summary: `${total} cotizaciones guardadas hoy en total${total !== quotesTotal ? ` (+${quotesTotal} esta corrida)` : ""}`,
      data: { messages: messages.length, items: itemsTotal, quotes: quotesTotal, quotes_today_total: total, by_supplier: [...bySupplier.values()] },
    };
  },
};
