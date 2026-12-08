import { randomBytes } from "node:crypto";
import type { NotificationEvent, NotificationResult } from "../notifications/types.js";
import type { User, UserWeeklyDigestEmails } from "../types.js";
import {
  digestStatsFromAnalytics,
  isDigestCandidate,
  tokenRanks,
  weeklyDigestLinks,
  type DigestTokenEntry,
  type WeeklyDigestReport,
  type WeeklyDigestSender,
  type WeeklyDigestStore,
} from "../weekly-digest/digest.js";

/**
 * The annual review is sent on December 24 at 10:00 in the server's local
 * timezone, a few hours before the usual Sunday recap hour so the two emails
 * never share an instant.
 */
export const YEARLY_RECAP_MONTH = 11; // December, zero-based.
export const YEARLY_RECAP_DAY = 24;
export const YEARLY_RECAP_HOUR = 10;

/**
 * How long a December 24 review stays shippable. Thirty-six hours covers the
 * whole day and the following night, so an outage on the 24th is caught up
 * without emailing a stale review in January.
 */
export const YEARLY_RECAP_CATCH_UP_MS = 36 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

const PERIOD_FORMATTER = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
});

const MONTH_FORMATTER = new Intl.DateTimeFormat("en-US", {
  month: "long",
});

const WEEKDAY_FORMATTER = new Intl.DateTimeFormat("en-US", {
  weekday: "long",
});

/** The window a review covers: January 1 through the December 24 send instant. */
export type YearlyRecapSchedule = {
  /** Epoch ms of the December 24 send instant. */
  sendAt: number;
  /** Epoch ms of January 1 00:00 local for the covered year. */
  sinceMs: number;
  /** Epoch ms of the window end; equal to `sendAt`. */
  untilMs: number;
  /** Calendar year covered, for example 2026. */
  year: number;
  /** Stable id of the year, used to make a send idempotent. */
  key: string;
};

/**
 * Most recent December 24 10:00 at or before `now`, and that calendar year.
 *
 * Between January and November the returned instant belongs to the previous
 * year, so `isYearlyRecapDue` is false and nothing is delivered until the next
 * December 24. Calendar arithmetic uses local dates, so a timezone change keeps
 * the same local hour.
 */
export function yearlyRecapSchedule(now: number): YearlyRecapSchedule {
  const date = new Date(now);
  let year = date.getFullYear();
  const build = (value: number) =>
    new Date(
      value,
      YEARLY_RECAP_MONTH,
      YEARLY_RECAP_DAY,
      YEARLY_RECAP_HOUR,
      0,
      0,
      0,
    );
  let sendAt = build(year);
  if (sendAt.getTime() > now) {
    year -= 1;
    sendAt = build(year);
  }
  return {
    sendAt: sendAt.getTime(),
    sinceMs: new Date(year, 0, 1, 0, 0, 0, 0).getTime(),
    untilMs: sendAt.getTime(),
    year,
    key: String(year),
  };
}

/** Whether the review for `schedule` may still be delivered at `now`. */
export function isYearlyRecapDue(
  schedule: YearlyRecapSchedule,
  now: number,
): boolean {
  const age = now - schedule.sendAt;
  return age >= 0 && age <= YEARLY_RECAP_CATCH_UP_MS;
}

export function yearlyRecapPeriodLabel(
  schedule: YearlyRecapSchedule,
): string {
  return `${PERIOD_FORMATTER.format(new Date(schedule.sinceMs))} – ${PERIOD_FORMATTER.format(new Date(schedule.untilMs))}, ${schedule.year}`;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

/** Local calendar day as a day number, so consecutive days are `+1`. */
function dayNumber(at: number): number {
  const date = new Date(at);
  return Math.floor(
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS,
  );
}

/** The numbers shown in the annual email, derived once from the analytics report. */
export type YearlyRecapStats = {
  requests: number;
  successRate: number;
  activeDays: number;
  tokensInput: number;
  tokensOutput: number;
  tokensTotal: number;
  costUsd: number;
  avgLatencyMs: number;
  topModel?: string;
  topModelRequests?: number;
  modelsUsed?: number;
  busiestMonth?: string;
  busiestMonthRequests?: number;
  favoriteWeekday?: string;
  favoriteWeekdayRequests?: number;
  longestStreakDays?: number;
};

type Bucket = { requests: number; label: string };

/**
 * Map one yearly `stats` analytics report to the review numbers.
 *
 * The weekly mapper already owns the shared totals, so this only derives the
 * year-specific shape: months, weekday habits, distinct models and the longest
 * run of consecutive active days. A member with no request yields `undefined`,
 * which is how the run decides not to email.
 */
export function yearlyRecapStatsFromAnalytics(
  report: unknown,
): YearlyRecapStats | undefined {
  const base = digestStatsFromAnalytics(report);
  if (!base) return undefined;

  const stats = (report as { stats?: unknown } | null)?.stats as
    | { models?: unknown; timeseries?: unknown }
    | undefined;

  let modelsUsed = 0;
  const models = Array.isArray(stats?.models) ? stats.models : [];
  for (const entry of models) {
    const model = (entry as { model?: unknown })?.model;
    if (typeof model !== "string" || !model.trim()) continue;
    if (count((entry as { count?: unknown })?.count) > 0) modelsUsed += 1;
  }

  const days = new Set<number>();
  const months = new Map<string, Bucket>();
  const weekdays = new Map<number, Bucket>();
  const timeseries = Array.isArray(stats?.timeseries) ? stats.timeseries : [];
  for (const entry of timeseries) {
    const at = (entry as { at?: unknown })?.at;
    const used = count((entry as { requests?: unknown })?.requests);
    if (typeof at !== "number" || !Number.isFinite(at) || used <= 0) continue;
    const date = new Date(at);
    days.add(dayNumber(at));

    const monthKey = `${date.getFullYear()}-${date.getMonth()}`;
    const month = months.get(monthKey);
    if (month) month.requests += used;
    else {
      months.set(monthKey, {
        requests: used,
        label: MONTH_FORMATTER.format(date),
      });
    }

    const weekday = date.getDay();
    const week = weekdays.get(weekday);
    if (week) week.requests += used;
    else {
      weekdays.set(weekday, {
        requests: used,
        label: WEEKDAY_FORMATTER.format(date),
      });
    }
  }

  let longestStreakDays = 0;
  let run = 0;
  let previous: number | undefined;
  for (const day of [...days].sort((a, b) => a - b)) {
    run = previous !== undefined && day === previous + 1 ? run + 1 : 1;
    previous = day;
    if (run > longestStreakDays) longestStreakDays = run;
  }
  if (!days.size && base.requests > 0) longestStreakDays = 1;

  let busiestMonth: Bucket | undefined;
  for (const month of months.values()) {
    if (!busiestMonth || month.requests > busiestMonth.requests) {
      busiestMonth = month;
    }
  }
  let favoriteWeekday: Bucket | undefined;
  for (const week of weekdays.values()) {
    if (!favoriteWeekday || week.requests > favoriteWeekday.requests) {
      favoriteWeekday = week;
    }
  }

  return {
    requests: base.requests,
    successRate: base.successRate,
    activeDays: base.activeDays,
    tokensInput: base.tokensInput,
    tokensOutput: base.tokensOutput,
    tokensTotal: base.tokensTotal,
    costUsd: base.costUsd,
    avgLatencyMs: base.avgLatencyMs,
    ...(base.topModel ? { topModel: base.topModel } : {}),
    ...(base.topModelRequests ? { topModelRequests: base.topModelRequests } : {}),
    ...(modelsUsed ? { modelsUsed } : {}),
    ...(busiestMonth
      ? {
          busiestMonth: busiestMonth.label,
          busiestMonthRequests: busiestMonth.requests,
        }
      : {}),
    ...(favoriteWeekday
      ? {
          favoriteWeekday: favoriteWeekday.label,
          favoriteWeekdayRequests: favoriteWeekday.requests,
        }
      : {}),
    ...(longestStreakDays ? { longestStreakDays } : {}),
  };
}

export type YearlyRecapStore = WeeklyDigestStore;

/** Resolve one member's analytics report for the covered year. */
export type YearlyRecapReport = WeeklyDigestReport;

export type YearlyRecapSender = WeeklyDigestSender;

export type YearlyRecapRunResult = {
  year: string;
  scanned: number;
  sent: Array<{ userId: string }>;
  /** Members with no request in the year; they receive nothing. */
  withoutUsage: number;
  failed: Array<{ userId: string; error?: string }>;
  /**
   * Set when mail delivery is disabled or incomplete for this run, or when the
   * send instant is outside the catch-up window.
   */
  skipped?: "not_configured" | "not_due";
};

export type RunYearlyRecapOptions = {
  store: YearlyRecapStore;
  report: YearlyRecapReport;
  send: YearlyRecapSender;
  /** Milliseconds since the epoch; injectable for tests. */
  now?: number;
  /** Pre-computed schedule, mostly for tests and retries. */
  schedule?: YearlyRecapSchedule;
  /** Dashboard origin; defaults to the public cloud URL. */
  appUrl?: string;
  /** Checked once per run so a disabled relay writes no skipped entries. */
  mailReady?: () => Promise<boolean>;
  logger?: { warn(message: string): void };
};

function stateFor(user: User): UserWeeklyDigestEmails {
  return user.weeklyEmails ?? {};
}

/**
 * Email the annual review to every member who used the API during the year.
 *
 * Idempotent per year: `weeklyEmails.lastYearSentFor` is written only after the
 * transport reports `sent`. The weekly unsubscribe token and preference are
 * shared with the weekly recap, so one footer link and one switch govern both
 * messages.
 */
export async function runYearlyRecap(
  options: RunYearlyRecapOptions,
): Promise<YearlyRecapRunResult> {
  const now = options.now ?? Date.now();
  const schedule = options.schedule ?? yearlyRecapSchedule(now);
  const result: YearlyRecapRunResult = {
    year: schedule.key,
    scanned: 0,
    sent: [],
    withoutUsage: 0,
    failed: [],
  };
  if (!isYearlyRecapDue(schedule, now)) {
    return { ...result, skipped: "not_due" };
  }
  const users = await options.store.listUsers();
  result.scanned = users.length;
  const candidates = users.filter(isDigestCandidate);
  if (candidates.length === 0) return result;

  if (options.mailReady && !(await options.mailReady())) {
    return { ...result, skipped: "not_configured" };
  }

  const cohort: Array<{
    user: User;
    stats: YearlyRecapStats;
  }> = [];
  const pending: Array<{
    user: User;
    stats: YearlyRecapStats;
  }> = [];

  for (const user of candidates) {
    // Members already served on an earlier tick still belong to the cohort:
    // otherwise a retry after a failed delivery would shrink every remaining
    // recipient's ranking.
    const alreadySent = stateFor(user).lastYearSentFor === schedule.key;

    let stats: YearlyRecapStats | undefined;
    try {
      stats = yearlyRecapStatsFromAnalytics(
        await options.report({
          userId: user.id,
          sinceMs: schedule.sinceMs,
          untilMs: schedule.untilMs,
        }),
      );
    } catch (error) {
      options.logger?.warn(
        `yearly recap: usage report failed for ${user.id}: ${errorText(error)}`,
      );
      // A member already served must not fail the whole run again.
      if (!alreadySent) {
        result.failed.push({ userId: user.id, error: errorText(error) });
      }
      continue;
    }
    if (!stats) {
      if (!alreadySent) result.withoutUsage += 1;
      continue;
    }

    const entry = { user, stats };
    cohort.push(entry);
    if (!alreadySent) pending.push(entry);
  }

  if (pending.length === 0) return result;

  // Only the recipient's own position and the cohort size reach the template.
  const ranks = tokenRanks(
    cohort.map(
      (entry): DigestTokenEntry => ({
        userId: entry.user.id,
        tokensTotal: entry.stats.tokensTotal,
      }),
    ),
  );

  for (const { user, stats } of pending) {
    let state = stateFor(user);
    let token = state.token;
    if (!token) {
      token = randomBytes(32).toString("base64url");
      state = { ...state, token };
      try {
        await options.store.patchUser(user.id, { weeklyEmails: state });
      } catch (error) {
        result.failed.push({ userId: user.id, error: errorText(error) });
        options.logger?.warn(
          `yearly recap: could not store the unsubscribe token for ${user.id}: ${errorText(error)}`,
        );
        continue;
      }
    }

    const links = weeklyDigestLinks(options.appUrl, token);
    const rank = ranks.get(user.id);
    const event: NotificationEvent = {
      type: "yearly_recap",
      data: {
        ...stats,
        year: schedule.year,
        periodLabel: yearlyRecapPeriodLabel(schedule),
        ctaUrl: links.activityUrl,
        unsubscribeUrl: links.unsubscribeUrl,
        ...(rank ? { tokensRank: rank } : {}),
      },
    };

    let outcome: NotificationResult;
    try {
      outcome = await options.send({ ...user, weeklyEmails: state }, event);
    } catch (error) {
      result.failed.push({ userId: user.id, error: errorText(error) });
      options.logger?.warn(
        `yearly recap: email failed for ${user.id}: ${errorText(error)}`,
      );
      continue;
    }
    if (outcome.status !== "sent") {
      if (outcome.status === "failed") {
        result.failed.push({ userId: user.id, error: outcome.error });
      }
      continue;
    }

    state = { ...state, lastYearSentFor: schedule.key };
    try {
      await options.store.patchUser(user.id, { weeklyEmails: state });
    } catch (error) {
      // The email is already delivered; keep the failure visible so an
      // operator understands why the same year may be attempted again.
      options.logger?.warn(
        `yearly recap: sent for ${user.id} but could not record it: ${errorText(error)}`,
      );
    }
    result.sent.push({ userId: user.id });
  }

  return result;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error ?? ""))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}
