import type { NotificationEventType } from "./types.js";

/**
 * Emails the master opt-out may stop.
 *
 * Everything outside this set keeps being delivered on purpose: password
 * recovery and invitations are how a member gets into the account, and the
 * billing notices (low balance, credit added, spend limit, top-up receipt,
 * carry-over) tell them what they are charged and what they can spend. An
 * unsubscribe must never hide a cost.
 *
 * Kept in its own leaf module so both the templates (which render the footer
 * link) and the preferences module (which applies the opt-out) can read the same
 * set without importing each other.
 */
export const OPTIONAL_EMAIL_TYPES: ReadonlySet<NotificationEventType> =
  new Set<NotificationEventType>([
    "onboarding_connect_provider",
    "onboarding_create_api_key",
    "onboarding_first_request",
    "onboarding_explore_features",
    "weekly_digest",
    "yearly_recap",
    "subscription_offer",
  ]);

export function isOptionalEmail(type: NotificationEventType): boolean {
  return OPTIONAL_EMAIL_TYPES.has(type);
}
