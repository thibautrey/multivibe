import { randomBytes } from "node:crypto";
import { MULTIVIBE_CLOUD_API_BASE_URL } from "../config.js";
import type {
  NotificationEvent,
  NotificationResult,
} from "../notifications/types.js";
import type {
  SubscriptionPlan,
  User,
  UserSubscriptionOffers,
} from "../types.js";

/**
 * Monthly promotional offer for members who still pay as they go.
 *
 * The email is only sent when the administrator has published at least one
 * enabled subscription plan with a price *and* the member's own pay-as-you-go
 * spend over the covered window is above that price. It therefore never
 * invents a saving: the numbers come from the same user-scoped analytics report
 * as the usage recap, and a member with no positive spend receives nothing.
 *
 * To stay occasional rather than spammy, a member receives at most one offer
 * per calendar month: it goes out on the **first Monday of the month at 09:00**
 * in the server's local timezone, so the member starts the week with a concrete
 * saving. The send instant is deliberately away from the Sunday 18:00 weekly
 * recap: a member active on both channels receives the recap the evening
 * before, then the offer on Monday morning.
 */
export const SUBSCRIPTION_NUDGE_WEEKDAY = 1;
export const SUBSCRIPTION_NUDGE_HOUR = 9;

/**
 * How long a first-Monday 09:00 offer stays shippable after a short outage.
 * Like the usage recap, an instance enabled or restarted later in the month
 * sends nothing until the next first Monday instead of emailing a stale offer.
 */
export const SUBSCRIPTION_NUDGE_CATCH_UP_MS = 12 * 60 * 60 * 1000;

/** The offer compares a plan's monthly price with four weeks of usage. */
export const SUBSCRIPTION_NUDGE_WINDOW_DAYS = 28;

/**
 * Smallest saving worth an email. A few cents would read like a rounding
 * artifact and would train members to ignore the message.
 */
export const SUBSCRIPTION_NUDGE_MIN_SAVINGS_USD = 1;

const PERIOD_FORMATTER = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
});

/** The window an offer covers: the 28 days ending at its send instant. */
export type SubscriptionNudgeSchedule = {
  /** Epoch ms of the first Monday 09:00 send instant of the month. */
  sendAt: number;
  /** Epoch ms of the window start, 28 local days earlier. */
  sinceMs: number;
  /** Epoch ms of the window end; equal to `sendAt`. */
  untilMs: number;
  /** Stable id of the month, used to make a send idempotent. */
  key: string;
};

/** Epoch ms of the first Monday of `month` at the offer hour. */
function firstMondayAt(year: number, month: number): number {
  const first = new Date(year, month, 1, SUBSCRIPTION_NUDGE_HOUR, 0, 0, 0);
  // getDay(): Sunday 0 … Saturday 6.
  const offset =
    (7 - first.getDay() + SUBSCRIPTION_NUDGE_WEEKDAY) % 7;
  first.setDate(1 + offset);
  return first.getTime();
}

/**
 * First Monday 09:00 of the current month, or of the previous month when that
 * instant is still ahead, and the 28 days before it.
 *
 * The send instant is always in the past, so a server that was down during the
 * morning catches up on its next tick instead of losing the month. Calendar
 * arithmetic keeps 09:00 across a DST change, and a calendar-month key means a
 * member is never emailed twice in the same month.
 */
export function subscriptionNudgeSchedule(
  now: number,
): SubscriptionNudgeSchedule {
  const date = new Date(now);
  let sendAt = firstMondayAt(date.getFullYear(), date.getMonth());
  if (sendAt > now) {
    sendAt = firstMondayAt(date.getFullYear(), date.getMonth() - 1);
  }
  const since = new Date(sendAt);
  since.setDate(since.getDate() - SUBSCRIPTION_NUDGE_WINDOW_DAYS);
  return {
    sendAt,
    sinceMs: since.getTime(),
    untilMs: sendAt,
    key: new Date(sendAt).toISOString(),
  };
}

/** Whether the offer for `schedule` may still be delivered at `now`. */
export function isSubscriptionNudgeDue(
  schedule: SubscriptionNudgeSchedule,
  now: number,
): boolean {
  const age = now - schedule.sendAt;
  return age >= 0 && age <= SUBSCRIPTION_NUDGE_CATCH_UP_MS;
}

export function subscriptionNudgePeriodLabel(
  schedule: SubscriptionNudgeSchedule,
): string {
  return `${PERIOD_FORMATTER.format(new Date(schedule.sinceMs))} – ${PERIOD_FORMATTER.format(new Date(schedule.untilMs))}`;
}

/**
 * One plan an offer can recommend.
 *
 * The `monthly*` fields are the plan's weekly caps scaled to the four-week
 * window, when the administrator set them. A plan whose cap is below the
 * member's observed usage cannot honestly promise the same usage, so it is
 * never recommended for that member.
 */
export type NudgePlan = {
  id: string;
  name: string;
  priceUsd: number;
  monthlyCreditUsd?: number;
  monthlyTokensCap?: number;
  monthlyRequestsCap?: number;
};

function monthlyCap(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value * (SUBSCRIPTION_NUDGE_WINDOW_DAYS / 7))
    : undefined;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function finiteNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

/**
 * Enabled plans that carry a price, cheapest first.
 *
 * Plans are ordered by price because the offer recommends the cheapest plan
 * that still covers the member's spend: that is the largest honest saving.
 */
export function eligibleNudgePlans(
  plans: readonly SubscriptionPlan[] | undefined,
): NudgePlan[] {
  const eligible: NudgePlan[] = [];
  for (const plan of plans ?? []) {
    if (plan.enabled === false) continue;
    const price = Number(plan.priceUsd);
    if (!plan.name.trim() || !Number.isFinite(price) || price <= 0) continue;
    const monthlyCreditUsd = monthlyCap(plan.week?.creditUsd);
    const monthlyTokensCap = monthlyCap(plan.week?.maxTokens);
    const monthlyRequestsCap = monthlyCap(plan.week?.maxRequests);
    eligible.push({
      id: plan.id,
      name: plan.name,
      priceUsd: round2(price),
      ...(monthlyCreditUsd !== undefined ? { monthlyCreditUsd } : {}),
      ...(monthlyTokensCap !== undefined ? { monthlyTokensCap } : {}),
      ...(monthlyRequestsCap !== undefined ? { monthlyRequestsCap } : {}),
    });
  }
  return eligible.sort((a, b) => a.priceUsd - b.priceUsd);
}

export type NudgeOffer = {
  plan: NudgePlan;
  /** Four-week spend minus the plan's monthly price, in USD. */
  savingsUsd: number;
};

/**
 * The cheapest plan that saves at least `minSavings` and can carry the
 * observed usage.
 *
 * A plan's weekly spend, token and request caps are scaled to four weeks and
 * must cover what the member actually used; otherwise they could not reproduce
 * the same usage under that plan and the saving would be misleading.
 */
export function chooseNudgeOffer(
  plans: readonly NudgePlan[],
  usage: Pick<NudgeStats, "costUsd" | "tokensTotal" | "requests">,
  minSavings = SUBSCRIPTION_NUDGE_MIN_SAVINGS_USD,
): NudgeOffer | undefined {
  const cost = round2(finiteNonNegative(usage.costUsd));
  if (cost <= 0) return undefined;
  const tokens = Math.round(finiteNonNegative(usage.tokensTotal));
  const requests = Math.round(finiteNonNegative(usage.requests));
  for (const plan of plans) {
    const savings = round2(cost - plan.priceUsd);
    if (savings < minSavings) continue;
    if (plan.monthlyCreditUsd !== undefined && plan.monthlyCreditUsd < cost) {
      continue;
    }
    if (
      plan.monthlyTokensCap !== undefined &&
      plan.monthlyTokensCap < tokens
    ) {
      continue;
    }
    if (
      plan.monthlyRequestsCap !== undefined &&
      plan.monthlyRequestsCap < requests
    ) {
      continue;
    }
    return { plan, savingsUsd: savings };
  }
  return undefined;
}

/** The numbers taken from one `stats` analytics report for the offer. */
export type NudgeStats = {
  requests: number;
  tokensTotal: number;
  costUsd: number;
};

/**
 * Map one `stats` analytics report to the offer numbers.
 *
 * A member with no request or no recorded cost in the window yields
 * `undefined`: without a spend there is nothing to compare a price with.
 */
export function nudgeStatsFromAnalytics(report: unknown): NudgeStats | undefined {
  const totals = (report as { stats?: { totals?: unknown } } | null)?.stats
    ?.totals as Record<string, unknown> | undefined;
  if (!totals) return undefined;
  const requests = Math.round(finiteNonNegative(totals.requests));
  const costUsd = round2(finiteNonNegative(totals.costUsd));
  if (requests <= 0 || costUsd <= 0) return undefined;
  const tokensInput = Math.round(finiteNonNegative(totals.tokensInput));
  const tokensOutput = Math.round(finiteNonNegative(totals.tokensOutput));
  const tokensTotal =
    Math.round(finiteNonNegative(totals.tokensTotal)) ||
    tokensInput + tokensOutput;
  return { requests, tokensTotal, costUsd };
}

export type SubscriptionNudgeLinks = {
  appUrl: string;
  plansUrl: string;
  unsubscribeUrl: string;
};

function baseUrl(value: string | undefined): string {
  const candidate = (value ?? MULTIVIBE_CLOUD_API_BASE_URL).trim();
  return (candidate || MULTIVIBE_CLOUD_API_BASE_URL).replace(/\/+$/, "");
}

export function subscriptionNudgeLinks(
  appUrl: string | undefined,
  token: string,
): SubscriptionNudgeLinks {
  const base = baseUrl(appUrl);
  return {
    appUrl: base,
    plansUrl: `${base}/?tab=pricing`,
    unsubscribeUrl: `${base}/unsubscribe/subscription-offers?token=${encodeURIComponent(token)}`,
  };
}

export type SubscriptionNudgeStore = {
  listUsers(): Promise<User[]>;
  patchUser(id: string, patch: Partial<User>): Promise<User | null>;
  getSettings(): Promise<{ subscriptionPlans?: SubscriptionPlan[] }>;
};

export type SubscriptionNudgeReport = (input: {
  userId: string;
  sinceMs: number;
  untilMs: number;
}) => Promise<unknown>;

export type SubscriptionNudgeSender = (
  user: User,
  event: NotificationEvent,
) => Promise<NotificationResult>;

export type SubscriptionNudgeRunResult = {
  period: string;
  scanned: number;
  sent: Array<{ userId: string; planId: string; savingsUsd: number }>;
  /** Members with no positive spend in the window; they receive nothing. */
  withoutUsage: number;
  /** Members whose spend did not beat any published plan price. */
  withoutOffer: number;
  failed: Array<{ userId: string; error?: string }>;
  /**
   * `no_plans` leaves the period open so an administrator who publishes a plan
   * later in the day is picked up by the next tick.
   */
  skipped?: "not_due" | "not_configured" | "no_plans";
};

export type RunSubscriptionNudgeOptions = {
  store: SubscriptionNudgeStore;
  report: SubscriptionNudgeReport;
  send: SubscriptionNudgeSender;
  /** Milliseconds since the epoch; injectable for tests. */
  now?: number;
  /** Pre-computed schedule, mostly for tests and retries. */
  schedule?: SubscriptionNudgeSchedule;
  /** Dashboard origin; defaults to the public cloud URL. */
  appUrl?: string;
  /** Checked once per run so a disabled relay writes no skipped entries. */
  mailReady?: () => Promise<boolean>;
  /** Override the stored plans, mostly for tests. */
  plans?: SubscriptionPlan[];
  logger?: { warn(message: string): void };
};

function stateFor(user: User): UserSubscriptionOffers {
  return user.subscriptionOffers ?? {};
}

export function isSubscriptionNudgeCandidate(user: User): boolean {
  return (
    user.role === "member" &&
    user.status === "active" &&
    Boolean(user.email) &&
    user.plan?.mode !== "subscription" &&
    !stateFor(user).optedOutAt
  );
}

/**
 * Email the monthly subscription offer to members still on pay-as-you-go.
 *
 * Idempotent per member and per month: `subscriptionOffers.lastSentFor` is
 * written only after the transport reports `sent`, so a failed delivery is
 * retried on the next tick while members already served are skipped. The
 * unsubscribe token is persisted before the first send so the footer link works
 * as soon as the message arrives.
 */
export async function runSubscriptionNudge(
  options: RunSubscriptionNudgeOptions,
): Promise<SubscriptionNudgeRunResult> {
  const now = options.now ?? Date.now();
  const schedule = options.schedule ?? subscriptionNudgeSchedule(now);
  const result: SubscriptionNudgeRunResult = {
    period: schedule.key,
    scanned: 0,
    sent: [],
    withoutUsage: 0,
    withoutOffer: 0,
    failed: [],
  };
  if (!isSubscriptionNudgeDue(schedule, now)) {
    return { ...result, skipped: "not_due" };
  }

  const plans = eligibleNudgePlans(
    options.plans ?? (await options.store.getSettings()).subscriptionPlans,
  );
  if (plans.length === 0) return { ...result, skipped: "no_plans" };

  const users = await options.store.listUsers();
  result.scanned = users.length;
  const candidates = users.filter(isSubscriptionNudgeCandidate);
  if (candidates.length === 0) return result;

  if (options.mailReady && !(await options.mailReady())) {
    return { ...result, skipped: "not_configured" };
  }

  for (const user of candidates) {
    // A member already served on an earlier tick is skipped for delivery, but
    // the run still reports them in the scanned total.
    if (stateFor(user).lastSentFor === schedule.key) continue;

    let stats: NudgeStats | undefined;
    try {
      stats = nudgeStatsFromAnalytics(
        await options.report({
          userId: user.id,
          sinceMs: schedule.sinceMs,
          untilMs: schedule.untilMs,
        }),
      );
    } catch (error) {
      result.failed.push({ userId: user.id, error: errorText(error) });
      options.logger?.warn(
        `subscription offer: usage report failed for ${user.id}: ${errorText(error)}`,
      );
      continue;
    }
    if (!stats) {
      result.withoutUsage += 1;
      continue;
    }

    const offer = chooseNudgeOffer(plans, stats);
    if (!offer) {
      result.withoutOffer += 1;
      continue;
    }

    let state = stateFor(user);
    let token = state.token;
    if (!token) {
      token = randomBytes(32).toString("base64url");
      state = { ...state, token };
      try {
        await options.store.patchUser(user.id, { subscriptionOffers: state });
      } catch (error) {
        result.failed.push({ userId: user.id, error: errorText(error) });
        options.logger?.warn(
          `subscription offer: could not store the unsubscribe token for ${user.id}: ${errorText(error)}`,
        );
        continue;
      }
    }

    const links = subscriptionNudgeLinks(options.appUrl, token);
    const event: NotificationEvent = {
      type: "subscription_offer",
      data: {
        periodLabel: subscriptionNudgePeriodLabel(schedule),
        windowDays: SUBSCRIPTION_NUDGE_WINDOW_DAYS,
        requests: stats.requests,
        tokensTotal: stats.tokensTotal,
        costUsd: stats.costUsd,
        planName: offer.plan.name,
        planPriceUsd: offer.plan.priceUsd,
        savingsUsd: offer.savingsUsd,
        ctaUrl: links.plansUrl,
        unsubscribeUrl: links.unsubscribeUrl,
      },
    };

    let outcome: NotificationResult;
    try {
      outcome = await options.send({ ...user, subscriptionOffers: state }, event);
    } catch (error) {
      result.failed.push({ userId: user.id, error: errorText(error) });
      options.logger?.warn(
        `subscription offer: email failed for ${user.id}: ${errorText(error)}`,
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
      await options.store.patchUser(user.id, { subscriptionOffers: state });
    } catch (error) {
      // The email is already delivered; keep the failure visible so an
      // operator understands why the same month may be attempted again.
      options.logger?.warn(
        `subscription offer: sent for ${user.id} but could not record it: ${errorText(error)}`,
      );
    }
    result.sent.push({
      userId: user.id,
      planId: offer.plan.id,
      savingsUsd: offer.savingsUsd,
    });
  }

  return result;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error ?? ""))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}
