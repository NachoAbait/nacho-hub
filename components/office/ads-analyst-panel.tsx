"use client";

import { useEffect, useState } from "react";
import { activateMetaAdSet, loadAdsAnalystReport, loadMetaCampaignStructure, type AdsAnalystReport, type MetaCampaignView } from "@/app/actions";
import { PanelSkeleton } from "@/components/office/skeleton";
import type { AdMetrics } from "@/lib/meta-ads";

const STATUS_GOOD = "#0ca30c";
const STATUS_CRITICAL = "#d03b3b";

/** Por debajo de esto, Joaquín mismo dice en el informe que la muestra es chica para sacar
 * conclusiones (ver lib/agents/ads-analyst.ts) — acá se replica el mismo corte para no rankear
 * un anuncio con 3 conversaciones junto a uno con 200. */
const MIN_CONVERSATIONS_TO_RANK = 15;

function money(n: number | null, cur: string): string {
  if (n == null) return "-";
  return `${cur} ${n >= 100 ? Math.round(n).toLocaleString("es-AR") : n.toFixed(2)}`;
}

function pct(n: number | null): string {
  return n == null ? "-" : `${n.toFixed(2)}%`;
}

function adLabel(m: AdMetrics): string {
  return m.ad ? `${m.campaign} › ${m.ad}` : m.campaign;
}

function deltaPct(now: number | null, prev: number | null | undefined): number | null {
  if (now == null || prev == null || prev === 0) return null;
  return Math.round(((now - prev) / prev) * 1000) / 10;
}

function StatCard({ label, value, delta, deltaIsGoodWhenDown = true }: { label: string; value: string; delta?: number | null; deltaIsGoodWhenDown?: boolean }) {
  const deltaGood = delta != null && (deltaIsGoodWhenDown ? delta < 0 : delta > 0);
  const deltaColor = delta == null ? undefined : deltaGood ? STATUS_GOOD : STATUS_CRITICAL;
  return (
    <div className="flex flex-col gap-0.5 rounded-lg border border-white/10 bg-white/5 p-2">
      <span className="text-[9px] font-semibold uppercase tracking-[0.1em] text-white/40">{label}</span>
      <span className="text-sm font-bold text-white">{value}</span>
      {delta != null && Math.abs(delta) >= 1 && (
        <span className="text-[10px] font-semibold" style={{ color: deltaColor }}>
          {delta < 0 ? "▼" : "▲"} {Math.abs(delta)}% vs. semana anterior
        </span>
      )}
    </div>
  );
}

/** Misma idea que IndexCard de Price Historian: barra min→máx del grupo, verde = barato (bien),
 * rojo = caro (mal) — acá aplicado a costo por conversación en vez de precio de compra. */
function AdCard({ m, cur, min, max }: { m: AdMetrics; cur: string; min: number; max: number }) {
  const cost = m.costPerConversation ?? max;
  const range = max - min;
  const position = range > 0 ? ((cost - min) / range) * 100 : 50;
  const color = position <= 35 ? STATUS_GOOD : position >= 65 ? STATUS_CRITICAL : "#c9a13b";
  return (
    <div className="rounded-lg border border-white/10 bg-white/5 p-2">
      <div className="truncate text-[11px] font-semibold text-white/90">{adLabel(m)}</div>
      <div className="mt-0.5 flex items-baseline gap-1">
        <span className="text-sm font-bold text-white">{money(m.costPerConversation, cur)}</span>
        <span className="text-[9px] text-white/40">por conversación</span>
      </div>
      <div className="relative mt-1.5 h-1.5 w-full rounded-full bg-white/10">
        <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${Math.max(position, 4)}%`, background: color }} />
      </div>
      <div className="mt-1 flex justify-between text-[9px] text-white/40">
        <span>{m.conversations} conversaciones</span>
        <span>gasto {money(m.spend, cur)}</span>
      </div>
      <div className="mt-0.5 flex justify-between text-[9px] text-white/35">
        <span>CTR {pct(m.ctr)}</span>
        <span>frecuencia {m.frequency.toFixed(1)}</span>
      </div>
    </div>
  );
}

/** Nacho autorizó (09-12-2026) activar Sorteo y Usados (C-SEMINUEVOS), con un tope de US$10/día
 * por carpeta, y dejar Sellados en pausa por ahora. El chequeo real de qué se puede activar vive
 * en el servidor (app/actions.ts activateMetaAdSet) — esto solo refleja lo que ya decidió el server
 * en `canActivate`, no agrega ninguna regla nueva acá. */
const STATUS_PENDING = "#c9a13b";

function ActivationPanel() {
  const [data, setData] = useState<MetaCampaignView | null | undefined>(undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<{ id: string; ok: boolean; message: string } | null>(null);

  function load() {
    loadMetaCampaignStructure().then(setData);
  }
  useEffect(load, []);

  async function activate(id: string) {
    setBusy(id);
    setResult(null);
    const r = await activateMetaAdSet(id);
    setResult({ id, ok: r.ok, message: r.message });
    setBusy(null);
    load();
  }

  if (data === undefined) return <PanelSkeleton />;
  if (!data) return null;

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-white/10 bg-white/5 p-2">
      <h3 className="text-[10px] font-semibold uppercase tracking-[0.15em] text-white/40">Activar pauta ({data.name})</h3>
      <div className="flex flex-col gap-1.5">
        {data.adsets.map((a) => {
          const live = a.status === "ACTIVE";
          const isBusy = busy === a.id;
          const borderColor = isBusy ? STATUS_PENDING : "rgba(255,255,255,0.1)";
          return (
            <div
              key={a.id}
              className="flex items-center justify-between gap-2 rounded-md border px-2 py-1.5 transition-colors"
              style={{ borderColor, background: isBusy ? "rgba(201,161,59,0.12)" : "rgba(255,255,255,0.05)" }}
            >
              <div className="flex flex-col">
                <span className="text-[11px] font-semibold text-white/90">{a.name}</span>
                <span className="text-[9px] text-white/40">
                  {isBusy ? "Activando…" : live ? `Activa · US$${a.dailyBudgetUsd?.toFixed(0) ?? "?"}/día` : "Borrador · sin gasto"} · {a.ads.length} anuncio{a.ads.length === 1 ? "" : "s"}
                </span>
              </div>
              {isBusy ? (
                <span className="shrink-0 rounded-full px-2.5 py-1 text-[9px] font-semibold" style={{ color: STATUS_PENDING }}>● activando…</span>
              ) : live ? (
                <span className="rounded-full px-2 py-0.5 text-[9px] font-semibold" style={{ color: STATUS_GOOD }}>● corriendo</span>
              ) : a.canActivate ? (
                <button
                  onClick={() => activate(a.id)}
                  disabled={busy !== null}
                  className="shrink-0 rounded-full border border-white/20 px-2.5 py-1 text-[9px] font-semibold text-white/90 hover:bg-white/10 disabled:opacity-40"
                >
                  Activar (US$10/día)
                </button>
              ) : (
                <span className="shrink-0 rounded-full border border-white/10 px-2 py-0.5 text-[9px] text-white/30">en pausa a propósito</span>
              )}
            </div>
          );
        })}
      </div>
      {result && (
        <div
          className="rounded-md border px-2 py-1.5 text-[10px] font-semibold"
          style={{
            borderColor: result.ok ? STATUS_GOOD : STATUS_CRITICAL,
            background: result.ok ? "rgba(12,163,12,0.12)" : "rgba(208,59,59,0.12)",
            color: result.ok ? STATUS_GOOD : STATUS_CRITICAL,
          }}
        >
          {result.ok ? "✓ " : "✗ "}
          {result.message}
        </div>
      )}
    </div>
  );
}

const TOP_N = 3;

/** Nacho pidió (9-12-2026) arrancar de cero el ranking de "qué rinde": las campañas de antes del
 * relanzamiento (Sorteo 2025, Promo Auriculares, etc.) quedan afuera del ranking aunque sigan
 * apareciendo en el historial/totales de arriba. Esta es la campaña nueva (carpetas C-SELLADOS/
 * C-SEMINUEVOS/OFICINA/PROMOCIONES armada la semana del 7-12-2026). */
const RELAUNCH_CAMPAIGN_NAME = "BNB 2027";

/**
 * Panel de Joaquín: nada de markdown — tarjetas de resultado general arriba (con flecha vs. semana
 * anterior cuando hay pauta corriendo) y abajo, ranking visual de qué anuncio conviene escalar vs.
 * cuál es plata tirada, igual patrón que PriceHistorianPanel (barra min→máx, verde/rojo).
 */
export function AdsAnalystPanel() {
  const [data, setData] = useState<AdsAnalystReport | null | undefined>(undefined);
  useEffect(() => { loadAdsAnalystReport().then(setData); }, []);

  if (data === undefined) return <PanelSkeleton />;
  if (!data || data.ads.length === 0) {
    return <p className="text-xs text-white/50">Todavía no hay datos de Meta Ads para mostrar.</p>;
  }

  const relaunchAds = data.ads.filter((m) => m.campaign === RELAUNCH_CAMPAIGN_NAME);
  const ranked = relaunchAds.filter((m) => m.conversations >= MIN_CONVERSATIONS_TO_RANK && m.costPerConversation != null);
  const unranked = relaunchAds.filter((m) => !(m.conversations >= MIN_CONVERSATIONS_TO_RANK && m.costPerConversation != null));
  const costs = ranked.map((m) => m.costPerConversation as number);
  const min = costs.length ? Math.min(...costs) : 0;
  const max = costs.length ? Math.max(...costs) : 0;
  const sorted = [...ranked].sort((a, b) => (a.costPerConversation as number) - (b.costPerConversation as number));
  const best = sorted.slice(0, TOP_N);
  const worst = sorted.length > TOP_N ? [...sorted].reverse().slice(0, TOP_N) : [];

  return (
    <div className="flex flex-col gap-3 text-[11px]">
      <div className="flex items-center justify-between rounded-lg border border-white/10 bg-white/5 px-2 py-1.5 text-white/45">
        <span>
          {data.mode === "audit" ? "Auditoría de historial · sin pauta activa" : "Últimos 7 días vs. anteriores"} · {data.activeCampaigns} campaña{data.activeCampaigns === 1 ? "" : "s"} activa{data.activeCampaigns === 1 ? "" : "s"}
        </span>
      </div>

      <div className="grid grid-cols-3 gap-2">
        <StatCard label="Gasto" value={money(data.totals.spend, data.currency)} delta={deltaPct(data.totals.spend, data.previousTotals?.spend)} deltaIsGoodWhenDown={false} />
        <StatCard label="Conversaciones" value={String(data.totals.conversations)} delta={deltaPct(data.totals.conversations, data.previousTotals?.conversations)} deltaIsGoodWhenDown={false} />
        <StatCard label="Costo / conversación" value={money(data.totals.costPerConversation, data.currency)} delta={deltaPct(data.totals.costPerConversation, data.previousTotals?.costPerConversation)} />
      </div>

      <ActivationPanel />

      <h3 className="text-[10px] font-semibold uppercase tracking-[0.15em] text-white/40">
        Ranking desde el relanzamiento ({RELAUNCH_CAMPAIGN_NAME}) — no cuenta lo de antes
      </h3>

      {ranked.length > 0 ? (
        <div className="grid grid-cols-2 gap-2">
          <div className="flex flex-col gap-1.5">
            <h3 className="text-[10px] font-semibold uppercase tracking-[0.15em] text-white/45">Mejor rinden</h3>
            {best.map((m) => <AdCard key={`${m.campaignId}-${m.adId ?? m.campaign}`} m={m} cur={data.currency} min={min} max={max} />)}
          </div>
          <div className="flex flex-col gap-1.5">
            <h3 className="text-[10px] font-semibold uppercase tracking-[0.15em] text-white/45">Plata tirada</h3>
            {worst.length ? (
              worst.map((m) => <AdCard key={`${m.campaignId}-${m.adId ?? m.campaign}`} m={m} cur={data.currency} min={min} max={max} />)
            ) : (
              <p className="text-white/30">Todavía no hay suficientes anuncios para comparar.</p>
            )}
          </div>
        </div>
      ) : relaunchAds.length === 0 ? (
        <p className="text-white/50">Todavía no hay gasto registrado en {RELAUNCH_CAMPAIGN_NAME}. Apenas arranque a correr, va a aparecer acá.</p>
      ) : (
        <p className="text-white/50">Ningún anuncio de {RELAUNCH_CAMPAIGN_NAME} llegó todavía a {MIN_CONVERSATIONS_TO_RANK} conversaciones para poder compararlos.</p>
      )}

      {unranked.length > 0 && (
        <div className="flex flex-col gap-1">
          <h3 className="text-[10px] font-semibold uppercase tracking-[0.15em] text-white/35">Sin muestra suficiente ({unranked.length})</h3>
          <div className="flex flex-wrap gap-1">
            {unranked.map((m) => (
              <span key={`${m.campaignId}-${m.adId ?? m.campaign}`} className="rounded-full border border-white/10 px-2 py-0.5 text-[9px] text-white/40">
                {adLabel(m)} · {m.conversations} conv.
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
