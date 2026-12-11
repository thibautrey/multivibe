import assert from "node:assert/strict";
import test from "node:test";
import {
  CARBON_PROVIDER_BENCHMARKS,
  benchmarkIdForModel,
  findBenchmark,
  profileFromBenchmark,
} from "./provider-benchmarks.js";

test("every provider of the estimate sheet is shipped with its three scenarios", () => {
  assert.deepEqual(
    CARBON_PROVIDER_BENCHMARKS.map((entry) => entry.id),
    ["meta", "openai", "anthropic", "alibaba", "google", "amazon", "xai"],
  );
  const openai = findBenchmark("openai");
  assert.equal(openai?.wh.central, 1);
  assert.equal(openai?.gramsLocation.central, 0.46);
  // Anthropic has no market-based figure: the sheet says not estimable.
  assert.equal(findBenchmark("anthropic")?.gramsMarket, null);
});

test("a known provider becomes a ready-to-edit reference profile", () => {
  const google = findBenchmark("google");
  assert.ok(google);
  const profile = profileFromBenchmark(google!, "central", "location");
  assert.equal(profile.gramsPerThousandTokens, 0.25);
  assert.equal(profile.gramsBasis, "location");
  assert.equal(profile.whPerThousandTokens, 0.7);
  assert.equal(profile.benchmarkId, "google");
  assert.match(profile.label, /Google/);
  // Asking for a market-based figure that does not exist falls back to location.
  const fallback = profileFromBenchmark(findBenchmark("anthropic")!, "central", "market");
  assert.equal(fallback.gramsBasis, "location");
  assert.equal(fallback.gramsPerThousandTokens, 0.68);
});

test("a served model id resolves to its provider family", () => {
  assert.equal(benchmarkIdForModel("gpt-6.1-terra"), "openai");
  assert.equal(benchmarkIdForModel("o3-mini"), "openai");
  assert.equal(benchmarkIdForModel("claude-sonnet-5"), "anthropic");
  assert.equal(benchmarkIdForModel("gemini-3-pro"), "google");
  assert.equal(benchmarkIdForModel("meta-llama/llama-4-70b"), "meta");
  assert.equal(benchmarkIdForModel("qwen3-embedding-8b"), "alibaba");
  assert.equal(benchmarkIdForModel("grok-5"), "xai");
  assert.equal(benchmarkIdForModel("local-alias"), null, "a local alias names no provider");
});
