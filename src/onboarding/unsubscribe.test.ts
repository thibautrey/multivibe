import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AccountStore } from "../store.js";
import type { User } from "../types.js";
import {
  findUserByOnboardingToken,
  optOutOfOnboarding,
  renderOnboardingUnsubscribePage,
} from "./unsubscribe.js";

const NOW = 1_760_000_000_000;
const TOKEN = "unsubscribe-token-value-1234567890";

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: "usr_1",
    email: "sam@example.com",
    role: "member",
    status: "active",
    quota: { period: "month" },
    usage: { requests: 0, tokens: 0, costUsd: 0 },
    createdAt: NOW,
    updatedAt: NOW,
    onboardingEmails: { sent: { connect_provider: NOW }, token: TOKEN },
    ...overrides,
  };
}

async function makeStore(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "multivibe-unsub-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = new AccountStore(path.join(directory, "accounts.json"));
  await store.init();
  const user = makeUser();
  await store.addUser(user);
  return { store, user };
}

test("a token finds only its owner", () => {
  const users = [makeUser()];
  assert.equal(findUserByOnboardingToken(users, TOKEN)?.id, "usr_1");
  assert.equal(findUserByOnboardingToken(users, "short"), undefined);
  assert.equal(findUserByOnboardingToken(users, `${TOKEN}x`), undefined);
  assert.equal(
    findUserByOnboardingToken([makeUser({ onboardingEmails: { sent: {} } })], TOKEN),
    undefined,
  );
});

test("opting out is idempotent and keeps the sent history", async (t) => {
  const { store, user } = await makeStore(t);

  const first = await optOutOfOnboarding(store, TOKEN, NOW + 1_000);
  assert.equal(first?.onboardingEmails?.optedOutAt, NOW + 1_000);
  assert.equal(first?.onboardingEmails?.sent.connect_provider, NOW);

  const second = await optOutOfOnboarding(store, TOKEN, NOW + 5_000);
  assert.equal(second?.onboardingEmails?.optedOutAt, NOW + 1_000);
  assert.equal((await store.findUser(user.id))?.onboardingEmails?.token, TOKEN);
});

test("an unknown token never writes", async (t) => {
  const { store, user } = await makeStore(t);
  assert.equal(await optOutOfOnboarding(store, "unknown-token-value-12345", NOW), null);
  assert.equal((await store.findUser(user.id))?.onboardingEmails?.optedOutAt, undefined);
});

test("the confirmation page asks before changing anything", () => {
  const html = renderOnboardingUnsubscribePage({ status: "confirm", token: TOKEN });
  assert.ok(html.includes('method="post"'));
  assert.ok(html.includes('action="/unsubscribe/onboarding"'));
  assert.ok(html.includes(`value="${TOKEN}"`));
  assert.ok(html.includes("Unsubscribe from product tips"));
});

test("the done and invalid pages carry no form", () => {
  const done = renderOnboardingUnsubscribePage({ status: "done", token: TOKEN });
  assert.ok(done.includes("not send you any more"));
  assert.ok(!done.includes("<form"));

  const invalid = renderOnboardingUnsubscribePage({ status: "invalid", token: "x" });
  assert.ok(invalid.includes("no longer valid"));
  assert.ok(!invalid.includes("<form"));
});

test("a token cannot break out of the form attribute", () => {
  const html = renderOnboardingUnsubscribePage({
    status: "confirm",
    token: '"><script>alert(1)</script>',
  });
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.ok(html.includes("&quot;&gt;&lt;script&gt;"));
});
