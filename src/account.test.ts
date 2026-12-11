import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AccountStore } from "./store.js";
import { updateOwnAccount } from "./account.js";
import { hashPassword, publicUser } from "./users.js";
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

test("the master switch mutes optional email without touching the per-list choices", async (t) => {
  const { store, user } = await makeStore(t);
  await store.patchUser(user.id, {
    weeklyEmails: { token: "weekly-token-value-123456" },
    emailPreferences: { token: "master-token-value-123456" },
  });

  const off = await updateOwnAccount(store, user.id, { allEmails: false });
  assert.equal(off.ok, true);
  if (!off.ok) return;
  assert.ok(off.user.emailPreferences?.optedOutAt);
  assert.equal(off.user.emailPreferences?.token, "master-token-value-123456");
  // The list preference itself is untouched: only the master flag moved.
  assert.equal(off.user.weeklyEmails?.optedOutAt, undefined);

  const on = await updateOwnAccount(store, user.id, { allEmails: true });
  assert.equal(on.ok, true);
  if (!on.ok) return;
  assert.equal(on.user.emailPreferences?.optedOutAt, undefined);
  assert.equal(on.user.emailPreferences?.token, "master-token-value-123456");
});

test("the master switch rejects a value that is not a boolean", async (t) => {
  const { store, user } = await makeStore(t);
  assert.deepEqual(
    await updateOwnAccount(store, user.id, { allEmails: "yes" }),
    { ok: false, status: 400, error: "invalid_all_emails" },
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

test("subscription offers can be turned off and on without losing their token", async (t) => {
  const { store, user } = await makeStore(t);
  await store.patchUser(user.id, {
    subscriptionOffers: {
      lastSentFor: "2026-12-07T08:00:00.000Z",
      token: "offer-unsubscribe-token-value",
    },
  });

  const off = await updateOwnAccount(store, user.id, {
    subscriptionOffers: false,
  });
  assert.equal(off.ok, true);
  if (!off.ok) return;
  assert.ok(off.user.subscriptionOffers?.optedOutAt);
  assert.equal(
    off.user.subscriptionOffers?.lastSentFor,
    "2026-12-07T08:00:00.000Z",
  );
  assert.equal(
    off.user.subscriptionOffers?.token,
    "offer-unsubscribe-token-value",
  );
  assert.equal(publicUser(off.user).subscriptionOffers, false);

  const on = await updateOwnAccount(store, user.id, {
    subscriptionOffers: true,
  });
  assert.equal(on.ok, true);
  if (!on.ok) return;
  assert.equal(on.user.subscriptionOffers?.optedOutAt, undefined);
  assert.equal(
    on.user.subscriptionOffers?.token,
    "offer-unsubscribe-token-value",
  );
  assert.equal(publicUser(on.user).subscriptionOffers, true);
});

test("subscription offers reject a value that is not a boolean", async (t) => {
  const { store, user } = await makeStore(t);
  assert.deepEqual(
    await updateOwnAccount(store, user.id, { subscriptionOffers: "yes" }),
    { ok: false, status: 400, error: "invalid_subscription_offers" },
  );
});

test("the low-balance alert defaults to $5 and a member can change it", async (t) => {
  const { store, user } = await makeStore(t);
  assert.deepEqual(publicUser((await store.findUser(user.id))!).lowBalanceAlert, {
    enabled: true,
    thresholdUsd: 5,
  });

  const custom = await updateOwnAccount(store, user.id, {
    lowBalanceAlert: { thresholdUsd: 12.5 },
  });
  assert.equal(custom.ok, true);
  assert.deepEqual((await store.findUser(user.id))?.lowBalanceEmails, { thresholdUsd: 12.5 });
  assert.deepEqual(publicUser((await store.findUser(user.id))!).lowBalanceAlert, {
    enabled: true,
    thresholdUsd: 12.5,
  });

  const off = await updateOwnAccount(store, user.id, {
    lowBalanceAlert: { enabled: false },
  });
  assert.equal(off.ok, true);
  assert.equal(publicUser((await store.findUser(user.id))!).lowBalanceAlert.enabled, false);
  // The chosen amount survives an opt-out and a later re-enable.
  assert.equal(publicUser((await store.findUser(user.id))!).lowBalanceAlert.thresholdUsd, 12.5);

  await updateOwnAccount(store, user.id, { lowBalanceAlert: { enabled: true } });
  assert.deepEqual(publicUser((await store.findUser(user.id))!).lowBalanceAlert, {
    enabled: true,
    thresholdUsd: 12.5,
  });

  // Returning to $5 clears the stored override instead of pinning the default.
  await updateOwnAccount(store, user.id, { lowBalanceAlert: { thresholdUsd: 5 } });
  assert.equal((await store.findUser(user.id))?.lowBalanceEmails?.thresholdUsd, undefined);
});

test("invalid low-balance settings are refused without writing", async (t) => {
  const { store, user } = await makeStore(t);
  assert.deepEqual(
    await updateOwnAccount(store, user.id, { lowBalanceAlert: { thresholdUsd: -1 } }),
    { ok: false, status: 400, error: "invalid_low_balance_threshold" },
  );
  assert.deepEqual(
    await updateOwnAccount(store, user.id, { lowBalanceAlert: { thresholdUsd: "five" } }),
    { ok: false, status: 400, error: "invalid_low_balance_threshold" },
  );
  assert.deepEqual(
    await updateOwnAccount(store, user.id, {
      lowBalanceAlert: { enabled: "yes" } as unknown as { enabled: string },
    }),
    { ok: false, status: 400, error: "invalid_low_balance_alert" },
  );
  assert.deepEqual(await updateOwnAccount(store, user.id, { lowBalanceAlert: null }), {
    ok: false,
    status: 400,
    error: "invalid_low_balance_alert",
  });
  assert.equal((await store.findUser(user.id))?.lowBalanceEmails, undefined);
});

test("raising the threshold above the current balance confirms with an alert", async (t) => {
  const { store, user } = await makeStore(t);
  await store.adjustUserWallet(user.id, 3, { kind: "topup" });
  const notices: string[] = [];
  store.setLowBalanceNotifier((notice) => notices.push(notice.userId));

  await updateOwnAccount(store, user.id, { lowBalanceAlert: { thresholdUsd: 10 } });
  assert.deepEqual(notices, [user.id]);
  assert.equal(
    (await store.findUser(user.id))?.lowBalanceEmails?.lastNotifiedAt !== undefined,
    true,
  );
});

test("auto top-up is opt-in and stores the threshold and pack", async (t) => {
  const { store, user } = await makeStore(t);
  assert.deepEqual(publicUser((await store.findUser(user.id))!).autoRecharge, {
    enabled: false,
    thresholdUsd: 5,
  });

  const saved = await updateOwnAccount(store, user.id, {
    autoRecharge: { enabled: true, thresholdUsd: 10, packId: " pack_10 " },
  });
  assert.equal(saved.ok, true);
  assert.deepEqual(publicUser((await store.findUser(user.id))!).autoRecharge, {
    enabled: true,
    thresholdUsd: 10,
    packId: "pack_10",
  });

  const off = await updateOwnAccount(store, user.id, {
    autoRecharge: { enabled: false },
  });
  assert.equal(off.ok, true);
  assert.deepEqual(publicUser((await store.findUser(user.id))!).autoRecharge, {
    enabled: false,
    thresholdUsd: 10,
    packId: "pack_10",
  });
});

test("a policy change clears the last attempt so a still-low balance can charge", async (t) => {
  const { store, user } = await makeStore(t);
  await store.patchUser(user.id, {
    autoRecharge: {
      enabled: true,
      thresholdUsd: 10,
      packId: "pack_10",
      lastAttemptAt: 123,
      lastAttemptStatus: "failed",
      lastAttemptPaymentId: "pay_old",
    },
  });
  const notices: string[] = [];
  store.setAutoRechargeNotifier((notice) => {
    notices.push(notice.packId);
    return { status: "succeeded", paymentId: "pay_new" };
  });
  await store.adjustUserWallet(user.id, 3, { kind: "topup" });

  await updateOwnAccount(store, user.id, { autoRecharge: { packId: "pack_20" } });
  assert.deepEqual(notices, ["pack_20"]);
  await Promise.resolve();
  const state = (await store.findUser(user.id))?.autoRecharge;
  assert.equal(state?.lastAttemptStatus, "succeeded");
  assert.equal(state?.lastAttemptPaymentId, "pay_new");
});

test("invalid auto top-up settings are refused without writing", async (t) => {
  const { store, user } = await makeStore(t);
  assert.deepEqual(
    await updateOwnAccount(store, user.id, { autoRecharge: { thresholdUsd: -1 } }),
    { ok: false, status: 400, error: "invalid_auto_recharge_threshold" },
  );
  for (const bad of [null, true, [7], "0x10", ""]) {
    assert.deepEqual(
      await updateOwnAccount(store, user.id, {
        autoRecharge: { thresholdUsd: bad },
      }),
      { ok: false, status: 400, error: "invalid_auto_recharge_threshold" },
    );
  }
  assert.deepEqual(
    await updateOwnAccount(store, user.id, {
      autoRecharge: { enabled: "yes" },
    }),
    { ok: false, status: 400, error: "invalid_auto_recharge" },
  );
  assert.deepEqual(
    await updateOwnAccount(store, user.id, {
      autoRecharge: { packId: "x".repeat(121) },
    }),
    { ok: false, status: 400, error: "invalid_auto_recharge_pack" },
  );
  assert.equal((await store.findUser(user.id))?.autoRecharge, undefined);
});
