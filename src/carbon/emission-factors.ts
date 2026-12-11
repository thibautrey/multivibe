/**
 * Lifecycle emission factors used to turn a production mix into a carbon
 * intensity in grams of CO2-equivalent per kWh.
 *
 * Values are indicative medians for lifecycle emissions (gCO2e/kWh) of the
 * generation technologies exposed by Energy-Charts. They are deliberately
 * coarse: the goal is a comparable order of magnitude per European grid, not a
 * certified footprint. `methodology` is persisted with every snapshot so a later
 * change of factors never silently rewrites history.
 */
export const CARBON_METHODOLOGY = "production-mix-lifecycle-factors-v1";

export const EMISSION_FACTORS_G_PER_KWH: Readonly<Record<string, number>> = {
  nuclear: 12,
  wind_onshore: 11,
  wind_offshore: 12,
  solar: 45,
  hydro_run_of_river: 24,
  hydro_water_reservoir: 24,
  geothermal: 38,
  marine: 20,
  other_renewables: 10,
  biomass: 230,
  waste: 330,
  others: 500,
  fossil_hard_coal: 820,
  fossil_brown_coal_lignite: 1050,
  fossil_coal_derived_gas: 600,
  fossil_gas: 490,
  fossil_oil: 650,
  fossil_peat: 900,
};

/**
 * Series the `public_power` endpoint returns that are *not* generation and must
 * not enter the denominator of the intensity:
 *
 * - `load` / `residual_load` / `*_share_*` are demand or ratios, not energy.
 * - `cross_border_electricity_trading` is the net exchange, not national
 *   production (the estimate is a production-mix intensity, as documented).
 * - Pumped storage and batteries are storage: their discharge is energy that
 *   was already counted when it was generated, so counting it again would
 *   understate the intensity.
 */
export const NON_GENERATION_SERIES: ReadonlySet<string> = new Set([
  "load",
  "residual_load",
  "cross_border_electricity_trading",
  "renewable_share_of_load",
  "renewable_share_of_generation",
  "hydro_pumped_storage",
  "hydro_pumped_storage_consumption",
  "battery",
  "battery_consumption",
]);

export type CarbonMixComputation = {
  /** Weighted lifecycle intensity of the production mix, or null without generation. */
  gramsPerKwh: number | null;
  /** Produced energy per source over the window, in MWh. */
  mixMwh: Record<string, number>;
  /** Total produced energy in MWh. */
  generationMwh: number;
  /** Energy reported under a series this build cannot price (never in the mix). */
  unclassifiedMwh: number;
  /** Number of production samples multiplied by their duration. */
  sampledMinutes: number;
};

/**
 * Integrate one production window (MW samples) into energy and carbon.
 *
 * `samples` are the API's `values` objects, one per timestamp; each sample is
 * assumed to last `intervalMinutes`. Negative values (consumption series,
 * storage charging) are clamped to zero.
 */
export function computeCarbonMix(
  samples: ReadonlyArray<Readonly<Record<string, number | null | undefined>>>,
  intervalMinutes: number,
): CarbonMixComputation {
  const hoursPerSample = Math.max(0, Number.isFinite(intervalMinutes) ? intervalMinutes : 0) / 60;
  const mixMwh: Record<string, number> = {};
  let generationMwh = 0;
  let unclassifiedMwh = 0;
  let carbonGrams = 0;
  let sampledMinutes = 0;

  for (const sample of samples) {
    sampledMinutes += Math.max(0, intervalMinutes);
    for (const [series, raw] of Object.entries(sample)) {
      if (NON_GENERATION_SERIES.has(series)) continue;
      const megawatts = Number(raw);
      if (!Number.isFinite(megawatts) || megawatts <= 0) continue;
      const mwh = megawatts * hoursPerSample;
      const factor = EMISSION_FACTORS_G_PER_KWH[series];
      if (factor === undefined) {
        unclassifiedMwh += mwh;
        continue;
      }
      mixMwh[series] = (mixMwh[series] ?? 0) + mwh;
      generationMwh += mwh;
      // grams = kWh × gCO2e/kWh; MWh × 1000 kWh/MWh
      carbonGrams += mwh * 1000 * factor;
    }
  }

  return {
    gramsPerKwh: generationMwh > 0 ? carbonGrams / (generationMwh * 1000) : null,
    mixMwh,
    generationMwh,
    unclassifiedMwh,
    sampledMinutes,
  };
}
