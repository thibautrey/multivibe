import assert from "node:assert/strict";
import test from "node:test";
import { completedSetupAccountId, isActiveSetupFlow } from "../../packages/ui/src/lib/providerSetupCompletion.js";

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

test("the first matching newcomer wins when several accounts appear", () => {
  const known = new Set(["first"]);
  const accounts = [
    { id: "first", provider: "openai" },
    { id: "grok", provider: "xai" },
    { id: "second", provider: "openai" },
    { id: "third", provider: "openai" },
  ];

  assert.equal(completedSetupAccountId(accounts, known, "openai"), "second");
});

test("a completed poll closes the dialog only while its own flow is active", () => {
  assert.equal(isActiveSetupFlow("flow-a", "flow-a"), true);
  // The account watcher already closed the dialog; closing again is a no-op.
  assert.equal(isActiveSetupFlow(null, "flow-a"), true);
  assert.equal(isActiveSetupFlow(undefined, "flow-a"), true);
  // The user cancelled and started another sign-in: leave that dialog alone.
  assert.equal(isActiveSetupFlow("flow-b", "flow-a"), false);
});
