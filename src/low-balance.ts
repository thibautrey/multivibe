import type { User } from "./types.js";

/**
 * Default low-balance alert threshold. The alert is enabled by default: a
 * member whose prepaid credit is about to run out should hear about it before
 * requests start failing. Members can change the amount or turn it off from the
 * Credit tab.
 */
export const DEFAULT_LOW_BALANCE_THRESHOLD_USD = 5;

/** Guard the stored preference so a typo cannot mute the alert for years. */
export const MAX_LOW_BALANCE_THRESHOLD_USD = 1_000_000;

export type LowBalanceSettings = {
  enabled: boolean;
  thresholdUsd: number;
};

export type LowBalanceDecision =
  | { action: "none" }
  | { action: "rearm" }
  | { action: "notify"; remainingUsd: number; thresholdUsd: number };

/**
 * Resolve the member's alert preference. The record is absent for members who
 * never touched the setting, which must read as "on at $5".
 */
export function lowBalanceSettings(
  user: Pick<User, "lowBalanceEmails">,
): LowBalanceSettings {
  const stored = user.lowBalanceEmails;
  const threshold = stored?.thresholdUsd;
  return {
    enabled: stored?.optedOutAt === undefined,
    thresholdUsd:
      typeof threshold === "number" && Number.isFinite(threshold) && threshold >= 0
        ? Math.min(Math.round(threshold * 100) / 100, MAX_LOW_BALANCE_THRESHOLD_USD)
        : DEFAULT_LOW_BALANCE_THRESHOLD_USD,
  };
}

/**
 * Normalize a threshold typed by a member. Cents are the smallest unit the
 * dashboard displays, so anything finer is rounded away. Zero is meaningful:
 * alert only once the balance is actually empty.
 */
export function normalizeLowBalanceThreshold(value: unknown): number | undefined {
  // Strict on purpose: `Number(null)`, `Number(true)` and `[7]` are all finite,
  // and a coercion here would silently turn a malformed setting into $0 or $1.
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^(?:\d+|\d*\.\d+)$/.test(value.trim())
        ? Number(value.trim())
        : undefined;
  if (
    numeric === undefined ||
    !Number.isFinite(numeric) ||
    numeric < 0 ||
    numeric > MAX_LOW_BALANCE_THRESHOLD_USD
  ) {
    return undefined;
  }
  return Math.round(numeric * 100) / 100;
}

/**
 * One pure state transition after a balance movement.
 *
 * `remainingUsd` is the credit the member sees (`remainingCreditUsd`), deriving
 * from both the period allowance and the prepaid wallet. `undefined` means the
 * account is unlimited, so there is nothing to warn about.
 *
 * - at or below the threshold with no email yet -> notify
 * - back above the threshold after an alert -> rearm for the next drop
 * - otherwise do nothing
 */
export function lowBalanceDecision(
  user: Pick<User, "lowBalanceEmails">,
  remainingUsd: number | undefined,
): LowBalanceDecision {
  if (remainingUsd === undefined || !Number.isFinite(remainingUsd)) {
    return { action: "none" };
  }
  const settings = lowBalanceSettings(user);
  // Corrupt persisted state must not mute the member forever.
  const notified = typeof user.lowBalanceEmails?.lastNotifiedAt === "number";
  if (remainingUsd > settings.thresholdUsd) {
    return notified ? { action: "rearm" } : { action: "none" };
  }
  if (!settings.enabled || notified) return { action: "none" };
  return { action: "notify", remainingUsd, thresholdUsd: settings.thresholdUsd };
}
