import { activeLocale } from "../i18n/core";

/**
 * Dashboard-side view of the carbon accounting data.
 *
 * The country codes mirror the Energy-Charts bidding zones the server snapshots;
 * they are the same values stored on `account.carbon.country`, so this list must
 * stay in sync with `src/carbon/countries.ts`.
 */
export const CARBON_COUNTRY_OPTIONS: ReadonlyArray<{ code: string; name: string }> = [
  { code: "at", name: "Austria" },
  { code: "ba", name: "Bosnia and Herzegovina" },
  { code: "be", name: "Belgium" },
  { code: "bg", name: "Bulgaria" },
  { code: "ch", name: "Switzerland" },
  { code: "cy", name: "Cyprus" },
  { code: "cz", name: "Czechia" },
  { code: "de", name: "Germany" },
  { code: "dk", name: "Denmark" },
  { code: "ee", name: "Estonia" },
  { code: "es", name: "Spain" },
  { code: "fi", name: "Finland" },
  { code: "fr", name: "France" },
  { code: "ge", name: "Georgia" },
  { code: "gr", name: "Greece" },
  { code: "hr", name: "Croatia" },
  { code: "hu", name: "Hungary" },
  { code: "ie", name: "Ireland" },
  { code: "it", name: "Italy" },
  { code: "lt", name: "Lithuania" },
  { code: "lu", name: "Luxembourg" },
  { code: "lv", name: "Latvia" },
  { code: "md", name: "Moldova" },
  { code: "me", name: "Montenegro" },
  { code: "mk", name: "North Macedonia" },
  { code: "nl", name: "Netherlands" },
  { code: "no", name: "Norway" },
  { code: "pl", name: "Poland" },
  { code: "pt", name: "Portugal" },
  { code: "ro", name: "Romania" },
  { code: "rs", name: "Serbia" },
  { code: "se", name: "Sweden" },
  { code: "si", name: "Slovenia" },
  { code: "sk", name: "Slovakia" },
  { code: "ua", name: "Ukraine" },
  { code: "uk", name: "United Kingdom" },
  { code: "xk", name: "Kosovo" },
];

const COUNTRY_NAMES = new Map(CARBON_COUNTRY_OPTIONS.map((country) => [country.code, country.name]));

export function carbonCountryName(code: string | undefined): string {
  if (!code) return "—";
  return COUNTRY_NAMES.get(code) ?? code.toUpperCase();
}

export type CarbonEnergyBasis = "daily-energy" | "tokens";

export type CarbonAccountDay = {
  accountId: string;
  country: string;
  countryName: string;
  basis: CarbonEnergyBasis;
  energyKwh: number | null;
  whPerThousandTokens: number | null;
  gramsPerKwh: number | null;
  intensityDate: string | null;
  intensityEstimated: boolean;
  co2Grams: number | null;
  /** Every token moved, prompt included. */
  tokens: number | null;
  /** Completion tokens: the unit of the efficiency and of g/M. */
  generatedTokens?: number | null;
  gramsPerMillionTokens: number | null;
  source: "snapshot" | "rollup";
};

export type CarbonSummary = {
  from: string;
  to: string;
  methodology?: string;
  days: Array<{
    date: string;
    co2Grams: number;
    energyKwh: number;
    tokens: number;
    generatedTokens?: number;
    gramsPerMillionTokens: number | null;
    accounts: CarbonAccountDay[];
  }>;
  totals: {
    co2Grams: number;
    energyKwh: number;
    tokens: number;
    allTokens: number;
    gramsPerMillionTokens: number | null;
  };
  runtimes: Array<{
    accountId: string;
    provider: string | null;
    email?: string;
    country: string;
    countryName: string;
    basis: CarbonEnergyBasis;
    energyKwhPerDay: number | null;
    whPerThousandTokens: number | null;
    host?: string | null;
  }>;
  unconfigured: Array<{
    accountId: string;
    provider: string | null;
    email?: string;
    reason: string;
    host?: string | null;
    country?: string | null;
    tokens?: number;
    machineAccountId?: string;
    machineLabel?: string;
  }>;
  snapshots: { latestDate?: string; missingIntensity: Array<{ accountId: string; date: string }> };
  status?: {
    countries: number;
    days: number;
    latestDate?: string;
    refreshing: boolean;
    lastRefresh?: { finishedAt: number; stored: number; failed: number; dates: string[] };
  };
};

export type CarbonComparisonProfile = {
  id: string;
  label: string;
  /** Grid of a self-hosted reference; absent on a published provider estimate. */
  country?: string;
  whPerThousandTokens?: number;
  /** Published estimate: gCO2e per 1,000 output tokens. */
  gramsPerThousandTokens?: number;
  gramsBasis?: "location" | "market";
  benchmarkId?: string;
  confidence?: string;
};

/** One known provider and the estimates shipped with the dashboard. */
export type CarbonBenchmark = {
  id: string;
  label: string;
  wh: { low: number; central: number; high: number };
  gramsLocation: { low: number; central: number; high: number };
  gramsMarket: number | null;
  confidence: string;
  modelPrefixes: string[];
  note?: string;
};

export type CarbonBenchmarkScenario = "low" | "central" | "high";

/** Reference providers the weekly recap compares against, and their mappings. */
export type CarbonComparisons = {
  profiles: CarbonComparisonProfile[];
  /** Served model id → profile id. */
  models: Record<string, string>;
  /** Known providers with published estimates, filled by the server. */
  benchmarks?: CarbonBenchmark[];
};

/**
 * A known provider as a ready-to-edit reference: the administrator picks a
 * provider and a scenario instead of typing energy figures from a paper.
 */
export function profileFromBenchmark(
  benchmark: CarbonBenchmark,
  scenario: CarbonBenchmarkScenario,
  basis: "location" | "market",
  id: string,
): CarbonComparisonProfile {
  const market = basis === "market" ? benchmark.gramsMarket : null;
  return {
    id,
    label: `${benchmark.label} · ${scenario}`,
    gramsPerThousandTokens: market ?? benchmark.gramsLocation[scenario],
    gramsBasis: market === null ? "location" : "market",
    whPerThousandTokens: benchmark.wh[scenario],
    benchmarkId: benchmark.id,
    confidence: benchmark.confidence,
  };
}

/** Which known provider a served model id belongs to, longest prefix first. */
export function benchmarkIdForModel(model: string, benchmarks: ReadonlyArray<CarbonBenchmark>): string | null {
  const id = model.trim().toLowerCase();
  if (!id) return null;
  let best: { id: string; length: number } | null = null;
  for (const benchmark of benchmarks) {
    for (const prefix of benchmark.modelPrefixes) {
      if (!id.startsWith(prefix)) continue;
      if (!best || prefix.length > best.length) best = { id: benchmark.id, length: prefix.length };
    }
  }
  return best?.id ?? null;
}

/**
 * Mappings an administrator would write by hand: every served model whose name
 * names a provider that already has a reference profile.
 */
export function suggestModelMappings(
  comparisons: CarbonComparisons,
  models: ReadonlyArray<string>,
): Record<string, string> {
  const benchmarks = comparisons.benchmarks ?? [];
  const byBenchmark = new Map<string, string>();
  for (const profile of comparisons.profiles) {
    if (profile.benchmarkId) byBenchmark.set(profile.benchmarkId, profile.id);
  }
  const suggested: Record<string, string> = {};
  for (const model of models) {
    if (comparisons.models[model]) continue;
    const benchmarkId = benchmarkIdForModel(model, benchmarks);
    if (!benchmarkId) continue;
    const profileId = byBenchmark.get(benchmarkId);
    if (profileId) suggested[model] = profileId;
  }
  return suggested;
}

export type CarbonCountryRow = {
  code: string;
  name: string;
  date?: string;
  gramsPerKwh?: number;
  generationMwh?: number;
  mixMwh?: Record<string, number>;
};

const numberFormat = (options: Intl.NumberFormatOptions) => new Intl.NumberFormat(activeLocale(), options);

/** Grams of CO2e, scaled to kilograms above 1 kg. */
export function formatCarbonGrams(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (Math.abs(value) >= 1000) {
    return `${numberFormat({ maximumFractionDigits: 2 }).format(value / 1000)} kg`;
  }
  return `${numberFormat({ maximumFractionDigits: 1 }).format(value)} g`;
}

export function formatEnergyKwh(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${numberFormat({ maximumFractionDigits: 2 }).format(value)} kWh`;
}

export function formatIntensity(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${numberFormat({ maximumFractionDigits: 0 }).format(value)} g/kWh`;
}

/** Measured efficiency of a runtime: Wh per thousand tokens served. */
export function formatEfficiency(whPerThousandTokens: number | null | undefined): string {
  if (whPerThousandTokens === null || whPerThousandTokens === undefined || !Number.isFinite(whPerThousandTokens)) return "—";
  return `${numberFormat({ maximumFractionDigits: 3 }).format(whPerThousandTokens)} Wh/1k tok`;
}

export function formatTokenCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const options: Intl.NumberFormatOptions = { notation: "compact", maximumFractionDigits: 1 };
  return numberFormat(options).format(value);
}

/** Grid-intensity band used to colour the badge: low, medium or high. */
export function intensityBand(gramsPerKwh: number | null | undefined): "low" | "medium" | "high" | "unknown" {
  if (gramsPerKwh === null || gramsPerKwh === undefined || !Number.isFinite(gramsPerKwh)) return "unknown";
  if (gramsPerKwh < 100) return "low";
  if (gramsPerKwh < 350) return "medium";
  return "high";
}

/** Share of each production source in the saved daily mix, largest first. */
export function mixShares(mix: Record<string, number> | undefined, limit = 3): Array<{ source: string; share: number }> {
  if (!mix) return [];
  const entries = Object.entries(mix).filter(([, mwh]) => Number.isFinite(mwh) && mwh > 0);
  const total = entries.reduce((sum, [, mwh]) => sum + mwh, 0);
  if (total <= 0) return [];
  return entries
    .map(([source, mwh]) => ({ source, share: mwh / total }))
    .sort((left, right) => right.share - left.share)
    .slice(0, limit);
}

export function carbonSourceLabel(sourceId: string): string {
  return sourceId.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}
