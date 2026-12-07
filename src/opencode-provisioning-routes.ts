import crypto from "node:crypto";
import express from "express";
import type { RequestHandler } from "express";
import type { AccountStore } from "./store.js";
import {
  buildOpenCodeConfig,
  buildOpenCodeManifest,
  normalizeOrigin,
  openCodeModelsFromEdge,
  renderDeviceApprovalPage,
  type OpenCodeDeviceAuthorization,
  type OpenCodeModel,
  OPENCODE_DEVICE_PATH,
  OPENCODE_DEVICE_TOKEN_PATH,
  OPENCODE_MANIFEST_PATH,
} from "./opencode-provisioning.js";
import {
  resolveQuotaIdentity,
  type ConfiguredQuotaKey,
} from "./quota-surface-routes.js";
import { trimTrailingSlashes } from "./string-utils.js";

/** The application label dashboard keys created by the device flow carry. */
export const OPENCODE_APPLICATION = "opencode";

export type OpenCodeProvisioningStore = Pick<
  AccountStore,
  "getCachedAccounts" | "getCachedProxyApiKeys" | "getCachedUsers" | "addProxyApiKey" | "deleteProxyApiKey"
>;

export type OpenCodeMember = { userId?: string };

export type OpenCodeProvisioningOptions = {
  store: OpenCodeProvisioningStore;
  configuredKeys?: ConfiguredQuotaKey[];
  adminToken?: string;
  /** Internal edge base URL used to read the catalog with the caller's key. */
  edgeBaseUrl: string;
  /** Absolute public origin. Defaults to the request's forwarded origin. */
  publicOrigin?: string;
  /** Shared device authorization state; the approval router uses the same one. */
  devices: {
    create(): OpenCodeDeviceAuthorization;
    approve(
      code: string,
      binding: { userId?: string; application?: string; apiKey: string },
    ): "approved" | "unknown" | "expired" | "already_resolved";
    deny(code: string): "denied" | "unknown" | "expired" | "already_resolved";
    validate(code: string): "approvable" | "unknown" | "expired" | "already_resolved";
    poll(deviceCode: string):
      | { status: "pending" }
      | { status: "slow_down"; intervalSeconds: number }
      | { status: "approved"; apiKey: string }
      | { status: "denied" }
      | { status: "expired" }
      | { status: "consumed" }
      | { status: "unknown" };
  };
  /** Resolves the dashboard session, when the caller has one. */
  memberForRequest?: (req: express.Request) => OpenCodeMember | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Applied to token polling, where every client is expected to call. */
  rateLimit?: RequestHandler;
  /** Applied to device creation, which no legitimate client does in a loop. */
  createRateLimit?: RequestHandler;
  /** Test seam: returns the models the key may use. */
  loadModels?: (apiKey: string) => Promise<OpenCodeModel[]>;
};

function tokenFromRequest(req: express.Request): string | undefined {
  const direct = req.header("x-api-key");
  if (direct) return direct;
  const authorization = req.header("authorization");
  if (!authorization) return undefined;
  return authorization.match(/^Bearer\s+(.+)$/i)?.[1];
}

function isLoopbackHost(host: string): boolean {
  const name = host
    .replace(/:\d+$/u, "")
    .replace(/^\[|\]$/gu, "")
    .toLowerCase();
  return name === "localhost" || name === "127.0.0.1" || name === "::1" || name.endsWith(".localhost");
}

/**
 * The scheme the client used.
 *
 * The control plane is always reached over loopback, so `req.protocol` says
 * `http` even when the public hop was HTTPS. A proxy that terminates TLS
 * reports it in `x-forwarded-proto`; when that header is absent, a loopback host
 * is a local instance and everything else is assumed to be served over HTTPS.
 * A plain-HTTP deployment on a LAN name must pin `MULTIVIBE_OPENCODE_ORIGIN`.
 */
function requestScheme(req: express.Request, host: string): "http" | "https" {
  const forwarded = (req.header("x-forwarded-proto") ?? "").split(",")[0].trim().toLowerCase();
  if (forwarded === "http" || forwarded === "https") return forwarded;
  return isLoopbackHost(host) ? "http" : "https";
}

function forwardedOrigin(req: express.Request): string | undefined {
  const host = (req.header("x-forwarded-host") ?? req.header("host") ?? "")
    .split(",")[0]
    .trim();
  if (!host || !/^[a-z0-9.:\[\]-]+$/iu.test(host)) return undefined;
  try {
    return normalizeOrigin(`${requestScheme(req, host)}://${host}`);
  } catch {
    return undefined;
  }
}

function unauthorized(res: express.Response, message = "A MultiVibe proxy API key is required."): void {
  res
    .status(401)
    .set("www-authenticate", 'Bearer realm="multivibe"')
    .json({ error: { message, type: "authentication_error" } });
}

function deviceError(res: express.Response, status: number, error: string, description: string): void {
  res.setHeader("cache-control", "no-store");
  res.status(status).json({ error, error_description: description });
}

/**
 * Headers for the approval page and its POSTs. The page must never be framed:
 * a framed approval is the standard device-flow clickjacking vector.
 */
function approvalHeaders(res: express.Response): void {
  res.setHeader("cache-control", "no-store");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader(
    "content-security-policy",
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
}

function newProxyApiKey(): { id: string; key: string } {
  return {
    id: crypto.randomUUID(),
    key: `mv_${crypto.randomBytes(32).toString("base64url")}`,
  };
}

/**
 * Resolves the public origin the manifest advertises.
 *
 * An operator can pin it; otherwise the request's forwarded origin is used, so
 * a self-hosted instance needs no configuration and a proxied deployment keeps
 * the hostname the client actually called.
 */
export function openCodeOriginFor(
  req: express.Request,
  options: Pick<OpenCodeProvisioningOptions, "publicOrigin">,
): string {
  const pinned = options.publicOrigin?.trim() || process.env.MULTIVIBE_OPENCODE_ORIGIN?.trim();
  if (pinned) return normalizeOrigin(pinned);
  const forwarded = forwardedOrigin(req);
  if (forwarded) return forwarded;
  throw new Error("Cannot determine the public origin for the OpenCode manifest");
}

/**
 * Public discovery, device authorization and the authenticated remote config.
 *
 * Nothing here holds account state: the device flow only mints a dashboard API
 * key owned by the approving member, and the config document is rebuilt from
 * the edge catalog for every request.
 */
export function createOpenCodeProvisioningRouter(
  options: OpenCodeProvisioningOptions,
): express.Router {
  const router = express.Router();
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetchImpl ?? fetch;
  const limiter = options.rateLimit ?? ((_req, _res, next) => next());
  const createLimiter = options.createRateLimit ?? limiter;

  const loadModels =
    options.loadModels ??
    (async (apiKey: string): Promise<OpenCodeModel[]> => {
      const response = await fetchImpl(`${trimTrailingSlashes(options.edgeBaseUrl)}/v1/models`, {
        headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) {
        throw new Error(`MultiVibe model catalog returned ${response.status}`);
      }
      return openCodeModelsFromEdge(await response.json());
    });

  router.get(OPENCODE_MANIFEST_PATH, (req, res) => {
    res.setHeader("cache-control", "no-store");
    try {
      res.json(buildOpenCodeManifest(openCodeOriginFor(req, options)));
    } catch (error: any) {
      res.status(503).json({ error: error?.message ?? "OpenCode discovery is unavailable" });
    }
  });

  router.get("/opencode/device", (req, res) => {
    const member = options.memberForRequest?.(req) ?? null;
    // The code is never taken from the URL. A prefilled code would let a link
    // get an attacker's pending login approved by a signed-in member.
    approvalHeaders(res);
    res.type("html").send(renderDeviceApprovalPage({ signedIn: Boolean(member) }));
  });

  router.post(OPENCODE_DEVICE_PATH, createLimiter, (req, res) => {
    const authorization = options.devices.create();
    const origin = (() => {
      try {
        return openCodeOriginFor(req, options);
      } catch {
        return undefined;
      }
    })();
    const verification = `${origin ?? ""}/opencode/device`;
    res.setHeader("cache-control", "no-store");
    res.status(201).json({
      device_code: authorization.deviceCode,
      user_code: authorization.userCode,
      verification_uri: verification,
      expires_in: Math.max(60, Math.floor((authorization.expiresAt - now()) / 1000)),
      interval: authorization.intervalSeconds,
    });
  });

  router.post(OPENCODE_DEVICE_TOKEN_PATH, limiter, (req, res) => {
    const deviceCode = typeof req.body?.device_code === "string" ? req.body.device_code.trim() : "";
    if (!deviceCode) {
      return deviceError(res, 400, "invalid_request", "device_code is required");
    }
    const polled = options.devices.poll(deviceCode);
    switch (polled.status) {
      case "approved":
        res.setHeader("cache-control", "no-store");
        return res.json({ api_key: polled.apiKey, token_type: "Bearer" });
      case "pending":
        return deviceError(res, 400, "authorization_pending", "The member has not approved this login yet.");
      case "slow_down":
        return deviceError(res, 400, "slow_down", "Poll less often.");
      case "denied":
        return deviceError(res, 400, "access_denied", "This login was denied.");
      case "expired":
        return deviceError(res, 400, "expired_token", "This login expired; run the command again.");
      case "consumed":
        return deviceError(res, 400, "invalid_grant", "This login already issued its key.");
      default:
        return deviceError(res, 400, "invalid_grant", "Unknown device authorization.");
    }
  });

  router.get("/v1/opencode/config", async (req, res) => {
    const token = tokenFromRequest(req);
    const identity = resolveQuotaIdentity(options.store, options, token);
    if (!identity) return unauthorized(res);
    let models: OpenCodeModel[];
    try {
      models = await loadModels(token!);
    } catch (error: any) {
      res.setHeader("cache-control", "no-store");
      return res.status(502).json({
        error: {
          message: error?.message ?? "The MultiVibe model catalog is unavailable.",
          type: "api_error",
        },
      });
    }
    let baseUrl: string;
    try {
      baseUrl = openCodeOriginFor(req, options);
    } catch (error: any) {
      res.setHeader("cache-control", "no-store");
      return res.status(503).json({
        error: { message: error?.message ?? "Cannot determine the public origin.", type: "api_error" },
      });
    }
    res.setHeader("cache-control", "no-store");
    res.json(buildOpenCodeConfig({ baseUrl, models }));
  });

  return router;
}

/**
 * The browser page and the approval endpoint.
 *
 * The page is public so a signed-out member can be told to sign in; every state
 * change requires the dashboard session the `/admin` mount already enforces.
 */
export function createOpenCodeApprovalRouter(
  options: OpenCodeProvisioningOptions,
): express.Router {
  const router = express.Router();
  const now = options.now ?? Date.now;
  const body = express.urlencoded({ extended: false, limit: "8kb" });

  const wantsHtml = (req: express.Request): boolean =>
    !(req.header("accept") ?? "").includes("application/json") &&
    req.header("content-type")?.includes("form-urlencoded") === true;

  router.post("/device/approve", body, async (req, res) => {
    approvalHeaders(res);
    const member = options.memberForRequest?.(req) ?? null;
    const code = typeof req.body?.code === "string" ? req.body.code : "";
    if (!member) {
      res.status(401);
      if (wantsHtml(req)) {
        return res.type("html").send(
          renderDeviceApprovalPage({ code, error: "Sign in to the dashboard first.", signedIn: false }),
        );
      }
      return res.json({ error: "Sign in to the dashboard first." });
    }
    if (!code.trim()) {
      res.status(400);
      if (wantsHtml(req)) {
        return res.type("html").send(
          renderDeviceApprovalPage({ code, error: "The code shown in your terminal is required.", signedIn: true }),
        );
      }
      return res.json({ error: "The code shown in your terminal is required." });
    }

    const validation = options.devices.validate(code);
    if (validation !== "approvable") {
      const message =
        validation === "expired"
          ? "This code expired. Run the command again."
          : validation === "already_resolved"
            ? "This code was already used."
            : "Unknown code. Check the value shown in your terminal.";
      res.status(validation === "unknown" ? 404 : 409);
      if (wantsHtml(req)) {
        return res.type("html").send(renderDeviceApprovalPage({ code, error: message, signedIn: true }));
      }
      return res.json({ error: message });
    }

    const created = newProxyApiKey();
    const userId = member.userId;
    try {
      await options.store.addProxyApiKey({
        id: created.id,
        application: OPENCODE_APPLICATION,
        key: created.key,
        createdAt: now(),
        ...(userId ? { ownerId: userId } : {}),
      });
    } catch {
      res.status(500);
      return res.json({ error: "Could not create the API key." });
    }

    const outcome = options.devices.approve(code, {
      ...(userId ? { userId } : {}),
      application: OPENCODE_APPLICATION,
      apiKey: created.key,
    });
    if (outcome !== "approved") {
      await options.store.deleteProxyApiKey(created.id).catch(() => undefined);
      const message =
        outcome === "expired"
          ? "This code expired. Run the command again."
          : outcome === "already_resolved"
            ? "This code was already used."
            : "Unknown code. Check the value shown in your terminal.";
      res.status(outcome === "unknown" ? 404 : 409);
      if (wantsHtml(req)) {
        return res.type("html").send(renderDeviceApprovalPage({ code, error: message, signedIn: true }));
      }
      return res.json({ error: message });
    }

    res.setHeader("cache-control", "no-store");
    if (wantsHtml(req)) {
      return res.type("html").send(
        renderDeviceApprovalPage({
          code,
          notice: "Approved. Return to your terminal; OpenCode is connecting.",
          signedIn: true,
        }),
      );
    }
    res.status(201).json({ approved: true, application: OPENCODE_APPLICATION });
  });

  router.post("/device/deny", body, (req, res) => {
    approvalHeaders(res);
    const member = options.memberForRequest?.(req) ?? null;
    const code = typeof req.body?.code === "string" ? req.body.code : "";
    if (!member) {
      res.status(401);
      if (wantsHtml(req)) {
        return res.type("html").send(
          renderDeviceApprovalPage({ code, error: "Sign in to the dashboard first.", signedIn: false }),
        );
      }
      return res.json({ error: "Sign in to the dashboard first." });
    }
    const outcome = options.devices.deny(code);
    res.setHeader("cache-control", "no-store");
    if (outcome === "expired") {
      res.status(409);
      if (wantsHtml(req)) {
        return res.type("html").send(
          renderDeviceApprovalPage({ code, error: "This code expired. Nothing was approved.", signedIn: true }),
        );
      }
      return res.json({ error: "This code expired." });
    }
    if (outcome === "unknown") {
      res.status(404);
      if (wantsHtml(req)) {
        return res.type("html").send(
          renderDeviceApprovalPage({ code, error: "Unknown code. Check your terminal.", signedIn: true }),
        );
      }
      return res.json({ error: "Unknown code." });
    }
    if (outcome === "already_resolved") {
      res.status(409);
      if (wantsHtml(req)) {
        return res.type("html").send(
          renderDeviceApprovalPage({
            code,
            error: "This code was already approved and its key is active. Revoke it from the dashboard instead.",
            signedIn: true,
          }),
        );
      }
      return res.json({ error: "This code was already approved." });
    }
    if (wantsHtml(req)) {
      return res.type("html").send(
        renderDeviceApprovalPage({
          notice: "Rejected. The terminal will report that the login was denied.",
          signedIn: true,
        }),
      );
    }
    res.json({ denied: true });
  });

  return router;
}
