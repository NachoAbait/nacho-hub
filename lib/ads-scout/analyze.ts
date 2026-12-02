import { z } from "zod";
import { askJsonWithImages, type ClaudeUsage } from "@/lib/claude";
import { systemPrompt } from "@/lib/agents/skills";

export const AdAnalysisSchema = z.object({
  hook: z.string(),
  editingStyle: z.string(),
  effects: z.array(z.string()).max(5),
  videoType: z.string(),
  structure: z.string(),
  whyItWorks: z.string(),
});
export type AdAnalysis = z.infer<typeof AdAnalysisSchema>;

/** Le pasa la captura de un anuncio a Claude (vision) y le pide el análisis estructurado del playbook. */
export async function analyzeAdScreenshot(opts: {
  imageBase64: string;
  advertiser: string;
  daysActive: number | null;
  bodyText: string;
  usage?: ClaudeUsage[];
}): Promise<AdAnalysis> {
  const prompt =
    `Esta es la captura de un anuncio real de "${opts.advertiser}", activo hace ` +
    `${opts.daysActive ?? "un número desconocido de"} días sin parar (en este nicho, eso es la señal de que funciona). ` +
    `Texto del anuncio: "${opts.bodyText || "(sin copy legible)"}".\n\n` +
    `Analizá la captura según tu playbook: gancho, estilo de edición/diseño, efectos visibles, tipo de pieza, ` +
    `estructura y por qué funcionaría en el nicho de reventa de celulares/iPhone en Argentina.`;

  return askJsonWithImages({
    agent: "ads-scout-analyze",
    role: "analyst",
    system: systemPrompt("ads-scout"),
    prompt,
    schema: AdAnalysisSchema,
    images: [{ base64: opts.imageBase64, mediaType: "image/png" }],
    maxTokens: 2000,
    effort: "low",
    usage: opts.usage,
  });
}
