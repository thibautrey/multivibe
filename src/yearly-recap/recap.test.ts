import assert from "node:assert/strict";
import test from "node:test";
import type { NotificationEvent, NotificationResult } from "../notifications/types.js";
import type { User } from "../types.js";
import {
  YEARLY_RECAP_CATCH_UP_MS,
  isYearlyRecapDue,
  runYearlyRecap,
  yearlyRecapPeriodLabel,
  yearlyRecapSchedule,
  yearlyRecapStatsFromAnalytics,
  type YearlyRecapStore,
} from "./recap.js";

const DEC24 = new Date(2026, 11, 24, 10, 0, 0, 0).getTime();
const PREVIOUS_DEC24 = new Date(2025, 11, 24, 10, 0, 0, 0).getTime();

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
    createdAt: PREVIOUS_DEC24 - 90 * 24 * 60 * 60 * 1000,
    updatedAt: PREVIOUS_DEC24,
    ...overrides,
  };
}

function makeStore(users: User[]): { store: YearlyRecapStore; users: User[] } {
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
    },
  };
}

function report(tokensTotal = 1_000_000, requests = 12) {
  return {
    stats: {
      totals: {
        requests,
        errors: 1,
        tokensInput: Math.round(tokensTotal * 0.8),
        tokensOutput: Math.round(tokensTotal * 0.2),
        tokensTotal,
        costUsd: 12.5,
        latencyAvgMs: 900,
      },
      models: [{ model: "claude-sonnet-4-5", count: requests }],
      timeseries: [{ at: new Date(2026, 5, 10, 10, 0, 0).getTime(), requests }],
    },
  };
}

async function run(input: {
  users: User[];
  now?: number;
  send?: (user: User, event: NotificationEvent) => Promise<NotificationResult>;
  report?: (input: { userId: string; sinceMs: number; untilMs: number }) => Promise<unknown>;
  mailReady?: () => Promise<boolean>;
}) {
  const { store, users } = makeStore(input.users);
  const sends: Send[] = [];
  const reportCalls: string[] = [];
  const result = await runYearlyRecap({
    store,
    now: input.now ?? DEC24,
    appUrl: "https://dash.example.test",
    ...(input.mailReady ? { mailReady: input.mailReady } : {}),
    report: async (args) => {
      reportCalls.push(args.userId);
      return input.report ? input.report(args) : report();
    },
    send: async (user, event) => {
      sends.push({ user, event });
      return input.send
        ? input.send(user, event)
        : { status: "sent", type: event.type, to: user.email };
    },
  });
  return { result, sends, reportCalls, store, users };
}

test("the schedule is December 24 at 10:00 and the year it covers", () => {
  const schedule = yearlyRecapSchedule(DEC24);
  assert.equal(schedule.sendAt, DEC24);
  assert.equal(schedule.untilMs, DEC24);
  assert.equal(schedule.sinceMs, new Date(2026, 0, 1, 0, 0, 0, 0).getTime());
  assert.equal(schedule.year, 2026);
  assert.equal(schedule.key, "2026");
  assert.equal(yearlyRecapPeriodLabel(schedule), "Jan 1 – Dec 24, 2026");

  // Before the send instant the schedule still points at the previous year.
  const before = yearlyRecapSchedule(new Date(2026, 11, 24, 9, 59).getTime());
  assert.equal(before.sendAt, PREVIOUS_DEC24);
  assert.equal(before.year, 2025);

  // January through November belongs to the previous year's window.
  const spring = yearlyRecapSchedule(new Date(2026, 3, 1, 12, 0).getTime());
  assert.equal(spring.sendAt, PREVIOUS_DEC24);
  assert.equal(spring.year, 2025);
});

test("a review is only shippable during the thirty-six hours after December 24 10:00", () => {
  const schedule = yearlyRecapSchedule(DEC24);
  assert.equal(YEARLY_RECAP_CATCH_UP_MS, 36 * 60 * 60 * 1000);
  assert.equal(isYearlyRecapDue(schedule, DEC24), true);
  assert.equal(
    isYearlyRecapDue(schedule, DEC24 + YEARLY_RECAP_CATCH_UP_MS),
    true,
  );
  assert.equal(
    isYearlyRecapDue(schedule, DEC24 + YEARLY_RECAP_CATCH_UP_MS + 1),
    false,
  );
  assert.equal(isYearlyRecapDue(schedule, DEC24 - 1), false);
});

test("the yearly report becomes the recap numbers", () => {
  const at = (month: number, day: number, requests: number) => ({
    at: new Date(2026, month, day, 10, 0, 0, 0).getTime(),
    requests,
  });
  const stats = yearlyRecapStatsFromAnalytics({
    stats: {
      totals: {
        requests: 55,
        errors: 2,
        tokensInput: 800_000,
        tokensOutput: 200_000,
        tokensTotal: 1_000_000,
        costUsd: 9.876,
        latencyAvgMs: 1_234.4,
      },
      models: [
        { model: "gpt-5-mini", count: 2 },
        { model: "claude-sonnet-4-5", count: 50 },
      ],
      timeseries: [
        at(0, 5, 10), // Monday
        at(0, 6, 5), // Tuesday, consecutive with Monday
        at(0, 31, 1), // Saturday
        at(1, 1, 1), // Sunday
        at(1, 2, 1), // Monday: the streak crosses the month boundary
        at(2, 10, 30), // Tuesday, busiest month
        at(3, 1, 7), // Wednesday
      ],
    },
  });

  assert.ok(stats);
  assert.equal(stats.requests, 55);
  assert.equal(stats.successRate, 96.4);
  assert.equal(stats.activeDays, 7);
  assert.equal(stats.tokensTotal, 1_000_000);
  assert.equal(stats.costUsd, 9.88);
  assert.equal(stats.avgLatencyMs, 1234);
  assert.equal(stats.topModel, "claude-sonnet-4-5");
  assert.equal(stats.topModelRequests, 50);
  assert.equal(stats.modelsUsed, 2);
  assert.equal(stats.busiestMonth, "March");
  assert.equal(stats.busiestMonthRequests, 30);
  assert.equal(stats.favoriteWeekday, "Tuesday");
  assert.equal(stats.favoriteWeekdayRequests, 35);
  assert.equal(stats.longestStreakDays, 3);
});

test("a report without a request produces no review", () => {
  assert.equal(yearlyRecapStatsFromAnalytics(report(0, 0)), undefined);
  assert.equal(yearlyRecapStatsFromAnalytics({}), undefined);
});

test("only active members with usage this year receive the review", async () => {
  const optedOut = makeUser({
    id: "usr_optout",
    email: "optout@example.com",
    weeklyEmails: { optedOutAt: PREVIOUS_DEC24 },
  });
  const { result, sends, reportCalls, users } = await run({
    users: [
      makeUser({ id: "usr_used", email: "used@example.com" }),
      makeUser({ id: "usr_idle", email: "idle@example.com" }),
      makeUser({ id: "usr_admin", email: "admin@example.com", role: "admin" }),
      makeUser({ id: "usr_suspended", email: "suspended@example.com", status: "suspended" }),
      optedOut,
    ],
    report: async ({ userId }) =>
      report(1_000_000, userId === "usr_used" ? 14 : 0),
  });

  assert.deepEqual(result.failed, []);
  assert.equal(result.year, "2026");
  assert.equal(result.withoutUsage, 1);
  assert.equal(result.sent.length, 1);
  assert.equal(sends.length, 1);
  // An opted-out member is never queried at all.
  assert.ok(!reportCalls.includes("usr_optout"));

  const { event, user } = sends[0];
  assert.equal(user.id, "usr_used");
  assert.equal(event.type, "yearly_recap");
  const data = event.data as Extract<NotificationEvent, { type: "yearly_recap" }>["data"];
  assert.equal(data.year, 2026);
  assert.equal(data.periodLabel, "Jan 1 – Dec 24, 2026");
  assert.equal(data.ctaUrl, "https://dash.example.test/?tab=tracing");
  assert.ok(
    data.unsubscribeUrl?.startsWith(
      "https://dash.example.test/unsubscribe/weekly?token=",
    ),
  );
  assert.equal(data.requests, 14);

  const state = users.find((entry) => entry.id === "usr_used")?.weeklyEmails;
  assert.equal(state?.lastYearSentFor, "2026");
  assert.ok(state?.token && state.token.length >= 20);
});

test("an existing weekly token is reused for the annual review", async () => {
  const token = "existing-weekly-token-value-12345";
  const { sends, users } = await run({
    users: [
      makeUser({
        id: "usr_used",
        weeklyEmails: { token, lastSentFor: new Date(DEC24).toISOString() },
      }),
    ],
  });
  assert.equal(sends.length, 1);
  const data = sends[0].event.data as Extract<
    NotificationEvent,
    { type: "yearly_recap" }
  >["data"];
  assert.ok(data.unsubscribeUrl?.includes(encodeURIComponent(token)));
  assert.equal(users[0].weeklyEmails?.token, token);
  assert.equal(users[0].weeklyEmails?.lastYearSentFor, "2026");
});

test("a retry keeps already-served members in the yearly cohort", async () => {
  const { store } = makeStore([
    makeUser({ id: "usr_a", email: "a@example.com" }),
    makeUser({ id: "usr_b", email: "b@example.com" }),
    makeUser({ id: "usr_c", email: "c@example.com" }),
  ]);
  const tokens: Record<string, number> = {
    usr_a: 3_000_000,
    usr_b: 2_000_000,
    usr_c: 1_000_000,
  };
  const yearlyReport = async ({ userId }: { userId: string }) =>
    report(tokens[userId]);
  const events: Send[] = [];

  const first = await runYearlyRecap({
    store,
    now: DEC24,
    report: yearlyReport,
    send: async (user, event) => {
      if (user.id !== "usr_a") {
        return { status: "failed", type: event.type, error: "relay refused" };
      }
      events.push({ user, event });
      return { status: "sent", type: event.type, to: user.email };
    },
  });
  assert.equal(first.sent.length, 1);
  assert.equal(first.failed.length, 2);

  const second = await runYearlyRecap({
    store,
    now: DEC24 + 60 * 60 * 1_000,
    report: yearlyReport,
    send: async (user, event) => {
      events.push({ user, event });
      return { status: "sent", type: event.type, to: user.email };
    },
  });
  assert.equal(second.sent.length, 2);

  const byUser = new Map(events.map((send) => [send.user.id, send.event]));
  for (const userId of ["usr_a", "usr_b", "usr_c"]) {
    const data = byUser.get(userId)?.data as Extract<
      NotificationEvent,
      { type: "yearly_recap" }
    >["data"];
    assert.deepEqual(data.tokensRank, {
      rank: userId === "usr_a" ? 1 : userId === "usr_b" ? 2 : 3,
      participants: 3,
      aheadPercent: userId === "usr_a" ? 67 : userId === "usr_b" ? 33 : 0,
    });
  }
});

test("the same year is never sent twice, and the next year is sent again", async () => {
  const { result, sends, store } = await run({
    users: [makeUser({ id: "usr_used" })],
  });
  assert.equal(result.sent.length, 1);

  const sameYear = await runYearlyRecap({
    store,
    now: DEC24 + 3_600_000,
    report: async () => report(),
    send: async (user, event) => {
      sends.push({ user, event });
      return { status: "sent", type: event.type, to: user.email };
    },
  });
  assert.deepEqual(sameYear.sent, []);
  assert.equal(sends.length, 1);

  const nextYear = await runYearlyRecap({
    store,
    now: new Date(2027, 11, 24, 11, 0, 0, 0).getTime(),
    report: async () => report(),
    send: async (user, event) => {
      sends.push({ user, event });
      return { status: "sent", type: event.type, to: user.email };
    },
  });
  assert.equal(nextYear.year, "2027");
  assert.equal(nextYear.sent.length, 1);
  assert.equal(sends.length, 2);
});

test("ranks are anonymous and only appear for a cohort of three or more", async () => {
  const users = [
    makeUser({ id: "usr_a", email: "a@example.com" }),
    makeUser({ id: "usr_b", email: "b@example.com" }),
    makeUser({ id: "usr_c", email: "c@example.com" }),
  ];
  const tokens: Record<string, number> = {
    usr_a: 3_000_000,
    usr_b: 2_000_000,
    usr_c: 1_000_000,
  };
  const { sends } = await run({
    users,
    report: async ({ userId }) => report(tokens[userId]),
  });
  const events = new Map(
    sends.map((send) => [
      send.user.id,
      send.event.data as Extract<NotificationEvent, { type: "yearly_recap" }>["data"],
    ]),
  );
  assert.deepEqual(events.get("usr_a")?.tokensRank, {
    rank: 1,
    participants: 3,
    aheadPercent: 67,
  });
  assert.deepEqual(events.get("usr_c")?.tokensRank, {
    rank: 3,
    participants: 3,
    aheadPercent: 0,
  });
  const payload = JSON.stringify([...events.values()]);
  assert.ok(!payload.includes("usr_"));
  assert.ok(!payload.includes("@example.com"));

  const small = await run({
    users: [makeUser({ id: "usr_a" }), makeUser({ id: "usr_b" })],
    report: async ({ userId }) =>
      report(userId === "usr_a" ? 2_000_000 : 1_000_000),
  });
  for (const send of small.sends) {
    assert.equal(
      "tokensRank" in (send.event.data as Record<string, unknown>),
      false,
    );
  }
});

test("nothing is sent outside the December 24 window", async () => {
  const { result, reportCalls, sends } = await run({
    users: [makeUser({ id: "usr_used" })],
    now: new Date(2027, 1, 1, 12, 0).getTime(),
  });
  assert.equal(result.skipped, "not_due");
  assert.deepEqual(reportCalls, []);
  assert.equal(sends.length, 0);
});

test("a disabled relay skips the run before any analytics query", async () => {
  const { result, reportCalls, sends } = await run({
    users: [makeUser({ id: "usr_used" })],
    mailReady: async () => false,
  });
  assert.equal(result.skipped, "not_configured");
  assert.deepEqual(reportCalls, []);
  assert.equal(sends.length, 0);
});

test("a token write failure is reported and retried", async () => {
  const { store, users } = makeStore([makeUser({ id: "usr_used" })]);
  let failOnce = true;
  const flaky = {
    ...store,
    async patchUser(id: string, patch: Partial<User>) {
      if (failOnce && patch.weeklyEmails?.token) {
        failOnce = false;
        throw new Error("account store is read-only");
      }
      return store.patchUser(id, patch);
    },
  };
  const sends: Send[] = [];
  const first = await runYearlyRecap({
    store: flaky,
    now: DEC24,
    report: async () => report(),
    send: async (user, event) => {
      sends.push({ user, event });
      return { status: "sent", type: event.type, to: user.email };
    },
  });
  assert.equal(first.sent.length, 0);
  assert.equal(first.failed.length, 1);
  assert.match(first.failed[0].error ?? "", /read-only/);
  assert.equal(sends.length, 0);

  const second = await runYearlyRecap({
    store: flaky,
    now: DEC24 + 60 * 1_000,
    report: async () => report(),
    send: async (user, event) => {
      sends.push({ user, event });
      return { status: "sent", type: event.type, to: user.email };
    },
  });
  assert.equal(second.sent.length, 1);
  assert.equal(sends.length, 1);
  assert.ok(users[0].weeklyEmails?.token);
});

test("a failed delivery keeps the member eligible for the next tick", async () => {
  const users = [makeUser({ id: "usr_used" })];
  const first = await run({
    users,
    send: async (_user, event) => ({
      status: "failed",
      type: event.type,
      error: "relay refused",
    }),
  });
  assert.equal(first.result.failed.length, 1);
  assert.equal(users[0].weeklyEmails?.lastYearSentFor, undefined);
  assert.ok(users[0].weeklyEmails?.token);

  const { store } = makeStore(users);
  const second = await runYearlyRecap({
    store,
    now: DEC24 + 60 * 60 * 1000,
    report: async () => report(),
    send: async (user, event) => ({
      status: "sent",
      type: event.type,
      to: user.email,
    }),
  });
  assert.equal(second.failed.length, 0);
  assert.equal(second.sent.length, 1);
  assert.equal(
    users[0].weeklyEmails?.token,
    first.users[0].weeklyEmails?.token,
  );
});
