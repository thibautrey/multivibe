import assert from "node:assert/strict";
import test from "node:test";
import type { NotificationEvent, NotificationResult } from "../notifications/types.js";
import type { SubscriptionPlan, User } from "../types.js";
import {
  SUBSCRIPTION_NUDGE_CATCH_UP_MS,
  SUBSCRIPTION_NUDGE_MIN_SAVINGS_USD,
  chooseNudgeOffer,
  eligibleNudgePlans,
  isSubscriptionNudgeCandidate,
  isSubscriptionNudgeDue,
  nudgeStatsFromAnalytics,
  runSubscriptionNudge,
  subscriptionNudgeLinks,
  subscriptionNudgePeriodLabel,
  subscriptionNudgeSchedule,
  type SubscriptionNudgeStore,
} from "./nudge.js";

const MONDAY = new Date(2026, 11, 7, 9, 0, 0, 0).getTime();
const PREVIOUS_MONTH_MONDAY = new Date(2026, 10, 2, 9, 0, 0, 0).getTime();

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
    createdAt: PREVIOUS_MONTH_MONDAY - 90 * 24 * 60 * 60 * 1000,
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

function report(costUsd: number, requests = 12) {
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
      timeseries: [],
    },
  };
}

function makeStore(
  users: User[],
  plans: SubscriptionPlan[] = [plan()],
): {
  store: SubscriptionNudgeStore;
  users: User[];
  patches: Array<{ id: string; patch: Partial<User> }>;
  setPlans: (next: SubscriptionPlan[]) => void;
} {
  const patches: Array<{ id: string; patch: Partial<User> }> = [];
  let currentPlans = plans;
  return {
    users,
    patches,
    setPlans(next) {
      currentPlans = next;
    },
    store: {
      async listUsers() {
        return users.map((user) => structuredClone(user));
      },
      async patchUser(id, patch) {
        const index = users.findIndex((user) => user.id === id);
        if (index === -1) return null;
        patches.push({ id, patch });
        users[index] = { ...users[index], ...patch };
        return structuredClone(users[index]);
      },
      async getSettings() {
        return { subscriptionPlans: currentPlans };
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

test("the analytics report becomes the numbers compared with the plan", () => {
  const stats = nudgeStatsFromAnalytics({
    stats: {
      totals: {
        requests: 142,
        tokensInput: 900_000,
        tokensOutput: 300_000,
        tokensTotal: 1_200_000,
        costUsd: 37.456,
      },
    },
  });
  assert.deepEqual(stats, {
    requests: 142,
    tokensTotal: 1_200_000,
    costUsd: 37.46,
  });

  assert.equal(nudgeStatsFromAnalytics({}), undefined);
  assert.equal(nudgeStatsFromAnalytics(report(0)), undefined);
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
  assert.equal(plans[0].monthlyCreditUsd, 40);
});

test("the cheapest plan that covers the spend maximizes the honest saving", () => {
  const plans = eligibleNudgePlans([
    plan({ id: "starter", priceUsd: 5, week: { creditUsd: 10 } }),
    plan({ id: "pro", priceUsd: 20, week: { creditUsd: 100 } }),
  ]);
  const usage = { costUsd: 30, tokensTotal: 1_000_000, requests: 100 };
  const offer = chooseNudgeOffer(plans, usage);
  assert.equal(offer?.plan.id, "starter");
  assert.equal(offer?.savingsUsd, 25);

  // A weekly cap that cannot cover the observed spend is never recommended.
  const capped = eligibleNudgePlans([
    plan({ id: "tiny", priceUsd: 2, week: { creditUsd: 5 } }),
    plan({ id: "pro", priceUsd: 10, week: { creditUsd: 50 } }),
  ]);
  assert.equal(chooseNudgeOffer(capped, usage)?.plan.id, "pro");

  // A token or request cap below the observed usage is just as disqualifying.
  const tokenCapped = eligibleNudgePlans([
    plan({ id: "small", priceUsd: 2, week: { maxTokens: 100_000 } }),
    plan({ id: "large", priceUsd: 10, week: { maxTokens: 500_000 } }),
  ]);
  assert.equal(
    chooseNudgeOffer(tokenCapped, { costUsd: 30, tokensTotal: 1_000_000, requests: 10 })?.plan.id,
    "large",
  );
  assert.equal(
    chooseNudgeOffer(tokenCapped, { costUsd: 30, tokensTotal: 2_500_000, requests: 10 }),
    undefined,
  );
  assert.equal(
    chooseNudgeOffer(tokenCapped, { costUsd: 30, tokensTotal: 300_000, requests: 10 })?.plan.id,
    "small",
  );

  // A zero weekly cap is a real cap, not "unlimited".
  const zero = eligibleNudgePlans([
    plan({ id: "zero", priceUsd: 1, week: { creditUsd: 0 } }),
  ]);
  assert.equal(zero[0].monthlyCreditUsd, 0);
  assert.equal(chooseNudgeOffer(zero, usage), undefined);
});

test("no offer below the minimum saving", () => {
  const plans = eligibleNudgePlans([plan({ priceUsd: 10, week: {} })]);
  const usage = { tokensTotal: 0, requests: 0 };
  assert.equal(chooseNudgeOffer(plans, { ...usage, costUsd: 10.5 }), undefined);
  assert.equal(
    chooseNudgeOffer(plans, {
      ...usage,
      costUsd: 10 + SUBSCRIPTION_NUDGE_MIN_SAVINGS_USD,
    })?.savingsUsd,
    SUBSCRIPTION_NUDGE_MIN_SAVINGS_USD,
  );
  assert.equal(chooseNudgeOffer(plans, { ...usage, costUsd: 0 }), undefined);
});

test("only active members on pay-as-you-go receive the offer", () => {
  assert.equal(isSubscriptionNudgeCandidate(makeUser()), true);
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
  assert.equal(data.ctaUrl, "https://dash.example.test/?tab=pricing");
  const links = subscriptionNudgeLinks(
    "https://dash.example.test",
    users[0].subscriptionOffers?.token ?? "",
  );
  assert.equal(data.unsubscribeUrl, links.unsubscribeUrl);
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

test("an analytics failure is reported without blocking other offers", async () => {
  const { result, reportCalls } = await run({
    users: [makeUser()],
    reportError: true,
  });
  assert.equal(result.failed.length, 1);
  assert.equal(result.sent.length, 0);
  assert.deepEqual(reportCalls, ["usr_member"]);
});
