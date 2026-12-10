import type {
  SubscriptionPlan,
  SubscriptionPlanLimits,
  UserPlan,
  UserQuotaWindow,
} from "./types.js";

export const MAX_SUBSCRIPTION_PLANS = 20;
const MAX_PLAN_IMAGE_URL = 500;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function present(value: unknown): boolean {
  return value !== null && value !== undefined && value !== "";
}

/**
 * A plan window exists only when it carries at least one cap. Blank fields from
 * the dashboard mean "no cap", so an all-blank window is dropped instead of
 * being stored as an unlimited subscription window. `null` marks a value the
 * caller must reject instead of dropping silently.
 */
function normalizeLimits(
  input: unknown,
): SubscriptionPlanLimits | undefined | null {
  const raw = object(input);
  const limits: SubscriptionPlanLimits = {};
  if (present(raw.creditUsd)) {
    const credit = Number(raw.creditUsd);
    if (!Number.isFinite(credit) || credit < 0 || credit > 100_000) return null;
    limits.creditUsd = Math.round(credit * 100) / 100;
  }
  if (present(raw.maxTokens)) {
    const tokens = Number(raw.maxTokens);
    if (!Number.isFinite(tokens) || tokens <= 0) return null;
    limits.maxTokens = Math.min(Math.floor(tokens), Number.MAX_SAFE_INTEGER);
  }
  if (present(raw.maxRequests)) {
    const requests = Number(raw.maxRequests);
    if (!Number.isFinite(requests) || requests <= 0) return null;
    limits.maxRequests = Math.min(Math.floor(requests), Number.MAX_SAFE_INTEGER);
  }
  return Object.keys(limits).length ? limits : undefined;
}

/**
 * Plan illustration: an absolute http(s) URL or a path on this instance.
 * `null` marks a value the caller must reject; empty means "no illustration".
 * Protocol-relative and inline URLs are refused so a plan card can never load
 * a `data:` document or a `javascript:` target.
 */
function normalizePlanImage(input: unknown): string | undefined | null {
  if (!present(input)) return undefined;
  if (typeof input !== "string") return null;
  const value = input.trim();
  if (!value || value.length > MAX_PLAN_IMAGE_URL) return null;
  if (value.startsWith("/") && !value.startsWith("//")) return value;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Validate the complete plan list from the dashboard. Unknown or malformed
 * entries reject the whole request instead of silently dropping a plan the
 * administrator believes is saved.
 */
export function parseSubscriptionPlans(input: unknown): SubscriptionPlan[] | null {
  if (!Array.isArray(input) || input.length > MAX_SUBSCRIPTION_PLANS) return null;
  const plans: SubscriptionPlan[] = [];
  const seen = new Set<string>();
  for (const entry of input) {
    const raw = object(entry);
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(id) || !name || name.length > 60) return null;
    if (seen.has(id)) return null;
    seen.add(id);
    const plan: SubscriptionPlan = {
      id,
      name,
      ...(raw.enabled === false ? { enabled: false } : {}),
    };
    if (present(raw.priceUsd)) {
      const price = Number(raw.priceUsd);
      if (!Number.isFinite(price) || price < 0 || price > 100_000) return null;
      plan.priceUsd = Math.round(price * 100) / 100;
    }
    if (present(raw.amountCents)) {
      const amount = Number(raw.amountCents);
      if (!Number.isInteger(amount) || amount < 50 || amount > 1_000_000) return null;
      plan.amountCents = amount;
    }
    const imageUrl = normalizePlanImage(raw.imageUrl);
    if (imageUrl === null) return null;
    if (imageUrl) plan.imageUrl = imageUrl;
    const fiveHour = normalizeLimits(raw.fiveHour);
    const week = normalizeLimits(raw.week);
    if (fiveHour === null || week === null) return null;
    if (fiveHour) plan.fiveHour = fiveHour;
    if (week) plan.week = week;
    plans.push(plan);
  }
  return plans;
}

/** Windows copied onto a member when this plan is assigned. */
export function subscriptionPlanWindows(plan: SubscriptionPlan): UserQuotaWindow[] {
  const windows: UserQuotaWindow[] = [];
  if (plan.fiveHour) {
    windows.push({
      id: "5h",
      label: "5 hours",
      period: "5h",
      ...plan.fiveHour,
    });
  }
  if (plan.week) {
    windows.push({
      id: "week",
      label: "Weekly",
      period: "week",
      ...plan.week,
    });
  }
  return windows;
}

/**
 * The member plan a dashboard applies when an administrator picks a saved plan.
 * Price is display-only, matching the existing per-user plan editor.
 */
export function subscriptionPlanToUserPlan(plan: SubscriptionPlan): UserPlan {
  return {
    mode: "subscription",
    name: plan.name,
    ...(plan.priceUsd !== undefined ? { priceUsd: plan.priceUsd } : {}),
    windows: subscriptionPlanWindows(plan),
  };
}
