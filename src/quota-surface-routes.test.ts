import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import type { AccountStore } from "./store.js";
import type { Account, StoredProxyApiKey, User } from "./types.js";
import {
  createQuotaSurfaceRouter,
  resolveQuotaIdentity,
} from "./quota-surface-routes.js";

const NOW = new Date("2026-12-06T12:00:00.000Z").getTime();

function account(id: string, ownerId?: string): Account {
  return {
    id,
    ...(ownerId ? { ownerId } : {}),
    accessToken: `token-${id}`,
    enabled: true,
    usage: {
      fetchedAt: NOW,
      primary: { usedPercent: 25 },
      balance: { remaining: 3, unit: "USD" },
    },
  };
}

function user(id: string): User {
  return {
    id,
    email: `${id}@example.com`,
    role: "member",
    status: "active",
    quota: { period: "month", creditUsd: 20, maxRequests: 100 },
    usage: { periodStart: "2026-12-01T00:00:00.000Z", requests: 10, tokens: 500, costUsd: 2 },
    walletUsd: 4,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function storedKey(
  id: string,
  key: string,
  ownerId?: string,
): StoredProxyApiKey {
  return {
    id,
    application: id,
    key,
    createdAt: NOW,
    ...(ownerId ? { ownerId } : {}),
  };
}

function fakeStore(
  accounts: Account[],
  keys: StoredProxyApiKey[],
  users: User[],
): Pick<AccountStore, "getCachedAccounts" | "getCachedProxyApiKeys" | "getCachedUsers"> {
  return {
    getCachedAccounts: () => accounts,
    getCachedProxyApiKeys: () => keys,
    getCachedUsers: () => users,
  };
}

test("identity resolution scopes owned keys and keeps global keys on the pool", () => {
  const store = fakeStore(
    [account("shared"), account("mine", "usr_member")],
    [
      storedKey("global", "global-key"),
      storedKey("member", "member-key", "usr_member"),
    ],
    [user("usr_member")],
  );
  assert.equal(resolveQuotaIdentity(store, {}, undefined), null);
  assert.equal(resolveQuotaIdentity(store, {}, "unknown"), null);
  const global = resolveQuotaIdentity(store, {}, "global-key");
  assert.deepEqual(global, { kind: "pool", application: "global" });
  const member = resolveQuotaIdentity(store, {}, "member-key");
  assert.equal(member?.kind, "member");
  assert.equal(member?.userId, "usr_member");
  const configured = resolveQuotaIdentity(
    store,
    { configuredKeys: [{ application: "env", key: "env-key" }] },
    "env-key",
  );
  assert.deepEqual(configured, { kind: "pool", application: "env" });
  const admin = resolveQuotaIdentity(store, { adminToken: "admin" }, "admin");
  assert.equal(admin?.kind, "pool");
});

test("router serves each accounting shape and rejects missing keys", async (t) => {
  const store = fakeStore(
    [account("shared"), account("mine", "usr_member")],
    [
      storedKey("global", "global-key"),
      storedKey("member", "member-key", "usr_member"),
    ],
    [user("usr_member")],
  );
  const app = express();
  app.use(
    createQuotaSurfaceRouter({
      store,
      configuredKeys: [{ application: "test", key: "configured-key" }],
      now: () => NOW,
    }),
  );
  const server = app.listen(0);
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const anonymous = await fetch(`${base}/v1/quota`);
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get("www-authenticate") ?? "", /Bearer/u);

  const unknown = await fetch(`${base}/v1/quota`, {
    headers: { authorization: "Bearer nope" },
  });
  assert.equal(unknown.status, 401);

  const quotaV1 = await fetch(`${base}/v1/quota`, {
    headers: { authorization: "Bearer configured-key" },
  });
  assert.equal(quotaV1.status, 200);
  assert.equal(quotaV1.headers.get("cache-control"), "no-store");
  const body = (await quotaV1.json()) as any;
  assert.equal(body.version, "quota-v1");
  assert.ok(body.entries.length > 0);

  for (const path of [
    "/v1/key",
    "/v1/credits",
    "/v1/usage",
    "/v1/usage/me",
    "/v1/subscription",
    "/backend-api/wham/usage",
    "/backend-api/codex/usage",
    "/api/codex/usage",
    "/wham/usage",
    "/codex/usage",
    "/api/oauth/usage",
    "/user/balance",
    "/key/info",
    "/api/monitor/usage/quota/limit",
    "/copilot_internal/user",
  ]) {
    const response = await fetch(`${base}${path}`, {
      headers: { "x-api-key": "configured-key" },
    });
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type") ?? "", /json/u, path);
  }

  const gemini = await fetch(`${base}/v1internal:retrieveUserQuota`, {
    method: "POST",
    headers: { authorization: "Bearer configured-key" },
  });
  assert.equal(gemini.status, 200);
  assert.ok(Array.isArray(((await gemini.json()) as any).buckets));

  const member = await fetch(`${base}/v1/quota`, {
    headers: { authorization: "Bearer member-key" },
  });
  const memberBody = (await member.json()) as any;
  assert.ok(memberBody.entries.some((entry: any) => entry.name === "Provider 5 hours"));

  const wellKnown = await fetch(`${base}/.well-known/llm-provider.json`);
  assert.equal(wellKnown.status, 200);
  assert.equal(((await wellKnown.json()) as any).name, "MultiVibe");
});

test("Codex usage aliases agree and the spend report keeps the upstream contract", async (t) => {
  const daily = {
    ...user("usr_daily"),
    quota: { period: "day" as const, creditUsd: 2 },
  };
  const store = fakeStore(
    [account("mine", "usr_member")],
    [storedKey("member", "member-key", "usr_member"), storedKey("daily", "daily-key", "usr_daily")],
    [user("usr_member"), daily],
  );
  const app = express();
  app.use(createQuotaSurfaceRouter({ store, now: () => NOW }));
  const server = app.listen(0);
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const read = (path: string, key = "member-key") =>
    fetch(`${base}${path}`, { headers: { authorization: `Bearer ${key}` } });

  // Every alias answers 200 with one identical document: Codex refuses to
  // follow a redirect, so none of these may bounce to another path.
  const bodies = await Promise.all(
    [
      "/backend-api/wham/usage",
      "/backend-api/codex/usage",
      "/api/codex/usage",
      "/wham/usage",
      "/codex/usage",
    ].map(async (path) => {
      const response = await read(path);
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get("cache-control"), "no-store", path);
      return response.text();
    }),
  );
  assert.equal(new Set(bodies).size, 1);

  const spend = await read("/v1/usage/me");
  assert.equal(spend.status, 200);
  const report = (await spend.json()) as any;
  // Codex deserializes exactly one "month" period and rejects anything else.
  assert.deepEqual(Object.keys(report).sort(), ["reached", "usage_periods"]);
  assert.equal(report.reached, false);
  assert.equal(report.usage_periods.length, 1);
  const [period] = report.usage_periods;
  assert.equal(period.period, "month");
  assert.equal(period.period_start, Math.floor(Date.UTC(2026, 11, 1) / 1000));
  assert.equal(period.period_end, Math.floor(Date.UTC(2027, 0, 1) / 1000));
  // Amounts must be decimal strings with two to nine fraction digits.
  assert.deepEqual(period.current_usage_amount, { amount: "2.000000", unit: "usd" });
  assert.deepEqual(period.effective_usage_limit, { amount: "20.000000", unit: "usd" });

  const notMonthly = await read("/v1/usage/me", "daily-key");
  assert.equal(notMonthly.status, 404);
  assert.equal(notMonthly.headers.get("cache-control"), "no-store");
  assert.equal(((await notMonthly.json()) as any).error.code, "usage_unavailable");
});
