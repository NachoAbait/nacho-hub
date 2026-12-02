import { NextResponse } from "next/server";
import { isAuthorized } from "@/lib/auth";
import { analyzeAdScreenshot } from "@/lib/ads-scout/analyze";
import type { ClaudeUsage } from "@/lib/claude";

export const maxDuration = 60;

/**
 * POST /api/agents/ads-scout/analyze
 * Headers: Authorization: Bearer <CRON_SECRET>
 * Body: { "imageUrl": "...", "advertiser": "...", "daysActive": 420, "bodyText": "..." }
 */
export async function POST(request: Request) {
  if (!isAuthorized(request)) return NextResponse.json({ error: "No autorizado" }, { status: 401 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Body inválido, se espera JSON" }, { status: 400 });
  }

  const { imageUrl, advertiser, daysActive, bodyText } = (body ?? {}) as {
    imageUrl?: unknown;
    advertiser?: unknown;
    daysActive?: unknown;
    bodyText?: unknown;
  };
  if (typeof imageUrl !== "string" || !imageUrl) {
    return NextResponse.json({ error: "imageUrl inválida" }, { status: 400 });
  }

  try {
    const res = await fetch(imageUrl);
    if (!res.ok) throw new Error(`No pude bajar el screenshot: HTTP ${res.status}`);
    const imageBase64 = Buffer.from(await res.arrayBuffer()).toString("base64");

    // El costo del vision call lo paga esta invocación, no el orquestador que la llama por HTTP: se
    // lo devolvemos en la respuesta para que ads-scout.ts lo sume a su propio ctx.usage y el costo
    // de la corrida salga completo en agent_runs, igual que cualquier agente que llama a Claude.
    const usage: ClaudeUsage[] = [];
    const analysis = await analyzeAdScreenshot({
      imageBase64,
      advertiser: typeof advertiser === "string" ? advertiser : "Anunciante desconocido",
      daysActive: typeof daysActive === "number" ? daysActive : null,
      bodyText: typeof bodyText === "string" ? bodyText : "",
      usage,
    });
    return NextResponse.json({ ok: true, analysis, usage });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Error desconocido";
    console.error("[ads-scout/analyze]", imageUrl, message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
