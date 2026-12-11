import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AccountStore } from "../store.js";
import type { User } from "../types.js";
import { PaymentsError, PaymentsService, startPaymentsPoller } from "./service.js";
import { createStubBroker, type StubBroker } from "./test-broker.js";

const NOW = 1_760_000_000_000;

function makeUser(id: string, email: string): User {
  return {
    id,
    email,
    name: id,
    role: "member",
    status: "active",
    quota: { period: "month", creditUsd: 20 },
    usage: { periodStart: undefined, requests: 0, tokens: 0, costUsd: 0, grantedCostUsd: 0 },
    walletUsd: 0,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "multivibe-payments-"));
  const store = new AccountStore(path.join(dir, "accounts.json"));
  await store.init();
  const broker = await createStubBroker();
  const service = new PaymentsService({
    store,
    credentialsPath: path.join(dir, "payments-credentials.json"),
    brokerUrl: broker.url,
    now: () => NOW,
  });
  await service.startEnrollment();
  await service.pollEnrollment();
  await service.updateSettings({
    packs: [
      {
        id: "pack_10",
        amountCents: 1000,
        currency: "EUR",
        creditUsd: 10,
        label: "10 EUR",
      },
    ],
  });
  await store.addUser(makeUser("usr_1", "sam@example.com"));
  await store.addUser(makeUser("usr_2", "other@example.com"));
  return {
    dir,
    store,
    broker,
    service,
    cleanup: async () => {
      await broker.close();
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

function walletOf(store: AccountStore, id: string): number {
  return store.getCachedUsers().find((user) => user.id === id)?.walletUsd ?? 0;
}

test("enrollment stores credentials with 0600 permissions and enables billing", async () => {
  const harness = await setup();
  try {
    const credentialsPath = path.join(harness.dir, "payments-credentials.json");
    const stat = await fs.stat(credentialsPath);
    assert.equal(stat.mode & 0o777, 0o600);
    const raw = JSON.parse(await fs.readFile(credentialsPath, "utf8"));
    assert.equal(raw.instanceId, harness.broker.instanceId);
    assert.equal(raw.secret, harness.broker.secret);
    const settings = await harness.service.settings();
    assert.equal(settings.enabled, true);
    assert.equal(settings.instanceId, harness.broker.instanceId);
    assert.equal(settings.commissionBps, 500);
    assert.equal(settings.currency, "EUR");
  } finally {
    await harness.cleanup();
  }
});

test("Stripe onboarding returns to the instance and stores the account", async () => {
  const harness = await setup();
  try {
    assert.equal((await harness.service.settings()).connect?.status ?? "not_connected", "not_connected");
    const onboarding = await harness.service.connectOnboarding({
      email: "admin@example.com",
      origin: "https://instance.test",
    });
    assert.equal(onboarding.url, "https://connect.stripe.test/onboard");
    assert.equal(
      harness.broker.onboarding.at(-1)?.returnUrl,
      "https://instance.test/?tab=payments&connect=return",
    );
    const settings = await harness.service.settings();
    assert.equal(settings.connect?.status, "pending");
    assert.equal(settings.connect?.accountId, "acct_test");
    assert.equal(settings.connect?.chargesEnabled, false);

    const live = await harness.service.refreshConnect();
    assert.equal(live.status, "active");
    assert.equal(live.chargesEnabled, true);
    assert.equal((await harness.service.settings()).connect?.chargesEnabled, true);
  } finally {
    await harness.cleanup();
  }
});

test("onboarding still runs when the visible origin is plain HTTP", async () => {
  const harness = await setup();
  try {
    // Stripe rejects an http:// return URL in live mode. A proxy that hides the
    // public scheme must not turn onboarding into a 502: drop the redirect.
    const onboarding = await harness.service.connectOnboarding({
      origin: "http://instance.test",
    });
    assert.equal(onboarding.url, "https://connect.stripe.test/onboard");
    assert.equal(harness.broker.onboarding.at(-1)?.returnUrl, undefined);
    assert.equal(harness.broker.onboarding.at(-1)?.refreshUrl, undefined);
  } finally {
    await harness.cleanup();
  }
});

test("a top-up credits the wallet only after Stripe confirms", async () => {
  const harness = await setup();
  try {
    const checkout = await harness.service.checkout(
      "usr_1",
      "pack_10",
      "http://127.0.0.1:1455",
    );
    assert.equal(checkout.amountCents, 1000);
    assert.equal(checkout.feeCents, 50);
    assert.equal(walletOf(harness.store, "usr_1"), 0);

    const pending = await harness.service.paymentStatus(checkout.sessionId, "usr_1");
    assert.equal(pending.payment.status, "open");
    assert.equal(walletOf(harness.store, "usr_1"), 0);

    harness.broker.markPaid(checkout.sessionId);
    const paid = await harness.service.paymentStatus(checkout.sessionId, "usr_1");
    assert.equal(paid.payment.status, "paid");
    assert.equal(paid.walletUsd, 10);
    assert.equal(walletOf(harness.store, "usr_1"), 10);

    // The same return URL hit twice never doubles the credit.
    await harness.service.paymentStatus(checkout.sessionId, "usr_1");
    const user = await harness.store.findUser("usr_1");
    assert.equal(user?.walletUsd, 10);
    assert.equal(
      user?.creditLedger?.filter((entry) => entry.kind === "topup").length,
      1,
    );
    assert.equal(user?.creditLedger?.[0]?.paymentId, checkout.paymentId);
    assert.match(user?.creditLedger?.[0]?.note ?? "", /Stripe EUR 10\.00/);
  } finally {
    await harness.cleanup();
  }
});

test("a member cannot claim another member's checkout", async () => {
  const harness = await setup();
  try {
    const checkout = await harness.service.checkout("usr_1", "pack_10", "http://localhost");
    harness.broker.markPaid(checkout.sessionId);
    await assert.rejects(
      harness.service.paymentStatus(checkout.sessionId, "usr_2"),
      (error: unknown) => error instanceof PaymentsError && error.status === 404,
    );
    assert.equal(walletOf(harness.store, "usr_1"), 0);
    await harness.service.paymentStatus(checkout.sessionId, "usr_1");
    assert.equal(walletOf(harness.store, "usr_1"), 10);
  } finally {
    await harness.cleanup();
  }
});

test("an unknown checkout session is a 404, not a broker outage", async () => {
  const harness = await setup();
  try {
    await assert.rejects(
      harness.service.paymentStatus("cs_missing", "usr_1"),
      (error: unknown) => error instanceof PaymentsError && error.status === 404,
    );
  } finally {
    await harness.cleanup();
  }
});

test("the outbox cursor advances and a replay never double-credits", async () => {
  const harness = await setup();
  try {
    const checkout = await harness.service.checkout("usr_1", "pack_10", "http://localhost");
    harness.broker.markPaid(checkout.sessionId);
    const first = await harness.service.syncEvents();
    assert.equal(first.applied, 1);
    assert.equal(first.cursor, 1);
    assert.equal(walletOf(harness.store, "usr_1"), 10);

    // Simulate a lost cursor (process killed after the credit, before the
    // settings flush): the event is replayed and must be ignored.
    await harness.service.updateSettings({ lastEventCursor: 0 });
    const replay = await harness.service.syncEvents();
    assert.equal(replay.cursor, 1);
    assert.equal(walletOf(harness.store, "usr_1"), 10);
    const user = await harness.store.findUser("usr_1");
    assert.equal(user?.creditLedger?.length, 1);
  } finally {
    await harness.cleanup();
  }
});

test("a broker outage keeps the cursor so events are applied later", async () => {
  const harness = await setup();
  try {
    const checkout = await harness.service.checkout("usr_1", "pack_10", "http://localhost");
    harness.broker.markPaid(checkout.sessionId);
    harness.broker.failEvents = true;
    await assert.rejects(harness.service.syncEvents());
    assert.equal((await harness.service.settings()).lastEventCursor ?? 0, 0);
    assert.equal(walletOf(harness.store, "usr_1"), 0);

    harness.broker.failEvents = false;
    const recovered = await harness.service.syncEvents();
    assert.equal(recovered.applied, 1);
    assert.equal(walletOf(harness.store, "usr_1"), 10);
  } finally {
    await harness.cleanup();
  }
});

test("partial then full refunds debit the wallet proportionally", async () => {
  const harness = await setup();
  try {
    const checkout = await harness.service.checkout("usr_1", "pack_10", "http://localhost");
    harness.broker.markPaid(checkout.sessionId);
    await harness.service.syncEvents();
    assert.equal(walletOf(harness.store, "usr_1"), 10);

    const partial = await harness.service.refund(checkout.paymentId, { amountCents: 250 });
    assert.equal(partial.amountCents, 250);
    await harness.service.syncEvents();
    assert.equal(walletOf(harness.store, "usr_1"), 7.5);

    await harness.service.refund(checkout.paymentId);
    await harness.service.syncEvents();
    assert.equal(walletOf(harness.store, "usr_1"), 0);

    // Replaying the refund event after a lost cursor changes nothing.
    await harness.service.updateSettings({ lastEventCursor: 0 });
    await harness.service.syncEvents();
    assert.equal(walletOf(harness.store, "usr_1"), 0);
    const user = await harness.store.findUser("usr_1");
    assert.equal(user?.creditLedger?.filter((entry) => entry.kind === "refund").length, 2);
  } finally {
    await harness.cleanup();
  }
});

test("a dispute returns the whole credited amount and can drive the wallet negative", async () => {
  const harness = await setup();
  try {
    const checkout = await harness.service.checkout("usr_1", "pack_10", "http://localhost");
    harness.broker.markPaid(checkout.sessionId);
    await harness.service.syncEvents();
    // The member spends most of the credit before the chargeback.
    await harness.store.adjustUserWallet("usr_1", -9.5, { kind: "debit" });
    assert.equal(walletOf(harness.store, "usr_1"), 0.5);

    harness.broker.markDisputed(checkout.sessionId);
    await harness.service.syncEvents();
    assert.equal(walletOf(harness.store, "usr_1"), -9.5);
  } finally {
    await harness.cleanup();
  }
});

test("reconciliation credits a paid session whose event was missed", async () => {
  const harness = await setup();
  try {
    const checkout = await harness.service.checkout("usr_1", "pack_10", "http://localhost");
    harness.broker.markPaid(checkout.sessionId);
    const result = await harness.service.reconcile();
    assert.equal(result.checked, 1);
    assert.equal(result.credited, 1);
    assert.equal(walletOf(harness.store, "usr_1"), 10);

    const again = await harness.service.reconcile();
    assert.equal(again.credited, 0);
    assert.equal(walletOf(harness.store, "usr_1"), 10);
  } finally {
    await harness.cleanup();
  }
});

test("member billing exposes only the caller's payments", async () => {
  const harness = await setup();
  try {
    const first = await harness.service.checkout("usr_1", "pack_10", "http://localhost");
    harness.broker.markPaid(first.sessionId);
    await harness.service.syncEvents();
    const second = await harness.service.checkout("usr_2", "pack_10", "http://localhost");
    harness.broker.markPaid(second.sessionId);
    await harness.service.syncEvents();

    const user1 = await harness.store.findUser("usr_1");
    const user2 = await harness.store.findUser("usr_2");
    if (!user1 || !user2) throw new Error("missing users");
    const billing1 = await harness.service.memberBilling(user1);
    const billing2 = await harness.service.memberBilling(user2);
    assert.equal(billing1.payments.length, 1);
    assert.equal(billing1.payments[0]?.paymentId, first.paymentId);
    assert.equal(billing2.payments[0]?.paymentId, second.paymentId);
    assert.equal(billing1.walletUsd, 10);
    assert.equal(billing1.connected, false);
  } finally {
    await harness.cleanup();
  }
});

test("disabled billing refuses checkout before calling the broker", async () => {
  const harness = await setup();
  try {
    await harness.service.updateSettings({ enabled: false });
    await assert.rejects(
      harness.service.checkout("usr_1", "pack_10", "http://localhost"),
      (error: unknown) => error instanceof PaymentsError && error.code === "payments_disabled",
    );
  } finally {
    await harness.cleanup();
  }
});

test("unknown or disabled packs are refused", async () => {
  const harness = await setup();
  try {
    await assert.rejects(
      harness.service.checkout("usr_1", "nope", "http://localhost"),
      (error: unknown) => error instanceof PaymentsError && error.code === "pack_not_found",
    );
    await harness.service.updateSettings({
      packs: [
        {
          id: "hidden",
          amountCents: 1000,
          currency: "EUR",
          creditUsd: 10,
          enabled: false,
        },
      ],
    });
    await assert.rejects(
      harness.service.checkout("usr_1", "hidden", "http://localhost"),
      (error: unknown) => error instanceof PaymentsError && error.code === "pack_not_found",
    );
  } finally {
    await harness.cleanup();
  }
});

test("the poller applies events and can be stopped", async () => {
  const harness = await setup();
  try {
    const checkout = await harness.service.checkout("usr_1", "pack_10", "http://localhost");
    harness.broker.markPaid(checkout.sessionId);
    const poller = startPaymentsPoller(harness.service, { intervalMs: 60_000 });
    await poller.tick();
    assert.equal(walletOf(harness.store, "usr_1"), 10);
    poller.stop();
  } finally {
    await harness.cleanup();
  }
});

test("auto top-up uses the saved card and the selected pack", async () => {
  const harness = await setup();
  try {
    await harness.store.patchUser("usr_1", {
      autoRecharge: { enabled: true, thresholdUsd: 5, packId: "pack_10" },
    });

    const refused = await harness.service.autoRecharge("usr_1", "attempt-1");
    assert.deepEqual(refused.status, "failed");
    assert.equal(refused.reason, "no_payment_method");
    // The broker saw the request but refused it: no payment exists.
    assert.equal(harness.broker.payments.size, 0);

    harness.broker.markCardSaved();
    const result = await harness.service.autoRecharge("usr_1", "attempt-2");
    assert.equal(result.status, "succeeded");
    const call = harness.broker.autoRechargeCalls.at(-1);
    assert.equal(call?.packId, "pack_10");
    assert.equal(call?.creditUsd, 10);
    assert.equal(call?.amountCents, 1000);

    // The broker emits the same payment.succeeded event as a normal purchase.
    await harness.service.syncEvents();
    assert.equal(walletOf(harness.store, "usr_1"), 10);
  } finally {
    await harness.cleanup();
  }
});

test("a card that needs authentication is reported without credit", async () => {
  const harness = await setup();
  try {
    await harness.store.patchUser("usr_1", {
      autoRecharge: { enabled: true, thresholdUsd: 5, packId: "pack_10" },
    });
    harness.broker.markCardSaved();
    harness.broker.autoRechargeStatus = "requires_action";
    const result = await harness.service.autoRecharge("usr_1", "attempt-3");
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "authentication_required");
    await harness.service.syncEvents();
    assert.equal(walletOf(harness.store, "usr_1"), 0);
  } finally {
    await harness.cleanup();
  }
});

test("auto top-up with a removed pack fails without touching the broker", async () => {
  const harness = await setup();
  try {
    await harness.store.patchUser("usr_1", {
      autoRecharge: { enabled: true, thresholdUsd: 5, packId: "pack_gone" },
    });
    harness.broker.markCardSaved();
    const result = await harness.service.autoRecharge("usr_1", "attempt-4");
    assert.deepEqual(result, { status: "failed", reason: "pack_not_found" });
    assert.equal(harness.broker.autoRechargeCalls.length, 0);
  } finally {
    await harness.cleanup();
  }
});

test("member billing reports the saved card used by auto top-up", async () => {
  const harness = await setup();
  try {
    const before = await harness.service.memberBilling(
      (await harness.store.findUser("usr_1"))!,
    );
    assert.equal(before.paymentMethod.saved, false);
    harness.broker.markCardSaved();
    const after = await harness.service.memberBilling(
      (await harness.store.findUser("usr_1"))!,
    );
    assert.deepEqual(after.paymentMethod, { saved: true, brand: "visa", last4: "4242" });
  } finally {
    await harness.cleanup();
  }
});


test("a member subscribes to a published plan and cannot subscribe twice", async () => {
  const harness = await setup();
  try {
    await harness.store.patchSettings({
      subscriptionPlans: [
        {
          id: "pro",
          name: "Pro",
          priceUsd: 19,
          fiveHour: { creditUsd: 5 },
          week: { creditUsd: 25 },
        },
        { id: "draft", name: "Draft" },
      ],
    });
    const user = (await harness.store.findUser("usr_1"))!;
    await harness.service.updateSettings({
      connect: {
        status: "active",
        chargesEnabled: true,
        payoutsEnabled: true,
        requirementsDue: [],
        updatedAt: NOW,
      },
    });
    const session = await harness.service.subscribe(user, "pro", "http://localhost:3000");
    assert.match(session.url, /checkout\.stripe\.test/);
    const payment = [...harness.broker.payments.values()].find(
      (candidate) => candidate.planRef === "pro",
    );
    assert.equal(payment?.kind, "subscription");
    assert.equal(payment?.amountCents, 1900);

    await assert.rejects(
      harness.service.subscribe(user, "draft", "http://localhost:3000"),
      /no price yet/,
    );

    harness.broker.setSubscription({
      id: "sub_1",
      userRef: "usr_1",
      planRef: "pro",
      status: "active",
      cancelAtPeriodEnd: false,
      currentPeriodEnd: NOW + 30 * 24 * 60 * 60 * 1000,
      interval: "month",
      amountCents: 1900,
      currency: "EUR",
      paidPeriods: 1,
      createdAt: NOW,
      updatedAt: NOW,
    });
    await assert.rejects(
      harness.service.subscribe(user, "pro", "http://localhost:3000"),
      /already has a subscription/,
    );
  } finally {
    await harness.cleanup();
  }
});

test("subscription events activate the plan, then downgrade once the period ends", async () => {
  const harness = await setup();
  try {
    await harness.store.patchSettings({
      subscriptionPlans: [
        {
          id: "pro",
          name: "Pro",
          priceUsd: 19,
          fiveHour: { creditUsd: 5 },
          week: { creditUsd: 25 },
        },
      ],
    });
    const periodEnd = NOW + 30 * 24 * 60 * 60 * 1000;
    harness.broker.emit("subscription.activated", {
      id: "sub_1",
      userRef: "usr_1",
      planRef: "pro",
      status: "active",
      cancelAtPeriodEnd: false,
      currentPeriodEnd: periodEnd,
      interval: "month",
      amountCents: 1900,
      currency: "EUR",
    });
    await harness.service.syncEvents();
    let user = await harness.store.findUser("usr_1");
    assert.equal(user?.plan?.mode, "subscription");
    assert.equal(user?.plan?.name, "Pro");
    assert.equal(user?.plan?.subscription?.id, "sub_1");
    assert.equal(user?.plan?.windows?.length, 2);

    harness.broker.emit("subscription.updated", {
      id: "sub_1",
      userRef: "usr_1",
      planRef: "pro",
      status: "active",
      cancelAtPeriodEnd: true,
      currentPeriodEnd: periodEnd,
      interval: "month",
      amountCents: 1900,
      currency: "EUR",
    });
    await harness.service.syncEvents();
    user = await harness.store.findUser("usr_1");
    assert.equal(user?.plan?.subscription?.cancelAtPeriodEnd, true);
    assert.equal(user?.plan?.mode, "subscription");

    // The member keeps the quota until the paid period is over.
    harness.broker.emit("subscription.canceled", {
      id: "sub_1",
      userRef: "usr_1",
      planRef: "pro",
      status: "canceled",
      cancelAtPeriodEnd: false,
      currentPeriodEnd: periodEnd,
    });
    await harness.service.syncEvents();
    user = await harness.store.findUser("usr_1");
    assert.equal(user?.plan?.mode, "subscription");
    assert.equal(user?.plan?.subscription?.status, "canceled");
    // The carried remainder lives as long as the paid period does.
    await harness.store.patchUser("usr_1", { carryUsd: 4 });

    harness.broker.emit("subscription.canceled", {
      id: "sub_1",
      userRef: "usr_1",
      planRef: "pro",
      status: "canceled",
      cancelAtPeriodEnd: false,
      currentPeriodEnd: NOW - 1000,
    });
    await harness.service.syncEvents();
    user = await harness.store.findUser("usr_1");
    assert.equal(user?.plan?.mode, "usage");
    // Ended subscription: the carried credit is forfeited with it.
    assert.equal(user?.carryUsd, undefined);
  } finally {
    await harness.cleanup();
  }
});

test("cancelling a subscription goes through the broker and keeps the period", async () => {
  const harness = await setup();
  try {
    harness.broker.setSubscription({
      id: "sub_1",
      userRef: "usr_1",
      planRef: "pro",
      status: "active",
      cancelAtPeriodEnd: false,
      currentPeriodEnd: NOW + 30 * 24 * 60 * 60 * 1000,
      interval: "month",
      amountCents: 1900,
      currency: "EUR",
      paidPeriods: 1,
      createdAt: NOW,
      updatedAt: NOW,
    });
    const user = (await harness.store.findUser("usr_1"))!;
    const result = await harness.service.cancelSubscription(user);
    assert.equal(result.cancelAtPeriodEnd, true);
    assert.deepEqual(harness.broker.cancelCalls, ["sub_1"]);
    const billing = await harness.service.memberBilling(user);
    assert.equal(billing.subscription?.id, "sub_1");
    assert.equal(billing.plans.length, 0);
  } finally {
    await harness.cleanup();
  }
});

test("the carry-over switch is stored with the payment settings", async () => {
  const harness = await setup();
  try {
    await harness.service.updateSettings({ carryOverUnusedCredits: true });
    assert.equal((await harness.service.settings()).carryOverUnusedCredits, true);
    await harness.service.updateSettings({ carryOverUnusedCredits: false });
    assert.equal((await harness.service.settings()).carryOverUnusedCredits, false);
  } finally {
    await harness.cleanup();
  }
});
