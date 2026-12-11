import assert from "node:assert/strict";
import test from "node:test";
import { FakeStripe } from "./fake-stripe.js";
import { MarketplaceBroker } from "./service.js";
import { MarketplaceStore } from "./store.js";
import { instanceView } from "./service.js";
import type { Instance } from "./types.js";

const NOW = 1_760_000_000_000;

function setup() {
  const store = new MarketplaceStore();
  const stripe = new FakeStripe();
  const broker = new MarketplaceBroker({
    store,
    stripe,
    publicUrl: "https://broker.test",
    livemode: false,
    now: () => NOW,
  });
  return { store, stripe, broker };
}

async function onboarded(
  broker: MarketplaceBroker,
  stripe: FakeStripe,
  instance: Instance,
): Promise<string> {
  const onboarding = await broker.connectOnboarding(instance, {});
  stripe.enableCharges(onboarding.accountId);
  // Stripe reports capabilities asynchronously through webhooks; the instance
  // refreshes once before selling.
  await broker.connectStatus(instance, { refresh: true });
  return onboarding.accountId;
}

async function enrolled(broker: MarketplaceBroker) {
  const ticket = await broker.startEnrollment();
  await broker.claimEnrollment(ticket.code, { name: "Atelier", country: "FR", currency: "EUR" });
  const polled = await broker.pollEnrollment(ticket.code, ticket.deviceCode);
  assert.equal(polled.status, "approved");
  if (polled.status !== "approved" || !polled.instanceSecret) throw new Error("missing secret");
  const instance = broker.requireInstance(polled.instanceSecret);
  return { ticket, secret: polled.instanceSecret, instance };
}

test("enrollment hands the secret out exactly once", async () => {
  const { broker } = setup();
  const ticket = await broker.startEnrollment();
  assert.match(ticket.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const pending = await broker.pollEnrollment(ticket.code, ticket.deviceCode);
  assert.equal(pending.status, "pending");
  await assert.rejects(
    broker.pollEnrollment(ticket.code, "wrong-device-code"),
    /Invalid device code/,
  );
  await broker.claimEnrollment(ticket.code, { name: "Atelier", country: "FR", currency: "EUR" });
  const first = await broker.pollEnrollment(ticket.code, ticket.deviceCode);
  assert.equal(first.status, "approved");
  if (first.status !== "approved") return;
  assert.equal(first.consumed, false);
  assert.ok(first.instanceSecret);
  const second = await broker.pollEnrollment(ticket.code, ticket.deviceCode);
  assert.equal(second.status, "approved");
  if (second.status !== "approved") return;
  assert.equal(second.consumed, true);
  assert.equal(second.instanceSecret, undefined);
  await assert.rejects(
    broker.claimEnrollment(ticket.code, { name: "Other" }),
    /already used/,
  );
});

test("expired enrollment codes are refused", async () => {
  const { broker } = setup();
  const ticket = await broker.startEnrollment();
  const later = new MarketplaceBroker({
    store: (broker as unknown as { store: MarketplaceStore }).store,
    stripe: new FakeStripe(),
    publicUrl: "https://broker.test",
    livemode: false,
    now: () => NOW + 11 * 60 * 1000,
  });
  await assert.rejects(
    later.pollEnrollment(ticket.code, ticket.deviceCode),
    /expired/,
  );
});

test("connect onboarding creates a direct-charge account and reuses it", async () => {
  const { broker, stripe } = setup();
  const { instance } = await enrolled(broker);
  const first = await broker.connectOnboarding(instance, {});
  assert.match(first.url, /connect\.stripe\.test/);
  const second = await broker.connectOnboarding(instance, {});
  assert.equal(second.accountId, first.accountId);
  assert.equal(stripe.accountLinks, 2);

  let status = await broker.connectStatus(instance);
  assert.equal(status.status, "restricted");
  assert.deepEqual(status.requirementsDue, ["business_profile.url"]);

  stripe.enableCharges(first.accountId);
  status = await broker.connectStatus(instance, { refresh: true, loginLink: true });
  assert.equal(status.status, "active");
  assert.equal(status.chargesEnabled, true);
  assert.match(status.dashboardUrl ?? "", /dashboard\.stripe\.test/);
});

test("a submitted account reports verification instead of blocking onboarding", async () => {
  const { broker, stripe } = setup();
  const { instance } = await enrolled(broker);
  const onboarding = await broker.connectOnboarding(instance, {});
  const account = stripe.accounts.get(onboarding.accountId);
  assert.ok(account);
  account.requirements.currently_due = [];
  account.verification_pending = true;

  const status = await broker.connectStatus(instance, { refresh: true });
  assert.equal(status.status, "pending");
  assert.equal(status.verificationPending, true);
  assert.deepEqual(status.requirementsDue, []);
});

test("checkout requires an onboarded account and charges the marketplace commission", async () => {
  const { broker, stripe } = setup();
  const { instance } = await enrolled(broker);
  await assert.rejects(
    broker.createCheckout(instance, {
      amountCents: 1000,
      creditUsd: 10,
      userRef: "usr_1",
      successUrl: "https://instance.test/billing/return",
    }),
    /Connect Stripe/,
  );

  const accountId = await onboarded(broker, stripe, instance);
  const checkout = await broker.createCheckout(instance, {
    amountCents: 1000,
    creditUsd: 10,
    userRef: "usr_1",
    successUrl: "https://instance.test/billing/return",
    customerEmail: "sam@example.com",
    packId: "pack_10",
  });
  assert.equal(checkout.feeCents, 50);
  assert.equal(checkout.netCents, 950);
  assert.equal(checkout.currency, "EUR");
  assert.equal(stripe.checkoutCalls.length, 1);
  assert.equal(stripe.checkoutCalls[0]?.account, accountId);
  assert.equal(stripe.checkoutCalls[0]?.input.feeCents, 50);
  assert.deepEqual(stripe.checkoutCalls[0]?.input.metadata, {
    instance_id: instance.id,
    payment_id: checkout.paymentId,
    user_ref: "usr_1",
    kind: "topup",
    credit_usd: "10",
  });
});

test("checkout validates amount, currency, credit and plan", async () => {
  const { broker, stripe } = setup();
  const { instance } = await enrolled(broker);
  const accountId = await onboarded(broker, stripe, instance);
  const base = {
    amountCents: 1000,
    creditUsd: 10,
    userRef: "usr_1",
    successUrl: "https://instance.test/billing",
  };
  await assert.rejects(broker.createCheckout(instance, { ...base, amountCents: 10 }), /Amount/);
  await assert.rejects(broker.createCheckout(instance, { ...base, currency: "USD" }), /currency/);
  await assert.rejects(broker.createCheckout(instance, { ...base, creditUsd: 0 }), /Credit/);
  await assert.rejects(broker.createCheckout(instance, { ...base, userRef: "" }), /member/);
  await assert.rejects(
    broker.createCheckout(instance, { ...base, kind: "subscription" }),
    /plan reference/,
  );
  const subscription = await broker.createCheckout(instance, {
    ...base,
    kind: "subscription",
    planRef: "plan_pro",
    interval: "month",
  });
  assert.equal(subscription.feeCents, 50);
  assert.equal(stripe.checkoutCalls.at(-1)?.input.applicationFeePercent, 5);
});

test("an unpaid checkout is not credited, a paid one is emitted once", async () => {
  const { broker, stripe, store } = setup();
  const { instance } = await enrolled(broker);
  const accountId = await onboarded(broker, stripe, instance);
  const checkout = await broker.createCheckout(instance, {
    amountCents: 2000,
    creditUsd: 20,
    userRef: "usr_1",
    successUrl: "https://instance.test/billing",
  });

  let status = await broker.paymentStatus(instance, checkout.sessionId);
  assert.equal(status.status, "open");

  stripe.markPaid(checkout.sessionId);
  status = await broker.paymentStatus(instance, checkout.sessionId);
  assert.equal(status.status, "paid");
  assert.equal(status.netCents, 1900);

  const events = broker.listEvents(instance.id, 0, 50);
  assert.equal(events.events.length, 1);
  assert.equal(events.events[0]?.type, "payment.succeeded");
  assert.equal(events.events[0]?.payload.creditUsd, 20);
  assert.equal(events.events[0]?.payload.userRef, "usr_1");
  assert.equal(events.cursor, 1);

  // A repeated status poll never emits a second credit event.
  await broker.paymentStatus(instance, checkout.sessionId);
  assert.equal(broker.listEvents(instance.id, 0, 50).events.length, 1);
  assert.equal(store.findPayment(checkout.paymentId)?.status, "paid");
});

test("webhooks are idempotent and scoped to the right Stripe mode", async () => {
  const { broker, stripe } = setup();
  const { instance } = await enrolled(broker);
  const accountId = await onboarded(broker, stripe, instance);
  const checkout = await broker.createCheckout(instance, {
    amountCents: 1000,
    creditUsd: 10,
    userRef: "usr_1",
    successUrl: "https://instance.test/billing",
  });
  const event = {
    id: "evt_1",
    type: "checkout.session.completed",
    account: accountId,
    livemode: false,
    data: {
      object: {
        id: checkout.sessionId,
        payment_status: "paid",
        payment_intent: "pi_1",
      },
    },
  };
  const first = await broker.handleStripeEvent(event, "connect");
  assert.equal(first.handled, true);
  const replay = await broker.handleStripeEvent(event, "connect");
  assert.equal(replay.duplicate, true);
  assert.equal(broker.listEvents(instance.id, 0, 10).events.length, 1);

  const live = await broker.handleStripeEvent({ ...event, id: "evt_live", livemode: true }, "connect");
  assert.equal(live.handled, false);
  assert.equal(live.reason, "wrong_mode");

  const missingAccount = await broker.handleStripeEvent(
    { ...event, id: "evt_2", account: undefined },
    "connect",
  );
  assert.equal(missingAccount.reason, "missing_account");
});

test("expired checkouts emit checkout.expired and never credit", async () => {
  const { broker, stripe, store } = setup();
  const { instance } = await enrolled(broker);
  const accountId = await onboarded(broker, stripe, instance);
  const checkout = await broker.createCheckout(instance, {
    amountCents: 1000,
    creditUsd: 10,
    userRef: "usr_1",
    successUrl: "https://instance.test/billing",
  });
  const session = stripe.sessions.get(checkout.sessionId);
  if (session) session.status = "expired";
  const status = await broker.paymentStatus(instance, checkout.sessionId);
  assert.equal(status.status, "expired");
  const events = broker.listEvents(instance.id, 0, 10);
  assert.equal(events.events.at(-1)?.type, "checkout.expired");
  assert.equal(events.events.some((event) => event.type === "payment.succeeded"), false);
  assert.equal(store.findPayment(checkout.paymentId)?.status, "expired");
});

test("refunds are partial then full and emit a single event", async () => {
  const { broker, stripe, store } = setup();
  const { instance } = await enrolled(broker);
  const accountId = await onboarded(broker, stripe, instance);
  const checkout = await broker.createCheckout(instance, {
    amountCents: 5000,
    creditUsd: 50,
    userRef: "usr_1",
    successUrl: "https://instance.test/billing",
  });
  const payment = store.findPayment(checkout.paymentId);
  if (!payment) throw new Error("missing payment");
  stripe.markPaid(checkout.sessionId);
  await broker.paymentStatus(instance, checkout.sessionId);
  const paid = store.findPayment(checkout.paymentId);
  assert.ok(paid);
  // The fake Stripe echoes the requested amount.
  stripe.createRefund = async (input) => {
    stripe.refundCalls.push({ input, account: accountId });
    return {
      id: `re_${stripe.refundCalls.length}`,
      amount: input.amountCents ?? 5000,
      status: "succeeded",
      payment_intent: input.paymentIntentId,
    };
  };

  const first = await broker.refund(instance, {
    paymentId: checkout.paymentId,
    amountCents: 2000,
    refundApplicationFee: true,
  });
  assert.equal(first.amountCents, 2000);
  assert.equal(first.payment.status, "paid");
  assert.equal(first.payment.refundedCents, 2000);
  assert.equal(stripe.refundCalls[0]?.input.refundApplicationFee, true);

  const second = await broker.refund(instance, { paymentId: checkout.paymentId });
  assert.equal(second.payment.status, "refunded");
  assert.equal(second.payment.refundedCents, 5000);
  const refundEvents = broker
    .listEvents(instance.id, 0, 50)
    .events.filter((event) => event.type === "payment.refunded");
  assert.equal(refundEvents.length, 2);
  assert.equal(refundEvents.at(-1)?.payload.refundedCents, 5000);
  await assert.rejects(broker.refund(instance, { paymentId: checkout.paymentId }), /fully refunded/);
});

test("earnings net out commission and refunds", async () => {
  const { broker, stripe, store } = setup();
  const { instance } = await enrolled(broker);
  const accountId = await onboarded(broker, stripe, instance);
  const checkout = await broker.createCheckout(instance, {
    amountCents: 10_000,
    creditUsd: 100,
    userRef: "usr_1",
    successUrl: "https://instance.test/billing",
  });
  stripe.markPaid(checkout.sessionId);
  await broker.paymentStatus(instance, checkout.sessionId);
  stripe.createRefund = async (input) => ({
    id: "re_1",
    amount: input.amountCents ?? 10_000,
    status: "succeeded",
    payment_intent: input.paymentIntentId,
  });
  await broker.refund(instance, { paymentId: checkout.paymentId, amountCents: 1000 });
  const earnings = broker.earnings(instance);
  assert.equal(earnings.grossCents, 10_000);
  assert.equal(earnings.feeCents, 500);
  assert.equal(earnings.refundedCents, 1000);
  assert.equal(earnings.netCents, 8500);
  assert.equal(earnings.paidCount, 1);
  assert.equal(store.findPayment(checkout.paymentId)?.status, "paid");
});

test("a rotated secret keeps working during the overlap window", async () => {
  const { broker } = setup();
  const { instance, secret } = await enrolled(broker);
  const rotated = await broker.rotateSecret(instance);
  assert.notEqual(rotated.instanceSecret, secret);
  assert.ok(broker.authenticate(secret));
  assert.ok(broker.authenticate(rotated.instanceSecret));
  const later = new MarketplaceBroker({
    store: (broker as unknown as { store: MarketplaceStore }).store,
    stripe: new FakeStripe(),
    publicUrl: "https://broker.test",
    livemode: false,
    now: () => NOW + 25 * 60 * 60 * 1000,
  });
  assert.equal(later.authenticate(secret), undefined);
  assert.ok(later.authenticate(rotated.instanceSecret));
});

test("instance view never exposes the secret", async () => {
  const { broker } = setup();
  const { instance } = await enrolled(broker);
  const view = instanceView(instance) as unknown as Record<string, unknown>;
  assert.equal(view.secretHash, undefined);
  assert.equal(view.secretSealed, undefined);
  assert.equal(view.commissionBps, 500);
});

test("a paid checkout saves the card and auto-recharge charges it off-session", async () => {
  const { broker, stripe } = setup();
  const { instance } = await enrolled(broker);
  const accountId = await onboarded(broker, stripe, instance);
  const checkout = await broker.createCheckout(instance, {
    amountCents: 1000,
    creditUsd: 10,
    userRef: "usr_1",
    successUrl: "https://instance.test/billing",
    customerEmail: "sam@example.com",
  });
  // Checkout collects the card on the Stripe customer so a later charge needs
  // no browser.
  assert.equal(stripe.customerCalls.length, 1);
  assert.equal(stripe.checkoutCalls.at(-1)?.input.savePaymentMethod, true);
  assert.equal(stripe.checkoutCalls.at(-1)?.input.customerId !== undefined, true);
  assert.deepEqual(broker.paymentMethod(instance, "usr_1"), { saved: false });

  stripe.markPaid(checkout.sessionId);
  await broker.paymentStatus(instance, checkout.sessionId);
  assert.deepEqual(broker.paymentMethod(instance, "usr_1"), {
    saved: true,
    brand: "visa",
    last4: "4242",
  });

  const auto = await broker.autoRecharge(instance, {
    userRef: "usr_1",
    amountCents: 2000,
    creditUsd: 20,
    packId: "pack_20",
    customerEmail: "sam@example.com",
  });
  assert.equal(auto.status, "succeeded");
  assert.equal(auto.creditUsd, 20);
  assert.equal(stripe.paymentIntentCalls.length, 1);
  assert.match(stripe.paymentIntentCalls[0]?.input.customerId ?? "", /^cus_test_/);
  assert.equal(stripe.paymentIntentCalls[0]?.input.paymentMethodId, "pm_test_saved");
  assert.equal(stripe.paymentIntentCalls[0]?.account, accountId);
  assert.equal(stripe.paymentIntentCalls[0]?.input.metadata.auto_recharge, "1");

  const credited = broker
    .listEvents(instance.id, 0, 50)
    .events.filter((event) => event.type === "payment.succeeded");
  assert.equal(credited.length, 2);
  assert.equal(credited.at(-1)?.payload.creditUsd, 20);
  assert.equal(credited.at(-1)?.payload.userRef, "usr_1");
});

test("auto-recharge refuses a member without a saved card", async () => {
  const { broker, stripe } = setup();
  const { instance } = await enrolled(broker);
  await onboarded(broker, stripe, instance);
  await assert.rejects(
    broker.autoRecharge(instance, {
      userRef: "usr_missing",
      amountCents: 1000,
      creditUsd: 10,
    }),
    /saved payment method/,
  );
});

test("a declined auto-recharge is recorded as failed", async () => {
  const { broker, stripe, store } = setup();
  const { instance } = await enrolled(broker);
  await onboarded(broker, stripe, instance);
  const checkout = await broker.createCheckout(instance, {
    amountCents: 1000,
    creditUsd: 10,
    userRef: "usr_1",
    successUrl: "https://instance.test/billing",
  });
  stripe.markPaid(checkout.sessionId);
  await broker.paymentStatus(instance, checkout.sessionId);

  stripe.paymentIntentStatus = "requires_payment_method";
  const auto = await broker.autoRecharge(instance, {
    userRef: "usr_1",
    amountCents: 1000,
    creditUsd: 10,
  });
  assert.equal(auto.status, "failed");
  assert.equal(store.findPayment(auto.paymentId)?.status, "failed");
  const failed = broker
    .listEvents(instance.id, 0, 50)
    .events.find((event) => event.type === "payment.failed");
  assert.equal(failed?.payload.reason, "card_declined");
  assert.equal(failed?.payload.creditUsd, 10);
});

test("a late success corrects an auto-recharge that first looked failed", async () => {
  const { broker, stripe, store } = setup();
  const { instance } = await enrolled(broker);
  await onboarded(broker, stripe, instance);
  const checkout = await broker.createCheckout(instance, {
    amountCents: 1000,
    creditUsd: 10,
    userRef: "usr_1",
    successUrl: "https://instance.test/billing",
  });
  stripe.markPaid(checkout.sessionId);
  await broker.paymentStatus(instance, checkout.sessionId);

  // A network timeout on the instance side can surface as failed while Stripe
  // captured the card; the authoritative succeeded event must still credit it.
  stripe.paymentIntentStatus = "requires_payment_method";
  const auto = await broker.autoRecharge(instance, {
    userRef: "usr_1",
    amountCents: 2000,
    creditUsd: 20,
  });
  assert.equal(auto.status, "failed");
  assert.equal(store.findPayment(auto.paymentId)?.status, "failed");

  await broker.handleStripeEvent(
    {
      id: "evt_late_success",
      type: "payment_intent.succeeded",
      livemode: false,
      data: {
        object: {
          id: auto.paymentIntentId,
          customer: "cus_test_late",
          payment_method: "pm_test_saved",
        },
      },
    },
    "platform",
  );
  assert.equal(store.findPayment(auto.paymentId)?.status, "paid");
  const succeeded = broker
    .listEvents(instance.id, 0, 50)
    .events.filter(
      (event) =>
        event.type === "payment.succeeded" &&
        event.payload.paymentId === auto.paymentId,
    );
  assert.equal(succeeded.length, 1);
});


test("a paid subscription checkout activates one cancelable subscription", async () => {
  const { broker, stripe, store } = setup();
  const { instance } = await enrolled(broker);
  const accountId = await onboarded(broker, stripe, instance);
  const checkout = await broker.createCheckout(instance, {
    amountCents: 1900,
    kind: "subscription",
    planRef: "plan_pro",
    interval: "month",
    userRef: "usr_sub",
    successUrl: "https://instance.test/payment",
  });
  const session = stripe.markPaid(checkout.sessionId);
  assert.ok(session.subscription);

  const result = await broker.handleStripeEvent(
    {
      id: "evt_sub_checkout",
      type: "checkout.session.completed",
      account: accountId,
      livemode: false,
      data: {
        object: {
          id: checkout.sessionId,
          payment_status: "paid",
          subscription: session.subscription,
        },
      },
    },
    "connect",
  );
  assert.equal(result.handled, true);

  const activated = broker.subscriptionFor(instance, "usr_sub");
  assert.ok(activated);
  assert.equal(activated.planRef, "plan_pro");
  assert.equal(activated.status, "active");
  assert.equal(activated.paidPeriods, 1);
  assert.equal(activated.cancelAtPeriodEnd, false);
  assert.ok(activated.currentPeriodEnd);

  const types = broker.listEvents(instance.id, 0, 20).events.map((event) => event.type);
  assert.deepEqual(types, ["payment.succeeded", "subscription.activated"]);

  // Cancelling keeps the paid period: Stripe only stops the next renewal.
  const canceled = await broker.cancelSubscription(instance, activated.id);
  assert.equal(canceled.cancelAtPeriodEnd, true);
  assert.equal(stripe.subscriptionUpdates.at(-1)?.cancelAtPeriodEnd, true);
  const stored = store.findSubscription(activated.id);
  assert.equal(stored?.status, "active");
  assert.equal(stored?.cancelAtPeriodEnd, true);
});

test("a renewal invoice extends the period once and is never the checkout invoice", async () => {
  const { broker, stripe, store } = setup();
  const { instance } = await enrolled(broker);
  const accountId = await onboarded(broker, stripe, instance);
  const checkout = await broker.createCheckout(instance, {
    amountCents: 1900,
    kind: "subscription",
    planRef: "plan_pro",
    userRef: "usr_renew",
    successUrl: "https://instance.test/payment",
  });
  const session = stripe.markPaid(checkout.sessionId);
  const stripeSubscriptionId = session.subscription as string;
  await broker.handleStripeEvent(
    {
      id: "evt_renew_checkout",
      type: "checkout.session.completed",
      account: accountId,
      livemode: false,
      data: {
        object: {
          id: checkout.sessionId,
          payment_status: "paid",
          subscription: stripeSubscriptionId,
        },
      },
    },
    "connect",
  );

  // The first invoice is the checkout itself; counting it would double the period.
  const creation = await broker.handleStripeEvent(
    {
      id: "evt_invoice_create",
      type: "invoice.paid",
      account: accountId,
      livemode: false,
      data: {
        object: {
          id: "in_create",
          subscription: stripeSubscriptionId,
          billing_reason: "subscription_create",
          amount_paid: 1900,
          currency: "eur",
        },
      },
    },
    "connect",
  );
  assert.equal(creation.handled, false);
  assert.equal(broker.subscriptionFor(instance, "usr_renew")?.paidPeriods, 1);

  const renewed = stripe.renewSubscription(stripeSubscriptionId);
  const renewal = await broker.handleStripeEvent(
    {
      id: "evt_invoice_cycle",
      type: "invoice.paid",
      account: accountId,
      livemode: false,
      data: {
        object: {
          id: "in_cycle",
          subscription: stripeSubscriptionId,
          billing_reason: "subscription_cycle",
          amount_paid: 1900,
          currency: "eur",
          hosted_invoice_url: "https://invoice.stripe.test/in_cycle",
        },
      },
    },
    "connect",
  );
  assert.equal(renewal.handled, true);

  const after = broker.subscriptionFor(instance, "usr_renew");
  assert.equal(after?.paidPeriods, 2);
  assert.equal(after?.currentPeriodEnd, (renewed.current_period_end ?? 0) * 1000);

  const renewalPayment = store
    .listPayments(instance.id)
    .find((payment) => payment.idempotencyKey === "renewal-in_cycle");
  assert.equal(renewalPayment?.amountCents, 1900);
  assert.equal(renewalPayment?.feeCents, 95);
  assert.equal(renewalPayment?.kind, "subscription");
  assert.ok(
    broker.listEvents(instance.id, 0, 50).events.some((event) => event.type === "subscription.renewed"),
  );
});

test("subscription state changes and deletion are scoped and idempotent", async () => {
  const { broker, stripe } = setup();
  const { instance } = await enrolled(broker);
  const accountId = await onboarded(broker, stripe, instance);
  const checkout = await broker.createCheckout(instance, {
    amountCents: 1900,
    kind: "subscription",
    planRef: "plan_pro",
    userRef: "usr_state",
    successUrl: "https://instance.test/payment",
  });
  const session = stripe.markPaid(checkout.sessionId);
  const stripeSubscriptionId = session.subscription as string;
  await broker.handleStripeEvent(
    {
      id: "evt_state_checkout",
      type: "checkout.session.completed",
      account: accountId,
      livemode: false,
      data: { object: { id: checkout.sessionId, payment_status: "paid", subscription: stripeSubscriptionId } },
    },
    "connect",
  );

  const scheduled = await broker.handleStripeEvent(
    {
      id: "evt_state_updated",
      type: "customer.subscription.updated",
      account: accountId,
      livemode: false,
      data: {
        object: {
          id: stripeSubscriptionId,
          status: "active",
          cancel_at_period_end: true,
          current_period_end: 1_800_000_000,
        },
      },
    },
    "connect",
  );
  assert.equal(scheduled.handled, true);
  const afterUpdate = broker.subscriptionFor(instance, "usr_state");
  assert.equal(afterUpdate?.cancelAtPeriodEnd, true);
  assert.equal(afterUpdate?.currentPeriodEnd, 1_800_000_000 * 1000);

  const ended = await broker.handleStripeEvent(
    {
      id: "evt_state_deleted",
      type: "customer.subscription.deleted",
      account: accountId,
      livemode: false,
      data: { object: { id: stripeSubscriptionId, status: "canceled", canceled_at: 1_800_000_000 } },
    },
    "connect",
  );
  assert.equal(ended.handled, true);
  assert.equal(broker.subscriptionFor(instance, "usr_state"), undefined);

  const replay = await broker.handleStripeEvent(
    {
      id: "evt_state_deleted",
      type: "customer.subscription.deleted",
      account: accountId,
      livemode: false,
      data: { object: { id: stripeSubscriptionId, status: "canceled" } },
    },
    "connect",
  );
  assert.equal(replay.duplicate, true);

  await assert.rejects(
    broker.cancelSubscription(instance, "sub_unknown"),
    /Unknown subscription/,
  );
});
