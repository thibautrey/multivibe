import type { CarbonComparisonSettings } from "../types.js";
import type { CarbonWeekFootprint } from "../carbon/service.js";

/**
 * Carbon block of the weekly recap.
 *
 * A member's share of a runtime's footprint follows their share of the tokens
 * that runtime served over the week: the instance knows the total per account,
 * the analytics report knows the member's own part. Nothing here touches the
 * database, so the arithmetic is tested without an instance.
 */
export type WeeklyCarbonUsage = {
  /** The member's tokens per account, as reported by the analytics index. */
  byAccount: Array<{ accountId: string; tokens: number }>;
  /** The member's tokens per served model, used for the provider comparison. */
  byModel: Array<{ model: string; tokens: number }>;
};

export type WeeklyCarbonComparison = {
  /** Label of the reference profile with the largest share of the comparison. */
  label: string;
  co2Grams: number;
  /** How many other reference profiles also took part, when models differ. */
  extraProfiles: number;
};

export type WeeklyCarbon = {
  /** Grams of CO₂e the member's own usage is estimated to have emitted. */
  co2Grams: number;
  /** Tokens the attribution could price (the member's tokens on hosted runtimes). */
  tokens: number;
  /** Share of the member's tokens that ran on a carbon-configured runtime. */
  coverageRatio?: number;
  comparison?: WeeklyCarbonComparison;
};

function positive(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function weeklyCarbonForUser(input: {
  week: CarbonWeekFootprint;
  usage: WeeklyCarbonUsage;
  comparisons?: CarbonComparisonSettings;
  /** Mean grid intensity per country over the window, in gCO₂e/kWh. */
  intensityByCountry?: ReadonlyMap<string, number>;
}): WeeklyCarbon | undefined {
  const accountTokens = new Map(input.week.accounts.map((entry) => [entry.accountId, entry.tokens]));
  let co2Grams = 0;
  let pricedTokens = 0;
  let totalTokens = 0;

  for (const entry of input.usage.byAccount) {
    const tokens = positive(entry.tokens);
    totalTokens += tokens;
    const served = accountTokens.get(entry.accountId);
    if (!served || served <= 0 || tokens <= 0) continue;
    const account = input.week.accounts.find((candidate) => candidate.accountId === entry.accountId);
    if (!account) continue;
    // Cap at the account total: a late-arriving trace must not inflate a share.
    const share = Math.min(1, tokens / served);
    co2Grams += account.co2Grams * share;
    pricedTokens += Math.min(tokens, served);
  }

  const comparison = comparisonForUser(input);
  if (co2Grams <= 0 && !comparison) return undefined;
  return {
    co2Grams,
    tokens: Math.round(pricedTokens),
    ...(totalTokens > 0 && pricedTokens < totalTokens
      ? { coverageRatio: Math.min(1, pricedTokens / totalTokens) }
      : {}),
    ...(comparison ? { comparison } : {}),
  };
}

/**
 * What the member's tokens would have emitted on the administrator's reference
 * providers: one profile per mapped model, largest contribution first.
 */
function comparisonForUser(input: {
  usage: WeeklyCarbonUsage;
  comparisons?: CarbonComparisonSettings;
  intensityByCountry?: ReadonlyMap<string, number>;
}): WeeklyCarbonComparison | undefined {
  const settings = input.comparisons;
  if (!settings || settings.profiles.length === 0) return undefined;
  const profiles = new Map(settings.profiles.map((profile) => [profile.id, profile]));
  const perProfile = new Map<string, { label: string; co2Grams: number }>();

  for (const entry of input.usage.byModel) {
    const tokens = positive(entry.tokens);
    if (tokens <= 0) continue;
    const profileId = settings.models[entry.model];
    if (!profileId) continue;
    const profile = profiles.get(profileId);
    if (!profile) continue;
    let co2Grams: number;
    if (profile.gramsPerThousandTokens !== undefined) {
      // A published estimate: tokens / 1000 × gCO2e per 1,000 output tokens.
      co2Grams = (tokens / 1000) * profile.gramsPerThousandTokens;
    } else {
      const intensity = profile.country ? input.intensityByCountry?.get(profile.country) : undefined;
      if (intensity === undefined || !Number.isFinite(intensity)) continue;
      // tokens / 1000 k-tokens × Wh / 1000 = kWh, priced at the grid intensity.
      co2Grams = ((tokens * (profile.whPerThousandTokens ?? 0)) / 1_000_000) * intensity;
    }
    const current = perProfile.get(profile.id) ?? { label: profile.label, co2Grams: 0 };
    current.co2Grams += co2Grams;
    perProfile.set(profile.id, current);
  }

  const ranked = [...perProfile.values()].filter((entry) => entry.co2Grams > 0).sort((a, b) => b.co2Grams - a.co2Grams);
  if (ranked.length === 0) return undefined;
  return {
    label: ranked[0].label,
    co2Grams: ranked.reduce((sum, entry) => sum + entry.co2Grams, 0),
    extraProfiles: ranked.length - 1,
  };
}
