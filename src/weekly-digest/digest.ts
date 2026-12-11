import { randomBytes } from "node:crypto";
import { MULTIVIBE_CLOUD_API_BASE_URL } from "../config.js";
import type {
  NotificationEvent,
  NotificationResult,
  TokenRankSummary,
} from "../notifications/types.js";
import type { User, UserWeeklyDigestEmails } from "../types.js";
import type { WeeklyCarbon } from "./carbon.js";

/**
 * The recap is sent on Sunday at 18:00 in the server's local timezone.
 *
 * The instance keeps its members on one schedule, so the timestamps are read
 * from the process timezone (set `TZ` in the container to match the household)
 * rather than guessed from each member's address.
 */
export const WEEKLY_DIGEST_WEEKDAY = 0;
export const WEEKLY_DIGEST_HOUR = 18;

/**
 * How long a Sunday 18:00 recap stays shippable, so a short outage is caught up
 * but an instance that starts later in the week never emails a stale week.
 *
 * Twelve hours covers Sunday evening and the small hours of Monday. Enabling
 * the feature on a Tuesday, or restarting it mid-week, therefore sends nothing
 * until the next Sunday instead of retroactively emailing the previous week.
 */
export const WEEKLY_DIGEST_CATCH_UP_MS = 12 * 60 * 60 * 1000;

const PERIOD_FORMATTER = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
});

const WEEKDAY_FORMATTER = new Intl.DateTimeFormat("en-US", {
  weekday: "long",
});

/** The window a recap covers: the seven days ending at its send instant. */
export type WeeklyDigestSchedule = {
  /** Epoch ms of the Sunday 18:00 send instant. */
  sendAt: number;
  /** Epoch ms of the window start, exactly seven local days earlier. */
  sinceMs: number;
  /** Epoch ms of the window end; equal to `sendAt`. */
  untilMs: number;
  /** Stable id of the week, used to make a send idempotent. */
  key: string;
};

/**
 * Most recent Sunday 18:00 at or before `now`, and the seven days before it.
 *
 * The function always returns a send instant in the past, so a server that was
 * down during the evening catches up on its next tick instead of losing the
 * week. Calendar arithmetic uses local dates, so a DST change keeps 18:00.
 */
export function weeklyDigestSchedule(now: number): WeeklyDigestSchedule {
  const date = new Date(now);
  const sendAt = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
    WEEKLY_DIGEST_HOUR,
    0,
    0,
    0,
  );
  sendAt.setDate(
    sendAt.getDate() - sendAt.getDay() + WEEKLY_DIGEST_WEEKDAY,
  );
  if (sendAt.getTime() > now) sendAt.setDate(sendAt.getDate() - 7);
  const since = new Date(sendAt);
  since.setDate(since.getDate() - 7);
  return {
    sendAt: sendAt.getTime(),
    sinceMs: since.getTime(),
    untilMs: sendAt.getTime(),
    key: sendAt.toISOString(),
  };
}

/**
 * Whether the recap for `schedule` may still be delivered at `now`.
 *
 * The send instant is in the past by construction; only a recent one is due.
 */
export function isWeeklyDigestDue(
  schedule: WeeklyDigestSchedule,
  now: number,
): boolean {
  const age = now - schedule.sendAt;
  return age >= 0 && age <= WEEKLY_DIGEST_CATCH_UP_MS;
}

export function weeklyDigestPeriodLabel(
  schedule: WeeklyDigestSchedule,
): string {
  return `${PERIOD_FORMATTER.format(new Date(schedule.sinceMs))} – ${PERIOD_FORMATTER.format(new Date(schedule.untilMs))}`;
}

/** Calendar month to date at `at`, used for the monthly token ranking. */
export function monthToDateWindow(at: number): {
  sinceMs: number;
  untilMs: number;
} {
  const date = new Date(at);
  return {
    sinceMs: new Date(
      date.getFullYear(),
      date.getMonth(),
      1,
      0,
      0,
      0,
      0,
    ).getTime(),
    untilMs: at,
  };
}

/**
 * Smallest cohort that can carry a rank.
 *
 * A two-member instance would turn "rank 1 of 2" into a statement about the
 * only other person, so ranks are omitted below this size instead of being
 * merely anonymized.
 */
export const DIGEST_RANK_MIN_PARTICIPANTS = 3;

export type DigestTokenEntry = { userId: string; tokensTotal: number };

/**
 * Rank members by total tokens, anonymously.
 *
 * The result describes the recipient's own position only: callers must never
 * place another member's identity or totals in an email. Members without a
 * positive token count are excluded, because a member who only sent unpriced
 * requests has nothing to rank. Ties share the best rank, and a cohort smaller
 * than `DIGEST_RANK_MIN_PARTICIPANTS` or with a single token value yields no
 * ranks at all: a ranking where everyone is first says nothing.
 */
export function tokenRanks(
  entries: readonly DigestTokenEntry[],
): Map<string, TokenRankSummary> {
  const ranked = entries
    .filter(
      (entry) =>
        Number.isFinite(entry.tokensTotal) && entry.tokensTotal > 0,
    )
    .sort((a, b) => b.tokensTotal - a.tokensTotal);
  const ranks = new Map<string, TokenRankSummary>();
  if (ranked.length < DIGEST_RANK_MIN_PARTICIPANTS) return ranks;
  if (ranked[0].tokensTotal === ranked[ranked.length - 1].tokensTotal) {
    return ranks;
  }

  const participants = ranked.length;
  let index = 0;
  while (index < ranked.length) {
    const total = ranked[index].tokensTotal;
    let end = index;
    while (end + 1 < ranked.length && ranked[end + 1].tokensTotal === total) {
      end += 1;
    }
    // Members strictly behind this group. Tied members are never counted as
    // behind one another, so a partial tie cannot inflate the percentage.
    const behind = participants - (end + 1);
    const summary: TokenRankSummary = {
      rank: index + 1,
      participants,
      aheadPercent: Math.round((behind / participants) * 100),
    };
    for (let tied = index; tied <= end; tied += 1) {
      ranks.set(ranked[tied].userId, summary);
    }
    index = end + 1;
  }
  return ranks;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

function nonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function shortModel(value: string): string {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > 48 ? `${clean.slice(0, 47)}…` : clean;
}

/** The numbers shown in the email, derived once from the analytics report. */
export type WeeklyDigestStats = {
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
  busiestDay?: string;
  busiestDayRequests?: number;
};

function dayKey(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/**
 * Map one `stats` analytics report to the digest numbers.
 *
 * Every field is optional in practice: an instance can run without priced
 * models, without token usage or without a timeseries. A member with no request
 * in the window yields `undefined`, which is how the run decides not to email.
 */
export function digestStatsFromAnalytics(
  report: unknown,
): WeeklyDigestStats | undefined {
  const stats = (report as { stats?: unknown } | null)?.stats as
    | { totals?: unknown; models?: unknown; timeseries?: unknown }
    | undefined;
  const totals = stats?.totals as Record<string, unknown> | undefined;
  if (!totals) return undefined;

  const requests = count(totals.requests);
  if (requests <= 0) return undefined;

  const errors = Math.min(requests, count(totals.errors));
  const successRate =
    Math.round(((requests - errors) / requests) * 1_000) / 10;
  const tokensInput = count(totals.tokensInput);
  const tokensOutput = count(totals.tokensOutput);
  const tokensTotal = count(totals.tokensTotal) || tokensInput + tokensOutput;

  let topModel: string | undefined;
  let topModelRequests: number | undefined;
  const models = Array.isArray(stats?.models) ? stats.models : [];
  for (const entry of models) {
    const model = (entry as { model?: unknown })?.model;
    const used = count((entry as { count?: unknown })?.count);
    if (typeof model !== "string" || !model.trim() || used <= 0) continue;
    if (topModelRequests === undefined || used > topModelRequests) {
      topModel = shortModel(model);
      topModelRequests = used;
    }
  }

  const days = new Map<string, { requests: number; label: string }>();
  const timeseries = Array.isArray(stats?.timeseries) ? stats.timeseries : [];
  for (const entry of timeseries) {
    const bucket = entry as { at?: unknown; requests?: unknown };
    const at = bucket?.at;
    const used = count(bucket?.requests);
    if (typeof at !== "number" || !Number.isFinite(at) || used <= 0) continue;
    const key = dayKey(at);
    const current = days.get(key);
    if (current) current.requests += used;
    else days.set(key, { requests: used, label: WEEKDAY_FORMATTER.format(new Date(at)) });
  }
  let activeDays = days.size;
  let busiest: { requests: number; label: string } | undefined;
  for (const day of days.values()) {
    if (!busiest || day.requests > busiest.requests) busiest = day;
  }
  if (!timeseries.length) activeDays = 1;

  return {
    requests,
    successRate,
    activeDays,
    tokensInput,
    tokensOutput,
    tokensTotal,
    costUsd: Math.round(nonNegative(totals.costUsd) * 100) / 100,
    avgLatencyMs: Math.round(nonNegative(totals.latencyAvgMs)),
    ...(topModel ? { topModel } : {}),
    ...(topModelRequests ? { topModelRequests } : {}),
    ...(busiest ? { busiestDay: busiest.label } : {}),
    ...(busiest ? { busiestDayRequests: busiest.requests } : {}),
  };
}

export type WeeklyDigestLinks = {
  appUrl: string;
  activityUrl: string;
  unsubscribeUrl: string;
};

function baseUrl(value: string | undefined): string {
  const candidate = (value ?? MULTIVIBE_CLOUD_API_BASE_URL).trim();
  return (candidate || MULTIVIBE_CLOUD_API_BASE_URL).replace(/\/+$/, "");
}

export function weeklyDigestLinks(
  appUrl: string | undefined,
  token: string,
): WeeklyDigestLinks {
  const base = baseUrl(appUrl);
  return {
    appUrl: base,
    activityUrl: `${base}/?tab=tracing`,
    unsubscribeUrl: `${base}/unsubscribe/weekly?token=${encodeURIComponent(token)}`,
  };
}

export type WeeklyDigestStore = {
  listUsers(): Promise<User[]>;
  patchUser(id: string, patch: Partial<User>): Promise<User | null>;
};

/** Resolve one member's analytics report for the covered window. */
export type WeeklyDigestReport = (input: {
  userId: string;
  sinceMs: number;
  untilMs: number;
}) => Promise<unknown>;

export type WeeklyDigestSender = (
  user: User,
  event: NotificationEvent,
) => Promise<NotificationResult>;

export type WeeklyDigestRunResult = {
  period: string;
  scanned: number;
  sent: Array<{ userId: string }>;
  /** Members with no request in the window; they receive nothing. */
  withoutUsage: number;
  failed: Array<{ userId: string; error?: string }>;
  /**
   * Set when mail delivery is disabled or incomplete for this run, or when the
   * send instant is outside the catch-up window.
   */
  skipped?: "not_configured" | "not_due";
};

export type RunWeeklyDigestOptions = {
  store: WeeklyDigestStore;
  report: WeeklyDigestReport;
  /**
   * Optional month-to-date report used for the server-side monthly token rank.
   * When it is missing, the email simply carries no monthly rank.
   */
  monthlyReport?: WeeklyDigestReport;
  send: WeeklyDigestSender;
  /** Milliseconds since the epoch; injectable for tests. */
  now?: number;
  /** Pre-computed schedule, mostly for tests and retries. */
  schedule?: WeeklyDigestSchedule;
  /** Dashboard origin; defaults to the public cloud URL. */
  appUrl?: string;
  /** Checked once per run so a disabled relay writes no skipped entries. */
  mailReady?: () => Promise<boolean>;
  /**
   * Optional carbon footprint of one member for the covered window. When it
   * returns nothing (no runtime configured, no saved grid snapshot) the email
   * simply carries no carbon block.
   */
  carbon?: { forUser(userId: string): Promise<WeeklyCarbon | undefined> };
  logger?: { warn(message: string): void };
};

function stateFor(user: User): UserWeeklyDigestEmails {
  return user.weeklyEmails ?? {};
}

export function isDigestCandidate(user: User): boolean {
  return (
    user.role === "member" &&
    user.status === "active" &&
    Boolean(user.email) &&
    // The master switch mutes every optional list at once; the service refuses
    // the send too, but a muted member is not worth ranking or writing a token for.
    !user.emailPreferences?.optedOutAt &&
    !stateFor(user).optedOutAt
  );
}

/**
 * Email the weekly recap to every member who used the API during the window.
 *
 * Reports run first so the anonymous token ranks see the whole cohort, then the
 * emails are rendered. Only the recipient's own rank and the cohort size are
 * placed in a message; no other member's identity or usage is ever available to
 * the template.
 *
 * Idempotent per week: `weeklyEmails.lastSentFor` is written only after the
 * transport reports `sent`, so a failed delivery is retried on the next
 * scheduler tick while members already served are skipped. The unsubscribe
 * token is persisted before the first send, so the footer link works as soon
 * as the message arrives.
 *
 * A send instant older than `WEEKLY_DIGEST_CATCH_UP_MS` is not delivered: a
 * missed Sunday evening is caught up, but starting the feature mid-week never
 * emails the previous week.
 */
export async function runWeeklyDigest(
  options: RunWeeklyDigestOptions,
): Promise<WeeklyDigestRunResult> {
  const now = options.now ?? Date.now();
  const schedule = options.schedule ?? weeklyDigestSchedule(now);
  const result: WeeklyDigestRunResult = {
    period: schedule.key,
    scanned: 0,
    sent: [],
    withoutUsage: 0,
    failed: [],
  };
  if (!isWeeklyDigestDue(schedule, now)) {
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
    stats: WeeklyDigestStats;
    carbon?: WeeklyCarbon;
  }> = [];
  const pending: Array<{
    user: User;
    stats: WeeklyDigestStats;
    carbon?: WeeklyCarbon;
  }> = [];

  for (const user of candidates) {
    // Members already served on an earlier tick still belong to the cohort:
    // otherwise a retry would silently change every recipient's rank.
    const alreadySent = stateFor(user).lastSentFor === schedule.key;

    let stats: WeeklyDigestStats | undefined;
    try {
      stats = digestStatsFromAnalytics(
        await options.report({
          userId: user.id,
          sinceMs: schedule.sinceMs,
          untilMs: schedule.untilMs,
        }),
      );
    } catch (error) {
      options.logger?.warn(
        `weekly digest: usage report failed for ${user.id}: ${errorText(error)}`,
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

    // The carbon block is an extra: a failed footprint must never withhold
    // the recap itself.
    let carbon: WeeklyCarbon | undefined;
    if (options.carbon) {
      try {
        carbon = await options.carbon.forUser(user.id);
      } catch (error) {
        options.logger?.warn(
          `weekly digest: carbon footprint failed for ${user.id}: ${errorText(error)}`,
        );
      }
    }
    const entry = { user, stats, ...(carbon ? { carbon } : {}) };
    cohort.push(entry);
    if (!alreadySent) pending.push(entry);
  }

  if (pending.length === 0) return result;

  // Ranks need the whole cohort before one email is rendered, so the reports
  // run first and the sends follow. Only the recipient's own position and the
  // cohort size reach the template; another member's identity or totals never
  // leave the server.
  const weeklyRanks = tokenRanks(
    cohort.map((entry) => ({
      userId: entry.user.id,
      tokensTotal: entry.stats.tokensTotal,
    })),
  );
  let monthlyRanks: Map<string, TokenRankSummary> | undefined;
  if (options.monthlyReport) {
    // The monthly cohort is every recap candidate, not only this week's
    // recipients, so a member active earlier in the month still counts. The
    // window ends at the recap instant even when delivery is caught up later,
    // which keeps the numbers consistent with the week they describe.
    const month = monthToDateWindow(schedule.untilMs);
    const monthlyTotals: DigestTokenEntry[] = [];
    for (const user of candidates) {
      try {
        const monthlyStats = digestStatsFromAnalytics(
          await options.monthlyReport({
            userId: user.id,
            sinceMs: month.sinceMs,
            untilMs: month.untilMs,
          }),
        );
        monthlyTotals.push({
          userId: user.id,
          tokensTotal: monthlyStats?.tokensTotal ?? 0,
        });
      } catch (error) {
        // The monthly rank is decorative: an unavailable extra report must
        // never withhold the weekly recap itself.
        options.logger?.warn(
          `weekly digest: monthly report failed for ${user.id}: ${errorText(error)}`,
        );
        monthlyTotals.push({ userId: user.id, tokensTotal: 0 });
      }
    }
    monthlyRanks = tokenRanks(monthlyTotals);
    if (monthlyRanks.size === 0) monthlyRanks = undefined;
  }

  for (const { user, stats, carbon } of pending) {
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
          `weekly digest: could not store the unsubscribe token for ${user.id}: ${errorText(error)}`,
        );
        continue;
      }
    }

    const links = weeklyDigestLinks(options.appUrl, token);
    const weekRank = weeklyRanks.get(user.id);
    const monthRank = monthlyRanks?.get(user.id);
    const event: NotificationEvent = {
      type: "weekly_digest",
      data: {
        ...stats,
        periodLabel: weeklyDigestPeriodLabel(schedule),
        ctaUrl: links.activityUrl,
        unsubscribeUrl: links.unsubscribeUrl,
        ...(weekRank ? { tokensRankWeek: weekRank } : {}),
        ...(monthRank ? { tokensRankMonth: monthRank } : {}),
        ...(carbon ? { carbon } : {}),
      },
    };

    let outcome: NotificationResult;
    try {
      outcome = await options.send({ ...user, weeklyEmails: state }, event);
    } catch (error) {
      result.failed.push({ userId: user.id, error: errorText(error) });
      options.logger?.warn(
        `weekly digest: email failed for ${user.id}: ${errorText(error)}`,
      );
      continue;
    }
    if (outcome.status !== "sent") {
      if (outcome.status === "failed") {
        result.failed.push({ userId: user.id, error: outcome.error });
      }
      continue;
    }

    state = { ...state, lastSentFor: schedule.key };
    try {
      await options.store.patchUser(user.id, { weeklyEmails: state });
    } catch (error) {
      // The email is already delivered; keep the failure visible so an
      // operator understands why the same week may be attempted again.
      options.logger?.warn(
        `weekly digest: sent for ${user.id} but could not record it: ${errorText(error)}`,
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
