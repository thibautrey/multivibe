import { randomBytes } from "node:crypto";
import type { AccountStore } from "../store.js";
import type { User } from "../types.js";
import { emailText, type EmailLocale } from "./i18n.js";
import { escapeHtml } from "./templates.js";
import { unsubscribePageShell as page } from "./unsubscribe-page.js";

export { OPTIONAL_EMAIL_TYPES, isOptionalEmail } from "./optional-emails.js";

/** Tokens are 32 random bytes in base64url; reject anything obviously wrong. */
const MIN_TOKEN_LENGTH = 20;
const MAX_TOKEN_LENGTH = 200;

/** True when the member muted every optional email at once. */
export function optedOutOfOptionalEmails(
  user: Pick<User, "emailPreferences">,
): boolean {
  return Boolean(user.emailPreferences?.optedOutAt);
}

/** 32 random bytes in base64url, like every other account token. */
export function createEmailPreferencesToken(): string {
  return randomBytes(32).toString("base64url");
}

export function findUserByEmailPreferencesToken(
  users: readonly User[],
  token: string,
): User | undefined {
  const needle = token.trim();
  if (needle.length < MIN_TOKEN_LENGTH || needle.length > MAX_TOKEN_LENGTH) {
    return undefined;
  }
  return users.find((user) => user.emailPreferences?.token === needle);
}

/**
 * Hand back the token that authenticates the master unsubscribe link, minting
 * it once when the member has none. It is written before the send, so the
 * footer link works the moment the message arrives; a read-only data directory
 * returns `undefined` and only costs the link, never the email.
 */
export async function ensureEmailPreferencesToken(
  store: Pick<AccountStore, "patchUser">,
  user: User,
): Promise<string | undefined> {
  const existing = user.emailPreferences?.token;
  if (existing) return existing;
  const token = createEmailPreferencesToken();
  try {
    const updated = await store.patchUser(user.id, {
      emailPreferences: { ...(user.emailPreferences ?? {}), token },
    });
    return updated?.emailPreferences?.token ?? token;
  } catch {
    return undefined;
  }
}

/**
 * Mute every optional email for the token's owner. Idempotent: following the
 * link twice keeps the original opt-out time and leaves the per-list
 * preferences untouched, so undoing it restores the member's own choices.
 */
export async function optOutOfOptionalEmails(
  store: Pick<AccountStore, "listUsers" | "patchUser">,
  token: string,
  now = Date.now(),
): Promise<User | null> {
  const user = findUserByEmailPreferencesToken(await store.listUsers(), token);
  if (!user) return null;
  const state = user.emailPreferences ?? {};
  if (state.optedOutAt) return user;
  const updated = await store.patchUser(user.id, {
    emailPreferences: { ...state, optedOutAt: now },
  });
  return updated ?? null;
}

/**
 * Undo the master opt-out. The token survives, so the same link can mute the
 * member again, and the per-list preferences come back exactly as they were.
 */
export async function resubscribeToOptionalEmails(
  store: Pick<AccountStore, "listUsers" | "patchUser">,
  token: string,
): Promise<User | null> {
  const user = findUserByEmailPreferencesToken(await store.listUsers(), token);
  if (!user) return null;
  const state = user.emailPreferences ?? {};
  if (!state.optedOutAt) return user;
  const next = { ...state };
  delete next.optedOutAt;
  const updated = await store.patchUser(user.id, { emailPreferences: next });
  return updated ?? null;
}

export type OptionalEmailUnsubscribeStatus =
  | "unsubscribed"
  | "resubscribed"
  | "invalid";

const BUTTON_STYLE =
  "display:inline-block;border:0;cursor:pointer;background:#72f7b9;color:#091411;font:inherit;font-size:15px;line-height:20px;font-weight:700;padding:13px 22px;border-radius:10px;";
const LINK_STYLE = "color:#72f7b9;";

function form(
  token: string,
  intent: "unsubscribed" | "resubscribed",
  locale: EmailLocale,
): string {
  return `<form method="post" action="/unsubscribe/all" style="margin:22px 0 0;">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<input type="hidden" name="intent" value="${intent}">
<button type="submit" style="${BUTTON_STYLE}">${escapeHtml(
    emailText(
      locale,
      intent === "unsubscribed"
        ? "Undo: subscribe me again"
        : "Unsubscribe again",
    ),
  )}</button>
</form>`;
}

/**
 * Master unsubscribe page.
 *
 * Unlike the per-list pages, the link itself applies the change: the member
 * asked for one click, and the undo button below it is the safety net for a
 * click that was not meant. `locale` follows the instance language, so a French
 * instance answers in French like its emails do.
 */
export function renderOptionalEmailUnsubscribePage(input: {
  status: OptionalEmailUnsubscribeStatus;
  token: string;
  locale?: EmailLocale;
}): string {
  const locale = input.locale ?? "en";
  const t = (source: string) => emailText(locale, source);
  const ifInvalid = `${emailText(
    locale,
    "This unsubscribe link is unknown or has expired. Sign in and open",
  )} <a href="/?tab=account" style="${LINK_STYLE}">${escapeHtml(
    t("Email preferences"),
  )}</a> ${escapeHtml(t("to manage product emails."))}`;

  if (input.status === "invalid") {
    return page(
      t("This link is no longer valid"),
      `<p style="margin:0;color:#c2d1cc;font-size:15px;line-height:24px;">${ifInvalid}</p>`,
      locale,
    );
  }
  if (input.status === "resubscribed") {
    return page(
      t("You are subscribed again"),
      `<p style="margin:0;color:#c2d1cc;font-size:15px;line-height:24px;">${escapeHtml(
        t(
          "MultiVibe will send you its product tips, usage recaps and subscription offers again.",
        ),
      )}</p>
${form(input.token, "resubscribed", locale)}`,
      locale,
    );
  }
  return page(
    t("You are unsubscribed"),
    `<p style="margin:0;color:#c2d1cc;font-size:15px;line-height:24px;">${escapeHtml(
      t(
        "MultiVibe will not send you product tips, usage recaps or subscription offers anymore. Password, invitation and billing emails about your account are still delivered.",
      ),
    )}</p>
<p style="margin:14px 0 0;color:#91a59f;font-size:13px;line-height:20px;">${escapeHtml(
      t("Clicked by mistake? You can undo this right now."),
    )}</p>
${form(input.token, "unsubscribed", locale)}`,
    locale,
  );
}
