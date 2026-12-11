import assert from "node:assert/strict";
import test from "node:test";
import { parseCarbonComparisons } from "./comparison.js";

test("a complete reference profile and its model mapping are accepted", () => {
  const parsed = parseCarbonComparisons({
    profiles: [{ id: "OpenAI GPT-5.5", label: "OpenAI GPT-5.5 (US grid)", country: "UK", whPerThousandTokens: "1.2" }],
    models: { "gpt-5.4": "openai-gpt-5.5" },
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value?.profiles, [
    { id: "openai-gpt-5.5", label: "OpenAI GPT-5.5 (US grid)", country: "uk", whPerThousandTokens: 1.2 },
  ]);
  assert.deepEqual(parsed.value?.models, { "gpt-5.4": "openai-gpt-5.5" });
});

test("an empty configuration clears the comparisons", () => {
  assert.deepEqual(parseCarbonComparisons({ profiles: [], models: {} }), { ok: true, value: undefined });
  assert.deepEqual(parseCarbonComparisons(undefined), { ok: true, value: undefined });
});

test("a profile without a supported grid is refused", () => {
  const parsed = parseCarbonComparisons({
    profiles: [{ id: "x", label: "X", country: "us", whPerThousandTokens: 1 }],
  });
  assert.equal(parsed.ok, false);
  if (!parsed.ok) assert.match(parsed.error, /country/);
});

test("a profile without an energy figure is refused", () => {
  const parsed = parseCarbonComparisons({
    profiles: [{ id: "x", label: "X", country: "fr", whPerThousandTokens: 0 }],
  });
  assert.equal(parsed.ok, false);
});

test("a mapping to an unknown profile is refused", () => {
  const parsed = parseCarbonComparisons({
    profiles: [{ id: "x", label: "X", country: "fr", whPerThousandTokens: 1 }],
    models: { "gpt-5.4": "missing" },
  });
  assert.equal(parsed.ok, false);
  if (!parsed.ok) assert.match(parsed.error, /unknown profile/);
});

test("duplicate profile ids are refused", () => {
  const parsed = parseCarbonComparisons({
    profiles: [
      { id: "same", label: "A", country: "fr", whPerThousandTokens: 1 },
      { id: "same", label: "B", country: "de", whPerThousandTokens: 1 },
    ],
  });
  assert.equal(parsed.ok, false);
});
