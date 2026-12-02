"use client";

import { useEffect, useState } from "react";
import { loadAdsScoutReport, type AdsScoutAd } from "@/app/actions";
import { PanelSkeleton } from "@/components/office/skeleton";

/** Los anuncios que Bianca analizó, una tarjeta con la captura real por anuncio en vez de texto
 * suelto — igual que el resto de los paneles de Readers. Solo corre en BNB. */
export function AdsScoutPanel() {
  const [data, setData] = useState<{ date: string; ads: AdsScoutAd[] } | null | undefined>(undefined);
  useEffect(() => { loadAdsScoutReport().then(setData); }, []);

  if (data === undefined) return <PanelSkeleton />;
  if (!data || data.ads.length === 0) {
    return <p className="text-xs text-white/50">Todavía no encontró anuncios analizables.</p>;
  }

  return (
    <div className="flex flex-col gap-2 text-[11px]">
      {data.ads.map((ad) => (
        <div key={ad.libraryId} className="flex gap-2 rounded-lg border border-sky-400/25 bg-sky-400/5 p-2">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={ad.screenshotUrl}
            alt={`Anuncio de ${ad.advertiser}`}
            className="h-28 w-20 flex-none rounded-md border border-white/10 object-cover object-top"
          />
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex items-center justify-between gap-1">
              <p className="truncate font-semibold text-white/85">{ad.advertiser}</p>
              {ad.daysActive != null && (
                <span className="flex-none rounded bg-sky-400/15 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-sky-300">
                  {ad.daysActive}d activo
                </span>
              )}
            </div>
            {ad.analysis ? (
              <>
                <p className="text-white/80">🪝 {ad.analysis.hook}</p>
                <p className="text-white/60">{ad.analysis.editingStyle}</p>
                <p className="text-white/60">👉 {ad.analysis.whyItWorks}</p>
              </>
            ) : (
              <p className="text-white/50">{ad.analysisError ?? "No se pudo analizar la captura."}</p>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
