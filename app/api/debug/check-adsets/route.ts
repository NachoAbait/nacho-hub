import { NextResponse } from "next/server";
import { accountPath, listAdSets, listAds, listCampaigns } from "@/lib/meta-ads";

interface RawAdSet {
  id: string;
  name: string;
  campaign_id: string;
  campaign?: { id: string; name: string };
  effective_status: string;
}

/**
 * Herramienta temporal de una sola vez (10-12-2026): Nacho reporta que al entrar a una carpeta en
 * Ads Manager ve anuncios de OTRAS carpetas mezclados. Esto audita directo contra la Marketing API
 * qué anuncio pertenece a qué ad set de verdad, para descartar que sea un bug real vs. un filtro de
 * la propia UI de Meta que no se reseteó. Borrar junto con whoami-app/create-usados-ad cuando se
 * resuelva esto (ya no existen, este es un endpoint nuevo).
 */
export async function GET(request: Request) {
  const u = new URL(request.url);
  if (u.searchParams.get("token") !== process.env.DEBUG_CREATE_AD_TOKEN) {
    return NextResponse.json({ error: "no autorizado" }, { status: 401 });
  }
  try {
    const campaigns = await listCampaigns();
    const campaign = campaigns.find((c) => c.name === "BNB 2027");
    if (!campaign) return NextResponse.json({ error: "no encontré la campaña BNB 2027" }, { status: 404 });

    const adsets = await listAdSets(campaign.id);
    const out = await Promise.all(
      adsets.map(async (a) => ({
        adset_id: a.id,
        adset_name: a.name,
        status: a.effective_status,
        ads: (await listAds(a.id)).map((ad) => ({ id: ad.id, name: ad.name, status: ad.effective_status })),
      })),
    );

    // Todos los ad sets de la cuenta (no solo los de esta campaña), para ver si "PROMOCIONES" vive
    // en otro lado.
    const version = process.env.META_GRAPH_VERSION ?? "v23.0";
    const url = `https://graph.facebook.com/${version}/${accountPath()}/adsets?fields=id,name,campaign_id,campaign{id,name},effective_status&limit=100&access_token=${process.env.META_ADS_TOKEN}`;
    const res = await fetch(url, { cache: "no-store" });
    const json = (await res.json()) as { data?: RawAdSet[]; error?: { message: string } };
    const allAdsets = (json.data ?? []).map((a) => ({
      id: a.id,
      name: a.name,
      campaign_id: a.campaign_id,
      campaign_name: a.campaign?.name ?? null,
      status: a.effective_status,
    }));

    return NextResponse.json({ campaign: { id: campaign.id, name: campaign.name }, adsets: out, all_adsets_in_account: allAdsets, raw_error: json.error });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
