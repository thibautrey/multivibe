import assert from "node:assert/strict";
import test from "node:test";
import {
  buildQuotaSurface,
  CODEX_USAGE_PATHS,
  renderAnthropicOAuthUsage,
  renderCodexProviderUsage,
  renderCodexQuotaHeaders,
  renderCodexWhamUsage,
  renderCopilotUser,
  renderDeepSeekBalance,
  renderGeminiUserQuota,
  renderLiteLlmKeyInfo,
  renderNativeSubscription,
  renderOpenRouterCredits,
  renderOpenRouterKey,
  renderQuotaV1,
  renderWellKnown,
  renderZaiQuotaLimit,
  type QuotaSurfaceStore,
} from "./quota-surface.js";
import type { Account, User } from "./types.js";

const NOW = new Date("2026-12-06T12:00:00.000Z").getTime();
const HOUR = 60 * 60 * 1000;

function user(overrides: Partial<User> = {}): User {
  return {
    id: "usr_member",
    email: "member@example.com",
    name: "Member",
    role: "member",
    status: "active",
    quota: { period: "month", creditUsd: 10, maxRequests: 100 },
    usage: {
      periodStart: "2026-12-01T00:00:00.000Z",
      requests: 25,
      tokens: 1_000,
      costUsd: 4,
      tokensInput: 700,
      tokensOutput: 300,
    },
    walletUsd: 5,
    plan: {
      mode: "subscription",
      name: "Pro",
      priceUsd: 20,
      windows: [
        { id: "5h", label: "5 hours", period: "5h", creditUsd: 2 },
        { id: "week", label: "Weekly", period: "week", maxRequests: 50 },
      ],
    },
    windowUsage: {
      "5h": { startedAt: NOW - HOUR, requests: 10, tokens: 100, costUsd: 0.5 },
      week: { startedAt: NOW - 24 * HOUR, requests: 10, tokens: 400, costUsd: 1 },
    },
    createdAt: NOW - 30 * 24 * HOUR,
    updatedAt: NOW,
    ...overrides,
  };
}

function account(id: string, overrides: Partial<Account> = {}): Account {
  return {
    id,
    accessToken: `token-${id}`,
    enabled: true,
    provider: "openai",
    usage: {
      fetchedAt: NOW - 60_000,
      primary: { usedPercent: 80, resetAt: NOW + 2 * HOUR, windowSeconds: 5 * 60 * 60 },
      secondary: { usedPercent: 40, resetAt: NOW + 3 * 24 * HOUR, windowSeconds: 7 * 24 * 60 * 60 },
      balance: { remaining: 12.5, unit: "USD" },
      spend: { amount: 3, unit: "USD" },
    },
    ...overrides,
  };
}

test("member snapshot keeps the period allowance and the wallet distinct", () => {
  const store: QuotaSurfaceStore = {
    accounts: [account("a1", { ownerId: "usr_member" })],
    users: [user()],
  };
  const surface = buildQuotaSurface(
    store,
    { kind: "member", userId: "usr_member", application: "opencode" },
    NOW,
  );
  assert.equal(surface.subject.kind, "member");
  assert.equal(surface.subject.plan?.name, "Pro");
  assert.equal(surface.quota.credit?.limitUsd, 10);
  assert.equal(surface.quota.credit?.usedUsd, 4);
  assert.equal(surface.quota.credit?.coveredUsd, 4);
  assert.equal(surface.quota.credit?.allowanceRemainingUsd, 6);
  assert.equal(surface.quota.credit?.remainingUsd, 11);
  assert.equal(surface.quota.requests?.remaining, 75);
  assert.equal(surface.provider.fiveHour?.remainingPercent, 20);
  assert.equal(surface.provider.weekly?.remainingPercent, 60);
  assert.deepEqual(
    surface.balances.map((entry) => [entry.label, entry.remaining]),
    [
      ["Wallet", 5],
      ["Provider balance (USD)", 12.5],
    ],
  );
  // Provider spend is upstream spend; a member view reports billed usage only.
  assert.deepEqual(surface.spend, [{ unit: "USD", amount: 4 }]);
  assert.ok(surface.windows.some((window) => window.id === "5h"));
  assert.ok(surface.windows.some((window) => window.id === "week"));
});

test("a member surface never includes another member's balance or spend", () => {
  const store: QuotaSurfaceStore = {
    accounts: [
      account("shared", {
        sharedPool: true,
        usage: {
          fetchedAt: NOW,
          balance: { remaining: 4, unit: "USD" },
          spend: { amount: 2, unit: "USD" },
        },
      }),
      account("operator", {
        usage: {
          fetchedAt: NOW,
          primary: { usedPercent: 100 },
          balance: { remaining: 500, unit: "USD" },
        },
      }),
      account("other", {
        ownerId: "usr_other",
        usage: {
          fetchedAt: NOW,
          primary: { usedPercent: 100 },
          balance: { remaining: 99, unit: "USD" },
          spend: { amount: 90, unit: "USD" },
        },
      }),
    ],
    users: [user(), user({ id: "usr_other", email: "other@example.com" })],
  };
  const surface = buildQuotaSurface(
    store,
    { kind: "member", userId: "usr_member", application: "opencode" },
    NOW,
  );
  assert.deepEqual(
    surface.balances.map((entry) => entry.remaining),
    [5, 4],
  );
  assert.deepEqual(surface.spend, [{ unit: "USD", amount: 4 }]);
  assert.equal(surface.provider.fiveHour, undefined);
});

test("a rolled-over period reports the current start, not the stored one", () => {
  const surface = buildQuotaSurface(
    {
      accounts: [],
      users: [
        user({
          usage: {
            periodStart: "2026-11-01T00:00:00.000Z",
            requests: 999,
            tokens: 999,
            costUsd: 999,
          },
        }),
      ],
    },
    { kind: "member", userId: "usr_member", application: "opencode" },
    NOW,
  );
  assert.equal(surface.period.startsAt, Date.parse("2026-12-01T00:00:00.000Z"));
  assert.equal(surface.spend.length, 0);
  assert.equal(surface.quota.credit?.usedUsd, 0);
});

test("pool snapshot takes the binding provider window across accounts", () => {
  const store: QuotaSurfaceStore = {
    accounts: [
      account("a1"),
      account("a2", {
        usage: {
          fetchedAt: NOW,
          primary: { usedPercent: 90, resetAt: NOW + HOUR },
          balance: { remaining: 2.5, unit: "USD" },
        },
      }),
    ],
    users: [],
  };
  const surface = buildQuotaSurface(store, { kind: "pool", application: "default" }, NOW);
  assert.equal(surface.subject.kind, "pool");
  assert.equal(surface.provider.fiveHour?.usedPercent, 90);
  assert.equal(surface.provider.fiveHour?.remainingPercent, 10);
  assert.equal(surface.provider.fiveHour?.accounts, 2);
  assert.equal(surface.provider.fiveHour?.resetsAt, NOW + HOUR);
  assert.equal(surface.provider.weekly?.accounts, 1);
  assert.deepEqual(
    surface.balances.map((entry) => entry.remaining),
    [15],
  );
});

test("member scope hides the ownerless pool and other members' accounts", () => {
  const store: QuotaSurfaceStore = {
    accounts: [
      account("operator"),
      account("shared", { sharedPool: true }),
      account("mine", { ownerId: "usr_member" }),
      account("other", {
        ownerId: "usr_other",
        usage: { fetchedAt: NOW, primary: { usedPercent: 100 } },
      }),
    ],
    users: [user()],
  };
  const surface = buildQuotaSurface(
    store,
    { kind: "member", userId: "usr_member", application: "opencode" },
    NOW,
  );
  // Only the explicitly shared account and the member's own one count; the
  // ownerless operator account and the peer are invisible.
  assert.equal(surface.provider.fiveHour?.accounts, 2);
  assert.equal(surface.provider.fiveHour?.usedPercent, 80);

  // The pool view (operator token) still reads every live account.
  const pool = buildQuotaSurface(store, { kind: "pool", application: "default" }, NOW);
  assert.equal(pool.provider.fiveHour?.accounts, 4);
});

test("a member with no own account sees no provider windows", () => {
  const store: QuotaSurfaceStore = {
    accounts: [
      account("operator"),
      account("mine", { ownerId: "usr_member" }),
    ],
    users: [user()],
  };
  const surface = buildQuotaSurface(
    store,
    { kind: "member", userId: "usr_member", application: "opencode" },
    NOW,
  );
  assert.equal(surface.provider.fiveHour?.accounts, 1);
});

test("quota-v1 output only carries the adapter's accepted keys", () => {
  const surface = buildQuotaSurface(
    { accounts: [account("a1", { ownerId: "usr_member" })], users: [user()] },
    { kind: "member", userId: "usr_member", application: "opencode" },
    NOW,
  );
  const body = renderQuotaV1(surface);
  assert.equal(body.version, "quota-v1");
  assert.ok(body.entries.length > 0);
  const allowed = new Set([
    "kind",
    "name",
    "resultType",
    "percentRemaining",
    "value",
    "label",
    "right",
    "resetTimeIso",
    "observedAtIso",
  ]);
  const resultTypes = new Set([
    "quota",
    "rate_limit",
    "usage",
    "spend",
    "budget",
    "balance",
    "status",
  ]);
  const percentResultTypes = new Set(["quota", "rate_limit", "budget"]);
  const names = new Set<string>();
  for (const entry of body.entries) {
    for (const key of Object.keys(entry)) assert.ok(allowed.has(key), key);
    assert.ok(entry.name.length > 0 && entry.name.length <= 80);
    assert.ok(resultTypes.has(entry.resultType));
    assert.ok(!names.has(entry.name), `duplicate quota-v1 name ${entry.name}`);
    names.add(entry.name);
    if (entry.kind === "percent") {
      assert.equal(typeof entry.percentRemaining, "number");
      assert.ok((entry.percentRemaining ?? -1) >= 0 && (entry.percentRemaining ?? 101) <= 100);
      assert.equal(entry.value, undefined);
      assert.ok(percentResultTypes.has(entry.resultType), entry.resultType);
    } else {
      assert.equal(typeof entry.value, "string");
      assert.equal(entry.percentRemaining, undefined);
    }
  }
  assert.ok(names.has("Provider 5 hours"));
  assert.ok(names.has("Wallet"));
});

test("quota-v1 always has one explicit status row when nothing is reported", () => {
  const surface = buildQuotaSurface(
    { accounts: [], users: [] },
    { kind: "pool", application: "default" },
    NOW,
  );
  const body = renderQuotaV1(surface);
  assert.equal(body.entries.length, 1);
  assert.equal(body.entries[0]?.resultType, "status");
});

test("OpenRouter key and credits shapes use the period allowance", () => {
  const surface = buildQuotaSurface(
    { accounts: [account("a1")], users: [user()] },
    { kind: "member", userId: "usr_member", application: "opencode" },
    NOW,
  );
  assert.deepEqual(renderOpenRouterKey(surface).data, {
    label: "Pro",
    limit: 15,
    limit_remaining: 11,
    usage: 4,
    limit_reset: "monthly",
    is_free_tier: false,
  });
  assert.deepEqual(renderOpenRouterCredits(surface).data, {
    total_credits: 15,
    total_usage: 4,
  });
});

test("OpenRouter credits never double-count wallet-covered spend", () => {
  const walletOnly = buildQuotaSurface(
    {
      accounts: [],
      users: [
        user({
          quota: { period: "month" },
          walletUsd: 6,
          plan: undefined,
          usage: {
            periodStart: "2026-12-01T00:00:00.000Z",
            requests: 1,
            tokens: 10,
            costUsd: 4,
          },
        }),
      ],
    },
    { kind: "member", userId: "usr_member", application: "opencode" },
    NOW,
  );
  assert.deepEqual(renderOpenRouterCredits(walletOnly).data, {
    total_credits: 10,
    total_usage: 4,
  });

  const overage = buildQuotaSurface(
    {
      accounts: [],
      users: [
        user({
          quota: { period: "month", creditUsd: 10 },
          walletUsd: 3,
          plan: undefined,
          usage: {
            periodStart: "2026-12-01T00:00:00.000Z",
            requests: 1,
            tokens: 10,
            costUsd: 12,
            grantedCostUsd: 10,
          },
        }),
      ],
    },
    { kind: "member", userId: "usr_member", application: "opencode" },
    NOW,
  );
  assert.deepEqual(renderOpenRouterCredits(overage).data, {
    total_credits: 15,
    total_usage: 12,
  });
  assert.equal(overage.quota.credit?.coveredUsd, 10);

  // A stored granted spend can exceed a lowered allowance; the covered amount
  // is bounded so the percentage never goes negative.
  const lowered = buildQuotaSurface(
    {
      accounts: [],
      users: [
        user({
          quota: { period: "month", creditUsd: 4 },
          walletUsd: 0,
          plan: undefined,
          usage: {
            periodStart: "2026-12-01T00:00:00.000Z",
            requests: 1,
            tokens: 10,
            costUsd: 12,
            grantedCostUsd: 10,
          },
        }),
      ],
    },
    { kind: "member", userId: "usr_member", application: "opencode" },
    NOW,
  );
  assert.equal(lowered.quota.credit?.coveredUsd, 4);
  assert.equal(lowered.quota.credit?.allowanceRemainingUsd, 0);

  // A refund can overdraft the wallet below zero. The remaining credit floors
  // at zero, so the envelope must floor the wallet term too instead of
  // reporting a negative difference.
  const overdrawn = buildQuotaSurface(
    {
      accounts: [],
      users: [
        user({
          quota: { period: "month", creditUsd: 10 },
          walletUsd: -2,
          plan: undefined,
          usage: {
            periodStart: "2026-12-01T00:00:00.000Z",
            requests: 1,
            tokens: 10,
            costUsd: 12,
            grantedCostUsd: 10,
          },
        }),
      ],
    },
    { kind: "member", userId: "usr_member", application: "opencode" },
    NOW,
  );
  assert.deepEqual(renderOpenRouterCredits(overdrawn).data, {
    total_credits: 12,
    total_usage: 12,
  });
  assert.equal(overdrawn.quota.credit?.remainingUsd, 0);
});

test("OpenRouter key maps the quota period to the documented reset enum", () => {
  const monthly = buildQuotaSurface(
    { accounts: [], users: [user()] },
    { kind: "member", userId: "usr_member", application: "opencode" },
    NOW,
  );
  assert.equal((renderOpenRouterKey(monthly).data as any).limit_reset, "monthly");
  const daily = buildQuotaSurface(
    { accounts: [], users: [user({ quota: { period: "day", creditUsd: 1 } })] },
    { kind: "member", userId: "usr_member", application: "opencode" },
    NOW,
  );
  assert.equal((renderOpenRouterKey(daily).data as any).limit_reset, "daily");
  const free = buildQuotaSurface(
    { accounts: [], users: [] },
    { kind: "pool", application: "default" },
    NOW,
  );
  assert.equal((renderOpenRouterKey(free).data as any).is_free_tier, true);
  assert.equal((renderOpenRouterKey(monthly).data as any).is_free_tier, false);
});

test("Codex WHAM shape reports both provider windows and credits", () => {
  const surface = buildQuotaSurface(
    { accounts: [account("a1", { ownerId: "usr_member" })], users: [user()] },
    { kind: "member", userId: "usr_member", application: "opencode" },
    NOW,
  );
  const body = renderCodexWhamUsage(surface) as any;
  assert.equal(body.plan_type, "pro");
  assert.equal(body.rate_limit.allowed, true);
  assert.equal(body.rate_limit.primary_window.used_percent, 80);
  assert.equal(body.rate_limit.primary_window.limit_window_seconds, 5 * 60 * 60);
  assert.equal(
    body.rate_limit.primary_window.reset_at,
    Math.floor((NOW + 2 * HOUR) / 1000),
  );
  assert.equal(body.rate_limit.secondary_window.used_percent, 40);
  assert.equal(body.credits.balance, "17.50");
});

test("Anthropic OAuth shape reports utilization and ISO resets", () => {
  const surface = buildQuotaSurface(
    { accounts: [account("a1")], users: [] },
    { kind: "pool", application: "default" },
    NOW,
  );
  const body = renderAnthropicOAuthUsage(surface) as any;
  assert.equal(body.five_hour.utilization, 80);
  assert.equal(body.five_hour.resets_at, new Date(NOW + 2 * HOUR).toISOString());
  assert.equal(body.seven_day.utilization, 40);
  assert.equal(body.seven_day_opus, null);
});

test("credit-oriented adapters expose balances without inventing a total", () => {
  const surface = buildQuotaSurface(
    { accounts: [account("a1", { ownerId: "usr_member" })], users: [user()] },
    { kind: "member", userId: "usr_member", application: "opencode" },
    NOW,
  );
  const deepseek = renderDeepSeekBalance(surface) as any;
  assert.equal(deepseek.is_available, true);
  assert.equal(deepseek.balance_infos[0].total_balance, "23.500000");
  assert.equal(deepseek.balance_infos[0].granted_balance, "6.000000");
  assert.equal(deepseek.balance_infos[0].topped_up_balance, "17.500000");
  const litellm = renderLiteLlmKeyInfo(surface, "opencode") as any;
  assert.equal(litellm.info.spend, 4);
  assert.equal(litellm.info.max_budget, 10);
});

test("Z.ai, Copilot and Gemini adapters map the same windows", () => {
  const surface = buildQuotaSurface(
    { accounts: [account("a1")], users: [] },
    { kind: "pool", application: "default" },
    NOW,
  );
  const zai = renderZaiQuotaLimit(surface) as any;
  assert.equal(zai.code, 200);
  assert.deepEqual(
    zai.data.limits.map((entry: any) => [entry.type, entry.percentage]),
    [
      ["TOKENS_LIMIT", 80],
      ["TOKENS_LIMIT_WEEKLY", 40],
    ],
  );
  const copilot = renderCopilotUser(surface) as any;
  assert.equal(copilot.quota_snapshots.premium_interactions.percent_remaining, 60);
  const gemini = renderGeminiUserQuota(surface) as any;
  assert.equal(gemini.buckets.length, 1);
  assert.equal(gemini.buckets[0].remainingFraction, 0.2);
});

test("Gemini takes the tightest plan or provider window and its reset", () => {
  const surface = buildQuotaSurface(
    {
      accounts: [
        account("a1", {
          ownerId: "usr_member",
          usage: {
            fetchedAt: NOW,
            secondary: { usedPercent: 40, resetAt: NOW + 5 * HOUR },
          },
        }),
      ],
      users: [
        user({
          plan: {
            mode: "subscription",
            name: "Pro",
            windows: [{ id: "5h", label: "5 hours", period: "5h", creditUsd: 2 }],
          },
          windowUsage: {
            "5h": { startedAt: NOW - HOUR, requests: 1, tokens: 10, costUsd: 1.8 },
          },
        }),
      ],
    },
    { kind: "member", userId: "usr_member", application: "opencode" },
    NOW,
  );
  assert.equal(surface.provider.weekly?.remainingPercent, 60);
  const gemini = renderGeminiUserQuota(surface) as any;
  assert.equal(gemini.buckets[0].remainingFraction, 0.1);
  assert.equal(gemini.buckets[0].resetTime, new Date(NOW + 4 * HOUR).toISOString());
});

test("native subscription view includes period and window resets", () => {
  const surface = buildQuotaSurface(
    { accounts: [account("a1")], users: [user()] },
    { kind: "member", userId: "usr_member", application: "opencode" },
    NOW,
  );
  const body = renderNativeSubscription(surface) as any;
  assert.equal(body.subject.plan.name, "Pro");
  assert.equal(body.period.resetsAtIso, new Date(Date.UTC(2027, 0, 1)).toISOString());
  assert.ok(body.windows.some((window: any) => window.resetsAtIso));
});

test("the well-known document advertises every implemented route", () => {
  const body = renderWellKnown() as any;
  assert.equal(body.name, "MultiVibe");
  assert.equal(body.endpoints.native.quota, "/v1/quota");
  assert.equal(body.endpoints.openrouter.key, "/v1/key");
  assert.equal(body.endpoints.codex.usage, "/backend-api/wham/usage");
  assert.equal(body.endpoints.codex.providerUsage, "/v1/usage/me");
  // Literal list: asserting against the constant would pass on a typo.
  assert.deepEqual(body.endpoints.codex.usageAliases, [
    "/backend-api/codex/usage",
    "/api/codex/usage",
    "/wham/usage",
    "/codex/usage",
  ]);
  assert.deepEqual([...CODEX_USAGE_PATHS], [
    "/backend-api/wham/usage",
    "/backend-api/codex/usage",
    "/api/codex/usage",
    "/wham/usage",
    "/codex/usage",
  ]);
  assert.equal(body.capabilities.credits, true);
  assert.equal(body.capabilities.codexProviderUsage, true);
  assert.equal(body.capabilities.chatgptConversationInit, false);
});

/** Codex rejects any amount that is not a decimal string with 2 to 9 fraction digits. */
const CODEX_AMOUNT = /^\d+\.\d{2,9}$/u;

test("Codex provider usage reports one monthly spend period", () => {
  const surface = buildQuotaSurface(
    { accounts: [account("a1")], users: [user()] },
    { kind: "member", userId: "usr_member", application: "codex" },
    NOW,
  );
  const body = renderCodexProviderUsage(surface) as any;
  assert.deepEqual(Object.keys(body).sort(), ["reached", "usage_periods"]);
  assert.equal(body.reached, false);
  assert.equal(body.usage_periods.length, 1);
  const [period] = body.usage_periods;
  assert.equal(period.period, "month");
  assert.equal(period.period_start, Math.floor(Date.UTC(2026, 11, 1) / 1000));
  assert.equal(period.period_end, Math.floor(Date.UTC(2027, 0, 1) / 1000));
  assert.match(period.current_usage_amount.amount, CODEX_AMOUNT);
  assert.deepEqual(period.current_usage_amount, { amount: "4.000000", unit: "usd" });
  // The prepaid wallet is not a monthly cap, so only the period allowance caps.
  assert.deepEqual(period.effective_usage_limit, { amount: "10.000000", unit: "usd" });
});

test("Codex provider usage sends an explicit null cap instead of inventing one", () => {
  const surface = buildQuotaSurface(
    {
      accounts: [],
      users: [
        user({
          quota: { period: "month" },
          usage: { periodStart: "2026-12-01T00:00:00.000Z", requests: 1, tokens: 10, costUsd: 2 },
          plan: undefined,
        }),
      ],
    },
    { kind: "member", userId: "usr_member", application: "codex" },
    NOW,
  );
  const body = renderCodexProviderUsage(surface) as any;
  // Codex only treats a present-plus-null limit as uncapped; the key must exist.
  assert.ok("effective_usage_limit" in body.usage_periods[0]);
  assert.equal(body.usage_periods[0].effective_usage_limit, null);
  assert.equal(body.usage_periods[0].current_usage_amount.amount, "2.000000");
});

test("Codex provider usage refuses to dress a non-monthly allowance as monthly", () => {
  for (const period of ["day", "total"] as const) {
    const surface = buildQuotaSurface(
      {
        accounts: [],
        users: [user({ quota: { period, creditUsd: 5 } })],
      },
      { kind: "member", userId: "usr_member", application: "codex" },
      NOW,
    );
    assert.equal(renderCodexProviderUsage(surface), null, period);
  }
});

test("Codex provider usage separates a spent cap from a covering wallet", () => {
  const surface = buildQuotaSurface(
    {
      accounts: [],
      users: [
        user({
          quota: { period: "month", creditUsd: 10 },
          usage: { periodStart: "2026-12-01T00:00:00.000Z", requests: 1, tokens: 10, costUsd: 12 },
          walletUsd: 5,
        }),
      ],
    },
    { kind: "member", userId: "usr_member", application: "codex" },
    NOW,
  );
  const body = renderCodexProviderUsage(surface) as any;
  // The cap is spent even though the wallet keeps the member serving.
  assert.equal(body.reached, true);
  assert.equal(surface.quota.blocked, false);
  assert.deepEqual(body.usage_periods[0].effective_usage_limit, {
    amount: "10.000000",
    unit: "usd",
  });
  assert.deepEqual(body.usage_periods[0].current_usage_amount, {
    amount: "12.000000",
    unit: "usd",
  });
});

test("Codex provider usage ignores a spent window that is not the monthly cap", () => {
  const surface = buildQuotaSurface(
    {
      accounts: [],
      users: [
        user({
          quota: { period: "month", creditUsd: 100 },
          usage: { periodStart: "2026-12-01T00:00:00.000Z", requests: 1, tokens: 10, costUsd: 1 },
          plan: {
            mode: "subscription",
            name: "Pro",
            windows: [{ id: "day", label: "Daily", period: "day", creditUsd: 1 }],
          },
          windowUsage: {
            day: { startedAt: NOW - HOUR, requests: 1, tokens: 10, costUsd: 1 },
          },
        }),
      ],
    },
    { kind: "member", userId: "usr_member", application: "codex" },
    NOW,
  );
  // The daily window is spent, so the member is blocked, but the monthly cap is
  // not: the spend report must not claim otherwise.
  assert.equal(surface.quota.blocked, true);
  const body = renderCodexProviderUsage(surface) as any;
  assert.equal(body.reached, false);
  assert.deepEqual(body.usage_periods[0].effective_usage_limit, {
    amount: "100.000000",
    unit: "usd",
  });
});

test("Codex quota headers mirror the WHAM body window for window", () => {
  const surface = buildQuotaSurface(
    { accounts: [account("a1", { ownerId: "usr_member" })], users: [user()] },
    { kind: "member", userId: "usr_member", application: "codex" },
    NOW,
  );
  const headers = renderCodexQuotaHeaders(surface);
  const body = renderCodexWhamUsage(surface) as any;
  assert.equal(headers["x-codex-primary-used-percent"], "80.00");
  assert.equal(headers["x-codex-primary-window-minutes"], "300");
  assert.equal(headers["x-codex-primary-reset-at"], String(Math.floor((NOW + 2 * HOUR) / 1000)));
  assert.equal(headers["x-codex-secondary-used-percent"], "40.00");
  assert.equal(headers["x-codex-secondary-window-minutes"], "10080");
  assert.equal(
    Number(headers["x-codex-primary-used-percent"]),
    body.rate_limit.primary_window.used_percent,
  );
  assert.equal(
    Number(headers["x-codex-secondary-used-percent"]),
    body.rate_limit.secondary_window.used_percent,
  );
  // Codex ignores a credits block unless both boolean headers are present.
  assert.equal(headers["x-codex-credits-has-credits"], "true");
  assert.equal(headers["x-codex-credits-unlimited"], "false");
  assert.equal(headers["x-codex-credits-balance"], "17.50");
});

test("Codex quota headers omit windows nobody reported", () => {
  const surface = buildQuotaSurface(
    { accounts: [], users: [] },
    { kind: "pool", application: "default" },
    NOW,
  );
  const headers = renderCodexQuotaHeaders(surface);
  assert.deepEqual(Object.keys(headers).sort(), [
    "x-codex-credits-balance",
    "x-codex-credits-has-credits",
    "x-codex-credits-unlimited",
  ]);
  assert.equal(headers["x-codex-credits-has-credits"], "false");
});
