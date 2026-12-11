import assert from "node:assert/strict";
import test from "node:test";
import type { NotificationEvent, NotificationResult } from "../notifications/types.js";
import type { OffPeakSchedule, SubscriptionPlan, User } from "../types.js";
import {
  SUBSCRIPTION_NUDGE_CATCH_UP_MS,
  SUBSCRIPTION_NUDGE_MIN_SAVINGS_USD,
  SUBSCRIPTION_NUDGE_OFF_PEAK_SHIFT_SHARE,
  blendedOffPeakDiscount,
  chooseNudgeOffer,
  chooseNudgeOffers,
  eligibleNudgePlans,
  isPrepaidUsageMember,
  isSubscriptionNudgeCandidate,
  isSubscriptionNudgeDue,
  nudgeStatsFromAnalytics,
  offPeakCalendar,
  projectOffPeakUsage,
  runSubscriptionNudge,
  storedBillingRate,
  subscriptionNudgeLinks,
  subscriptionNudgePeriodLabel,
  subscriptionNudgeSchedule,
  type NudgeStats,
  type SubscriptionNudgeStore,
} from "./nudge.js";

const MONDAY = new Date(2026, 11, 7, 9, 0, 0, 0).getTime();
const PREVIOUS_MONTH_MONDAY = new Date(2026, 10, 2, 9, 0, 0, 0).getTime();
const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_START = new Date(2026, 10, 10, 0, 0, 0, 0).getTime();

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
    walletUsd: 100,
    createdAt: PREVIOUS_MONTH_MONDAY - 90 * DAY_MS,
    updatedAt: PREVIOUS_MONTH_MONDAY,
    ...overrides,
  };
}

function plan(overrides: Partial<SubscriptionPlan> = {}): SubscriptionPlan {
  return {
    id: "starter",
    name: "Starter",
    priceUsd: 5,
    week: { creditUsd: 10 },
    ...overrides,
  };
}

/**
 * One daily bucket per day of the covered window, so the rolling peaks are a
 * quarter of the totals (7 of 28 days) and a single day for the 5-hour peak.
 */
function report(costUsd: number, requests = 12) {
  const buckets = Array.from({ length: 28 }, (_, index) => ({
    at: WINDOW_START + index * DAY_MS,
    requests: requests / 28,
    tokensTotal: 1_000_000 / 28,
    costUsd: costUsd / 28,
  }));
  return {
    stats: {
      totals: {
        requests,
        errors: 0,
        tokensInput: 800_000,
        tokensOutput: 200_000,
        tokensTotal: 1_000_000,
        costUsd,
        latencyAvgMs: 900,
      },
      models: [{ model: "claude-sonnet-4-5", count: requests }],
      timeseries: buckets,
    },
  };
}

function usage(costUsd: number, overrides: Partial<NudgeStats> = {}): NudgeStats {
  return {
    requests: 100,
    tokensTotal: 1_000_000,
    costUsd,
    peakFiveHour: {
      costUsd: costUsd / 28,
      tokens: 1_000_000 / 28,
      requests: 100 / 28,
    },
    peakWeek: {
      costUsd: costUsd / 4,
      tokens: 250_000,
      requests: 25,
    },
    ...overrides,
  };
}

function makeStore(
  users: User[],
  plans: SubscriptionPlan[] = [plan()],
): {
  store: SubscriptionNudgeStore;
  users: User[];
  patches: Array<{ id: string; patch: Partial<User> }>;
} {
  const patches: Array<{ id: string; patch: Partial<User> }> = [];
  return {
    users,
    patches,
    store: {
      async listUsers() {
        return users.map((user) => structuredClone(user));
      },
      async findUser(id) {
        const user = users.find((entry) => entry.id === id);
        return user ? structuredClone(user) : null;
      },
      async patchUser(id, patch) {
        const index = users.findIndex((user) => user.id === id);
        if (index === -1) return null;
        patches.push({ id, patch });
        users[index] = { ...users[index], ...patch };
        return structuredClone(users[index]);
      },
      async getSettings() {
        return { subscriptionPlans: plans };
      },
    },
  };
}

async function run(input: {
  users: User[];
  plans?: SubscriptionPlan[];
  now?: number;
  costUsd?: number;
  reportError?: boolean;
  send?: (user: User, event: NotificationEvent) => Promise<NotificationResult>;
  mailReady?: () => Promise<boolean>;
}) {
  const harness = makeStore(input.users, input.plans);
  const sends: Send[] = [];
  const reportCalls: string[] = [];
  const result = await runSubscriptionNudge({
    store: harness.store,
    now: input.now ?? MONDAY,
    appUrl: "https://dash.example.test",
    ...(input.mailReady ? { mailReady: input.mailReady } : {}),
    report: async ({ userId }) => {
      reportCalls.push(userId);
      if (input.reportError) throw new Error("analytics down");
      return report(input.costUsd ?? 30);
    },
    send: async (user, event) => {
      sends.push({ user, event });
      return input.send
        ? input.send(user, event)
        : { status: "sent", type: event.type, to: user.email };
    },
  });
  return { ...harness, result, sends, reportCalls };
}

test("the schedule is the first Monday 09:00 of the month and the 28 days before it", () => {
  const atMonday = subscriptionNudgeSchedule(MONDAY);
  assert.equal(atMonday.sendAt, MONDAY);
  assert.equal(atMonday.untilMs, MONDAY);
  assert.equal(
    atMonday.sinceMs,
    new Date(2026, 10, 9, 9, 0, 0, 0).getTime(),
  );
  assert.equal(atMonday.key, new Date(MONDAY).toISOString());
  assert.equal(subscriptionNudgePeriodLabel(atMonday), "Nov 9 – Dec 7");

  // A tick before the first Monday still points at the previous month.
  const before = subscriptionNudgeSchedule(
    new Date(2026, 11, 7, 8, 59).getTime(),
  );
  assert.equal(before.sendAt, PREVIOUS_MONTH_MONDAY);

  // The day after the first Monday catches up instead of skipping the month.
  const tuesday = subscriptionNudgeSchedule(
    new Date(2026, 11, 8, 9, 0).getTime(),
  );
  assert.equal(tuesday.sendAt, MONDAY);

  // January 1st 2027 is a Friday, so the first Monday is January 4th.
  const newYear = subscriptionNudgeSchedule(
    new Date(2027, 0, 2, 12, 0).getTime(),
  );
  assert.equal(newYear.sendAt, new Date(2026, 11, 7, 9, 0, 0, 0).getTime());
  const firstMondayJanuary = subscriptionNudgeSchedule(
    new Date(2027, 0, 4, 9, 0).getTime(),
  );
  assert.equal(
    firstMondayJanuary.sendAt,
    new Date(2027, 0, 4, 9, 0, 0, 0).getTime(),
  );
});

test("an offer is only shippable during the twelve hours after the first Monday 09:00", () => {
  const schedule = subscriptionNudgeSchedule(MONDAY);
  assert.equal(isSubscriptionNudgeDue(schedule, MONDAY), true);
  assert.equal(
    isSubscriptionNudgeDue(schedule, MONDAY + SUBSCRIPTION_NUDGE_CATCH_UP_MS),
    true,
  );
  assert.equal(
    isSubscriptionNudgeDue(
      schedule,
      MONDAY + SUBSCRIPTION_NUDGE_CATCH_UP_MS + 1,
    ),
    false,
  );
  assert.equal(isSubscriptionNudgeDue(schedule, MONDAY - 1), false);
});

test("starting later in the month does not email a stale offer", async () => {
  const { result, reportCalls, sends } = await run({
    users: [makeUser()],
    now: MONDAY + SUBSCRIPTION_NUDGE_CATCH_UP_MS + 60 * 60 * 1_000,
  });
  assert.equal(result.skipped, "not_due");
  assert.deepEqual(reportCalls, []);
  assert.equal(sends.length, 0);
});

test("the analytics report becomes the totals and both rolling peaks", () => {
  const hour = 60 * 60 * 1000;
  const stats = nudgeStatsFromAnalytics({
    stats: {
      totals: {
        requests: 4,
        tokensInput: 9_000,
        tokensOutput: 1_000,
        tokensTotal: 10_000,
        costUsd: 14.456,
      },
      timeseries: [
        { at: WINDOW_START, costUsd: 2, tokensTotal: 2_000, requests: 1 },
        { at: WINDOW_START + hour, costUsd: 3, tokensTotal: 3_000, requests: 1 },
        { at: WINDOW_START + 2 * hour, costUsd: 4, tokensTotal: 4_000, requests: 1 },
        { at: WINDOW_START + 10 * DAY_MS, costUsd: 5, tokensTotal: 1_000, requests: 1 },
      ],
    },
  });
  assert.ok(stats);
  assert.equal(stats.costUsd, 14.46);
  assert.equal(stats.requests, 4);
  assert.equal(stats.tokensTotal, 10_000);
  // Three consecutive hours sum to 9; the isolated later day is only 5.
  assert.deepEqual(stats.peakFiveHour, { costUsd: 9, tokens: 9_000, requests: 3 });
  assert.deepEqual(stats.peakWeek, { costUsd: 9, tokens: 9_000, requests: 3 });

  // Without a timeseries the totals stand in for every window.
  const fallback = nudgeStatsFromAnalytics({
    stats: {
      totals: { requests: 2, tokensTotal: 500, costUsd: 7 },
    },
  });
  assert.deepEqual(fallback?.peakFiveHour, {
    costUsd: 7,
    tokens: 500,
    requests: 2,
  });
  assert.deepEqual(fallback?.peakWeek, { costUsd: 7, tokens: 500, requests: 2 });

  assert.equal(nudgeStatsFromAnalytics({}), undefined);
  assert.equal(nudgeStatsFromAnalytics(report(0)), undefined);
});

test("peaks are tracked per dimension, not on the busiest-cost window", () => {
  const stats = nudgeStatsFromAnalytics({
    stats: {
      totals: {
        requests: 2,
        tokensInput: 1_100_000,
        tokensOutput: 0,
        tokensTotal: 1_100_000,
        costUsd: 8,
      },
      timeseries: [
        { at: WINDOW_START, costUsd: 2, tokensTotal: 1_000_000, requests: 1 },
        { at: WINDOW_START + 10 * DAY_MS, costUsd: 6, tokensTotal: 100_000, requests: 1 },
      ],
    },
  });
  // The spend peak is the isolated expensive bucket; the token peak is the
  // other one. A plan must cover each dimension on its own worst window.
  assert.deepEqual(stats?.peakFiveHour, {
    costUsd: 6,
    tokens: 1_000_000,
    requests: 1,
  });
  assert.deepEqual(stats?.peakWeek, {
    costUsd: 6,
    tokens: 1_000_000,
    requests: 1,
  });
});

test("eligible plans are enabled, priced and sorted cheapest first", () => {
  const plans = eligibleNudgePlans([
    plan({ id: "pro", name: "Pro", priceUsd: 20 }),
    plan({ id: "off", name: "Off", enabled: false }),
    plan({ id: "free", name: "Free", priceUsd: 0 }),
    plan({ id: "starter", name: "Starter", priceUsd: 5 }),
  ]);
  assert.deepEqual(
    plans.map((entry) => entry.id),
    ["starter", "pro"],
  );
  assert.deepEqual(plans[0].week, { creditUsd: 10 });
  assert.equal(plans[0].fiveHour, undefined);
});

test("the cheapest plan that covers every window maximizes the honest saving", () => {
  const plans = eligibleNudgePlans([
    plan({ id: "starter", priceUsd: 5, week: { creditUsd: 10 } }),
    plan({ id: "pro", priceUsd: 20, week: { creditUsd: 100 } }),
  ]);
  const offer = chooseNudgeOffer(plans, usage(30));
  assert.equal(offer?.plan.id, "starter");
  assert.equal(offer?.savingsUsd, 25);

  // A weekly cap below the observed peak week is never recommended, even when
  // the 28-day average would fit.
  const capped = eligibleNudgePlans([
    plan({ id: "tiny", priceUsd: 2, week: { creditUsd: 5 } }),
    plan({ id: "pro", priceUsd: 10, week: { creditUsd: 50 } }),
  ]);
  assert.equal(chooseNudgeOffer(capped, usage(30))?.plan.id, "pro");

  // A 5-hour cap below the observed peak 5-hour usage disqualifies the plan
  // even when the weekly window is unlimited.
  const burst = eligibleNudgePlans([
    plan({ id: "burst", priceUsd: 2, week: {}, fiveHour: { creditUsd: 0.5 } }),
    plan({ id: "safe", priceUsd: 10, week: {}, fiveHour: { creditUsd: 5 } }),
  ]);
  assert.equal(chooseNudgeOffer(burst, usage(30))?.plan.id, "safe");

  // A 5-hour token cap must cover the token peak, even when the cost peak sits
  // in another window and the spend cap would pass.
  const burstTokens = eligibleNudgePlans([
    plan({
      id: "token-burst",
      priceUsd: 2,
      week: {},
      fiveHour: { creditUsd: 10, maxTokens: 500_000 },
    }),
  ]);
  assert.equal(
    chooseNudgeOffer(
      burstTokens,
      usage(30, {
        peakFiveHour: { costUsd: 6, tokens: 1_000_000, requests: 1 },
      }),
    ),
    undefined,
  );

  // A token or request cap below the observed peak is just as disqualifying.
  const tokenCapped = eligibleNudgePlans([
    plan({ id: "small", priceUsd: 2, week: { maxTokens: 100_000 } }),
    plan({ id: "large", priceUsd: 10, week: { maxTokens: 500_000 } }),
  ]);
  assert.equal(
    chooseNudgeOffer(tokenCapped, usage(30, {
      peakWeek: { costUsd: 7.5, tokens: 250_000, requests: 25 },
    }))?.plan.id,
    "large",
  );
  assert.equal(
    chooseNudgeOffer(tokenCapped, usage(30, {
      peakWeek: { costUsd: 7.5, tokens: 625_000, requests: 25 },
    })),
    undefined,
  );
  assert.equal(
    chooseNudgeOffer(tokenCapped, usage(30, {
      peakWeek: { costUsd: 7.5, tokens: 75_000, requests: 25 },
    }))?.plan.id,
    "small",
  );
  const requestCapped = eligibleNudgePlans([
    plan({ id: "few", priceUsd: 2, week: { maxRequests: 10 } }),
  ]);
  assert.equal(
    chooseNudgeOffer(requestCapped, usage(30, {
      peakWeek: { costUsd: 7.5, tokens: 1_000, requests: 11 },
    })),
    undefined,
  );

  // A zero weekly cap is a real cap, not "unlimited".
  const zero = eligibleNudgePlans([
    plan({ id: "zero", priceUsd: 1, week: { creditUsd: 0 } }),
  ]);
  assert.equal(chooseNudgeOffer(zero, usage(30)), undefined);
});

test("no offer below the minimum saving", () => {
  const plans = eligibleNudgePlans([plan({ priceUsd: 10, week: {} })]);
  assert.equal(chooseNudgeOffer(plans, usage(10.5)), undefined);
  assert.equal(
    chooseNudgeOffer(plans, usage(10 + SUBSCRIPTION_NUDGE_MIN_SAVINGS_USD))
      ?.savingsUsd,
    SUBSCRIPTION_NUDGE_MIN_SAVINGS_USD,
  );
  assert.equal(chooseNudgeOffer(plans, usage(0)), undefined);
});

test("only active pay-as-you-go members billed from a wallet receive the offer", () => {
  assert.equal(isPrepaidUsageMember(makeUser()), true);
  assert.equal(isSubscriptionNudgeCandidate(makeUser()), true);

  // Usage covered by an administrator allowance, or free, costs nothing.
  assert.equal(isPrepaidUsageMember(makeUser({ walletUsd: undefined })), false);
  assert.equal(
    isPrepaidUsageMember(
      makeUser({ walletUsd: undefined, quota: { period: "month", creditUsd: 50 } }),
    ),
    false,
  );
  // Mixing an allowance and a wallet cannot attribute the granted part.
  assert.equal(
    isPrepaidUsageMember(
      makeUser({ quota: { period: "month", creditUsd: 50 } }),
    ),
    false,
  );
  assert.equal(
    isPrepaidUsageMember(
      makeUser({ walletUsd: undefined, quota: { period: "month", creditUsd: 0 } }),
    ),
    false,
  );

  assert.equal(
    isSubscriptionNudgeCandidate(
      makeUser({ plan: { mode: "subscription", name: "Pro" } }),
    ),
    false,
  );
  assert.equal(
    isSubscriptionNudgeCandidate(makeUser({ status: "suspended" })),
    false,
  );
  assert.equal(
    isSubscriptionNudgeCandidate(makeUser({ role: "admin" })),
    false,
  );
  assert.equal(isSubscriptionNudgeCandidate(makeUser({ email: "" })), false);
  assert.equal(
    isSubscriptionNudgeCandidate(
      makeUser({ subscriptionOffers: { optedOutAt: MONDAY } }),
    ),
    false,
  );
  // Opting out of product tips does not stop a separate offer preference.
  assert.equal(
    isSubscriptionNudgeCandidate(
      makeUser({ onboardingEmails: { sent: {}, optedOutAt: MONDAY } }),
    ),
    true,
  );
});

test("an active member with spend above the plan price receives the offer", async () => {
  const { result, sends, patches, users } = await run({
    users: [makeUser({ id: "usr_used", email: "used@example.com" })],
  });

  assert.deepEqual(result.failed, []);
  assert.equal(result.sent.length, 1);
  assert.equal(result.sent[0].userId, "usr_used");
  assert.equal(result.sent[0].planId, "starter");
  assert.equal(result.sent[0].savingsUsd, 25);

  // The unsubscribe token is stored before the send so the footer link works.
  assert.ok(patches.some((entry) => entry.patch.subscriptionOffers?.token));
  assert.ok(users[0].subscriptionOffers?.token);
  assert.equal(users[0].subscriptionOffers?.lastSentFor, new Date(MONDAY).toISOString());

  const { event } = sends[0];
  assert.equal(event.type, "subscription_offer");
  const data = event.data as Extract<
    NotificationEvent,
    { type: "subscription_offer" }
  >["data"];
  assert.equal(data.periodLabel, "Nov 9 – Dec 7");
  assert.equal(data.windowDays, 28);
  assert.equal(data.requests, 12);
  assert.equal(data.tokensTotal, 1_000_000);
  assert.equal(data.costUsd, 30);
  assert.equal(data.planName, "Starter");
  assert.equal(data.planPriceUsd, 5);
  assert.equal(data.savingsUsd, 25);
  assert.equal(data.ctaUrl, "https://dash.example.test/?tab=billing");
  const links = subscriptionNudgeLinks(
    "https://dash.example.test",
    users[0].subscriptionOffers?.token ?? "",
  );
  assert.equal(data.unsubscribeUrl, links.unsubscribeUrl);
});

test("a member served last month is offered again this month", async () => {
  const users = [
    makeUser({
      subscriptionOffers: {
        token: "offer-unsubscribe-token-value-123456",
        lastSentFor: new Date(PREVIOUS_MONTH_MONDAY).toISOString(),
      },
    }),
  ];
  const { result } = await run({ users });
  assert.equal(result.sent.length, 1);
});

test("a second tick in the same month never emails or re-queries a served member", async () => {
  const users = [
    makeUser({
      id: "usr_served",
      subscriptionOffers: {
        token: "offer-unsubscribe-token-value-123456",
        lastSentFor: new Date(MONDAY).toISOString(),
      },
    }),
  ];
  const { result, sends, reportCalls } = await run({ users });
  assert.equal(result.sent.length, 0);
  assert.equal(sends.length, 0);
  assert.deepEqual(reportCalls, []);
});

test("without any enabled priced plan nothing is scanned or sent", async () => {
  const { result, sends, reportCalls } = await run({
    users: [makeUser()],
    plans: [plan({ enabled: false }), plan({ priceUsd: 0 })],
  });
  assert.equal(result.skipped, "no_plans");
  assert.equal(sends.length, 0);
  assert.deepEqual(reportCalls, []);
});

test("members with no spend or no saving receive nothing", async () => {
  const zero = await run({ users: [makeUser()], costUsd: 0 });
  assert.equal(zero.result.withoutUsage, 1);
  assert.equal(zero.sends.length, 0);

  const cheap = await run({ users: [makeUser()], costUsd: 2 });
  assert.equal(cheap.result.withoutOffer, 1);
  assert.equal(cheap.sends.length, 0);
});

test("a disabled mailbox leaves the period open and sends nothing", async () => {
  const { result, sends, patches } = await run({
    users: [makeUser()],
    mailReady: async () => false,
  });
  assert.equal(result.skipped, "not_configured");
  assert.equal(sends.length, 0);
  assert.deepEqual(patches, []);
});

test("a failed delivery stays eligible for the next tick", async () => {
  let attempts = 0;
  const first = await run({
    users: [makeUser()],
    send: async (user, event) => {
      attempts += 1;
      return attempts === 1
        ? { status: "failed", type: event.type, error: "relay down" }
        : { status: "sent", type: event.type, to: user.email };
    },
  });
  assert.equal(first.result.failed.length, 1);
  assert.equal(first.result.sent.length, 0);

  const second = await run({
    users: first.users,
    send: async (user, event) => {
      attempts += 1;
      return { status: "sent", type: event.type, to: user.email };
    },
  });
  assert.equal(second.result.sent.length, 1);
  assert.equal(second.users[0].subscriptionOffers?.lastSentFor, new Date(MONDAY).toISOString());
});

test("an opt-out or an upgrade that lands before the send wins over the snapshot", async () => {
  for (const fresh of [
    makeUser({ subscriptionOffers: { optedOutAt: MONDAY + 1 } }),
    makeUser({ plan: { mode: "subscription", name: "Pro" } }),
    makeUser({
      subscriptionOffers: {
        token: "offer-unsubscribe-token-value-123456",
        lastSentFor: new Date(MONDAY).toISOString(),
      },
    }),
  ]) {
    const users = [makeUser()];
    const sends: Send[] = [];
    const result = await runSubscriptionNudge({
      store: {
        async listUsers() {
          return users.map((user) => structuredClone(user));
        },
        async findUser() {
          return structuredClone(fresh);
        },
        async patchUser(id, patch) {
          const index = users.findIndex((user) => user.id === id);
          if (index === -1) return null;
          users[index] = { ...users[index], ...patch };
          return structuredClone(users[index]);
        },
        async getSettings() {
          return { subscriptionPlans: [plan()] };
        },
      },
      now: MONDAY,
      appUrl: "https://dash.example.test",
      report: async () => report(30),
      send: async (user, event) => {
        sends.push({ user, event });
        return { status: "sent", type: event.type, to: user.email };
      },
    });
    assert.equal(result.sent.length, 0);
    assert.equal(sends.length, 0);
  }
});

test("an opt-out that lands after the send is preserved in the recorded state", async () => {
  const TOKEN = "offer-unsubscribe-token-value-123456";
  const base = makeUser({ subscriptionOffers: { token: TOKEN } });
  const users = [base];
  let reads = 0;
  const result = await runSubscriptionNudge({
    store: {
      async listUsers() {
        return users.map((user) => structuredClone(user));
      },
      async findUser() {
        reads += 1;
        return reads === 1
          ? structuredClone(base)
          : {
              ...structuredClone(base),
              subscriptionOffers: { token: TOKEN, optedOutAt: MONDAY + 5 },
            };
      },
      async patchUser(id, patch) {
        Object.assign(users[0], patch);
        return structuredClone(users[0]);
      },
      async getSettings() {
        return { subscriptionPlans: [plan()] };
      },
    },
    now: MONDAY,
    appUrl: "https://dash.example.test",
    report: async () => report(30),
    send: async (user, event) => ({
      status: "sent",
      type: event.type,
      to: user.email,
    }),
  });

  assert.equal(result.sent.length, 1);
  assert.equal(users[0].subscriptionOffers?.optedOutAt, MONDAY + 5);
  assert.equal(users[0].subscriptionOffers?.lastSentFor, new Date(MONDAY).toISOString());
  assert.equal(users[0].subscriptionOffers?.token, TOKEN);
});

test("a failed post-send re-read writes nothing instead of the stale snapshot", async () => {
  const base = makeUser({
    subscriptionOffers: { token: "offer-unsubscribe-token-value-123456" },
  });
  const patches: Array<Partial<User>> = [];
  let reads = 0;
  const result = await runSubscriptionNudge({
    store: {
      async listUsers() {
        return [structuredClone(base)];
      },
      async findUser() {
        reads += 1;
        if (reads === 1) return structuredClone(base);
        throw new Error("store offline");
      },
      async patchUser(_id, patch) {
        patches.push(patch);
        return null;
      },
      async getSettings() {
        return { subscriptionPlans: [plan()] };
      },
    },
    now: MONDAY,
    appUrl: "https://dash.example.test",
    report: async () => report(30),
    send: async (user, event) => ({
      status: "sent",
      type: event.type,
      to: user.email,
    }),
    logger: { warn: () => undefined },
  });

  assert.equal(result.sent.length, 1);
  assert.deepEqual(patches, []);
});

test("an analytics failure is reported without blocking other offers", async () => {
  const { result, reportCalls } = await run({
    users: [makeUser()],
    reportError: true,
  });
  assert.equal(result.failed.length, 1);
  assert.equal(result.sent.length, 0);
  assert.deepEqual(reportCalls, ["usr_member"]);
});

const NIGHT_EVERY_DAY: OffPeakSchedule = {
  enabled: true,
  timezone: "UTC",
  days: {
    mon: [{ start: "22:00", end: "06:00" }],
    tue: [{ start: "22:00", end: "06:00" }],
    wed: [{ start: "22:00", end: "06:00" }],
    thu: [{ start: "22:00", end: "06:00" }],
    fri: [{ start: "22:00", end: "06:00" }],
    sat: [{ start: "22:00", end: "06:00" }],
    sun: [{ start: "22:00", end: "06:00" }],
  },
};

/** Half-price off-peak rates for the one model the fixtures use. */
const HALF_PRICE_RATES = {
  "gpt-5.4": {
    inputPer1M: 2.5,
    outputPer1M: 15,
    offPeak: { inputPer1M: 1.25, outputPer1M: 7.5 },
  },
};

const UTC_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * One hour of $1 usage at 12:00 UTC every day of the window: a single hour is
 * still on-peak, and the daily total is a seventh of each rolling week.
 */
function noonReport() {
  const start = Date.UTC(2026, 10, 10, 12, 0, 0);
  const buckets = Array.from({ length: 28 }, (_, index) => ({
    at: start + index * UTC_DAY_MS,
    requests: 10,
    tokensTotal: 100_000,
    costUsd: 1,
  }));
  return {
    stats: {
      totals: {
        requests: 280,
        errors: 0,
        tokensInput: 2_240_000,
        tokensOutput: 560_000,
        tokensTotal: 2_800_000,
        costUsd: 28,
        latencyAvgMs: 900,
      },
      models: [{ model: "gpt-5.4", count: 280, costUsd: 28 }],
      timeseries: buckets,
    },
  };
}

test("the off-peak calendar flags the operator's windows and groups their runs", () => {
  const calendar = offPeakCalendar(
    NIGHT_EVERY_DAY,
    Date.UTC(2026, 10, 10, 0, 0, 0),
    Date.UTC(2026, 10, 11, 0, 0, 0),
  );
  assert.ok(calendar);
  assert.equal(calendar.offPeak.length, 24);
  assert.equal(calendar.offPeak[12], false);
  assert.deepEqual(calendar.offPeak.slice(22), [true, true]);
  assert.deepEqual(calendar.runs, [
    { start: 0, length: 6 },
    { start: 22, length: 2 },
  ]);
  assert.equal(
    offPeakCalendar(
      { enabled: false, timezone: "UTC", days: {} },
      Date.UTC(2026, 10, 10),
      Date.UTC(2026, 10, 11),
    ),
    undefined,
  );
});

test("the blended discount follows the member's own model mix", () => {
  assert.equal(blendedOffPeakDiscount([{ model: "gpt-5.4", costUsd: 10 }], HALF_PRICE_RATES), 0.5);
  // A model the operator bills without an off-peak rate earns nothing.
  assert.equal(blendedOffPeakDiscount([{ model: "unknown-model", costUsd: 10 }], HALF_PRICE_RATES), 0);
  // A dated sibling inherits the configured rate; a smaller sibling does not.
  assert.equal(
    storedBillingRate("gpt-5.4-2026-04-21", HALF_PRICE_RATES)?.offPeak?.inputPer1M,
    1.25,
  );
  assert.equal(storedBillingRate("gpt-5.4-mini", HALF_PRICE_RATES), undefined);
  assert.equal(
    blendedOffPeakDiscount(
      [
        { model: "gpt-5.4", costUsd: 10 },
        { model: "unknown-model", costUsd: 10 },
      ],
      HALF_PRICE_RATES,
    ),
    0.25,
  );
});

test("the projection defers the shiftable share to the next off-peak window at the off-peak rate", () => {
  const stats = nudgeStatsFromAnalytics(noonReport());
  assert.ok(stats);
  const projection = projectOffPeakUsage(stats, {
    schedule: NIGHT_EVERY_DAY,
    modelBilling: HALF_PRICE_RATES,
    share: SUBSCRIPTION_NUDGE_OFF_PEAK_SHIFT_SHARE,
  });
  assert.ok(projection);
  assert.equal(projection.discount, 0.5);
  assert.equal(projection.share, SUBSCRIPTION_NUDGE_OFF_PEAK_SHIFT_SHARE);
  assert.match(projection.windowLabel, /22:00–06:00/);
  // 35% of the spend moves at half price: 28 - 28 × 0.35 × 0.5.
  assert.equal(projection.shifted.costUsd, 23.1);
  // Nothing was recorded off-peak, so pricing everything on-peak changes nothing.
  assert.equal(projection.allOnPeak.costUsd, 28);
  assert.equal(projection.allOnPeak.peakWeek.costUsd, 7);
  // A five-hour window cannot span noon and the following night, so the peak
  // is the interactive part only, while a week carries both.
  assert.ok(Math.abs(projection.shifted.peakFiveHour.costUsd - 0.65) < 0.01);
  assert.ok(Math.abs(projection.shifted.peakWeek.costUsd - 5.775) < 0.01);
  // The shifted tokens and requests are the same volume, only timed differently.
  assert.equal(projection.shifted.tokensTotal, stats.tokensTotal);
  assert.equal(projection.shifted.requests, stats.requests);
});

test("no off-peak rate and no window both leave the offer alone", () => {
  const stats = nudgeStatsFromAnalytics(noonReport());
  assert.ok(stats);
  assert.equal(
    projectOffPeakUsage(stats, { schedule: NIGHT_EVERY_DAY }),
    undefined,
  );
  assert.equal(
    projectOffPeakUsage(stats, {
      schedule: { enabled: true, timezone: "UTC", days: {} },
      modelBilling: HALF_PRICE_RATES,
    }),
    undefined,
  );
});

test("a cheaper plan unlocked by the shift is offered next to the all-on-peak one", () => {
  const stats = nudgeStatsFromAnalytics(noonReport());
  assert.ok(stats);
  const plans = eligibleNudgePlans([
    // The member's busiest week costs $7, so the $6 cap misses today's usage.
    plan({ id: "starter", name: "Starter", priceUsd: 5, week: { creditUsd: 6 } }),
    plan({ id: "pro", name: "Pro", priceUsd: 20, week: { creditUsd: 60 } }),
  ]);
  const offers = chooseNudgeOffers(plans, stats, {
    schedule: NIGHT_EVERY_DAY,
    modelBilling: HALF_PRICE_RATES,
  });
  assert.equal(offers.observed?.plan.id, "pro");
  assert.equal(offers.offPeak?.plan.id, "starter");
  assert.equal(offers.offPeak?.savingsUsd, 23);
  assert.equal(offers.offPeak?.sharePercent, 35);
  assert.equal(offers.offPeak?.projectedCostUsd, 23.1);
  assert.equal(offers.allOnPeak?.plan.id, "pro");
  assert.equal(offers.allOnPeak?.costUsd, 28);

  // Without an off-peak rate the member keeps the plan their habits already buy.
  const withoutRates = chooseNudgeOffers(plans, stats, { schedule: NIGHT_EVERY_DAY });
  assert.equal(withoutRates.offPeak, undefined);
  assert.equal(withoutRates.observed?.plan.id, "pro");
  assert.equal(withoutRates.allOnPeak, undefined);
});

test("the run emails both proposals when the shift unlocks a cheaper plan", async () => {
  const users = [makeUser()];
  const sends: Send[] = [];
  const result = await runSubscriptionNudge({
    store: {
      async listUsers() {
        return users.map((user) => structuredClone(user));
      },
      async findUser(id) {
        const user = users.find((entry) => entry.id === id);
        return user ? structuredClone(user) : null;
      },
      async patchUser(id, patch) {
        const index = users.findIndex((user) => user.id === id);
        if (index === -1) return null;
        users[index] = { ...users[index], ...patch };
        return structuredClone(users[index]);
      },
      async getSettings() {
        return {
          subscriptionPlans: [
            plan({ id: "starter", name: "Starter", priceUsd: 5, week: { creditUsd: 6 } }),
            plan({ id: "pro", name: "Pro", priceUsd: 20, week: { creditUsd: 60 } }),
          ],
          offPeak: NIGHT_EVERY_DAY,
          modelBilling: HALF_PRICE_RATES,
        };
      },
    },
    now: MONDAY,
    appUrl: "https://dash.example.test",
    report: async () => noonReport(),
    send: async (user, event) => {
      sends.push({ user, event });
      return { status: "sent", type: event.type, to: user.email };
    },
  });

  assert.equal(result.sent.length, 1);
  assert.deepEqual(result.sent[0], {
    userId: "usr_member",
    planId: "starter",
    savingsUsd: 23,
    allOnPeakPlanId: "pro",
    offPeak: true,
  });
  assert.equal(sends.length, 1);
  const event = sends[0].event;
  if (event.type !== "subscription_offer") throw new Error("unexpected event");
  const data = event.data;
  assert.equal(data.offPeak?.planName, "Starter");
  assert.equal(data.offPeak?.planPriceUsd, 5);
  assert.equal(data.offPeak?.sharePercent, 35);
  assert.equal(data.offPeak?.projectedCostUsd, 23.1);
  assert.equal(data.offPeak?.savingsUsd, 23);
  assert.match(data.offPeak?.windowLabel ?? "", /22:00–06:00/);
  assert.deepEqual(data.allOnPeak, {
    costUsd: 28,
    planName: "Pro",
    planPriceUsd: 20,
  });
});
