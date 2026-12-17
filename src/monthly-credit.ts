import type { User, UserMonthlyCredit } from "./types.js";
import { normalizeLowBalanceThreshold } from "./low-balance.js";

/** Upper bound for an administrator-scheduled monthly credit. */
export const MAX_MONTHLY_CREDIT_USD = 1_000_000;

export type MonthlyCreditSettings = {
  enabled: boolean;
  amountUsd?: number;
  lastGrantedPeriod?: string;
  lastGrantedAt?: number;
};

export type MonthlyCreditDue = {
  amountUsd: number;
  period: string;
};

/**
 * Resolve the member's optional monthly auto-recharge. The setting lives on the
 * member record so a suspended or opted-out record keeps its last grant marker:
 * re-enabling mid-month never grants the same month twice.
 */
export function monthlyCreditSettings(
  user: Pick<User, "monthlyCredit">,
): MonthlyCreditSettings {
  const stored = user.monthlyCredit;
  const amountUsd = normalizeMonthlyCreditAmount(stored?.amountUsd);
  const lastGrantedPeriod =
    typeof stored?.lastGrantedPeriod === "string" &&
    /^\d{4}-(?:0[1-9]|1[0-2])$/.test(stored.lastGrantedPeriod)
      ? stored.lastGrantedPeriod
      : undefined;
  const lastGrantedAt =
    typeof stored?.lastGrantedAt === "number" && Number.isFinite(stored.lastGrantedAt)
      ? stored.lastGrantedAt
      : undefined;
  return {
    enabled: stored?.enabled === true && amountUsd !== undefined,
    ...(amountUsd !== undefined ? { amountUsd } : {}),
    ...(lastGrantedPeriod ? { lastGrantedPeriod } : {}),
    ...(lastGrantedAt !== undefined ? { lastGrantedAt } : {}),
  };
}

/** Cents are the smallest unit the dashboard accepts for a credit amount. */
export function normalizeMonthlyCreditAmount(value: unknown): number | undefined {
  const normalized = normalizeLowBalanceThreshold(value);
  if (normalized === undefined || normalized <= 0 || normalized > MAX_MONTHLY_CREDIT_USD) {
    return undefined;
  }
  return normalized;
}

/** UTC month key (`YYYY-MM`) used to make the automatic grant idempotent. */
export function monthlyCreditPeriod(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Whether one member is due their scheduled free monthly credit. Only active
 * members are credited; a missed month is not paid retroactively, so the grant
 * always uses the current period and runs at most once per UTC month.
 */
export function monthlyCreditDue(
  user: Pick<User, "status" | "monthlyCredit">,
  now = new Date(),
): MonthlyCreditDue | undefined {
  if (user.status !== "active") return undefined;
  const settings = monthlyCreditSettings(user);
  if (!settings.enabled || settings.amountUsd === undefined) return undefined;
  const period = monthlyCreditPeriod(now);
  if (settings.lastGrantedPeriod === period) return undefined;
  return { amountUsd: settings.amountUsd, period };
}

/**
 * Validate an administrator's monthly auto-recharge patch while keeping the
 * idempotency marker from the existing record. `null` disables the schedule
 * without forgetting which month was already credited.
 */
export function parseMonthlyCreditUpdate(
  input: unknown,
  existing?: UserMonthlyCredit,
): { ok: true; value?: UserMonthlyCredit } | { ok: false } {
  const previous = monthlyCreditSettings({ monthlyCredit: existing });
  const previousRemainingUsd =
    typeof existing?.remainingUsd === "number" &&
    Number.isFinite(existing.remainingUsd) &&
    existing.remainingUsd > 0
      ? Math.round(existing.remainingUsd * 1e6) / 1e6
      : undefined;
  const previousRemainingPeriod =
    typeof existing?.remainingPeriod === "string" &&
    /^\d{4}-(?:0[1-9]|1[0-2])$/.test(existing.remainingPeriod)
      ? existing.remainingPeriod
      : undefined;
  const carryRemaining = (next: UserMonthlyCredit): UserMonthlyCredit => {
    if (previousRemainingUsd !== undefined && previousRemainingPeriod) {
      next.remainingUsd = previousRemainingUsd;
      next.remainingPeriod = previousRemainingPeriod;
    }
    return next;
  };
  if (input === null) {
    if (!existing) return { ok: true, value: undefined };
    const disabled: UserMonthlyCredit = carryRemaining({ enabled: false });
    if (previous.amountUsd !== undefined) disabled.amountUsd = previous.amountUsd;
    if (previous.lastGrantedPeriod) disabled.lastGrantedPeriod = previous.lastGrantedPeriod;
    if (previous.lastGrantedAt !== undefined) disabled.lastGrantedAt = previous.lastGrantedAt;
    return { ok: true, value: disabled };
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false };
  }
  const raw = input as Record<string, unknown>;
  if ("enabled" in raw && typeof raw.enabled !== "boolean") {
    return { ok: false };
  }
  let amountUsd = previous.amountUsd;
  if ("amountUsd" in raw) {
    if (raw.amountUsd === null || raw.amountUsd === undefined || raw.amountUsd === "") {
      amountUsd = undefined;
    } else {
      const normalized = normalizeMonthlyCreditAmount(raw.amountUsd);
      if (normalized === undefined) return { ok: false };
      amountUsd = normalized;
    }
  }
  const enabled =
    "enabled" in raw ? raw.enabled === true : previous.enabled;
  if (enabled && amountUsd === undefined) return { ok: false };
  if (!enabled && amountUsd === undefined && !previous.lastGrantedPeriod && previous.lastGrantedAt === undefined && previousRemainingUsd === undefined) {
    return { ok: true, value: undefined };
  }
  const next: UserMonthlyCredit = carryRemaining({ enabled });
  if (amountUsd !== undefined) next.amountUsd = amountUsd;
  if (previous.lastGrantedPeriod) next.lastGrantedPeriod = previous.lastGrantedPeriod;
  if (previous.lastGrantedAt !== undefined) next.lastGrantedAt = previous.lastGrantedAt;
  return { ok: true, value: next };
}
