/**
 * Cliente de SOLO LECTURA de la Marketing API de Meta. Lo usa Joaquín (Ads Analyst).
 *
 * A propósito no hay acá ninguna función que escriba (pausar, activar, cambiar presupuesto):
 * eso mueve plata real y va a vivir en otro archivo, detrás de la aprobación de Nacho. Con el
 * permiso `ads_read` del token alcanza para todo lo de este archivo.
 *
 * Variables: META_ADS_TOKEN (token de usuario del sistema del Business Manager) y
 * META_AD_ACCOUNT_ID (con o sin el prefijo `act_`). META_GRAPH_VERSION es opcional.
 */

const GRAPH_VERSION = process.env.META_GRAPH_VERSION ?? "v23.0";

/** Así llama Meta a "una persona nos escribió por WhatsApp/Instagram/Messenger desde el anuncio".
 * Es EL resultado que importa en BNB, que cierra las ventas por chat y no por un carrito. */
const CONVERSATION_ACTIONS = [
  "onsite_conversion.messaging_conversation_started_7d",
  "onsite_conversion.total_messaging_connection",
];

export function metaAdsConfigured(): boolean {
  return Boolean(process.env.META_ADS_TOKEN && process.env.META_AD_ACCOUNT_ID);
}

export function accountPath(): string {
  const raw = (process.env.META_AD_ACCOUNT_ID ?? "").trim();
  return raw.startsWith("act_") ? raw : `act_${raw}`;
}

interface Paged<T> {
  data: T[];
  paging?: { next?: string };
}

async function graph<T>(path: string, params: Record<string, string> = {}): Promise<T> {
  const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return fetchJson<T>(url.toString());
}

async function fetchJson<T>(url: string): Promise<T> {
  // El token va en el header y no en la URL, así no queda en ningún log de requests.
  const res = await fetch(url, { headers: { Authorization: `Bearer ${process.env.META_ADS_TOKEN}` }, cache: "no-store" });
  const body = (await res.json().catch(() => null)) as { error?: { message?: string; code?: number } } | null;
  if (!res.ok || body?.error) {
    throw new Error(`Meta Ads respondió ${res.status}: ${body?.error?.message ?? "sin detalle"} (código ${body?.error?.code ?? "?"})`);
  }
  return body as T;
}

/** Trae todas las páginas, con un tope para que una cuenta enorme no cuelgue la corrida. */
async function graphAll<T>(path: string, params: Record<string, string>, maxPages = 10): Promise<T[]> {
  const out: T[] = [];
  let page = await graph<Paged<T>>(path, { limit: "200", ...params });
  out.push(...page.data);
  for (let i = 1; i < maxPages && page.paging?.next; i++) {
    page = await fetchJson<Paged<T>>(page.paging.next);
    out.push(...page.data);
  }
  return out;
}

export interface AdAccount {
  name: string;
  currency: string;
  /** 1 = activa. Cualquier otro valor (2 deshabilitada, 3 con deuda…) hay que avisarlo. */
  account_status: number;
  timezone_name: string;
}

export function getAdAccount(): Promise<AdAccount> {
  return graph<AdAccount>(accountPath(), { fields: "name,currency,account_status,timezone_name" });
}

export interface Campaign {
  id: string;
  name: string;
  objective: string;
  /** ACTIVE, PAUSED, etc. `effective_status` ya contempla si el conjunto o la cuenta lo frenan. */
  effective_status: string;
  daily_budget?: string;
  created_time: string;
}

export function listCampaigns(): Promise<Campaign[]> {
  return graphAll<Campaign>(`${accountPath()}/campaigns`, { fields: "id,name,objective,effective_status,daily_budget,created_time" });
}

export interface AdSet {
  id: string;
  name: string;
  campaign_id: string;
  effective_status: string;
  daily_budget?: string;
}

export function listAdSets(campaignId: string): Promise<AdSet[]> {
  return graphAll<AdSet>(`${campaignId}/adsets`, { fields: "id,name,campaign_id,effective_status,daily_budget" });
}

/** Lectura de un solo ad set por ID, directo de Meta (no de lo que mande el cliente): así el chequeo
 * de nombre antes de activar (ver activateMetaAdSet en app/actions.ts) no confía en un string que
 * viajó desde el navegador. */
export function getAdSet(adSetId: string): Promise<AdSet> {
  return graph<AdSet>(adSetId, { fields: "id,name,campaign_id,effective_status,daily_budget" });
}

export interface LinkData {
  message?: string;
  link?: string;
  picture?: string;
  call_to_action?: { type: string; value?: { link?: string } };
}

export interface AdCreativeSpec {
  id: string;
  object_story_spec?: { page_id?: string; instagram_actor_id?: string; link_data?: LinkData };
}

/** Lee la estructura de un anuncio ya creado (página, link, botón) para poder copiarla en uno
 * nuevo — así "Usados" sale con la misma identidad de marca que "Sellados" sin que nadie tenga
 * que volver a tipear el Page ID a mano. */
export function getAdCreative(adId: string): Promise<{ creative: AdCreativeSpec }> {
  return graph<{ creative: AdCreativeSpec }>(adId, { fields: "creative{id,object_story_spec}" });
}

export interface AdSummary {
  id: string;
  name: string;
  adset_id: string;
  effective_status: string;
}

export function listAds(adSetId: string): Promise<AdSummary[]> {
  return graphAll<AdSummary>(`${adSetId}/ads`, { fields: "id,name,adset_id,effective_status" });
}

interface RawAction {
  action_type: string;
  value: string;
}

interface RawInsight {
  campaign_id?: string;
  campaign_name?: string;
  adset_name?: string;
  ad_id?: string;
  ad_name?: string;
  date_start: string;
  date_stop: string;
  spend?: string;
  impressions?: string;
  reach?: string;
  frequency?: string;
  inline_link_clicks?: string;
  actions?: RawAction[];
}

/** Una fila ya en números, con las cuentas hechas acá y no por Claude. */
export interface AdMetrics {
  campaignId: string | null;
  campaign: string;
  adset: string | null;
  adId: string | null;
  ad: string | null;
  from: string;
  to: string;
  spend: number;
  impressions: number;
  reach: number;
  frequency: number;
  linkClicks: number;
  conversations: number;
  /** Porcentaje. null si no hubo impresiones. */
  ctr: number | null;
  /** Costo cada mil impresiones. */
  cpm: number | null;
  costPerClick: number | null;
  costPerConversation: number | null;
}

const num = (v: string | undefined) => (v ? Number(v) || 0 : 0);
const ratio = (a: number, b: number) => (b > 0 ? a / b : null);

function toMetrics(r: RawInsight): AdMetrics {
  const spend = num(r.spend);
  const impressions = num(r.impressions);
  const linkClicks = num(r.inline_link_clicks);
  // Meta puede informar la misma conversación bajo dos nombres: se toma el primero que exista
  // en vez de sumarlos, para no contar doble.
  const convAction = CONVERSATION_ACTIONS.map((t) => r.actions?.find((a) => a.action_type === t)).find(Boolean);
  const conversations = num(convAction?.value);
  const ctr = ratio(linkClicks, impressions);
  const cpm = ratio(spend, impressions);
  return {
    campaignId: r.campaign_id ?? null,
    campaign: r.campaign_name ?? "(sin nombre)",
    adset: r.adset_name ?? null,
    adId: r.ad_id ?? null,
    ad: r.ad_name ?? null,
    from: r.date_start,
    to: r.date_stop,
    spend,
    impressions,
    reach: num(r.reach),
    frequency: num(r.frequency),
    linkClicks,
    conversations,
    ctr: ctr == null ? null : ctr * 100,
    cpm: cpm == null ? null : cpm * 1000,
    costPerClick: ratio(spend, linkClicks),
    costPerConversation: ratio(spend, conversations),
  };
}

export interface InsightsQuery {
  level: "campaign" | "ad";
  /** YYYY-MM-DD, ambos inclusive. Si faltan, trae toda la vida de la cuenta. */
  since?: string;
  until?: string;
}

/** Métricas acumuladas del período, una fila por campaña o por anuncio. Solo lo que tuvo gasto. */
export async function getInsights(q: InsightsQuery): Promise<AdMetrics[]> {
  const params: Record<string, string> = {
    level: q.level,
    fields: "campaign_id,campaign_name,adset_name,ad_id,ad_name,spend,impressions,reach,frequency,inline_link_clicks,actions",
  };
  if (q.since && q.until) params.time_range = JSON.stringify({ since: q.since, until: q.until });
  else params.date_preset = "maximum";
  const rows = await graphAll<RawInsight>(`${accountPath()}/insights`, params);
  return rows.map(toMetrics).filter((m) => m.spend > 0);
}
