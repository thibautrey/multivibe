import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AccountStore } from "../store.js";
import type { User } from "../types.js";
import type { SmtpConfig } from "./config.js";
import {
  ensureEmailPreferencesToken,
  findUserByEmailPreferencesToken,
  optedOutOfOptionalEmails,
  optOutOfOptionalEmails,
  renderOptionalEmailUnsubscribePage,
  resubscribeToOptionalEmails,
} from "./email-preferences.js";
import { isOptionalEmail } from "./optional-emails.js";
import { NotificationService } from "./service.js";
import type { EmailMessage, EmailTransport } from "./types.js";

const NOW = 1_760_000_000_000;
const TOKEN = "master-unsubscribe-token-1234567890";

const CONFIG: SmtpConfig = {
  enabled: true,
  host: "smtp.example.test",
  port: 587,
  secure: false,
  user: "multivibe-mailer",
  password: "smtp-super-secret-value",
  from: "MultiVibe <no-reply@multivibe.cloud>",
  appUrl: "https://app.example.test",
};

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: "usr_1",
    email: "sam@example.com",
    name: "Sam",
    role: "member",
    status: "active",
    quota: { period: "month" },
    usage: { requests: 0, tokens: 0, costUsd: 0 },
    createdAt: NOW,
    updatedAt: NOW,
    emailPreferences: { token: TOKEN },
    ...overrides,
  };
}

async function makeStore(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "multivibe-all-unsub-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = new AccountStore(path.join(directory, "accounts.json"));
  await store.init();
  const user = makeUser();
  await store.addUser(user);
  return { store, user };
}

function recordingTransport(): {
  messages: EmailMessage[];
  transport: EmailTransport;
} {
  const messages: EmailMessage[] = [];
  return {
    messages,
    transport: {
      async send(message) {
        messages.push(message);
        return { messageId: "test-message-id" };
      },
    },
  };
}

test("only optional lists can be muted by the master switch", () => {
  for (const type of [
    "onboarding_connect_provider",
    "onboarding_create_api_key",
    "onboarding_first_request",
    "onboarding_explore_features",
    "weekly_digest",
    "yearly_recap",
    "subscription_offer",
  ] as const) {
    assert.equal(isOptionalEmail(type), true, type);
  }
  // Billing and security email must never be silenceable: it carries what the
  // member is charged, how they get back into the account.
  for (const type of [
    "balance_low",
    "topup_succeeded",
    "billing_carry_over_enabled",
    "credit_added",
    "spend_limit_reached",
    "test_email",
    "member_invite",
    "password_reset",
  ] as const) {
    assert.equal(isOptionalEmail(type), false, type);
  }
});

test("a token finds only its owner", () => {
  assert.equal(findUserByEmailPreferencesToken([makeUser()], TOKEN)?.id, "usr_1");
  assert.equal(findUserByEmailPreferencesToken([makeUser()], "short"), undefined);
  assert.equal(
    findUserByEmailPreferencesToken([makeUser()], `${TOKEN}x`),
    undefined,
  );
  assert.equal(
    findUserByEmailPreferencesToken([makeUser({ emailPreferences: {} })], TOKEN),
    undefined,
  );
});

test("the token is minted once and kept", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "multivibe-mint-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = new AccountStore(path.join(directory, "accounts.json"));
  await store.init();
  const user = makeUser({ emailPreferences: undefined });
  await store.addUser(user);

  const minted = await ensureEmailPreferencesToken(store, user);
  assert.ok(minted && minted.length >= 20);
  assert.equal((await store.findUser(user.id))?.emailPreferences?.token, minted);

  const again = await ensureEmailPreferencesToken(
    store,
    (await store.findUser(user.id))!,
  );
  assert.equal(again, minted);
});

test("opting out is idempotent and leaves the per-list choices alone", async (t) => {
  const { store, user } = await makeStore(t);
  await store.patchUser(user.id, {
    weeklyEmails: { token: "weekly-token-value-123456", lastSentFor: "2026-12-06" },
  });

  const first = await optOutOfOptionalEmails(store, TOKEN, NOW + 1_000);
  assert.equal(first?.emailPreferences?.optedOutAt, NOW + 1_000);
  assert.equal(first?.emailPreferences?.token, TOKEN);
  assert.equal(first?.weeklyEmails?.token, "weekly-token-value-123456");

  const second = await optOutOfOptionalEmails(store, TOKEN, NOW + 5_000);
  assert.equal(second?.emailPreferences?.optedOutAt, NOW + 1_000);
  assert.equal(optedOutOfOptionalEmails(second!), true);
});

test("undoing restores optional email and keeps the token", async (t) => {
  const { store } = await makeStore(t);
  await store.patchUser("usr_1", {
    onboardingEmails: { sent: {}, token: "tips-token-value-1234567" },
    subscriptionOffers: { token: "offer-token-value-1234567", optedOutAt: NOW },
  });
  await optOutOfOptionalEmails(store, TOKEN, NOW + 1_000);

  const back = await resubscribeToOptionalEmails(store, TOKEN);
  assert.equal(back?.emailPreferences?.optedOutAt, undefined);
  assert.equal(back?.emailPreferences?.token, TOKEN);
  // A per-list opt-out the member made earlier is not undone by the master link.
  assert.equal(back?.subscriptionOffers?.optedOutAt, NOW);
  assert.equal(back?.onboardingEmails?.token, "tips-token-value-1234567");

  // A second undo is a no-op, not an error.
  assert.equal((await resubscribeToOptionalEmails(store, TOKEN))?.id, "usr_1");
});

test("an unknown token never writes", async (t) => {
  const { store, user } = await makeStore(t);
  assert.equal(await optOutOfOptionalEmails(store, "unknown-token-value-12345"), null);
  assert.equal(await resubscribeToOptionalEmails(store, "unknown-token-value-12345"), null);
  assert.equal((await store.findUser(user.id))?.emailPreferences?.optedOutAt, undefined);
});

test("the confirmation page offers the undo button", () => {
  const html = renderOptionalEmailUnsubscribePage({
    status: "unsubscribed",
    token: TOKEN,
  });
  assert.ok(html.includes("You are unsubscribed"));
  assert.ok(html.includes('action="/unsubscribe/all"'));
  assert.ok(html.includes('name="intent" value="unsubscribed"'));
  assert.ok(html.includes("Undo: subscribe me again"));
  assert.ok(html.includes(`value="${TOKEN}"`));
  // The copy must say what keeps arriving, not just what stops.
  assert.ok(html.includes("Password, invitation and billing emails"));
});

test("the undone page can mute again, the invalid page cannot", () => {
  const back = renderOptionalEmailUnsubscribePage({
    status: "resubscribed",
    token: TOKEN,
  });
  assert.ok(back.includes("You are subscribed again"));
  assert.ok(back.includes('name="intent" value="resubscribed"'));
  assert.ok(back.includes("Unsubscribe again"));

  const invalid = renderOptionalEmailUnsubscribePage({
    status: "invalid",
    token: "x",
  });
  assert.ok(invalid.includes("no longer valid"));
  assert.ok(!invalid.includes("<form"));
});

test("the page follows the instance language", () => {
  const html = renderOptionalEmailUnsubscribePage({
    status: "unsubscribed",
    token: TOKEN,
    locale: "fr",
  });
  assert.ok(html.includes('lang="fr"'));
  assert.ok(html.includes("Vous êtes désabonné"));
  assert.ok(html.includes("Annuler : me réabonner"));
});

test("a token cannot break out of the form attribute", () => {
  const html = renderOptionalEmailUnsubscribePage({
    status: "unsubscribed",
    token: '"><script>alert(1)</script>',
  });
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.ok(html.includes("&quot;&gt;&lt;script&gt;"));
});

test("an opted-out member gets no optional email and a billing one still ships", async (t) => {
  const { store, user } = await makeStore(t);
  await store.patchUser(user.id, {
    emailPreferences: { token: TOKEN, optedOutAt: NOW },
  });
  const { messages, transport } = recordingTransport();
  const service = new NotificationService({ config: CONFIG, transport, logger: null });

  const skipped = await service.notifyUserEvent(store, user.id, {
    type: "weekly_digest",
    data: {
      periodLabel: "Dec 1–7",
      requests: 10,
      successRate: 100,
      activeDays: 3,
      tokensInput: 1_000,
      tokensOutput: 1_000,
      tokensTotal: 2_000,
      costUsd: 0.5,
      avgLatencyMs: 400,
    },
  });
  assert.deepEqual(skipped, {
    status: "skipped",
    type: "weekly_digest",
    reason: "opted_out",
  });
  assert.equal(messages.length, 0);

  const sent = await service.notifyUserEvent(store, user.id, {
    type: "balance_low",
    data: { remainingCreditUsd: 1.25 },
  });
  assert.equal(sent.status, "sent");
  assert.equal(messages.length, 1);
  assert.ok(!messages[0].html.includes("/unsubscribe/all"));
  assert.equal(messages[0].headers?.["List-Unsubscribe"], undefined);
});

test("an optional email carries the master link and mints the token", async (t) => {
  const { store } = await makeStore(t);
  await store.patchUser("usr_1", { emailPreferences: undefined });
  const { messages, transport } = recordingTransport();
  const service = new NotificationService({ config: CONFIG, transport, logger: null });

  const result = await service.notifyUserEvent(store, "usr_1", {
    type: "onboarding_create_api_key",
    data: {},
  });
  assert.equal(result.status, "sent");
  const token = (await store.findUser("usr_1"))?.emailPreferences?.token;
  assert.ok(token);
  const link = `https://app.example.test/unsubscribe/all?token=${encodeURIComponent(token!)}`;
  assert.ok(messages[0].html.includes(link));
  assert.ok(messages[0].text.includes(link));
  assert.equal(messages[0].headers?.["List-Unsubscribe"], `<${link}>`);
  assert.equal(
    messages[0].headers?.["List-Unsubscribe-Post"],
    "List-Unsubscribe=One-Click",
  );
});
