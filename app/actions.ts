"use server";

import { computeUsedReference, type UsedReferenceData } from "@/lib/used-quotes";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";
import { REGISTRY } from "@/lib/agents/registry";
import { runAgent } from "@/lib/agents/runtime";
import { ingestPriceList } from "@/lib/agents/ingest";
import {
  addSupplier as addSupplierDb,
  approvePendingSender,
  correctQuote,
  dismissPendingSender,
  linkPendingSenderToSupplier,
  listPendingSenders,
  listSuppliers,
  removeSupplier as removeSupplierDb,
  saveSupplierList,
  saveSupplierRules,
  suppliersToday,
  supplierQuotesToday,
  type PendingSender,
  type Supplier,
  type SupplierQuote,
  type SupplierToday,
} from "@/lib/suppliers";
import { confirmAllUpdates, confirmUpdate, correctUpdate } from "@/lib/price-review";
import { loadComparisonRows, selectSupplierForProduct as selectSupplierForProductDb, type ComparisonQuote, type ComparisonRow } from "@/lib/price-comparison";
import { computeStockReport, type StockReport } from "@/lib/stock-report";
import { computePriceHistory, type PriceHistoryResult } from "@/lib/price-history";
import type { ReelScoutFindings } from "@/lib/agents/reel-scout";
import type { AdsScoutAd } from "@/lib/agents/ads-scout";
import { computeMarketReport, type MarketReport } from "@/lib/market-report";
import { getSetting, latestReport, todayArt } from "@/lib/agents/runtime";
import { generateAllBanners } from "@/lib/designer/generate";
import { syncProductsFromNexios } from "@/lib/designer/sync";
import { CATEGORY_TO_DEVICE, DEVICE_TO_CATEGORY, NEXIOS_ORG_ID, catalogModelText, fetchCatalog, nexios, normalizeCapacity, normalizeModel, type NexiosCatalogRow } from "@/lib/nexios";
import { entryKey, wordsMatch } from "@/lib/agents/catalog-match";
import { averageMargin, type PendingNewModel, type PendingVisibility } from "@/lib/agents/catalog-manager";
import { isCategory, type BusinessContext, type Category } from "@/lib/types";

export interface ActionResult {
  ok: boolean;
  message: string;
}

function fail(err: unknown): ActionResult {
  return { ok: false, message: err instanceof Error ? err.message : "Error desconocido" };
}

/**
 * Playwright puede tardar más que el límite de la página (60s). Si la regeneración de banners
 * va adentro del mismo request que el click de Nacho, un banner lento mata la función antes de que
 * la confirmación (que ya se guardó en la base) llegue a responderle al panel, y la celda se queda
 * amarilla aunque por detrás ya esté aplicado. `after()` corre esto una vez que la respuesta ya salió.
 */
function regenerateBannersAfterResponse(categories: Category[]): void {
  after(async () => {
    try {
      await generateAllBanners(categories);
    } catch {
      // Un banner que falla no debe arruinar nada: el precio ya quedó aplicado antes de esto.
    }
  });
}

/** "Correr ahora": corre cualquier agente registrado en todos sus contextos. */
export async function runAgentNow(agentId: string): Promise<ActionResult> {
  const mod = REGISTRY[agentId];
  if (!mod) return { ok: false, message: "Este agente todavía no está programado." };
  try {
    const runs = await Promise.all(mod.contexts.map((c) => runAgent(mod, c, "manual")));
    revalidatePath("/");
    const bad = runs.find((r) => !r.ok);
    return bad ? { ok: false, message: bad.error ?? "Falló la corrida" } : { ok: true, message: runs.map((r) => r.summary).join(" · ") };
  } catch (err) {
    return fail(err);
  }
}

/** "Pegar lista a mano": misma función que el endpoint, sin pasar por HTTP. */
export async function pasteSupplierList(body: string, supplierId: string | null): Promise<ActionResult> {
  try {
    const r = await ingestPriceList({ source: "manual", body, supplier_id: supplierId || null });
    revalidatePath("/");
    if (r.ignored) return { ok: false, message: `No se procesó: ${r.reason}` };
    return r.run.ok ? { ok: true, message: r.run.summary ?? "Listo" } : { ok: false, message: r.run.error ?? "Falló" };
  } catch (err) {
    return fail(err);
  }
}

export interface PriceReaderPanelData {
  report: { markdown: string; date: string; summary: string | null } | null;
  suppliers: Supplier[];
  pendingSenders: PendingSender[];
  today: SupplierToday[];
  modelHints: string[];
}

// Lucas solo lee: las recomendaciones de Martín (lo que espera tu aprobación) viven en su propio
// panel, no acá. Ver loadPriceComparison / selectSupplierForProduct.
export async function loadPriceReaderPanel(): Promise<PriceReaderPanelData> {
  const db = supabaseAdmin();
  const today = todayArt();
  const [rep, suppliers, pendingSenders, todayStatus, modelHints] = await Promise.all([
    latestReport(db, "price-reader"),
    listSuppliers(db),
    listPendingSenders(db),
    suppliersToday(db, today),
    getSetting<string[]>(db, "model_hints", []),
  ]);
  return {
    report: rep ? { markdown: rep.content_markdown, date: rep.date, summary: rep.summary } : null,
    suppliers,
    pendingSenders,
    today: todayStatus,
    modelHints,
  };
}

/**
 * "Lo que ya aprendimos": correcciones de Nacho sobre modelos concretos ("el MacBook NEO es siempre
 * A18 Pro"), una por línea. Lucas las lee en cada corrida. Guardar acá no necesita deploy.
 */
export async function saveModelHints(text: string): Promise<ActionResult> {
  try {
    const hints = text.split("\n").map((h) => h.trim()).filter(Boolean);
    await supabaseAdmin().from("hub_settings").upsert({ key: "model_hints", value: hints, updated_at: new Date().toISOString() });
    revalidatePath("/");
    return { ok: true, message: `Guardado (${hints.length} ${hints.length === 1 ? "pista" : "pistas"})` };
  } catch (err) {
    return fail(err);
  }
}

export interface AgentReportData {
  markdown: string;
  date: string;
  summary: string | null;
}

/** Último informe de cualquier agente registrado, para el panel genérico de la oficina. */
export async function loadAgentReport(agentId: string, context: BusinessContext): Promise<AgentReportData | null> {
  const rep = await latestReport(supabaseAdmin(), agentId, context);
  return rep ? { markdown: rep.content_markdown, date: rep.date, summary: rep.summary } : null;
}

export type { ComparisonQuote, ComparisonRow };

/** El cuadro de Martín: productos x proveedores de HOY, solo de hoy (a las 00 arranca vacío de nuevo). */
export async function loadPriceComparison(): Promise<ComparisonRow[]> {
  return loadComparisonRows(supabaseAdmin(), todayArt());
}

export type { StockReport } from "@/lib/stock-report";

/** El cuadro visual de Julieta: siempre en vivo contra NexiOS, no espera a la próxima corrida programada. */
export async function loadStockReport(): Promise<StockReport> {
  return computeStockReport();
}

export type { PriceHistoryResult } from "@/lib/price-history";

/** El gráfico de Delfina: todo el historial de cotizaciones, siempre en vivo. */
export async function loadPriceHistory(): Promise<PriceHistoryResult> {
  return computePriceHistory(supabaseAdmin());
}

export type { UsedReferenceData, UsedReferenceRow } from "@/lib/used-quotes";

/** Lista de referencia de usados para cotizar canjes (fase 1, uso interno): mínimo mayorista y precio de compra sugerido. */
export async function loadUsedReference(): Promise<UsedReferenceData> {
  return computeUsedReference(supabaseAdmin(), todayArt());
}

export type { MarketReport } from "@/lib/market-report";

/** El cuadro visual de Tomás: dólar + noticias, siempre en vivo. */
export async function loadMarketReport(context: BusinessContext): Promise<MarketReport> {
  return computeMarketReport(context);
}

export interface ChiefBriefData {
  date: string;
  brief: { summary: string; actions: { title: string; why: string; time: string }[]; alerts: string[] } | null;
  reported: string[];
  missing: string[];
}

/** El brief de Ernesto, ya estructurado (lo arma en su última corrida, no en vivo). */
export async function loadChiefBrief(context: BusinessContext): Promise<ChiefBriefData | null> {
  const rep = await latestReport(supabaseAdmin(), "chief-of-staff", context);
  if (!rep) return null;
  const raw = (rep.raw_data_json ?? {}) as Partial<ChiefBriefData>;
  return { date: rep.date, brief: raw.brief ?? null, reported: raw.reported ?? [], missing: raw.missing ?? [] };
}

export interface ContentIdea { format: string; hook: string; steps: string[]; cta: string; needs: string }

/** Las 3 ideas de Agustina, ya estructuradas (de su última corrida). */
export async function loadContentIdeas(context: BusinessContext): Promise<{ date: string; ideas: ContentIdea[] } | null> {
  const rep = await latestReport(supabaseAdmin(), "content-creator", context);
  if (!rep) return null;
  const raw = (rep.raw_data_json ?? {}) as { ideas?: ContentIdea[] };
  return { date: rep.date, ideas: raw.ideas ?? [] };
}

export interface CaptionVariant { label: "corta" | "completa"; text: string; hashtags: string[] }
export interface CaptionSetData { title: string; variants: CaptionVariant[] }

/** Los captions de Facundo, ya estructurados (de su última corrida). */
export async function loadCaptionSets(context: BusinessContext): Promise<{ date: string; sets: CaptionSetData[] } | null> {
  const rep = await latestReport(supabaseAdmin(), "copy-writer", context);
  if (!rep) return null;
  const raw = (rep.raw_data_json ?? {}) as { sets?: CaptionSetData[] };
  return { date: rep.date, sets: raw.sets ?? [] };
}

export interface BacklogItem {
  id: string;
  project: string;
  title: string;
  status: "pending" | "in_progress" | "blocked" | "done";
  blockedReason: string | null;
  startedAt: string | null;
  doneAt: string | null;
}

const STATUS_ORDER: Record<BacklogItem["status"], number> = { blocked: 0, in_progress: 1, pending: 2, done: 3 };

/**
 * La lista de pendientes de "Ernesto autónomo" (la rutina en la nube que lee backlog_items y
 * resuelve sola, separada del Ernesto/Chief of Staff de la oficina) — hoy sin ningún lugar visual,
 * así que se muestra acá, en el mismo escritorio, para no abrir un tercer lugar donde mirar.
 */
export async function loadBacklogItems(project: string): Promise<BacklogItem[]> {
  const { data } = await supabaseAdmin()
    .from("backlog_items")
    .select("id, project, title, status, blocked_reason, started_at, done_at")
    .eq("project", project)
    .order("created_at", { ascending: true })
    .returns<{ id: string; project: string; title: string; status: BacklogItem["status"]; blocked_reason: string | null; started_at: string | null; done_at: string | null }[]>();
  const items = (data ?? []).map((r) => ({
    id: r.id,
    project: r.project,
    title: r.title,
    status: r.status,
    blockedReason: r.blocked_reason,
    startedAt: r.started_at,
    doneAt: r.done_at,
  }));
  return items.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);
}

export interface CustomerConversation {
  id: string;
  phone: string;
  name: string | null;
  status: "open" | "handed_off";
  lastMessageAt: string;
  messageCount: number;
  lastMessagePreview: string | null;
}

/**
 * Conversaciones del bot de clientes por WhatsApp (lib/agents/customer-bot.ts) — hoy sin ningún lugar
 * visual propio (no está dado de alta como agente de la oficina, a diferencia de Micaela/DM Handler,
 * que es un bot aparte para Instagram), así que se muestra acá, junto al backlog de Ernesto, por la
 * misma razón que ese panel: no abrir un cuarto lugar donde mirar. Va a estar vacío hasta que termine
 * la verificación de Meta Business Manager y entren mensajes reales.
 */
export async function loadCustomerConversations(): Promise<CustomerConversation[]> {
  const db = supabaseAdmin();
  const [{ data: convos }, { data: msgs }] = await Promise.all([
    db
      .from("customer_conversations")
      .select("id, phone, name, status, last_message_at")
      .order("last_message_at", { ascending: false })
      .returns<{ id: string; phone: string; name: string | null; status: "open" | "handed_off"; last_message_at: string }[]>(),
    db
      .from("customer_messages")
      .select("conversation_id, body, created_at")
      .order("created_at", { ascending: true })
      .returns<{ conversation_id: string; body: string; created_at: string }[]>(),
  ]);

  const byConvo = new Map<string, { count: number; lastBody: string }>();
  for (const m of msgs ?? []) {
    const cur = byConvo.get(m.conversation_id) ?? { count: 0, lastBody: "" };
    cur.count += 1;
    cur.lastBody = m.body; // ordenado asc: la última escritura es la más reciente
    byConvo.set(m.conversation_id, cur);
  }

  return (convos ?? []).map((c) => ({
    id: c.id,
    phone: c.phone,
    name: c.name,
    status: c.status,
    lastMessageAt: c.last_message_at,
    messageCount: byConvo.get(c.id)?.count ?? 0,
    lastMessagePreview: byConvo.get(c.id)?.lastBody ?? null,
  }));
}

export interface CustomerMessageRow {
  id: string;
  role: "customer" | "bot";
  body: string;
  createdAt: string;
}

/** Hilo completo de una conversación puntual — se pide solo cuando Nacho la abre, no de entrada. */
export async function loadCustomerMessages(conversationId: string): Promise<CustomerMessageRow[]> {
  const { data } = await supabaseAdmin()
    .from("customer_messages")
    .select("id, role, body, created_at")
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: true })
    .returns<{ id: string; role: "customer" | "bot"; body: string; created_at: string }[]>();
  return (data ?? []).map((m) => ({ id: m.id, role: m.role, body: m.body, createdAt: m.created_at }));
}

export interface VideoClip {
  id: string;
  driveFileName: string;
  status: "pending" | "processing" | "done" | "error";
  productHint: string | null;
  outputUrl: string | null;
  errorMessage: string | null;
  createdAt: string;
  processedAt: string | null;
}

/** Los clips de Franco (Video Editor), más recientes primero — un card por clip, nunca markdown. */
export async function loadVideoClips(limit = 20): Promise<VideoClip[]> {
  const { data } = await supabaseAdmin()
    .from("video_clips")
    .select("id, drive_file_name, status, product_hint, output_url, error_message, created_at, processed_at")
    .order("created_at", { ascending: false })
    .limit(limit)
    .returns<
      {
        id: string;
        drive_file_name: string;
        status: VideoClip["status"];
        product_hint: string | null;
        output_url: string | null;
        error_message: string | null;
        created_at: string;
        processed_at: string | null;
      }[]
    >();
  return (data ?? []).map((r) => ({
    id: r.id,
    driveFileName: r.drive_file_name,
    status: r.status,
    productHint: r.product_hint,
    outputUrl: r.output_url,
    errorMessage: r.error_message,
    createdAt: r.created_at,
    processedAt: r.processed_at,
  }));
}

export type { ReelScoutFindings };

/** Los hallazgos de Renata, ya estructurados (de su última corrida). */
export async function loadReelScoutReport(): Promise<{ date: string; findings: ReelScoutFindings } | null> {
  const rep = await latestReport(supabaseAdmin(), "reel-scout", "BNB");
  if (!rep) return null;
  const raw = (rep.raw_data_json ?? {}) as Partial<ReelScoutFindings>;
  return {
    date: rep.date,
    findings: {
      foundReferences: raw.foundReferences ?? false,
      references: raw.references ?? [],
      patterns: raw.patterns ?? [],
      todayAction: raw.todayAction ?? "",
    },
  };
}

export type { AdsScoutAd };

/** Los anuncios que Bianca analizó en su última corrida, ya con la captura y el análisis de cada uno. */
export async function loadAdsScoutReport(): Promise<{ date: string; ads: AdsScoutAd[] } | null> {
  const rep = await latestReport(supabaseAdmin(), "ads-scout", "BNB");
  if (!rep) return null;
  const raw = (rep.raw_data_json ?? {}) as { ads?: AdsScoutAd[] };
  return { date: rep.date, ads: raw.ads ?? [] };
}

export interface Highlight { label: string; value: string }

/** Los datos sueltos (dólar, BTC, Fed...) que Mateo sacó de su propio informe, más el informe completo. */
export async function loadGlobalHighlights(): Promise<{ date: string; highlights: Highlight[]; markdown: string } | null> {
  const rep = await latestReport(supabaseAdmin(), "global-analyst", "GLOBAL");
  if (!rep) return null;
  const raw = (rep.raw_data_json ?? {}) as { highlights?: Highlight[] };
  return { date: rep.date, highlights: raw.highlights ?? [], markdown: rep.content_markdown };
}

export interface CompetitorPrice { competitor: string; item: string; price: string }

/** Los precios comparables que Sofía sacó de su propio informe, más el informe completo. */
export async function loadCompetitorPrices(context: BusinessContext): Promise<{ date: string; prices: CompetitorPrice[]; markdown: string } | null> {
  const rep = await latestReport(supabaseAdmin(), "competitor-scraper", context);
  if (!rep) return null;
  const raw = (rep.raw_data_json ?? {}) as { prices?: CompetitorPrice[] };
  return { date: rep.date, prices: raw.prices ?? [], markdown: rep.content_markdown };
}

/** Nacho elige a mano qué proveedor gana para este producto, aunque no sea el más barato. Aplica al toque, como "Corregir". */
export async function selectSupplierForProduct(updateId: string, quote: ComparisonQuote): Promise<ActionResult> {
  try {
    await selectSupplierForProductDb(supabaseAdmin(), updateId, quote);
    revalidatePath("/");
    return { ok: true, message: `Aplicado: ${quote.supplierName} US$ ${quote.cost}` };
  } catch (err) {
    return fail(err);
  }
}

/** Lo que Lucas interpretó hoy de un proveedor puntual, para revisar antes de mandarlo a Martín. */
export async function loadSupplierQuotes(supplierId: string): Promise<SupplierQuote[]> {
  return supplierQuotesToday(supabaseAdmin(), supplierId, todayArt());
}

/** Corrige una cotización puntual (antes de que Martín la compare), y Lucas lo aprende para ese proveedor. */
export async function correctSupplierQuote(quoteId: string, listedUnitPrice: number): Promise<ActionResult> {
  try {
    if (!Number.isFinite(listedUnitPrice) || listedUnitPrice <= 0) return { ok: false, message: "Precio inválido" };
    await correctQuote(supabaseAdmin(), quoteId, listedUnitPrice);
    return { ok: true, message: "Corregido" };
  } catch (err) {
    return fail(err);
  }
}

/** Suma un remitente nuevo (número mal cargado o canal) como proveedor activo. */
export async function approveSender(sender: string, name: string | null): Promise<ActionResult> {
  try {
    await approvePendingSender(supabaseAdmin(), sender, name?.trim() || null);
    return { ok: true, message: "Sumado como proveedor" };
  } catch (err) {
    return fail(err);
  }
}

/** Vincula un remitente nuevo (canal, comunidad o número alternativo) a un proveedor que ya tenías cargado. */
export async function linkSender(sender: string, supplierId: string): Promise<ActionResult> {
  try {
    await linkPendingSenderToSupplier(supabaseAdmin(), sender, supplierId);
    return { ok: true, message: "Vinculado al proveedor" };
  } catch (err) {
    return fail(err);
  }
}

/** Descarta un remitente nuevo sin sumarlo (p. ej. una consulta de cliente). */
export async function dismissSender(sender: string): Promise<ActionResult> {
  try {
    await dismissPendingSender(supabaseAdmin(), sender);
    return { ok: true, message: "Descartado" };
  } catch (err) {
    return fail(err);
  }
}

/** Suma un proveedor por vez: no toca a los demás (a diferencia de saveSuppliers). */
export async function addSupplier(phone: string, name: string): Promise<ActionResult> {
  try {
    const r = await addSupplierDb(supabaseAdmin(), phone, name.trim() || null);
    return r.ok ? { ok: true, message: "Proveedor sumado" } : { ok: false, message: r.reason };
  } catch (err) {
    return fail(err);
  }
}

/** Da de baja un proveedor puntual (conserva reglas e historial). */
export async function removeSupplier(id: string): Promise<ActionResult> {
  try {
    await removeSupplierDb(supabaseAdmin(), id);
    return { ok: true, message: "Proveedor dado de baja" };
  } catch (err) {
    return fail(err);
  }
}

export async function saveSuppliers(text: string): Promise<ActionResult> {
  try {
    const r = await saveSupplierList(supabaseAdmin(), text);
    return { ok: true, message: `${r.active} proveedores activos${r.deactivated ? `, ${r.deactivated} desactivados` : ""}` };
  } catch (err) {
    return fail(err);
  }
}

export async function saveRules(id: string, discount: string, notes: string): Promise<ActionResult> {
  try {
    const n = discount.trim() === "" ? null : Number(discount.replace(",", "."));
    await saveSupplierRules(supabaseAdmin(), id, { unit_discount_usd: n, notes });
    return { ok: true, message: "Reglas guardadas" };
  } catch (err) {
    return fail(err);
  }
}

/**
 * "Aplicar todo lo recomendado": una sola aprobación para todo lo que Martín dejó esperando hoy.
 * Es el paso que de verdad modifica NexiOS y el hub; nada se aplica sin pasar por acá o por el OK de a uno.
 */
export async function applyAllRecommended(): Promise<ActionResult> {
  try {
    const db = supabaseAdmin();
    const r = await confirmAllUpdates(db, todayArt());
    if (r.categories.length) {
      await syncProductsFromNexios(db);
      regenerateBannersAfterResponse(r.categories.filter(isCategory));
    }
    revalidatePath("/");
    return r.applied === 0
      ? { ok: true, message: "No había nada esperando" }
      : { ok: true, message: `${r.applied} aplicados, ${r.categories.length} ${r.categories.length === 1 ? "historia" : "historias"} actualizadas` };
  } catch (err) {
    return fail(err);
  }
}

/** Si todavía no estaba aplicado, el OK es lo que de verdad modifica NexiOS, el hub y la historia de esa categoría. */
export async function confirmPriceUpdate(id: string): Promise<ActionResult> {
  try {
    const db = supabaseAdmin();
    const r = await confirmUpdate(db, id);
    if (r.applied && r.category && isCategory(r.category)) {
      await syncProductsFromNexios(db);
      regenerateBannersAfterResponse([r.category]);
    }
    revalidatePath("/");
    return { ok: true, message: r.applied ? "Aplicado" : "Confirmado" };
  } catch (err) {
    return fail(err);
  }
}

/** Corrige, actualiza el costo y regenera la historia de esa categoría. */
export async function correctPriceUpdate(id: string, listedUnitPrice: number): Promise<ActionResult> {
  try {
    if (!Number.isFinite(listedUnitPrice) || listedUnitPrice <= 0) return { ok: false, message: "Precio inválido" };
    const db = supabaseAdmin();
    const r = await correctUpdate(db, id, listedUnitPrice);
    if (r.category && isCategory(r.category)) {
      await syncProductsFromNexios(db);
      regenerateBannersAfterResponse([r.category]);
    }
    revalidatePath("/");
    return { ok: true, message: `Costo US$ ${r.cost}${r.newPrice != null ? ` · precio US$ ${r.newPrice}` : ""}. Lo voy a recordar para este proveedor.` };
  } catch (err) {
    return fail(err);
  }
}

export interface PendingPriceUpdate {
  id: string;
  category: Category;
  model: string;
  capacity: string | null;
  previousCost: number | null;
  newCost: number;
  supplierName: string | null;
  /** Ya lo confirmaste hoy: el panel lo muestra en verde en vez de sacarlo de la lista. */
  confirmed: boolean;
}

export interface CatalogManagerData {
  date: string;
  auto: boolean;
  hidden: number;
  shown: number;
  pendingPriceUpdates: PendingPriceUpdate[];
  pendingVisibility: PendingVisibility[];
  newModels: PendingNewModel[];
}

/**
 * Los productos YA creados que Martín dejó esperando tu confirmación de costo (precio anterior ->
 * nuevo), para mostrarlos ANTES de los modelos nuevos a crear: primero lo que ya existe, al final lo
 * que falta cargar. Vivo (no del informe de Bruno) para que se vea al toque, igual que el panel de
 * Martín. También trae lo que ya confirmaste HOY (no solo lo pendiente): si no, cerrar y volver a
 * abrir el panel hacía que el ítem recién habilitado desapareciera en vez de quedar en verde.
 */
async function pendingPriceUpdatesToday(db: ReturnType<typeof supabaseAdmin>): Promise<PendingPriceUpdate[]> {
  const { data: rows } = await db
    .from("price_updates")
    .select("id, category, model, capacity, previous_cost_usd, detected_cost_usd, supplier_id, review_status")
    .eq("status", "detected")
    .in("review_status", ["pending", "confirmed", "corrected"])
    .gte("created_at", `${todayArt()}T00:00:00-03:00`)
    .returns<{ id: string; category: Category; model: string; capacity: string | null; previous_cost_usd: number | null; detected_cost_usd: number; supplier_id: string | null; review_status: string }[]>();
  if (!rows?.length) return [];

  const supplierIds = [...new Set(rows.map((r) => r.supplier_id).filter((v): v is string => !!v))];
  const supplierNames = new Map<string, string>();
  if (supplierIds.length) {
    const { data: sup } = await db.from("suppliers").select("id, name, phone").in("id", supplierIds);
    for (const s of sup ?? []) supplierNames.set(s.id, s.name ?? s.phone);
  }

  return rows
    .map((r): PendingPriceUpdate => ({
      id: r.id, category: r.category, model: r.model, capacity: r.capacity,
      previousCost: r.previous_cost_usd == null ? null : Number(r.previous_cost_usd),
      newCost: Number(r.detected_cost_usd),
      supplierName: r.supplier_id ? supplierNames.get(r.supplier_id) ?? null : null,
      confirmed: r.review_status !== "pending",
    }))
    .sort((a, b) => `${a.category}:${a.model}`.localeCompare(`${b.category}:${b.model}`));
}

/**
 * Dos proveedores pueden cotizar el mismo modelo nuevo con distinto nivel de detalle: uno escribe
 * "NEO 13" y otro "MacBook NEO A18 Pro 13"" — mismo producto, el segundo tiene más información. Si
 * las palabras de un candidato son un subconjunto exacto de las de otro (misma categoría y
 * capacidad), son el mismo: nos quedamos con el más completo. Nunca junta dos variantes realmente
 * distintas (ninguna es subconjunto exacto de la otra), así que no corre riesgo de mezclar un M4
 * con un M5 por error.
 */
function dedupeNewModelsBySubset(rows: PendingNewModel[]): PendingNewModel[] {
  const groups = new Map<string, PendingNewModel[]>();
  for (const r of rows) {
    const k = `${r.category}|${normalizeCapacity(r.capacity)}`;
    const list = groups.get(k) ?? [];
    list.push(r);
    groups.set(k, list);
  }
  const kept: PendingNewModel[] = [];
  for (const list of groups.values()) {
    const tokenSets = list.map((r) => [...new Set(normalizeModel(r.model).split(/\s+/).filter(Boolean))]);
    const dropped = new Set<number>();
    for (let i = 0; i < list.length; i++) {
      for (let j = 0; j < list.length; j++) {
        if (i === j) continue;
        const a = tokenSets[i], b = tokenSets[j];
        if (a.length < b.length && a.every((t) => b.some((t2) => wordsMatch(t, t2)))) { dropped.add(i); break; }
      }
    }
    list.forEach((r, i) => { if (!dropped.has(i)) kept.push(r); });
  }
  return kept;
}

/**
 * Los modelos nuevos (sin match en el catálogo) que todavía están esperando que los crees. Vivo
 * (no del informe de Bruno): si no, apenas creás uno seguía apareciendo con el botón "Crear" hasta
 * la próxima corrida de Bruno, en vez de desaparecer al toque. También trae los que ya creaste HOY
 * (review_status "confirmed" con reviewed_at de hoy): si no, cerrar y volver a abrir el panel hacía
 * que el que acabás de crear desapareciera en vez de quedar marcado en verde.
 */
async function newModelsToday(db: ReturnType<typeof supabaseAdmin>): Promise<PendingNewModel[]> {
  const NEW_MODEL_COLS = "id, category, model, capacity, chip, cellular, inches, screen_mm, edition, detected_cost_usd, supplier_id";
  interface NewModelRow { id: string; category: Category; model: string; capacity: string | null; chip: string | null; cellular: boolean; inches: number | null; screen_mm: number | null; edition: string | null; detected_cost_usd: number; supplier_id: string | null }
  const [{ data: pending }, { data: doneToday }] = await Promise.all([
    db
      .from("price_updates")
      .select(NEW_MODEL_COLS)
      .eq("status", "new_model")
      .eq("review_status", "pending")
      .returns<NewModelRow[]>(),
    db
      .from("price_updates")
      .select(NEW_MODEL_COLS)
      .eq("status", "new_model")
      .eq("review_status", "confirmed")
      .gte("reviewed_at", `${todayArt()}T00:00:00-03:00`)
      .returns<NewModelRow[]>(),
  ]);
  const rows = [...(pending ?? []).map((r) => ({ ...r, confirmed: false })), ...(doneToday ?? []).map((r) => ({ ...r, confirmed: true }))];
  if (!rows.length) return [];

  const supplierIds = [...new Set(rows.map((r) => r.supplier_id).filter((v): v is string => !!v))];
  const supplierNames = new Map<string, string>();
  if (supplierIds.length) {
    const { data: sup } = await db.from("suppliers").select("id, name, phone").in("id", supplierIds);
    for (const s of sup ?? []) supplierNames.set(s.id, s.name ?? s.phone);
  }

  const catalog = (await fetchCatalog()) ?? [];
  const mapped = rows.map((r): PendingNewModel => {
    const margin = averageMargin(catalog, r.category);
    const cost = Number(r.detected_cost_usd);
    return {
      id: r.id, category: r.category, model: r.model, capacity: r.capacity,
      chip: r.chip, cellular: r.cellular, inches: r.inches, screenMm: r.screen_mm, edition: r.edition,
      detectedCostUsd: cost,
      supplierName: r.supplier_id ? supplierNames.get(r.supplier_id) ?? null : null,
      suggestedMargin: margin, suggestedPrice: margin == null ? null : cost + margin,
      confirmed: r.confirmed,
    };
  });
  // El dedupe por subconjunto solo corre sobre lo pendiente: un ítem ya confirmado no se tiene
  // que tragar a uno pendiente (ni al revés), cada uno se decide por separado.
  const pendingOnly = dedupeNewModelsBySubset(mapped.filter((m) => !m.confirmed));
  return [...pendingOnly, ...mapped.filter((m) => m.confirmed)].sort((a, b) => `${a.category}:${a.model}`.localeCompare(`${b.category}:${b.model}`));
}

/**
 * Lo que Bruno dejó pendiente en su último informe, pero chequeado contra el estado REAL de NexiOS:
 * esa lista queda congelada hasta la próxima corrida de Bruno, así que sin esto un ítem ya aplicado
 * (clic en Habilitar/Ocultar) seguía apareciendo como pendiente — la acción se guardaba bien, pero
 * el panel mostraba siempre la foto vieja.
 */
async function reconcilePendingVisibility(rows: PendingVisibility[]): Promise<PendingVisibility[]> {
  if (!rows.length) return rows;
  // onlyVisible: false — justo lo que estamos chequeando es si algo oculto sigue oculto; con el
  // default (solo visibles) una fila oculta no aparecía en catalog, visibleById.get(id) daba
  // undefined, y el filtro de abajo la descartaba SIEMPRE (el "show" pendiente desaparecía del
  // panel aunque siguiera sin mostrarse).
  const catalog = (await fetchCatalog({ onlyVisible: false })) ?? [];
  const visibleById = new Map(catalog.map((r) => [r.id, r.public_visible]));
  return rows.filter((r) => {
    const visible = visibleById.get(r.id);
    if (visible == null) return false;
    return r.action === "show" ? !visible : visible;
  });
}

/** El panel de Bruno: precios de productos existentes para confirmar, cambios de visibilidad, y al final los modelos nuevos para cargar. */
export async function loadCatalogManagerPanel(): Promise<CatalogManagerData> {
  const db = supabaseAdmin();
  const auto = await getSetting<boolean>(db, "catalog_manager_auto", false);
  const [pendingPriceUpdates, newModels] = await Promise.all([pendingPriceUpdatesToday(db), newModelsToday(db)]);
  const rep = await latestReport(db, "catalog-manager", "BNB");
  if (!rep) return { date: todayArt(), auto, hidden: 0, shown: 0, pendingPriceUpdates, pendingVisibility: [], newModels };
  const raw = (rep.raw_data_json ?? {}) as { hidden?: number; shown?: number; pendingVisibility?: PendingVisibility[] };
  const pendingVisibility = await reconcilePendingVisibility(raw.pendingVisibility ?? []);
  return { date: rep.date, auto, hidden: raw.hidden ?? 0, shown: raw.shown ?? 0, pendingPriceUpdates, pendingVisibility, newModels };
}

/** El switch del panel de Bruno: vos decidís cuándo pasa de confirmar uno por uno a automático. */
export async function setCatalogManagerAuto(auto: boolean): Promise<ActionResult> {
  try {
    await supabaseAdmin().from("hub_settings").upsert({ key: "catalog_manager_auto", value: auto, updated_at: new Date().toISOString() });
    revalidatePath("/");
    return { ok: true, message: auto ? "Modo automático activado" : "Modo manual activado" };
  } catch (err) {
    return fail(err);
  }
}

/** Confirmás un cambio de visibilidad (mostrar u ocultar) uno por uno: recién ahí se toca NexiOS. */
export async function applyCatalogVisibility(id: string, action: "hide" | "show"): Promise<ActionResult> {
  try {
    const nx = nexios();
    if (!nx) return { ok: false, message: "Falta la conexión con NexiOS" };
    const { error } = await nx.from("price_catalog").update({ public_visible: action === "show", updated_at: new Date().toISOString() }).eq("id", id);
    if (error) return fail(new Error(error.message));
    revalidatePath("/");
    return { ok: true, message: action === "show" ? "Mostrado de nuevo" : "Ocultado" };
  } catch (err) {
    return fail(err);
  }
}

/**
 * Atributos de NexiOS para un modelo nuevo, cuando no hay ninguna fila hermana de la que copiarlos
 * (createCatalogProduct). NexiOS NUNCA guarda esto en el nombre: el diámetro de Apple Watch va en
 * attributes.screen ("40mm"), el chip y las pulgadas de iPad/MacBook en attributes.chip/screen, y la
 * conectividad celular (+Cell) en attributes.connectivity — "GPS"/"GPS + Cellular" para Watch,
 * "WiFi"/"WiFi + Cellular" para iPad.
 */
function buildAttributes(
  device: string,
  u: { chip: string | null; cellular: boolean; inches: number | null; screen_mm: number | null; ram_gb: number | null; edition: string | null },
): NexiosCatalogRow["attributes"] {
  const attrs: NonNullable<NexiosCatalogRow["attributes"]> = {};
  if (device === "apple_watch") {
    if (u.screen_mm) attrs.screen = `${u.screen_mm}mm`;
    attrs.connectivity = u.cellular ? "GPS + Cellular" : "GPS";
  } else if (device === "ipad" || device === "macbook") {
    if (u.chip) attrs.chip = u.chip;
    if (u.inches) attrs.screen = `${u.inches}"`;
    if (u.ram_gb) attrs.ram = `${u.ram_gb}GB`;
    if (device === "ipad" && u.cellular) attrs.connectivity = "WiFi + Cellular";
  } else if (device === "console") {
    if (u.edition) attrs.edition = u.edition;
  }
  return Object.keys(attrs).length ? attrs : null;
}

/**
 * Nacho confirma un modelo nuevo: se crea la fila en NexiOS (fuente real) con el margen sugerido
 * por Bruno, se sincroniza al hub y se regenera el banner de esa categoría. Como con cualquier otro
 * precio, nada se crea sin este click.
 */
export async function createCatalogProduct(updateId: string): Promise<ActionResult> {
  try {
    const db = supabaseAdmin();
    const { data: u } = await db
      .from("price_updates")
      .select("id, category, model, capacity, chip, cellular, inches, screen_mm, edition, ram_gb, detected_cost_usd")
      .eq("id", updateId)
      .single<{
        id: string; category: string; model: string; capacity: string | null;
        chip: string | null; cellular: boolean; inches: number | null; screen_mm: number | null; edition: string | null; ram_gb: number | null;
        detected_cost_usd: number;
      }>();
    if (!u) return { ok: false, message: "No encontré esa recomendación" };
    if (!isCategory(u.category)) return { ok: false, message: "Categoría inválida" };

    const nx = nexios();
    if (!nx) return { ok: false, message: "Falta la conexión con NexiOS" };

    const device = CATEGORY_TO_DEVICE[u.category as Category];
    // onlyVisible: false — el "sibling" de la misma familia (de abajo) puede estar oculto hoy por
    // falta de cotización; si no lo vemos, se crea un producto duplicado en vez de reusar su texto.
    const catalog = (await fetchCatalog({ onlyVisible: false })) ?? [];
    const margins = catalog.filter((r) => r.device_type === device && r.margin_usd != null).map((r) => r.margin_usd as number);
    const margin = margins.length ? Math.round(margins.reduce((a, b) => a + b, 0) / margins.length) : 0;
    const cost = Number(u.detected_cost_usd);
    const price = cost + margin;

    // Si ya hay otra fila del mismo modelo (misma familia, ignorando la capacidad — ej. "18 Pro"
    // 256GB y 512GB ya cargados, esto es el 1TB), usamos el MISMO texto y atributos que esa fila en
    // vez del texto que armó Lucas/Martín: si no, NexiOS guarda "iPhone 18 Pro" para el nuevo y "18
    // Pro" para los viejos, y quedan como dos productos distintos en vez de variantes del mismo.
    const familyKey = entryKey(u.category as Category, u.model, null, u.chip, u.inches, u.cellular, u.screen_mm, u.edition);
    const sibling = catalog.find(
      (r) => DEVICE_TO_CATEGORY[r.device_type] === u.category && entryKey(u.category as Category, catalogModelText(r), null) === familyKey,
    );
    const model = sibling?.model ?? u.model;
    // Sin una fila hermana de la que copiar attributes, los armamos acá: NexiOS guarda el chip, las
    // pulgadas, el diámetro de Apple Watch y la conectividad celular en atributos propios, NUNCA en
    // el nombre — antes esto quedaba null y lo que Lucas/Martín detectaron se perdía (o, peor, se
    // guardaba pegado al nombre si nadie lo había separado río arriba).
    const attributes = sibling?.attributes ?? buildAttributes(device, u);

    const { data: row, error } = await nx
      .from("price_catalog")
      .insert({
        organization_id: NEXIOS_ORG_ID, device_type: device, model, capacity: u.capacity, attributes,
        condition: "new_sealed", cost_usd: cost, margin_usd: margin, price_usd: price,
        is_active: true, public_visible: true,
      })
      .select("id")
      .single<{ id: string }>();
    if (error || !row) return fail(new Error(`No pude crear en NexiOS: ${error?.message}`));

    await db
      .from("price_updates")
      .update({ nexios_catalog_id: row.id, status: "applied", review_status: "confirmed", new_price_usd: price, applied_at: new Date().toISOString() })
      .eq("id", updateId);

    await syncProductsFromNexios(db);
    regenerateBannersAfterResponse([u.category]);
    revalidatePath("/");
    return { ok: true, message: `Creado: US$ ${cost} + margen US$ ${margin} = US$ ${price}` };
  } catch (err) {
    return fail(err);
  }
}
