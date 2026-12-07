import type { User } from "./types.js";
import {
  DEFAULT_LOW_BALANCE_THRESHOLD_USD,
  MAX_LOW_BALANCE_THRESHOLD_USD,
  normalizeLowBalanceThreshold,
} from "./low-balance.js";

/** Auto top-up is opt-in, so this only seeds the amount input. */
export const DEFAULT_AUTO_RECHARGE_THRESHOLD_USD = DEFAULT_LOW_BALANCE_THRESHOLD_USD;

/** Cents are the smallest amount the dashboard accepts for a threshold. */
export const normalizeAutoRechargeThreshold = normalizeLowBalanceThreshold;

export type AutoRechargeSettings = {
  enabled: boolean;
  thresholdUsd: number;
  packId?: string;
};

export type AutoRechargeDecision =
  | { action: "none" }
  | { action: "rearm" }
  | { action: "charge"; remainingUsd: number; thresholdUsd: number; packId: string };

export function autoRechargeSettings(
  user: Pick<User, "autoRecharge">,
): AutoRechargeSettings {
  const stored = user.autoRecharge;
  const threshold = stored?.thresholdUsd;
  const packId = stored?.packId;
  return {
    enabled: stored?.enabled === true,
    thresholdUsd:
      typeof threshold === "number" && Number.isFinite(threshold) && threshold >= 0
        ? Math.min(Math.round(threshold * 100) / 100, MAX_LOW_BALANCE_THRESHOLD_USD)
        : DEFAULT_AUTO_RECHARGE_THRESHOLD_USD,
    ...(typeof packId === "string" && packId.trim() ? { packId: packId.trim() } : {}),
  };
}

/**
 * One pure state transition after a balance movement.
 *
 * Only a downward crossing charges: the member is charged at most once per low
 * period, and the next top-up (or allowance reset) climbing back above the
 * threshold re-arms it. A failed card moves the marker too, which is what keeps
 * a background loop from hammering a declined card.
 */
export function autoRechargeDecision(
  user: Pick<User, "autoRecharge">,
  remainingUsd: number | undefined,
): AutoRechargeDecision {
  if (remainingUsd === undefined || !Number.isFinite(remainingUsd)) {
    return { action: "none" };
  }
  const settings = autoRechargeSettings(user);
  // Corrupt persisted state must not block every future charge.
  const attempted = typeof user.autoRecharge?.lastAttemptAt === "number";
  if (remainingUsd > settings.thresholdUsd) {
    return attempted ? { action: "rearm" } : { action: "none" };
  }
  if (!settings.enabled || !settings.packId || attempted) return { action: "none" };
  return {
    action: "charge",
    remainingUsd,
    thresholdUsd: settings.thresholdUsd,
    packId: settings.packId,
  };
}
