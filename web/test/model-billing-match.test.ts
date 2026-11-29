import assert from "node:assert/strict";
import test from "node:test";
import { billingTargetFor, hasBilledRate } from "../../packages/ui/src/lib/modelBilling.js";

const billing = ["gpt-5.4", "openai/gpt-5.6-sol", "claude-sonnet-4-5"];

test("exact and provider-qualified ids resolve to a configured rate", () => {
  assert.equal(hasBilledRate("gpt-5.4", billing), true);
  assert.equal(hasBilledRate("openai/gpt-5.6-sol", billing), true);
  // A qualified request may use the bare configured id, never the reverse.
  assert.equal(hasBilledRate("openai/gpt-5.4", billing), true);
  assert.equal(hasBilledRate("gpt-5.4", ["openai/gpt-5.4"]), false);
});

test("dated snapshots and variants inherit their configured id", () => {
  assert.equal(hasBilledRate("gpt-5.4-2026-03-01", billing), true);
  assert.equal(hasBilledRate("gpt-5.4-2026-03", billing), true);
  assert.equal(hasBilledRate("gpt-5.4:reasoning", billing), true);
  assert.equal(hasBilledRate("claude-sonnet-4-5-latest", billing), true);
});

test("siblings and unrelated models stay unpriced", () => {
  assert.equal(hasBilledRate("gpt-5.4-mini", billing), false);
  assert.equal(hasBilledRate("gpt-5.5", billing), false);
  assert.equal(hasBilledRate("gpt-5.4x", billing), false);
  assert.equal(hasBilledRate("", billing), false);
});

test("an alias price is saved under the first served model", () => {
  const alias = { model: "coding", viaAlias: true, resolvedModel: "gpt-5.3-codex" };
  assert.equal(billingTargetFor("coding", alias), "gpt-5.3-codex");
  assert.equal(billingTargetFor(" coding ", alias), "gpt-5.3-codex");
  // A direct model keeps its own id, and a stale suggestion never applies.
  assert.equal(billingTargetFor("gpt-5.4-mini", null), "gpt-5.4-mini");
  assert.equal(billingTargetFor("gpt-5.4-mini", alias), "gpt-5.4-mini");
  assert.equal(billingTargetFor("gpt-5.4", { model: "gpt-5.4", viaAlias: false, resolvedModel: "gpt-5.4" }), "gpt-5.4");
});
