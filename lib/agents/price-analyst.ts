import type { SupabaseClient } from "@supabase/supabase-js";
import type { AgentModule } from "@/lib/agents/runtime";
import { applyCost, entryKey, loadCatalogIndex, matchCatalog, needsReview, type CatalogEntry } from "@/lib/agents/catalog-match";
import { nexios } from "@/lib/nexios";
import { CATEGORY_LABEL, type Category } from "@/lib/types";

interface DecisionKey {
  hub_product_id: string | null;
  nexios_catalog_id: string | null;
  category: Category;
  model: string;
  capacity: string | null;
  /** Solo para el caso "modelo nuevo" (sin hub_product_id ni nexios_catalog_id): hace falta para
   * no confundir, por ejemplo, un iPad Air WiFi con uno +Cell del mismo tamaño como si fueran la
   * misma fila pendiente. */
  chip?: string | null;
  cellular?: boolean | null;
  inches?: number | null;
  screenMm?: number | null;
  edition?: string | null;
}

/**
 * Lucas sigue leyendo todo el día: un proveedor puede actualizar un precio fuera de la ventana de
 * la mañana. Cada vez que eso pasa, Martín vuelve a comparar. Si ya había una comparación de ese
 * mismo producto esperando aprobación (todavía no confirmada ni corregida), la ACTUALIZA ahí mismo
 * en vez de dejar una segunda fila duplicada. Si la de antes ya se había aprobado, esta es una nueva.
 */
async function upsertDecision(db: SupabaseClient, today: string, key: DecisionKey, fields: Record<string, unknown>): Promise<void> {
  if (key.hub_product_id || key.nexios_catalog_id) {
    let q = db
      .from("price_updates")
      .select("id")
      .gte("created_at", `${today}T00:00:00-03:00`)
      .not("review_status", "in", "(confirmed,corrected)");
    q = key.hub_product_id ? q.eq("hub_product_id", key.hub_product_id) : q.eq("nexios_catalog_id", key.nexios_catalog_id);
    const { data: existing } = await q.limit(1).maybeSingle<{ id: string }>();
    if (existing) await db.from("price_updates").update(fields).eq("id", existing.id);
    else await db.from("price_updates").insert(fields);
    return;
  }

  // Modelo nuevo (sin match en el catálogo): el texto que arma el modelo + chip + celular +
  // pulgadas varía de corrida a corrida (orden de palabras, "AppleWatch" vs "Apple Watch", "+Cell"
  // vs "+ Cell"), así que una igualdad exacta de texto nunca encontraba la fila ya pendiente y
  // dejaba una nueva cada vez que Martín volvía a correr — de ahí los "modelos nuevos" duplicados
  // en el panel de Bruno. Comparamos con la misma clave normalizada que usa el resto del matching.
  //
  // A diferencia del caso de arriba, acá NO se limita a las filas creadas hoy: un modelo nuevo no
  // tiene "el precio de hoy" (no hay producto todavía), es solo un pendiente de alta que sigue
  // esperando que Nacho decida. Con el filtro de hoy, cada vez que un proveedor lo volvía a cotizar
  // AL DÍA SIGUIENTE no encontraba la fila de ayer (quedaba afuera de la ventana) y dejaba una
  // segunda — así se acumularon hasta 11 filas idénticas de un mismo producto (iPad 32GB) que Nacho
  // nunca pensaba crear. Ahora se busca en todo el histórico pendiente, sin corte de fecha.
  const { data: candidates } = await db
    .from("price_updates")
    .select("id, model, capacity, chip, cellular, inches, screen_mm, edition")
    .not("review_status", "in", "(confirmed,corrected)")
    .is("hub_product_id", null)
    .is("nexios_catalog_id", null)
    .eq("category", key.category)
    .returns<{ id: string; model: string; capacity: string | null; chip: string | null; cellular: boolean; inches: number | null; screen_mm: number | null; edition: string | null }[]>();
  const targetKey = entryKey(key.category, key.model, key.capacity, key.chip, key.inches, key.cellular, key.screenMm, key.edition);
  const existing = (candidates ?? []).find(
    (c) => entryKey(key.category, c.model, c.capacity, c.chip, c.inches, c.cellular, c.screen_mm, c.edition) === targetKey,
  );
  if (existing) await db.from("price_updates").update(fields).eq("id", existing.id);
  else await db.from("price_updates").insert(fields);
}

interface Quote {
  id: string;
  supplier_id: string | null;
  category: Category;
  model: string;
  chip: string | null;
  cellular: boolean;
  inches: number | null;
  screen_mm: number | null;
  edition: string | null;
  capacity: string | null;
  ram_gb: number | null;
  cost_usd: number;
  original_price_usd: number;
  pricing_basis: "unit" | "bulk_min";
  bulk_qty: number | null;
  confidence: number;
  raw_line: string | null;
  message_id: string | null;
  created_at: string;
}

interface Decision {
  category: Category;
  model: string;
  capacity: string | null;
  cost: number;
  previous: number | null;
  winnerSupplier: string;
  competitors: number;
  bestRejectedBy: string | null;
  bestRejectedCost: number | null;
  result: "routine" | "pending" | "unchanged" | "new_model";
  newPrice: number | null;
  previousPrice: number | null;
}

function todayArt(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date());
}

/**
 * Price Analyst (Martín): a las 11, cuando ya llegaron las listas del día, compara las cotizaciones
 * que guardó Lucas (Price Reader) entre TODOS los proveedores, elige la más barata de cada producto,
 * y recién ahí modifica la app — salvo que el cambio sea raro, en cuyo caso lo deja pidiendo tu revisión.
 */
export const priceAnalyst: AgentModule = {
  id: "price-analyst",
  contexts: ["BNB"],
  requiredEnv: ["NEXIOS_SUPABASE_SERVICE_ROLE_KEY"],
  async run(ctx) {
    const today = todayArt();
    const { data: quotes, error } = await ctx.db
      .from("price_quotes")
      .select("id, supplier_id, category, model, chip, cellular, inches, screen_mm, edition, capacity, ram_gb, cost_usd, original_price_usd, pricing_basis, bulk_qty, confidence, raw_line, message_id, created_at")
      .eq("quote_date", today)
      .returns<Quote[]>();
    if (error) throw new Error(`price_quotes: ${error.message}`);

    if (!quotes?.length) {
      return {
        markdown: `# Comparación de precios\n\nTodavía no hay cotizaciones de hoy para comparar.\n\n## Para hoy\n- Esperá a que Lucas lea las listas de los proveedores; vuelvo a correr a las 11.`,
        summary: "sin cotizaciones para comparar",
        data: { quotes: 0, decisions: [] },
        empty: true,
      };
    }

    // Nombres de proveedor para el informe
    const supplierIds = [...new Set(quotes.map((q) => q.supplier_id).filter((v): v is string => !!v))];
    const supplierNames = new Map<string, string>();
    if (supplierIds.length) {
      const { data: sup } = await ctx.db.from("suppliers").select("id, name, phone").in("id", supplierIds);
      for (const s of sup ?? []) supplierNames.set(s.id, s.name ?? s.phone);
    }
    const nameOf = (id: string | null) => (id ? supplierNames.get(id) ?? "proveedor" : "proveedor sin identificar");

    // Si un mismo proveedor manda más de una lista hoy (la de la mañana y después una corrección,
    // "ACTUALIZAMOS"), las dos cotizaciones quedan guardadas en price_quotes del mismo día. Sin este
    // paso, la comparación de abajo las trataba como si fueran de dos proveedores distintos y, al
    // quedarse con la más barata de TODAS, una suba de precio nunca se reflejaba: la cotización vieja
    // (más barata) seguía ganándole a la nueva de ese mismo proveedor. Para cada proveedor+producto
    // nos quedamos solo con la cotización más reciente (created_at más alto) antes de comparar entre
    // proveedores — así la corrección de la tarde siempre pisa a la lista de la mañana.
    const latestPerSupplier = new Map<string, Quote>();
    for (const q of quotes) {
      const productKey = entryKey(q.category, q.model, q.capacity, q.chip, q.inches, q.cellular, q.screen_mm, q.edition);
      const dedupeKey = `${q.supplier_id ?? `msg:${q.message_id}`}|${productKey}`;
      const prev = latestPerSupplier.get(dedupeKey);
      if (!prev || q.created_at > prev.created_at) latestPerSupplier.set(dedupeKey, q);
    }

    // Agrupar por producto (categoría + modelo + chip + capacidad normalizados) y quedarse con la
    // cotización más barata entre proveedores. El chip entra en la clave para que "Air 13 M5" y
    // "Air M5 13" (mismo producto, orden de palabras distinto) se comparen juntos.
    const groups = new Map<string, Quote[]>();
    for (const q of latestPerSupplier.values()) {
      const key = entryKey(q.category, q.model, q.capacity, q.chip, q.inches, q.cellular, q.screen_mm, q.edition);
      const list = groups.get(key) ?? [];
      list.push(q);
      groups.set(key, list);
    }

    // Prioridad fija de Nacho: a precio igual o más barato, Cóndor (Kondor Group) gana siempre —
    // es a quien más le compra y le hace descuento pagando en USDT, así que un empate no debería
    // pedirle que confirme algo que ya sabe cómo resolver. Si Cóndor no cotizó hoy, no hay nada que
    // priorizar y gana el más barato como siempre.
    let kondorId: string | null = null;
    for (const [id, name] of supplierNames) {
      if (/kondor/i.test(name)) kondorId = id;
    }

    const index = await loadCatalogIndex(ctx.db);
    const decisions: Decision[] = [];

    for (const [, group] of groups) {
      const sorted = [...group].sort((a, b) => a.cost_usd - b.cost_usd);
      let best = sorted[0];
      const kondorQuote = kondorId ? group.find((q) => q.supplier_id === kondorId) : undefined;
      if (kondorQuote && kondorQuote.cost_usd <= best.cost_usd) best = kondorQuote;
      const second = sorted.find((q) => q.supplier_id !== best.supplier_id) ?? null;
      // ¿Un competidor le ganó a Cóndor en este producto (cotizó, pero no fue el elegido)? Es el
      // ÚNICO motivo "por proveedor" para pedirle a Nacho que lo mire con cuidado antes de aprobar:
      // si Cóndor empata, gana, o directamente no cotizó ese producto, no hace falta molestarlo.
      const kondorBeaten = kondorQuote != null && best.supplier_id !== kondorId;
      const entry: CatalogEntry | null = matchCatalog(index, best.category, best.model, best.capacity, best.chip, best.inches, best.cellular, best.ram_gb, best.screen_mm, best.edition);

      if (!entry) {
        // Sin match en el catálogo: el modelo que se guarda queda LIMPIO (sin chip/celular/pulgadas/mm
        // pegados) porque eso es justo lo que NexiOS espera en atributos propios cuando Bruno lo crea
        // (createCatalogProduct, app/actions.ts) — antes se guardaba todo junto en el nombre y los
        // productos nuevos se creaban con el nombre sucio y sin atributos. Lo que SÍ varía por chip/
        // celular/pulgadas/mm se guarda aparte, para distinguir "mismo modelo, +Cell" como otro producto.
        // Las pulgadas se redondean hacia abajo (15.3" es un Air "de 15"): si no, "Air 15.3 M5"
        // quedaba con un token de más (el ".3") y nunca machea ni con el catálogo ni con "Air 15 M5"
        // de otro proveedor que sí redondeó.
        const inchesRounded = best.inches ? Math.floor(best.inches) : null;
        // Solo para el texto legible del informe (markdown): acá sí se pegan todos los detalles.
        const fullModel = [best.model, best.chip, best.cellular ? "+ Cell" : null, inchesRounded ? `${inchesRounded}"` : null, best.screen_mm ? `${best.screen_mm}mm` : null, best.edition].filter(Boolean).join(" ");
        await upsertDecision(
          ctx.db, today,
          { hub_product_id: null, nexios_catalog_id: null, category: best.category, model: best.model, capacity: best.capacity, chip: best.chip, cellular: best.cellular, inches: inchesRounded, screenMm: best.screen_mm, edition: best.edition },
          {
            category: best.category, model: best.model, capacity: best.capacity,
            chip: best.chip, cellular: best.cellular, inches: inchesRounded, screen_mm: best.screen_mm, ram_gb: best.ram_gb, edition: best.edition,
            detected_cost_usd: best.cost_usd, original_price_usd: best.original_price_usd,
            pricing_basis: best.pricing_basis, bulk_qty: best.bulk_qty, confidence: best.confidence,
            raw_line: best.raw_line, message_id: best.message_id, supplier_id: best.supplier_id,
            status: "new_model", review_status: "pending",
          },
        );
        decisions.push({
          category: best.category, model: fullModel, capacity: best.capacity, cost: best.cost_usd, previous: null,
          winnerSupplier: nameOf(best.supplier_id), competitors: group.length,
          bestRejectedBy: second ? nameOf(second.supplier_id) : null, bestRejectedCost: second?.cost_usd ?? null,
          result: "new_model", newPrice: null, previousPrice: null,
        });
        continue;
      }

      const previous = entry.cost_usd;
      if (previous != null && Math.abs(previous - best.cost_usd) < 1) {
        await upsertDecision(ctx.db, today, { hub_product_id: entry.hub_id, nexios_catalog_id: entry.nexios_id, category: best.category, model: entry.model, capacity: entry.capacity }, {
          category: best.category, model: entry.model, capacity: entry.capacity,
          detected_cost_usd: best.cost_usd, previous_cost_usd: previous, original_price_usd: best.original_price_usd,
          pricing_basis: best.pricing_basis, bulk_qty: best.bulk_qty, confidence: best.confidence,
          raw_line: best.raw_line, message_id: best.message_id, supplier_id: best.supplier_id,
          hub_product_id: entry.hub_id, nexios_catalog_id: entry.nexios_id, status: "unchanged", review_status: "auto",
        });
        decisions.push({
          category: best.category, model: entry.model, capacity: entry.capacity, cost: best.cost_usd, previous,
          winnerSupplier: nameOf(best.supplier_id), competitors: group.length,
          bestRejectedBy: second ? nameOf(second.supplier_id) : null, bestRejectedCost: second?.cost_usd ?? null,
          result: "unchanged", newPrice: null, previousPrice: null,
        });
        continue;
      }

      // Martín NUNCA aplica solo salvo esta única excepción puntual: si Cóndor ganó porque empató o
      // fue más barato (no porque le haya ganado a un competidor cotizando), no hay ninguna decisión
      // real que pedirle a Nacho — se aplica directo, misma función que usa el botón "Aplicar todo
      // lo recomendado" (y Bruno), sin dejarlo pidiendo un click que no decide nada. needsReview()
      // (un salto raro, poca confianza, etc.) y que un competidor le haya ganado a Cóndor siguen
      // quedando "pending" para que Nacho lo mire — eso no cambió.
      const isRoutine = !needsReview({ pricingBasis: best.pricing_basis, confidence: best.confidence, previousCost: previous, cost: best.cost_usd }) && !kondorBeaten;

      const baseFields: Record<string, unknown> = {
        category: best.category, model: entry.model, capacity: entry.capacity,
        detected_cost_usd: best.cost_usd, previous_cost_usd: previous,
        original_price_usd: best.original_price_usd, pricing_basis: best.pricing_basis, bulk_qty: best.bulk_qty,
        confidence: best.confidence, raw_line: best.raw_line, message_id: best.message_id, supplier_id: best.supplier_id,
        hub_product_id: entry.hub_id, nexios_catalog_id: entry.nexios_id,
      };
      let newPrice: number | null = null;
      let fields: Record<string, unknown>;

      if (isRoutine) {
        let margin: number | null = null;
        if (entry.nexios_id) {
          const { data } = (await nexios()?.from("price_catalog").select("margin_usd").eq("id", entry.nexios_id).maybeSingle<{ margin_usd: number | null }>()) ?? { data: null };
          margin = data?.margin_usd == null ? null : Number(data.margin_usd);
        }
        if (margin == null && entry.hub_id) {
          const { data } = await ctx.db.from("products").select("margin_usd").eq("id", entry.hub_id).maybeSingle<{ margin_usd: number | null }>();
          margin = data?.margin_usd == null ? null : Number(data.margin_usd);
        }
        const r = await applyCost(ctx.db, { nexios_id: entry.nexios_id, hub_id: entry.hub_id, margin_usd: margin }, best.cost_usd);
        newPrice = r.newPrice;
        fields = { ...baseFields, status: r.status, review_status: "auto", new_price_usd: r.newPrice, applied_at: new Date().toISOString() };
      } else {
        fields = { ...baseFields, status: "detected", review_status: "pending" };
      }

      await upsertDecision(ctx.db, today, { hub_product_id: entry.hub_id, nexios_catalog_id: entry.nexios_id, category: best.category, model: entry.model, capacity: entry.capacity }, fields);
      decisions.push({
        category: best.category, model: entry.model, capacity: entry.capacity, cost: best.cost_usd, previous,
        winnerSupplier: nameOf(best.supplier_id), competitors: group.length,
        bestRejectedBy: second ? nameOf(second.supplier_id) : null, bestRejectedCost: second?.cost_usd ?? null,
        result: isRoutine ? "routine" : "pending", newPrice, previousPrice: null,
      });
    }

    const routine = decisions.filter((d) => d.result === "routine");
    const pending = decisions.filter((d) => d.result === "pending");
    const newModels = decisions.filter((d) => d.result === "new_model");
    const unchanged = decisions.filter((d) => d.result === "unchanged");

    const lines: string[] = ["# Comparación de precios", ""];
    lines.push(`Comparé ${quotes.length} cotizaciones de ${supplierIds.length || 1} ${supplierIds.length === 1 ? "proveedor" : "proveedores"} en ${groups.size} productos. Para cada uno, elegí el precio más barato.${routine.length ? ` Ya apliqué ${routine.length} directo (Cóndor ganó limpio, sin que un competidor le gane).` : ""}${pending.length ? ` ${pending.length} ${pending.length === 1 ? "queda" : "quedan"} esperando tu aprobación.` : ""}`);

    if (routine.length) {
      lines.push("", "## Ya aplicados: Cóndor ganó limpio (empató o fue más barato)");
      for (const d of routine) {
        const vs = d.competitors > 1 && d.bestRejectedBy ? ` · le gané a ${d.bestRejectedBy} (US$ ${d.bestRejectedCost})` : "";
        lines.push(`- **${d.model}${d.capacity ? " " + d.capacity : ""}**: US$ ${d.previous ?? "?"} → US$ ${d.cost} de ${d.winnerSupplier}${vs}`);
      }
    }
    if (pending.length) {
      lines.push("", "## 👀 Mirá estos con más cuidado");
      for (const d of pending) {
        const pct = d.previous ? Math.round(((d.cost - d.previous) / d.previous) * 100) : null;
        lines.push(`- **${d.model}${d.capacity ? " " + d.capacity : ""}**: US$ ${d.previous ?? "?"} → US$ ${d.cost} de ${d.winnerSupplier}${pct != null ? ` (${pct > 0 ? "+" : ""}${pct}%)` : ""}`);
      }
    }
    if (newModels.length) {
      lines.push("", "## Modelos que no están en el catálogo");
      for (const d of newModels) lines.push(`- ${CATEGORY_LABEL[d.category]}: ${d.model}${d.capacity ? " " + d.capacity : ""} a US$ ${d.cost} de ${d.winnerSupplier}`);
    }
    if (unchanged.length) lines.push("", `Sin cambios: ${unchanged.length} productos ya estaban al precio más barato del día.`);
    lines.push("", "## Para hoy");
    if (pending.length) lines.push(`- Mirá los ${pending.length} que quedaron pendientes y aprobá: "Aplicar todo lo recomendado" o uno por uno.`);
    if (newModels.length) lines.push(`- Decidí si sumás al catálogo los ${newModels.length} modelos nuevos.`);
    if (!routine.length && !pending.length && !newModels.length) lines.push("- Nada: ya está todo al mejor precio del día.");

    return {
      markdown: lines.join("\n"),
      summary: `${routine.length ? `${routine.length} aplicados` : ""}${routine.length && pending.length ? ", " : ""}${pending.length ? `${pending.length} esperando tu aprobación` : ""}${!routine.length && !pending.length ? "nada para hacer" : ""}${newModels.length ? `, ${newModels.length} nuevos` : ""}`,
      data: { quotes: quotes.length, products: groups.size, decisions },
    };
  },
};
