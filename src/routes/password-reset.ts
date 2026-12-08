import express from "express";
import { createAuthRateLimiter } from "../auth-rate-limit.js";
import { notifyUserEvent } from "../notifications/service.js";
import type { NotificationEvent, NotificationResult } from "../notifications/types.js";
import {
  acceptPasswordReset,
  findUserByPasswordResetToken,
  issuePasswordReset,
  recentlyIssuedPasswordReset,
  type IssuedPasswordReset,
} from "../password-reset.js";
import type { AccountStore } from "../store.js";
import type { User } from "../types.js";
import { isValidEmail, normalizeEmail, passwordResetPath, sessionPayload } from "../users.js";

/** Send the recovery email; injectable so tests never touch a mailbox. */
export type PasswordResetNotifier = (
  store: Pick<AccountStore, "findUser">,
  userId: string,
  event: NotificationEvent,
) => Promise<NotificationResult>;

type CreatePasswordResetRouterOptions = {
  store: AccountStore;
  /** Public dashboard origin for email links. Required for public requests. */
  publicBaseUrl?: string;
  notifyUser?: PasswordResetNotifier;
  startSession?: (req: express.Request, res: express.Response, user: User) => void;
};

/**
 * Unauthenticated password recovery, mounted before the dashboard guard.
 *
 * The public request endpoint always answers `{ ok: true }`: an unknown or
 * suspended address receives no email, and the response never reveals which
 * case it was. A recovery link is single-use, short-lived, and acceptance
 * replaces the password and closes the member's other sessions.
 *
 * Links are built only from the configured public origin. The request host is
 * attacker-controlled on an unauthenticated route, and the bundled edge strips
 * it before forwarding, so falling back to it would either leak a token to an
 * attacker origin or mail an unreachable loopback URL.
 */
export function createPasswordResetRouter({
  store,
  publicBaseUrl,
  notifyUser = notifyUserEvent,
  startSession,
}: CreatePasswordResetRouterOptions) {
  const router = express.Router();
  const origin = publicBaseUrl?.replace(/\/+$/, "") ?? "";
  // Serialized per account so two concurrent submissions cannot race two
  // tokens, where the second would invalidate the link already emailed.
  const pendingIssuances = new Set<string>();

  const sendReset = async (
    user: User,
    reset: IssuedPasswordReset,
  ): Promise<NotificationResult> => {
    const event: NotificationEvent = {
      type: "password_reset",
      data: {
        resetUrl: `${origin}${passwordResetPath(reset.token)}`,
        expiresAt: reset.expiresAt,
      },
    };
    try {
      return await notifyUser(store, user.id, event);
    } catch {
      return { status: "failed", type: "password_reset", error: "notification_failed" };
    }
  };

  router.get("/", (req, res) => {
    res.setHeader("cache-control", "no-store");
    const token = typeof req.query.token === "string" ? req.query.token : "";
    const user = token
      ? findUserByPasswordResetToken(store.getCachedUsers(), token)
      : undefined;
    if (!user) return res.status(404).json({ error: "reset_invalid" });
    res.json({ email: user.email, ...(user.name ? { name: user.name } : {}) });
  });

  router.post("/request", createAuthRateLimiter({ limit: 10 }), async (req, res) => {
    res.setHeader("cache-control", "no-store");
    const email = normalizeEmail(req.body?.email);
    if (origin && isValidEmail(email)) {
      const user = await store.findUserByEmail(email);
      // Suspended accounts are left out: an administrator paused the account
      // deliberately, and a recovery email must not suggest otherwise. A
      // recently issued link is reused instead of mailing the member again.
      if (
        user &&
        user.status === "active" &&
        !recentlyIssuedPasswordReset(user) &&
        !pendingIssuances.has(user.id)
      ) {
        pendingIssuances.add(user.id);
        // Issue after responding: the unknown-address path must not be
        // measurably faster than the known-active one.
        void issuePasswordReset(store, user)
          .then((reset) => (reset ? sendReset(user, reset) : undefined))
          .catch(() => undefined)
          .finally(() => pendingIssuances.delete(user.id));
      }
    }
    res.json({ ok: true });
  });

  router.post("/accept", createAuthRateLimiter({ limit: 20 }), async (req, res) => {
    const token = String(req.body?.token ?? "");
    const password = String(req.body?.password ?? "");
    const result = await acceptPasswordReset(store, token, password);
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
    startSession?.(req, res, result.user);
    res.setHeader("cache-control", "no-store");
    res.json(sessionPayload(result.user));
  });

  return router;
}
