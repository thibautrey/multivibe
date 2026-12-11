import assert from "node:assert/strict";
import test from "node:test";
import { weeklyCarbonForUser } from "./carbon.js";
import type { CarbonWeekFootprint } from "../carbon/service.js";
import type { CarbonComparisonSettings } from "../types.js";

const week: CarbonWeekFootprint = {
  from: "2026-12-03",
  to: "2026-12-09",
  days: 7,
  accounts: [
    {
      accountId: "gpu-fr",
      country: "fr",
      basis: "daily-energy",
      tokens: 10_000_000,
      generatedTokens: 10_000_000,
      energyKwh: 63,
      gramsPerKwh: 50,
      intensityDays: 7,
      co2Grams: 3150,
    },
    {
      accountId: "gpu-de",
      country: "de",
      basis: "tokens",
      tokens: 2_000_000,
      generatedTokens: 2_000_000,
      energyKwh: 2.06,
      gramsPerKwh: 300,
      intensityDays: 7,
      co2Grams: 618,
    },
  ],
  totals: { co2Grams: 3768, energyKwh: 65.06, tokens: 12_000_000 },
};

const comparisons: CarbonComparisonSettings = {
  profiles: [
    { id: "openai-us", label: "OpenAI GPT-5.5 (US grid)", country: "uk", whPerThousandTokens: 1.2 },
    { id: "mistral-fr", label: "Mistral Large (FR grid)", country: "fr", whPerThousandTokens: 0.9 },
  ],
  models: { "gpt-5.4": "openai-us", "mistral-large": "mistral-fr" },
};

const intensityByCountry = new Map([
  ["fr", 50],
  ["de", 300],
  ["uk", 200],
]);

test("a member's footprint follows their share of each runtime's tokens", () => {
  const result = weeklyCarbonForUser({
    week,
    usage: {
      byAccount: [
        { accountId: "gpu-fr", tokens: 2_500_000 },
        { accountId: "gpu-de", tokens: 500_000 },
      ],
      byModel: [{ model: "gpt-5.4", tokens: 3_000_000 }],
    },
  });
  assert.ok(result);
  // 25 % of 3150 g plus 25 % of 618 g
  assert.equal(Math.round(result.co2Grams * 100) / 100, 942);
  assert.equal(result.tokens, 3_000_000);
  assert.equal(result.coverageRatio, undefined, "every token ran on a priced runtime");
});

test("tokens on an unpriced runtime are reported as partial coverage", () => {
  const result = weeklyCarbonForUser({
    week,
    usage: {
      byAccount: [
        { accountId: "gpu-fr", tokens: 5_000_000 },
        { accountId: "cloud-only", tokens: 5_000_000 },
      ],
      byModel: [],
    },
  });
  assert.ok(result);
  assert.equal(Math.round(result.co2Grams), 1575);
  assert.equal(result.coverageRatio, 0.5);
});

test("a share is capped at the runtime's own tokens", () => {
  const result = weeklyCarbonForUser({
    week,
    usage: { byAccount: [{ accountId: "gpu-fr", tokens: 50_000_000 }], byModel: [] },
  });
  assert.ok(result);
  assert.equal(Math.round(result.co2Grams), 3150);
  assert.equal(result.tokens, 10_000_000);
});

test("the comparison prices the same tokens on the configured equivalents", () => {
  const result = weeklyCarbonForUser({
    week,
    usage: {
      byAccount: [{ accountId: "gpu-fr", tokens: 1_000_000 }],
      byModel: [
        { model: "gpt-5.4", tokens: 2_000_000 },
        { model: "mistral-large", tokens: 1_000_000 },
        { model: "unmapped-model", tokens: 9_000_000 },
      ],
    },
    comparisons,
    intensityByCountry,
  });
  assert.ok(result?.comparison);
  // gpt-5.4: 2M × 1.2 Wh/1k → 2.4 kWh × 200 g/kWh = 480 g
  // mistral: 1M × 0.9 → 0.9 kWh × 50 = 45 g
  assert.equal(Math.round(result.comparison.co2Grams), 525);
  assert.equal(result.comparison.label, "OpenAI GPT-5.5 (US grid)", "largest contributor names the line");
  assert.equal(result.comparison.extraProfiles, 1);
});

test("no mapping or no profile intensity means no comparison, not a zero", () => {
  const noMapping = weeklyCarbonForUser({
    week,
    usage: { byAccount: [{ accountId: "gpu-fr", tokens: 1 }], byModel: [{ model: "unmapped", tokens: 1_000_000 }] },
    comparisons,
    intensityByCountry,
  });
  assert.equal(noMapping?.comparison, undefined);

  const noIntensity = weeklyCarbonForUser({
    week,
    usage: { byAccount: [{ accountId: "gpu-fr", tokens: 1 }], byModel: [{ model: "gpt-5.4", tokens: 1_000_000 }] },
    comparisons,
    intensityByCountry: new Map(),
  });
  assert.equal(noIntensity?.comparison, undefined);
});

test("a member with nothing priced and nothing compared gets no block", () => {
  assert.equal(
    weeklyCarbonForUser({
      week,
      usage: { byAccount: [{ accountId: "cloud-only", tokens: 1_000_000 }], byModel: [] },
    }),
    undefined,
  );
});

test("a published provider estimate is priced without any grid lookup", () => {
  const carbon = weeklyCarbonForUser({
    week: {
      from: "2026-12-05",
      to: "2026-12-11",
      days: 7,
      accounts: [
        {
          accountId: "gpu-1",
          country: "fr",
          basis: "daily-energy",
          tokens: 10_000_000,
          generatedTokens: 2_000_000,
          energyKwh: 20,
          gramsPerKwh: 40,
          intensityDays: 7,
          co2Grams: 800,
        },
      ],
      totals: { co2Grams: 800, energyKwh: 20, tokens: 10_000_000 },
    },
    usage: {
      byAccount: [{ accountId: "gpu-1", tokens: 10_000_000 }],
      byModel: [
        { model: "gpt-6.1-terra", tokens: 1_000_000 },
        { model: "claude-sonnet-5", tokens: 1_000_000 },
      ],
    },
    comparisons: {
      profiles: [
        { id: "openai", label: "OpenAI", gramsPerThousandTokens: 0.46 },
        { id: "anthropic", label: "Anthropic", gramsPerThousandTokens: 0.68 },
      ],
      models: { "gpt-6.1-terra": "openai", "claude-sonnet-5": "anthropic" },
    },
    // No grid intensity at all: a published estimate must not need one.
    intensityByCountry: new Map(),
  });
  assert.ok(carbon?.comparison);
  // 1M tokens each: 1000 × 0.46 + 1000 × 0.68 = 1140 g, Anthropic largest.
  assert.equal(Math.round(carbon!.comparison!.co2Grams), 1140);
  assert.equal(carbon!.comparison!.label, "Anthropic");
  assert.equal(carbon!.comparison!.extraProfiles, 1);
});
