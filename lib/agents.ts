import type { BusinessContext } from "@/lib/types";

export type Tier = "readers" | "analysts" | "creators" | "chief";

export interface TierInfo {
  id: Tier;
  label: string;
  tagline: string;
}

export const TIERS: TierInfo[] = [
  { id: "readers", label: "Readers", tagline: "Recolectan datos crudos" },
  { id: "analysts", label: "Analysts", tagline: "Interpretan los datos" },
  { id: "creators", label: "Creators", tagline: "Producen output" },
  { id: "chief", label: "Chief of Staff", tagline: "Arma el Daily Brief" },
];

export interface AgentDef {
  id: string;
  name: string;
  /** Nombre de persona ficticio que se muestra sobre el escritorio. */
  persona: string;
  /** Tarea en pocas palabras, para la etiqueta chica. */
  task: string;
  tier: Tier;
  /** En qué pisos tiene escritorio. */
  contexts: BusinessContext[];
  description: string;
  /** Fase en la que se construye (1-5), según CLAUDE.md. */
  phase: number;
  /** true cuando el agente ya está programado y corre. */
  live: boolean;
}

/** Los 14 agentes de CLAUDE.md. El orden define la posición del escritorio dentro del sector. */
export const AGENTS: AgentDef[] = [
  // TIER 1 — READERS
  { id: "price-reader", task: "Lee precios de proveedores", persona: "Lucas", name: "Price Reader", tier: "readers", contexts: ["BNB"], phase: 2, live: true,
    description: "Lee WhatsApp de proveedores Apple/Samsung, extrae modelo, capacidad y precio USD, actualiza products." },
  { id: "competitor-scraper", task: "Espía precios de la competencia", persona: "Sofía", name: "Competitor Scraper", tier: "readers", contexts: ["BNB", "AgroScan"], phase: 3, live: true,
    description: "Busca precios y promos de la competencia con la búsqueda web de Claude, cita la fuente de cada dato." },
  { id: "market-watcher", task: "Sigue noticias y dólar", persona: "Tomás", name: "Market Watcher", tier: "readers", contexts: ["BNB", "AgroScan"], phase: 3, live: true,
    description: "Noticias Apple y dólar MEP para BNB; SENASA y mercado de hacienda para AgroScan." },
  { id: "reel-scout", task: "Rastrea reels virales del nicho", persona: "Renata", name: "Reel Scout", tier: "readers", contexts: ["BNB"], phase: 3, live: true,
    description: "Investiga cada día qué reels virales hay en el nicho Apple/iPhone y por qué funcionan (hook, estructura, ritmo), citando la fuente. Content Creator los usa para proponer reels propios." },
  { id: "ads-scout", task: "Analiza anuncios de Meta que funcionan", persona: "Bianca", name: "Ads Scout", tier: "readers", contexts: ["BNB"], phase: 3, live: true,
    description: "Busca en la Biblioteca de Anuncios de Meta los anuncios activos de reventa de celulares/iPhone que llevan más tiempo corriendo (señal de que funcionan), les saca captura y usa Claude (vision) para explicar gancho, edición y por qué funcionan. Content Creator se inspira en los patrones." },
  { id: "social-collector", task: "Junta métricas de Instagram", persona: "Valentina", name: "Social Collector", tier: "readers", contexts: ["BNB", "AgroScan"], phase: 3, live: false,
    description: "Métricas de las cuentas propias de Instagram vía Graph API." },

  // TIER 2 — ANALYSTS
  { id: "price-analyst", task: "Elige el proveedor más barato", persona: "Martín", name: "Price Analyst", tier: "analysts", contexts: ["BNB"], phase: 1, live: true,
    description: "Compara las cotizaciones del día entre todos los proveedores y aplica la más barata de cada producto." },
  { id: "price-historian", task: "Sigue la variación de precios en el tiempo", persona: "Delfina", name: "Price Historian", tier: "analysts", contexts: ["BNB"], phase: 3, live: true,
    description: "Mira el historial de cotizaciones día por día: avisa cuándo un producto está en su precio más bajo/alto desde que hay registro, o moviéndose fuerte en la semana. Con el tiempo, suma lectura de estacionalidad." },
  { id: "content-analyst", task: "Mide qué contenido rinde", persona: "Camila", name: "Content Analyst", tier: "analysts", contexts: ["BNB", "AgroScan"], phase: 3, live: false,
    description: "Qué posts rinden y por qué." },
  { id: "ads-analyst", task: "Vigila las campañas de Meta", persona: "Joaquín", name: "Ads Analyst", tier: "analysts", contexts: ["BNB"], phase: 3, live: false,
    description: "Performance de Meta Ads, detecta anomalías." },
  { id: "stock-analyst", task: "Controla stock, margen y caja", persona: "Julieta", name: "Stock Analyst", tier: "analysts", contexts: ["BNB"], phase: 3, live: true,
    description: "Rotación, márgenes y cash flow." },
  { id: "catalog-manager", task: "Cuida qué se ve en la tienda", persona: "Bruno", name: "Catalog Manager", tier: "analysts", contexts: ["BNB"], phase: 3, live: true,
    description: "Crea en NexiOS los modelos nuevos que cotizan los proveedores (margen sugerido, lo confirmás vos) y oculta del catálogo público lo que nadie cotizó hoy." },

  // TIER 3 — CREATORS
  { id: "designer", task: "Arma los banners de precios", persona: "Nico", name: "Designer", tier: "creators", contexts: ["BNB"], phase: 1, live: true,
    description: "Banners automáticos con HTML + Playwright. Pipeline validado y en producción." },
  { id: "content-creator", task: "Propone 3 ideas por día", persona: "Agustina", name: "Content Creator", tier: "creators", contexts: ["BNB", "AgroScan"], phase: 3, live: true,
    description: "3 ideas diarias de posts, reels y stories, basadas en lo que pasó hoy en el negocio." },
  { id: "copy-writer", task: "Escribe captions y respuestas", persona: "Facundo", name: "Copy Writer", tier: "creators", contexts: ["BNB", "AgroScan"], phase: 3, live: true,
    description: "Captions para las historias del día (BNB) o para una funcionalidad real de AgroScan." },
  { id: "dm-handler", task: "Prepara respuestas a clientes", persona: "Micaela", name: "DM Handler", tier: "creators", contexts: ["BNB"], phase: 3, live: true,
    description: "Clasifica y redacta un borrador para cada consulta de cliente por WhatsApp. Nunca manda nada: lo aprobás vos desde el panel de Lucas." },
  { id: "video-editor", task: "Edita los clips que grabás", persona: "Franco", name: "Video Editor", tier: "creators", contexts: ["BNB"], phase: 3, live: true,
    description: "Mira la carpeta de Drive donde subís tus clips, le pone fondo difuminado y una caja flotante con el producto, y deja el reel editado listo. Sin subtítulos ni sincronizar el producto a un momento exacto todavía (fase 2)." },

  // TIER 4 — CHIEF
  { id: "chief-of-staff", task: "Arma el Daily Brief", persona: "Ernesto", name: "Chief of Staff", tier: "chief", contexts: ["BNB", "AgroScan"], phase: 4, live: true,
    description: "Lee a los 11 anteriores y arma un Daily Brief con 3 acciones concretas." },

  // PISO 3 — GLOBAL (economía y actualidad mundial, no pertenece a ningún negocio)
  { id: "global-analyst", task: "Resume la macro mundial", persona: "Mateo", name: "Global Analyst", tier: "chief", contexts: ["GLOBAL"], phase: 5, live: true,
    description: "Economía de EE.UU., cripto, guerras y actualidad económica mundial. Resumen diario y, los domingos, semanal." },
];

export function agentsFor(context: BusinessContext): AgentDef[] {
  return AGENTS.filter((a) => a.contexts.includes(context));
}

export function agentById(id: string): AgentDef | undefined {
  return AGENTS.find((a) => a.id === id);
}

/**
 * Estado visible en la oficina.
 * - working: está corriendo ahora mismo
 * - done: ya dejó su output de hoy
 * - live: operativo, esperando su turno
 * - idle: todavía no construido (duerme en el escritorio)
 */
export type AgentStatus = "working" | "done" | "live" | "idle";

export const STATUS_LABEL: Record<AgentStatus, string> = {
  working: "Trabajando",
  done: "Terminó por hoy",
  live: "En espera",
  idle: "Sin construir",
};

export const STATUS_COLOR: Record<AgentStatus, string> = {
  working: "#22c55e",
  done: "#f59e0b",
  live: "#3b82f6",
  idle: "#6b7280",
};

/** Ventana horaria (hora ART) en la que corre cada tier según el flow diario de CLAUDE.md. */
export const TIER_WINDOW: Record<Tier, [number, number]> = {
  readers: [3, 10.5],
  analysts: [11, 11.5],
  creators: [6, 7],
  chief: [11.5, 12],
};

/** Agentes con módulo programado (espejo de lib/agents/registry.ts, usable desde el cliente). */
export const REGISTERED_AGENT_IDS = [
  "price-reader",
  "price-analyst",
  "price-historian",
  "stock-analyst",
  "catalog-manager",
  "market-watcher",
  "competitor-scraper",
  "reel-scout",
  "ads-scout",
  "content-creator",
  "copy-writer",
  "dm-handler",
  "chief-of-staff",
  "global-analyst",
  "designer",
  "video-editor",
];
