import { NextResponse } from "next/server";
import { accountPath, listCampaigns, listAdSets, listAds } from "@/lib/meta-ads";

/**
 * Temporal (10-12-2026): ubicar el anuncio del Sorteo (no apareció en la auditoría anterior, que
 * solo miró los ad sets de BNB 2027) y traer los campos completos de un ad set existente para poder
 * clonar su configuración al crear "PROMOCIONES". Borrar junto con check-adsets cuando se resuelva.
 */
export async function GET(request: Request) {
  const u = new URL(request.url);
  if (u.searchParams.get("token") !== process.env.DEBUG_CREATE_AD_TOKEN) {
    return NextResponse.json({ error: "no autorizado" }, { status: 401 });
  }
  try {
    const campaigns = await listCampaigns();
    const allAds: Array<{ campaign: string; adset_id: string; adset_name: string; ad_id: string; ad_name: string; status: string }> = [];
    for (const c of campaigns) {
      const adsets = await listAdSets(c.id);
      for (const a of adsets) {
        const ads = await listAds(a.id);
        for (const ad of ads) {
          allAds.push({ campaign: c.name, adset_id: a.id, adset_name: a.name, ad_id: ad.id, ad_name: ad.name, status: ad.effective_status });
        }
      }
    }

    const version = process.env.META_GRAPH_VERSION ?? "v23.0";
    const refAdSetId = campaigns.find((c) => c.name === "BNB 2027")
      ? (await listAdSets(campaigns.find((c) => c.name === "BNB 2027")!.id)).find((a) => a.name === "C-SEMINUEVOS")?.id
      : undefined;

    let refAdSetFull: unknown = null;
    if (refAdSetId) {
      const url = `https://graph.facebook.com/${version}/${refAdSetId}?fields=id,name,campaign_id,status,effective_status,daily_budget,targeting,optimization_goal,billing_event,bid_strategy,bid_amount,promoted_object,destination_type,is_dynamic_creative&access_token=${process.env.META_ADS_TOKEN}`;
      const res = await fetch(url, { cache: "no-store" });
      refAdSetFull = await res.json();
    }

    const sorteoAds = allAds.filter((a) => a.ad_name.toLowerCase().includes("sorteo"));
    const sorteoCreatives = await Promise.all(
      sorteoAds.map(async (a) => {
        try {
          const url2 = `https://graph.facebook.com/${version}/${a.ad_id}?fields=id,name,created_time,updated_time,creative{id,object_story_spec,thumbnail_url,image_url,video_id,effective_object_story_id,status}&access_token=${process.env.META_ADS_TOKEN}`;
          const res2 = await fetch(url2, { cache: "no-store" });
          const full = await res2.json();
          const storyId = full?.creative?.effective_object_story_id;
          let full_picture: string | null = null;
          if (storyId) {
            const url3 = `https://graph.facebook.com/${version}/${storyId}?fields=full_picture&access_token=${process.env.META_ADS_TOKEN}`;
            const res3 = await fetch(url3, { cache: "no-store" });
            const j3 = await res3.json();
            full_picture = j3?.full_picture ?? null;
          }
          return { ...a, full, full_picture };
        } catch (e) {
          return { ...a, error: e instanceof Error ? e.message : String(e) };
        }
      }),
    );

    // Buscar directo en los posts recientes de Instagram de la página, por si el sorteo vigente es
    // un post del feed que todavía no se envolvió en ningún ad (Nacho dice que lo venía editando).
    const igUserId = "17841463481952949";
    const igUrl = `https://graph.facebook.com/${version}/${igUserId}/media?fields=id,caption,permalink,timestamp,media_type,media_url,thumbnail_url&limit=50&access_token=${process.env.META_ADS_TOKEN}`;
    const igRes = await fetch(igUrl, { cache: "no-store" });
    const igJson = await igRes.json();
    const igPosts = (igJson?.data ?? []) as Array<{ id: string; caption?: string; permalink?: string; timestamp?: string; media_type?: string; media_url?: string; thumbnail_url?: string }>;
    const igSorteoPosts = igPosts.filter((p) => (p.caption ?? "").toLowerCase().includes("sorteo"));

    return NextResponse.json({
      sorteo_ads: sorteoCreatives,
      reference_adset_full: refAdSetFull,
      account: accountPath(),
      ig_sorteo_posts: igSorteoPosts,
      ig_posts_error: igJson?.error ?? null,
      ig_posts_total_checked: igPosts.length,
    });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
