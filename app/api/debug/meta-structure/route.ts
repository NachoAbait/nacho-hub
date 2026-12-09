import { NextResponse } from "next/server";
import { listAdSets, listAds, listCampaigns } from "@/lib/meta-ads";

/**
 * Diagnóstico temporal (09-12-2026): Nacho dijo que el panel no le mostró la opción de activar
 * Sorteo. Esto lista TODAS las campañas/ad sets/anuncios tal cual están en Meta ahora mismo, sin
 * el filtro por nombre de campaña que usa el panel — así se ve de una si "Sorteo" existe con otro
 * nombre, vive en otra campaña, o directamente no está armado todavía. Borrar este endpoint (y la
 * env var DEBUG_META_TOKEN) una vez resuelto.
 */
export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get("token");
  if (!token || token !== process.env.DEBUG_META_TOKEN) {
    return NextResponse.json({ error: "no autorizado" }, { status: 401 });
  }
  const campaigns = await listCampaigns();
  const out = await Promise.all(
    campaigns.map(async (c) => {
      const adsets = await listAdSets(c.id);
      const withAds = await Promise.all(
        adsets.map(async (a) => ({ ...a, ads: await listAds(a.id) })),
      );
      return { ...c, adsets: withAds };
    }),
  );
  return NextResponse.json(out);
}
