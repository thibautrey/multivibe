import assert from "node:assert/strict";
import test from "node:test";

import { clampReasoningEffort } from "./helpers.js";

test("raises minimal effort for every OpenAI GPT model", () => {
  for (const model of [
    "gpt-6.1-terra",
    "openai/gpt-6.1-terra",
    "litellm/gpt-5.6-terra",
    "GPT-6.1-Sol",
    "gpt-5.2-codex",
  ]) {
    assert.equal(clampReasoningEffort(model, "minimal"), "low", model);
  }
});

test("leaves supported efforts untouched for OpenAI GPT models", () => {
  for (const effort of ["none", "low", "medium", "high", "xhigh", "max"]) {
    assert.equal(clampReasoningEffort("gpt-6.1-terra", effort), effort);
  }
});

test("keeps minimal for non-GPT models and the gpt-5.1 xhigh cap", () => {
  assert.equal(clampReasoningEffort("deepseek-v4.1-flash", "minimal"), "minimal");
  assert.equal(clampReasoningEffort("gpt-5.1", "xhigh"), "high");
});
