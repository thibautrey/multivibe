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
  /** Public dashboard origin for email links; defaults to the request origin. */
  publicBaseUrl?: string;
  notifyUser?: PasswordResetNotifier;
  startSession?: (req: express.Request, res: express.Response, user: User) => void;
};

function dashboardOrigin(req: express.Request, publicBaseUrl?: string): string {
  const configured = publicBaseUrl?.replace(/\/+$/, "");
  if (configured) return configured;
  const forwarded = req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  const protocol = forwarded === "https" || forwarded === "http" ? forwarded : req.protocol;
  return `${protocol}://${req.get("host") ?? "localhost"}`;
}

/**
 * Unauthenticated password recovery, mounted before the dashboard guard.
 *
 * The public request endpoint always answers `{ ok: true }`: an unknown or
 * suspended address receives no email, and the response never reveals which
 * case it was. A recovery link is single-use, short-lived, and acceptance
 * replaces the password and closes the member's other sessions.
 */
export function createPasswordResetRouter({
  store,
  publicBaseUrl,
  notifyUser = notifyUserEvent,
  startSession,
}: CreatePasswordResetRouterOptions) {
  const router = express.Router();

  const sendReset = async (
    req: express.Request,
    user: User,
    reset: IssuedPasswordReset,
  ): Promise<NotificationResult> => {
    const event: NotificationEvent = {
      type: "password_reset",
      data: {
        resetUrl: `${dashboardOrigin(req, publicBaseUrl)}${passwordResetPath(reset.token)}`,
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
    if (isValidEmail(email)) {
      const user = await store.findUserByEmail(email);
      // Suspended accounts are left out: an administrator paused the account
      // deliberately, and a recovery email must not suggest otherwise. A
      // recently issued link is reused instead of mailing the member again.
      if (user && user.status === "active" && !recentlyIssuedPasswordReset(user)) {
        const reset = await issuePasswordReset(store, user);
        if (reset) {
          // Delivery is best effort, exactly like the other account emails.
          void sendReset(req, user, reset).catch(() => undefined);
        }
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
