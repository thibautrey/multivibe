import assert from "node:assert/strict";
import test from "node:test";
import { completedSetupAccountId } from "../../packages/ui/src/lib/providerSetupCompletion.js";

test("a new account for the configured provider completes the setup", () => {
  const known = new Set(["first"]);
  const accounts = [
    { id: "first", provider: "openai" },
    { id: "second", provider: "openai" },
  ];

  assert.equal(completedSetupAccountId(accounts, known, "openai"), "second");
});

test("accounts that existed before the setup never complete it", () => {
  const known = new Set(["first"]);
  const accounts = [{ id: "first", provider: "openai" }];

  assert.equal(completedSetupAccountId(accounts, known, "openai"), undefined);
});

test("a setup only completes for the provider it was creating", () => {
  const accounts = [
    { id: "opencode", provider: "opencode" },
    { id: "grok", provider: "xai" },
  ];

  assert.equal(completedSetupAccountId(accounts, new Set(), "openai"), undefined);
  assert.equal(completedSetupAccountId(accounts, new Set(), "github-copilot"), undefined);
  assert.equal(completedSetupAccountId(accounts, new Set(), "opencode"), "opencode");
});

test("an account without a provider is an OpenAI account", () => {
  assert.equal(completedSetupAccountId([{ id: "legacy" }], new Set(), "openai"), "legacy");
});
