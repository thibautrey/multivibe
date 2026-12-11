import type { AccountStore } from "./store.js";
import type { User, UserAutoRecharge, UserLowBalanceEmails } from "./types.js";
import {
  DEFAULT_LOW_BALANCE_THRESHOLD_USD,
  lowBalanceSettings,
  normalizeLowBalanceThreshold,
} from "./low-balance.js";
import {
  DEFAULT_AUTO_RECHARGE_THRESHOLD_USD,
  autoRechargeSettings,
  normalizeAutoRechargeThreshold,
} from "./auto-recharge.js";
import {
  isValidEmail,
  normalizeEmail,
  verifyPassword,
} from "./users.js";

export type AccountUpdateResult =
  | { ok: true; user: User }
  | { ok: false; status: number; error: string };

export type AccountUpdateInput = {
  email?: unknown;
  name?: unknown;
  currentPassword?: unknown;
  /** Opt in or out of onboarding product tips. */
  productTips?: unknown;
  /** Opt in or out of the weekly and yearly usage recaps. */
  weeklyRecap?: unknown;
  /** Opt in or out of promotional subscription offers. */
  subscriptionOffers?: unknown;
  /**
   * Master switch for optional email. Off mutes product tips, usage recaps and
   * subscription offers at once, leaving the per-list choices untouched.
   */
  allEmails?: unknown;
  /**
   * Low-balance email alert. `enabled` toggles it and `thresholdUsd` moves the
   * USD amount; omitted fields keep their current value.
   */
  lowBalanceAlert?: { enabled?: unknown; thresholdUsd?: unknown } | null;
  /**
   * Automatic top-up. `enabled` toggles it, `thresholdUsd` moves the low
   * balance, and `packId` selects the credit pack to buy.
   */
  autoRecharge?: {
    enabled?: unknown;
    thresholdUsd?: unknown;
    packId?: unknown;
  } | null;
};

const MAX_NAME_LENGTH = 80;

function cleanName(value: unknown): string | undefined {
  const name = String(value ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_NAME_LENGTH);
  return name || undefined;
}

/**
 * Apply the changes a signed-in user is allowed to make to their own record.
 *
 * An email address is an identity: changing it requires the current password
 * when the account has one, so a stolen session alone cannot move an account to
 * an address the attacker controls and then reset the password. A passkey-only
 * account has no password to ask for and keeps the session-bound permission.
 * Uniqueness is enforced by the store, which also normalizes case.
 */
export async function updateOwnAccount(
  store: Pick<
    AccountStore,
    | "findUser"
    | "findUserByEmail"
    | "patchUser"
    | "evaluateLowBalance"
    | "evaluateAutoRecharge"
  >,
  userId: string,
  input: AccountUpdateInput,
): Promise<AccountUpdateResult> {
  const user = await store.findUser(userId);
  if (!user) return { ok: false, status: 401, error: "unauthorized" };

  const patch: Partial<User> = {};

  if (input.email !== undefined) {
    const email = normalizeEmail(input.email);
    if (!isValidEmail(email)) {
      return { ok: false, status: 400, error: "invalid_email" };
    }
    if (email !== user.email) {
      if (user.password && !(await verifyPassword(String(input.currentPassword ?? ""), user.password))) {
        return { ok: false, status: 403, error: "invalid_password" };
      }
      const existing = await store.findUserByEmail(email);
      if (existing && existing.id !== user.id) {
        return { ok: false, status: 409, error: "email_taken" };
      }
      patch.email = email;
      // A pending recovery link was mailed to the address being replaced.
      patch.passwordReset = null;
    }
  }

  if (input.name !== undefined) {
    const name = cleanName(input.name);
    if (name !== user.name) patch.name = name;
  }

  if (input.productTips !== undefined) {
    if (typeof input.productTips !== "boolean") {
      return { ok: false, status: 400, error: "invalid_product_tips" };
    }
    const wantsTips = input.productTips;
    const optedOut = Boolean(user.onboardingEmails?.optedOutAt);
    // Keep the delivery history and the unsubscribe token; only the preference
    // itself changes, and re-enabling it must resume the journey where it was.
    if (wantsTips === optedOut) {
      const current = user.onboardingEmails ?? { sent: {} };
      const next = { ...current };
      if (wantsTips) delete next.optedOutAt;
      else next.optedOutAt = Date.now();
      patch.onboardingEmails = next;
    }
  }

  if (input.weeklyRecap !== undefined) {
    if (typeof input.weeklyRecap !== "boolean") {
      return { ok: false, status: 400, error: "invalid_weekly_recap" };
    }
    const wantsRecap = input.weeklyRecap;
    const optedOut = Boolean(user.weeklyEmails?.optedOutAt);
    // The token and the delivered week survive an opt-out, so turning the
    // recap back on resumes the schedule without breaking old unsubscribe links.
    if (wantsRecap === optedOut) {
      const current = user.weeklyEmails ?? {};
      const next = { ...current };
      if (wantsRecap) delete next.optedOutAt;
      else next.optedOutAt = Date.now();
      patch.weeklyEmails = next;
    }
  }

  if (input.subscriptionOffers !== undefined) {
    if (typeof input.subscriptionOffers !== "boolean") {
      return { ok: false, status: 400, error: "invalid_subscription_offers" };
    }
    const wantsOffers = input.subscriptionOffers;
    const optedOut = Boolean(user.subscriptionOffers?.optedOutAt);
    // The token and the delivered week survive an opt-out, so turning offers
    // back on resumes the schedule without breaking old unsubscribe links.
    if (wantsOffers === optedOut) {
      const current = user.subscriptionOffers ?? {};
      const next = { ...current };
      if (wantsOffers) delete next.optedOutAt;
      else next.optedOutAt = Date.now();
      patch.subscriptionOffers = next;
    }
  }

  if (input.allEmails !== undefined) {
    if (typeof input.allEmails !== "boolean") {
      return { ok: false, status: 400, error: "invalid_all_emails" };
    }
    const wantsEmail = input.allEmails;
    const optedOut = Boolean(user.emailPreferences?.optedOutAt);
    // Only the master flag moves: the per-list preferences stay as they are, so
    // turning optional email back on restores exactly what the member had picked.
    if (wantsEmail === optedOut) {
      const current = user.emailPreferences ?? {};
      const next = { ...current };
      if (wantsEmail) delete next.optedOutAt;
      else next.optedOutAt = Date.now();
      patch.emailPreferences = next;
    }
  }

  if (input.lowBalanceAlert !== undefined) {
    const raw = input.lowBalanceAlert;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, status: 400, error: "invalid_low_balance_alert" };
    }
    if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
      return { ok: false, status: 400, error: "invalid_low_balance_alert" };
    }
    const current = lowBalanceSettings(user);
    let thresholdUsd = current.thresholdUsd;
    if (raw.thresholdUsd !== undefined) {
      const normalized = normalizeLowBalanceThreshold(raw.thresholdUsd);
      if (normalized === undefined) {
        return { ok: false, status: 400, error: "invalid_low_balance_threshold" };
      }
      thresholdUsd = normalized;
    }
    const enabled = raw.enabled === undefined ? current.enabled : raw.enabled;
    if (enabled !== current.enabled || thresholdUsd !== current.thresholdUsd) {
      const next: UserLowBalanceEmails = {};
      if (!enabled) next.optedOutAt = user.lowBalanceEmails?.optedOutAt ?? Date.now();
      // Absent reads as the $5 default, so only an explicit amount is stored.
      if (thresholdUsd !== DEFAULT_LOW_BALANCE_THRESHOLD_USD) next.thresholdUsd = thresholdUsd;
      // A new preference is a new intent: a balance already below it alerts
      // again rather than staying muted by an earlier email.
      patch.lowBalanceEmails = next;
    }
  }

  if (input.autoRecharge !== undefined) {
    const raw = input.autoRecharge;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, status: 400, error: "invalid_auto_recharge" };
    }
    if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
      return { ok: false, status: 400, error: "invalid_auto_recharge" };
    }
    const current = autoRechargeSettings(user);
    let thresholdUsd = current.thresholdUsd;
    if (raw.thresholdUsd !== undefined) {
      const normalized = normalizeAutoRechargeThreshold(raw.thresholdUsd);
      if (normalized === undefined) {
        return { ok: false, status: 400, error: "invalid_auto_recharge_threshold" };
      }
      thresholdUsd = normalized;
    }
    let packId = current.packId;
    if (raw.packId !== undefined) {
      if (raw.packId === null) packId = undefined;
      else if (typeof raw.packId !== "string" || raw.packId.trim().length > 120) {
        return { ok: false, status: 400, error: "invalid_auto_recharge_pack" };
      } else packId = raw.packId.trim() || undefined;
    }
    const enabled = raw.enabled === undefined ? current.enabled : raw.enabled;
    if (
      enabled !== current.enabled ||
      thresholdUsd !== current.thresholdUsd ||
      packId !== current.packId
    ) {
      const next: UserAutoRecharge = { enabled };
      // Absent reads as the $5 default, so only an explicit amount is stored.
      if (thresholdUsd !== DEFAULT_AUTO_RECHARGE_THRESHOLD_USD) {
        next.thresholdUsd = thresholdUsd;
      }
      if (packId) next.packId = packId;
      // A new policy is a new intent: a balance already below it may charge
      // once instead of staying muted by an earlier attempt.
      patch.autoRecharge = next;
    }
  }

  if (Object.keys(patch).length === 0) return { ok: true, user };

  try {
    const updated = await store.patchUser(user.id, patch);
    if (!updated) return { ok: false, status: 401, error: "unauthorized" };
    // A raised threshold above the current balance confirms itself with an
    // email right away; the store owns the crossing state and the notifier.
    if (patch.lowBalanceEmails !== undefined) store.evaluateLowBalance(user.id);
    // Enabling auto top-up on an already-low balance charges once, which is
    // the member's explicit choice; the store enforces one attempt per drop.
    if (patch.autoRecharge !== undefined) store.evaluateAutoRecharge(user.id);
    return { ok: true, user: updated };
  } catch (error) {
    // The store re-checks uniqueness at write time; a concurrent claim of the
    // same address must surface as a conflict, not as a server error.
    if (error instanceof Error && error.message === "user email already exists") {
      return { ok: false, status: 409, error: "email_taken" };
    }
    throw error;
  }
}
