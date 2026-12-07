import type { AccountStore } from "../store.js";
import type { User } from "../types.js";
import { escapeHtml } from "../notifications/templates.js";
import { unsubscribePageShell as page } from "../notifications/unsubscribe-page.js";

/** Tokens are 32 random bytes in base64url; reject anything obviously wrong. */
const MIN_TOKEN_LENGTH = 20;
const MAX_TOKEN_LENGTH = 200;

export type WeeklyUnsubscribeStatus = "confirm" | "done" | "invalid";

export function findUserByWeeklyDigestToken(
  users: readonly User[],
  token: string,
): User | undefined {
  const needle = token.trim();
  if (needle.length < MIN_TOKEN_LENGTH || needle.length > MAX_TOKEN_LENGTH) {
    return undefined;
  }
  return users.find((user) => user.weeklyEmails?.token === needle);
}

/**
 * Stop the weekly recap for the token's owner. Idempotent: following the link
 * twice keeps the original opt-out time and never clears what was delivered.
 */
export async function optOutOfWeeklyDigest(
  store: Pick<AccountStore, "listUsers" | "patchUser">,
  token: string,
  now = Date.now(),
): Promise<User | null> {
  const user = findUserByWeeklyDigestToken(await store.listUsers(), token);
  if (!user) return null;
  const state = user.weeklyEmails ?? {};
  if (state.optedOutAt) return user;
  const updated = await store.patchUser(user.id, {
    weeklyEmails: { ...state, optedOutAt: now },
  });
  return updated ?? null;
}

/**
 * Confirmation before opting out: mail scanners and link prefetchers request
 * the GET page, and only the POST behind its button changes the preference.
 */
export function renderWeeklyDigestUnsubscribePage(input: {
  status: WeeklyUnsubscribeStatus;
  token: string;
}): string {
  if (input.status === "invalid") {
    return page(
      "This link is no longer valid",
      `<p style="margin:0;color:#c2d1cc;font-size:15px;line-height:24px;">This unsubscribe link is unknown or has expired. Sign in and open <a href="/?tab=notifications" style="color:#72f7b9;">Email preferences</a> to manage usage recaps.</p>`,
    );
  }
  if (input.status === "done") {
    return page(
      "You are unsubscribed from usage recaps",
      `<p style="margin:0;color:#c2d1cc;font-size:15px;line-height:24px;">MultiVibe will not send you any more weekly or yearly usage recaps. Account, security and billing emails about your membership are unaffected.</p>
<p style="margin:14px 0 0;color:#91a59f;font-size:13px;line-height:20px;">You can turn usage recaps back on in <a href="/?tab=notifications" style="color:#72f7b9;">Email preferences</a>.</p>`,
    );
  }
  return page(
    "Unsubscribe from usage recaps",
    `<p style="margin:0 0 20px;color:#c2d1cc;font-size:15px;line-height:24px;">MultiVibe sends a short weekly email with your usage numbers and a year-in-review email on December 24. Account, security and billing emails about your membership are unaffected.</p>
<form method="post" action="/unsubscribe/weekly">
<input type="hidden" name="token" value="${escapeHtml(input.token)}">
<button type="submit" style="display:inline-block;border:0;cursor:pointer;background:#72f7b9;color:#091411;font:inherit;font-size:15px;line-height:20px;font-weight:700;padding:13px 22px;border-radius:10px;">Unsubscribe from usage recaps</button>
</form>`,
  );
}
