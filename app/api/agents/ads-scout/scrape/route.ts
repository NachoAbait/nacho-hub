import { NextResponse } from "next/server";
import { isAuthorized } from "@/lib/auth";
import { scrapeAdLibrary } from "@/lib/ads-scout/scrape";

// Playwright + scroll + capturas + upload: en Vercel Hobby el tope real es 60s (ver nota en
// lib/agents/registry.ts). Cada query de Ads Scout es SU PROPIA invocación (como Designer con cada
// categoría), nunca encadenada dentro de otra función.
export const maxDuration = 60;

/**
 * POST /api/agents/ads-scout/scrape
 * Headers: Authorization: Bearer <CRON_SECRET>
 * Body: { "query": "iphone usado" }
 */
export async function POST(request: Request) {
  if (!isAuthorized(request)) return NextResponse.json({ error: "No autorizado" }, { status: 401 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Body inválido, se espera JSON" }, { status: 400 });
  }

  const query = (body as { query?: unknown })?.query;
  if (typeof query !== "string" || !query.trim()) {
    return NextResponse.json({ error: "query inválida" }, { status: 400 });
  }

  try {
    const candidates = await scrapeAdLibrary(query.trim());
    return NextResponse.json({ ok: true, candidates });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Error desconocido";
    console.error("[ads-scout/scrape]", query, message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
