import type { AgentModule } from "@/lib/agents/runtime";
import { applyCost, averageMargin, entryKey, loadCatalogIndex, matchCatalog } from "@/lib/agents/catalog-match";
import { createCatalogRow } from "@/lib/agents/catalog-create";
import { syncProductsFromNexios } from "@/lib/designer/sync";
import { confirmAllUpdates } from "@/lib/price-review";
import { catalogModelText, DEVICE_TO_CATEGORY, fetchCatalog, nexios, nexiosAvailable, type NexiosCatalogRow } from "@/lib/nexios";
import { CATEGORY_LABEL, type Category } from "@/lib/types";

/** Reexportado para no tocar los imports existentes (app/actions.ts) — la definición vive en
 * catalog-match.ts, un módulo "de abajo" que catalog-create.ts también puede importar sin ciclos. */
export { averageMargin };

export interface PendingNewModel {
  id: string;
  category: Category;
  model: string;
  capacity: string | null;
  /** Solo para mostrar en el panel (createCatalogProduct ya los lee aparte de price_updates):
   * model queda limpio, así que sin esto el cartel no distingue un +Cell de 46mm de uno de 42mm. */
  chip: string | null;
  cellular: boolean;
  inches: number | null;
  screenMm: number | null;
  edition: string | null;
  detectedCostUsd: number;
  supplierName: string | null;
  suggestedMargin: number | null;
  suggestedPrice: number | null;
  /** Ya lo creaste hoy: el panel lo muestra en verde en vez de sacarlo de la lista. */
  confirmed: boolean;
}

export interface PendingVisibility {
  id: string;
  action: "hide" | "show";
  category: Category | null;
  model: string;
  capacity: string | null;
  /** Solo para "show": a qué costo y de qué proveedor lo volvieron a cotizar hoy, si lo sabemos. */
  cost: number | null;
  supplierName: string | null;
}

/**
 * Días que un producto tiene que pasar sin que NADIE lo cotice antes de darlo por sin stock.
 *
 * Antes era 3 (margen para absorber una lista parcial de un proveedor, ver el incidente del
 * 13-11-2026 más abajo). Nacho decidió el 25-11-2026 sacar ese margen: prefiere ocultar de más
 * por un día de lista parcial que mostrar en el catálogo público algo que hoy nadie confirmó que
 * hay. El freno de TOPE_OCULTAR sigue de pie como única red de seguridad contra ese escenario.
 */
const DIAS_SIN_COTIZAR = 1;

/** Qué porción del catálogo visible puede ocultar UNA corrida sin que Nacho lo confirme. */
const TOPE_OCULTAR = 0.25;

/**
 * Catalog Manager (Bruno): lo que NO es comparar precios de lo que ya está en el catálogo (eso es
 * Martín). Desde el 02-12-2026, por decisión de Nacho, el catálogo tiene que reflejar SOLO lo que
 * se cotizó, sin pedirle nada a él — las tres reglas son simples y todas automáticas:
 * - Precio nuevo de algo que ya existe y está visible → se actualiza el costo (punto 0).
 * - Precio nuevo de algo que ya existe pero estaba oculto → se actualiza el costo Y se vuelve a
 *   mostrar (showCandidates).
 * - Precio de algo que no está creado → se da de alta con el margen promedio de su categoría y
 *   visible desde el primer momento (createCatalogRow). Antes esto era 100% manual (el botón
 *   "Crear" del panel); ya no.
 * - Algo visible que nadie cotizó hoy → se oculta (hideCandidates), salvo que el freno
 *   TOPE_OCULTAR salte (lista parcial sospechosa: ahí sí queda pendiente de confirmar, única
 *   excepción a "todo automático").
 * - Auditoría de costo (priceAuditFixed, 02-12-2026): Nacho pidió explícitamente que Bruno sea quien
 *   controla que el catálogo refleje lo que le pasó Martín, no que confíe en que cada decisión de
 *   Martín se haya aplicado bien. Por cada producto del catálogo, vuelve a comparar contra la
 *   cotización más barata de HOY (la misma que usa para mostrar/ocultar) y corrige el costo si no
 *   coincide — red de seguridad aparte del punto 0, para el caso en que Martín marcó "sin cambios"
 *   con un costo que en realidad no era el del catálogo (visto en vivo con un Apple Watch SE 3).
 * 0. Aplicar los cambios de costo que Martín dejó pendientes para productos que YA existen en el
 *    catálogo (`status: "detected"`) — desde el 19-11-2026, esto NUNCA pide aprobación: sea para
 *    arriba o para abajo, chico o grande, con poca confianza o sin costo previo para comparar.
 *    `needsReview` (catalog-match.ts) sigue calculando esa heurística solo para que el informe de
 *    Martín rotule "recomendado" vs "mirá con cuidado" — ya no bloquea nada.
 */
export const catalogManager: AgentModule = {
  id: "catalog-manager",
  contexts: ["BNB"],
  requiredEnv: ["NEXIOS_SUPABASE_SERVICE_ROLE_KEY"],
  async run(ctx) {
    if (!nexiosAvailable()) {
      return { markdown: "# Catálogo\n\nFalta NEXIOS_SUPABASE_SERVICE_ROLE_KEY: no puedo leer ni tocar NexiOS.", summary: "sin acceso a NexiOS", data: {} };
    }

    // Punto 0: precios de productos existentes, directo, sin aprobación — independiente del switch
    // de arriba (ese es solo para mostrar/ocultar por stock). Reusa la misma función que el botón
    // "Aplicar todo lo recomendado" del panel de Martín, para no duplicar la lógica de aplicar costo.
    const priceAutoApply = await confirmAllUpdates(ctx.db, ctx.today);

    // onlyVisible: false — Bruno tiene que VER lo que ya está oculto para poder decidir mostrarlo de
    // nuevo; con el default (solo visibles) un producto oculto nunca entraba a showCandidates.
    const catalog = (await fetchCatalog({ onlyVisible: false })) ?? [];

    // Para volver a MOSTRAR algo basta con que lo coticen hoy. Para OCULTARLO se mira la ventana
    // entera de DIAS_SIN_COTIZAR días: un día sin cotizar no es falta de stock.
    const desde = new Date(`${ctx.today}T00:00:00Z`);
    desde.setUTCDate(desde.getUTCDate() - (DIAS_SIN_COTIZAR - 1));
    const desdeISO = desde.toISOString().slice(0, 10);

    const { data: quotesVentana } = await ctx.db
      .from("price_quotes")
      .select("quote_date, category, model, chip, cellular, inches, screen_mm, edition, capacity, cost_usd, supplier_id")
      .gte("quote_date", desdeISO)
      .lte("quote_date", ctx.today)
      .returns<{ quote_date: string; category: Category; model: string; chip: string | null; cellular: boolean; inches: number | null; screen_mm: number | null; edition: string | null; capacity: string | null; cost_usd: number; supplier_id: string | null }[]>();
    // price_quotes no siempre tiene fila para todo lo que Martín sí procesó hoy (ver el bug del
    // 02-12-2026: un Apple Watch Ultra con "+Cell" en el texto pero cellular=false mal detectado no
    // aparecía acá con la clave correcta, y una lista real de hoy terminaba oculta). price_updates
    // es más confiable porque ES la comparación que corrió Martín: sumamos sus claves también, nunca
    // reemplazamos price_quotes por esto.
    const { data: updatesVentana } = await ctx.db
      .from("price_updates")
      .select("created_at, category, model, chip, cellular, inches, screen_mm, edition, capacity, detected_cost_usd, supplier_id")
      .gte("created_at", `${desdeISO}T00:00:00-03:00`)
      .returns<{ created_at: string; category: Category; model: string; chip: string | null; cellular: boolean; inches: number | null; screen_mm: number | null; edition: string | null; capacity: string | null; detected_cost_usd: number; supplier_id: string | null }[]>();

    // Más barata por producto, con quién la cotizó: para "volvió a aparecer" le podemos decir a
    // Nacho a qué precio y de quién, no solo que "alguien lo cotizó de nuevo".
    const quoteInfoByKey = new Map<string, { cost: number; supplierId: string | null }>();
    /** Todo lo cotizado en la ventana: lo que aparezca acá NO se oculta. */
    const cotizadoEnVentana = new Set<string>();
    /** Categorías que algún proveedor cubrió hoy: las demás no se evalúan. */
    const categoriasDeHoy = new Set<Category>();
    for (const q of quotesVentana ?? []) {
      const key = entryKey(q.category, q.model, q.capacity, q.chip, q.inches, q.cellular, q.screen_mm, q.edition);
      cotizadoEnVentana.add(key);
      if (q.quote_date !== ctx.today) continue;
      categoriasDeHoy.add(q.category);
      const prev = quoteInfoByKey.get(key);
      if (!prev || q.cost_usd < prev.cost) quoteInfoByKey.set(key, { cost: q.cost_usd, supplierId: q.supplier_id });
    }
    for (const u of updatesVentana ?? []) {
      const key = entryKey(u.category, u.model, u.capacity, u.chip, u.inches, u.cellular, u.screen_mm, u.edition);
      cotizadoEnVentana.add(key);
      if (u.created_at.slice(0, 10) !== ctx.today) continue;
      categoriasDeHoy.add(u.category);
      const cost = Number(u.detected_cost_usd);
      const prev = quoteInfoByKey.get(key);
      if (!prev || cost < prev.cost) quoteInfoByKey.set(key, { cost, supplierId: u.supplier_id });
    }
    const quotedKeys = new Set(quoteInfoByKey.keys());

    // Nunca tocamos accesorios (device_type "accessory"): Lucas no cotiza eso, no hay forma de saber si hay stock.
    const tracked = catalog.filter((r) => DEVICE_TO_CATEGORY[r.device_type] != null);

    // Auditoría de costo: red de seguridad aparte de Martín. Visto en vivo el 02-12-2026 (Apple
    // Watch SE 3 44mm): su comparación quedó "sin cambios" con un costo viejo aunque GREMIO lo había
    // cotizado más barato ese mismo día — el catálogo nunca se enteró. Acá se vuelve a comparar cada
    // producto (visible u oculto) contra la cotización más barata de HOY que ya tenemos juntada
    // (quoteInfoByKey, de price_quotes + price_updates): si no coincide con lo que está guardado,
    // Bruno lo corrige directo, sin esperar a que Martín lo note. Nacho pidió exactamente esto: que
    // Bruno sea quien controla que el catálogo refleje lo que le pasó Martín, en vez de confiar en
    // que cada decisión de Martín se haya aplicado bien.
    const priceAuditFixed: string[] = [];
    for (const r of tracked) {
      const cat = DEVICE_TO_CATEGORY[r.device_type]!;
      const info = quoteInfoByKey.get(entryKey(cat, catalogModelText(r), r.capacity));
      if (!info) continue;
      const current = r.cost_usd == null ? null : Number(r.cost_usd);
      if (current != null && Math.abs(current - info.cost) < 0.5) continue;
      const margin = r.margin_usd == null ? null : Number(r.margin_usd);
      const newPrice = margin != null ? info.cost + margin : r.price_usd;
      await nexios()!.from("price_catalog").update({ cost_usd: info.cost, price_usd: newPrice, updated_at: new Date().toISOString() }).eq("id", r.id);
      await ctx.db.from("products").update({ cost_usd: info.cost, ...(newPrice != null ? { price_usd: newPrice } : {}) }).eq("nexios_catalog_id", r.id);
      priceAuditFixed.push(`${CATEGORY_LABEL[cat]}: ${catalogModelText(r)}${r.capacity ? " " + r.capacity : ""} (US$ ${current ?? "sin costo"} → US$ ${info.cost})`);
    }

    // Candidatos a mostrar (siempre se evalúan): lo que cotizaron hoy y estaba oculto.
    const showCandidates = tracked.filter((r) => !r.public_visible && quotedKeys.has(entryKey(DEVICE_TO_CATEGORY[r.device_type]!, catalogModelText(r), r.capacity)));

    // Candidatos a ocultar: solo en la corrida de cron, no en cada mensaje (si corriera en cada
    // "ingest" ocultaría productos a los que todavía no les llegó el turno en la difusión).
    //
    // SIN excepción para "recién cargado": hasta el 02-12-2026 un producto recién creado tenía un
    // día de gracia antes de poder ocultarse, pensado para el caso normal (se crea porque alguien
    // lo cotizó HOY). Pero createCatalogRow también da de alta modelos que quedaron pendientes de
    // hace días con el costo de esa cotización vieja (ver reconciliación más abajo) — y ahí la
    // gracia era al revés: dejaba un día entero mostrando como disponible algo que en realidad no
    // cotizó nadie hoy. Regla de Nacho: "lo que no nos envían en el día no tiene que estar visible,
    // significa que no lo puedo conseguir" — sin excepciones, ni para lo recién creado.
    let hideCandidates: NexiosCatalogRow[] = [];
    if (ctx.trigger !== "ingest") {
      hideCandidates = tracked.filter((r) => {
        if (!r.public_visible) return false;
        const cat = DEVICE_TO_CATEGORY[r.device_type]!;
        // Una lista que no cubre la categoría no dice NADA de esa categoría: que hoy hayan
        // cotizado iPhones no significa que no haya PlayStation ni AirPods.
        if (!categoriasDeHoy.has(cat)) return false;
        if (cotizadoEnVentana.has(entryKey(cat, catalogModelText(r), r.capacity))) return false;
        return true;
      });
    }

    // Mostrar y crear son SIEMPRE automáticos desde el 02-12-2026 (decisión de Nacho: el catálogo
    // tiene que reflejar lo que cotizaron los proveedores, sin esperar un click). Ocultar también lo
    // es, salvo que el freno de abajo salte: ahí sí es mejor que una lista parcial de un proveedor
    // vacíe la tienda sola.
    const applied = { shown: 0, hidden: 0 };

    if (showCandidates.length) {
      await nexios()!.from("price_catalog").update({ public_visible: true, updated_at: new Date().toISOString() }).in("id", showCandidates.map((r) => r.id));
      applied.shown = showCandidates.length;
    }

    // Freno de mano: ninguna corrida oculta de una vez más de TOPE_OCULTAR del catálogo visible.
    // Mostrar de más es un precio mal puesto; ocultar de más es una tienda vacía.
    const visibles = tracked.filter((r) => r.public_visible).length;
    const tope = Math.max(3, Math.ceil(visibles * TOPE_OCULTAR));
    const frenado = hideCandidates.length > tope;

    if (hideCandidates.length && !frenado) {
      await nexios()!.from("price_catalog").update({ public_visible: false, updated_at: new Date().toISOString() }).in("id", hideCandidates.map((r) => r.id));
      applied.hidden = hideCandidates.length;
    }

    let pendingVisibility: PendingVisibility[] = [];
    if (frenado) {
      pendingVisibility = hideCandidates.map((r): PendingVisibility => ({
        id: r.id, action: "hide", category: DEVICE_TO_CATEGORY[r.device_type], model: catalogModelText(r), capacity: r.capacity, cost: null, supplierName: null,
      }));
    }

    // Modelos nuevos que Martín dejó pendientes (sin match en el catálogo): también se dan de alta
    // solos, con el margen promedio de su categoría, visibles desde que se crean (misma decisión del
    // 02-12-2026 — antes esto era 100% manual, ver createCatalogRow).
    const { data: pending } = await ctx.db
      .from("price_updates")
      .select("id, category, model, capacity, chip, cellular, inches, screen_mm, edition, ram_gb, detected_cost_usd, supplier_id")
      .eq("status", "new_model")
      .eq("review_status", "pending")
      .returns<{
        id: string; category: Category; model: string; capacity: string | null;
        chip: string | null; cellular: boolean; inches: number | null; screen_mm: number | null; edition: string | null; ram_gb: number | null;
        detected_cost_usd: number; supplier_id: string | null;
      }[]>();

    // "Modelo nuevo" es una foto del día que Martín lo vio por primera vez: si Nacho lo terminó
    // dando de alta por otro lado (o lo creó a mano en NexiOS) sin pasar por el botón "Crear" de
    // ESTA fila puntual, nada volvía a mirarla — quedaba pidiendo crear algo que ya existe para
    // siempre (así aparecieron, entre otros, el iPhone 17e 256GB, AirPods Max y la PS5 1TB Física:
    // los tres ya estaban en el catálogo, con una fila vieja de price_updates sin cerrar). Antes de
    // mostrar la lista, la volvemos a buscar contra el catálogo ACTUAL: si ahora sí machea, se
    // resuelve sola — mismo trato que un precio de un producto existente (costo aplicado directo,
    // sin preguntar) — y desaparece del panel en vez de seguir pidiendo que la crees de nuevo.
    const catalogIndex = await loadCatalogIndex(ctx.db);
    const stillPending: NonNullable<typeof pending> = [];
    let reconciled = 0;
    for (const p of pending ?? []) {
      const entry = matchCatalog(catalogIndex, p.category, p.model, p.capacity, p.chip, p.inches, p.cellular, null, p.screen_mm, p.edition);
      if (entry) {
        // applyCost → updateCatalogCost ya deja el producto visible (ver lib/nexios.ts): si existía
        // oculto, la cotización de hoy también lo vuelve a mostrar.
        await applyCost(ctx.db, entry, Number(p.detected_cost_usd));
        await ctx.db
          .from("price_updates")
          .update({ hub_product_id: entry.hub_id, nexios_catalog_id: entry.nexios_id, status: "unchanged", review_status: "auto" })
          .eq("id", p.id);
        reconciled++;
      } else {
        stillPending.push(p);
      }
    }

    // Alta automática: cada pendiente que sigue sin match se crea con el margen promedio de su
    // categoría y visible de una (createCatalogRow, compartida con el botón "Crear" manual del
    // panel, por si una fila falla acá y hay que reintentarla a mano).
    const created: { label: string; cost: number; margin: number; price: number }[] = [];
    const createFailed: PendingNewModel[] = [];
    for (const p of stillPending) {
      const result = await createCatalogRow(ctx.db, p);
      if (result.ok) {
        created.push({
          label: `${CATEGORY_LABEL[p.category]}: ${result.model}${p.capacity ? " " + p.capacity : ""}`,
          cost: result.cost, margin: result.margin, price: result.price,
        });
      } else {
        createFailed.push({
          id: p.id, category: p.category, model: p.model, capacity: p.capacity,
          chip: p.chip, cellular: p.cellular, inches: p.inches, screenMm: p.screen_mm, edition: p.edition,
          detectedCostUsd: Number(p.detected_cost_usd),
          supplierName: null, suggestedMargin: null, suggestedPrice: null, confirmed: false,
        });
        ctx.log(`no pude crear "${p.model}" ${p.capacity ?? ""}: ${result.error}`);
      }
    }
    if (created.length) await syncProductsFromNexios(ctx.db);

    // Nombre legible de una fila de NexiOS para el detalle debajo de cada conteo (ocultados/
    // mostrados/fallidos): sin esto el informe solo decía "oculté 3" sin decir cuáles 3.
    const fmtRow = (r: NexiosCatalogRow) => {
      const cat = DEVICE_TO_CATEGORY[r.device_type];
      return `${cat ? CATEGORY_LABEL[cat] + ": " : ""}${catalogModelText(r)}${r.capacity ? " " + r.capacity : ""}`;
    };

    const lines: string[] = ["# Catálogo"];
    if (priceAutoApply.applied) {
      lines.push("", `Apliqué ${priceAutoApply.applied} cambio${priceAutoApply.applied === 1 ? "" : "s"} de costo directo, sin esperar tu aprobación (${priceAutoApply.categories.join(", ")}).`);
    }
    if (reconciled) {
      lines.push("", `${reconciled} "modelo${reconciled === 1 ? "" : "s"} nuevo${reconciled === 1 ? "" : "s"}" que quedaron pendientes de otro día ya estaban en el catálogo (los diste de alta por otro lado): les apliqué el costo de hoy y los saqué de la lista.`);
    }
    if (priceAuditFixed.length) {
      lines.push("", `## Costos que no coincidían con lo cotizado hoy (corregidos)`);
      for (const line of priceAuditFixed) lines.push(`- ${line}`);
    }
    if (applied.shown) {
      lines.push("", `Volvieron a mostrarse ${applied.shown} (un proveedor los cotizó de nuevo hoy):`);
      for (const r of showCandidates) lines.push(`- ${fmtRow(r)}`);
    }
    if (ctx.trigger !== "ingest") {
      if (frenado) {
        lines.push("", `**No oculté nada.** La corrida quería ocultar ${hideCandidates.length} de los ${visibles} productos visibles y el tope sin confirmación es ${tope}: cuando pasa eso casi siempre es una lista parcial, no una tienda sin stock. Te los dejé en el panel para confirmar uno por uno:`);
        for (const r of hideCandidates) lines.push(`- ${fmtRow(r)}`);
      } else if (applied.hidden) {
        lines.push("", `Oculté ${applied.hidden} del catálogo público: nadie los cotizó hoy:`);
        for (const r of hideCandidates) lines.push(`- ${fmtRow(r)}`);
      }
    }
    if (created.length) {
      lines.push("", "## Modelos nuevos dados de alta");
      for (const c of created) lines.push(`- **${c.label}** — costo US$ ${c.cost} + margen US$ ${c.margin} = US$ ${c.price}, visible ya.`);
    }
    if (createFailed.length) {
      lines.push("", "## No pude dar de alta solo (revisá a mano)");
      for (const m of createFailed) {
        const detail = [m.chip, m.cellular ? "+Cell" : null, m.inches ? `${m.inches}"` : null, m.screenMm ? `${m.screenMm}mm` : null, m.edition].filter(Boolean).join(" ");
        lines.push(`- **${CATEGORY_LABEL[m.category]}: ${m.model}${detail ? " " + detail : ""}${m.capacity ? " " + m.capacity : ""}** — costo US$ ${m.detectedCostUsd}`);
      }
    }
    if (!applied.shown && !applied.hidden && !frenado && !created.length && !createFailed.length && !reconciled && !priceAuditFixed.length) {
      lines.push("", "Nada para hacer: el catálogo ya refleja lo que cotizaron hoy.");
    }
    lines.push("", "## Para hoy");
    if (frenado) lines.push(`- Confirmá los ${hideCandidates.length} que quería ocultar y frené.`);
    if (createFailed.length) lines.push(`- Dale "Crear" a mano a los ${createFailed.length} que no pude dar de alta solo.`);
    if (!frenado && !createFailed.length) lines.push("- Nada para hacer: quedó todo aplicado solo.");

    const summaryParts: string[] = [];
    if (priceAutoApply.applied) summaryParts.push(`${priceAutoApply.applied} costos aplicados solo`);
    if (priceAuditFixed.length) summaryParts.push(`${priceAuditFixed.length} costos desactualizados corregidos`);
    if (reconciled) summaryParts.push(`${reconciled} "nuevos" resueltos (ya estaban)`);
    if (applied.shown) summaryParts.push(`${applied.shown} mostrados`);
    if (applied.hidden) summaryParts.push(`${applied.hidden} ocultados`);
    if (created.length) summaryParts.push(`${created.length} dados de alta`);
    if (frenado) summaryParts.push(`freno: ${hideCandidates.length} para ocultar esperando confirmación`);
    if (createFailed.length) summaryParts.push(`${createFailed.length} sin poder crear solo`);

    return {
      markdown: lines.join("\n"),
      summary: summaryParts.length ? summaryParts.join(" · ") : "sin cambios",
      data: {
        hidden: applied.hidden, shown: applied.shown, frenado, tope, visibles, pendingVisibility,
        newModels: createFailed, created, reconciled, priceAuditFixed,
        priceAutoApplied: priceAutoApply.applied, priceAutoAppliedCategories: priceAutoApply.categories,
      },
    };
  },
};
