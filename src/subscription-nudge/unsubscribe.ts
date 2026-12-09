import type { AccountStore } from "../store.js";
import type { User } from "../types.js";
import { escapeHtml } from "../notifications/templates.js";
import { unsubscribePageShell as page } from "../notifications/unsubscribe-page.js";

/** Tokens are 32 random bytes in base64url; reject anything obviously wrong. */
const MIN_TOKEN_LENGTH = 20;
const MAX_TOKEN_LENGTH = 200;

export type SubscriptionOfferUnsubscribeStatus =
  | "confirm"
  | "done"
  | "invalid";

export function findUserBySubscriptionOfferToken(
  users: readonly User[],
  token: string,
): User | undefined {
  const needle = token.trim();
  if (needle.length < MIN_TOKEN_LENGTH || needle.length > MAX_TOKEN_LENGTH) {
    return undefined;
  }
  return users.find((user) => user.subscriptionOffers?.token === needle);
}

/**
 * Stop the monthly subscription offers for the token's owner. Idempotent:
 * following the link twice keeps the original opt-out time and never clears
 * what was delivered.
 */
export async function optOutOfSubscriptionOffers(
  store: Pick<AccountStore, "listUsers" | "patchUser">,
  token: string,
  now = Date.now(),
): Promise<User | null> {
  const user = findUserBySubscriptionOfferToken(await store.listUsers(), token);
  if (!user) return null;
  const state = user.subscriptionOffers ?? {};
  if (state.optedOutAt) return user;
  const updated = await store.patchUser(user.id, {
    subscriptionOffers: { ...state, optedOutAt: now },
  });
  return updated ?? null;
}

/**
 * Confirmation before opting out: mail scanners and link prefetchers request
 * the GET page, and only the POST behind its button changes the preference.
 */
export function renderSubscriptionOfferUnsubscribePage(input: {
  status: SubscriptionOfferUnsubscribeStatus;
  token: string;
}): string {
  if (input.status === "invalid") {
    return page(
      "This link is no longer valid",
      `<p style="margin:0;color:#c2d1cc;font-size:15px;line-height:24px;">This unsubscribe link is unknown or has expired. Sign in and open <a href="/?tab=notifications" style="color:#72f7b9;">Email preferences</a> to manage subscription offers.</p>`,
    );
  }
  if (input.status === "done") {
    return page(
      "You are unsubscribed from subscription offers",
      `<p style="margin:0;color:#c2d1cc;font-size:15px;line-height:24px;">MultiVibe will not send you any more promotional subscription offers. Account, security and billing emails about your membership are unaffected.</p>
<p style="margin:14px 0 0;color:#91a59f;font-size:13px;line-height:20px;">You can turn subscription offers back on in <a href="/?tab=notifications" style="color:#72f7b9;">Email preferences</a>.</p>`,
    );
  }
  return page(
    "Unsubscribe from subscription offers",
    `<p style="margin:0 0 20px;color:#c2d1cc;font-size:15px;line-height:24px;">MultiVibe occasionally emails members on pay-as-you-go with an estimate of what a workspace subscription plan would save them. Account, security and billing emails about your membership are unaffected.</p>
<form method="post" action="/unsubscribe/subscription-offers">
<input type="hidden" name="token" value="${escapeHtml(input.token)}">
<button type="submit" style="display:inline-block;border:0;cursor:pointer;background:#72f7b9;color:#091411;font:inherit;font-size:15px;line-height:20px;font-weight:700;padding:13px 22px;border-radius:10px;">Unsubscribe from subscription offers</button>
</form>`,
  );
}
