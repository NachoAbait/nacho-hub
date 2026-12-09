import { NextResponse } from "next/server";

/**
 * Herramienta temporal (09-12-2026): averiguar qué app de Meta está detrás de META_ADS_TOKEN,
 * para saber dónde pasarla a modo Live (error 1885183: "app en modo de desarrollo"). Borrar
 * junto con create-usados-ad una vez resuelto.
 */
export async function GET(request: Request) {
  const u = new URL(request.url);
  if (u.searchParams.get("token") !== process.env.DEBUG_CREATE_AD_TOKEN) {
    return NextResponse.json({ error: "no autorizado" }, { status: 401 });
  }
  const version = process.env.META_GRAPH_VERSION ?? "v23.0";
  const res = await fetch(`https://graph.facebook.com/${version}/app?access_token=${process.env.META_ADS_TOKEN}`, { cache: "no-store" });
  const json = await res.json();
  return NextResponse.json(json, { status: res.status });
}
