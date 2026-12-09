import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AccountStore } from "../store.js";
import type { User } from "../types.js";
import {
  findUserBySubscriptionOfferToken,
  optOutOfSubscriptionOffers,
  renderSubscriptionOfferUnsubscribePage,
} from "./unsubscribe.js";

const NOW = 1_760_000_000_000;
const TOKEN = "subscription-offer-token-value-12345";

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
    subscriptionOffers: {
      lastSentFor: new Date(NOW).toISOString(),
      token: TOKEN,
    },
    ...overrides,
  };
}

async function makeStore(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "multivibe-offer-unsub-"),
  );
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = new AccountStore(path.join(directory, "accounts.json"));
  await store.init();
  const user = makeUser();
  await store.addUser(user);
  return { store, user };
}

test("an offer token finds only its owner", () => {
  const users = [makeUser()];
  assert.equal(findUserBySubscriptionOfferToken(users, TOKEN)?.id, "usr_1");
  assert.equal(
    findUserBySubscriptionOfferToken(users, "short"),
    undefined,
  );
  assert.equal(
    findUserBySubscriptionOfferToken(users, `${TOKEN}x`),
    undefined,
  );
  assert.equal(
    findUserBySubscriptionOfferToken(
      [makeUser({ subscriptionOffers: {} })],
      TOKEN,
    ),
    undefined,
  );
  // The onboarding and recap tokens are different lists and never match.
  assert.equal(
    findUserBySubscriptionOfferToken(
      [
        makeUser({
          subscriptionOffers: {},
          onboardingEmails: { sent: {}, token: TOKEN },
          weeklyEmails: { token: TOKEN },
        }),
      ],
      TOKEN,
    ),
    undefined,
  );
});

test("opting out is idempotent and keeps the delivered week", async (t) => {
  const { store, user } = await makeStore(t);

  const first = await optOutOfSubscriptionOffers(store, TOKEN, NOW + 1_000);
  assert.equal(first?.subscriptionOffers?.optedOutAt, NOW + 1_000);
  assert.equal(
    first?.subscriptionOffers?.lastSentFor,
    new Date(NOW).toISOString(),
  );

  const second = await optOutOfSubscriptionOffers(store, TOKEN, NOW + 5_000);
  assert.equal(second?.subscriptionOffers?.optedOutAt, NOW + 1_000);
  assert.equal(
    (await store.findUser(user.id))?.subscriptionOffers?.token,
    TOKEN,
  );
});

test("an unknown token never writes", async (t) => {
  const { store, user } = await makeStore(t);
  assert.equal(
    await optOutOfSubscriptionOffers(
      store,
      "unknown-token-value-12345",
      NOW,
    ),
    null,
  );
  assert.equal(
    (await store.findUser(user.id))?.subscriptionOffers?.optedOutAt,
    undefined,
  );
});

test("the confirmation page asks before changing anything", () => {
  const html = renderSubscriptionOfferUnsubscribePage({
    status: "confirm",
    token: TOKEN,
  });
  assert.ok(html.includes('method="post"'));
  assert.ok(html.includes('action="/unsubscribe/subscription-offers"'));
  assert.ok(html.includes(`value="${TOKEN}"`));
  assert.ok(html.includes("Unsubscribe from subscription offers"));
});

test("the done and invalid pages carry no form", () => {
  const done = renderSubscriptionOfferUnsubscribePage({
    status: "done",
    token: TOKEN,
  });
  assert.ok(done.includes("not send you any more promotional subscription offers"));
  assert.ok(!done.includes("<form"));

  const invalid = renderSubscriptionOfferUnsubscribePage({
    status: "invalid",
    token: "x",
  });
  assert.ok(invalid.includes("no longer valid"));
  assert.ok(!invalid.includes("<form"));
});

test("a token cannot break out of the form attribute", () => {
  const html = renderSubscriptionOfferUnsubscribePage({
    status: "confirm",
    token: '"><script>alert(1)</script>',
  });
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.ok(html.includes("&quot;&gt;&lt;script&gt;"));
});
