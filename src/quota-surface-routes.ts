import crypto from "node:crypto";
import express from "express";
import type { AccountStore } from "./store.js";
import type { User } from "./types.js";
import {
  buildQuotaSurface,
  renderAnthropicOAuthUsage,
  renderCodexWhamUsage,
  renderCopilotUser,
  renderDeepSeekBalance,
  renderGeminiUserQuota,
  renderLiteLlmKeyInfo,
  renderNativeSubscription,
  renderNativeUsage,
  renderOpenRouterCredits,
  renderOpenRouterKey,
  renderQuotaV1,
  renderWellKnown,
  renderZaiQuotaLimit,
  type QuotaSurface,
  type QuotaSurfaceIdentity,
  type QuotaSurfaceStore,
} from "./quota-surface.js";

export type ConfiguredQuotaKey = { application: string; key: string };

export type QuotaSurfaceRouterOptions = {
  /** Only cached reads are used; the router never mutates the store. */
  store: Pick<AccountStore, "getCachedAccounts" | "getCachedProxyApiKeys" | "getCachedUsers">;
  configuredKeys?: ConfiguredQuotaKey[];
  /** Legacy operator token; grants the shared pool view. */
  adminToken?: string;
  now?: () => number;
};

type ResolvedQuotaIdentity = QuotaSurfaceIdentity & { user?: User };

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function tokenFromRequest(req: express.Request): string | undefined {
  const direct = req.header("x-api-key");
  if (direct) return direct;
  const authorization = req.header("authorization");
  if (!authorization) return undefined;
  return authorization.match(/^Bearer\s+(.+)$/i)?.[1];
}

/**
 * A key names its owner. Environment keys and admin-managed dashboard keys have
 * no owner and read the shared pool; a member key is scoped to the accounts and
 * subscription that member may use.
 */
export function resolveQuotaIdentity(
  store: Pick<AccountStore, "getCachedProxyApiKeys" | "getCachedUsers">,
  options: Pick<QuotaSurfaceRouterOptions, "configuredKeys" | "adminToken">,
  token: string | undefined,
): ResolvedQuotaIdentity | null {
  if (!token) return null;
  if (options.adminToken && safeEqual(token, options.adminToken)) {
    return { kind: "pool", application: "admin", label: "MultiVibe admin" };
  }
  for (const configured of options.configuredKeys ?? []) {
    if (safeEqual(token, configured.key)) {
      return { kind: "pool", application: configured.application };
    }
  }
  const stored = store
    .getCachedProxyApiKeys()
    .find((entry) => typeof entry.key === "string" && safeEqual(token, entry.key));
  if (!stored) return null;
  if (!stored.ownerId) {
    return { kind: "pool", application: stored.application };
  }
  const user = store
    .getCachedUsers()
    .find((candidate) => candidate.id === stored.ownerId);
  if (!user || user.status !== "active") return null;
  return {
    kind: "member",
    userId: user.id,
    application: stored.application,
    label: user.name?.trim() || user.email,
    user,
  };
}

function surfaceStore(
  store: Pick<AccountStore, "getCachedAccounts" | "getCachedUsers">,
): QuotaSurfaceStore {
  return {
    accounts: store.getCachedAccounts(),
    users: store.getCachedUsers(),
    settings: {},
  };
}

function unauthorized(res: express.Response): void {
  res
    .status(401)
    .set("www-authenticate", 'Bearer realm="multivibe"')
    .json({ error: { message: "A MultiVibe proxy API key is required.", type: "authentication_error" } });
}

/**
 * Read-only compatibility surface for usage, quota and subscription reporting.
 * Every route answers from the same normalized snapshot so the adapters cannot
 * disagree with each other or with routing.
 */
export function createQuotaSurfaceRouter(
  options: QuotaSurfaceRouterOptions,
): express.Router {
  const router = express.Router();
  const now = options.now ?? Date.now;

  const withSurface = (
    render: (surface: QuotaSurface, identity: ResolvedQuotaIdentity) => unknown,
  ) => (req: express.Request, res: express.Response) => {
    const identity = resolveQuotaIdentity(options.store, options, tokenFromRequest(req));
    if (!identity) return unauthorized(res);
    const surface = buildQuotaSurface(
      surfaceStore(options.store),
      identity,
      now(),
    );
    res.set("cache-control", "no-store");
    res.json(render(surface, identity));
  };

  router.get(
    "/v1/quota",
    withSurface((surface) => renderQuotaV1(surface)),
  );
  router.get(
    "/v1/key",
    withSurface((surface) => renderOpenRouterKey(surface)),
  );
  router.get(
    "/v1/credits",
    withSurface((surface) => renderOpenRouterCredits(surface)),
  );
  router.get(
    "/v1/usage",
    withSurface((surface) => renderNativeUsage(surface)),
  );
  router.get(
    "/v1/subscription",
    withSurface((surface) => renderNativeSubscription(surface)),
  );
  router.get(
    "/backend-api/wham/usage",
    withSurface((surface) => renderCodexWhamUsage(surface)),
  );
  router.get(
    "/api/oauth/usage",
    withSurface((surface) => renderAnthropicOAuthUsage(surface)),
  );
  router.get(
    "/user/balance",
    withSurface((surface) => renderDeepSeekBalance(surface)),
  );
  router.get(
    "/key/info",
    withSurface((surface, identity) => renderLiteLlmKeyInfo(surface, identity.application)),
  );
  router.get(
    "/api/monitor/usage/quota/limit",
    withSurface((surface) => renderZaiQuotaLimit(surface)),
  );
  router.get(
    "/copilot_internal/user",
    withSurface((surface) => renderCopilotUser(surface)),
  );
  // The Gemini CLI path contains a literal colon, which Express would parse as
  // a route parameter, so it is matched as an expression.
  router.post(
    /^\/v1internal:retrieveUserQuota\/?$/u,
    withSurface((surface) => renderGeminiUserQuota(surface)),
  );
  router.get(
    /^\/v1internal:retrieveUserQuota\/?$/u,
    withSurface((surface) => renderGeminiUserQuota(surface)),
  );

  router.get("/.well-known/llm-provider.json", (_req, res) => {
    res.set("cache-control", "no-store");
    res.json(renderWellKnown());
  });

  return router;
}
