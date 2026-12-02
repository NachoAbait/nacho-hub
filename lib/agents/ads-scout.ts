import type { AgentModule } from "@/lib/agents/runtime";
import { selfOrigin } from "@/lib/designer/generate";
import type { ScoutCandidate } from "@/lib/ads-scout/scrape";
import type { AdAnalysis } from "@/lib/ads-scout/analyze";
import type { ClaudeUsage } from "@/lib/claude";

/** Búsquedas fijas del nicho de reventa de celulares/iPhone en Argentina. Si con el tiempo Nacho
 * quiere ajustarlas, puede pasar a leerlas de hub_settings como hace Competitor Scraper. */
const QUERIES = ["iphone usado", "venta de iphone", "reventa de celulares", "celular usado garantia"];
const TOP_N = 5;

export interface AdsScoutAd extends ScoutCandidate {
  analysis: AdAnalysis | null;
  analysisError?: string;
}

function authHeaders(): Record<string, string> {
  const secret = process.env.CRON_SECRET;
  return { "content-type": "application/json", ...(secret ? { authorization: `Bearer ${secret}` } : {}) };
}

async function scrapeViaHttp(query: string): Promise<ScoutCandidate[]> {
  const res = await fetch(`${selfOrigin()}/api/agents/ads-scout/scrape`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ query }),
  });
  const body = (await res.json().catch(() => null)) as { ok?: boolean; candidates?: ScoutCandidate[]; error?: unknown } | null;
  if (!res.ok || !body?.ok || !body.candidates) {
    const message = typeof body?.error === "string" ? body.error : body?.error ? JSON.stringify(body.error) : `HTTP ${res.status}`;
    throw new Error(`"${query}": ${message}`);
  }
  return body.candidates;
}

async function analyzeViaHttp(ad: ScoutCandidate): Promise<{ analysis: AdAnalysis; usage: ClaudeUsage[] }> {
  const res = await fetch(`${selfOrigin()}/api/agents/ads-scout/analyze`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ imageUrl: ad.screenshotUrl, advertiser: ad.advertiser, daysActive: ad.daysActive, bodyText: ad.bodyText }),
  });
  const body = (await res.json().catch(() => null)) as
    | { ok?: boolean; analysis?: AdAnalysis; usage?: ClaudeUsage[]; error?: unknown }
    | null;
  if (!res.ok || !body?.ok || !body.analysis) {
    const message = typeof body?.error === "string" ? body.error : body?.error ? JSON.stringify(body.error) : `HTTP ${res.status}`;
    throw new Error(message);
  }
  return { analysis: body.analysis, usage: body.usage ?? [] };
}

/**
 * Ads Scout (Bianca): entra a la Biblioteca de Anuncios de Meta (pública, sin login) y busca
 * anuncios activos del nicho de reventa de celulares/iPhone en Argentina. No mide performance real
 * (eso necesitaría el token de Meta Ads que todavía no tenemos, ver Ads Analyst): usa como proxy
 * cuánto tiempo lleva corriendo cada anuncio sin parar — nadie sigue pagando por algo que no
 * vende. A los más longevos les saca captura y se la manda a Claude (vision) para que explique el
 * gancho, la edición y por qué funcionan. Content Creator lee este informe para inspirarse, nunca
 * para copiar.
 *
 * Mismo patrón que Designer: el scraping con Playwright y el análisis con imágenes van cada uno en
 * su propia invocación HTTP (scrapeViaHttp / analyzeViaHttp), nunca encadenados dentro de esta
 * misma función — en Vercel Hobby el tope real por invocación es 60s (ver lib/agents/registry.ts).
 */
export const adsScout: AgentModule = {
  id: "ads-scout",
  contexts: ["BNB"],
  requiredEnv: ["ANTHROPIC_API_KEY"],
  async run(ctx) {
    const settled = await Promise.allSettled(QUERIES.map(scrapeViaHttp));
    const errors: string[] = [];
    const all: ScoutCandidate[] = [];
    for (const r of settled) {
      if (r.status === "fulfilled") all.push(...r.value);
      else errors.push(r.reason instanceof Error ? r.reason.message : String(r.reason));
    }
    ctx.log(`${all.length} candidatos de ${QUERIES.length} búsquedas (${errors.length} con error)`);

    // El mismo anuncio puede matchear varias búsquedas: nos quedamos con una sola copia.
    const byId = new Map<string, ScoutCandidate>();
    for (const c of all) if (!byId.has(c.libraryId)) byId.set(c.libraryId, c);
    const ranked = [...byId.values()].sort((a, b) => (b.daysActive ?? 0) - (a.daysActive ?? 0));
    const top = ranked.slice(0, TOP_N);

    const analyzed: AdsScoutAd[] = await Promise.all(
      top.map(async (ad): Promise<AdsScoutAd> => {
        try {
          const { analysis, usage } = await analyzeViaHttp(ad);
          ctx.usage.push(...usage);
          return { ...ad, analysis };
        } catch (err) {
          return { ...ad, analysis: null, analysisError: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
    const ok = analyzed.filter((a) => a.analysis);

    const lines: string[] = [`# Ads Scout · ${ctx.today}`, ""];
    if (ranked.length === 0) {
      lines.push("No encontré anuncios activos con fecha verificable hoy.");
    } else {
      lines.push(
        `Encontré ${ranked.length} anuncio(s) activo(s) único(s) en ${QUERIES.length} búsquedas. ` +
          `Analicé los ${top.length} que llevan más tiempo corriendo sin parar (la señal de que funcionan).`,
      );
    }
    if (errors.length) lines.push("", `Búsquedas con error: ${errors.join(" · ")}`);
    if (ranked.length > 0 && ok.length === 0) lines.push("", "Ninguna captura se pudo analizar hoy (falló el paso de vision).");
    for (const a of ok) {
      lines.push(
        "",
        `## ${a.advertiser} · ${a.daysActive} días activo`,
        `**Gancho:** ${a.analysis!.hook}`,
        `**Estilo:** ${a.analysis!.editingStyle}`,
        `**Tipo de pieza:** ${a.analysis!.videoType}`,
        `**Por qué funciona:** ${a.analysis!.whyItWorks}`,
      );
    }

    return {
      markdown: lines.join("\n"),
      summary: ok.length ? `${ok.length} anuncio(s) exitoso(s) analizados` : "sin anuncios analizables hoy",
      data: { ads: analyzed, queries: QUERIES, errors },
    };
  },
};
