import os from "node:os";
import path from "node:path";
import {
  DEFAULT_TOKEN_DURATION,
  parseCloudflareAccessApplications,
} from "./cloudflare-access.js";

function finiteAtLeast(
  value: string | undefined,
  fallback: number,
  minimum: number,
) {
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed)
    ? Math.max(minimum, Math.floor(parsed))
    : fallback;
}

export const PORT = Number(process.env.PORT ?? 1455);
export const HOST = process.env.HOST?.trim() || undefined;
/** When enabled, Node owns only the control plane and Rust owns `/v1`. */
export const MULTIVIBE_CONTROL_PLANE = true;
export const CONTROL_PLANE_PORT = Number(
  process.env.CONTROL_PLANE_PORT ?? 1456,
);
export const V1_EDGE_PORT = Number(process.env.V1_EDGE_PORT ?? 1455);
export const V1_EDGE_BASE_URL =
  process.env.V1_EDGE_BASE_URL ?? `http://127.0.0.1:${V1_EDGE_PORT}`;
export const V1_EDGE_INTERNAL_JOB_TOKEN =
  process.env.V1_EDGE_INTERNAL_JOB_TOKEN ?? "";
export const MULTIVIBE_HOST_APPLICATION =
  (process.env.MULTIVIBE_HOST_APPLICATION ?? "false") === "true";
export const MULTIVIBE_HOST_UPDATER_BINARY =
  process.env.MULTIVIBE_HOST_UPDATER_BINARY?.trim() || undefined;
export const STORE_PATH = process.env.STORE_PATH ?? "/data/accounts.json";
export const HOST_HARNESS_HOME_DIRECTORY =
  process.env.HOST_HARNESS_HOME_DIRECTORY?.trim() || os.homedir();
export const HOST_HARNESS_INTEGRATIONS_STATE_PATH =
  process.env.HOST_HARNESS_INTEGRATIONS_STATE_PATH ??
  path.resolve(path.dirname(STORE_PATH), "host-harness-integrations.json");
export const MODULES_PATH =
  process.env.MODULES_PATH ?? path.join(path.dirname(STORE_PATH), "modules");
export const BUNDLED_SECURITY_MODULE_PATH =
  process.env.BUNDLED_SECURITY_MODULE_PATH ?? path.resolve("modules/security");
export const OAUTH_STATE_PATH =
  process.env.OAUTH_STATE_PATH ?? "/data/oauth-state.json";
export const TRACE_FILE_PATH =
  process.env.TRACE_FILE_PATH ?? "/data/requests-trace.jsonl";
export const TRACE_STATS_HISTORY_PATH =
  process.env.TRACE_STATS_HISTORY_PATH ?? "/data/requests-stats-history.jsonl";
/**
 * Daily carbon-intensity snapshots per European grid and the per-runtime daily
 * emission rollups. Kept next to the account store.
 */
export const CARBON_DB_PATH =
  process.env.CARBON_DB_PATH ?? path.resolve(path.dirname(STORE_PATH), "carbon.sqlite");
/** Complete days fetched once at startup when the snapshot is still missing. */
export const CARBON_BACKFILL_DAYS =
  Math.max(1, Math.min(Number(process.env.CARBON_BACKFILL_DAYS) || 2, 60));
/** Persisted runtime models.dev metadata snapshot (best effort, no secrets). */
export const SDK_MODELS_DEV_CACHE_PATH =
  process.env.SDK_MODELS_DEV_CACHE_PATH ??
  path.resolve(path.dirname(STORE_PATH), "models-dev-catalog.json");
/** Persisted last successful provider `/models` discovery per account. */
export const SDK_LIVE_MODEL_CACHE_PATH =
  process.env.SDK_LIVE_MODEL_CACHE_PATH ??
  path.resolve(path.dirname(STORE_PATH), "live-model-catalog.json");
export const ANONYMOUS_USAGE_STATE_PATH =
  process.env.ANONYMOUS_USAGE_STATE_PATH ?? "/data/anonymous-usage-state.json";
export const ANONYMOUS_USAGE_API_BASE_URL =
  process.env.ANONYMOUS_USAGE_API_BASE_URL ?? "https://api.multivibe.cloud";
/** Opt-in community benchmarks report. Disabled unless explicitly enabled. */
export const COMMUNITY_BENCHMARKS_ENABLED =
  (process.env.COMMUNITY_BENCHMARKS_ENABLED ?? "").trim().toLowerCase() === "true";
export const COMMUNITY_BENCHMARKS_API_BASE_URL =
  process.env.COMMUNITY_BENCHMARKS_API_BASE_URL ?? ANONYMOUS_USAGE_API_BASE_URL;
export const COMMUNITY_BENCHMARKS_STATE_PATH =
  process.env.COMMUNITY_BENCHMARKS_STATE_PATH ?? "/data/community-report-state.json";
export const MULTIVIBE_CLOUD_AUTH_BASE_URL =
  (process.env.MULTIVIBE_CLOUD_AUTH_BASE_URL ?? "https://auth.multivibe.cloud").replace(/\/+$/, "");
export const MULTIVIBE_CLOUD_API_BASE_URL =
  (process.env.MULTIVIBE_CLOUD_API_BASE_URL ?? "https://app.multivibe.cloud").replace(/\/+$/, "");
export const MULTIVIBE_CLOUD_INFERENCE_BASE_URL =
  (process.env.MULTIVIBE_CLOUD_INFERENCE_BASE_URL ?? "https://api.multivibe.cloud").replace(/\/+$/, "");
export const MULTIVIBE_CLOUD_REDIRECT_URI =
  process.env.MULTIVIBE_CLOUD_REDIRECT_URI ?? "http://127.0.0.1:1455/admin/cloud/oauth/callback";
export const MULTIVIBE_CLOUD_PRIVACY_MODE = (() => {
  const value = process.env.MULTIVIBE_CLOUD_PRIVACY_MODE ?? "standard";
  if (value !== "standard" && value !== "confidential_verified") {
    throw new Error("MULTIVIBE_CLOUD_PRIVACY_MODE must be standard or confidential_verified");
  }
  return value;
})();
/** Public attestation roots and exact approved measurements; never learned from Cloud at runtime. */
export const MULTIVIBE_CONFIDENTIAL_INFERENCE_TRUST_POLICY =
  process.env.MULTIVIBE_CONFIDENTIAL_INFERENCE_TRUST_POLICY;
export const CODEX_PROJECTS_PATH =
  process.env.CODEX_PROJECTS_PATH ?? "/data/codex-projects.json";
export const JOBS_DB_PATH = process.env.JOBS_DB_PATH ?? "/data/jobs.sqlite";
export const JOB_WORKER_CONCURRENCY = Math.max(
  1,
  Number(process.env.JOB_WORKER_CONCURRENCY ?? 16),
);
// Request and response bodies are intentionally never captured: the trace
// journal must never contain conversation content. This is a product guarantee,
// not an environment toggle, so the operator cannot turn it on for members.
export const TRACE_INCLUDE_HEADERS =
  (process.env.TRACE_INCLUDE_HEADERS ?? "false") === "true"; // values are sanitized before persistence
export const USAGE_STALE_WHILE_REVALIDATE =
  (process.env.USAGE_STALE_WHILE_REVALIDATE ?? "true") !== "false";
export const USAGE_STALE_MAX_AGE_MS = Math.max(
  0,
  Number(process.env.USAGE_STALE_MAX_AGE_MS ?? 30 * 60_000),
);
/** Background quota checks run even when no inference request is in flight. */
export const USAGE_REFRESH_INTERVAL_MS = finiteAtLeast(
  process.env.USAGE_REFRESH_INTERVAL_MS,
  10 * 60_000,
  1_000,
);
export const MODELS_STALE_WHILE_REVALIDATE =
  (process.env.MODELS_STALE_WHILE_REVALIDATE ?? "true") !== "false";
export const MODELS_STALE_MAX_AGE_MS = Math.max(
  0,
  Number(process.env.MODELS_STALE_MAX_AGE_MS ?? 30 * 60_000),
);
export const REQUEST_BODY_LIMIT = process.env.REQUEST_BODY_LIMIT ?? "100mb";
export const TRACE_RETENTION_MAX = Math.max(
  100,
  Number(process.env.TRACE_RETENTION_MAX ?? 1000),
); // Number of recent requests to keep with full text (metadata kept forever in history)
export const CHATGPT_BASE_URL =
  process.env.CHATGPT_BASE_URL ?? "https://chatgpt.com";
export const REALTIME_PROVIDER =
  process.env.REALTIME_PROVIDER === "openai-compatible"
    ? "openai-compatible"
    : "openai";
export const REALTIME_WEBRTC_CALL_URL =
  process.env.REALTIME_WEBRTC_CALL_URL ?? "";
export const REALTIME_REQUEST_TIMEOUT_MS = Math.max(
  1_000,
  Number(process.env.REALTIME_REQUEST_TIMEOUT_MS ?? 30_000),
);
export const MISTRAL_BASE_URL =
  process.env.MISTRAL_BASE_URL ?? "https://api.mistral.ai";
// Provider routes append `/v1/...`, so this is the API root before `/v1`.
export const OPENCODE_BASE_URL =
  process.env.OPENCODE_BASE_URL ?? "https://opencode.ai/zen";
export const OPENCODE_CONSOLE_URL =
  process.env.OPENCODE_CONSOLE_URL ?? "https://opencode.ai/console";
export const OPENCODE_OAUTH_CLIENT_ID =
  process.env.OPENCODE_OAUTH_CLIENT_ID ?? "opencode-cli";
export const UPSTREAM_PATH =
  process.env.UPSTREAM_PATH ?? "/backend-api/codex/responses";
export const UPSTREAM_COMPACT_PATH =
  process.env.UPSTREAM_COMPACT_PATH ?? "/backend-api/codex/responses/compact";
export const MISTRAL_UPSTREAM_PATH =
  process.env.MISTRAL_UPSTREAM_PATH ?? "/v1/responses";
export const MISTRAL_COMPACT_UPSTREAM_PATH =
  process.env.MISTRAL_COMPACT_UPSTREAM_PATH ?? "/v1/responses/compact";
export const ZAI_BASE_URL = process.env.ZAI_BASE_URL ?? "https://api.z.ai";
export const ZAI_UPSTREAM_PATH =
  process.env.ZAI_UPSTREAM_PATH ?? "/api/coding/paas/v4/chat/completions";
export const ZAI_COMPACT_UPSTREAM_PATH =
  process.env.ZAI_COMPACT_UPSTREAM_PATH ?? "/api/coding/paas/v4/chat/completions";
export const ZAI_MODELS_PATH =
  process.env.ZAI_MODELS_PATH ?? "/api/paas/v4/models";
export const XAI_BASE_URL =
  process.env.XAI_BASE_URL ?? "https://cli-chat-proxy.grok.com/v1";
export const XAI_RESPONSES_PATH =
  process.env.XAI_RESPONSES_PATH ?? "/responses";
export const XAI_CHAT_COMPLETIONS_PATH =
  process.env.XAI_CHAT_COMPLETIONS_PATH ?? "/chat/completions";
export const XAI_MODELS_PATH = process.env.XAI_MODELS_PATH ?? "/models";
export const XAI_OAUTH_ISSUER =
  process.env.XAI_OAUTH_ISSUER ?? "https://auth.x.ai";
export const XAI_OAUTH_CLIENT_ID =
  process.env.XAI_OAUTH_CLIENT_ID ??
  "b1a00492-073a-47ea-816f-4c329264a828";
export const XAI_OAUTH_SCOPES = (
  process.env.XAI_OAUTH_SCOPES ??
  [
    "openid",
    "profile",
    "email",
    "offline_access",
    "grok-cli:access",
    "api:access",
    "conversations:read",
    "conversations:write",
    "workspaces:read",
    "workspaces:write",
  ].join(" ")
)
  .split(/[,\s]+/)
  .map((scope) => scope.trim())
  .filter(Boolean);
export const XAI_CLIENT_VERSION =
  process.env.XAI_CLIENT_VERSION ?? "0.2.114";
export const XAI_CLIENT_IDENTIFIER =
  process.env.XAI_CLIENT_IDENTIFIER ?? "grok-pager";
export const XAI_TOKEN_AUTH =
  process.env.XAI_TOKEN_AUTH ?? "xai-grok-cli";
export const XAI_USER_AGENT =
  process.env.XAI_USER_AGENT ??
  `grok-pager/${XAI_CLIENT_VERSION} grok-shell/${XAI_CLIENT_VERSION} (${os.platform()}; ${os.arch()})`;
export const XAI_AUTH_PATH =
  process.env.XAI_AUTH_PATH ?? `${os.homedir()}/.grok/auth.json`;
export const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? "";
export const ARTIFICIAL_ANALYSIS_API_KEY = process.env.ARTIFICIAL_ANALYSIS_API_KEY ?? "";
export const CODEX_PROJECT_REGISTRATION_TOKEN =
  process.env.CODEX_PROJECT_REGISTRATION_TOKEN ?? ADMIN_TOKEN;
export const CODEX_SESSION_AFFINITY =
  (process.env.CODEX_SESSION_AFFINITY ?? "false") === "true";
export const CODEX_SESSION_AFFINITY_TTL_MS = finiteAtLeast(
  process.env.CODEX_SESSION_AFFINITY_TTL_MS,
  60 * 60_000,
  1_000,
);
export const CODEX_SESSION_AFFINITY_MAX_ENTRIES = (() => {
  const value = Number(process.env.CODEX_SESSION_AFFINITY_MAX_ENTRIES ?? 10_000);
  return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 10_000;
})();
export const INFERENCE_IDEMPOTENCY_TTL_MS = finiteAtLeast(
  process.env.INFERENCE_IDEMPOTENCY_TTL_MS,
  5 * 60_000,
  1_000,
);
export const INFERENCE_IDEMPOTENCY_IN_FLIGHT_TIMEOUT_MS = finiteAtLeast(
  process.env.INFERENCE_IDEMPOTENCY_IN_FLIGHT_TIMEOUT_MS,
  5 * 60_000,
  1_000,
);
export const INFERENCE_IDEMPOTENCY_MAX_ENTRIES = finiteAtLeast(
  process.env.INFERENCE_IDEMPOTENCY_MAX_ENTRIES,
  1_000,
  1,
);
export const INFERENCE_IDEMPOTENCY_MAX_BYTES = finiteAtLeast(
  process.env.INFERENCE_IDEMPOTENCY_MAX_BYTES,
  32 * 1024 * 1024,
  1_024,
);
export const INFERENCE_IDEMPOTENCY_MAX_RESPONSE_BYTES = finiteAtLeast(
  process.env.INFERENCE_IDEMPOTENCY_MAX_RESPONSE_BYTES,
  1024 * 1024,
  1_024,
);
export const PROXY_API_KEY = process.env.PROXY_API_KEY ?? "";
export const PROXY_API_KEYS = process.env.PROXY_API_KEYS ?? "";
/** Opt-in: only an explicit "true" lets the admin mint Access credentials. */
export const CLOUDFLARE_ACCESS_PROVISIONING =
  (process.env.CLOUDFLARE_ACCESS_PROVISIONING ?? "").trim().toLowerCase() ===
  "true";
export const CLOUDFLARE_ACCOUNT_ID =
  process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || undefined;
export const CLOUDFLARE_API_TOKEN =
  process.env.CLOUDFLARE_API_TOKEN?.trim() || undefined;
export const CLOUDFLARE_ACCESS_TOKEN_DURATION =
  process.env.CLOUDFLARE_ACCESS_TOKEN_DURATION?.trim() || DEFAULT_TOKEN_DURATION;
const cloudflareAccessApps = parseCloudflareAccessApplications(
  process.env.CLOUDFLARE_ACCESS_APPS,
);
export const CLOUDFLARE_ACCESS_APPS = cloudflareAccessApps.applications;
export const CLOUDFLARE_ACCESS_APPS_ERROR = cloudflareAccessApps.error;
export const CLAUDE_CODE_MODEL =
  process.env.CLAUDE_CODE_MODEL ?? "gpt-5.6-luna";
export const CLAUDE_CODE_FAST_MODEL =
  process.env.CLAUDE_CODE_FAST_MODEL ?? "gpt-5.4-mini";
export const MAX_ACCOUNT_RETRY_ATTEMPTS = Math.max(
  1,
  Number(process.env.MAX_ACCOUNT_RETRY_ATTEMPTS ?? 10),
);
export const MAX_UPSTREAM_RETRIES = Math.max(
  0,
  Number(process.env.MAX_UPSTREAM_RETRIES ?? 5),
);
export const UPSTREAM_BASE_DELAY_MS = Math.max(
  100,
  Number(process.env.UPSTREAM_BASE_DELAY_MS ?? 2000),
);
export const HANG_RETRY_INTERVAL_MS = Math.max(
  1000,
  Number(process.env.HANG_RETRY_INTERVAL_MS ?? 10_000),
);
export const HANG_RETRY_MAX_DURATION_MS = Math.max(
  5000,
  Number(process.env.HANG_RETRY_MAX_DURATION_MS ?? 120_000),
);
export const PI_USER_AGENT = `pi (${os.platform()} ${os.release()}; ${os.arch()})`;
export const MODELS_CLIENT_VERSION =
  process.env.MODELS_CLIENT_VERSION ?? "0.144.1";
// Luna expects requests made with a ChatGPT OAuth token to identify as Codex.
// Keep the runtime and model-discovery identity on the same Codex client version.
export const CODEX_CLI_ORIGINATOR = "codex_cli_rs";
export const CODEX_CLI_USER_AGENT = `codex_cli_rs/${MODELS_CLIENT_VERSION}`;

export const PROXY_MODELS = (
  process.env.PROXY_MODELS ?? "gpt-5.3-codex,gpt-5.2-codex,gpt-5-codex"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
export const MODELS_CACHE_MS = Number(
  process.env.MODELS_CACHE_MS ?? 10 * 60_000,
);

export const TOKEN_REFRESH_MARGIN_MS = Number(
  process.env.TOKEN_REFRESH_MARGIN_MS ?? 60_000,
);

export const ACCOUNT_FLUSH_INTERVAL_MS = Number(
  process.env.ACCOUNT_FLUSH_INTERVAL_MS ?? 5_000,
);

// EXCLUDED_PROVIDER_MODELS: exclude a model from being routed to a specific provider.
// Format: "provider1:modelA,provider1:modelB,provider2:modelC"
// Example: "openai-compatible:gpt-5-codex,mistral:codestral-latest"
// This is useful when multiple providers expose a model with the same name and you
// want to ensure routing only targets the intended provider.
export const EXCLUDED_PROVIDER_MODELS = (
  process.env.EXCLUDED_PROVIDER_MODELS ?? ""
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .reduce((map, entry) => {
    const colonIdx = entry.indexOf(":");
    if (colonIdx <= 0) return map; // skip malformed entries
    const provider = entry.slice(0, colonIdx).trim();
    const model = entry.slice(colonIdx + 1).trim().toLowerCase();
    if (!provider || !model) return map;
    if (!map.has(provider)) map.set(provider, new Set());
    map.get(provider)!.add(model);
    return map;
  }, new Map<string, Set<string>>());

// Empty response retry configuration
export const EMPTY_RESPONSE_BLOCK_THRESHOLD = Math.max(
  1,
  Number(process.env.EMPTY_RESPONSE_BLOCK_THRESHOLD ?? 3),
);
export const EMPTY_RESPONSE_BLOCK_DURATION_MS = Math.max(
  5_000,
  Number(process.env.EMPTY_RESPONSE_BLOCK_DURATION_MS ?? 30_000),
);
export const EMPTY_RESPONSE_WINDOW_MS = Math.max(
  60_000,
  Number(process.env.EMPTY_RESPONSE_WINDOW_MS ?? 5 * 60_000),
);

export const MODEL_NOT_FOUND_BLOCK_DURATION_MS = Math.max(
  60_000,
  Number(process.env.MODEL_NOT_FOUND_BLOCK_DURATION_MS ?? 60 * 60_000),
);

// --- Marketplace billing ----------------------------------------------------
/**
 * Official marketplace broker. The integration stays inert until an admin
 * enrolls the instance, so a default URL costs nothing: it only pre-fills the
 * enrollment target. Point `MULTIVIBE_MARKETPLACE_URL` at a self-hosted broker
 * or at an empty value to disable marketplace enrollment entirely.
 */
export const DEFAULT_MARKETPLACE_URL = "https://marketplace.multivibe.cloud";
export const MARKETPLACE_URL = (
  process.env.MULTIVIBE_MARKETPLACE_URL?.trim() || DEFAULT_MARKETPLACE_URL
).replace(/\/+$/, "");
/** Instance credentials (instance id + secret), mode 0600, never in accounts.json. */
export const MARKETPLACE_SECRET_PATH =
  process.env.MULTIVIBE_MARKETPLACE_SECRET_PATH ??
  path.resolve(path.dirname(STORE_PATH), "payments-credentials.json");
/** Outbox polling interval while billing is enabled. */
export const MARKETPLACE_POLL_INTERVAL_MS = Math.max(
  15_000,
  Number(process.env.MULTIVIBE_MARKETPLACE_POLL_INTERVAL_MS ?? 60_000),
);
/** Per-request timeout for broker calls. */
export const MARKETPLACE_REQUEST_TIMEOUT_MS = Math.max(
  2_000,
  Number(process.env.MULTIVIBE_MARKETPLACE_REQUEST_TIMEOUT_MS ?? 15_000),
);

// --- Transactional email (SMTP) --------------------------------------------
/**
 * Account emails are opt-in. SMTP comes from the environment; a Google
 * Workspace / Gmail mailbox can alternatively be connected from the dashboard,
 * which stores its OAuth client and refresh token in a 0600 file outside
 * `accounts.json`.
 */
export const MULTIVIBE_SMTP_ENABLED =
  (process.env.MULTIVIBE_SMTP_ENABLED ?? "").trim().toLowerCase() === "true";
export const SMTP_HOST = process.env.SMTP_HOST?.trim() || undefined;
export const SMTP_PORT = Math.min(
  65_535,
  finiteAtLeast(process.env.SMTP_PORT, 587, 1),
);
/** true = implicit TLS (usually 465); false = STARTTLS is required. */
export const SMTP_SECURE =
  (process.env.SMTP_SECURE ?? "").trim().toLowerCase() === "true";
export const SMTP_USER = process.env.SMTP_USER?.trim() || undefined;
/** Secret. Never logged; empty keeps unauthenticated local relays usable. */
export const SMTP_PASSWORD = process.env.SMTP_PASSWORD || undefined;
export const SMTP_FROM =
  process.env.SMTP_FROM?.trim() || "MultiVibe <no-reply@multivibe.cloud>";
export const SMTP_REPLY_TO = process.env.SMTP_REPLY_TO?.trim() || undefined;
/**
 * Dashboard-chosen email settings (provider, sender, Google OAuth client and
 * refresh token). Kept outside `accounts.json` in a 0600 file: the store is
 * exported to admins, these values must never appear in a dump or a log.
 */
export const NOTIFICATION_CREDENTIALS_PATH =
  process.env.NOTIFICATION_CREDENTIALS_PATH ??
  path.resolve(path.dirname(STORE_PATH), "notification-credentials.json");
/**
 * Append-only history of account emails this instance attempted to send. It
 * holds routing metadata only (recipient, type, outcome), never message bodies.
 */
export const NOTIFICATION_DELIVERY_LOG_PATH =
  process.env.NOTIFICATION_DELIVERY_LOG_PATH ??
  path.resolve(path.dirname(STORE_PATH), "notification-deliveries.jsonl");
/**
 * Onboarding product-tip emails. They are on by default once account email is
 * configured; set this to `false` to keep the journey off on this instance.
 */
export const MULTIVIBE_ONBOARDING_EMAILS =
  (process.env.MULTIVIBE_ONBOARDING_EMAILS ?? "").trim().toLowerCase() !== "false";
/**
 * Weekly usage recap. It is on by default once account email is configured and
 * goes out on Sunday at 18:00 in the server timezone; set this to `false` to
 * keep it off on this instance.
 */
export const MULTIVIBE_WEEKLY_DIGEST =
  (process.env.MULTIVIBE_WEEKLY_DIGEST ?? "").trim().toLowerCase() !== "false";
/**
 * Annual usage review, sent on December 24 at 10:00 in the server timezone. It
 * is on by default once account email is configured; set this to `false` to
 * keep it off on this instance.
 */
export const MULTIVIBE_YEARLY_RECAP =
  (process.env.MULTIVIBE_YEARLY_RECAP ?? "").trim().toLowerCase() !== "false";
/**
 * Monthly promotional subscription offers. They only go out when an
 * administrator has published enabled plans with a price and the member's own
 * prepaid pay-as-you-go spend beats the recommended plan. Promotional email is
 * opt-in on this instance: set this to exactly `true` to enable the sender.
 */
export const MULTIVIBE_SUBSCRIPTION_NUDGE =
  (process.env.MULTIVIBE_SUBSCRIPTION_NUDGE ?? "").trim().toLowerCase() === "true";
/**
 * Low-balance alert. It is on by default for every member with a credit limit;
 * set this to `false` to keep the sender off on this instance.
 */
export const MULTIVIBE_LOW_BALANCE_ALERTS =
  (process.env.MULTIVIBE_LOW_BALANCE_ALERTS ?? "").trim().toLowerCase() !== "false";
/**
 * Exact public dashboard URL used to build the Google OAuth redirect URI. Must
 * match what is registered in Google Cloud, which rejects loopback unless the
 * client is a Desktop type; set it when the dashboard is proxied.
 */
export const PUBLIC_DASHBOARD_URL = process.env.MULTIVIBE_PUBLIC_URL?.trim().replace(/\/+$/, "") || undefined;
