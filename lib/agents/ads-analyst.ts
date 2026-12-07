import type { AgentModule } from "@/lib/agents/runtime";
import { askText } from "@/lib/claude";
import { systemPrompt } from "@/lib/agents/skills";
import { getAdAccount, getInsights, listCampaigns, type AdMetrics } from "@/lib/meta-ads";

/**
 * Ads Analyst (Joaquín): lee las campañas de Meta Ads de BNB y dice qué funciona y qué no.
 *
 * SOLO LEE. No pausa, no activa ni toca presupuesto: propone, y Nacho decide. Los cambios en
 * Meta mueven plata real y van a ir por otro camino, con aprobación.
 *
 * Tiene dos modos, y elige solo según haya o no pauta corriendo:
 *  - "seguimiento": hubo gasto en los últimos 7 días. Compara contra los 7 anteriores.
 *  - "auditoría": no hay nada corriendo (así arrancó, el 06-12-2026 BNB llevaba ~3 meses sin
 *    pauta). Repasa todo el historial de la cuenta para ver qué anuncios trajeron conversaciones
 *    más baratas y con eso proponer con qué relanzar.
 *
 * Probado el 06-12-2026 contra la cuenta real (publi 1) y registrado. META_ADS_TOKEN y
 * META_AD_ACCOUNT_ID viven en .env.local / las env vars de Vercel, no en el repo.
 */

/** Margen bruto real por equipo vendido (confirmado por Nacho el 06-12-2026, varía según el
 * equipo). Sin esto, Claude termina inventando un número propio para juzgar qué costo por
 * conversación es tolerable — ya pasó una vez con "US$80 a 150". */
const MARGIN_LINE = "Margen bruto real por equipo vendido: US$80 a US$100 (varía según el equipo, es aproximado). No inventes otro número de margen: usá este.";

function shiftDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const money = (n: number | null, cur: string) => (n == null ? "-" : `${cur} ${n >= 100 ? Math.round(n) : n.toFixed(2)}`);
const pct = (n: number | null) => (n == null ? "-" : `${n.toFixed(2)}%`);

function line(m: AdMetrics, cur: string): string {
  const name = m.ad ? `${m.campaign} › ${m.ad}` : m.campaign;
  return (
    `${name} | ${m.from} a ${m.to} | gasto ${money(m.spend, cur)} | alcance ${m.reach} | frecuencia ${m.frequency.toFixed(1)} | ` +
    `CTR ${pct(m.ctr)} | CPM ${money(m.cpm, cur)} | clics ${m.linkClicks} (${money(m.costPerClick, cur)} c/u) | ` +
    `conversaciones ${m.conversations} (${money(m.costPerConversation, cur)} c/u)`
  );
}

function totals(rows: AdMetrics[]) {
  const spend = rows.reduce((s, r) => s + r.spend, 0);
  const conversations = rows.reduce((s, r) => s + r.conversations, 0);
  return { spend, conversations, costPerConversation: conversations > 0 ? spend / conversations : null };
}

export const adsAnalyst: AgentModule = {
  id: "ads-analyst",
  contexts: ["BNB"],
  requiredEnv: ["ANTHROPIC_API_KEY", "META_ADS_TOKEN", "META_AD_ACCOUNT_ID"],
  async run(ctx) {
    const until = shiftDays(ctx.today, -1); // hasta ayer: el día de hoy está incompleto
    const since = shiftDays(until, -6);
    const prevUntil = shiftDays(since, -1);
    const prevSince = shiftDays(prevUntil, -6);

    const [account, campaigns, week] = await Promise.all([getAdAccount(), listCampaigns(), getInsights({ level: "ad", since, until })]);
    const cur = account.currency;
    const active = campaigns.filter((c) => c.effective_status === "ACTIVE");
    const accountWarning = account.account_status === 1 ? "" : `OJO: la cuenta publicitaria no está activa (estado ${account.account_status} según Meta). Avisalo primero.\n\n`;

    if (week.length === 0) {
      // Auditoría: no hay pauta corriendo. Se mira toda la vida de la cuenta.
      const history = (await getInsights({ level: "ad" })).sort((a, b) => b.spend - a.spend);
      if (history.length === 0) {
        return {
          markdown: "# Meta Ads\n\nLa cuenta no tiene ningún anuncio con gasto en su historial. No hay nada para auditar: hay que arrancar de cero.",
          summary: "cuenta sin historial de pauta",
          data: { mode: "audit", account, campaigns: campaigns.length, ads: [] },
          empty: true,
        };
      }
      const t = totals(history);
      const top = history.slice(0, 40);
      const prompt =
        accountWarning +
        MARGIN_LINE +
        `\n\nNo hay ningún anuncio con gasto en los últimos 7 días (${since} a ${until}): la pauta está apagada. ` +
        `Campañas en la cuenta: ${campaigns.length}, activas hoy: ${active.length}.\n\n` +
        `Historial completo de la cuenta "${account.name}" (moneda ${cur}), ya calculado — no inventes números:\n` +
        `Gasto total histórico: ${money(t.spend, cur)}. Conversaciones iniciadas: ${t.conversations}. Costo por conversación promedio: ${money(t.costPerConversation, cur)}.\n\n` +
        `Los ${top.length} anuncios con más gasto (de ${history.length}):\n${top.map((m) => line(m, cur)).join("\n")}\n\n` +
        `Hacé la auditoría para relanzar la pauta: (1) cuáles 3 anuncios rindieron mejor y por qué número lo decís, ` +
        `(2) cuáles fueron plata tirada, (3) con qué arrancarías ahora y con qué presupuesto diario prudente para medir. ` +
        `Si un anuncio tiene muy poco gasto para sacar conclusiones, decilo en vez de rankearlo. Cerrá con un resumen de 2-3 líneas para alguien que ` +
        `solo tiene 10 segundos para leerte.`;
      const markdown = await askText({ agent: "ads-analyst", role: "analyst", system: systemPrompt("ads-analyst"), prompt, usage: ctx.usage, maxTokens: 4000 });
      return {
        markdown,
        summary: `sin pauta activa · historial ${money(t.spend, cur)} · ${money(t.costPerConversation, cur)} por conversación`,
        data: { mode: "audit", account, campaigns: campaigns.length, active: active.length, totals: t, ads: history },
      };
    }

    // Seguimiento: hay pauta corriendo. Últimos 7 días contra los 7 anteriores.
    const prev = await getInsights({ level: "ad", since: prevSince, until: prevUntil });
    const tNow = totals(week);
    const tPrev = totals(prev);
    const rows = [...week].sort((a, b) => b.spend - a.spend);
    const prompt =
      accountWarning +
      MARGIN_LINE +
      `\n\nCuenta "${account.name}" (moneda ${cur}). Campañas activas: ${active.length}. Datos ya calculados — no inventes números.\n\n` +
      `Últimos 7 días (${since} a ${until}): gasto ${money(tNow.spend, cur)}, ${tNow.conversations} conversaciones, ${money(tNow.costPerConversation, cur)} cada una.\n` +
      `7 días anteriores (${prevSince} a ${prevUntil}): gasto ${money(tPrev.spend, cur)}, ${tPrev.conversations} conversaciones, ${money(tPrev.costPerConversation, cur)} cada una.\n\n` +
      `Anuncio por anuncio, últimos 7 días:\n${rows.map((m) => line(m, cur)).join("\n")}\n\n` +
      `Mismos anuncios, 7 días anteriores:\n${prev.length ? prev.map((m) => line(m, cur)).join("\n") : "(sin gasto)"}\n\n` +
      `Escribí el informe: por cada anuncio con gasto relevante, una recomendación (escalar, mantener o pausar) con el número que la justifica. ` +
      `Son propuestas para que Nacho apruebe: vos no ejecutás nada. Cerrá con un resumen de 2-3 líneas para alguien que solo tiene 10 segundos para leerte.`;
    const markdown = await askText({ agent: "ads-analyst", role: "analyst", system: systemPrompt("ads-analyst"), prompt, usage: ctx.usage, maxTokens: 4000 });
    return {
      markdown,
      summary: `7 días: ${money(tNow.spend, cur)} · ${tNow.conversations} conversaciones · ${money(tNow.costPerConversation, cur)} c/u`,
      data: { mode: "tracking", account, since, until, active: active.length, totals: tNow, previous: tPrev, ads: rows, previousAds: prev },
    };
  },
};
