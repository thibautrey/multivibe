import assert from "node:assert/strict";
import test from "node:test";
import { computeCarbonMix, EMISSION_FACTORS_G_PER_KWH, NON_GENERATION_SERIES } from "./emission-factors.js";

test("a 100 % nuclear mix uses the nuclear lifecycle factor", () => {
  const mix = computeCarbonMix([{ nuclear: 1000 }, { nuclear: 1000 }], 60);
  assert.equal(mix.generationMwh, 2000);
  assert.equal(mix.gramsPerKwh, EMISSION_FACTORS_G_PER_KWH.nuclear);
  assert.deepEqual(mix.mixMwh, { nuclear: 2000 });
});

test("intensity is energy-weighted across sources, not a plain mean of factors", () => {
  // 100 MW coal + 900 MW wind for one hour: (100*820 + 900*11) / 1000
  const mix = computeCarbonMix([{ fossil_hard_coal: 100, wind_onshore: 900 }], 60);
  assert.equal(mix.generationMwh, 1000);
  assert.equal(mix.gramsPerKwh, (100 * 820 + 900 * 11) / 1000);
});

test("quarter-hour samples are integrated by duration", () => {
  const mix = computeCarbonMix([{ solar: 400 }, { solar: 400 }, { solar: 400 }, { solar: 400 }], 15);
  assert.equal(mix.generationMwh, 400);
  assert.equal(mix.sampledMinutes, 60);
});

test("load, exchange and storage never enter the production mix", () => {
  const mix = computeCarbonMix(
    [
      {
        load: 9000,
        residual_load: 7000,
        cross_border_electricity_trading: -2500,
        renewable_share_of_load: 40,
        hydro_pumped_storage: 500,
        hydro_pumped_storage_consumption: -400,
        battery: 90,
        battery_consumption: -80,
        nuclear: 1000,
      },
    ],
    60,
  );
  assert.deepEqual(mix.mixMwh, { nuclear: 1000 });
  assert.equal(mix.generationMwh, 1000);
  assert.equal(mix.gramsPerKwh, EMISSION_FACTORS_G_PER_KWH.nuclear);
  for (const series of Object.keys(mix.mixMwh)) assert.equal(NON_GENERATION_SERIES.has(series), false);
});

test("negative samples are clamped and null samples ignored", () => {
  const mix = computeCarbonMix([{ wind_onshore: -50, solar: 0, nuclear: null }], 60);
  assert.equal(mix.generationMwh, 0);
  assert.equal(mix.gramsPerKwh, null);
});

test("an unknown production series is counted, reported, and excluded from the intensity", () => {
  const mix = computeCarbonMix([{ nuclear: 100, antimatter: 300 }], 60);
  assert.equal(mix.generationMwh, 100);
  assert.equal(mix.unclassifiedMwh, 300);
  assert.equal(mix.gramsPerKwh, EMISSION_FACTORS_G_PER_KWH.nuclear);
});

test("a day without generation has no intensity instead of a zero", () => {
  const mix = computeCarbonMix([{}, {}], 15);
  assert.equal(mix.gramsPerKwh, null);
  assert.equal(mix.generationMwh, 0);
});
