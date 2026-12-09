/**
 * Único archivo que ESCRIBE en la Marketing API de Meta (mueve plata real). Todo lo demás
 * (lib/meta-ads.ts) es de solo lectura a propósito.
 *
 * Tope acordado con Nacho el 09-12-2026: US$10/día por carpeta (ad set), nunca más. Esta función
 * es la única puerta de entrada para activar una carpeta — si alguna vez se agrega otra forma de
 * escribir acá, tiene que pasar por el mismo chequeo.
 */

const GRAPH_VERSION = process.env.META_GRAPH_VERSION ?? "v23.0";

export const DAILY_CAP_CENTS = 1000; // US$10.00, en centavos (así lo pide la API de Meta)

async function postGraph(path: string, params: Record<string, string>): Promise<void> {
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${path}`;
  const body = new URLSearchParams(params);
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.META_ADS_TOKEN}`, "Content-Type": "application/x-www-form-urlencoded" },
    body,
    cache: "no-store",
  });
  const json = (await res.json().catch(() => null)) as { error?: { message?: string; code?: number } } | null;
  if (!res.ok || json?.error) {
    throw new Error(`Meta Ads (escritura) respondió ${res.status}: ${json?.error?.message ?? "sin detalle"} (código ${json?.error?.code ?? "?"})`);
  }
}

/** Activa la campaña en sí (nivel arriba de los ad sets). Sin esto, un ad set ACTIVE no entrega
 * si la campaña que lo contiene sigue en PAUSED. No toca presupuesto de campaña a propósito: si la
 * campaña tuviera presupuesto propio (CBO), activarla sin fijarlo podría gastar de más — por eso
 * el flujo de arriba primero chequea con listCampaigns() que no tenga daily_budget/lifetime_budget
 * propio antes de llamar a esto. */
export async function activateCampaign(campaignId: string): Promise<void> {
  await postGraph(campaignId, { status: "ACTIVE" });
}

/** Activa UN ad set con un presupuesto diario que nunca puede superar el tope acordado. Tira error
 * antes de llamar a Meta si alguien (un bug, un valor mal armado) intenta pasarse del tope. */
export async function activateAdSet(adSetId: string, dailyBudgetCents: number): Promise<void> {
  if (dailyBudgetCents > DAILY_CAP_CENTS) {
    throw new Error(`Presupuesto pedido (${dailyBudgetCents}¢) supera el tope de ${DAILY_CAP_CENTS}¢/día. No se envía a Meta.`);
  }
  await postGraph(adSetId, { status: "ACTIVE", daily_budget: String(dailyBudgetCents) });
}

export async function activateAd(adId: string): Promise<void> {
  await postGraph(adId, { status: "ACTIVE" });
}

export async function pauseAdSet(adSetId: string): Promise<void> {
  await postGraph(adSetId, { status: "PAUSED" });
}
