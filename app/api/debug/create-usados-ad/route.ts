import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";
import { getAdCreative } from "@/lib/meta-ads";
import { createLinkAd } from "@/lib/meta-ads-write";

/**
 * Herramienta temporal de una sola vez (09-12-2026): crear el anuncio de Usados en la carpeta
 * C-SEMINUEVOS de BNB 2027, copiando página/link/botón del anuncio de Sellados ya existente y
 * con un mensaje nuevo que me dio Nacho (garantía 2 meses, 100% original, batería +85%, etc.).
 * Nace en PAUSED — activarlo es un paso aparte, el botón de Joaquín en el panel. Borrar este
 * endpoint (y DEBUG_CREATE_AD_TOKEN) una vez creado.
 */
export async function POST(request: Request) {
  const u = new URL(request.url);
  if (u.searchParams.get("token") !== process.env.DEBUG_CREATE_AD_TOKEN) {
    return NextResponse.json({ error: "no autorizado" }, { status: 401 });
  }
  const adSetId = u.searchParams.get("adset_id");
  const referenceAdId = u.searchParams.get("reference_ad_id");
  const adName = u.searchParams.get("ad_name") ?? "Lista iPhones Usados";
  if (!adSetId || !referenceAdId) {
    return NextResponse.json({ error: "faltan adset_id o reference_ad_id" }, { status: 400 });
  }

  const form = await request.formData();
  const message = form.get("message");
  if (typeof message !== "string" || !message) return NextResponse.json({ error: "falta el campo 'message'" }, { status: 400 });
  const file = form.get("image");
  if (!(file instanceof File)) return NextResponse.json({ error: "falta el archivo 'image'" }, { status: 400 });
  const bytes = Buffer.from(await file.arrayBuffer());

  try {
    const ref = await getAdCreative(referenceAdId);
    const linkData = ref.creative?.object_story_spec?.link_data;
    const pageId = ref.creative?.object_story_spec?.page_id;
    if (!pageId || !linkData?.link || !linkData?.call_to_action?.type) {
      return NextResponse.json({ error: "no pude leer página/link/botón del anuncio de referencia", ref }, { status: 400 });
    }

    const db = supabaseAdmin();
    const storagePath = `ads/usados-${Date.now()}.png`;
    const { error: uploadError } = await db.storage.from("banners").upload(storagePath, bytes, { contentType: "image/png", upsert: false });
    if (uploadError) return NextResponse.json({ error: `storage: ${uploadError.message}` }, { status: 500 });
    const pictureUrl = db.storage.from("banners").getPublicUrl(storagePath).data.publicUrl;

    const spec = {
      adSetId,
      adName,
      pageId,
      instagramActorId: ref.creative?.object_story_spec?.instagram_actor_id,
      message,
      link: linkData.link,
      pictureUrl,
      ctaType: linkData.call_to_action.type,
    };
    try {
      const result = await createLinkAd(spec);
      return NextResponse.json({ ok: true, pictureUrl, ...result });
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : String(err), spec }, { status: 500 });
    }
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
