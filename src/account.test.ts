import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AccountStore } from "./store.js";
import { updateOwnAccount } from "./account.js";
import { hashPassword } from "./users.js";
import type { User } from "./types.js";

const NOW = 1_760_000_000_000;

async function makeStore(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "multivibe-account-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = new AccountStore(path.join(directory, "accounts.json"));
  await store.init();
  const user: User = {
    id: "usr_1",
    email: "sam@example.com",
    name: "Sam",
    role: "member",
    status: "active",
    password: await hashPassword("current-secret"),
    quota: { period: "month" },
    usage: { requests: 0, tokens: 0, costUsd: 0 },
    createdAt: NOW,
    updatedAt: NOW,
  };
  await store.addUser(user);
  return { store, user };
}

test("a user changes their own email after confirming the current password", async (t) => {
  const { store, user } = await makeStore(t);

  const refused = await updateOwnAccount(store, user.id, {
    email: "new@example.com",
    currentPassword: "wrong-secret",
  });
  assert.deepEqual(refused, { ok: false, status: 403, error: "invalid_password" });
  assert.equal((await store.findUser(user.id))?.email, "sam@example.com");

  const changed = await updateOwnAccount(store, user.id, {
    email: "  New@Example.COM ",
    currentPassword: "current-secret",
  });
  assert.equal(changed.ok, true);
  if (!changed.ok) return;
  assert.equal(changed.user.email, "new@example.com");
  assert.equal((await store.findUserByEmail("new@example.com"))?.id, user.id);
});

test("an email already used by another account is refused", async (t) => {
  const { store, user } = await makeStore(t);
  await store.addUser({
    ...user,
    id: "usr_2",
    email: "other@example.com",
    password: undefined,
  });

  const result = await updateOwnAccount(store, user.id, {
    email: "other@example.com",
    currentPassword: "current-secret",
  });
  assert.deepEqual(result, { ok: false, status: 409, error: "email_taken" });
});

test("invalid addresses and unknown accounts never write", async (t) => {
  const { store, user } = await makeStore(t);
  assert.deepEqual(
    await updateOwnAccount(store, user.id, { email: "not-an-address", currentPassword: "current-secret" }),
    { ok: false, status: 400, error: "invalid_email" },
  );
  assert.deepEqual(
    await updateOwnAccount(store, "usr_missing", { email: "new@example.com" }),
    { ok: false, status: 401, error: "unauthorized" },
  );
  assert.equal((await store.findUser(user.id))?.email, "sam@example.com");
});

test("a display name can be changed and cleared without a password", async (t) => {
  const { store, user } = await makeStore(t);
  const renamed = await updateOwnAccount(store, user.id, { name: "  Samantha   Lee " });
  assert.equal(renamed.ok && renamed.user.name, "Samantha Lee");

  const cleared = await updateOwnAccount(store, user.id, { name: "" });
  assert.equal(cleared.ok, true);
  if (!cleared.ok) return;
  assert.equal(cleared.user.name, undefined);
});

test("an unchanged profile is a no-op and never re-hashes anything", async (t) => {
  const { store, user } = await makeStore(t);
  const before = await store.findUser(user.id);
  const result = await updateOwnAccount(store, user.id, {
    email: "sam@example.com",
    name: "Sam",
  });
  assert.equal(result.ok, true);
  const after = await store.findUser(user.id);
  assert.deepEqual(after, before);
});

test("product tips can be turned off and on without losing journey history", async (t) => {
  const { store, user } = await makeStore(t);
  await store.patchUser(user.id, {
    onboardingEmails: {
      sent: { connect_provider: NOW - 1_000 },
      lastSentAt: NOW - 1_000,
      token: "unsubscribe-token-value",
    },
  });

  const off = await updateOwnAccount(store, user.id, { productTips: false });
  assert.equal(off.ok, true);
  if (!off.ok) return;
  assert.ok(off.user.onboardingEmails?.optedOutAt);
  assert.equal(off.user.onboardingEmails?.sent.connect_provider, NOW - 1_000);
  assert.equal(off.user.onboardingEmails?.token, "unsubscribe-token-value");

  const on = await updateOwnAccount(store, user.id, { productTips: true });
  assert.equal(on.ok, true);
  if (!on.ok) return;
  assert.equal(on.user.onboardingEmails?.optedOutAt, undefined);
  assert.equal(on.user.onboardingEmails?.token, "unsubscribe-token-value");
});

test("product tips reject a value that is not a boolean", async (t) => {
  const { store, user } = await makeStore(t);
  assert.deepEqual(
    await updateOwnAccount(store, user.id, { productTips: "yes" }),
    { ok: false, status: 400, error: "invalid_product_tips" },
  );
});

test("the weekly recap can be turned off and on without losing its token", async (t) => {
  const { store, user } = await makeStore(t);
  await store.patchUser(user.id, {
    weeklyEmails: {
      lastSentFor: "2026-11-22T17:00:00.000Z",
      token: "weekly-unsubscribe-token-value",
    },
  });

  const off = await updateOwnAccount(store, user.id, { weeklyRecap: false });
  assert.equal(off.ok, true);
  if (!off.ok) return;
  assert.ok(off.user.weeklyEmails?.optedOutAt);
  assert.equal(
    off.user.weeklyEmails?.lastSentFor,
    "2026-11-22T17:00:00.000Z",
  );
  assert.equal(off.user.weeklyEmails?.token, "weekly-unsubscribe-token-value");

  const on = await updateOwnAccount(store, user.id, { weeklyRecap: true });
  assert.equal(on.ok, true);
  if (!on.ok) return;
  assert.equal(on.user.weeklyEmails?.optedOutAt, undefined);
  assert.equal(on.user.weeklyEmails?.token, "weekly-unsubscribe-token-value");
});

test("the weekly recap rejects a value that is not a boolean", async (t) => {
  const { store, user } = await makeStore(t);
  assert.deepEqual(
    await updateOwnAccount(store, user.id, { weeklyRecap: "yes" }),
    { ok: false, status: 400, error: "invalid_weekly_recap" },
  );
});
