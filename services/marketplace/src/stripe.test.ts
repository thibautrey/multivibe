import assert from "node:assert/strict";
import test from "node:test";
import { StripeRestClient } from "./stripe.js";

type Captured = { url: string; init: RequestInit };

function capture(payload: unknown) {
  const calls: Captured[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  const client = new StripeRestClient({
    secretKey: "sk_test_example",
    apiVersion: "2026-11-18.preview",
    fetchImpl,
  });
  return { client, calls };
}

test("v2 requests are JSON encoded", async () => {
  const { client, calls } = capture({ id: "acct_1", object: "v2.core.account" });
  await client.createAccount(
    {
      displayName: "Atelier",
      country: "FR",
      currency: "EUR",
      instanceId: "ins_1",
      livemode: false,
    },
    "idem-1",
  );
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.match(
    call.url,
    /\/v2\/core\/accounts\?include%5B0%5D=configuration\.merchant&include%5B1%5D=requirements$/,
  );
  assert.doesNotMatch(call.url, /include%5B%5D/);
  assert.equal((call.init.headers as Record<string, string>)["content-type"], "application/json");
  const body = JSON.parse(String(call.init.body));
  assert.equal(body.identity.country, "FR");
  assert.equal(body.configuration.merchant.capabilities.card_payments.requested, true);
  // French platforms must send these through an account token.
  assert.equal(body.display_name, undefined);
  assert.equal(body.contact_email, undefined);
});

test("v2 account links drop the removed configurations parameter", async () => {
  const { client, calls } = capture({ url: "https://accounts.stripe.com/x", expires_at: 123 });
  await client.createAccountLink("acct_1", {
    returnUrl: "https://broker.test/return",
    refreshUrl: "https://broker.test/refresh",
  });
  const body = JSON.parse(String(calls[0].init.body));
  assert.equal(body.use_case.account_onboarding.configurations, undefined);
  assert.equal(body.use_case.account_onboarding.collection_options.fields, "eventually_due");
  assert.equal(body.use_case.account_onboarding.return_url, "https://broker.test/return");
});

test("account refresh requests included fields with indexed parameters", async () => {
  const { client, calls } = capture({
    id: "acct_1",
    object: "v2.core.account",
    livemode: true,
    configuration: { merchant: { capabilities: {} } },
    requirements: { entries: [] },
  });
  await client.retrieveAccount("acct_1");
  assert.equal(calls.length, 1);
  assert.match(
    calls[0].url,
    /\/v2\/core\/accounts\/acct_1\?include%5B0%5D=configuration\.merchant&include%5B1%5D=requirements&include%5B2%5D=identity$/,
  );
  assert.doesNotMatch(calls[0].url, /include%5B%5D/);
});

test("v2 requirements map to due items, verification and payouts", async () => {
  const { client } = capture({
    id: "acct_1",
    object: "v2.core.account",
    livemode: true,
    configuration: {
      merchant: {
        capabilities: {
          card_payments: { status: "pending", status_details: [] },
          stripe_balance: { payouts: { status: "active", status_details: [] } },
        },
      },
    },
    requirements: {
      entries: [
        {
          description: "configuration.merchant.mcc",
          awaiting_action_from: "user",
          minimum_deadline: { status: "currently_due" },
          impact: { restricts_capabilities: [{ capability: "card_payments" }] },
        },
        {
          description: "identity.business_details.address.city",
          awaiting_action_from: "user",
          minimum_deadline: { status: "currently_due" },
          impact: { restricts_capabilities: [{ capability: "card_payments" }] },
        },
        {
          description: "company.verification.document",
          awaiting_action_from: "stripe",
          minimum_deadline: { status: "pending_verification" },
          impact: { restricts_capabilities: [{ capability: "card_payments" }] },
        },
        {
          description: "defaults.profile.future_field",
          awaiting_action_from: "user",
          minimum_deadline: { status: "eventually_due" },
          impact: { restricts_capabilities: [{ capability: "card_payments" }] },
        },
        {
          description: "bancontact_payments_terms",
          awaiting_action_from: "user",
          minimum_deadline: { status: "currently_due" },
          impact: { restricts_capabilities: [{ capability: "bancontact_payments" }] },
        },
      ],
    },
  });
  const account = await client.retrieveAccount("acct_1");
  assert.deepEqual(account.requirements.currently_due, [
    "configuration.merchant.mcc",
    "identity.business_details.address.city",
  ]);
  assert.equal(account.verification_pending, true);
  assert.equal(account.charges_enabled, false);
  assert.equal(account.payouts_enabled, true);
});

test("an active v2 account reports charges and payouts without due requirements", async () => {
  const { client } = capture({
    id: "acct_1",
    object: "v2.core.account",
    livemode: true,
    configuration: {
      merchant: {
        capabilities: {
          card_payments: { status: "active", status_details: [] },
          stripe_balance: { payouts: { status: "active", status_details: [] } },
        },
      },
    },
    requirements: { entries: [] },
  });
  const account = await client.retrieveAccount("acct_1");
  assert.equal(account.charges_enabled, true);
  assert.equal(account.payouts_enabled, true);
  assert.deepEqual(account.requirements.currently_due, []);
  assert.equal(account.verification_pending, false);
});

test("a submitted account without open requirements is pending verification", async () => {
  const { client } = capture({
    id: "acct_1",
    object: "v2.core.account",
    livemode: true,
    configuration: { merchant: { capabilities: { card_payments: { status: "pending" } } } },
    identity: { country: "FR", entity_type: "individual" },
    requirements: { entries: [] },
  });
  const account = await client.retrieveAccount("acct_1");
  assert.deepEqual(account.requirements.currently_due, []);
  assert.equal(account.charges_enabled, false);
  assert.equal(account.verification_pending, true);
  assert.equal(account.country, "FR");
});

test("v1 requests keep form encoding", async () => {
  const { client, calls } = capture({ id: "re_1", amount: 500, status: "succeeded" });
  await client.createRefund(
    { paymentIntentId: "pi_1", amountCents: 500, refundApplicationFee: true },
    undefined,
    "idem-2",
  );
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.match(call.url, /\/v1\/refunds$/);
  assert.equal(
    (call.init.headers as Record<string, string>)["content-type"],
    "application/x-www-form-urlencoded",
  );
  const body = new URLSearchParams(String(call.init.body));
  assert.equal(body.get("payment_intent"), "pi_1");
  assert.equal(body.get("amount"), "500");
  assert.equal(body.get("refund_application_fee"), "true");
});
