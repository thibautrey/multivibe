import express from "express";
import crypto from "node:crypto";
import { rateLimit } from "express-rate-limit";
import { ADMIN_RATE_LIMIT_OPTIONS } from "../../http-rate-limit.js";
import type { AccountStore } from "../../store.js";
import type { User, UserQuota } from "../../types.js";
import { getAuth, requireAdmin } from "../../auth-context.js";
import { adminTokenLoginState, hasUsableAdminAccount } from "../../admin-token-login.js";
import { notifyUserEvent } from "../../notifications/service.js";
import type { NotificationEvent, NotificationResult } from "../../notifications/types.js";
import { issuePasswordReset, type IssuedPasswordReset } from "../../password-reset.js";
import { parseMonthlyCreditUpdate } from "../../monthly-credit.js";
import {
  hashPassword,
  isValidEmail,
  isValidPassword,
  newInvite,
  normalizeEmail,
  normalizePlan,
  passwordResetPath,
  publicUser,
} from "../../users.js";

/** Send an account email; injectable so tests never touch a mailbox. */
export type AdminUserNotifier = (
  store: Pick<AccountStore, "findUser">,
  userId: string,
  event: NotificationEvent,
) => Promise<NotificationResult>;

type CreateUsersRouterOptions = {
  store: AccountStore;
  /** Public dashboard origin for email links; defaults to the request origin. */
  publicBaseUrl?: string;
  notifyUser?: AdminUserNotifier;
  /** Issue the dashboard session for the administrator created by `/claim`. */
  startSession?: (req: express.Request, res: express.Response, user: User) => void;
};

/**
 * Public dashboard origin, matching the other admin routers. The edge
 * terminates TLS and proxies over loopback, so the request alone reports
 * `http`; prefer the configured public URL, then the forwarded scheme.
 */
function dashboardOrigin(req: express.Request, publicBaseUrl?: string): string {
  const configured = publicBaseUrl?.replace(/\/+$/, "");
  if (configured) return configured;
  const forwarded = req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  const protocol = forwarded === "https" || forwarded === "http" ? forwarded : req.protocol;
  return `${protocol}://${req.get("host") ?? "localhost"}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function cleanName(value: unknown): string | undefined {
  const name = typeof value === "string" ? value.trim().slice(0, 120) : "";
  return name || undefined;
}

function cleanRole(value: unknown): "admin" | "member" | undefined {
  return value === "admin" || value === "member" ? value : undefined;
}

/** Empty means unrestricted. Model ids keep their provider prefix. */
function cleanAllowedModels(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const model = entry.trim().slice(0, 200);
    if (!model || model === "__proto__" || model === "constructor" || model === "prototype") continue;
    seen.add(model);
    if (seen.size >= 1000) break;
  }
  return [...seen];
}

function cleanStatus(value: unknown): "active" | "suspended" | undefined {
  return value === "active" || value === "suspended" ? value : undefined;
}

/**
 * Optional cap on a member's simultaneous inference requests.
 *
 * Empty, `null` and `0` all mean "no cap". Anything else must be a positive
 * integer; the edge clamps to the same ceiling, so a value that slips past this
 * helper can never become an unbounded number.
 */
function parseConcurrency(value: unknown): { value?: number } | { error: true } {
  if (value === null || value === undefined || value === "") return {};
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > 1024
  ) {
    return { error: true };
  }
  if (value === 0) return {};
  return { value };
}

function mergeQuota(existing: UserQuota, raw: Record<string, unknown>): UserQuota {
  const next: UserQuota = { ...existing };
  if (raw.period === "day" || raw.period === "month" || raw.period === "total") {
    next.period = raw.period;
  }
  for (const key of ["creditUsd", "maxTokens", "maxRequests"] as const) {
    if (!(key in raw)) continue;
    const value = raw[key];
    if (value === null || value === "") {
      delete next[key];
      continue;
    }
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0) continue;
    if (numeric === 0 && key !== "creditUsd") {
      delete next[key];
      continue;
    }
    next[key] = numeric;
  }
  return next;
}

function invitePath(token: string): string {
  return `/?invite=${encodeURIComponent(token)}`;
}

export function createAdminUsersRouter({
  store,
  publicBaseUrl,
  notifyUser = notifyUserEvent,
  startSession,
}: CreateUsersRouterOptions) {
  const router = express.Router();
  router.use(rateLimit(ADMIN_RATE_LIMIT_OPTIONS));
  router.use(requireAdmin);

  /**
   * Tell the member an administrator credited their account. Delivery is best
   * effort and never blocks or fails the admin request: the notifier resolves
   * its own settings and reports failures in its result.
   */
  const notifyCredit = (
    req: express.Request,
    userId: string,
    data: { amountUsd: number; balanceUsd?: number; note?: string },
  ) => {
    const event: NotificationEvent = {
      type: "credit_added",
      data: {
        ...data,
        ctaUrl: `${dashboardOrigin(req, publicBaseUrl)}/?tab=billing`,
      },
    };
    void notifyUser(store, userId, event).catch(() => undefined);
  };

  /**
   * Automatic invitation email. The caller still receives the single-use link,
   * so an unconfigured or failing mailbox never blocks account creation; the
   * result is returned to the dashboard so it can say whether to share the link
   * manually.
   */
  const sendInvite = async (
    req: express.Request,
    user: User,
    invite: ReturnType<typeof newInvite>,
  ): Promise<NotificationResult> => {
    const event: NotificationEvent = {
      type: "member_invite",
      data: {
        inviteUrl: `${dashboardOrigin(req, publicBaseUrl)}${invitePath(invite.token)}`,
        expiresAt: invite.expiresAt,
      },
    };
    try {
      return await notifyUser(store, user.id, event);
    } catch {
      return { status: "failed", type: "member_invite", error: "notification_failed" };
    }
  };

  /**
   * Administrator-triggered recovery email. The link is returned as well so an
   * instance without mail delivery can still hand the member a working URL.
   */
  const sendPasswordReset = async (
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

  const activeAdmins = () =>
    store
      .getCachedUsers()
      .filter((user) => user.role === "admin" && user.status === "active");

  router.get("/", (_req, res) => {
    res.setHeader("cache-control", "no-store");
    res.json({
      users: store.getCachedUsers().map(publicUser),
      // The dashboard shows the token-login state next to the account list so
      // an admin can see when the legacy credential has been retired.
      adminTokenLogin: adminTokenLoginState(
        store.getCachedUsers(),
        store.getCachedSettings(),
      ),
    });
  });

  /**
   * Turn the legacy token-only session into a real administrator account.
   * Instance configuration and history live outside the user record, so the
   * conversion only adds credentials and a user identity; no account, key,
   * alias, setting or trace is rewritten.
   */
  router.post("/claim", async (req, res) => {
    const auth = getAuth(req);
    if (!auth) return res.status(401).json({ error: "unauthorized" });
    if (auth.userId) return res.status(409).json({ error: "session_already_linked" });
    if (hasUsableAdminAccount(store.getCachedUsers())) {
      return res.status(409).json({ error: "admin_account_exists" });
    }
    const body = asRecord(req.body);
    const email = normalizeEmail(body.email);
    if (!isValidEmail(email)) return res.status(400).json({ error: "invalid_email" });
    if (await store.findUserByEmail(email)) {
      return res.status(409).json({ error: "email_in_use" });
    }
    const password = typeof body.password === "string" ? body.password : "";
    if (!isValidPassword(password)) {
      return res.status(400).json({ error: "weak_password" });
    }
    const now = Date.now();
    const name = cleanName(body.name);
    const user: User = {
      id: crypto.randomUUID(),
      email,
      ...(name ? { name } : {}),
      role: "admin",
      status: "active",
      password: await hashPassword(password),
      quota: { period: "month" },
      usage: { periodStart: undefined, requests: 0, tokens: 0, costUsd: 0, updatedAt: now },
      createdAt: now,
      updatedAt: now,
      lastLoginAt: now,
    };
    await store.addUser(user);
    startSession?.(req, res, user);
    res.status(201).json({
      user: publicUser(user),
      // The new credential retires the token form under the automatic policy.
      adminTokenLogin: adminTokenLoginState(
        store.getCachedUsers(),
        store.getCachedSettings(),
      ),
    });
  });

  router.post("/", async (req, res) => {
    const body = asRecord(req.body);
    const email = normalizeEmail(body.email);
    if (!isValidEmail(email)) return res.status(400).json({ error: "invalid_email" });
    if (await store.findUserByEmail(email)) {
      return res.status(409).json({ error: "email_in_use" });
    }
    const password = typeof body.password === "string" ? body.password : "";
    if (password && !isValidPassword(password)) {
      return res.status(400).json({ error: "weak_password" });
    }
    const invite = password ? undefined : newInvite();
    const now = Date.now();
    const quota = mergeQuota({ period: "month" }, asRecord(body.quota));
    const plan = normalizePlan(body.plan);
    if ("allowedModels" in body && !Array.isArray(body.allowedModels)) {
      return res.status(400).json({ error: "invalid_allowed_models" });
    }
    const allowedModels = cleanAllowedModels(body.allowedModels);
    const concurrency = parseConcurrency(body.maxConcurrentRequests);
    if ("error" in concurrency) {
      return res.status(400).json({ error: "invalid_max_concurrent_requests" });
    }
    const monthlyCredit = "monthlyCredit" in body
      ? parseMonthlyCreditUpdate(body.monthlyCredit)
      : undefined;
    if (monthlyCredit && !monthlyCredit.ok) {
      return res.status(400).json({ error: "invalid_monthly_credit" });
    }
    const user: User = {
      id: crypto.randomUUID(),
      email,
      ...(cleanName(body.name) ? { name: cleanName(body.name)! } : {}),
      role: cleanRole(body.role) ?? "member",
      status: "active",
      ...(password ? { password: await hashPassword(password) } : {}),
      quota,
      ...(plan ? { plan } : {}),
      ...(allowedModels?.length ? { allowedModels } : {}),
      ...(concurrency.value ? { maxConcurrentRequests: concurrency.value } : {}),
      ...(monthlyCredit?.ok && monthlyCredit.value
        ? { monthlyCredit: monthlyCredit.value }
        : {}),
      usage: { periodStart: undefined, requests: 0, tokens: 0, costUsd: 0, updatedAt: now },
      createdAt: now,
      updatedAt: now,
      ...(invite
        ? {
            invite: {
              tokenHash: invite.tokenHash,
              createdAt: now,
              expiresAt: invite.expiresAt,
            },
          }
        : {}),
    };
    await store.addUser(user);
    const settled = monthlyCredit?.ok && monthlyCredit.value?.enabled
      ? await store.applyMonthlyCredit(user.id)
      : undefined;
    const created = settled?.user ?? user;
    const inviteEmail = invite ? await sendInvite(req, created, invite) : undefined;
    res.status(201).json({
      user: publicUser(created),
      ...(invite ? { invitePath: invitePath(invite.token), inviteToken: invite.token } : {}),
      ...(inviteEmail ? { inviteEmail } : {}),
    });
  });

  router.patch("/:id", async (req, res) => {
    const id = req.params.id;
    const before = await store.findUser(id);
    if (!before) return res.status(404).json({ error: "not_found" });
    const body = asRecord(req.body);
    const auth = getAuth(req);
    const patch: Partial<User> = {};

    if ("email" in body) {
      const email = normalizeEmail(body.email);
      if (!isValidEmail(email)) return res.status(400).json({ error: "invalid_email" });
      const conflict = await store.findUserByEmail(email);
      if (conflict && conflict.id !== id) {
        return res.status(409).json({ error: "email_in_use" });
      }
      patch.email = email;
      // A pending recovery link was mailed to the previous address.
      if (email !== before.email) patch.passwordReset = null;
    }
    if ("name" in body) {
      const name = cleanName(body.name);
      patch.name = name;
    }
    if ("role" in body) {
      const role = cleanRole(body.role);
      if (!role) return res.status(400).json({ error: "invalid_role" });
      if (
        before.role === "admin" &&
        role !== "admin" &&
        activeAdmins().filter((user) => user.id !== id).length === 0
      ) {
        return res.status(409).json({ error: "last_admin" });
      }
      patch.role = role;
    }
    if ("status" in body) {
      const status = cleanStatus(body.status);
      if (!status) return res.status(400).json({ error: "invalid_status" });
      if (
        before.role === "admin" &&
        status !== "active" &&
        activeAdmins().filter((user) => user.id !== id).length === 0
      ) {
        return res.status(409).json({ error: "last_admin" });
      }
      if (auth?.userId === id && status !== "active") {
        return res.status(409).json({ error: "cannot_suspend_self" });
      }
      patch.status = status;
    }
    if ("password" in body) {
      const password = typeof body.password === "string" ? body.password : "";
      if (!password) {
        patch.password = undefined;
      } else {
        if (!isValidPassword(password)) {
          return res.status(400).json({ error: "weak_password" });
        }
        patch.password = await hashPassword(password);
        patch.invite = null;
        patch.passwordReset = null;
      }
    }
    if ("quota" in body) {
      patch.quota = mergeQuota(before.quota, asRecord(body.quota));
    }
    if ("plan" in body) {
      // `null` or `{ mode: "usage" }` removes the subscription windows.
      patch.plan = normalizePlan(body.plan) ?? { mode: "usage" };
      if (!patch.plan.windows?.length) patch.plan = { mode: patch.plan.mode };
      // A manual edit never erases the Stripe link: an administrator lowering a
      // quota must not hide a subscription that keeps charging the member.
      if (before.plan?.subscription) {
        patch.plan = { ...patch.plan, subscription: before.plan.subscription };
      }
    }
    if ("allowedModels" in body) {
      const allowedModels = cleanAllowedModels(body.allowedModels);
      if (!allowedModels) return res.status(400).json({ error: "invalid_allowed_models" });
      patch.allowedModels = allowedModels.length ? allowedModels : undefined;
    }
    if ("maxConcurrentRequests" in body) {
      const concurrency = parseConcurrency(body.maxConcurrentRequests);
      if ("error" in concurrency) {
        return res.status(400).json({ error: "invalid_max_concurrent_requests" });
      }
      patch.maxConcurrentRequests = concurrency.value;
    }
    if ("monthlyCredit" in body) {
      const parsed = parseMonthlyCreditUpdate(body.monthlyCredit, before.monthlyCredit);
      if (!parsed.ok) return res.status(400).json({ error: "invalid_monthly_credit" });
      patch.monthlyCredit = parsed.value;
    }
    // Credential and authority changes invalidate every existing cookie for
    // this user, including one an attacker may have stolen.
    if ("role" in body || "status" in body || "password" in body) {
      patch.sessionVersion = (before.sessionVersion ?? 0) + 1;
    }

    const updated = await store.patchUser(id, patch);
    if (!updated) return res.status(404).json({ error: "not_found" });
    // A quota, plan or status edit can push the remaining credit below the
    // member's thresholds without moving the wallet, so re-evaluate both
    // balance reactions (alert email and automatic top-up).
    const monthlyApplied = await store.applyMonthlyCredit(id);
    store.evaluateLowBalance(id);
    store.evaluateAutoRecharge(id);
    res.json({ user: publicUser(monthlyApplied?.user ?? updated) });
  });

  router.delete("/:id", async (req, res) => {
    const id = req.params.id;
    const auth = getAuth(req);
    if (auth?.userId === id) {
      return res.status(409).json({ error: "cannot_delete_self" });
    }
    const user = await store.findUser(id);
    if (!user) return res.status(404).json({ error: "not_found" });
    if (user.role === "admin" && activeAdmins().filter((entry) => entry.id !== id).length === 0) {
      return res.status(409).json({ error: "last_admin" });
    }
    // Cascade: a deleted user must not leave working credentials behind, and
    // their provider accounts are personal data.
    for (const key of store.getCachedProxyApiKeys()) {
      if (key.ownerId === id) await store.deleteProxyApiKey(key.id);
    }
    for (const account of store.getCachedAccounts()) {
      if (account.ownerId === id) await store.deleteAccount(account.id);
    }
    await store.deleteUser(id);
    res.json({ ok: true });
  });

  router.post("/:id/invite", async (req, res) => {
    const user = await store.findUser(req.params.id);
    if (!user) return res.status(404).json({ error: "not_found" });
    const invite = newInvite();
    const updated = await store.patchUser(user.id, {
      invite: {
        tokenHash: invite.tokenHash,
        createdAt: Date.now(),
        expiresAt: invite.expiresAt,
      },
      // The fresh invitation supersedes any recovery link already sent.
      passwordReset: null,
    });
    const inviteEmail = await sendInvite(req, updated ?? user, invite);
    res.json({
      user: updated ? publicUser(updated) : undefined,
      invitePath: invitePath(invite.token),
      inviteToken: invite.token,
      inviteEmail,
    });
  });

  /**
   * Send a short-lived recovery link. Unlike an invitation it never activates
   * an account, and accepting it replaces the password and closes every open
   * session for that member.
   */
  router.post("/:id/password-reset", async (req, res) => {
    const user = await store.findUser(req.params.id);
    if (!user) return res.status(404).json({ error: "not_found" });
    // A suspended account cannot accept the link, so mailing one would only
    // look like it worked.
    if (user.status !== "active") {
      return res.status(409).json({ error: "user_suspended" });
    }
    const reset = await issuePasswordReset(store, user);
    if (!reset) return res.status(404).json({ error: "not_found" });
    const passwordResetEmail = await sendPasswordReset(req, user, reset);
    const path = passwordResetPath(reset.token);
    res.json({
      passwordResetPath: path,
      // Absolute when the dashboard has a public URL, so a copied link works
      // even when the administrator is browsing on localhost. Without one the
      // dashboard resolves the path against its own origin.
      ...(publicBaseUrl
        ? { passwordResetUrl: `${dashboardOrigin(req, publicBaseUrl)}${path}` }
        : {}),
      passwordResetToken: reset.token,
      passwordResetEmail,
    });
  });

  router.post("/:id/credit", async (req, res) => {
    const user = await store.findUser(req.params.id);
    if (!user) return res.status(404).json({ error: "not_found" });
    const amount = Number(asRecord(req.body).amountUsd);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) {
      return res.status(400).json({ error: "invalid_amount" });
    }
    const updated = await store.grantUserAllowance(user.id, amount, {
      actor: getAuth(req)?.userId ?? "admin",
    });
    if (updated) notifyCredit(req, updated.id, { amountUsd: amount });
    res.json({ user: updated ? publicUser(updated) : undefined });
  });

  // Prepaid balance, kept apart from the period allowance so a purchase never
  // expires with the quota period.
  router.post("/:id/wallet", async (req, res) => {
    const user = await store.findUser(req.params.id);
    if (!user) return res.status(404).json({ error: "not_found" });
    const body = asRecord(req.body);
    const amount = Number(body.amountUsd);
    if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1_000_000) {
      return res.status(400).json({ error: "invalid_amount" });
    }
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 200) : "";
    const updated = await store.adjustUserWallet(user.id, amount, {
      kind: amount > 0 ? "topup" : "debit",
      actor: getAuth(req)?.userId ?? "admin",
      ...(note ? { note } : {}),
    });
    if (!updated) return res.status(400).json({ error: "invalid_amount" });
    // Debits are a correction, not a credit: only additions notify the member.
    if (amount > 0) {
      notifyCredit(req, updated.id, {
        amountUsd: amount,
        balanceUsd: updated.walletUsd ?? 0,
        ...(note ? { note } : {}),
      });
    }
    res.json({
      user: publicUser(updated),
      walletUsd: updated.walletUsd ?? 0,
      ledger: updated.creditLedger ?? [],
    });
  });

  router.get("/:id/credits", async (req, res) => {
    const user = await store.findUser(req.params.id);
    if (!user) return res.status(404).json({ error: "not_found" });
    res.json({
      walletUsd: user.walletUsd ?? 0,
      ledger: user.creditLedger ?? [],
    });
  });

  router.post("/:id/reset-usage", async (req, res) => {
    const user = await store.findUser(req.params.id);
    if (!user) return res.status(404).json({ error: "not_found" });
    const updated = await store.resetUserUsage(user.id);
    res.json({ user: updated ? publicUser(updated) : undefined });
  });

  // Recovery path for a lost device: an admin can revoke a passkey, but the
  // credential can only be created by its owner from their own browser.
  router.delete("/:id/passkeys/:passkeyId", async (req, res) => {
    const user = await store.findUser(req.params.id);
    if (!user) return res.status(404).json({ error: "not_found" });
    const passkeys = (user.passkeys ?? []).filter(
      (passkey) => passkey.id !== req.params.passkeyId,
    );
    const updated = await store.patchUser(user.id, { passkeys });
    res.json({ user: updated ? publicUser(updated) : undefined });
  });

  return router;
}
