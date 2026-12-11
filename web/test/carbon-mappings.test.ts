import assert from "node:assert/strict";
import test from "node:test";
import {
  benchmarkIdForModel,
  profileFromBenchmark,
  suggestModelMappings,
  type CarbonComparisons,
} from "../../packages/ui/src/domain/carbon.js";

const benchmarks = [
  {
    id: "openai",
    label: "OpenAI",
    wh: { low: 0.4, central: 1, high: 3.5 },
    gramsLocation: { low: 0.13, central: 0.46, high: 1.75 },
    gramsMarket: 0.46,
    confidence: "medium",
    modelPrefixes: ["gpt", "codex"],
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
];

test("a known provider prefills label, grams and basis", () => {
  const profile = profileFromBenchmark(benchmarks[0], "central", "location", "p1");
  assert.equal(profile.id, "p1");
  assert.equal(profile.gramsPerThousandTokens, 0.46);
  assert.equal(profile.whPerThousandTokens, 1);
  assert.equal(profile.benchmarkId, "openai");
  assert.equal(profile.gramsBasis, "location");
});

test("model mappings are suggested only for known families with a profile", () => {
  const comparisons: CarbonComparisons = {
    profiles: [
      { id: "p-openai", label: "OpenAI · central", benchmarkId: "openai", gramsPerThousandTokens: 0.46 },
      { id: "manual", label: "My rig", country: "fr", whPerThousandTokens: 1.2 },
    ],
    models: { "gpt-5.4": "manual" },
    benchmarks,
  };
  const suggested = suggestModelMappings(comparisons, [
    "gpt-5.4", // already mapped, never overwritten
    "gpt-5.3-codex",
    "claude-sonnet-5", // no Anthropic profile yet
    "mistral-small-latest", // unknown family
  ]);
  assert.deepEqual(suggested, { "gpt-5.3-codex": "p-openai" });
  assert.equal(benchmarkIdForModel("claude-sonnet-5", benchmarks), "anthropic");
  assert.equal(benchmarkIdForModel("local-alias", benchmarks), null);
});
