import type { AccountStore } from "../store.js";
import type { User } from "../types.js";
import { escapeHtml } from "../notifications/templates.js";

/** Tokens are 32 random bytes in base64url; reject anything obviously wrong. */
const MIN_TOKEN_LENGTH = 20;
const MAX_TOKEN_LENGTH = 200;

export type OnboardingUnsubscribeStatus = "confirm" | "done" | "invalid";

export function findUserByOnboardingToken(
  users: readonly User[],
  token: string,
): User | undefined {
  const needle = token.trim();
  if (needle.length < MIN_TOKEN_LENGTH || needle.length > MAX_TOKEN_LENGTH) {
    return undefined;
  }
  return users.find(
    (user) => user.onboardingEmails?.token === needle,
  );
}

/**
 * Stop the onboarding journey for the token's owner. Idempotent: clicking the
 * link twice keeps the original opt-out time.
 */
export async function optOutOfOnboarding(
  store: Pick<AccountStore, "listUsers" | "patchUser">,
  token: string,
  now = Date.now(),
): Promise<User | null> {
  const user = findUserByOnboardingToken(await store.listUsers(), token);
  if (!user) return null;
  const state = user.onboardingEmails ?? { sent: {} };
  if (state.optedOutAt) return user;
  const updated = await store.patchUser(user.id, {
    onboardingEmails: { ...state, optedOutAt: now },
  });
  return updated ?? null;
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(title)} · MultiVibe</title>
</head>
<body style="margin:0;padding:0;background:#0b1210;color:#edf5f2;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#0b1210;">
<tr>
<td align="center" style="padding:48px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;background:#141d19;border:1px solid #2c3930;border-radius:16px;">
<tr>
<td style="padding:30px 32px 32px;">
<div style="font-size:22px;line-height:28px;font-weight:800;letter-spacing:-0.02em;">Multi<span style="color:#72f7b9;">Vibe</span></div>
<h1 style="margin:22px 0 12px;font-size:22px;line-height:30px;font-weight:800;">${escapeHtml(title)}</h1>
${body}
</td>
</tr>
</table>
</td>
</tr>
</table>
</body>
</html>`;
}

/**
 * Confirmation before opting out: mail scanners and link prefetchers request
 * the GET page, and only the POST behind the button changes the preference.
 */
export function renderOnboardingUnsubscribePage(input: {
  status: OnboardingUnsubscribeStatus;
  token: string;
}): string {
  if (input.status === "invalid") {
    return page(
      "This link is no longer valid",
      `<p style="margin:0;color:#c2d1cc;font-size:15px;line-height:24px;">This unsubscribe link is unknown or has expired. Sign in and open <a href="/?tab=account" style="color:#72f7b9;">Account settings</a> to manage product emails.</p>`,
    );
  }
  if (input.status === "done") {
    return page(
      "You are unsubscribed from product tips",
      `<p style="margin:0;color:#c2d1cc;font-size:15px;line-height:24px;">MultiVibe will not send you any more onboarding or product-tip emails. Account, security and billing emails about your membership are unaffected.</p>
<p style="margin:14px 0 0;color:#91a59f;font-size:13px;line-height:20px;">You can turn product tips back on in <a href="/?tab=account" style="color:#72f7b9;">Account settings</a>.</p>`,
    );
  }
  return page(
    "Unsubscribe from product tips",
    `<p style="margin:0 0 20px;color:#c2d1cc;font-size:15px;line-height:24px;">MultiVibe sends occasional emails that help you discover providers, keys and features. Account, security and billing emails about your membership are unaffected.</p>
<form method="post" action="/unsubscribe/onboarding">
<input type="hidden" name="token" value="${escapeHtml(input.token)}">
<button type="submit" style="display:inline-block;border:0;cursor:pointer;background:#72f7b9;color:#091411;font:inherit;font-size:15px;line-height:20px;font-weight:700;padding:13px 22px;border-radius:10px;">Unsubscribe from product tips</button>
</form>`,
  );
}
