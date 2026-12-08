import type { AccountStore } from "./store.js";
import type { User } from "./types.js";
import {
  hashPassword,
  hashPasswordResetToken,
  isValidPassword,
  newPasswordReset,
  PASSWORD_RESET_RESEND_COOLDOWN_MS,
} from "./users.js";

export type IssuedPasswordReset = ReturnType<typeof newPasswordReset>;

/**
 * Resolve a recovery link. Only a token whose hash is stored and whose one-hour
 * window is still open names a user, so a stale or guessed link stays useless.
 */
export function findUserByPasswordResetToken(
  users: readonly User[],
  token: string,
  now = Date.now(),
): User | undefined {
  if (!token) return undefined;
  const hash = hashPasswordResetToken(token);
  return users.find(
    (user) => user.passwordReset?.tokenHash === hash && user.passwordReset.expiresAt > now,
  );
}

/**
 * True while a recent self-service link is still valid. The public request
 * endpoint uses it to avoid sending another email within the cooldown window.
 */
export function recentlyIssuedPasswordReset(user: User, now = Date.now()): boolean {
  const reset = user.passwordReset;
  if (!reset) return false;
  const createdAt = Number(reset.createdAt);
  return (
    Number.isFinite(createdAt) &&
    reset.expiresAt > now &&
    now >= createdAt &&
    now - createdAt < PASSWORD_RESET_RESEND_COOLDOWN_MS
  );
}

/**
 * Store a fresh single-use recovery token. Issuing a new one replaces the
 * previous token, so a forwarded older email cannot be replayed.
 */export async function issuePasswordReset(
  store: Pick<AccountStore, "patchUser">,
  user: User,
): Promise<IssuedPasswordReset | undefined> {
  const reset = newPasswordReset();
  const updated = await store.patchUser(user.id, {
    passwordReset: {
      tokenHash: reset.tokenHash,
      createdAt: Date.now(),
      expiresAt: reset.expiresAt,
    },
  });
  return updated ? reset : undefined;
}

export type PasswordResetAcceptance =
  | { ok: true; user: User }
  | {
      ok: false;
      status: 400 | 403 | 410;
      error: "invalid_request" | "weak_password" | "reset_invalid" | "user_suspended";
    };

/**
 * Consume a recovery link and replace the password.
 *
 * The token is single-use and the session version is bumped, so every cookie
 * minted with the old password stops working on its next request. A suspended
 * account keeps its blocked status: recovering a password must not reactivate
 * a member an administrator deliberately paused.
 */
export async function acceptPasswordReset(
  store: AccountStore,
  token: string,
  password: string,
): Promise<PasswordResetAcceptance> {
  if (!token) return { ok: false, status: 400, error: "invalid_request" };
  if (!isValidPassword(password)) return { ok: false, status: 400, error: "weak_password" };
  const user = findUserByPasswordResetToken(store.getCachedUsers(), token);
  if (!user) return { ok: false, status: 410, error: "reset_invalid" };
  if (user.status !== "active") return { ok: false, status: 403, error: "user_suspended" };
  // Hashing yields, so re-check the token after it: a concurrent acceptance
  // that already consumed the link must not replace the new password again.
  const hashed = await hashPassword(password);
  const current = findUserByPasswordResetToken(store.getCachedUsers(), token);
  if (!current || current.id !== user.id) {
    return { ok: false, status: 410, error: "reset_invalid" };
  }
  const sessionVersion = (current.sessionVersion ?? 0) + 1;
  const updated = await store.patchUser(current.id, {
    password: hashed,
    passwordReset: null,
    invite: null,
    sessionVersion,
    lastLoginAt: Date.now(),
  });
  if (!updated) return { ok: false, status: 410, error: "reset_invalid" };
  return { ok: true, user: updated };
}
