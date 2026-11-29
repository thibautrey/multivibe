import assert from "node:assert/strict";
import test from "node:test";
import type { NotificationEvent, NotificationResult } from "../notifications/types.js";
import type { User } from "../types.js";
import {
  WEEKLY_DIGEST_CATCH_UP_MS,
  digestStatsFromAnalytics,
  isWeeklyDigestDue,
  runWeeklyDigest,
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
  const bucket = new Date(2026, 10, 23, 10, 0, 0).getTime();
  return {
    stats: {
      totals: {
        requests,
        errors: requests > 0 ? 1 : 0,
        tokensInput: 800_000,
        tokensOutput: 200_000,
        tokensTotal: 1_000_000,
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
  mailReady?: () => Promise<boolean>;
}) {
  const { store, users } = makeStore(input.users);
  const sends: Send[] = [];
  const reportCalls: string[] = [];
  const result = await runWeeklyDigest({
    store,
    now: input.now ?? SUNDAY,
    appUrl: "https://dash.example.test",
    ...(input.mailReady ? { mailReady: input.mailReady } : {}),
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
  return { result, sends, reportCalls, store, users };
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

test("links point at the member's own instance", () => {
  const links = weeklyDigestLinks("https://vibe.example.test/", "tok en");
  assert.equal(links.activityUrl, "https://vibe.example.test/?tab=tracing");
  assert.equal(
    links.unsubscribeUrl,
    "https://vibe.example.test/unsubscribe/weekly?token=tok%20en",
  );
});
