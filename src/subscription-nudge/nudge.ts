import { randomBytes } from "node:crypto";
import { MULTIVIBE_CLOUD_API_BASE_URL } from "../config.js";
import { isOffPeakIn, offPeakScheduleLabel } from "../off-peak.js";
import type {
  NotificationEvent,
  NotificationPayloads,
  NotificationResult,
} from "../notifications/types.js";
import type {
  ModelBillingRate,
  OffPeakSchedule,
  SubscriptionPlan,
  User,
  UserSubscriptionOffers,
} from "../types.js";

/**
 * Monthly promotional offer for members who still pay as they go.
 *
 * The email is only sent when the administrator has published at least one
 * enabled subscription plan with a price *and* the member's own prepaid
 * pay-as-you-go spend over the covered window is above that price. It therefore
 * never invents a saving: the numbers come from the same user-scoped analytics
 * report as the usage recap, accounts whose usage is free or grant-covered are
 * excluded, and a member with no positive spend receives nothing.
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

/** Caps applied to one rolling plan window. Absent fields are unlimited. */
export type NudgeWindowCaps = {
  creditUsd?: number;
  maxTokens?: number;
  maxRequests?: number;
};

/**
 * One plan an offer can recommend.
 *
 * The caps are the plan's own 5-hour and weekly windows. A plan whose cap is
 * below the member's observed peak in that window cannot honestly promise the
 * same usage, so it is never recommended for that member.
 */
export type NudgePlan = {
  id: string;
  name: string;
  priceUsd: number;
  fiveHour?: NudgeWindowCaps;
  week?: NudgeWindowCaps;
};

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function finiteNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

/** Copy a plan window, keeping only valid caps; an empty window is unlimited. */
function planCaps(input: NudgeWindowCaps | undefined): NudgeWindowCaps | undefined {
  const caps: NudgeWindowCaps = {};
  if (
    typeof input?.creditUsd === "number" &&
    Number.isFinite(input.creditUsd) &&
    input.creditUsd >= 0
  ) {
    caps.creditUsd = input.creditUsd;
  }
  if (
    typeof input?.maxTokens === "number" &&
    Number.isFinite(input.maxTokens) &&
    input.maxTokens >= 0
  ) {
    caps.maxTokens = input.maxTokens;
  }
  if (
    typeof input?.maxRequests === "number" &&
    Number.isFinite(input.maxRequests) &&
    input.maxRequests >= 0
  ) {
    caps.maxRequests = input.maxRequests;
  }
  return Object.keys(caps).length ? caps : undefined;
}

/**
 * Enabled plans that carry a price, cheapest first.
 *
 * Plans are ordered by price because the offer recommends the cheapest plan
 * that still covers the member's usage: that is the largest honest saving.
 */
export function eligibleNudgePlans(
  plans: readonly SubscriptionPlan[] | undefined,
): NudgePlan[] {
  const eligible: NudgePlan[] = [];
  for (const plan of plans ?? []) {
    if (plan.enabled === false) continue;
    const price = Number(plan.priceUsd);
    if (!plan.name.trim() || !Number.isFinite(price) || price <= 0) continue;
    const fiveHour = planCaps(plan.fiveHour);
    const week = planCaps(plan.week);
    eligible.push({
      id: plan.id,
      name: plan.name,
      priceUsd: round2(price),
      ...(fiveHour ? { fiveHour } : {}),
      ...(week ? { week } : {}),
    });
  }
  return eligible.sort((a, b) => a.priceUsd - b.priceUsd);
}

export type NudgeOffer = {
  plan: NudgePlan;
  /** Four-week spend minus the plan's monthly price, in USD. */
  savingsUsd: number;
};

/** Whether one plan window can carry the member's observed peak usage. */
function windowCovers(
  caps: NudgeWindowCaps | undefined,
  peak: UsagePeak,
): boolean {
  if (!caps) return true;
  if (caps.creditUsd !== undefined && caps.creditUsd < peak.costUsd) return false;
  if (caps.maxTokens !== undefined && caps.maxTokens < peak.tokens) return false;
  if (caps.maxRequests !== undefined && caps.maxRequests < peak.requests) {
    return false;
  }
  return true;
}

/**
 * The cheapest plan that saves at least `minSavings` and can carry the
 * observed usage.
 *
 * The plan's 5-hour and weekly caps must cover the member's peak usage in each
 * window and for each dimension, not merely the 28-day average and not just the
 * busiest-spend window: a weekly cap that only covers the average would still
 * block the member the week they used the most. When the analytics report
 * carries no timeseries, the whole window's totals are used as the peak, which
 * is conservative.
 */
export function chooseNudgeOffer(
  plans: readonly NudgePlan[],
  usage: NudgeStats,
  minSavings = SUBSCRIPTION_NUDGE_MIN_SAVINGS_USD,
): NudgeOffer | undefined {
  const cost = round2(finiteNonNegative(usage.costUsd));
  if (cost <= 0) return undefined;
  for (const plan of plans) {
    const savings = round2(cost - plan.priceUsd);
    if (savings < minSavings) continue;
    if (!windowCovers(plan.fiveHour, usage.peakFiveHour)) continue;
    if (!windowCovers(plan.week, usage.peakWeek)) continue;
    return { plan, savingsUsd: savings };
  }
  return undefined;
}

/** The numbers taken from one `stats` analytics report for the offer. */
export type NudgeStats = {
  requests: number;
  tokensTotal: number;
  costUsd: number;
  /** Highest usage in any 5-hour window of the covered period. */
  peakFiveHour: UsagePeak;
  /** Highest usage in any rolling 7-day window of the covered period. */
  peakWeek: UsagePeak;
  /** Per-model recorded spend, used to weight the operator's off-peak rates. */
  models?: Array<{ model: string; costUsd: number }>;
  /** Hourly buckets behind the peaks; absent when the report carried none. */
  hours?: UsageHour[];
};

/** Usage recorded in one rolling window. */
export type UsagePeak = {
  costUsd: number;
  tokens: number;
  requests: number;
};

/** One hourly bucket of recorded usage. */
export type UsageHour = UsagePeak & { at: number };

const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Highest usage of each metric in any rolling window.
 *
 * The three maxima are tracked independently on purpose: the busiest spend
 * window is not necessarily the busiest token or request window, and a plan
 * must cover each dimension on its own worst window.
 */
function peakOver(buckets: readonly UsageHour[], durationMs: number): UsagePeak {
  const best: UsagePeak = { costUsd: 0, tokens: 0, requests: 0 };
  let current: UsagePeak = { costUsd: 0, tokens: 0, requests: 0 };
  let left = 0;
  for (const bucket of buckets) {
    current = {
      costUsd: current.costUsd + bucket.costUsd,
      tokens: current.tokens + bucket.tokens,
      requests: current.requests + bucket.requests,
    };
    while (left < buckets.length && bucket.at - buckets[left].at >= durationMs) {
      const removed = buckets[left];
      current = {
        costUsd: current.costUsd - removed.costUsd,
        tokens: current.tokens - removed.tokens,
        requests: current.requests - removed.requests,
      };
      left += 1;
    }
    best.costUsd = Math.max(best.costUsd, current.costUsd);
    best.tokens = Math.max(best.tokens, current.tokens);
    best.requests = Math.max(best.requests, current.requests);
  }
  return {
    costUsd: round2(Math.max(0, best.costUsd)),
    tokens: Math.round(Math.max(0, best.tokens)),
    requests: Math.round(Math.max(0, best.requests)),
  };
}

/**
 * Map one `stats` analytics report to the offer numbers.
 *
 * A member with no request or no recorded cost in the window yields
 * `undefined`: without a spend there is nothing to compare a price with. The
 * peaks are derived from the hourly timeseries; when it is missing the totals
 * stand in for every window, so a capped plan is never recommended on a guess.
 */
export function nudgeStatsFromAnalytics(report: unknown): NudgeStats | undefined {
  const stats = (report as { stats?: unknown } | null)?.stats as
    | { totals?: unknown; timeseries?: unknown; models?: unknown }
    | undefined;
  const totals = stats?.totals as Record<string, unknown> | undefined;
  if (!totals) return undefined;
  const requests = Math.round(finiteNonNegative(totals.requests));
  const costUsd = round2(finiteNonNegative(totals.costUsd));
  if (requests <= 0 || costUsd <= 0) return undefined;
  const tokensInput = Math.round(finiteNonNegative(totals.tokensInput));
  const tokensOutput = Math.round(finiteNonNegative(totals.tokensOutput));
  const tokensTotal =
    Math.round(finiteNonNegative(totals.tokensTotal)) ||
    tokensInput + tokensOutput;

  const buckets: UsageHour[] = [];
  const timeseries = Array.isArray(stats?.timeseries) ? stats.timeseries : [];
  for (const entry of timeseries) {
    const bucket = entry as {
      at?: unknown;
      costUsd?: unknown;
      tokensTotal?: unknown;
      requests?: unknown;
    };
    const at = bucket.at;
    if (typeof at !== "number" || !Number.isFinite(at)) continue;
    buckets.push({
      at,
      costUsd: finiteNonNegative(bucket.costUsd),
      tokens: Math.round(finiteNonNegative(bucket.tokensTotal)),
      requests: Math.round(finiteNonNegative(bucket.requests)),
    });
  }
  buckets.sort((a, b) => a.at - b.at);

  const totalPeak: UsagePeak = {
    costUsd,
    tokens: tokensTotal,
    requests,
  };
  const models: Array<{ model: string; costUsd: number }> = [];
  const modelRows = Array.isArray(stats?.models) ? stats.models : [];
  for (const entry of modelRows) {
    const row = entry as { model?: unknown; costUsd?: unknown };
    if (typeof row.model !== "string" || !row.model.trim()) continue;
    models.push({
      model: row.model.trim(),
      costUsd: round2(finiteNonNegative(row.costUsd)),
    });
  }
  return {
    requests,
    tokensTotal,
    costUsd,
    peakFiveHour: buckets.length
      ? peakOver(buckets, FIVE_HOUR_MS)
      : totalPeak,
    peakWeek: buckets.length ? peakOver(buckets, WEEK_MS) : totalPeak,
    ...(models.length ? { models } : {}),
    ...(buckets.length ? { hours: buckets } : {}),
  };
}

/**
 * Share of on-peak usage the offer assumes a member can defer.
 *
 * An email cannot promise that someone will work at night, so the off-peak
 * option is sized on a conservative share of the member's on-peak usage (just
 * over a third): interactive work stays where it is and only the part a batch
 * job could move is counted.
 */
export const SUBSCRIPTION_NUDGE_OFF_PEAK_SHIFT_SHARE = 0.35;

/** Longest off-peak run a deferred batch is spread over. */
const MAX_OFF_PEAK_SPREAD_HOURS = 12;

/** Extra calendar beyond the recorded hours, so a late batch finds a window. */
const OFF_PEAK_CALENDAR_MARGIN_MS = 48 * 60 * 60 * 1000;

const HOUR_MS = 60 * 60 * 1000;

/** Hourly off-peak calendar of one offer window. */
export type OffPeakCalendar = {
  /** Epoch ms of the first hour in `offPeak`. */
  startMs: number;
  /** One flag per aligned hour, `true` when the operator prices it off-peak. */
  offPeak: boolean[];
  /** Contiguous off-peak runs, in ascending order. */
  runs: Array<{ start: number; length: number }>;
};

/**
 * Classify each hour of `[sinceMs, untilMs)` against an operator schedule.
 *
 * The nudge must price the projection with the schedule it read from the
 * settings, not with the process-wide active calendar, so it evaluates an
 * explicit schedule here. A disabled or windowless schedule yields `undefined`.
 */
export function offPeakCalendar(
  schedule: OffPeakSchedule | undefined,
  sinceMs: number,
  untilMs: number,
): OffPeakCalendar | undefined {
  if (!schedule?.enabled) return undefined;
  const startMs = Math.ceil(sinceMs / HOUR_MS) * HOUR_MS;
  const count = Math.floor((untilMs - startMs) / HOUR_MS);
  if (!Number.isFinite(count) || count <= 0) return undefined;
  // A caller passing a year-long window must not turn into 8,760 timezone
  // lookups per member; the offer only ever covers four weeks.
  const bounded = Math.min(count, 24 * 45);
  const offPeak: boolean[] = [];
  const runs: Array<{ start: number; length: number }> = [];
  for (let index = 0; index < bounded; index += 1) {
    const flag = isOffPeakIn(schedule, startMs + index * HOUR_MS);
    offPeak.push(flag);
    if (!flag) continue;
    const last = runs[runs.length - 1];
    if (last && last.start + last.length === index) last.length += 1;
    else runs.push({ start: index, length: 1 });
  }
  return runs.length ? { startMs, offPeak, runs } : undefined;
}

const BILLING_VARIANT_SUFFIX =
  /^(?:-(?:\d{4}(?:-\d{2}(?:-\d{2})?)?|latest)|:[a-z0-9][a-z0-9._-]*)$/i;

/**
 * The billed rate that applies to `model`, read from the stored settings.
 *
 * The resolution mirrors the pricing path: an exact id first, then the bare id
 * of a provider-qualified request, then the longest configured prefix followed
 * by a dated or `:variant` suffix. A sibling model never inherits a rate.
 */
export function storedBillingRate(
  model: string,
  rates: Record<string, ModelBillingRate> | undefined,
): ModelBillingRate | undefined {
  if (!rates) return undefined;
  const exact = rates[model];
  if (exact) return exact;
  const slash = model.indexOf("/");
  if (slash !== -1) {
    const bare = rates[model.slice(slash + 1)];
    if (bare) return bare;
  }
  let match: { key: string; rate: ModelBillingRate } | undefined;
  for (const [key, rate] of Object.entries(rates)) {
    if (!model.startsWith(key)) continue;
    if (!BILLING_VARIANT_SUFFIX.test(model.slice(key.length))) continue;
    if (!match || key.length > match.key.length) match = { key, rate };
  }
  return match?.rate;
}

/** Fraction of the billed rate an off-peak request avoids, from 0 to 1. */
function rateDiscount(rate: ModelBillingRate | undefined): number {
  if (!rate?.offPeak) return 0;
  const standard = rate.inputPer1M + rate.outputPer1M;
  if (!(standard > 0)) return 0;
  const discounted = rate.offPeak.inputPer1M + rate.offPeak.outputPer1M;
  return Math.max(0, Math.min(1, 1 - discounted / standard));
}

/**
 * The off-peak discount the member's own model mix actually earns.
 *
 * Each model's recorded spend weights the rate difference its billed entries
 * declare, so a member running a model without an off-peak rate is not credited
 * with a discount they would never see. A missing model breakdown yields zero:
 * without it the projection cannot claim a saving.
 */
export function blendedOffPeakDiscount(
  models: Array<{ model: string; costUsd: number }> | undefined,
  rates: Record<string, ModelBillingRate> | undefined,
): number {
  if (!models?.length || !rates) return 0;
  let weighted = 0;
  let total = 0;
  for (const entry of models) {
    const cost = finiteNonNegative(entry.costUsd);
    if (cost <= 0) continue;
    total += cost;
    weighted += cost * rateDiscount(storedBillingRate(entry.model, rates));
  }
  return total > 0 ? weighted / total : 0;
}

export type OffPeakProjection = {
  /** Human label of the operator's off-peak windows. */
  windowLabel: string;
  /** Fraction of on-peak usage moved into the following off-peak window. */
  share: number;
  /** Blended share of the metered spend an off-peak request avoids. */
  discount: number;
  /** Usage projected after the shift, priced at the off-peak rates. */
  shifted: NudgeStats;
  /** Usage repriced as if every request had run during peak hours. */
  allOnPeak: NudgeStats;
};

/** Peaks and totals of an explicit bucket list. */
function statsFromHours(
  hours: readonly UsageHour[],
  requests: number,
  tokensTotal: number,
  fallbackCostUsd: number,
): NudgeStats {
  const sorted = [...hours].sort((a, b) => a.at - b.at);
  const costUsd = round2(
    sorted.reduce((sum, hour) => sum + hour.costUsd, 0) || fallbackCostUsd,
  );
  return {
    requests,
    tokensTotal,
    costUsd,
    peakFiveHour: peakOver(sorted, FIVE_HOUR_MS),
    peakWeek: peakOver(sorted, WEEK_MS),
  };
}

/** First off-peak run that starts after `index`, wrapping to the first one. */
function nextOffPeakRun(
  runs: readonly { start: number; length: number }[],
  index: number,
): { start: number; length: number } | undefined {
  let low = 0;
  let high = runs.length - 1;
  let found: { start: number; length: number } | undefined;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (runs[middle].start > index) {
      found = runs[middle];
      high = middle - 1;
    } else {
      low = middle + 1;
    }
  }
  return found ?? runs[0];
}

/**
 * Project the member's usage when part of their on-peak work is deferred.
 *
 * Two scenarios come out of one pass:
 *
 * - `allOnPeak` reprices the usage already recorded off-peak at the standard
 *   rate, so a plan sized on it needs no timing discipline at all;
 * - `shifted` keeps the rest of the on-peak usage where it is and moves
 *   `share` of it into the next off-peak window, where the off-peak rates apply.
 *
 * Deferred volume lands in the first off-peak run that starts after its own
 * hour, spread over at most twelve hours of that run, instead of being averaged
 * over four weeks of nights: a heavy week must still fit the plan it unlocks.
 * Nothing is projected when the operator publishes no off-peak rate, because
 * moving work in time would then cost exactly the same.
 */
export function projectOffPeakUsage(
  stats: NudgeStats,
  options: {
    schedule?: OffPeakSchedule;
    modelBilling?: Record<string, ModelBillingRate>;
    share?: number;
    /** Pre-computed calendar, shared across the members of one run. */
    calendar?: OffPeakCalendar;
  } = {},
): OffPeakProjection | undefined {
  const hours = stats.hours;
  if (!hours?.length) return undefined;
  const discount = blendedOffPeakDiscount(stats.models, options.modelBilling);
  if (discount <= 0) return undefined;
  const share = Math.max(
    0,
    Math.min(1, options.share ?? SUBSCRIPTION_NUDGE_OFF_PEAK_SHIFT_SHARE),
  );
  if (share <= 0) return undefined;
  const firstAt = hours[0].at;
  const lastAt = hours[hours.length - 1].at;
  // One run emails many members over the same window: the caller builds the
  // calendar once, and a direct call falls back to the member's own range.
  const calendar =
    options.calendar ??
    offPeakCalendar(
      options.schedule,
      firstAt,
      lastAt + OFF_PEAK_CALENDAR_MARGIN_MS,
    );
  if (!calendar) return undefined;

  const indexOf = (at: number): number =>
    Math.round((at - calendar.startMs) / HOUR_MS);
  const standardScale = 1 - discount;

  const shifted = new Map<number, UsagePeak>();
  const allOnPeak = new Map<number, UsagePeak>();
  const add = (
    target: Map<number, UsagePeak>,
    index: number,
    costUsd: number,
    tokens: number,
    requests: number,
  ): void => {
    if (!Number.isFinite(index)) return;
    const current = target.get(index) ?? { costUsd: 0, tokens: 0, requests: 0 };
    target.set(index, {
      costUsd: current.costUsd + costUsd,
      tokens: current.tokens + tokens,
      requests: current.requests + requests,
    });
  };

  for (const hour of hours) {
    const index = indexOf(hour.at);
    const offPeak = calendar.offPeak[index] === true;
    // A recorded off-peak hour was billed at the discounted rate; the
    // all-on-peak scenario lifts it back to the standard rate.
    add(
      allOnPeak,
      index,
      offPeak ? hour.costUsd / standardScale : hour.costUsd,
      hour.tokens,
      hour.requests,
    );
    if (offPeak) {
      add(shifted, index, hour.costUsd, hour.tokens, hour.requests);
      continue;
    }
    // The part that stays interactive keeps its hour and its rate.
    add(
      shifted,
      index,
      hour.costUsd * (1 - share),
      hour.tokens * (1 - share),
      hour.requests * (1 - share),
    );
    const run = nextOffPeakRun(calendar.runs, index);
    if (!run) continue;
    const span = Math.max(1, Math.min(run.length, MAX_OFF_PEAK_SPREAD_HOURS));
    const moved = {
      costUsd: (hour.costUsd * share * standardScale) / span,
      tokens: (hour.tokens * share) / span,
      requests: (hour.requests * share) / span,
    };
    for (let offset = 0; offset < span; offset += 1) {
      add(shifted, run.start + offset, moved.costUsd, moved.tokens, moved.requests);
    }
  }

  const materialize = (target: Map<number, UsagePeak>): UsageHour[] =>
    [...target.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, peak]) => ({
        at: calendar.startMs + index * HOUR_MS,
        costUsd: peak.costUsd,
        tokens: peak.tokens,
        requests: peak.requests,
      }));

  return {
    windowLabel: offPeakScheduleLabel(options.schedule) || "off-peak hours",
    share,
    discount,
    shifted: statsFromHours(
      materialize(shifted),
      stats.requests,
      stats.tokensTotal,
      stats.costUsd,
    ),
    allOnPeak: statsFromHours(
      materialize(allOnPeak),
      stats.requests,
      stats.tokensTotal,
      stats.costUsd / standardScale,
    ),
  };
}

export type NudgeOffers = {
  /** The recommendation when timing does not change, kept for compatibility. */
  observed?: NudgeOffer;
  /** A cheaper plan unlocked by moving part of the work into off-peak hours. */
  offPeak?: NudgeOffer & {
    sharePercent: number;
    windowLabel: string;
    projectedCostUsd: number;
  };
  /** The plan that carries the same usage entirely during peak hours. */
  allOnPeak?: NudgeOffer & { costUsd: number };
};

/**
 * The two proposals of one offer email.
 *
 * `offPeak` is only kept when it is strictly cheaper than what the member's
 * current habits already buy, so the email never presents a "saving" that comes
 * from a price they can already get. `allOnPeak` is the no-discipline
 * alternative: it is shown when it needs a different plan than the primary one,
 * and it is sized with no required saving, because running everything whenever
 * the member wants is worth a plan that costs more than their metered spend.
 */
export function chooseNudgeOffers(
  plans: readonly NudgePlan[],
  stats: NudgeStats,
  options: {
    schedule?: OffPeakSchedule;
    modelBilling?: Record<string, ModelBillingRate>;
    share?: number;
    minSavings?: number;
    /** Pre-computed calendar, shared across the members of one run. */
    calendar?: OffPeakCalendar;
  } = {},
): NudgeOffers {
  const minSavings = options.minSavings ?? SUBSCRIPTION_NUDGE_MIN_SAVINGS_USD;
  const observed = chooseNudgeOffer(plans, stats, minSavings);
  const projection = projectOffPeakUsage(stats, options);
  const offers: NudgeOffers = observed ? { observed } : {};
  if (projection) {
    const offPeak = chooseNudgeOffer(plans, projection.shifted, minSavings);
    if (offPeak && (!observed || offPeak.plan.priceUsd < observed.plan.priceUsd)) {
      offers.offPeak = {
        ...offPeak,
        // The email compares the plan with what the member actually paid, not
        // with the projection: shifting is the condition for the price, not a
        // saving they already have.
        savingsUsd: round2(stats.costUsd - offPeak.plan.priceUsd),
        sharePercent: Math.round(projection.share * 100),
        windowLabel: projection.windowLabel,
        projectedCostUsd: round2(projection.shifted.costUsd),
      };
    }
  }
  const primary = offers.offPeak ?? observed;
  if (primary) {
    const allOnPeak = chooseNudgeOffer(plans, projection?.allOnPeak ?? stats, 0);
    if (allOnPeak && allOnPeak.plan.id !== primary.plan.id) {
      offers.allOnPeak = {
        ...allOnPeak,
        costUsd: round2(projection?.allOnPeak.costUsd ?? stats.costUsd),
      };
    }
  }
  return offers;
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
    plansUrl: `${base}/?tab=billing`,
    unsubscribeUrl: `${base}/unsubscribe/subscription-offers?token=${encodeURIComponent(token)}`,
  };
}

export type SubscriptionNudgeStore = {
  listUsers(): Promise<User[]>;
  findUser(id: string): Promise<User | null | undefined>;
  patchUser(id: string, patch: Partial<User>): Promise<User | null>;
  getSettings(): Promise<{
    subscriptionPlans?: SubscriptionPlan[];
    offPeak?: OffPeakSchedule;
    modelBilling?: Record<string, ModelBillingRate>;
  }>;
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
  sent: Array<{
    userId: string;
    planId: string;
    savingsUsd: number;
    /** Plan offered for usage kept entirely during peak hours, when different. */
    allOnPeakPlanId?: string;
    /** Set when the plan was unlocked by moving work off-peak. */
    offPeak?: boolean;
  }>;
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
  /** Override the stored off-peak calendar, mostly for tests. */
  offPeak?: OffPeakSchedule;
  /** Override the stored billed rates, mostly for tests. */
  modelBilling?: Record<string, ModelBillingRate>;
  logger?: { warn(message: string): void };
};

function stateFor(user: User): UserSubscriptionOffers {
  return user.subscriptionOffers ?? {};
}

/**
 * Whether usage is billed from the member's prepaid balance.
 *
 * Metred cost is only billed when the prepaid wallet is the billing source. An
 * administrator allowance, or an account with neither a wallet nor an
 * allowance, makes the usage free from the member's point of view: offering a
 * paid plan there would invent a saving. Accounts mixing an allowance and a
 * wallet are excluded too, because the analytics report records the full
 * metered cost and cannot attribute the granted part per request. The wallet
 * may also hold administrator adjustments or bonus credit, so the email
 * describes recorded prepaid spend rather than a bank statement.
 */
export function isPrepaidUsageMember(user: User): boolean {
  const wallet = user.walletUsd;
  const hasWallet = typeof wallet === "number" && Number.isFinite(wallet);
  const allowance = user.quota?.creditUsd;
  const hasAllowance = typeof allowance === "number" && allowance > 0;
  return hasWallet && !hasAllowance;
}

export function isSubscriptionNudgeCandidate(user: User): boolean {
  return (
    user.role === "member" &&
    user.status === "active" &&
    Boolean(user.email) &&
    user.plan?.mode !== "subscription" &&
    isPrepaidUsageMember(user) &&
    // The master switch mutes every optional list at once; the service refuses
    // the send too, but a muted member should not be scored.
    !user.emailPreferences?.optedOutAt &&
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

  const settings = await options.store.getSettings();
  const plans = eligibleNudgePlans(options.plans ?? settings.subscriptionPlans);
  if (plans.length === 0) return { ...result, skipped: "no_plans" };
  const offPeak = options.offPeak ?? settings.offPeak;
  const modelBilling = options.modelBilling ?? settings.modelBilling;
  const offerCalendar = offPeakCalendar(
    offPeak,
    schedule.sinceMs,
    schedule.untilMs + OFF_PEAK_CALENDAR_MARGIN_MS,
  );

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

    const offers = chooseNudgeOffers(plans, stats, {
      schedule: offPeak,
      modelBilling,
      ...(offerCalendar ? { calendar: offerCalendar } : {}),
    });
    const offer = offers.offPeak ?? offers.observed;
    if (!offer) {
      result.withoutOffer += 1;
      continue;
    }

    // Re-read before touching consent state: an opt-out or an upgrade that
    // happened while the report was running must win over this snapshot.
    let fresh: User | null | undefined = null;
    try {
      fresh = await options.store.findUser(user.id);
    } catch (error) {
      result.failed.push({ userId: user.id, error: errorText(error) });
      options.logger?.warn(
        `subscription offer: could not reload ${user.id}: ${errorText(error)}`,
      );
      continue;
    }
    if (
      !fresh ||
      !isSubscriptionNudgeCandidate(fresh) ||
      stateFor(fresh).lastSentFor === schedule.key
    ) {
      continue;
    }

    let state = stateFor(fresh);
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
    const data: NotificationPayloads["subscription_offer"] = {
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
    };
    if (offers.offPeak) {
      data.offPeak = {
        sharePercent: offers.offPeak.sharePercent,
        windowLabel: offers.offPeak.windowLabel,
        projectedCostUsd: offers.offPeak.projectedCostUsd,
        planName: offers.offPeak.plan.name,
        planPriceUsd: offers.offPeak.plan.priceUsd,
        savingsUsd: offers.offPeak.savingsUsd,
      };
    }
    if (offers.allOnPeak) {
      data.allOnPeak = {
        costUsd: offers.allOnPeak.costUsd,
        planName: offers.allOnPeak.plan.name,
        planPriceUsd: offers.allOnPeak.plan.priceUsd,
      };
    }
    const event: NotificationEvent = { type: "subscription_offer", data };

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

    // Merge into the latest state so a concurrent opt-out is preserved rather
    // than overwritten by this delivery's snapshot. The token sent in this
    // message stays valid. When the re-read fails, no write happens at all:
    // writing the stale snapshot could silently re-enable a consent the member
    // just withdrew.
    let latest: User | null | undefined = null;
    try {
      latest = await options.store.findUser(user.id);
    } catch (error) {
      latest = null;
      options.logger?.warn(
        `subscription offer: sent for ${user.id} but could not re-read the state: ${errorText(error)}`,
      );
    }
    if (latest) {
      state = {
        ...stateFor(latest),
        token,
        lastSentFor: schedule.key,
      };
      try {
        await options.store.patchUser(user.id, { subscriptionOffers: state });
      } catch (error) {
        // The email is already delivered; keep the failure visible so an
        // operator understands why the same month may be attempted again.
        options.logger?.warn(
          `subscription offer: sent for ${user.id} but could not record it: ${errorText(error)}`,
        );
      }
    }
    result.sent.push({
      userId: user.id,
      planId: offer.plan.id,
      savingsUsd: offer.savingsUsd,
      ...(offers.allOnPeak ? { allOnPeakPlanId: offers.allOnPeak.plan.id } : {}),
      ...(offers.offPeak ? { offPeak: true } : {}),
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
