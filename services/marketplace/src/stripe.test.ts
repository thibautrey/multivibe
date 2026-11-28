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
  assert.match(call.url, /\/v2\/core\/accounts\?include%5B%5D=configuration\.merchant&include%5B%5D=requirements$/);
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
