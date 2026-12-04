import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Proveedores. Regla del dueño: SOLO se procesan los remitentes que Nacho cargó a mano
 * (tabla suppliers con active = true, o hub_settings.supplier_senders). Todo lo demás se ignora.
 */

export interface Supplier {
  id: string;
  phone: string;
  /** Canal, comunidad o número alternativo del mismo proveedor (normalizado, sin "@..."). Nunca se adivina: se vincula a mano la primera vez que escribe. */
  channel_id: string | null;
  name: string | null;
  rules: Record<string, unknown>;
  active: boolean;
  first_seen_at: string;
  last_seen_at: string;
  messages_count: number;
}

/** "5492257123456:12@s.whatsapp.net" → "5492257123456". */
export function normalizePhone(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw.split("@")[0].split(":")[0].replace(/\D/g, "");
}

/** Clave de comparación: los últimos 10 dígitos (iguala +54 9 2257…, 54 2257… y 2257… sin prefijos). */
export function phoneKey(raw: string | null | undefined): string {
  return normalizePhone(raw).slice(-10);
}

export async function listSuppliers(db: SupabaseClient): Promise<Supplier[]> {
  const { data } = await db.from("suppliers").select("*").order("name", { ascending: true, nullsFirst: false }).returns<Supplier[]>();
  return data ?? [];
}

/**
 * ¿Este remitente es un proveedor cargado por Nacho? Devuelve la fila (creándola si solo estaba en
 * supplier_senders). Matchea por teléfono O por channel_id: un canal de WhatsApp no tiene teléfono
 * (WhatsApp no lo expone hasta el primer mensaje) y un proveedor puede postear desde un número
 * distinto al que Nacho tiene cargado; en ambos casos se vincula a mano una vez desde el panel.
 */
export async function findAllowedSupplier(db: SupabaseClient, sender: string): Promise<Supplier | null> {
  const channelId = normalizePhone(sender);
  const key = phoneKey(sender);
  const all = await listSuppliers(db);
  const hit = all.find((s) => (channelId && s.channel_id === channelId) || (key.length >= 8 && phoneKey(s.phone) === key));
  if (hit) return hit.active ? hit : null;
  if (key.length < 8) return null;

  const { data: setting } = await db.from("hub_settings").select("value").eq("key", "supplier_senders").maybeSingle<{ value: unknown }>();
  const senders = Array.isArray(setting?.value) ? (setting.value as unknown[]).map(String) : [];
  if (!senders.some((n) => phoneKey(n) === key)) return null;
  const { data: created } = await db
    .from("suppliers")
    .upsert({ phone: normalizePhone(sender), active: true }, { onConflict: "phone" })
    .select("*")
    .single<Supplier>();
  return created ?? null;
}

/**
 * Guarda la lista que Nacho edita en el panel: una línea por proveedor, "número" o "número, nombre".
 * Los de la lista quedan activos; los que se sacaron quedan inactivos (no se borran: conservan reglas e historial).
 * hub_settings.supplier_senders queda sincronizado con los números activos.
 */
export async function saveSupplierList(db: SupabaseClient, text: string): Promise<{ active: number; deactivated: number }> {
  const entries = new Map<string, { phone: string; name: string | null }>();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^([+\d][\d\s\-().+]*)(?:[,;:\t]\s*(.+))?$/);
    if (!m) continue;
    const phone = normalizePhone(m[1]);
    if (phoneKey(phone).length < 8) continue;
    entries.set(phoneKey(phone), { phone, name: m[2]?.trim() || null });
  }
  const existing = await listSuppliers(db);
  const byKey = new Map(existing.map((s) => [phoneKey(s.phone), s]));

  for (const [key, e] of entries) {
    const prev = byKey.get(key);
    if (prev) {
      await db.from("suppliers").update({ active: true, ...(e.name ? { name: e.name } : {}) }).eq("id", prev.id);
    } else {
      await db.from("suppliers").insert({ phone: e.phone, name: e.name, active: true });
    }
  }
  const toOff = existing.filter((s) => s.active && !entries.has(phoneKey(s.phone)));
  if (toOff.length) await db.from("suppliers").update({ active: false }).in("id", toOff.map((s) => s.id));

  await db.from("hub_settings").upsert({ key: "supplier_senders", value: [...entries.values()].map((e) => e.phone), updated_at: new Date().toISOString() });
  return { active: entries.size, deactivated: toOff.length };
}

/** Reglas editables de un proveedor (descuento por unidad y notas). */
export async function saveSupplierRules(db: SupabaseClient, id: string, input: { unit_discount_usd?: number | null; bulk_pricing?: string; notes?: string }) {
  const { data } = await db.from("suppliers").select("rules").eq("id", id).single<{ rules: Record<string, unknown> }>();
  const rules = { ...(data?.rules ?? {}) };
  if (input.unit_discount_usd == null || Number.isNaN(input.unit_discount_usd) || input.unit_discount_usd === 0) delete rules.unit_discount_usd;
  else rules.unit_discount_usd = input.unit_discount_usd;
  if (input.bulk_pricing !== undefined) rules.bulk_pricing = input.bulk_pricing;
  if (input.notes !== undefined) rules.notes = input.notes;
  await db.from("suppliers").update({ rules }).eq("id", id);
}

// ---------------------------------------------------------------------------
// Remitentes nuevos: un número mal cargado o un CANAL de difusión que Nacho
// no podía anotar de antemano (WhatsApp no entrega el JID de un canal hasta
// que llega el primer mensaje). Se muestran en el panel para sumarlos con un toque.
// ---------------------------------------------------------------------------

export type DmClassification = "rutinario" | "venta_caliente" | "derivar";

export interface PendingSender {
  sender: string;
  kind: "phone" | "channel";
  sender_name: string | null;
  last_body: string | null;
  messages_count: number;
  first_seen_at: string;
  last_seen_at: string;
  /** Borrador que preparaba Micaela (DM Handler, dado de baja el 04-12-2026 — Fede atiende WhatsApp
   *  directo). Campos dormidos: nadie los escribe más, quedan por si se retoma más adelante. */
  draft_reply: string | null;
  draft_classification: DmClassification | null;
  draft_note: string | null;
  draft_generated_at: string | null;
}

/** "120363...@newsletter" → canal (WhatsApp Channels); el resto es un número. */
export function senderKind(raw: string | null | undefined): "phone" | "channel" {
  return raw?.includes("@newsletter") ? "channel" : "phone";
}

/**
 * Números a ignorar del todo: ni precios, ni bot de clientes, ni panel. Pensado para el celu
 * PERSONAL de un proveedor (donde Nacho le hace pedidos uno a uno) — no es su canal de difusión, así
 * que no tiene listas que leer, y tampoco es un cliente, así que no tiene que recibir respuestas del
 * bot ni aparecer mezclado en el panel de conversaciones. hub_settings.ignored_senders, un número
 * por línea.
 */
export async function isIgnoredSender(db: SupabaseClient, sender: string): Promise<boolean> {
  const key = phoneKey(sender);
  if (key.length < 8) return false;
  const { data } = await db.from("hub_settings").select("value").eq("key", "ignored_senders").maybeSingle<{ value: unknown }>();
  const list = Array.isArray(data?.value) ? (data.value as { phone?: string }[]) : [];
  return list.some((n) => phoneKey(n?.phone) === key);
}

/** Suma un número a la lista de ignorados (o lo deja si ya estaba). */
export async function addIgnoredSender(db: SupabaseClient, rawPhone: string, label: string | null): Promise<void> {
  const phone = normalizePhone(rawPhone);
  const { data } = await db.from("hub_settings").select("value").eq("key", "ignored_senders").maybeSingle<{ value: unknown }>();
  const list = Array.isArray(data?.value) ? (data.value as { phone: string; label: string | null }[]) : [];
  const key = phoneKey(phone);
  if (list.some((n) => phoneKey(n.phone) === key)) return;
  await db.from("hub_settings").upsert({ key: "ignored_senders", value: [...list, { phone, label }], updated_at: new Date().toISOString() });
}

/** Registra que vimos este remitente sin aprobar (no toca precios: es solo para que Nacho lo vea y decida). */
export async function notePendingSender(db: SupabaseClient, raw: string, senderName: string | null, body: string): Promise<void> {
  const kind = senderKind(raw);
  const key = normalizePhone(raw);
  if (!key) return;
  const { data: prev } = await db.from("pending_senders").select("messages_count").eq("sender", key).maybeSingle<{ messages_count: number }>();
  await db.from("pending_senders").upsert({
    sender: key,
    kind,
    sender_name: senderName,
    last_body: body.slice(0, 400),
    messages_count: (prev?.messages_count ?? 0) + 1,
    last_seen_at: new Date().toISOString(),
  });
}

export async function listPendingSenders(db: SupabaseClient): Promise<PendingSender[]> {
  const { data } = await db.from("pending_senders").select("*").order("last_seen_at", { ascending: false }).limit(20).returns<PendingSender[]>();
  return data ?? [];
}

/** Guarda lo que Micaela preparó para este mensaje. Nunca se envía solo: queda para que Nacho lo copie o lo corrija. */
export async function saveDraftReply(
  db: SupabaseClient,
  sender: string,
  draft: { classification: DmClassification; note: string; reply: string | null },
): Promise<void> {
  await db
    .from("pending_senders")
    .update({
      draft_reply: draft.reply,
      draft_classification: draft.classification,
      draft_note: draft.note,
      draft_generated_at: new Date().toISOString(),
    })
    .eq("sender", sender);
}

/** Lo suma como proveedor activo y lo saca de la lista de pendientes. */
export async function approvePendingSender(db: SupabaseClient, sender: string, name: string | null): Promise<void> {
  await db.from("suppliers").upsert({ phone: sender, name, active: true }, { onConflict: "phone" });
  await db.from("pending_senders").delete().eq("sender", sender);
}

/**
 * Vincula este remitente (canal, comunidad o número alternativo) a un proveedor YA cargado, en vez
 * de crear uno nuevo. Es la forma correcta de sumar el canal de un proveedor que ya tenés por su
 * número personal: a partir de acá, sus mensajes por ese canal cuentan como del mismo proveedor,
 * con las mismas reglas e historial.
 */
export async function linkPendingSenderToSupplier(db: SupabaseClient, sender: string, supplierId: string): Promise<void> {
  const channelId = normalizePhone(sender);
  await db.from("suppliers").update({ channel_id: channelId, active: true }).eq("id", supplierId);
  await db.from("pending_senders").delete().eq("sender", channelId);
}

/** Lo descarta sin sumarlo (para una consulta de cliente que entró por error). */
export async function dismissPendingSender(db: SupabaseClient, sender: string): Promise<void> {
  await db.from("pending_senders").delete().eq("sender", sender);
}

// ---------------------------------------------------------------------------
// Alta y baja de UN proveedor por vez (botones del panel). A diferencia de
// saveSupplierList, estas nunca tocan a los demás proveedores.
// ---------------------------------------------------------------------------

/** Suma o reactiva un proveedor sin afectar a los demás. */
export async function addSupplier(db: SupabaseClient, rawPhone: string, name: string | null): Promise<{ ok: true } | { ok: false; reason: string }> {
  const phone = normalizePhone(rawPhone);
  const key = phoneKey(phone);
  if (key.length < 8) return { ok: false, reason: "número inválido (necesita al menos 8 dígitos)" };

  await db.from("suppliers").upsert({ phone, active: true, ...(name ? { name } : {}) }, { onConflict: "phone" });

  const { data: setting } = await db.from("hub_settings").select("value").eq("key", "supplier_senders").maybeSingle<{ value: unknown }>();
  const list = Array.isArray(setting?.value) ? (setting.value as unknown[]).map(String) : [];
  if (!list.some((n) => phoneKey(n) === key)) {
    await db.from("hub_settings").upsert({ key: "supplier_senders", value: [...list, phone], updated_at: new Date().toISOString() });
  }
  return { ok: true };
}

/** Desactiva un proveedor puntual (no lo borra: conserva reglas e historial). */
export async function removeSupplier(db: SupabaseClient, id: string): Promise<void> {
  const { data } = await db.from("suppliers").select("phone").eq("id", id).maybeSingle<{ phone: string }>();
  await db.from("suppliers").update({ active: false }).eq("id", id);
  if (data?.phone) {
    const key = phoneKey(data.phone);
    const { data: setting } = await db.from("hub_settings").select("value").eq("key", "supplier_senders").maybeSingle<{ value: unknown }>();
    const list = Array.isArray(setting?.value) ? (setting.value as unknown[]).map(String) : [];
    await db.from("hub_settings").upsert({ key: "supplier_senders", value: list.filter((n) => phoneKey(n) !== key), updated_at: new Date().toISOString() });
  }
}

// ---------------------------------------------------------------------------
// Estado de lectura de hoy: lo único que Lucas tiene que contar es, por
// proveedor, si está esperando, leyendo, o ya leyó y se lo mandó a Martín.
// ---------------------------------------------------------------------------

export type SupplierReadState = "esperando" | "leyendo" | "leido_enviado";

export interface SupplierToday {
  supplier: Supplier;
  state: SupplierReadState;
  quotesToday: number;
}

/**
 * Para cada proveedor activo: sin mensajes hoy → esperando. Con mensajes (aunque ya estén
 * leídos) pero Martín todavía no comparó hoy → leyendo. Después de que Martín corrió hoy → leído y enviado.
 */
export async function suppliersToday(db: SupabaseClient, today: string): Promise<SupplierToday[]> {
  const suppliers = (await listSuppliers(db)).filter((s) => s.active);
  if (!suppliers.length) return [];
  const since = `${today}T00:00:00-03:00`;

  const [{ data: messages }, { data: quotes }, { data: analystRuns }] = await Promise.all([
    // created_at (cuándo lo guardó el hub), no received_at (la fecha original de WhatsApp): un mensaje
    // atrasado que llega recién ahora porque la compu estuvo apagada trae received_at de ayer, pero
    // "hoy" tiene que reflejar que se leyó recién ahora.
    db.from("supplier_messages").select("supplier_id, created_at").gte("created_at", since).not("supplier_id", "is", null),
    db.from("price_quotes").select("supplier_id").eq("quote_date", today),
    db.from("agent_runs").select("id").eq("agent_id", "price-analyst").eq("status", "ok").gte("started_at", since).limit(1),
  ]);
  const sentToday = (analystRuns ?? []).length > 0;

  return suppliers.map((supplier) => {
    const hasMessage = (messages ?? []).some((m) => m.supplier_id === supplier.id);
    const quoteCount = (quotes ?? []).filter((q) => q.supplier_id === supplier.id).length;
    const state: SupplierReadState = !hasMessage ? "esperando" : sentToday ? "leido_enviado" : "leyendo";
    return { supplier, state, quotesToday: quoteCount };
  });
}

export interface SupplierQuote {
  id: string;
  category: string;
  model: string;
  capacity: string | null;
  cost_usd: number;
  original_price_usd: number;
  pricing_basis: string;
  bulk_qty: number | null;
  confidence: number;
  raw_line: string | null;
}

/** Lo que Lucas interpretó hoy de un proveedor puntual, para que Nacho lo revise antes de mandarlo a Martín. */
export async function supplierQuotesToday(db: SupabaseClient, supplierId: string, today: string): Promise<SupplierQuote[]> {
  const { data } = await db
    .from("price_quotes")
    .select("id, category, model, capacity, cost_usd, original_price_usd, pricing_basis, bulk_qty, confidence, raw_line")
    .eq("supplier_id", supplierId)
    .eq("quote_date", today)
    .order("category")
    .order("model")
    .returns<SupplierQuote[]>();
  return (data ?? []).map((q) => ({ ...q, cost_usd: Number(q.cost_usd), original_price_usd: Number(q.original_price_usd) }));
}

/**
 * Corrige lo que Lucas interpretó de UNA cotización, antes de que Martín la compare.
 * `listedUnitPrice` es el precio unitario correcto tal como lo publicó el proveedor; se le resta
 * la regla de descuento del proveedor y se guarda el ejemplo para que Lucas aprenda la próxima vez.
 */
export async function correctQuote(db: SupabaseClient, quoteId: string, listedUnitPrice: number): Promise<void> {
  const { data: q } = await db.from("price_quotes").select("supplier_id, raw_line, model, capacity").eq("id", quoteId).single<{ supplier_id: string | null; raw_line: string | null; model: string; capacity: string | null }>();
  if (!q) throw new Error("No encontré esa cotización");

  let discount = 0;
  let supplier: Supplier | null = null;
  if (q.supplier_id) {
    const { data } = await db.from("suppliers").select("*").eq("id", q.supplier_id).maybeSingle<Supplier>();
    supplier = data;
    discount = Number(supplier?.rules?.unit_discount_usd ?? 0) || 0;
  }
  const cost = Math.max(0, Math.round(listedUnitPrice) - discount);
  await db.from("price_quotes").update({ cost_usd: cost, original_price_usd: Math.round(listedUnitPrice), pricing_basis: "unit", confidence: 1 }).eq("id", quoteId);

  if (supplier && q.raw_line) {
    const prevExamples = Array.isArray((supplier.rules as { examples?: unknown[] })?.examples) ? (supplier.rules as { examples: unknown[] }).examples : [];
    const example = { line: q.raw_line.slice(0, 300), listed_unit_price: Math.round(listedUnitPrice), model: q.model, capacity: q.capacity, at: new Date().toISOString() };
    const rules = { ...(supplier.rules ?? {}), examples: [example, ...prevExamples].slice(0, 10) };
    await db.from("suppliers").update({ rules }).eq("id", supplier.id);
  }
}
