import { z } from "zod";
import type { AgentModule } from "@/lib/agents/runtime";
import { reportsToday, latestReport } from "@/lib/agents/runtime";
import { askJson } from "@/lib/claude";
import { systemPrompt } from "@/lib/agents/skills";
import { AGENTS } from "@/lib/agents";
import { fetchPreOwnedUnits } from "@/lib/nexios";

const IdeaSchema = z.object({
  /** Solo BNB: a qué eje pertenece (sellados/usados/oficina/promociones, 06-12-2026). AgroScan no lo usa todavía. */
  bucket: z.enum(["sellados", "usados", "oficina", "promociones"]).optional(),
  format: z.string(),
  hook: z.string(),
  steps: z.array(z.string()).length(3),
  cta: z.string(),
  needs: z.string(),
});
const IdeasSchema = z.object({ context: z.string(), ideas: z.array(IdeaSchema) });

/** Resumen corto del stock de usados de HOY, para que la idea de "usados" tenga datos reales y no
 *  invente batería ni precio. Null si no hay nada disponible o si no hay conexión con NexiOS. */
async function usadosDisponiblesHoy(): Promise<string | null> {
  const unidades = await fetchPreOwnedUnits();
  if (!unidades || unidades.length === 0) return null;
  const lineas = unidades
    .slice(0, 12)
    .map((u) => `  - ${u.device_type} ${u.model}${u.capacity ? ` ${u.capacity}` : ""}${u.color ? `, ${u.color}` : ""}: US$ ${u.price_usd}${u.battery_pct != null ? `, batería ${u.battery_pct}%` : ""}`);
  return `${unidades.length} usados disponibles hoy (muestra):\n${lineas.join("\n")}`;
}

/**
 * Content Creator (Agustina): 3 ideas de contenido por día, basadas en lo que pasó
 * hoy en el negocio (stock, mercado, competencia, precios), no en conceptos abstractos.
 * Evita repetir evitando lo que ya propuso la última vez que corrió en este contexto.
 * Devuelve JSON estructurado para que el panel las muestre como tarjetas, no como texto.
 */
export const contentCreator: AgentModule = {
  id: "content-creator",
  contexts: ["BNB", "AgroScan"],
  requiredEnv: ["ANTHROPIC_API_KEY"],
  async run(ctx) {
    const sources = AGENTS.filter(
      (a) => a.live && ["readers", "analysts"].includes(a.tier) && a.contexts.includes(ctx.context) && a.id !== "content-creator",
    );
    const reports = await reportsToday(ctx.db, sources.map((s) => s.id), ctx.context, ctx.today);
    const digest = reports
      .map((r) => {
        const agent = sources.find((s) => s.id === r.agent_name);
        return `### ${agent?.persona ?? r.agent_name} (${agent?.name ?? r.agent_name})\n${r.summary ? `${r.summary}\n` : ""}${r.content_markdown}`;
      })
      .join("\n\n---\n\n");

    const previous = await latestReport(ctx.db, "content-creator", ctx.context);
    const esBNB = ctx.context === "BNB";
    const usados = esBNB ? await usadosDisponiblesHoy() : null;

    const pedidoIdeas = esBNB
      ? `Dame exactamente 4 ideas de contenido de hoy, una por cada eje y en este orden: "sellados", "usados", "oficina", "promociones" (campo "bucket" en cada una). ` +
        `La de "sellados" se basa en lo que reportaron los otros agentes arriba. La de "usados" se basa en el stock de usados de hoy que te paso abajo — si no hay stock, hacé una idea de todos modos (ej. plan canje, "reservá antes de que se termine") pero sin inventar un modelo o precio puntual. La de "oficina" es siempre un guion para que Nacho la grabe él (nunca asumas que ya hay foto o video). ` +
        `La de "promociones" es sobre mecanismos reales y permanentes de BNB (Plan Canje — entregás tu equipo usado como parte de pago — y financiación en cuotas): nunca inventes un descuento puntual, un porcentaje, ni una fecha límite que no te hayan confirmado. ` +
        `Cada una con formato, gancho, guion en exactamente 3 pasos, llamada a la acción, y qué se necesita para grabarla.\n\n` +
        `Stock de usados de hoy:\n${usados ?? "(sin usados disponibles hoy)"}`
      : `Dame las 3 ideas de contenido de hoy, cada una con formato, gancho, guion en exactamente 3 pasos, llamada a la acción, y qué se necesita para grabarla.`;

    const prompt =
      `Contexto: ${ctx.context}. Hoy es ${ctx.today}.\n\n` +
      `Lo que pasó hoy en el negocio, según los otros agentes (${reports.length} de ${sources.length} reportaron):\n\n` +
      `${digest || "(ninguno reportó todavía hoy, trabajá con lo que sabés del negocio en general)"}\n\n` +
      (previous?.raw_data_json
        ? `Las ideas que ya diste la última vez (no las repitas): ${JSON.stringify(previous.raw_data_json)}\n\n`
        : "") +
      pedidoIdeas;

    const result = await askJson({
      agent: "content-creator",
      role: "analyst",
      system: systemPrompt("content-creator"),
      prompt,
      schema: IdeasSchema,
      usage: ctx.usage,
      maxTokens: 2400,
    });

    const markdown = result.ideas
      .map((idea, i) => `## ${i + 1}. ${idea.bucket ? `[${idea.bucket}] ` : ""}${idea.format}\n**Gancho:** ${idea.hook}\n\n${idea.steps.map((s, j) => `${j + 1}. ${s}`).join("\n")}\n\n**CTA:** ${idea.cta}\n**Necesitás:** ${idea.needs}`)
      .join("\n\n");

    return {
      markdown: `# Ideas de contenido · ${ctx.today}\n\n${markdown}`,
      summary: `${result.ideas.length} ideas · ${reports.length}/${sources.length} fuentes con datos de hoy`,
      data: { ideas: result.ideas, sources: sources.map((s) => s.id), reported: reports.map((r) => r.agent_name) },
    };
  },
};
