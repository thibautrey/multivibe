import crypto from "node:crypto";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { ADMIN_RATE_LIMIT_OPTIONS } from "../../http-rate-limit.js";
import type { AccountStore } from "../../store.js";
import { getAuth } from "../../auth-context.js";
import type { EmailTransport } from "../../notifications/types.js";
import {
  GOOGLE_AUTH_PENDING_TTL_MS,
  notificationCredentialsView,
  readNotificationCredentials,
  writeNotificationCredentials,
  type NotificationCredentials,
} from "../../notifications/credentials.js";
import {
  exchangeGoogleCode,
  fetchGoogleAccount,
  googleAuthUrl,
  type GoogleFetch,
} from "../../notifications/google.js";
import { smtpConfigFromEnv, type SmtpConfig } from "../../notifications/config.js";
import {
  resolveMailConfig,
  type MailLocaleLoader,
} from "../../notifications/settings.js";
import {
  EMAIL_LOCALES,
  normalizeEmailLocale,
  type EmailLocale,
} from "../../notifications/i18n.js";
import { createNotificationService } from "../../notifications/service.js";
import type { NotificationDeliveryLog } from "../../notifications/deliveries.js";
import {
  BROADCAST_CHANNEL,
  notificationCenter,
  type InAppSeverity,
  type NotificationCenter,
} from "../../notifications/center.js";

/**
 * Admin-managed email delivery.
 *
 * SMTP stays an environment concern; this router only owns the dashboard-side
 * settings file (provider, sender, Google OAuth client and refresh token) and
 * the OAuth handshake that produces the refresh token. The Google callback is
 * the one unauthenticated route: Google cannot present a dashboard cookie, so
 * it is authenticated by the single-use `state` stored with the pending flow.
 */

export type AdminNotificationsOptions = {
  /**
   * The instance language lives in the workspace settings, so the panel can
   * read and save it here next to the delivery settings it applies to.
   */
  store: Pick<AccountStore, "findUser"> &
    Partial<Pick<AccountStore, "getSettings" | "patchSettings">>;
  credentialsPath: string;
  /** Public dashboard origin (`MULTIVIBE_PUBLIC_URL`), when configured. */
  publicBaseUrl?: string;
  /** Injectable network boundary for tests. */
  fetchImpl?: GoogleFetch;
  /** Injectable transport for the test-send route. */
  transport?: EmailTransport;
  /** History of attempted account emails, shared with the notification service. */
  deliveryLog?: NotificationDeliveryLog;
  /** Client notification stream; defaults to the process-wide center. */
  center?: NotificationCenter;
  /** Environment SMTP settings; production reads `process.env` at boot. */
  env?: SmtpConfig;
  /** Instance language reader for the test email; absent means English. */
  loadLocale?: MailLocaleLoader;
  now?: () => number;
};

const MAX_TEXT = 320;

function cleanText(value: unknown, max = MAX_TEXT): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/[\r\n]+/g, " ");
  return trimmed ? trimmed.slice(0, max) : undefined;
}

function looksLikeAddress(value: string): boolean {
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value) || /<[^\s@<>]+@[^\s@<>]+>$/.test(value);
}

function absoluteHttpUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.username || url.password) return undefined;
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.toString().slice(0, 2_000);
  } catch {
    return undefined;
  }
}

function sameSecret(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function callbackUrl(req: express.Request, options: AdminNotificationsOptions): string {
  if (options.publicBaseUrl) {
    return `${options.publicBaseUrl.replace(/\/+$/, "")}/admin/notifications/google/callback`;
  }
  const forwarded = req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  const protocol = forwarded === "https" || forwarded === "http" ? forwarded : req.protocol;
  return `${protocol}://${req.get("host")}/admin/notifications/google/callback`;
}

/**
 * The settings file is admin-owned and hand-editable; a corrupt copy must not
 * brick the panel. Treat it as absent so the next save rewrites a valid file,
 * and keep delivery on the environment configuration until then.
 */
async function readStored(
  options: AdminNotificationsOptions,
): Promise<NotificationCredentials | null> {
  try {
    return await readNotificationCredentials(options.credentialsPath);
  } catch {
    return null;
  }
}

async function readCredentials(
  options: AdminNotificationsOptions,
): Promise<NotificationCredentials> {
  return (
    (await readStored(options)) ?? {
      version: 1,
      provider: "smtp",
      enabled: false,
    }
  );
}

/**
 * Everything the dashboard needs, with no secret and no refresh token.
 *
 * Until an admin saves this page the file does not exist; the panel then
 * reflects the environment relay instead of showing delivery as off and
 * overwriting a working SMTP setup on the first save.
 */
async function statusPayload(req: express.Request, options: AdminNotificationsOptions) {
  const stored = await readStored(options);
  const credentials = stored ?? {
    version: 1 as const,
    provider: "smtp" as const,
    enabled: false,
  };
  const env = options.env ?? smtpConfigFromEnv();
  const view = notificationCredentialsView(credentials);
  const enabled = stored ? stored.enabled : env.enabled;
  const provider = stored ? stored.provider : "smtp";
  const effective =
    provider === "gmail" && enabled
      ? {
          kind: "gmail" as const,
          ready: Boolean(
            view.gmail.clientId &&
              view.gmail.hasClientSecret &&
              view.gmail.hasRefreshToken &&
              (view.from || view.gmail.account),
          ),
        }
      : {
          kind: "smtp" as const,
          ready: enabled && Boolean(env.host && env.from),
        };
  const requested = cleanText(req.query.redirectUri, 2_000);
  let language: EmailLocale = "en";
  if (options.store.getSettings) {
    try {
      language = normalizeEmailLocale((await options.store.getSettings()).locale) ?? "en";
    } catch {
      // A store that cannot answer must not hide the delivery settings.
      language = "en";
    }
  }
  return {
    notifications: {
      ...view,
      provider,
      enabled,
      language: { current: language, available: EMAIL_LOCALES },
      redirectUri: absoluteHttpUrl(requested) ?? callbackUrl(req, options),
      effective,
      smtp: {
        configured: Boolean(env.host?.trim() && env.from.trim()),
        enabled: env.enabled,
        ...(env.host ? { host: env.host } : {}),
        port: env.port,
        secure: env.secure,
        from: env.from,
        hasUser: Boolean(env.user),
        hasPassword: Boolean(env.password),
      },
    },
  };
}

export function createAdminNotificationsRouter(
  options: AdminNotificationsOptions,
): express.Router {
  const router = express.Router();
  router.use(rateLimit(ADMIN_RATE_LIMIT_OPTIONS));
  const now = () => (options.now ? options.now() : Date.now());

  router.get("/", async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.json(await statusPayload(req, options));
  });

  /**
   * Newest first, bounded by the log's retention window. The dashboard shows
   * this as its own section, next to the delivery settings that produced it.
   */
  router.get("/deliveries", async (req, res) => {
    const requested = Number(req.query.limit);
    const limit = Number.isFinite(requested)
      ? Math.max(1, Math.min(Math.floor(requested), 200))
      : 50;
    const deliveries = options.deliveryLog
      ? await options.deliveryLog.list(limit)
      : [];
    res.setHeader("cache-control", "no-store");
    res.json({ deliveries });
  });

  router.put("/", async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const current = await readCredentials(options);
    const next: NotificationCredentials = {
      ...current,
      gmail: current.gmail ? { ...current.gmail } : {},
    };

    if ("provider" in body) {
      if (body.provider !== "smtp" && body.provider !== "gmail") {
        return res.status(400).json({ error: "invalid_provider" });
      }
      next.provider = body.provider;
    }
    if ("enabled" in body) {
      if (typeof body.enabled !== "boolean") {
        return res.status(400).json({ error: "invalid_enabled" });
      }
      next.enabled = body.enabled;
    }
    if ("from" in body) {
      const from = cleanText(body.from);
      if (from && !looksLikeAddress(from)) {
        return res.status(400).json({ error: "invalid_from" });
      }
      next.from = from;
    }
    if ("replyTo" in body) {
      const replyTo = cleanText(body.replyTo);
      if (replyTo && !looksLikeAddress(replyTo)) {
        return res.status(400).json({ error: "invalid_reply_to" });
      }
      next.replyTo = replyTo;
    }
    if ("gmail" in body) {
      const gmail = (body.gmail ?? {}) as Record<string, unknown>;
      if ("clientId" in gmail) {
        const clientId = cleanText(gmail.clientId, 300);
        if (clientId && clientId.length < 10) {
          return res.status(400).json({ error: "invalid_client_id" });
        }
        if (clientId) next.gmail!.clientId = clientId;
        else delete next.gmail!.clientId;
      }
      if ("clientSecret" in gmail) {
        // Write-only: an empty string keeps the stored secret, `null` clears it.
        if (gmail.clientSecret === null) {
          delete next.gmail!.clientSecret;
        } else {
          const secret = cleanText(gmail.clientSecret, 300);
          if (secret) next.gmail!.clientSecret = secret;
        }
      }
    }

    // The instance language is a workspace setting, not a mail credential: it
    // also drives the dashboard, so it is written through the store.
    if ("language" in body) {
      const requested = normalizeEmailLocale(body.language);
      if (!requested) return res.status(400).json({ error: "invalid_language" });
      if (!options.store.patchSettings) {
        return res.status(503).json({ error: "settings_unavailable" });
      }
      await options.store.patchSettings({ locale: requested });
    }

    next.updatedAt = now();
    await writeNotificationCredentials(options.credentialsPath, next);
    res.setHeader("cache-control", "no-store");
    res.json(await statusPayload(req, options));
  });

  router.delete("/gmail", async (req, res) => {
    const current = await readCredentials(options);
    if (current.gmail) {
      delete current.gmail.refreshToken;
      delete current.gmail.account;
      delete current.gmail.connectedAt;
      delete current.gmail.lastError;
    }
    // Fall back to SMTP so an existing relay keeps delivering.
    current.provider = "smtp";
    current.updatedAt = now();
    await writeNotificationCredentials(options.credentialsPath, current);
    res.setHeader("cache-control", "no-store");
    res.json(await statusPayload(req, options));
  });

  router.post("/google/start", async (req, res) => {
    const current = await readCredentials(options);
    const gmail = current.gmail ?? {};
    if (!gmail.clientId || !gmail.clientSecret) {
      return res.status(400).json({ error: "gmail_not_configured" });
    }
    const requested = absoluteHttpUrl((req.body ?? {}).redirectUri);
    const redirectUri = requested ?? callbackUrl(req, options);
    const state = crypto.randomBytes(32).toString("base64url");
    current.pendingGoogle = { state, redirectUri, createdAt: now() };
    current.updatedAt = now();
    await writeNotificationCredentials(options.credentialsPath, current);
    res.setHeader("cache-control", "no-store");
    res.json({
      url: googleAuthUrl({
        clientId: gmail.clientId,
        redirectUri,
        state,
        ...(cleanText((req.body ?? {}).loginHint)
          ? { loginHint: cleanText((req.body ?? {}).loginHint)! }
          : {}),
      }),
      redirectUri,
    });
  });

  // Unauthenticated by design: Google's redirect carries no dashboard cookie.
  // The single-use state stored above is the credential for this exchange.
  router.get("/google/callback", async (req, res) => {
    const current = await readCredentials(options);
    const pending = current.pendingGoogle;
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const denied = typeof req.query.error === "string" ? cleanText(req.query.error) : undefined;

    const finish = (status: string, reason?: string) => {
      let origin = options.publicBaseUrl?.replace(/\/+$/, "");
      if (!origin) {
        try {
          origin = pending ? new URL(pending.redirectUri).origin : undefined;
        } catch {
          origin = undefined;
        }
      }
      const query = new URLSearchParams({
        tab: "email",
        google: status,
        ...(reason ? { reason } : {}),
      }).toString();
      res.redirect(302, `${origin ? `${origin}/` : "/"}?${query}`);
    };

    if (!pending || !state || !sameSecret(state, pending.state)) {
      return finish("error", "state");
    }
    if (now() - pending.createdAt > GOOGLE_AUTH_PENDING_TTL_MS) {
      delete current.pendingGoogle;
      await writeNotificationCredentials(options.credentialsPath, current);
      return finish("error", "expired");
    }
    if (denied) {
      delete current.pendingGoogle;
      await writeNotificationCredentials(options.credentialsPath, current);
      return finish("error", "denied");
    }
    if (!code) return finish("error", "missing_code");
    const gmail = current.gmail ?? {};
    if (!gmail.clientId || !gmail.clientSecret) {
      delete current.pendingGoogle;
      await writeNotificationCredentials(options.credentialsPath, current);
      return finish("error", "gmail_not_configured");
    }

    try {
      const tokens = await exchangeGoogleCode(
        {
          clientId: gmail.clientId,
          clientSecret: gmail.clientSecret,
          code,
          redirectUri: pending.redirectUri,
        },
        { fetchImpl: options.fetchImpl, now: options.now },
      );
      if (!tokens.refreshToken) {
        throw new Error("Google returned no refresh token; revoke access and retry");
      }
      const account = await fetchGoogleAccount(tokens.accessToken, {
        fetchImpl: options.fetchImpl,
        now: options.now,
      });
      current.gmail = {
        ...gmail,
        refreshToken: tokens.refreshToken,
        ...(account?.email ? { account: account.email } : {}),
        connectedAt: now(),
      };
      delete current.gmail.lastError;
      current.provider = "gmail";
      current.enabled = true;
      if (!current.from && account?.email) {
        current.from = `MultiVibe <${account.email}>`;
      }
      delete current.pendingGoogle;
      current.updatedAt = now();
      await writeNotificationCredentials(options.credentialsPath, current);
      return finish("connected");
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 300);
      current.gmail = { ...gmail, lastError: message };
      delete current.pendingGoogle;
      current.updatedAt = now();
      await writeNotificationCredentials(options.credentialsPath, current);
      return finish("error", "exchange");
    }
  });

  router.post("/test", async (req, res) => {
    const auth = getAuth(req);
    const user = auth?.userId ? await options.store.findUser(auth.userId) : undefined;
    const requested = cleanText((req.body ?? {}).to);
    // Fall back to the signed-in admin, then to the connected mailbox: a legacy
    // admin-token session has no user record, and sending the check to the
    // mailbox that will deliver the real emails is the useful default.
    const stored = await readStored(options);
    const to = requested ?? user?.email ?? stored?.gmail?.account;
    if (!to) return res.status(400).json({ error: "missing_recipient" });

    const config = await resolveMailConfig({
      credentialsPath: options.credentialsPath,
      appUrl: options.publicBaseUrl,
      loadLocale: options.loadLocale,
      // Same relay the panel reports on, not a second read of the environment.
      ...(options.env ? { env: options.env } : {}),
    });
    const service = createNotificationService({
      loadConfig: async () => config,
      ...(options.transport ? { transport: options.transport } : {}),
      ...(options.deliveryLog ? { deliveryLog: options.deliveryLog } : {}),
    });
    const result = await service.sendNotification(
      { to, type: "test_email", data: {} },
      user?.name,
    );
    res.setHeader("cache-control", "no-store");
    res.json({
      result,
      provider: config.kind === "gmail" ? "gmail" : "smtp",
      from: config.from,
    });
  });

  /**
   * Service announcement for every connected client: maintenance, a new model,
   * a renewal campaign. Stored once in the shared channel and merged into each
   * member's view instead of being copied per member.
   */
  router.post("/announce", (req, res) => {
    const title = cleanText(req.body?.title, 120);
    const message = cleanText(req.body?.message, 500);
    const requested = cleanText(req.body?.severity, 16);
    const severity: InAppSeverity =
      requested === "success" || requested === "warning" || requested === "error" || requested === "info"
        ? requested
        : "info";
    const type = cleanText(req.body?.type, 60) ?? "service.announcement";
    const ttlSeconds = Number(req.body?.ttlSeconds);
    if (!title || !message) {
      return res.status(400).json({ error: "title_and_message_required" });
    }
    const center = options.center ?? notificationCenter;
    const notification = center.publish({
      channel: BROADCAST_CHANNEL,
      type,
      severity,
      title,
      message,
      ...(Number.isFinite(ttlSeconds) && ttlSeconds > 0
        ? { expiresAt: now() + Math.min(ttlSeconds, 30 * 24 * 60 * 60) * 1000 }
        : {}),
    });
    res.setHeader("cache-control", "no-store");
    res.status(201).json({ notification });
  });

  return router;
}
