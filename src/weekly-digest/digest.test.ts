import assert from "node:assert/strict";
import test from "node:test";
import type { NotificationEvent, NotificationResult } from "../notifications/types.js";
import { renderNotification } from "../notifications/templates.js";
import type { User } from "../types.js";
import {
  DIGEST_RANK_MIN_PARTICIPANTS,
  WEEKLY_DIGEST_CATCH_UP_MS,
  digestStatsFromAnalytics,
  isWeeklyDigestDue,
  runWeeklyDigest,
  tokenRanks,
  weeklyDigestLinks,
  weeklyDigestPeriodLabel,
  weeklyDigestSchedule,
  type WeeklyDigestStore,
} from "./digest.js";

const SUNDAY = new Date(2026, 10, 29, 18, 0, 0, 0).getTime();
const PREVIOUS_SUNDAY = new Date(2026, 10, 22, 18, 0, 0, 0).getTime();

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
    createdAt: PREVIOUS_SUNDAY - 90 * 24 * 60 * 60 * 1000,
    updatedAt: PREVIOUS_SUNDAY,
    ...overrides,
  };
}

function makeStore(users: User[]): { store: WeeklyDigestStore; users: User[] } {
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

function report(requests: number) {
  return reportWithTokens(requests > 0 ? 1_000_000 : 0, requests);
}

function reportWithTokens(tokensTotal: number, requests = 12) {
  const bucket = new Date(2026, 10, 23, 10, 0, 0).getTime();
  return {
    stats: {
      totals: {
        requests,
        errors: requests > 0 ? 1 : 0,
        tokensInput: Math.round(tokensTotal * 0.8),
        tokensOutput: Math.round(tokensTotal * 0.2),
        tokensTotal,
        costUsd: 2.5,
        latencyAvgMs: 900,
      },
      models: [{ model: "claude-sonnet-4-5", count: requests }],
      timeseries: [{ at: bucket, requests }],
    },
  };
}

async function run(input: {
  users: User[];
  now?: number;
  send?: (user: User, event: NotificationEvent) => Promise<NotificationResult>;
  report?: (input: { userId: string; sinceMs: number; untilMs: number }) => Promise<unknown>;
  monthlyReport?: (input: { userId: string; sinceMs: number; untilMs: number }) => Promise<unknown>;
  mailReady?: () => Promise<boolean>;
  carbon?: { forUser(userId: string): Promise<any> };
}) {
  const { store, users } = makeStore(input.users);
  const sends: Send[] = [];
  const reportCalls: string[] = [];
  const monthlyCalls: Array<{ userId: string; sinceMs: number; untilMs: number }> = [];
  const result = await runWeeklyDigest({
    store,
    now: input.now ?? SUNDAY,
    appUrl: "https://dash.example.test",
    ...(input.mailReady ? { mailReady: input.mailReady } : {}),
    ...(input.carbon ? { carbon: input.carbon } : {}),
    ...(input.monthlyReport ? { monthlyReport: async (args) => {
      monthlyCalls.push(args);
      return input.monthlyReport!(args);
    } } : {}),
    report: async (args) => {
      reportCalls.push(args.userId);
      return input.report ? input.report(args) : report(12);
    },
    send: async (user, event) => {
      sends.push({ user, event });
      return input.send
        ? input.send(user, event)
        : { status: "sent", type: event.type, to: user.email };
    },
  });
  return { result, sends, reportCalls, monthlyCalls, store, users };
}

test("the schedule is the most recent Sunday 18:00 and the seven days before it", () => {
  const atSunday = weeklyDigestSchedule(SUNDAY);
  assert.equal(atSunday.sendAt, SUNDAY);
  assert.equal(atSunday.untilMs, SUNDAY);
  assert.equal(atSunday.sinceMs, PREVIOUS_SUNDAY);
  assert.equal(atSunday.key, new Date(SUNDAY).toISOString());

  // A tick before the send instant still points at the previous Sunday.
  const before = weeklyDigestSchedule(new Date(2026, 10, 29, 17, 59).getTime());
  assert.equal(before.sendAt, PREVIOUS_SUNDAY);

  // Monday morning catches up on Sunday evening instead of skipping the week.
  const monday = weeklyDigestSchedule(new Date(2026, 10, 30, 9, 0).getTime());
  assert.equal(monday.sendAt, SUNDAY);

  assert.equal(
    weeklyDigestPeriodLabel(atSunday),
    "Nov 22 – Nov 29",
  );
});

test("a recap is only shippable during the twelve hours after Sunday 18:00", () => {
  const schedule = weeklyDigestSchedule(SUNDAY);
  assert.equal(isWeeklyDigestDue(schedule, SUNDAY), true);
  assert.equal(isWeeklyDigestDue(schedule, SUNDAY + WEEKLY_DIGEST_CATCH_UP_MS), true);
  assert.equal(isWeeklyDigestDue(schedule, SUNDAY + WEEKLY_DIGEST_CATCH_UP_MS + 1), false);
  assert.equal(isWeeklyDigestDue(schedule, SUNDAY - 1), false);
});

test("starting mid-week does not email a stale week", async () => {
  const { result, reportCalls, sends } = await run({
    users: [makeUser({ id: "usr_used" })],
    now: SUNDAY + WEEKLY_DIGEST_CATCH_UP_MS + 60 * 60 * 1_000,
  });
  assert.equal(result.skipped, "not_due");
  assert.deepEqual(reportCalls, []);
  assert.equal(sends.length, 0);
});

test("the analytics report becomes the numbers shown in the email", () => {
  const monday = new Date(2026, 10, 23, 10, 0, 0).getTime();
  const wednesday = new Date(2026, 10, 25, 14, 0, 0).getTime();
  const stats = digestStatsFromAnalytics({
    stats: {
      totals: {
        requests: 142,
        errors: 2,
        tokensInput: 900_000,
        tokensOutput: 300_000,
        tokensTotal: 1_200_000,
        costUsd: 3.456,
        latencyAvgMs: 1234.4,
      },
      models: [
        { model: "gpt-5-mini", count: 12 },
        { model: "claude-sonnet-4-5", count: 90 },
      ],
      timeseries: [
        { at: monday, requests: 10 },
        { at: monday + 3_600_000, requests: 5 },
        { at: wednesday, requests: 40 },
      ],
    },
  });

  assert.ok(stats);
  assert.equal(stats.requests, 142);
  assert.equal(stats.successRate, 98.6);
  assert.equal(stats.activeDays, 2);
  assert.equal(stats.tokensTotal, 1_200_000);
  assert.equal(stats.costUsd, 3.46);
  assert.equal(stats.avgLatencyMs, 1234);
  assert.equal(stats.topModel, "claude-sonnet-4-5");
  assert.equal(stats.topModelRequests, 90);
  assert.equal(stats.busiestDay, "Wednesday");
  assert.equal(stats.busiestDayRequests, 40);
});

test("a report without a request or without totals produces no email", () => {
  assert.equal(digestStatsFromAnalytics(report(0)), undefined);
  assert.equal(digestStatsFromAnalytics({}), undefined);
  assert.equal(digestStatsFromAnalytics({ stats: {} }), undefined);
});

test("only active members with a request in the window receive the recap", async () => {
  const optedOut = makeUser({
    id: "usr_optout",
    email: "optout@example.com",
    weeklyEmails: { optedOutAt: PREVIOUS_SUNDAY, lastSentFor: undefined },
  });
  const { result, sends, reportCalls, users } = await run({
    users: [
      makeUser({ id: "usr_used", email: "used@example.com" }),
      makeUser({ id: "usr_idle", email: "idle@example.com" }),
      makeUser({ id: "usr_admin", email: "admin@example.com", role: "admin" }),
      makeUser({ id: "usr_suspended", email: "suspended@example.com", status: "suspended" }),
      optedOut,
    ],
    report: async ({ userId }) => report(userId === "usr_used" ? 14 : 0),
  });

  assert.deepEqual(result.failed, []);
  assert.equal(result.withoutUsage, 1);
  assert.equal(result.sent.length, 1);
  assert.equal(result.sent[0].userId, "usr_used");
  // An opted-out member is never queried at all.
  assert.ok(!reportCalls.includes("usr_optout"));
  assert.equal(sends.length, 1);

  const { event } = sends[0];
  assert.equal(event.type, "weekly_digest");
  const data = event.data as Extract<NotificationEvent, { type: "weekly_digest" }>["data"];
  assert.equal(data.periodLabel, "Nov 22 – Nov 29");
  assert.equal(data.ctaUrl, "https://dash.example.test/?tab=tracing");
  assert.ok(data.unsubscribeUrl?.startsWith("https://dash.example.test/unsubscribe/weekly?token="));
  assert.equal(data.requests, 14);

  const state = users.find((user) => user.id === "usr_used")?.weeklyEmails;
  assert.equal(state?.lastSentFor, new Date(SUNDAY).toISOString());
  assert.ok(state?.token && state.token.length >= 20);
  assert.ok(data.unsubscribeUrl?.endsWith(encodeURIComponent(state!.token!)));
});

test("the same week is never sent twice", async () => {
  const { result, sends, store, users } = await run({
    users: [makeUser({ id: "usr_used" })],
  });
  assert.equal(sends.length, 1);

  const second = await runWeeklyDigest({
    store,
    now: SUNDAY + 3_600_000,
    appUrl: "https://dash.example.test",
    report: async () => report(9),
    send: async (user, event) => {
      sends.push({ user, event });
      return { status: "sent", type: event.type, to: user.email };
    },
  });
  assert.deepEqual(second.sent, []);
  assert.equal(sends.length, 1);
  assert.equal(result.sent.length, 1);
  assert.equal(users[0].weeklyEmails?.lastSentFor, new Date(SUNDAY).toISOString());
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
  assert.equal(users[0].weeklyEmails?.lastSentFor, undefined);
  assert.ok(users[0].weeklyEmails?.token);

  const { store } = makeStore(users);
  const sends: Send[] = [];
  const second = await runWeeklyDigest({
    store,
    now: SUNDAY + 60 * 60 * 1000,
    report: async () => report(9),
    send: async (user, event) => {
      sends.push({ user, event });
      return { status: "sent", type: event.type, to: user.email };
    },
  });
  assert.equal(second.failed.length, 0);
  assert.equal(second.sent.length, 1);
  assert.equal(sends.length, 1);
  // The token from the failed attempt is reused, so old links keep working.
  assert.equal(users[0].weeklyEmails?.token, first.users[0].weeklyEmails?.token);
});

test("an analytics failure is reported and never marks the week as sent", async () => {
  const { result, users } = await run({
    users: [makeUser({ id: "usr_used" })],
    report: async () => {
      throw new Error("analytics index unavailable");
    },
  });
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].error ?? "", /analytics index unavailable/);
  assert.equal(users[0].weeklyEmails?.lastSentFor, undefined);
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

test("token ranks leave out small cohorts, exclude zero-token members and share ties", () => {
  assert.equal(DIGEST_RANK_MIN_PARTICIPANTS, 3);
  assert.equal(
    tokenRanks([
      { userId: "a", tokensTotal: 10 },
      { userId: "b", tokensTotal: 5 },
    ]).size,
    0,
  );

  const ranks = tokenRanks([
    { userId: "usr_top", tokensTotal: 30 },
    { userId: "usr_tied", tokensTotal: 30 },
    { userId: "usr_low", tokensTotal: 5 },
    { userId: "usr_zero", tokensTotal: 0 },
  ]);
  assert.deepEqual(ranks.get("usr_top"), {
    rank: 1,
    participants: 3,
    aheadPercent: 33,
  });
  assert.deepEqual(ranks.get("usr_tied"), {
    rank: 1,
    participants: 3,
    aheadPercent: 33,
  });
  assert.deepEqual(ranks.get("usr_low"), {
    rank: 3,
    participants: 3,
    aheadPercent: 0,
  });
  assert.equal(ranks.has("usr_zero"), false);

  // Everyone tied: a ranking where every member is first says nothing.
  assert.equal(
    tokenRanks([
      { userId: "a", tokensTotal: 10 },
      { userId: "b", tokensTotal: 10 },
      { userId: "c", tokensTotal: 10 },
    ]).size,
    0,
  );
});

test("the recap carries anonymous weekly and monthly token ranks", async () => {
  const weekly: Record<string, number> = {
    usr_a: 3_000_000,
    usr_b: 2_000_000,
    usr_c: 1_000_000,
  };
  const monthly: Record<string, number> = {
    usr_a: 1_000_000,
    usr_b: 2_000_000,
    usr_c: 3_000_000,
  };
  const { result, sends, monthlyCalls } = await run({
    users: [
      makeUser({ id: "usr_a", email: "a@example.com" }),
      makeUser({ id: "usr_b", email: "b@example.com" }),
      makeUser({ id: "usr_c", email: "c@example.com" }),
    ],
    report: async ({ userId }) => reportWithTokens(weekly[userId]),
    monthlyReport: async ({ userId }) => reportWithTokens(monthly[userId]),
  });

  assert.equal(result.sent.length, 3);
  assert.equal(monthlyCalls.length, 3);
  // The monthly rank covers the calendar month up to the send instant.
  const monthStart = new Date(2026, 10, 1, 0, 0, 0, 0).getTime();
  for (const call of monthlyCalls) {
    assert.equal(call.sinceMs, monthStart);
    assert.equal(call.untilMs, SUNDAY);
  }

  const events = new Map(
    sends.map((send) => [
      send.user.id,
      send.event.data as Extract<
        NotificationEvent,
        { type: "weekly_digest" }
      >["data"],
    ]),
  );
  assert.deepEqual(events.get("usr_a")?.tokensRankWeek, {
    rank: 1,
    participants: 3,
    aheadPercent: 67,
  });
  assert.deepEqual(events.get("usr_a")?.tokensRankMonth, {
    rank: 3,
    participants: 3,
    aheadPercent: 0,
  });
  assert.deepEqual(events.get("usr_c")?.tokensRankWeek, {
    rank: 3,
    participants: 3,
    aheadPercent: 0,
  });
  assert.deepEqual(events.get("usr_c")?.tokensRankMonth, {
    rank: 1,
    participants: 3,
    aheadPercent: 67,
  });

  // A forwarded email can only ever show its recipient's own position.
  const payload = JSON.stringify([...events.values()]);
  assert.ok(!payload.includes("usr_"));
  assert.ok(!payload.includes("@example.com"));
  for (const send of sends) {
    const text = renderNotification(send.event).text;
    assert.ok(!text.includes("@example.com"));
    assert.ok(!text.includes("usr_"));
  }
});

test("a two-member instance gets no token rank at all", async () => {
  const { sends } = await run({
    users: [
      makeUser({ id: "usr_a" }),
      makeUser({ id: "usr_b" }),
    ],
    report: async ({ userId }) =>
      reportWithTokens(userId === "usr_a" ? 2_000_000 : 1_000_000),
    monthlyReport: async ({ userId }) =>
      reportWithTokens(userId === "usr_a" ? 2_000_000 : 1_000_000),
  });
  assert.equal(sends.length, 2);
  for (const send of sends) {
    const data = send.event.data as Record<string, unknown>;
    assert.equal("tokensRankWeek" in data, false);
    assert.equal("tokensRankMonth" in data, false);
  }
});

test("a monthly report that fails for one member leaves the monthly rank out", async () => {
  const warnings: string[] = [];
  const { store, users } = makeStore([
    makeUser({ id: "usr_a" }),
    makeUser({ id: "usr_b" }),
    makeUser({ id: "usr_c" }),
  ]);
  const sends: Send[] = [];
  const result = await runWeeklyDigest({
    store,
    now: SUNDAY,
    report: async ({ userId }) =>
      reportWithTokens(userId === "usr_a" ? 3 : userId === "usr_b" ? 2 : 1),
    monthlyReport: async ({ userId }) => {
      if (userId === "usr_b") throw new Error("month rollup unavailable");
      return reportWithTokens(userId === "usr_a" ? 3 : 1);
    },
    send: async (user, event) => {
      sends.push({ user, event });
      return { status: "sent", type: event.type, to: user.email };
    },
    logger: { warn: (message) => warnings.push(message) },
  });

  assert.equal(result.sent.length, 3);
  assert.equal(result.failed.length, 0);
  for (const send of sends) {
    const data = send.event.data as Extract<
      NotificationEvent,
      { type: "weekly_digest" }
    >["data"];
    // Only two positive monthly totals remain, below the minimum cohort.
    assert.equal(data.tokensRankMonth, undefined);
    assert.ok(data.tokensRankWeek);
  }
  assert.ok(warnings.some((message) => message.includes("usr_b")));
  assert.ok(warnings.some((message) => message.includes("monthly report failed")));
  assert.equal(users.length, 3);
});

test("every report runs before the first email is rendered", async () => {
  const order: string[] = [];
  await run({
    users: [
      makeUser({ id: "usr_a" }),
      makeUser({ id: "usr_b" }),
      makeUser({ id: "usr_c" }),
    ],
    report: async ({ userId }) => {
      order.push(`week:${userId}`);
      return reportWithTokens(userId === "usr_a" ? 3 : userId === "usr_b" ? 2 : 1);
    },
    monthlyReport: async ({ userId }) => {
      order.push(`month:${userId}`);
      return reportWithTokens(1_000_000);
    },
    send: async (user, event) => {
      order.push(`send:${user.id}`);
      return { status: "sent", type: event.type, to: user.email };
    },
  });

  const firstSend = order.findIndex((entry) => entry.startsWith("send:"));
  assert.equal(firstSend, 6);
  assert.equal(order.filter((entry) => entry.startsWith("send:")).length, 3);
});

test("a retry keeps already-served members in the weekly cohort", async () => {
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
  const report = async ({ userId }: { userId: string }) =>
    reportWithTokens(tokens[userId]);
  const events: Send[] = [];

  // The first tick delivers one email and fails the other two.
  const first = await runWeeklyDigest({
    store,
    now: SUNDAY,
    report,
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

  // The retry still ranks against all three members, including the one served
  // by the first tick.
  const second = await runWeeklyDigest({
    store,
    now: SUNDAY + 60 * 60 * 1_000,
    report,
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
      { type: "weekly_digest" }
    >["data"];
    assert.deepEqual(data.tokensRankWeek, {
      rank: userId === "usr_a" ? 1 : userId === "usr_b" ? 2 : 3,
      participants: 3,
      aheadPercent: userId === "usr_a" ? 67 : userId === "usr_b" ? 33 : 0,
    });
  }
});

test("the monthly cohort includes members with no usage this week", async () => {
  const { result, sends, monthlyCalls } = await run({
    users: [
      makeUser({ id: "usr_a", email: "a@example.com" }),
      makeUser({ id: "usr_b", email: "b@example.com" }),
      makeUser({ id: "usr_c", email: "c@example.com" }),
    ],
    report: async ({ userId }) =>
      userId === "usr_a" ? reportWithTokens(1_000_000) : reportWithTokens(0, 0),
    monthlyReport: async ({ userId }) =>
      reportWithTokens(
        userId === "usr_a" ? 1_000_000 : userId === "usr_b" ? 3_000_000 : 2_000_000,
      ),
  });

  assert.equal(result.sent.length, 1);
  assert.equal(monthlyCalls.length, 3);
  const data = sends[0].event.data as Extract<
    NotificationEvent,
    { type: "weekly_digest" }
  >["data"];
  // The week cohort is only one member, so no weekly rank; the month cohort
  // covers the two members who were not active this week.
  assert.equal(data.tokensRankWeek, undefined);
  assert.deepEqual(data.tokensRankMonth, {
    rank: 3,
    participants: 3,
    aheadPercent: 0,
  });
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
  const first = await runWeeklyDigest({
    store: flaky,
    now: SUNDAY,
    report: async () => report(12),
    send: async (user, event) => {
      sends.push({ user, event });
      return { status: "sent", type: event.type, to: user.email };
    },
  });
  assert.equal(first.sent.length, 0);
  assert.equal(first.failed.length, 1);
  assert.match(first.failed[0].error ?? "", /read-only/);
  assert.equal(sends.length, 0);

  const second = await runWeeklyDigest({
    store: flaky,
    now: SUNDAY + 60 * 1_000,
    report: async () => report(12),
    send: async (user, event) => {
      sends.push({ user, event });
      return { status: "sent", type: event.type, to: user.email };
    },
  });
  assert.equal(second.sent.length, 1);
  assert.equal(sends.length, 1);
  assert.ok(users[0].weeklyEmails?.token);
});

test("links point at the member's own instance", () => {
  const links = weeklyDigestLinks("https://vibe.example.test/", "tok en");
  assert.equal(links.activityUrl, "https://vibe.example.test/?tab=tracing");
  assert.equal(
    links.unsubscribeUrl,
    "https://vibe.example.test/unsubscribe/weekly?token=tok%20en",
  );
});

test("the recap carries the member's carbon footprint when the instance prices one", async () => {
  const { sends } = await run({
    users: [makeUser()],
    carbon: {
      forUser: async () => ({
        co2Grams: 942,
        tokens: 3_000_000,
        coverageRatio: 0.5,
        comparison: { label: "OpenAI GPT-5.5 (US grid)", co2Grams: 525, extraProfiles: 0 },
      }),
    },
  });
  assert.equal(sends.length, 1);
  const carbon = (sends[0].event.data as { carbon?: { co2Grams: number; comparison?: { label: string } } }).carbon;
  assert.equal(carbon?.co2Grams, 942);
  assert.equal(carbon?.comparison?.label, "OpenAI GPT-5.5 (US grid)");
});

test("a failing carbon footprint never withholds the recap", async () => {
  const { result, sends } = await run({
    users: [makeUser()],
    carbon: { forUser: async () => { throw new Error("carbon.sqlite is locked"); } },
  });
  assert.equal(result.sent.length, 1);
  assert.equal(sends.length, 1);
  const data = sends[0].event.data as { carbon?: unknown };
  assert.equal(data.carbon, undefined);
});
