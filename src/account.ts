import type { AccountStore } from "./store.js";
import type { User } from "./types.js";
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
  /** Opt in or out of the weekly usage recap. */
  weeklyRecap?: unknown;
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
  store: Pick<AccountStore, "findUser" | "findUserByEmail" | "patchUser">,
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

  if (Object.keys(patch).length === 0) return { ok: true, user };

  try {
    const updated = await store.patchUser(user.id, patch);
    if (!updated) return { ok: false, status: 401, error: "unauthorized" };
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
