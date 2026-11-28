import assert from "node:assert/strict";
import test from "node:test";
import {
  ONBOARDING_MIN_GAP_MS,
  onboardingLinks,
  runOnboardingJourney,
  type OnboardingStore,
} from "./journey.js";
import type { NotificationEvent, NotificationResult } from "../notifications/types.js";
import type { Account, StoredProxyApiKey, User } from "../types.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_760_000_000_000;

type Send = { user: User; event: NotificationEvent };

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: "usr_member",
    email: "member@example.com",
    name: "Member",
    role: "member",
    status: "active",
    quota: { period: "month" },
    usage: { requests: 0, tokens: 0, costUsd: 0 },
    createdAt: NOW - 3 * DAY,
    updatedAt: NOW - 3 * DAY,
    ...overrides,
  };
}

function makeStore(input: {
  users: User[];
  accounts?: Account[];
  apiKeys?: StoredProxyApiKey[];
}): { store: OnboardingStore; users: User[] } {
  const users = input.users;
  const accounts = input.accounts ?? [];
  const apiKeys = input.apiKeys ?? [];
  return {
    users,
    store: {
      async listUsers() {
        return users.map((user) => structuredClone(user));
      },
      async patchUser(id, patch) {
        const index = users.findIndex((user) => user.id === id);
        if (index === -1) return null;
        users[index] = { ...users[index], ...patch };
        return structuredClone(users[index]);
      },
      async listAccounts() {
        return structuredClone(accounts);
      },
      async listProxyApiKeys() {
        return structuredClone(apiKeys);
      },
    },
  };
}

function sentResult(event: NotificationEvent): NotificationResult {
  return { status: "sent", type: event.type, to: "member@example.com" };
}

async function run(input: {
  users: User[];
  accounts?: Account[];
  apiKeys?: StoredProxyApiKey[];
  now?: number;
  send?: (user: User, event: NotificationEvent) => Promise<NotificationResult>;
  mailReady?: () => Promise<boolean>;
}) {
  const { store, users } = makeStore(input);
  const sends: Send[] = [];
  const result = await runOnboardingJourney({
    store,
    now: input.now ?? NOW,
    appUrl: "https://dash.example.test",
    ...(input.mailReady ? { mailReady: input.mailReady } : {}),
    send: async (user, event) => {
      sends.push({ user, event });
      return input.send ? input.send(user, event) : sentResult(event);
    },
  });
  return { result, sends, store, users };
}

test("the provider tip fires on day three when no provider account exists", async () => {
  const { result, sends, users } = await run({ users: [makeUser()] });

  assert.deepEqual(result.sent, [{ userId: "usr_member", step: "connect_provider" }]);
  assert.equal(sends.length, 1);
  const { event } = sends[0];
  assert.equal(event.type, "onboarding_connect_provider");
  assert.equal(
    (event.data as { ctaUrl?: string }).ctaUrl,
    "https://dash.example.test/?tab=accounts&setup=provider",
  );
  const unsubscribeUrl = (event.data as { unsubscribeUrl?: string }).unsubscribeUrl;
  assert.ok(unsubscribeUrl?.startsWith("https://dash.example.test/unsubscribe/onboarding?token="));

  // The step and the unsubscribe token are persisted so the next run is a no-op.
  const state = users[0].onboardingEmails;
  assert.equal(state?.sent.connect_provider, NOW);
  assert.equal(state?.lastSentAt, NOW);
  assert.ok(state?.token && state.token.length >= 20);
  assert.ok(unsubscribeUrl?.endsWith(encodeURIComponent(state!.token!)));
});

test("nothing is sent before the first day window opens", async () => {
  const { result, sends } = await run({
    users: [makeUser({ createdAt: NOW - 2 * DAY })],
  });
  assert.deepEqual(result.sent, []);
  assert.equal(sends.length, 0);
});

test("once a provider account exists the provider tip is skipped", async () => {
  const { result, sends } = await run({
    users: [makeUser({ createdAt: NOW - 4 * DAY })],
    accounts: [
      {
        id: "acc_1",
        ownerId: "usr_member",
        accessToken: "token",
        enabled: true,
      } as Account,
    ],
  });
  assert.deepEqual(result.sent, []);
  assert.equal(sends.length, 0);
});

test("at most one email goes out per two-day gap", async () => {
  const user = makeUser({ createdAt: NOW - 14 * DAY });
  const first = await run({ users: [user] });
  assert.deepEqual(
    first.result.sent.map((entry) => entry.step),
    ["connect_provider"],
  );

  const immediately = await run({
    users: first.users,
    now: NOW + 60 * 60 * 1000,
  });
  assert.deepEqual(immediately.result.sent, []);

  const afterGap = await run({
    users: first.users,
    now: NOW + ONBOARDING_MIN_GAP_MS,
  });
  assert.deepEqual(
    afterGap.result.sent.map((entry) => entry.step),
    ["create_api_key"],
  );
});

test("accounts older than the step window are never onboarded", async () => {
  const { result, sends } = await run({
    users: [makeUser({ createdAt: NOW - 40 * DAY })],
  });
  assert.deepEqual(result.sent, []);
  assert.equal(sends.length, 0);
});

test("an opted-out member receives nothing", async () => {
  const { result, sends } = await run({
    users: [
      makeUser({
        createdAt: NOW - 10 * DAY,
        onboardingEmails: { sent: {}, optedOutAt: NOW - DAY },
      }),
    ],
  });
  assert.deepEqual(result.sent, []);
  assert.equal(sends.length, 0);
});

test("admins and suspended members stay out of the journey", async () => {
  const { result, sends } = await run({
    users: [
      makeUser({ id: "usr_admin", email: "admin@example.com", role: "admin" }),
      makeUser({ id: "usr_paused", email: "paused@example.com", status: "suspended" }),
    ],
  });
  assert.deepEqual(result.sent, []);
  assert.equal(sends.length, 0);
});

test("the API key tip waits for its own window and condition", async () => {
  const provider = {
    id: "acc_1",
    ownerId: "usr_member",
    accessToken: "token",
    enabled: true,
  } as Account;
  const early = await run({
    users: [makeUser({ createdAt: NOW - 4 * DAY })],
    accounts: [provider],
  });
  assert.deepEqual(early.result.sent, []);

  const dayFive = await run({
    users: [makeUser({ createdAt: NOW - 5 * DAY })],
    accounts: [provider],
  });
  assert.deepEqual(
    dayFive.result.sent.map((entry) => entry.step),
    ["create_api_key"],
  );
  assert.equal(
    (dayFive.sends[0].event.data as { ctaUrl?: string }).ctaUrl,
    "https://dash.example.test/?tab=api-keys",
  );
});

test("the first-request tip only fires while no request exists", async () => {
  const provider = {
    id: "acc_1",
    ownerId: "usr_member",
    accessToken: "token",
    enabled: true,
  } as Account;
  const apiKey = {
    id: "key_1",
    application: "app",
    key: "hash",
    createdAt: NOW,
    ownerId: "usr_member",
  } as StoredProxyApiKey;

  const noTraffic = await run({
    users: [makeUser({ createdAt: NOW - 8 * DAY })],
    accounts: [provider],
    apiKeys: [apiKey],
  });
  assert.deepEqual(
    noTraffic.result.sent.map((entry) => entry.step),
    ["first_request"],
  );
  assert.equal(
    (noTraffic.sends[0].event.data as { ctaUrl?: string }).ctaUrl,
    "https://dash.example.test/?tab=docs",
  );

  const withTraffic = await run({
    users: [
      makeUser({
        createdAt: NOW - 8 * DAY,
        usage: { requests: 3, tokens: 10, costUsd: 0.1 },
      }),
    ],
    accounts: [provider],
    apiKeys: [apiKey],
  });
  assert.deepEqual(withTraffic.result.sent, []);
});

test("the features tip runs once traffic exists and earlier steps are done", async () => {
  const user = makeUser({
    createdAt: NOW - 15 * DAY,
    usage: { requests: 12, tokens: 100, costUsd: 0.2 },
    onboardingEmails: {
      sent: { connect_provider: NOW - 12 * DAY, create_api_key: NOW - 10 * DAY },
      lastSentAt: NOW - 8 * DAY,
      token: "existing-token-existing-token",
    },
  });
  const { result, sends } = await run({ users: [user] });
  assert.deepEqual(
    result.sent.map((entry) => entry.step),
    ["explore_features"],
  );
  assert.equal(
    (sends[0].event.data as { ctaUrl?: string }).ctaUrl,
    "https://dash.example.test/?tab=tracing",
  );
});

test("a failed delivery is retried instead of being recorded", async () => {
  const user = makeUser({ createdAt: NOW - 4 * DAY });
  const first = await run({
    users: [user],
    send: async (_, event) => ({
      status: "failed",
      type: event.type,
      error: "relay unavailable",
    }),
  });
  assert.deepEqual(first.result.sent, []);
  assert.equal(first.result.failed.length, 1);
  assert.equal(first.users[0].onboardingEmails?.sent.connect_provider, undefined);
  assert.ok(first.users[0].onboardingEmails?.token);

  const retry = await run({ users: first.users, now: NOW + 60_000 });
  assert.deepEqual(
    retry.result.sent.map((entry) => entry.step),
    ["connect_provider"],
  );
});

test("a skipped delivery (email disabled) is not recorded either", async () => {
  const first = await run({
    users: [makeUser({ createdAt: NOW - 4 * DAY })],
    send: async (_, event) => ({
      status: "skipped",
      type: event.type,
      reason: "disabled",
    }),
  });
  assert.deepEqual(first.result.sent, []);
  assert.equal(first.result.failed.length, 0);
  assert.equal(first.users[0].onboardingEmails?.sent.connect_provider, undefined);
});

test("nothing is attempted while account email is disabled or incomplete", async () => {
  const { result, sends, users } = await run({
    users: [makeUser({ createdAt: NOW - 4 * DAY })],
    mailReady: async () => false,
  });
  assert.equal(result.skipped, "not_configured");
  assert.deepEqual(result.sent, []);
  assert.equal(sends.length, 0);
  assert.equal(users[0].onboardingEmails, undefined);
});

test("links use the instance origin and trim a trailing slash", () => {
  const links = onboardingLinks("https://dash.example.test///", "token-value");
  assert.equal(links.appUrl, "https://dash.example.test");
  assert.equal(
    links.unsubscribeUrl,
    "https://dash.example.test/unsubscribe/onboarding?token=token-value",
  );
});
