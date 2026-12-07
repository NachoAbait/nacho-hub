import { z } from "zod";
import type { AgentModule } from "@/lib/agents/runtime";
import { askJson } from "@/lib/claude";
import { systemPrompt } from "@/lib/agents/skills";
import { CATEGORY_LABEL, type Banner } from "@/lib/types";
import { fetchPreOwnedUnits } from "@/lib/nexios";

const AGROSCAN_FEATURES = [
  "carga de pesadas y sanidad por WhatsApp, sin planillas",
  "pesar con el bastón de caravanas electrónicas aunque no haya señal en el campo",
  "sanidad y servicios (natural e IATF) registrados en el momento, no a la noche de memoria",
  "control de la tropa desde el celular, sin depender de la computadora de la oficina",
];

const VariantSchema = z.object({ label: z.enum(["corta", "completa"]), text: z.string(), hashtags: z.array(z.string()) });
const CaptionSetSchema = z.object({
  /** Solo BNB: a qué eje pertenece (sellados/usados/promociones, 04-12-2026, ampliado 06-12-2026). AgroScan no lo usa. */
  bucket: z.enum(["sellados", "usados", "promociones"]).optional(),
  title: z.string(),
  variants: z.array(VariantSchema).length(2),
});
const CaptionsSchema = z.object({ sets: z.array(CaptionSetSchema) });
export type CaptionSet = z.infer<typeof CaptionSetSchema>;

function toMarkdown(sets: CaptionSet[]): string {
  return sets
    .map((s) => `## ${s.bucket ? `[${s.bucket}] ` : ""}${s.title}\n\n` + s.variants.map((v) => `### ${v.label}\n\n${v.text}\n\n${v.hashtags.map((h) => `#${h}`).join(" ")}`).join("\n\n"))
    .join("\n\n---\n\n");
}

/** Mismo resumen de usados que arma Agustina (content-creator.ts) — acá también hace falta grounding
 *  real para no inventar batería ni precio en el caption de "usados". */
async function usadosDisponiblesHoy(): Promise<string | null> {
  const unidades = await fetchPreOwnedUnits();
  if (!unidades || unidades.length === 0) return null;
  const lineas = unidades
    .slice(0, 12)
    .map((u) => `  - ${u.device_type} ${u.model}${u.capacity ? ` ${u.capacity}` : ""}${u.color ? `, ${u.color}` : ""}: US$ ${u.price_usd}${u.battery_pct != null ? `, batería ${u.battery_pct}%` : ""}`);
  return `${unidades.length} usados disponibles hoy (muestra):\n${lineas.join("\n")}`;
}

/**
 * Copy Writer (Facundo): escribe captions con los datos reales del día.
 * Para BNB usa las historias que ya armó Nico hoy (snapshot_json tiene modelo y precio exactos).
 * Para AgroScan, que todavía no cobra ni tiene catálogo, rota entre funcionalidades reales ya en producción.
 * Devuelve JSON estructurado para que el panel muestre cada caption como una tarjeta con botón de copiar.
 */
export const copyWriter: AgentModule = {
  id: "copy-writer",
  contexts: ["BNB", "AgroScan"],
  requiredEnv: ["ANTHROPIC_API_KEY"],
  async run(ctx) {
    if (ctx.context === "AgroScan") {
      const dayIndex = new Date(`${ctx.today}T12:00:00-03:00`).getDate() % AGROSCAN_FEATURES.length;
      const feature = AGROSCAN_FEATURES[dayIndex];
      const prompt =
        `Contexto: AgroScan. Hoy es ${ctx.today}.\n\n` +
        `No hay catálogo ni precios para publicar (AgroScan todavía no cobra). ` +
        `Escribí captions sobre esta funcionalidad real, ya en producción: "${feature}".\n\n` +
        `Un solo set de captions (title: el nombre corto de la funcionalidad), con las dos variantes (corta y completa) ` +
        `para Instagram, pensadas para un productor de la zona de Dolores.`;
      const result = await askJson({
        agent: "copy-writer",
        role: "analyst",
        system: systemPrompt("copy-writer"),
        prompt,
        schema: CaptionsSchema,
        usage: ctx.usage,
        maxTokens: 1200,
      });
      return {
        markdown: toMarkdown(result.sets),
        summary: `captions sobre "${feature.slice(0, 40)}…"`,
        data: { feature, sets: result.sets },
      };
    }

    const since = `${ctx.today}T00:00:00-03:00`;
    const { data: banners } = await ctx.db
      .from("banners")
      .select("category, generated_at, snapshot_json")
      .gte("generated_at", since)
      .order("generated_at", { ascending: false })
      .returns<Pick<Banner, "category" | "generated_at" | "snapshot_json">[]>();

    const seenCategory = new Set<string>();
    const todays = (banners ?? []).filter((b) => (seenCategory.has(b.category) ? false : (seenCategory.add(b.category), true)));
    const usados = await usadosDisponiblesHoy();

    // El precio de la historia queda congelado en snapshot_json al momento en que Nico la armó. Si
    // un proveedor recotiza más tarde ese mismo día (o Nico la regeneró a mano por otro motivo) y
    // Facundo corre después con el precio viejo, el caption sale con un precio que el catálogo ya no
    // tiene — se re-chequea acá contra products antes de escribir una sola palabra.
    const allIds = todays.flatMap((b) => b.snapshot_json.products.map((p) => p.id));
    const livePriceById = new Map<string, number>();
    if (allIds.length) {
      const { data: live } = await ctx.db.from("products").select("id, price_usd").in("id", allIds);
      for (const p of live ?? []) if (p.price_usd != null) livePriceById.set(p.id, Number(p.price_usd));
    }

    // Le paso el detalle completo como dato real (para que no invente ni se equivoque de precio si
    // elige mencionar uno), pero el prompt le pide explícitamente que NO lo recite entero: ver regla
    // 6 del playbook — con 6-10 modelos por categoría, pedirle un caption y darle la lista completa
    // sin esa aclaración solo le deja dos salidas (un resumen de rango o repetir la lista), que es
    // justo lo que Nacho reportó como inútil el 03-12-2026.
    const productsText = todays
      .map((b) => {
        const prices = b.snapshot_json.products.map((p) => livePriceById.get(p.id) ?? p.price_usd);
        const min = Math.min(...prices);
        const lines = b.snapshot_json.products.map((p) => {
          const price = livePriceById.get(p.id) ?? p.price_usd;
          return `  - ${p.model}${p.capacity ? ` ${p.capacity}` : ""}: US$ ${price}`;
        });
        return `### ${CATEGORY_LABEL[b.category]} (precio más bajo: US$ ${min})\n${lines.join("\n")}`;
      })
      .join("\n\n");

    const prompt =
      `Contexto: BNB. Hoy es ${ctx.today}.\n\n` +
      (todays.length
        ? `Estas son las historias de SELLADOS que Nico ya armó hoy. Te paso el detalle completo de cada una (productos y ` +
          `precios exactos) solo como dato real para que no inventes ni mencionés un precio equivocado si elegís nombrar uno:\n\n${productsText}\n\n` +
          `Escribí un set de captions por categoría con historia nueva (bucket: "sellados", title: el nombre de la ` +
          `categoría), cada uno con las dos variantes (corta y completa). La imagen de la historia ya muestra cada modelo ` +
          `con su precio: el caption NO repite esa lista (regla 6 del playbook). Como mucho mencioná el precio más bajo de ` +
          `la categoría como ancla, o destacá un modelo puntual. Usá solo estos precios, no inventes ninguno.\n\n`
        : `Hoy no hay historias de sellados nuevas (Nico no corrió o no tiene productos activos): no escribas ningún set de "sellados".\n\n`) +
      (usados
        ? `Stock de USADOS disponible hoy (dato real, no inventes nada que no esté acá):\n\n${usados}\n\n` +
          `Escribí UN set de captions para usados (bucket: "usados", title: ej. "Usados disponibles hoy"), con las dos ` +
          `variantes. El ángulo es confianza (revisado, garantía, batería real), no catálogo de precios: no listes cada ` +
          `unidad, como mucho mencioná una puntual o el precio más bajo como ancla.`
        : `No hay usados disponibles hoy: no escribas ningún set de "usados".`) +
      `\n\nEscribí SIEMPRE, además, UN set de captions para promociones (bucket: "promociones", title: ej. "Plan Canje" o ` +
      `"Financiá tu equipo en cuotas"), sobre mecanismos reales y permanentes de BNB: Plan Canje (entregás tu usado como ` +
      `parte de pago) y financiación en cuotas. Nunca inventes un descuento puntual, un porcentaje ni una fecha límite que ` +
      `no te hayan confirmado — es contenido de "esta opción siempre existe", no de oferta relámpago.`;

    const result = await askJson({
      agent: "copy-writer",
      role: "analyst",
      system: systemPrompt("copy-writer"),
      prompt,
      schema: CaptionsSchema,
      usage: ctx.usage,
      // Con 7 categorías de sellados + 1 de usados + 1 de promociones (lo normal hoy) esto es 1
      // título + 2 variantes + hashtags por cada una — 2500 se quedaba corto con 7 categorías solas
      // (probado el 03-12-2026); sumar usados y promociones pide un poco más de margen.
      maxTokens: 5500,
    });

    const sellados = result.sets.filter((s) => s.bucket !== "usados" && s.bucket !== "promociones").length;
    const usadosSets = result.sets.filter((s) => s.bucket === "usados").length;
    const promoSets = result.sets.filter((s) => s.bucket === "promociones").length;

    return {
      markdown: toMarkdown(result.sets),
      summary: `captions: ${sellados} ${sellados === 1 ? "categoría" : "categorías"} de sellados${usadosSets ? " + usados" : ""}${promoSets ? " + promociones" : ""}`,
      data: { categories: todays.map((b) => b.category), sets: result.sets },
    };
  },
};
