/**
 * Published estimates of what a cloud provider costs in energy and carbon,
 * per 1,000 output tokens.
 *
 * No provider publishes a verifiable figure per 1k tokens, so these are model
 * estimates calibrated on the official anchors that do exist (a median Gemini
 * prompt at 0.24 Wh, a median ChatGPT prompt at 0.33 Wh, the 247 MW / 15
 * turbine permit for xAI in Memphis). They cover inference only, they are
 * expressed on visible output tokens (hidden reasoning tokens must be counted
 * with them), and the carbon figure is given both location-based (the grid where
 * the datacenter sits) and, when estimable, market-based (what the operator
 * actually buys). The two must never be mixed inside one comparison.
 *
 * The scenarios are not confidence intervals: low is a small or sparse MoE model
 * at high batch, central a flagship or a representative mix, high a flagship or
 * reasoning model at low batch.
 */

export type CarbonBenchmarkScenario = "low" | "central" | "high";

export type CarbonProviderBenchmark = {
  id: string;
  label: string;
  /** Wh per 1,000 visible output tokens. */
  wh: Record<CarbonBenchmarkScenario, number>;
  /** gCO2e per 1,000 visible output tokens, location-based. */
  gramsLocation: Record<CarbonBenchmarkScenario, number>;
  /** gCO2e per 1,000 output tokens, market-based; null when not estimable. */
  gramsMarket: number | null;
  confidence: "low-medium" | "medium" | "low" | "very_low";
  /** Model families this provider serves, matched against served model ids. */
  modelPrefixes: string[];
  note?: string;
};

export const CARBON_BENCHMARKS_SOURCE = "provider-estimates-2026-12-11";

export const CARBON_PROVIDER_BENCHMARKS: ReadonlyArray<CarbonProviderBenchmark> = [
  {
    id: "meta",
    label: "Meta",
    wh: { low: 0.2, central: 0.8, high: 3 },
    gramsLocation: { low: 0.05, central: 0.31, high: 1.65 },
    gramsMarket: 0.02,
    confidence: "low-medium",
    modelPrefixes: ["llama", "meta-llama"],
  },
  {
    id: "openai",
    label: "OpenAI",
    wh: { low: 0.4, central: 1, high: 3.5 },
    gramsLocation: { low: 0.13, central: 0.46, high: 1.75 },
    gramsMarket: 0.46,
    confidence: "medium",
    modelPrefixes: ["gpt", "o1", "o3", "o4", "chatgpt", "codex", "text-davinci"],
  },
  {
    id: "anthropic",
    label: "Anthropic",
    wh: { low: 0.8, central: 1.8, high: 5 },
    gramsLocation: { low: 0.23, central: 0.68, high: 2.5 },
    gramsMarket: null,
    confidence: "low",
    modelPrefixes: ["claude"],
  },
  {
    id: "alibaba",
    label: "Alibaba",
    wh: { low: 0.2, central: 0.6, high: 2 },
    gramsLocation: { low: 0.09, central: 0.32, high: 1.2 },
    gramsMarket: 0.16,
    confidence: "low-medium",
    modelPrefixes: ["qwen", "qwq", "tongyi"],
  },
  {
    id: "google",
    label: "Google",
    wh: { low: 0.3, central: 0.7, high: 2 },
    gramsLocation: { low: 0.06, central: 0.25, high: 0.9 },
    gramsMarket: 0.09,
    confidence: "medium",
    modelPrefixes: ["gemini", "gemma", "palm"],
  },
  {
    id: "amazon",
    label: "Amazon AWS",
    wh: { low: 0.3, central: 0.9, high: 3 },
    gramsLocation: { low: 0.09, central: 0.36, high: 1.5 },
    gramsMarket: 0.03,
    confidence: "low-medium",
    modelPrefixes: ["nova", "titan"],
  },
  {
    id: "xai",
    label: "SpaceX/xAI",
    wh: { low: 0.6, central: 1.8, high: 5 },
    gramsLocation: { low: 0.19, central: 0.99, high: 3.35 },
    gramsMarket: 0.99,
    confidence: "very_low",
    modelPrefixes: ["grok"],
    note: "Highest estimate and the least reliable: Memphis runs gas turbines.",
  },
];

function normalizeModelId(model: string): string {
  return model.trim().toLowerCase();
}

/**
 * Which provider family a served model belongs to. Longest prefix wins so
 * `meta-llama` is not caught by a shorter `meta` alias, and an unknown model
 * returns null rather than guessing.
 */
export function benchmarkIdForModel(model: string): string | null {
  const id = normalizeModelId(model);
  if (!id) return null;
  let best: { id: string; length: number } | null = null;
  for (const provider of CARBON_PROVIDER_BENCHMARKS) {
    for (const prefix of provider.modelPrefixes) {
      if (!id.startsWith(prefix)) continue;
      if (!best || prefix.length > best.length) best = { id: provider.id, length: prefix.length };
    }
  }
  return best?.id ?? null;
}

export function findBenchmark(id: string): CarbonProviderBenchmark | undefined {
  const normalized = id.trim().toLowerCase();
  return CARBON_PROVIDER_BENCHMARKS.find((entry) => entry.id === normalized);
}

/** The profile an administrator gets when adding a known provider. */
export function profileFromBenchmark(
  benchmark: CarbonProviderBenchmark,
  scenario: CarbonBenchmarkScenario = "central",
  basis: "location" | "market" = "location",
): {
  label: string;
  gramsPerThousandTokens: number;
  gramsBasis: "location" | "market";
  benchmarkId: string;
  whPerThousandTokens: number;
} {
  const market = basis === "market" ? benchmark.gramsMarket : null;
  return {
    label: `${benchmark.label} (${scenario})`,
    gramsPerThousandTokens: market ?? benchmark.gramsLocation[scenario],
    gramsBasis: market === null ? "location" : "market",
    benchmarkId: benchmark.id,
    whPerThousandTokens: benchmark.wh[scenario],
  };
}
