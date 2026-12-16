import { modelBenchmarkRoutes } from './model-benchmark-routes.js';
import { createModelBenchmarkClient } from '../../model-benchmarks.js';
import { createCachedModelBenchmarkClient } from '../../model-benchmark-cache.js';
import { GUIDANCE_VERSION, modelNeeds, relevantChoices, recommendedChoices, verifiedCloudCatalog, type GuidanceEntry, type ModelNeed } from '../../model-guidance.js';
import { invoiceOverview } from "../../provider-invoices.js";
import { publishDeviceSignIn } from "../../host/device-signin.js";
import { COPILOT_BASE_URL, requestCopilotDeviceCode, pollCopilotDeviceCode, accountFromCopilotOAuth, trustedCopilotBaseUrl } from "../../github-copilot.js";
import { withVirtualModels } from "../../module-virtual-models.js";
import { ARTIFICIAL_ANALYSIS_API_KEY, MULTIVIBE_CONTROL_PLANE } from "../../config.js";
import { createAuthRateLimiter } from "../../auth-rate-limit.js";
import { rateLimit } from "express-rate-limit";
import { ADMIN_RATE_LIMIT_OPTIONS } from "../../http-rate-limit.js";
import { normalizeAdminTokenLoginMode } from "../../admin-token-login.js";
import { getAuth, ownsResource, scopedUserId, ownsAccount, accountOwnerScope, accountScopeKey } from "../../auth-context.js";
import { trimTrailingSlashes } from "../../string-utils.js";
import { sdkProviderCatalog } from "../../ai-sdk/catalog.js";
import { sdkAccountModels } from "../../ai-sdk/catalog.js";
import type { LiveModelCatalogSource } from "../../ai-sdk/live-model-catalog.js";
import type { ModelMetadataCatalog as ModelsDevCatalog } from "../../model-metadata/catalog.js";
import { validateSdkAccount } from "../../ai-sdk/providers.js";
import express from "express";
import path from "node:path";
import { isIP } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { AccountStore, OAuthStateStore } from "../../store.js";
import type {
  Account,
  CompatibilityMode,
  CapacityProfile,
  ModelAlias,
  ApplicationWebhook,
  ApplicationPolicy,
  UpstreamMode,
  StoreSettings,
  StoredProxyApiKey,
  StoredProxyApiKeyCloudflareAccess,
} from "../../types.js";
import type { CloudflareAccessProvisioner } from "../../cloudflare-access.js";
import type { AnonymousUsageSharingController } from "../../anonymous-usage-sharing.js";
import {
  isUsageRefreshNeeded,
  normalizeProvider,
  refreshUsageIfNeeded,
  tracksSubscriptionQuota,
  USAGE_CACHE_TTL_MS,
} from "../../quota.js";
import type { UsageRefreshCoordinator } from "../../usage-refresh.js";
import {
  accountFromOAuth,
  buildAuthorizationUrl,
  createOAuthState,
  exchangeCodeForToken,
  mergeTokenIntoAccount,
  parseAuthorizationInput,
  pollDeviceCode,
  requestDeviceCode,
  type OAuthConfig,
} from "../../oauth.js";
import { ensureValidToken, isTokenRefreshNeeded } from "../../account-utils.js";
import type { TraceManager } from "../../traces.js";
import { isHiddenTraceRoute } from "../../traces.js";
import { discoverModels } from "../../native-model-catalog.js";
import {
  maybeConsumeScheduledWeeklyReset,
  rateLimitResetCreditRequest,
  scheduleWeeklyReset,
} from "../../rate-limit-reset.js";
import {
  XAI_AUTH_PATH,
  XAI_BASE_URL,
  XAI_OAUTH_CLIENT_ID,
  XAI_OAUTH_ISSUER,
  OPENCODE_BASE_URL,
  USAGE_REFRESH_INTERVAL_MS,
} from "../../config.js";
import {
  accountFromXaiOAuth,
  loadXaiAuthFile,
  pollXaiDeviceCode,
  requestXaiDeviceCode,
} from "../../xai.js";
import {
  accountFromOpenCodeOAuth,
  pollOpenCodeDeviceCode,
  requestOpenCodeDeviceCode,
} from "../../opencode.js";
import type { CodexProjectRegistry } from "../../codex-projects.js";
import { aggregateProjectUsage, addTrace as addProjectTrace, emptyUsage, finalizeUsage } from "../../project-usage.js";
import {
  aggregateSessionUsage,
  sessionTurnsFor,
} from "../../session-usage.js";
import { buildCodexHookInstallCommand } from "../../codex-hook-install.js";
import type { ProxyApiKey } from "../../proxy-api-keys.js";
import {
  evaluateAliasPolicy,
  inferAccountLocation,
  migrateModelAlias,
  parseRoutingHeaders,
  validateSmartAlias,
} from "../../smart-routing.js";
import type { SmartRoutingCoordinator } from "../../smart-routing-routes.js";
import type { ModuleManager } from "../../module-manager.js";
import {
  HostHarnessIntegrationError,
  type HostHarnessIntegrationManager,
} from "../../host/harness-integrations.js";
import {
  ConversationHarnessError,
  type HostConversationHarnessManager,
} from "../../host/conversation-harnesses.js";
import { CODING_ECONOMY_ALIAS_DESCRIPTION, CODING_ECONOMY_PLUGIN } from "../../coding-economy-model.js";
import { buildTaskLedger, buildTaskLedgerEntry } from "../../task-ledger.js";
import { resolveVirtualModels, syncVirtualModelAliases } from "../../virtual-model-registry.js";
import type { HostUpdateController, HostUpdateStatus } from "../../host/update-controller.js";
import type { MultivibeCloudService } from "../../multivibe-cloud.js";
import { fetchCodexQuotaResetForecast, type CodexQuotaResetForecastCache } from "../../quota-reset-forecast.js";
import type { MultivibeTeamSyncService, TeamSyncManifest } from "../../team-sync.js";
import type { ManagedTeamEnrollmentService } from "../../managed-team-enrollment.js";
import type { HostHarnessRuntime } from "../../host/harness-runtime/runtime.js";
import { harnessRuntimeRoutes } from "../../host/harness-runtime/routes.js";
import { instanceRelayRoutes, type InstanceRelay } from "../../host/instance-relay.js";
import { legacyHarnessRun } from "../../host/harness-runtime/legacy.js";
import { isInstallableConversationHarness } from "../../host/conversation-harnesses.js";
import { audioRoutes } from "../../audio-routes.js";
import { carbonRoutes } from "./carbon-routes.js";
import { parseCarbonSettings } from "../../carbon/service.js";
import type { CarbonService } from "../../carbon/service.js";
import { headroomRoutes } from "../../headroom-routes.js";
import type { HeadroomProvisioner } from "../../headroom-provisioner.js";
import { HEADROOM_PLUGIN } from "../../headroom-plugin.js";

const MULTIVIBE_CLOUD_FLOW_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type StoragePaths = {
  accountsPath: string;
  oauthStatePath: string;
  tracePath: string;
  traceStatsHistoryPath: string;
  codexProjectsPath: string;
};

export type AdminRoutesOptions = {
  store: AccountStore;
  oauthStore: OAuthStateStore;
  traceManager: TraceManager;
  codexProjectRegistry: CodexProjectRegistry;
  oauthConfig: OAuthConfig;
  openaiBaseUrl: string;
  mistralBaseUrl: string;
  zaiBaseUrl: string;
  codexProjectRegistrationToken: string;
  configuredProxyApiKeys: ProxyApiKey[];
  storagePaths: StoragePaths;
  smartRouting?: SmartRoutingCoordinator;
  usageRefreshCoordinator?: UsageRefreshCoordinator;
  anonymousUsageSharing?: AnonymousUsageSharingController;
  communityBenchmarks?: AnonymousUsageSharingController;
  hostApplication?: boolean;
  hostHarnessIntegrations?: HostHarnessIntegrationManager;
  hostConversationHarnesses?: HostConversationHarnessManager;
  hostHarnessRuntime?: HostHarnessRuntime;
  instanceRelay?: InstanceRelay;
  moduleManager?: ModuleManager;
  headroomProvisioner?: HeadroomProvisioner;
  hostUpdateController?: HostUpdateController;
  multivibeCloud?: MultivibeCloudService;
  teamSync?: MultivibeTeamSyncService;
  managedTeamEnrollment?: ManagedTeamEnrollmentService;
  appVersion?: string;
  liveModelCatalog?: LiveModelCatalogSource;
  modelsDevCatalog?: ModelsDevCatalog;
  /** Shared with the menu-bar status so both read one cached forecast. */
  quotaResetForecastCache?: Pick<CodexQuotaResetForecastCache, "get">;
  /** Present only when the operator opted into Cloudflare Access provisioning. */
  cloudflareAccess?: CloudflareAccessProvisioner;
  /** Daily European grid snapshots and per-runtime emission estimates. */
  carbon?: CarbonService;
};

function proxyApiKeyPreview(key: string): string {
  if (key.length <= 12) return `${key.slice(0, 4)}••••`;
  return `${key.slice(0, 8)}••••${key.slice(-4)}`;
}

function publicCloudflareAccess(credential: StoredProxyApiKeyCloudflareAccess) {
  return {
    applicationId: credential.applicationId,
    clientId: credential.clientId,
    serviceTokenId: credential.serviceTokenId,
    ...(credential.policyId ? { policyId: credential.policyId } : {}),
    ...(credential.expiresAt ? { expiresAt: credential.expiresAt } : {}),
  };
}

function cloudflareAccessMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeApplicationName(value: unknown): string | null {
  const application = String(value ?? "").trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(application)) return null;
  return application;
}

const PROVIDER_BLOCKED_HOSTNAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.azure.internal",
  "metadata.oraclecloud.internal",
  "instance-data",
]);

function hostParts(hostname: string): { host: string; family: number } {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return { host, family: isIP(host) };
}

/** Cloud metadata endpoints and the link-local range, never a provider. */
function isMetadataOrLinkLocal(hostname: string): boolean {
  const { host, family } = hostParts(hostname);
  if (PROVIDER_BLOCKED_HOSTNAMES.has(host) || host.endsWith(".internal")) return true;
  if (family === 4) {
    const [first, second] = host.split(".").map(Number);
    return first === 0 || (first === 169 && second === 254);
  }
  if (family === 6) return /^fe[89ab]/.test(host);
  return false;
}

/** Loopback, private and carrier-grade-NAT address space. */
function isPrivateHostname(hostname: string): boolean {
  const { host, family } = hostParts(hostname);
  if (isMetadataOrLinkLocal(host)) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local")) return true;
  if (family === 4) {
    const [first, second] = host.split(".").map(Number);
    return (
      first === 10 ||
      first === 127 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) ||
      (first === 100 && second >= 64 && second <= 127)
    );
  }
  if (family === 6) {
    return (
      host === "::1" ||
      host === "::" ||
      host.startsWith("fc") ||
      host.startsWith("fd")
    );
  }
  return false;
}

/**
 * Validate a provider base URL before it reaches an outbound HTTP client.
 * Administrators may target a local runtime; members may only target public
 * hosts, so a member cannot turn the gateway into an internal-network probe.
 * Metadata and link-local targets are refused for everyone.
 */
export function normalizeBaseUrl(
  value: unknown,
  options: { allowPrivate?: boolean } = {},
): string | undefined {
  const raw = String(value ?? "").trim();
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("baseUrl must be an absolute HTTP(S) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("baseUrl must use http or https");
  }
  if (url.username || url.password) {
    throw new Error("baseUrl must not contain credentials");
  }
  if (isMetadataOrLinkLocal(url.hostname)) {
    throw new Error("baseUrl must not target a cloud metadata or link-local address");
  }
  if (!options.allowPrivate && isPrivateHostname(url.hostname)) {
    throw new Error(
      "baseUrl must target a public host; ask an administrator to add a local runtime",
    );
  }
  return trimTrailingSlashes(url.toString());
}

/** The member-facing account form may only submit public health/metrics URLs. */
function assertPublicCapacityProfile(profile: CapacityProfile | undefined): void {
  for (const candidate of [profile?.healthUrl, profile?.metricsUrl]) {
    if (!candidate) continue;
    const url = new URL(candidate);
    if (isPrivateHostname(url.hostname)) {
      throw new Error(
        "capacityProfile URLs must target a public host; ask an administrator to add a local runtime",
      );
    }
  }
}

function normalizeUpstreamMode(value: unknown): UpstreamMode | undefined {
  if (value === "responses") return "responses";
  if (value === "chat/completions") return "chat/completions";
  return undefined;
}

function normalizeCompatibilityMode(
  value: unknown,
): CompatibilityMode | undefined {
  if (value === "auto") return "auto";
  if (value === "responses") return "responses";
  if (value === "chat-completions-bridge")
    return "chat-completions-bridge";
  return undefined;
}

function normalizeCapacityProfile(value: unknown): CapacityProfile | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("capacityProfile must be an object");
  }
  const raw = value as Record<string, unknown>;
  const positive = (key: string, integer = false) => {
    if (raw[key] === undefined || raw[key] === "") return undefined;
    const parsed = Number(raw[key]);
    if (!Number.isFinite(parsed) || parsed <= 0 || (integer && !Number.isInteger(parsed))) {
      throw new Error(`${key} must be a positive ${integer ? "integer" : "number"}`);
    }
    return parsed;
  };
  const endpoint = (key: string) => {
    if (!raw[key]) return undefined;
    const parsed = new URL(String(raw[key]));
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new Error(`${key} must be an HTTP(S) URL without credentials`);
    }
    return parsed.toString();
  };
  return {
    maxConcurrent: positive("maxConcurrent", true),
    prefillTokensPerSecond: positive("prefillTokensPerSecond"),
    decodeTokensPerSecond: positive("decodeTokensPerSecond"),
    contextWindow: positive("contextWindow", true),
    healthUrl: endpoint("healthUrl"),
    metricsUrl: endpoint("metricsUrl"),
  };
}

function parseQueryNumber(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function redact(account: Account) {  const { opencodeHeaders: _opencodeHeaders, opencodeApiKey, ...publicAccount } = account;
  return {
    ...publicAccount,
    opencodeApiKey: opencodeApiKey ? "[redacted]" : undefined,
    accessToken: account.provider === "github-copilot" ? "[redacted]" : account.accessToken ? `${account.accessToken.slice(0, 8)}...` : "",
    refreshToken: account.provider === "github-copilot" ? (account.refreshToken ? "[redacted]" : undefined) : account.refreshToken
      ? `${account.refreshToken.slice(0, 8)}...`
      : undefined,
  };
}

function sanitizeAliasId(value: unknown): string {
  const normalized = String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized[start] === "-") start++;
  while (end > start && normalized[end - 1] === "-") end--;
  return normalized.slice(start, end);
}

function normalizeAliasTargets(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(
    new Set(
      value
        .map((x) => (typeof x === "string" ? x.trim() : ""))
        .filter((x) => x.length > 0),
    ),
  );
}

const EFFORT_TIERS = ["minimal", "low", "medium", "high", "xhigh"] as const;
const EFFORT_TARGET_RE = /^(minimal|low|medium|high|xhigh):(.+)$/;
const MODEL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*(\/[a-zA-Z0-9._-]+)*$/;

type CacheKey = string | number;

/**
 * Memoize a slow read for a short window. The key must change whenever the
 * answer can change (store revision, Cloud session revision, provider set), so
 * a cache entry can never be served to another session or across a settings
 * change. Concurrent callers share one in-flight read, which keeps a burst of
 * dashboard polls down to a single upstream call.
 */
function shortLivedCache<T>(options: {
  ttlMs: number;
  key: () => CacheKey;
  load: () => Promise<T>;
}): () => Promise<T> {
  let cached: { value: T; key: CacheKey; expiresAt: number } | undefined;
  let inFlight: { promise: Promise<T>; key: CacheKey } | undefined;
  return () => {
    const key = options.key();
    if (cached && cached.key === key && Date.now() < cached.expiresAt) {
      return Promise.resolve(cached.value);
    }
    if (inFlight && inFlight.key === key) return inFlight.promise;
    const pending: { promise: Promise<T>; key: CacheKey } = {
      key,
      promise: Promise.resolve(undefined as unknown as T),
    };
    pending.promise = options
      .load()
      .then((value) => {
        // A read that started before a revision change must not populate the
        // cache for the revision that replaced it.
        if (options.key() === key) {
          cached = { value, key, expiresAt: Date.now() + options.ttlMs };
        }
        return value;
      })
      .finally(() => {
        if (inFlight === pending) inFlight = undefined;
      });
    inFlight = pending;
    return pending.promise;
  };
}

function validateAliasTargets(targets: string[]): string | null {
  for (const t of targets) {
    const m = t.match(EFFORT_TARGET_RE);
    if (m) {
      const model = m[2];
      if (!model || !MODEL_NAME_RE.test(model))
        return `Invalid model name after effort prefix in target "${t}"`;
    } else if (!MODEL_NAME_RE.test(t)) {
      return `Invalid target format: "${t}". Expected a model name or effort:model (e.g. xhigh:gpt-5.3-pro)`;
    }
  }
  return null;
}

function parseTraceWindowBounds(query: Record<string, unknown>) {
  return {
    sinceMs: parseQueryNumber(query.sinceMs),
    untilMs: parseQueryNumber(query.untilMs),
  };
}

function filterTracesByWindow<T extends { at: number }>(
  traces: T[],
  sinceMs?: number,
  untilMs?: number,
): T[] {
  return traces.filter((t) => {
    if (typeof sinceMs === "number" && Number.isFinite(sinceMs) && t.at < sinceMs) return false;
    if (typeof untilMs === "number" && Number.isFinite(untilMs) && t.at > untilMs) return false;
    return true;
  });
}

function filterVisibleTraces<T extends { route?: string }>(traces: T[]): T[] {
  return traces.filter((trace) => !isHiddenTraceRoute(trace.route));
}

function isOpenAiEnabledAccount(account: Account | undefined): account is Account {
  return Boolean(account && (account.provider ?? "openai") === "openai" && account.enabled);
}

function normalizeModelLookupKey(model?: string): string {
  const raw = (model ?? "").trim().toLowerCase();
  if (!raw) return "";
  if (!raw.includes("/")) return raw;
  const tail = raw.split("/").pop()?.trim();
  return tail || raw;
}

function formatZipDosTime(date: Date) {
  const year = Math.max(1980, date.getUTCFullYear());
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);
  return {
    dosTime: (hours << 11) | (minutes << 5) | seconds,
    dosDate: ((year - 1980) << 9) | (month << 5) | day,
  };
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    c = CRC32_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function createZipBuffer(files: Array<{ name: string; data: Buffer }>): Buffer {
  const now = formatZipDosTime(new Date());
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf8");
    const data = file.data;
    const crc = crc32(data);
    const compressedSize = data.length;
    const uncompressedSize = data.length;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(now.dosTime, 10);
    localHeader.writeUInt16LE(now.dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressedSize, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(now.dosTime, 12);
    centralHeader.writeUInt16LE(now.dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressedSize, 20);
    centralHeader.writeUInt32LE(uncompressedSize, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + data.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, end]);
}

export function createAdminRouter(options: AdminRoutesOptions) {
  const {
    store,
    oauthStore,
    traceManager,
    codexProjectRegistry,
    oauthConfig,
    openaiBaseUrl,
    mistralBaseUrl,
    zaiBaseUrl,
    codexProjectRegistrationToken,
    configuredProxyApiKeys,
    storagePaths,
    smartRouting,
    moduleManager,
  } = options;

  const {
    readTraceWindow,
    readTraceById,
    readTraceListWindow,
    readTracesLegacy,
    readStatsHistory,
    readStatsHistoryRange,
    getTraceStats,
    buildTraceStats,
    createUsageAggregate,
    addTraceToAggregate,
    finalizeAggregate,
    pageSizeMax,
  } = traceManager;

  const router = express.Router();
  router.use(rateLimit(ADMIN_RATE_LIMIT_OPTIONS));

  /** O(1) changes whenever accounts, settings or aliases change. */
  const storeRevision = (): number => store.getRevision?.() ?? 0;
  const cloudSessionRevision = (): number => options.multivibeCloud?.sessionRevision ?? 0;
  const cloudRevision = (): string => `${cloudSessionRevision()}:${storeRevision()}`;
  /**
   * Only the fields `getAccessibleModels()` actually reads. Keying on the whole
   * store revision would invalidate this cache on every usage write.
   */
  const cloudAccountKey = (): string => {
    const account = (store.getCachedAccounts?.() ?? []).find((entry) => entry.multivibeCloud);
    if (!account) return "none";
    return [
      cloudSessionRevision(),
      account.id,
      account.enabled === false ? "off" : "on",
      account.accessToken ? "token" : "no-token",
      account.expiresAt ?? 0,
      account.state?.needsTokenRefresh ? "needs-refresh" : "fresh",
      account.state?.authBlockedUntil ?? 0,
    ].join("/");
  };

  const cloud = options.multivibeCloud;
  // Cloud status costs four upstream calls and may rotate a token on a GET, so
  // the dashboard polls one cached snapshot per connection generation.
  const cloudStatus = cloud
    ? shortLivedCache({ ttlMs: 45_000, key: cloudSessionRevision, load: () => cloud.getStatus() })
    : undefined;
  const cloudAccessibleModels = cloud
    ? shortLivedCache({
        ttlMs: 45_000,
        key: cloudAccountKey,
        load: () => cloud.getAccessibleModels(),
      })
    : undefined;
  const cloudTeamWorkspace = cloud
    ? shortLivedCache({
        // The workspace depends on the Cloud connection and the local team flag.
        ttlMs: 45_000,
        key: cloudRevision,
        load: () => cloud.teamWorkspace(),
      })
    : undefined;

  // The edge catalog costs one HTTP call and is rebuilt from the same rows for
  // every dashboard mount; one snapshot per store revision is enough.
  const edgeCatalog = shortLivedCache<Awaited<ReturnType<typeof discoverModels>>>({
    ttlMs: 30_000,
    key: storeRevision,
    load: () => discoverModels(store, openaiBaseUrl, mistralBaseUrl, zaiBaseUrl),
  });

  const INVOICE_CACHE_MS = 5 * 60_000;
  type InvoiceOverview = Awaited<ReturnType<typeof invoiceOverview>>;
  const invoiceCache = new Map<string, { expiresAt: number; value: InvoiceOverview }>();
  const invoiceInFlight = new Map<string, Promise<InvoiceOverview>>();

  /**
   * Invoices change upstream, not locally, so a five-minute snapshot keyed on
   * the Cloud session and the provider set is safe and keeps the billing tab
   * off the per-account Cloud fan-out.
   */
  const invoicesFor = async (accounts: Account[]): Promise<InvoiceOverview> => {
    // Provider set plus the Cloud session: a usage write must not drop invoices.
    const key = `${cloudSessionRevision()}:${accounts
      .map((account) => `${account.id}/${account.provider}/${account.enabled === false ? "off" : "on"}`)
      .sort()
      .join(",")}`;
    const cached = invoiceCache.get(key);
    if (cached && Date.now() < cached.expiresAt) return cached.value;
    const running = invoiceInFlight.get(key);
    if (running) return running;
    const promise = invoiceOverview(accounts, options.multivibeCloud).then((value) => {
      // One entry per provider set; a bounded map never grows with traffic.
      if (invoiceCache.size >= 8) invoiceCache.clear();
      invoiceCache.set(key, { value, expiresAt: Date.now() + INVOICE_CACHE_MS });
      return value;
    }).finally(() => {
      invoiceInFlight.delete(key);
    });
    invoiceInFlight.set(key, promise);
    return promise;
  };

  /**
   * Members may only reach their own dashboard surfaces. Everything else
   * (providers pool, routing, modules, host management, billing, other users)
   * is admin-only, and it is refused here rather than merely hidden in the UI.
   */
  const memberAllowed = (req: express.Request): boolean => {
    const path = req.path.replace(/^\/+/, "");
    const isRead = req.method === "GET" || req.method === "HEAD";
    if (isRead) {
      if (path === "model-aliases") return true;
      if (path === "config" || path === "provider-catalog") return true;
      if (path === "models/recommendations" || path === "modules/models") return true;
      if (path === "settings") return true;
      if (path === "accounts" || path.startsWith("accounts/")) return true;
      if (path === "proxy-api-keys") return true;
      if (path === "traces" || path.startsWith("traces/")) return true;
      if (path.startsWith("stats/")) return true;
      return false;
    }
    if (path === "accounts" || path.startsWith("accounts/")) return true;
    if (path === "proxy-api-keys" || /^proxy-api-keys\/[^/]+$/.test(path)) return true;
    // Members own their routing policies; handlers scope every read and write
    // to `alias.ownerId` so host policies stay invisible.
    if (path === "model-aliases" || /^model-aliases\/[^/]+$/.test(path)) return true;
    if (path === "usage/refresh" || path === "usage/refresh-stale") return true;
    if (
      path === "oauth/start" ||
      path === "oauth/complete" ||
      path === "oauth/device/poll" ||
      path.startsWith("oauth/status/")
    )
      return true;
    return false;
  };

  router.use((req, res, next) => {
    const auth = getAuth(req);
    if (!auth || auth.role === "admin") return next();
    if (!memberAllowed(req)) return res.status(403).json({ error: "forbidden" });
    next();
  });

  /** True when the caller may touch this account: its owner, or an admin for
   * the instance pool. A peer's connection is private, admins included. */
  const accountVisible = (req: express.Request, account: { ownerId?: string }) =>
    ownsAccount(req, account.ownerId);

  const findOwnedAccount = async (req: express.Request, id: string) => {
    const account = (await store.listAccounts()).find((candidate) => candidate.id === id);
    if (!account) return { account: undefined, allowed: false };
    return { account, allowed: accountVisible(req, account) };
  };

  router.use("/audio", audioRoutes({ moduleManager, store }));
  if (options.carbon) router.use("/carbon", carbonRoutes({ service: options.carbon, store, traceManager }));
  router.use("/headroom", headroomRoutes({
    provisioner: options.headroomProvisioner,
    onUninstalled: async () => {
      if (!moduleManager) return;
      // Uninstall must survive a restart: disable the extension so startup
      // reconciliation does not provision a fresh container.
      await moduleManager.setEnabled(HEADROOM_PLUGIN, false);
    },
  }));
  router.use("/host-harness-runtime/v1", harnessRuntimeRoutes(options.hostHarnessRuntime));
  router.use("/instance-relay/v1", instanceRelayRoutes(options.instanceRelay,
    options.multivibeCloud ? operation => options.multivibeCloud!.withRelayAccount(operation) : undefined));
  const benchmarkClient = createCachedModelBenchmarkClient(
    createModelBenchmarkClient({ artificialAnalysisApiKey: ARTIFICIAL_ANALYSIS_API_KEY }),
    { path: path.join(path.dirname(storagePaths.accountsPath), "model-benchmarks-v1.json") },
  );
  router.use("/benchmarks", modelBenchmarkRoutes(benchmarkClient));
  router.get("/host-update", async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.hostApplication || !options.hostUpdateController?.available()) {
      return res.status(404).json({ error: "Host updater is unavailable" });
    }
    try {
      return res.json(await options.hostUpdateController.status());
    } catch (error: any) {
      return res.status(503).json({ error: error?.message ?? "Host updater failed" });
    }
  });

  router.post("/host-update/check", async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.hostApplication || !options.hostUpdateController?.available()) {
      return res.status(404).json({ error: "Host updater is unavailable" });
    }
    try {
      return res.json(await options.hostUpdateController.check());
    } catch (error: any) {
      return res.status(503).json({ error: error?.message ?? "Update check failed" });
    }
  });

  router.post("/host-update/download", async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.hostApplication || !options.hostUpdateController?.available()) {
      return res.status(404).json({ error: "Host updater is unavailable" });
    }
    try {
      return res.json(await options.hostUpdateController.download());
    } catch (error: any) {
      return res.status(503).json({ error: error?.message ?? "Update download failed" });
    }
  });

  router.patch("/host-update", async (req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.hostApplication || !options.hostUpdateController?.available()) {
      return res.status(404).json({ error: "Host updater is unavailable" });
    }
    const mode = String(req.body?.mode ?? "") as HostUpdateStatus["mode"];
    const channel = String(req.body?.channel ?? "") as HostUpdateStatus["channel"];
    if (!["automatic", "download", "notify"].includes(mode) || !["stable", "beta"].includes(channel)) {
      return res.status(400).json({ error: "Invalid Host update policy" });
    }
    try {
      return res.json(await options.hostUpdateController.configure(mode, channel));
    } catch (error: any) {
      return res.status(503).json({ error: error?.message ?? "Update policy failed" });
    }
  });

  router.post("/host-update/apply", async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.hostApplication || !options.hostUpdateController?.available()) {
      return res.status(404).json({ error: "Host updater is unavailable" });
    }
    try {
      return res.status(202).json(await options.hostUpdateController.apply());
    } catch (error: any) {
      return res.status(503).json({ error: error?.message ?? "Update installation could not be queued" });
    }
  });

  router.post("/host-update/drain", async (_req, res) => {
    if (!options.hostApplication || !options.hostUpdateController) {
      return res.status(404).json({ error: "Host updater is unavailable" });
    }
    try {
      await options.hostUpdateController.beginDrain();
      return res.json(await options.hostUpdateController.readiness());
    } catch (error: any) {
      return res.status(503).json({ error: error?.message ?? "Inference drain failed" });
    }
  });

  router.post("/host-update/resume", async (_req, res) => {
    if (!options.hostApplication || !options.hostUpdateController) {
      return res.status(404).json({ error: "Host updater is unavailable" });
    }
    try {
      await options.hostUpdateController.resume();
      return res.json({ resumed: true });
    } catch (error: any) {
      return res.status(503).json({ error: error?.message ?? "Inference resume failed" });
    }
  });

  router.get("/host-update/readiness", async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.hostApplication || !options.hostUpdateController) {
      return res.status(404).json({ error: "Host updater is unavailable" });
    }
    try {
      return res.json(await options.hostUpdateController.readiness());
    } catch {
      return res.status(503).json({ error: "Host update readiness is unavailable" });
    }
  });

  router.get("/host-harnesses", async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.hostApplication || !options.hostHarnessIntegrations) {
      return res.json({ hostApplication: false, harnesses: [] });
    }
    try {
      const harnesses = (await options.hostHarnessIntegrations.list()).filter((entry) => entry.detected);
      return res.json({ hostApplication: true, harnesses });
    } catch (error: any) {
      const status = error instanceof HostHarnessIntegrationError ? error.status : 500;
      return res.status(status).json({ error: error?.message ?? "Harness detection failed" });
    }
  });

  router.get("/host-conversation-harnesses", async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.hostApplication || !options.hostConversationHarnesses) {
      return res.json({ harnesses: [] });
    }
    try {
      const [legacy,descriptors]=await Promise.all([options.hostConversationHarnesses.list(),options.hostHarnessRuntime?.catalog()??Promise.resolve([])]);
      const byId=new Map(descriptors.map(v=>[v.id,v]));
      return res.json({harnesses:legacy.map(entry=>{
        const descriptor=byId.get(entry.id);if(!descriptor)return entry;
        return {...entry,available:descriptor.available && descriptor.configured,configured:descriptor.configured,conversationCapable:true,
          description:`Conversation supervisée · ${descriptor.protocol}`,unavailableReason:descriptor.reason??(!descriptor.configured?"Connectez ce harness à MultiVibe pour utiliser l’ancien client.":undefined),
          capabilities:{sessions:descriptor.capabilities.sessions.available,streaming:descriptor.capabilities.streaming.available,tools:descriptor.capabilities.tools.available,longTermMemory:descriptor.capabilities.memory.available}};
      })});
    } catch (error: any) {
      const status = error instanceof ConversationHarnessError ? error.status : 500;
      return res.status(status).json({ error: error?.message ?? "Conversation harness detection failed" });
    }
  });

  router.post("/host-conversation-harnesses/:id/run", async (req, res) => {
    if (!options.hostApplication || !options.hostConversationHarnesses) {
      return res.status(404).json({ error: "Conversation harnesses are available only in MultiVibe Host" });
    }
    const controller = new AbortController();
    res.on("close", () => { if (!res.writableEnded) controller.abort(); });
    res.status(200);
    res.setHeader("content-type", "text/event-stream; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-accel-buffering", "no");
    res.flushHeaders();
    const emit = (value: unknown) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(value)}\n\n`); };
    try {
      const input = {
        harnessId: String(req.params.id) as "hermes-agent" | "pi",
        conversationId: String(req.body?.conversationId ?? ""),
        prompt: String(req.body?.prompt ?? ""),
        model: String(req.body?.model ?? ""),
        ...(req.body?.sessionId ? { sessionId: String(req.body.sessionId) } : {}),
      };
      const update = (text:string) => emit({ type: "text", text });
      const result = options.hostHarnessRuntime
        ? await legacyHarnessRun(options.hostHarnessRuntime,input,controller.signal,update)
        : await options.hostConversationHarnesses.run(input,controller.signal,update);
      emit({ type: "result", ...result });
      res.end();
    } catch (error: any) {
      const status = Number.isInteger(error?.status) && error.status>=400 && error.status<=599 ? error.status : 500;
      emit({ type: "error", status, error: error?.message ?? "Conversation harness failed" });
      res.end();
    }
  });

  router.post("/host-conversation-harnesses/:id/install", async (req, res) => {
    if (!options.hostApplication || !options.hostConversationHarnesses) {
      return res.status(404).json({ error: "Conversation harnesses are available only in MultiVibe Host" });
    }
    const id = String(req.params.id);
    if (!isInstallableConversationHarness(id)) return res.status(404).json({ error: "Unknown conversation harness" });
    const controller = new AbortController();
    res.on("close", () => { if (!res.writableEnded) controller.abort(); });
    res.status(200);
    res.setHeader("content-type", "text/event-stream; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-accel-buffering", "no");
    res.flushHeaders();
    const emit = (value: unknown) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(value)}\n\n`); };
    try {
      await options.hostConversationHarnesses.install(id, controller.signal, (line) => emit({ type: "log", line }));
      emit({ type: "result" });
    } catch (error: any) {
      emit({ type: "error", error: error?.message ?? "Harness installation failed" });
    }
    res.end();
  });

  router.post("/host-harnesses/:id/project-tracking", async (req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.hostApplication || !options.hostHarnessIntegrations) {
      return res.status(404).json({ error: "Project tracking setup is available only in MultiVibe Host" });
    }
    try {
      const harness = await options.hostHarnessIntegrations.enableProjectTracking(String(req.params.id));
      return res.json({ harness });
    } catch (error: any) {
      return res.status(error instanceof HostHarnessIntegrationError ? error.status : 500)
        .json({ error: error?.message ?? "Project tracking setup failed" });
    }
  });

  router.post("/host-harnesses/:id/install", async (req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.hostApplication || !options.hostHarnessIntegrations) {
      return res.status(404).json({ error: "Harness integrations are available only in MultiVibe Host" });
    }
    const id = String(req.params.id ?? "");
    let createdId: string | undefined;
    try {
      const current = await options.hostHarnessIntegrations.get(id);
      if (current.managed && current.drifted) {
        return res.status(409).json({ error: `${current.name} has drifted; use the repair action` });
      }
      if (current.configured || current.managed) return res.json({ harness: current });
      if (!current.canInstall) {
        return res.status(409).json({ error: current.unavailableReason ?? `${current.name} cannot be configured automatically` });
      }
      const application = `harness-${id}`;
      const existing = [...configuredProxyApiKeys, ...store.getCachedProxyApiKeys()]
        .find((entry) => entry.application === application);
      if (existing) {
        return res.status(409).json({ error: `An API key already exists for ${application}; revoke it before reconnecting this harness` });
      }
      createdId = randomUUID();
      const key = `mv_${randomBytes(32).toString("base64url")}`;
      await store.addProxyApiKey({ id: createdId, application, key, createdAt: Date.now() });
      const harness = await options.hostHarnessIntegrations.install(id, {
        apiKeyId: createdId,
        apiKey: key,
        application,
      });
      if (!harness.managed) {
        await store.deleteProxyApiKey(createdId);
        createdId = undefined;
      }
      return res.status(201).json({ harness });
    } catch (error: any) {
      if (createdId) await store.deleteProxyApiKey(createdId).catch(() => undefined);
      const status = error instanceof HostHarnessIntegrationError ? error.status : 500;
      return res.status(status).json({ error: error?.message ?? "Harness installation failed" });
    }
  });

  router.post("/host-harnesses/:id/repair", async (req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.hostApplication || !options.hostHarnessIntegrations) {
      return res.status(404).json({ error: "Harness integrations are available only in MultiVibe Host" });
    }
    const id = String(req.params.id ?? "");
    try {
      const current = await options.hostHarnessIntegrations.get(id);
      if (!current.managed) return res.status(409).json({ error: `${current.name} is not managed by MultiVibe Host` });
      if (!current.repairable) {
        return res.status(409).json({ error: current.configurationIssue ?? `${current.name} cannot be repaired safely` });
      }
      const application = `harness-${id}`;
      const existing = store.getCachedProxyApiKeys().find((entry) => entry.application === application);
      if (!existing) {
        return res.status(409).json({ error: `The API key for ${application} is unavailable; reconnect this harness manually` });
      }
      const harness = await options.hostHarnessIntegrations.repair(id, {
        apiKeyId: existing.id,
        apiKey: existing.key,
        application,
      });
      return res.json({ harness });
    } catch (error: any) {
      const status = error instanceof HostHarnessIntegrationError ? error.status : 500;
      return res.status(status).json({ error: error?.message ?? "Harness repair failed" });
    }
  });

  router.delete("/host-harnesses/:id/install", async (req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.hostApplication || !options.hostHarnessIntegrations) {
      return res.status(404).json({ error: "Harness integrations are available only in MultiVibe Host" });
    }
    try {
      const result = await options.hostHarnessIntegrations.uninstall(String(req.params.id ?? ""));
      if (result.apiKeyId) await store.deleteProxyApiKey(result.apiKeyId);
      return res.json({ harness: result.view });
    } catch (error: any) {
      const status = error instanceof HostHarnessIntegrationError ? error.status : 500;
      return res.status(status).json({ error: error?.message ?? "Harness removal failed" });
    }
  });

  // Opt-in only. Enabling writes a managed `[agents]` block plus the parent
  // delegation contract into ~/.codex/config.toml; disabling removes exactly
  // that block and leaves the previous file restorable.
  router.post("/host-harnesses/:id/coding-economy", async (req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.hostApplication || !options.hostHarnessIntegrations) {
      return res.status(404).json({ error: "Harness integrations are available only in MultiVibe Host" });
    }
    try {
      const harness = await options.hostHarnessIntegrations.setCodexCodingEconomy(
        String(req.params.id ?? ""),
        Boolean(req.body?.enabled),
        {
          workerModel: typeof req.body?.workerModel === "string" ? req.body.workerModel : "",
          reasoningEffort: typeof req.body?.reasoningEffort === "string" ? req.body.reasoningEffort : "",
        },
      );
      return res.json({ harness });
    } catch (error: any) {
      const status = error instanceof HostHarnessIntegrationError ? error.status : 500;
      return res.status(status).json({ error: error?.message ?? "Coding economy update failed" });
    }
  });

  router.get("/modules/:id/analytics", (req, res) => {
    if (!moduleManager) return res.status(503).json({ error: "Module manager is unavailable" });
    try { return res.json(moduleManager.analytics(req.params.id)); }
    catch (error) { return res.status(404).json({ error: error instanceof Error ? error.message : String(error) }); }
  });

  router.get("/models/recommendations", async (req, res) => {
    const need = req.query.need ?? 'writing';
    if (!modelNeeds.some(item => item.id === need)) return res.status(400).json({ error: 'Unknown model need' });
    try {
      const [models, accounts, cloudAccess] = await Promise.all([
        edgeCatalog(), store.listAccounts(),
        options.multivibeCloud ? cloudAccessibleModels!() : undefined,
      ]);
      const now = Date.now();
      // One lookup pass instead of scanning every account for every model.
      const accountById = new Map(accounts.map(account => [account.id, account]));
      const routesFor = (model: (typeof models)[number]) =>
        (model.metadata?.account_ids ?? []).flatMap(accountId => {
          const account = accountById.get(accountId);
          if (!account) return [];
          return [{
            source: account.multivibeCloud ? 'cloud' as const : account.localRuntime || account.location === 'local' ? 'local' as const : 'provider' as const,
            label: account.multivibeCloud ? 'MultiVibe Cloud' : account.localRuntime?.adapter ?? account.sdkProvider ?? account.provider ?? 'Service',
            modelId: model.id, accountId: account.id,
            ready: account.enabled && !account.state?.needsTokenRefresh && !(Number(account.expiresAt) <= now)
              && !(Number(account.state?.authBlockedUntil) > now) && !(Number(account.state?.modelBlocks?.[model.id]?.until) > now),
          }];
        });
      // Only authoritative model/account associations grant access. No credentials
      // or complete account objects are included in the response.
      const catalog: GuidanceEntry[] = models.filter(model => !model.metadata?.is_alias && !model.metadata?.is_virtual).map(model => ({
        id: model.id, name: model.id,
        routes: routesFor(model),
      }));
      const choices = relevantChoices(verifiedCloudCatalog(catalog, cloudAccess, cloudAccess?.status === 'available'), need as ModelNeed);
      res.setHeader("cache-control", "private, max-age=30");
      return res.json({ version: GUIDANCE_VERSION, need, choices, recommended: recommendedChoices(choices), cloudAccess });
    } catch { return res.status(503).json({ error: 'Recommendations could not be verified' }); }
  });

  router.get("/modules/models", async (_req, res) => {
    res.setHeader("cache-control", "private, max-age=30");
    res.json({ models: withVirtualModels(await edgeCatalog(), MULTIVIBE_CONTROL_PLANE ? undefined : moduleManager) });
  });

  router.get("/modules", (_req, res) => {
    if (!moduleManager) return res.status(503).json({ error: "Module manager is unavailable" });
    return res.json({ inferencePluginsSupported: !MULTIVIBE_CONTROL_PLANE, modules: moduleManager.list(), marketplace: moduleManager.marketplaceList() });
  });

  router.post("/modules/submit", async (req, res) => {
    if (!moduleManager) return res.status(503).json({ error: "Module manager is unavailable" });
    try {
      return res.status(201).json({ marketplaceModule: await moduleManager.submit(String(req.body?.url ?? "")) });
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.post("/modules/install", async (req, res) => {
    if (!moduleManager) return res.status(503).json({ error: "Module manager is unavailable" });
    try {
      return res.status(201).json({ module: await moduleManager.install(String(req.body?.url ?? "")) });
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.post("/modules/:id/update", async (req, res) => {
    if (!moduleManager) return res.status(503).json({ error: "Module manager is unavailable" });
    try {
      return res.json({ module: await moduleManager.update(req.params.id) });
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.patch("/modules/:id", async (req, res) => {
    if (!moduleManager) return res.status(503).json({ error: "Module manager is unavailable" });
    try {
      let result;
      // Inference hooks never run on the native Rust path. Modules without
      // hooks (for example the Headroom extension, whose work happens in the
      // edge) can still be enabled here.
      const target = moduleManager.list().find((entry) => entry.id === req.params.id);
      if (req.body?.enabled && MULTIVIBE_CONTROL_PLANE && (target?.manifest?.hooks?.length ?? 0) > 0) throw new Error("JavaScript inference plugins require the JavaScript inference profile; native Rust inference does not run these hooks");
      if ("enabled" in (req.body ?? {})) result = await moduleManager.setEnabled(req.params.id, Boolean(req.body.enabled));
      // The manual Headroom token is a secret: it is pulled out of the settings
      // payload and stored by the provisioner next to the generated token.
      let headroomManualToken: string | undefined;
      if (req.params.id === HEADROOM_PLUGIN && req.body?.settings && typeof req.body.settings === "object") {
        const raw = (req.body.settings as Record<string, unknown>).proxyToken;
        if (typeof raw === "string") {
          headroomManualToken = raw.trim() || undefined;
          delete (req.body.settings as Record<string, unknown>).proxyToken;
        }
      }
      if ("settings" in (req.body ?? {})) result = await moduleManager.setSettings(req.params.id, req.body.settings);
      if (req.params.id === HEADROOM_PLUGIN && options.headroomProvisioner) {
        // The container follows the extension switch; a settings-only edit is
        // applied to the live edge. Failures stay in the extension status so
        // the panel can explain them without losing the saved settings.
        try {
          if ("enabled" in (req.body ?? {})) await options.headroomProvisioner.syncEnabled(Boolean(req.body.enabled));
          else await options.headroomProvisioner.apply(headroomManualToken);
        } catch (error) {
          console.warn(`[headroom] applying module change failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // Declared virtual models are reconciled on every module change so a
      // disabled or misconfigured module cannot leave a routable alias behind.
      let virtualModels;
      try { virtualModels = await syncVirtualModelAliases(store, moduleManager, await catalogModelIds()); }
      catch { virtualModels = undefined; }
      return res.json({ module: result ?? moduleManager.list().find((entry) => entry.id === req.params.id), virtualModels });
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });


  const catalogModelIds = async (): Promise<Set<string>> =>
    new Set((await edgeCatalog()).map((model) => model.id));

  const codingEconomyModule = () =>
    moduleManager?.list().find((entry) => entry.id === CODING_ECONOMY_PLUGIN);

  /** Accounts billed by plan quota, and accounts served by local runtimes. */
  const accountClassSets = async () => {
    const accounts = await store.listAccounts();
    const subscription = new Set<string>();
    const local = new Set<string>();
    for (const account of accounts) {
      const usage = account.usage;
      if (account.chatgptAccountId || usage?.primary || usage?.secondary || usage?.allowances?.length) {
        subscription.add(account.id);
      }
      if (account.location === "local" || account.localRuntime) local.add(account.id);
    }
    return { subscription, local };
  };

  const codingEconomyLedgerOptions = async () => {
    const settings = (codingEconomyModule()?.settings ?? {}) as Record<string, unknown>;
    const { subscription, local } = await accountClassSets();
    return {
      parentModel: typeof settings.parentModel === "string" && settings.parentModel.trim() ? settings.parentModel.trim() : undefined,
      subscriptionAccountIds: subscription,
      localAccountIds: local,
    };
  };

  router.get("/coding-economy", async (_req, res) => {
    // Module settings and the managed aliases move slowly; the dashboard
    // refetches right after a sync, so a 30 s window is safe.
    res.setHeader("cache-control", "private, max-age=30");
    if (!moduleManager) return res.status(503).json({ error: "Module manager is unavailable" });
    try {
      const catalog = await catalogModelIds();
      const module = codingEconomyModule();
      return res.json({
        module: module ? { id: module.id, name: module.manifest?.name, enabled: module.enabled, healthy: module.healthy, settings: module.settings } : null,
        virtualModels: resolveVirtualModels(moduleManager, catalog),
        managedAliases: (await store.listModelAliases())
          .filter((alias) => alias.description === CODING_ECONOMY_ALIAS_DESCRIPTION)
          .map((alias) => ({ id: alias.id, enabled: alias.enabled, targets: alias.rules.flatMap((rule) => rule.candidates.map((candidate) => candidate.model)) })),
        measurementOnly: "Delegation is decided by the coding harness. MultiVibe configures the models and records evidence; it never blocks or rewrites a request.",
      });
    } catch (error: any) {
      return res.status(500).json({ error: error?.message ?? "Coding economy status failed" });
    }
  });

  router.post("/coding-economy/sync", async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!moduleManager) return res.status(503).json({ error: "Module manager is unavailable" });
    try {
      return res.json(await syncVirtualModelAliases(store, moduleManager, await catalogModelIds()));
    } catch (error: any) {
      return res.status(500).json({ error: error?.message ?? "Virtual model synchronization failed" });
    }
  });

  router.get("/coding-economy/tasks", async (req, res) => {
    res.setHeader("cache-control", "no-store");
    try {
      const limit = Math.max(1, Math.min(2_000, Number(req.query.limit ?? 500) || 500));
      const traces = await traceManager.readTracesLegacy(Number.MAX_SAFE_INTEGER);
      const options = await codingEconomyLedgerOptions();
      const tasks = buildTaskLedger(traces, { ...options, limit });
      return res.json({
        tasks,
        costKinds: ["measuredApiCashUsd", "estimatedSubscriptionQuotaUnits", "localComputeTokens", "counterfactualSavingsUsd"],
        note: "Measured API cash is reconcilable against provider pricing. Subscription-quota units are estimated in tokens. Local compute consumes hardware, not cash. Counterfactual savings are a model-repriced estimate, never a measured saving. Unknown values stay unknown.",
      });
    } catch (error: any) {
      return res.status(500).json({ error: error?.message ?? "Task ledger failed" });
    }
  });

  router.get("/coding-economy/tasks/:taskId", async (req, res) => {
    res.setHeader("cache-control", "no-store");
    try {
      const traces = await traceManager.readTracesLegacy(Number.MAX_SAFE_INTEGER);
      const task = buildTaskLedgerEntry(traces, String(req.params.taskId), await codingEconomyLedgerOptions());
      if (!task) return res.status(404).json({ error: "not found" });
      return res.json({ task });
    } catch (error: any) {
      return res.status(500).json({ error: error?.message ?? "Task ledger failed" });
    }
  });

  router.delete("/modules/:id", async (req, res) => {
    if (!moduleManager) return res.status(503).json({ error: "Module manager is unavailable" });
    try {
      await moduleManager.remove(req.params.id);
      return res.json({ ok: true });
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  const usageBaseUrlForAccount = (account: Account): string => {
    const provider = normalizeProvider(account);
    if (provider === "openai-compatible") return account.baseUrl ?? "";
    if (provider === "github-copilot") return account.baseUrl ?? COPILOT_BASE_URL;
    if (provider === "opencode") return account.baseUrl ?? OPENCODE_BASE_URL;
    if (provider === "mistral") return mistralBaseUrl;
    if (provider === "zai") return zaiBaseUrl;
    if (provider === "xai") return account.baseUrl ?? XAI_BASE_URL;
    return openaiBaseUrl;
  };

  const refreshAccountsUsage = async (
    force: boolean,
    inScope: (account: Account) => boolean = () => true,
  ): Promise<Account[]> => {
    const refreshed = await Promise.all(
      (await store.listAccounts())
        .filter(inScope)
        .map(async (account) => {
        const tokenRefreshNeeded = isTokenRefreshNeeded(account);
        const usageRefreshNeeded =
          tracksSubscriptionQuota(account) &&
          (force || isUsageRefreshNeeded(account));
        if (!tokenRefreshNeeded && !usageRefreshNeeded) {
          return { account, modified: false };
        }
        const valid = tokenRefreshNeeded
          ? await ensureValidToken(account, oauthConfig)
          : account;
        let refreshedAccount = valid;
        if (usageRefreshNeeded && options.usageRefreshCoordinator) {
          refreshedAccount = await options.usageRefreshCoordinator.refresh(
            valid,
            usageBaseUrlForAccount(valid),
            force,
          );
        } else if (usageRefreshNeeded) {
          refreshedAccount = await refreshUsageIfNeeded(
            valid,
            usageBaseUrlForAccount(valid),
            force,
          );
        }
        return { account: refreshedAccount, modified: true };
      }),
    );
    await Promise.all(
      refreshed
        .filter(({ modified }) => modified)
        .map(({ account }) => store.addOrUpdate(account)),
    );
    const accounts = refreshed.map(({ account }) => account);
    await Promise.all(
      accounts
        .filter((account) => normalizeProvider(account) === "openai")
        .map((account) =>
          maybeConsumeScheduledWeeklyReset(account.id, store, openaiBaseUrl),
        ),
    );
    const current = store.getCachedAccounts();
    return current.filter(inScope);
  };

  // Each dashboard polls this every 50-60 s and the fan-out is one provider
  // round-trip (plus a token refresh and a store write) per stale account.
  const STALE_USAGE_REFRESH_TTL_MS = 30_000;
  const staleUsageRefreshedAt = new Map<string, number>();
  const staleUsageInFlight = new Map<string, Promise<Account[]>>();
  const accountsInScope = (inScope: (account: Account) => boolean): Account[] =>
    store.getCachedAccounts().filter(inScope);

  const refreshStaleAccountsUsage = (
    inScope: (account: Account) => boolean,
    scopeKey: string,
  ): Promise<Account[]> => {
    // The instance-wide refresh and each user refresh get their own budget, so
    // a poll never receives (or waits on) another user's accounts.
    const key = scopeKey;
    const last = staleUsageRefreshedAt.get(key);
    const running = staleUsageInFlight.get(key);
    if (running || (last !== undefined && Date.now() - last < STALE_USAGE_REFRESH_TTL_MS)) {
      // Answer from the store instead of waiting on, or duplicating, a refresh.
      return Promise.resolve(accountsInScope(inScope));
    }
    const entry: { promise: Promise<Account[]> } = {
      promise: Promise.resolve([] as Account[]),
    };
    entry.promise = refreshAccountsUsage(false, inScope)
      .then((accounts) => {
        staleUsageRefreshedAt.set(key, Date.now());
        return accounts;
      })
      .finally(() => {
        if (staleUsageInFlight.get(key) === entry.promise) staleUsageInFlight.delete(key);
      });
    staleUsageInFlight.set(key, entry.promise);
    return entry.promise;
  };

  router.get("/proxy-api-keys", async (req, res) => {
    const scope = scopedUserId(req);
    // Members see only their own credentials; environment keys belong to the
    // shared pool and are admin-only.
    const managed = (await store.listProxyApiKeys()).filter(
      (entry) => !scope || entry.ownerId === scope,
    );
    const visibleConfigured = scope ? [] : configuredProxyApiKeys;
    // Trace analytics already indexes traffic by the stable API-key identity.
    // Reuse its last activity timestamp instead of writing an extra field on
    // every request; an unavailable index simply leaves the column empty.
    const lastUsedAt = new Map<string, number>();
    try {
      if (traceManager.queryAnalytics) {
        // One grouped query instead of building the whole usage report (every
        // dimension over the whole history) to read a single timestamp.
        const report = await traceManager.queryAnalytics("key-last-used", {});
        for (const [apiKeyId, at] of Object.entries(report ?? {})) {
          const value = Number(at);
          if (apiKeyId && Number.isFinite(value) && value > 0) {
            lastUsedAt.set(apiKeyId, value);
          }
        }
      } else {
        for (const trace of await traceManager.readStatsHistoryRange()) {
          if (!trace.apiKeyId || isHiddenTraceRoute(trace.route)) continue;
          if (trace.traceKind && trace.traceKind !== "upstream-attempt") continue;
          lastUsedAt.set(
            trace.apiKeyId,
            Math.max(lastUsedAt.get(trace.apiKeyId) ?? 0, trace.at),
          );
        }
      }
    } catch {
      // Indexing/backfill can make analytics temporarily unavailable.
    }
    res.json({
      proxyApiKeys: [
        ...visibleConfigured.map((entry) => ({
          // Stable identity shared with trace attribution so usage can join.
          id: `configured:${entry.application}`,
          application: entry.application,
          keyPreview: proxyApiKeyPreview(entry.key),
          lastUsedAt: lastUsedAt.get(`configured:${entry.application}`),
          source: "environment" as const,
        })),
        ...managed.map((entry) => ({
          id: entry.id,
          application: entry.application,
          keyPreview: proxyApiKeyPreview(entry.key),
          createdAt: entry.createdAt,
          lastUsedAt: lastUsedAt.get(entry.id),
          source: "dashboard" as const,
          // Lets the edge keep a member's own keys visible while its snapshot
          // catches up with a key the control plane has just written.
          ...(entry.ownerId ? { ownerId: entry.ownerId } : {}),
          ...(entry.cloudflareAccess
            ? { cloudflareAccess: publicCloudflareAccess(entry.cloudflareAccess) }
            : {}),
        })),
      ],
    });
  });

  router.post("/proxy-api-keys", async (req, res) => {
    const application = normalizeApplicationName(req.body?.application);
    if (!application) {
      return res.status(400).json({
        error: "application must contain only letters, numbers, dots, underscores, or hyphens",
      });
    }
    // Provisioning is strictly opt-in per key. A missing flag keeps the exact
    // pre-existing behaviour, even when the operator enabled the feature.
    const provisionCloudflareAccess =
      req.body?.provisionCloudflareAccess === true;
    if (provisionCloudflareAccess) {
      const capability = options.cloudflareAccess?.describe();
      if (!options.cloudflareAccess || !capability?.provisioningEnabled) {
        return res.status(503).json({
          error:
            capability?.error ??
            "Cloudflare Access provisioning is disabled. Set CLOUDFLARE_ACCESS_PROVISIONING=true to enable it.",
        });
      }
      if (!capability.configured) {
        return res.status(503).json({
          error:
            capability.error ??
            "Cloudflare Access provisioning is not configured.",
        });
      }
      if (!options.cloudflareAccess.canManage(application)) {
        return res.status(400).json({
          error: `No Cloudflare Access application is mapped for "${application}" in CLOUDFLARE_ACCESS_APPS.`,
        });
      }
    }
    const existing = [
      ...configuredProxyApiKeys,
      ...store.getCachedProxyApiKeys(),
    ];
    if (existing.some((entry) => entry.application === application)) {
      return res.status(409).json({ error: "An API key already exists for this application" });
    }
    const entry: StoredProxyApiKey = {
      id: randomUUID(),
      application,
      key: `mv_${randomBytes(32).toString("base64url")}`,
      createdAt: Date.now(),
      ownerId: scopedUserId(req),
    };
    let clientSecret: string | undefined;
    if (provisionCloudflareAccess) {
      try {
        const provisioned = await options.cloudflareAccess!.provision(
          application,
          `multivibe-${application}-${entry.id}`,
        );
        entry.cloudflareAccess = provisioned.credential;
        clientSecret = provisioned.clientSecret;
      } catch (error) {
        return res.status(502).json({
          error: `Cloudflare Access provisioning failed: ${cloudflareAccessMessage(error)}`,
        });
      }
    }
    try {
      await store.addProxyApiKey(entry);
    } catch (error) {
      // Never leave a live Cloudflare credential behind a key that was not
      // persisted, otherwise the operator has no surface left to revoke it.
      if (entry.cloudflareAccess) {
        await options.cloudflareAccess
          ?.revoke(entry.cloudflareAccess)
          .catch(() => undefined);
      }
      throw error;
    }
    res.status(201).json({
      proxyApiKey: {
        id: entry.id,
        application: entry.application,
        key: entry.key,
        keyPreview: proxyApiKeyPreview(entry.key),
        createdAt: entry.createdAt,
        source: "dashboard",
        ...(entry.cloudflareAccess
          ? {
              cloudflareAccess: {
                ...publicCloudflareAccess(entry.cloudflareAccess),
                clientSecret,
              },
            }
          : {}),
      },
    });
  });

  router.delete("/proxy-api-keys/:id", async (req, res) => {
    const id = String(req.params.id);
    const entry =
      typeof store.findProxyApiKey === "function"
        ? await store.findProxyApiKey(id)
        : store.getCachedProxyApiKeys().find((candidate) => candidate.id === id);
    if (!entry || !ownsResource(req, entry.ownerId)) {
      return res.status(404).json({ error: "not found" });
    }
    let warning: string | undefined;
    if (entry?.cloudflareAccess) {
      const provisioner = options.cloudflareAccess;
      const capability = provisioner?.describe();
      if (!provisioner || !capability?.provisioningEnabled || !capability.configured) {
        const force =
          req.query.force === "1" || req.query.force === "true";
        if (!force) {
          const reason = capability?.error
            ? `Cloudflare Access provisioning is unavailable: ${capability.error}`
            : "Cloudflare Access provisioning is disabled.";
          return res.status(503).json({
            error: `${reason} This API key is linked to a Cloudflare Access service token. Fix the configuration to revoke the token, or delete it in Cloudflare and retry with ?force=true to remove only the local key.`,
          });
        }
        warning =
          "The local key was deleted without revoking its Cloudflare Access service token. Delete that token in Cloudflare if it is still active.";
      } else {
        try {
          const result = await provisioner.revoke(entry.cloudflareAccess);
          if (!result.policyDeleted) {
            warning =
              "The Cloudflare service token was deleted, but its Access policy could not be cleaned up.";
          }
        } catch (error) {
          return res.status(502).json({
            error: `Cloudflare Access revocation failed: ${cloudflareAccessMessage(error)}. The local key was kept so access is not silently left valid.`,
          });
        }
      }
    }
    const deleted = await store.deleteProxyApiKey(id);
    if (!deleted) return res.status(404).json({ error: "API key not found" });
    res.json({ ok: true, ...(warning ? { warning } : {}) });
  });

  router.get("/application-policies", (_req, res) => {
    res.json({
      applicationPolicies: store.getCachedApplicationPolicies().map((policy) => ({
        ...policy,
        webhooks: policy.webhooks.map(({ secret: _secret, ...webhook }) => webhook),
      })),
    });
  });

  router.patch("/application-policies/:application", async (req, res) => {
    const application = normalizeApplicationName(req.params.application);
    if (!application) return res.status(400).json({ error: "invalid application" });
    const current = store.getApplicationPolicy(application);
    const fairnessWeight = Number(req.body?.fairnessWeight ?? current.fairnessWeight);
    if (!Number.isFinite(fairnessWeight) || fairnessWeight < 0.1 || fairnessWeight > 100) {
      return res.status(400).json({ error: "fairnessWeight must be between 0.1 and 100" });
    }
    // Admission share fields are optional: omitting one preserves the stored
    // value, while sending null explicitly clears it back to the default.
    const share = <K extends "maxConcurrentShare" | "burst" | "shareWindows">(
      key: K,
    ): ApplicationPolicy[K] | null | undefined => {
      if (!(key in (req.body ?? {}))) return current[key];
      return req.body[key] === null ? null : req.body[key];
    };
    const maxConcurrentShare = share("maxConcurrentShare");
    if (
      maxConcurrentShare !== undefined &&
      maxConcurrentShare !== null &&
      (!Number.isFinite(Number(maxConcurrentShare)) ||
        Number(maxConcurrentShare) < 0 ||
        Number(maxConcurrentShare) > 1)
    ) {
      return res.status(400).json({ error: "maxConcurrentShare must be between 0 and 1" });
    }
    const burst = share("burst");
    if (
      burst !== undefined &&
      burst !== null &&
      (!Number.isInteger(Number(burst)) || Number(burst) < 0 || Number(burst) > 8)
    ) {
      return res.status(400).json({ error: "burst must be an integer between 0 and 8" });
    }
    const shareWindows = share("shareWindows");
    if (shareWindows !== undefined && shareWindows !== null && !Array.isArray(shareWindows)) {
      return res.status(400).json({ error: "shareWindows must be an array" });
    }
    const policy = await store.upsertApplicationPolicy({
      ...current,
      fairnessWeight,
      ...(maxConcurrentShare === undefined
        ? {}
        : { maxConcurrentShare: maxConcurrentShare ?? undefined }),
      ...(burst === undefined ? {} : { burst: burst ?? undefined }),
      ...(shareWindows === undefined
        ? {}
        : { shareWindows: shareWindows ?? undefined }),
    });
    res.json({
      ok: true,
      applicationPolicy: {
        ...policy,
        webhooks: policy.webhooks.map(({ secret: _secret, ...webhook }) => webhook),
      },
    });
  });

  router.post("/application-policies/:application/webhooks", async (req, res) => {
    const application = normalizeApplicationName(req.params.application);
    if (!application) return res.status(400).json({ error: "invalid application" });
    let url: URL;
    try {
      url = new URL(String(req.body?.url ?? ""));
      if (!(["http:", "https:"] as string[]).includes(url.protocol) || url.username || url.password) {
        throw new Error("invalid webhook URL");
      }
    } catch {
      return res.status(400).json({ error: "webhook URL must be an absolute HTTP(S) URL without credentials" });
    }
    const policy = store.getApplicationPolicy(application);
    const webhook: ApplicationWebhook = {
      id: randomUUID(),
      url: url.toString(),
      secret: randomBytes(32).toString("base64url"),
      enabled: true,
      createdAt: Date.now(),
    };
    policy.webhooks.push(webhook);
    await store.upsertApplicationPolicy(policy);
    res.status(201).json({ webhook });
  });

  router.delete("/application-policies/:application/webhooks/:id", async (req, res) => {
    const application = normalizeApplicationName(req.params.application);
    if (!application) return res.status(400).json({ error: "invalid application" });
    const policy = store.getApplicationPolicy(application);
    const before = policy.webhooks.length;
    policy.webhooks = policy.webhooks.filter((webhook) => webhook.id !== req.params.id);
    if (policy.webhooks.length === before) return res.status(404).json({ error: "not found" });
    await store.upsertApplicationPolicy(policy);
    res.status(204).end();
  });

  router.delete("/application-policies/:application", async (req, res) => {
    const application = normalizeApplicationName(req.params.application);
    if (!application) return res.status(400).json({ error: "invalid application" });
    // Revoking a key does not revoke its share reservation; this does.
    const deleted = await store.deleteApplicationPolicy(application);
    if (!deleted) return res.status(404).json({ error: "policy not found" });
    res.json({ ok: true });
  });

  router.get("/config", (req, res) => {
    // Deployment facts only: they change when the operator restarts the server.
    res.setHeader("cache-control", "private, max-age=60");
    const member = getAuth(req)?.role === "member";
    const shared = {
      ok: true,
      hostApplication: Boolean(options.hostApplication),
      oauthRedirectUri: oauthConfig.redirectUri,
      usageCacheTtlMs: USAGE_CACHE_TTL_MS,
      usageRefreshIntervalMs: USAGE_REFRESH_INTERVAL_MS,
    };
    if (member) {
      // Storage paths and Cloudflare provisioning are operator infrastructure.
      return res.json(shared);
    }
    res.json({
      ...shared,
      xaiAuthPath: XAI_AUTH_PATH,
      cloudflareAccess:
        options.cloudflareAccess?.describe() ?? {
          provisioningEnabled: false,
          configured: false,
          applications: [],
        },
      storage: {
        accountsPath: storagePaths.accountsPath,
        oauthStatePath: storagePaths.oauthStatePath,
        tracePath: storagePaths.tracePath,
        traceStatsHistoryPath: storagePaths.traceStatsHistoryPath,
        codexProjectsPath: storagePaths.codexProjectsPath,
        persistenceLikelyEnabled:
          storagePaths.accountsPath.startsWith("/data/") ||
          storagePaths.accountsPath.startsWith("/data"),
        accountStore: store.getPersistenceStatus(),
        traces: traceManager.getPersistenceStatus(),
        codexProjects: codexProjectRegistry.getPersistenceStatus(),
      },
    });
  });

  router.get("/codex-projects", (_req, res) => {
    res.json({ ok: true, projects: codexProjectRegistry.listProjects() });
  });

  router.get("/codex-sessions", (_req, res) => {
    res.json({ ok: true, sessions: codexProjectRegistry.listSessions() });
  });

  router.post("/codex-hook-install-command", (req, res) => {
    try {
      const command = buildCodexHookInstallCommand(
        req.body?.baseUrl,
        codexProjectRegistrationToken,
      );
      res.json({ ok: true, command });
    } catch (error: any) {
      const message = error?.message ?? String(error);
      const status = message.includes("registration is disabled") ? 503 : 400;
      res.status(status).json({ error: message });
    }
  });

  router.get("/provider-catalog", async (_req, res) => {
    if (options.modelsDevCatalog) {
      try { await options.modelsDevCatalog.ensure(); } catch { /* bundled snapshot stays authoritative */ }
    }
    // Provider metadata changes with the bundled catalog, not per request.
    res.setHeader("cache-control", "private, max-age=300");
    res.json(sdkProviderCatalog(options.modelsDevCatalog));
  });

  const providerAccountModels = async (req: express.Request, res: express.Response, force: boolean) => {
    const account = (await store.listAccounts()).find((entry) => entry.id === req.params.id);
    if (!account || account.provider !== "ai-sdk" || !account.enabled) {
      return res.status(404).json({ error: "Provider account unavailable" });
    }
    if (options.modelsDevCatalog) {
      try { await options.modelsDevCatalog.ensure(); } catch { /* optional metadata */ }
    }
    let live;
    try {
      live = force && options.liveModelCatalog?.refresh
        ? await options.liveModelCatalog.refresh(account)
        : await options.liveModelCatalog?.snapshot(account);
    } catch {
      live = undefined;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({
      object: "list",
      provider: account.sdkProvider ?? null,
      selection: account.sdkModels ?? [],
      discovered: Boolean(live),
      live: live ?? null,
      catalog: options.modelsDevCatalog?.state() ?? null,
      data: sdkAccountModels(account, live, options.modelsDevCatalog),
    });
  };

  router.get("/accounts/:id/models", async (req, res) => {
    const found = await findOwnedAccount(req, req.params.id);
    if (!found.account || !found.allowed) return res.status(404).json({ error: "not found" });
    try { await providerAccountModels(req, res, false); }
    catch { res.status(500).json({ error: "Could not load provider models" }); }
  });

  router.post("/accounts/:id/models/refresh", async (req, res) => {
    const found = await findOwnedAccount(req, req.params.id);
    if (!found.account || !found.allowed) return res.status(404).json({ error: "not found" });
    try { await providerAccountModels(req, res, true); }
    catch { res.status(500).json({ error: "Could not refresh provider models" }); }
  });

  router.get("/invoices", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    // A local admin session alone must not expose a Team's financial documents to members.
    const [settings, workspace, allAccounts] = await Promise.all([
      store.getSettings(),
      options.multivibeCloud
        ? (cloudTeamWorkspace ? cloudTeamWorkspace() : options.multivibeCloud.teamWorkspace())
        : undefined,
      store.listAccounts(),
    ]);
    // Provider invoices carry the account email, so they follow the same
    // per-user scope as the provider list itself.
    const accounts = allAccounts.filter((account) => accountVisible(req, account));
    const context = workspace ??
      { state: settings.multivibeTeam?.enabled ? "team" as const : "personal" as const, role: null };
    if (context.state !== "personal" && !(context.state === "team" && ["owner", "admin", "billing"].includes(context.role ?? ""))) {
      return res.status(403).json({ error: "Billing access is unavailable for this workspace." });
    }
    return res.json(await invoicesFor(accounts));
  });

  router.get("/accounts", async (req, res) => {
    // Provider connections are personal: an admin session sees its own and the
    // instance pool, never another user's accounts.
    const accounts = await store.listAccounts();
    res.json({
      accounts: accounts
        .filter((account) => accountVisible(req, account))
        .map(redact),
    });
  });

  router.get("/team/workspace", async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.multivibeCloud) {
      const settings = await store.getSettings();
      return res.json({ state: settings.multivibeTeam?.enabled ? "team" : "personal", role: null });
    }
    return res.json(await (cloudTeamWorkspace ? cloudTeamWorkspace() : options.multivibeCloud.teamWorkspace()));
  });
  router.get("/team", async (_req,res)=>{
    if(!options.teamSync)return res.status(503).json({error:"Multivibe Team Sync is unavailable"});
    return res.json(await options.teamSync.status());
  });
  router.get("/team/managed-enrollment", async (_req,res)=>{
    if(!options.managedTeamEnrollment)return res.status(503).json({error:"Managed Team enrollment is unavailable"});
    res.setHeader("cache-control","no-store");
    return res.json(await options.managedTeamEnrollment.status());
  });
  router.get("/team/providers/eligible",async(_req,res)=>{
    if(!options.teamSync)return res.status(503).json({error:"Multivibe Team Sync is unavailable"});
    return res.json({schemaVersion:"multivibe-team-import-preview-v1",providers:await options.teamSync.eligibleProviders()});
  });
  router.post("/team/sync",async(req,res)=>{
    if(!options.teamSync)return res.status(503).json({error:"Multivibe Team Sync is unavailable"});
    try{return res.json({ok:true,...await options.teamSync.applyManifest(req.body as TeamSyncManifest)});}catch(error){return res.status(409).json({error:error instanceof Error?error.message:"Team Sync failed"});}
  });
  router.post("/team/providers/:id/duplicate",async(req,res)=>{
    if(!options.teamSync)return res.status(503).json({error:"Multivibe Team Sync is unavailable"});
    try{return res.status(201).json({account:redact(await options.teamSync.duplicateAsLocal(req.params.id))});}catch(error){return res.status(404).json({error:error instanceof Error?error.message:"Team provider not found"});}
  });
  router.get("/team/analytics/outbox",(_req,res)=>{
    if(!options.teamSync)return res.status(503).json({error:"Multivibe Team Sync is unavailable"});
    return res.json(options.teamSync.analyticsBatch());
  });
  router.post("/team/disconnect",async(_req,res)=>{
    if(!options.teamSync)return res.status(503).json({error:"Multivibe Team Sync is unavailable"});
    await options.teamSync.detach();return res.json({ok:true});
  });

  router.get("/quota-reset-forecast", async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    try {
      // The third-party forecast is cached for five minutes server-side; the
      // dashboard mount must not reach the upstream on every poll.
      const forecast = options.quotaResetForecastCache
        ? await options.quotaResetForecastCache.get()
        : await fetchCodexQuotaResetForecast();
      return res.json({ forecast });
    } catch {
      return res.status(503).json({ error: "quota_reset_forecast_unavailable" });
    }
  });



  router.post("/grok/import", createAuthRateLimiter({ limit: 5 }), async (_req, res) => {
    try {
      const credentials = await loadXaiAuthFile();
      const existingAccounts = await store.listAccounts();
      const imported: Account[] = [];
      for (const credential of credentials) {
        const existing = existingAccounts.find(
          (account) =>
            normalizeProvider(account) === "xai" &&
            account.xaiAuthScope === credential.scope &&
            (!credential.userId || account.xaiUserId === credential.userId),
        );
        const account: Account = {
          ...existing,
          id: existing?.id ?? randomUUID(),
          provider: "xai",
          upstreamMode: existing?.upstreamMode ?? "responses",
          email: credential.email ?? existing?.email,
          accessToken: credential.accessToken,
          refreshToken: credential.refreshToken ?? existing?.refreshToken,
          expiresAt: credential.expiresAt ?? existing?.expiresAt,
          xaiUserId: credential.userId ?? existing?.xaiUserId,
          xaiAuthScope: credential.scope,
          oidcIssuer: credential.oidcIssuer,
          oidcClientId: credential.oidcClientId,
          enabled: existing?.enabled ?? true,
          priority: existing?.priority ?? 0,
          state: {
            ...existing?.state,
            needsTokenRefresh: false,
            authBlockedUntil: undefined,
            lastError: undefined,
          },
        };
        await store.upsertAccount(account);
        imported.push(account);
      }
      await store.flushIfDirty();
      return res.json({
        ok: true,
        imported: imported.length,
        accounts: imported.map(redact),
      });
    } catch (err: any) {
      return res.status(400).json({
        error: `Grok auth import failed: ${err?.message ?? String(err)}`,
      });
    }
  });

  router.get("/settings", async (req, res) => {
    const stored = await store.getSettings();
    if (getAuth(req)?.role !== "member") {
      const { multivibeCloud: _privateCloud, ...settings } = stored;
      return res.json({ ok: true, settings });
    }
    // Members receive the preferences their dashboard renders, never the
    // operator's billing, team, pricing or off-peak configuration.
    const {
      multivibeCloud: _privateCloud,
      payments: _payments,
      multivibeTeam: _team,
      subscriptionPlans: _plans,
      modelBilling: _billing,
      offPeak: _offPeak,
      adminTokenLogin: _adminTokenLogin,
      ...settings
    } = stored;
    return res.json({ ok: true, settings });
  });

  router.patch("/settings", async (req, res) => {
    const body = req.body ?? {};
    const patch: {
      defaultPassthroughAccountId?: string | undefined;
      imageRequestModelOverride?: string | undefined;
      anonymousUsageSharingEnabled?: boolean;
      communityBenchmarksSharingEnabled?: boolean;
      adminTokenLogin?: "auto" | "enabled" | "disabled";
      locale?: "en" | "fr";
      autoReasoning?: StoreSettings["autoReasoning"];
    } = {};

    // Instance language: every account email is rendered in it, so one setting
    // here is enough for the whole workspace. English is the source language.
    if ("locale" in body) {
      if (body.locale !== "en" && body.locale !== "fr") {
        return res.status(400).json({ error: "locale must be en or fr" });
      }
      patch.locale = body.locale;
    }

    if ("autoReasoning" in body) {
      if (body.autoReasoning === null) {
        patch.autoReasoning = undefined;
      } else if (!body.autoReasoning || typeof body.autoReasoning !== "object" || Array.isArray(body.autoReasoning)) {
        return res.status(400).json({ error: "autoReasoning must be an object or null" });
      } else {
        const raw = body.autoReasoning as Record<string, unknown>;
        const classifierModel = typeof raw.classifierModel === "string" ? raw.classifierModel.trim() : "";
        if (!classifierModel) {
          return res.status(400).json({ error: "autoReasoning.classifierModel must be a non-empty string" });
        }
        const timeout = raw.timeoutMs === undefined ? undefined : Number(raw.timeoutMs);
        if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 500 || timeout > 60_000)) {
          return res.status(400).json({ error: "autoReasoning.timeoutMs must be an integer between 500 and 60000" });
        }
        patch.autoReasoning = {
          classifierModel,
          ...(timeout === undefined ? {} : { timeoutMs: timeout }),
        };
      }
    }

    if ("adminTokenLogin" in body) {
      const mode = normalizeAdminTokenLoginMode(body.adminTokenLogin);
      if (!mode) return res.status(400).json({ error: "invalid_admin_token_login" });
      patch.adminTokenLogin = mode;
    }

    if ("communityBenchmarksSharingEnabled" in body) {
      if (typeof body.communityBenchmarksSharingEnabled !== "boolean") {
        return res.status(400).json({ error: "communityBenchmarksSharingEnabled must be a boolean" });
      }
      patch.communityBenchmarksSharingEnabled = body.communityBenchmarksSharingEnabled;
    }

    if ("anonymousUsageSharingEnabled" in body) {
      if (typeof body.anonymousUsageSharingEnabled !== "boolean") {
        return res.status(400).json({ error: "anonymousUsageSharingEnabled must be a boolean" });
      }
      patch.anonymousUsageSharingEnabled = body.anonymousUsageSharingEnabled;
    }

    if ("defaultPassthroughAccountId" in body) {
      const accountId = String(body.defaultPassthroughAccountId ?? "").trim();
      if (accountId) {
        const account = (await store.listAccounts()).find((a) => a.id === accountId);
        if (!isOpenAiEnabledAccount(account)) {
          return res.status(400).json({
            error: "defaultPassthroughAccountId must reference an enabled OpenAI account",
          });
        }
        patch.defaultPassthroughAccountId = accountId;
      } else {
        patch.defaultPassthroughAccountId = undefined;
      }
    }

    if ("imageRequestModelOverride" in body) {
      const model = String(body.imageRequestModelOverride ?? "").trim();
      if (model) {
        const discoveredModels = await discoverModels(
          store,
          openaiBaseUrl,
          mistralBaseUrl,
          zaiBaseUrl,
        );
        const aliases = await store.listModelAliases();
        const validModelKeys = new Set<string>([
          ...discoveredModels
            .map((entry: any) => normalizeModelLookupKey(entry?.id))
            .filter(Boolean),
          ...aliases
            .filter((alias) => alias.enabled)
            .map((alias) => normalizeModelLookupKey(alias.id))
            .filter(Boolean),
        ]);
        const modelKey = normalizeModelLookupKey(model);
        if (!validModelKeys.has(modelKey)) {
          return res.status(400).json({
            error: "imageRequestModelOverride must reference an exposed model or enabled alias",
          });
        }
        patch.imageRequestModelOverride = model;
      } else {
        patch.imageRequestModelOverride = undefined;
      }
    }

    const settings: StoreSettings = await store.patchSettings(patch);
    if ("anonymousUsageSharingEnabled" in patch && options.anonymousUsageSharing) {
      try {
        await options.anonymousUsageSharing.applySettings(settings);
      } catch {
        return res.status(500).json({
          error: "Anonymous usage sharing was disabled, but its unsent state could not be removed",
        });
      }
    }
    if ("communityBenchmarksSharingEnabled" in patch && options.communityBenchmarks) {
      try {
        await options.communityBenchmarks.applySettings(settings);
      } catch {
        return res.status(500).json({
          error: "Community benchmark sharing was changed, but its unsent state could not be updated",
        });
      }
    }
    const { multivibeCloud: _privateCloud, ...publicSettings } = settings;
    res.json({ ok: true, settings: publicSettings });
  });

  router.get("/cloud/accessible-models", async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.multivibeCloud) return res.status(503).json({ error: "MultiVibe Cloud is unavailable" });
    try { return res.json(await (cloudAccessibleModels ? cloudAccessibleModels() : options.multivibeCloud.getAccessibleModels())); }
    catch { return res.status(502).json({ error: "Cloud access could not be checked" }); }
  });

  router.get("/cloud/models", async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.multivibeCloud) return res.status(503).json({ error: "MultiVibe Cloud is unavailable" });
    try { return res.json(await options.multivibeCloud.getModelCatalog()); }
    catch { return res.status(502).json({ error: "MultiVibe Cloud catalog could not be loaded" }); }
  });

  router.get("/cloud", async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.multivibeCloud) {
      return res.json({ status: "unavailable", topupUrl: "https://app.multivibe.cloud/billing" });
    }
    // Four Cloud calls, a possible token rotation and API-key provisioning sit
    // behind this GET; serve one snapshot per connection generation.
    return res.json(await (cloudStatus ? cloudStatus() : options.multivibeCloud.getStatus()));
  });

  router.post("/cloud/disconnect", async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.multivibeCloud) return res.status(503).json({ error: "MultiVibe Cloud is unavailable" });
    try {
      await options.multivibeCloud.disconnect();
      return res.json({ ok: true });
    } catch {
      return res.status(503).json({ error: "MultiVibe Cloud disconnection failed" });
    }
  });

  router.post("/cloud/connect", async (req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.multivibeCloud) return res.status(503).json({ error: "MultiVibe Cloud is unavailable" });
    try {
      const callbackOrigin = typeof req.body?.callbackOrigin === "string"
        && req.body.callbackOrigin.trim() ? req.body.callbackOrigin : undefined;
      return res.json(await options.multivibeCloud.startConnection(callbackOrigin));
    } catch (error: any) {
      return res.status(503).json({ error: error?.message ?? "MultiVibe Cloud connection failed" });
    }
  });

  router.get("/cloud/oauth/callback", async (req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!options.multivibeCloud) return res.status(404).send("MultiVibe Cloud is unavailable");
    const allowedQueryKeys = new Set(["state", "code", "error", "error_description"]);
    const queryKeys = Object.keys(req.query);
    const hasUnexpectedQuery = queryKeys.some((key) => !allowedQueryKeys.has(key));
    const hasDuplicateQuery = ["state", "code", "error", "error_description"].some((key) => Array.isArray(req.query[key]));
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const error = typeof req.query.error === "string" ? req.query.error : "";
    if (hasUnexpectedQuery || hasDuplicateQuery || !MULTIVIBE_CLOUD_FLOW_ID_PATTERN.test(state)) {
      return res.redirect(303, "/?tab=accounts&cloud=error");
    }
    if (error) {
      await options.multivibeCloud.failConnection(state, "Cloud authorization was cancelled");
      return res.redirect(303, "/?tab=accounts&cloud=cancelled");
    }
    const code = typeof req.query.code === "string" ? req.query.code : "";
    if (!state || !code) {
      await options.multivibeCloud.failConnection(state, "Cloud authorization failed");
      return res.redirect(303, "/?tab=accounts&cloud=error");
    }
    try {
      await options.multivibeCloud.completeConnection(state, code);
      return res.redirect(303, "/?tab=accounts&cloud=connected");
    } catch {
      await options.multivibeCloud.failConnection(state, "Cloud authorization failed");
      return res.redirect(303, "/?tab=accounts&cloud=error");
    }
  });

  /**
   * A member policy may only route to models that member can already call.
   * Without this check an alias would bypass the per-user `allowedModels`
   * restriction at inference time.
   */
  const memberAliasModelsDenied = async (
    userId: string,
    alias: ModelAlias,
  ): Promise<string[] | null> => {
    const user = await store.findUser(userId);
    if (!user || user.status !== "active") return null;
    const allowed = (user.allowedModels ?? [])
      .map(normalizeModelLookupKey)
      .filter(Boolean);
    if (!allowed.length) return [];
    const keys = new Set(allowed);
    return [
      ...new Set(
        alias.rules
          .flatMap((rule) => rule.candidates.map((candidate) => candidate.model))
          .filter((model) => !keys.has(normalizeModelLookupKey(model))),
      ),
    ];
  };

  const aliasOwnerId = (req: express.Request): string | undefined => {
    const auth = getAuth(req);
    return auth && auth.role !== "admin" ? auth.userId : undefined;
  };

  /**
   * A policy may only pin the provider accounts its own owner configured: a
   * member policy the member's connections, a host policy the shared pool.
   * Admins are not exempt — a host policy must never spend a member's
   * provider quota, and a member policy must never borrow a peer's or the
   * host's. Unknown ids are refused too: they could only resolve to an
   * account this policy has no claim on.
   */
  const aliasAccountScopeDenied = async (
    ownerId: string | undefined,
    alias: ModelAlias,
  ): Promise<string[]> => {
    const accounts = await store.listAccounts();
    const ownerOf = new Map(
      accounts.map((account) => [account.id, account.ownerId ?? undefined]),
    );
    const denied = alias.rules
      .flatMap((rule) => rule.candidates)
      .flatMap((candidate) => candidate.accountIds ?? [])
      .filter((accountId) => !ownerOf.has(accountId) || ownerOf.get(accountId) !== ownerId);
    return [...new Set(denied)];
  };

  router.get("/model-aliases", async (req, res) => {
    const auth = getAuth(req);
    const aliases = await store.listModelAliases();
    res.json({
      modelAliases:
        auth && auth.role !== "admin"
          ? aliases.filter((alias) => alias.ownerId === auth.userId)
          : aliases,
    });
  });

  router.post("/model-aliases/simulate", (req, res) => {
    if (!smartRouting) return res.status(503).json({ error: "smart routing is unavailable" });
    const alias = migrateModelAlias(req.body?.alias ?? req.body);
    const errors = validateSmartAlias(alias);
    if (errors.length) return res.status(400).json({ error: errors[0], errors });
    const input = req.body?.request ?? {};
    const routing = parseRoutingHeaders(
      {
        "x-multivibe-priority": input.priority ?? "standard",
        "x-multivibe-execution": input.executionMode ?? "sync",
      },
      input.application ?? "simulation",
      typeof input.now === "number" ? input.now : Date.now(),
    );
    routing.effort = input.effort;
    routing.modalities = Array.isArray(input.modalities) ? input.modalities : ["text"];
    routing.requiresTools = Boolean(input.requiresTools);
    routing.estimatedInputTokens = Math.max(0, Number(input.inputTokens) || 0);
    const decision = evaluateAliasPolicy(
      alias,
      routing,
      smartRouting.resources(alias.id, alias),
      Math.max(1, Number(input.outputTokens) || 8_192),
    );
    res.json({
      rule: decision.rule?.id,
      onNoCapacity: decision.onNoCapacity,
      decision: decision.eligible[0]
        ? {
            model: decision.eligible[0].config.model,
            accountId: decision.eligible[0].resource.accountId,
            location: decision.eligible[0].resource.location,
            score: decision.eligible[0].score,
          }
        : undefined,
      candidates: decision.candidates,
    });
  });

  router.post("/model-aliases", async (req, res) => {
    const body = req.body ?? {};
    const id = sanitizeAliasId(body.id);
    if (!id) return res.status(400).json({ error: "id required" });
    const auth = getAuth(req);
    const owner = aliasOwnerId(req);
    if (auth && auth.role !== "admin" && !owner) {
      return res.status(403).json({ error: "forbidden" });
    }

    if (typeof body.targets !== "undefined") {
      const targets = normalizeAliasTargets(body.targets);
      if (!targets.length)
        return res.status(400).json({ error: "at least one target is required" });
      const targetErr = validateAliasTargets(targets);
      if (targetErr) return res.status(400).json({ error: targetErr });
      body.targets = targets;
    }
    const alias = migrateModelAlias({ ...body, id });
    if (owner) {
      // Policy names are global because inference resolves them by name. A
      // member never takes over an existing policy or model, host or peer.
      const aliases = await store.listModelAliases();
      if (aliases.some((entry) => entry.id === id)) {
        return res.status(409).json({ error: "alias_exists" });
      }
      const catalog = await discoverModels(
        store,
        openaiBaseUrl,
        mistralBaseUrl,
        zaiBaseUrl,
      ).catch(() => []);
      const taken = new Set(
        catalog.map((entry) => normalizeModelLookupKey(entry.id)).filter(Boolean),
      );
      // A restricted member may hold an explicit grant for a model that is
      // temporarily missing from discovery; never let a private policy shadow
      // that name.
      const granted = await store.listUsers();
      for (const user of granted) {
        for (const model of user.allowedModels ?? []) {
          taken.add(normalizeModelLookupKey(model));
        }
      }
      if (taken.has(normalizeModelLookupKey(id))) {
        return res.status(409).json({ error: "alias_conflicts_with_model" });
      }
      alias.ownerId = owner;
    } else {
      delete alias.ownerId;
    }
    const errors = validateSmartAlias(alias);
    if (errors.length) return res.status(400).json({ error: errors[0], errors });
    const foreignAccounts = await aliasAccountScopeDenied(owner, alias);
    if (foreignAccounts.length) {
      return res
        .status(403)
        .json({ error: "accounts_not_allowed", accountIds: foreignAccounts });
    }
    if (owner) {
      const denied = await memberAliasModelsDenied(owner, alias);
      if (denied === null) return res.status(403).json({ error: "inactive_user" });
      if (denied.length) {
        return res.status(403).json({ error: "models_not_allowed", models: denied });
      }
    }
    await store.upsertModelAlias(alias);
    res.json({ ok: true, modelAlias: alias });
  });

  router.patch("/model-aliases/:id", async (req, res) => {
    const body = req.body ?? {};
    const current = (await store.listModelAliases()).find(
      (alias) => alias.id === req.params.id,
    );
    if (!current) return res.status(404).json({ error: "not found" });
    if (!ownsResource(req, current.ownerId)) {
      return res.status(403).json({ error: "forbidden" });
    }
    const patch: Partial<ModelAlias> = {};

    if (typeof body.enabled !== "undefined") patch.enabled = Boolean(body.enabled);
    if (typeof body.description !== "undefined") patch.description =
      typeof body.description === "string" && body.description.trim()
        ? body.description.trim()
        : undefined;
    if (typeof body.defaults !== "undefined") patch.defaults = body.defaults;
    if (typeof body.rules !== "undefined") patch.rules = body.rules;
    if (typeof body.targets !== "undefined") {
      const targets = normalizeAliasTargets(body.targets);
      if (!targets.length) {
        return res
          .status(400)
          .json({ error: "at least one target is required" });
      }
      const targetErr = validateAliasTargets(targets);
      if (targetErr) return res.status(400).json({ error: targetErr });
      patch.rules = migrateModelAlias({ ...current, schemaVersion: 1, targets }).rules;
    }
    const candidate = migrateModelAlias({ ...current, ...patch, id: current.id });
    const errors = validateSmartAlias(candidate);
    if (errors.length) return res.status(400).json({ error: errors[0], errors });
    const foreignAccounts = await aliasAccountScopeDenied(current.ownerId, candidate);
    if (foreignAccounts.length) {
      return res
        .status(403)
        .json({ error: "accounts_not_allowed", accountIds: foreignAccounts });
    }
    if (current.ownerId) {
      const denied = await memberAliasModelsDenied(current.ownerId, candidate);
      if (denied === null) return res.status(403).json({ error: "inactive_user" });
      if (denied.length) {
        return res.status(403).json({ error: "models_not_allowed", models: denied });
      }
    }
    const updated = await store.patchModelAlias(req.params.id, patch);
    res.json({ ok: true, modelAlias: updated });
  });

  router.delete("/model-aliases/:id", async (req, res) => {
    const current = (await store.listModelAliases()).find(
      (alias) => alias.id === req.params.id,
    );
    if (!current) return res.status(404).json({ error: "not found" });
    if (!ownsResource(req, current.ownerId)) {
      return res.status(403).json({ error: "forbidden" });
    }
    const ok = await store.deleteModelAlias(req.params.id);
    if (!ok) return res.status(404).json({ error: "not found" });
    res.json({ ok: true });
  });

  router.get("/traces", async (req, res) => {
    const hasPaginationQuery =
      typeof req.query.page !== "undefined" ||
      typeof req.query.pageSize !== "undefined";
    const hasLegacyLimit = typeof req.query.limit !== "undefined";

    if (hasLegacyLimit && !hasPaginationQuery) {
      const limit = Number(req.query.limit ?? 100);
      return res.json({
        traces: filterVisibleTraces(await readTracesLegacy(limit)),
      });
    }

    const page = Math.max(1, Number(req.query.page ?? 1) || 1);
    const pageSize = Math.max(
      1,
      Math.min(
        pageSizeMax,
        Number(req.query.pageSize ?? pageSizeMax) || pageSizeMax,
      ),
    );
    const { sinceMs, untilMs } = parseTraceWindowBounds(
      req.query as Record<string, unknown>,
    );
    const projectId =
      typeof req.query.projectId === "string" ? req.query.projectId.trim() : "";
    const userIdFilter =
      scopedUserId(req) ??
      (typeof req.query.userId === "string" ? req.query.userId.trim() : "");
    const start = (page - 1) * pageSize;
    let paged: Array<Record<string, unknown>>;
    let total: number;
    let stats: ReturnType<typeof buildTraceStats>;
    if (traceManager.queryAnalytics) {
      // Filter, order, count and slice in SQL. Only the requested page is
      // parsed, and the header stats come from the hourly rollups instead of
      // being recomputed over the whole window on every poll.
      const pageResult = await traceManager.queryAnalytics("recent-page", {
        limit: pageSize,
        offset: start,
        sinceMs,
        untilMs,
        projectId: projectId || undefined,
        userId: userIdFilter || undefined,
      });
      paged = (pageResult?.items ?? []).map((trace: Record<string, unknown>) => {
        const { requestHeaders, ...rest } = trace as { requestHeaders?: unknown };
        return { ...rest, hasRequestHeaders: typeof requestHeaders !== "undefined" };
      });
      total = Number(pageResult?.total ?? 0);
      const rolled = await traceManager.getTraceStats(sinceMs, untilMs, {
        projectId: projectId || undefined,
        userId: userIdFilter || undefined,
      });
      stats = rolled.stats;
    } else {
      const traces = filterVisibleTraces(await readTraceListWindow());
      const filtered = filterTracesByWindow(traces, sinceMs, untilMs).filter(
        (trace) =>
          (!projectId || trace.projectId === projectId) &&
          (!userIdFilter || trace.userId === userIdFilter),
      );
      const sorted = [...filtered].sort((a, b) => b.at - a.at);
      total = sorted.length;
      paged = start >= total ? [] : sorted.slice(start, start + pageSize);
      stats = buildTraceStats(sorted);
    }
    const totalPages = Math.max(1, Math.ceil(total / pageSize));

    return res.json({
      traces: paged,
      pagination: {
        page,
        pageSize,
        total,
        totalPages,
        hasPrev: page > 1,
        hasNext: page < totalPages,
      },
      stats,
      filters: {
        sinceMs,
        untilMs,
        projectId: projectId || undefined,
        userId: userIdFilter || undefined,
      },
    });
  });

  router.get("/traces/export.zip", async (req, res) => {
    const { sinceMs, untilMs } = parseTraceWindowBounds(
      req.query as Record<string, unknown>,
    );
    const userIdFilter =
      scopedUserId(req) ??
      (typeof req.query.userId === "string" ? req.query.userId.trim() : "");
    const traces = filterTracesByWindow(
      filterVisibleTraces(await readTraceWindow()),
      sinceMs,
      untilMs,
    )
      .filter((trace) => !userIdFilter || trace.userId === userIdFilter)
      .sort((a, b) => a.at - b.at);

    const exportedAt = Date.now();
    const files: Array<{ name: string; data: Buffer }> = [
      {
        name: "metadata.json",
        data: Buffer.from(
          JSON.stringify(
            {
              exportedAt,
              count: traces.length,
              filters: { sinceMs, untilMs, userId: userIdFilter || undefined },
            },
            null,
            2,
          ),
          "utf8",
        ),
      },
      {
        name: "traces.jsonl",
        data: Buffer.from(
          traces.map((t) => JSON.stringify(t)).join("\n") + (traces.length ? "\n" : ""),
          "utf8",
        ),
      },
    ];

    const zip = createZipBuffer(files);
    const stamp = new Date(exportedAt).toISOString().replace(/[:.]/g, "-");
    res.setHeader("content-type", "application/zip");
    res.setHeader(
      "content-disposition",
      `attachment; filename="traces-export-${stamp}.zip"`,
    );
    res.setHeader("content-length", String(zip.length));
    res.send(zip);
  });

  router.get("/traces/:id", async (req, res) => {
    const trace = await readTraceById(req.params.id);
    if (!trace || isHiddenTraceRoute(trace.route)) {
      return res.status(404).json({ error: "not found" });
    }
    if (!ownsResource(req, trace.userId)) {
      return res.status(404).json({ error: "not found" });
    }
    res.json({ trace });
  });

  router.use("/stats", (_req, res, next) => {
    const analytics = traceManager.getPersistenceStatus?.().analytics;
    if (analytics && (!analytics.ready || analytics.error)) {
      res.setHeader("Retry-After", "5");
      return res.status(503).json({ error: analytics.error ? "Statistics indexing needs attention" : "Statistics history is being indexed", analytics });
    }
    next();
  });

  router.get("/stats/usage", async (req, res) => {
    const accountIdFilter =
      typeof req.query.accountId === "string" ? req.query.accountId.trim() : "";
    const routeFilter =
      typeof req.query.route === "string" ? req.query.route.trim() : "";
    const applicationFilter =
      typeof req.query.application === "string"
        ? req.query.application.trim()
        : "";
    const projectIdFilter =
      typeof req.query.projectId === "string" ? req.query.projectId.trim() : "";
    const keyIdFilter =
      typeof req.query.keyId === "string" ? req.query.keyId.trim() : "";
    const sinceMs = parseQueryNumber(req.query.sinceMs);
    const untilMs = parseQueryNumber(req.query.untilMs);
    const ownScope = scopedUserId(req);
    const userIdFilter =
      ownScope ??
      (typeof req.query.userId === "string" ? req.query.userId.trim() : "");

    if (traceManager.queryAnalytics) {
      const report = await traceManager.queryAnalytics("usage", { sinceMs, untilMs, accountId: accountIdFilter, route: routeFilter, application: applicationFilter, projectId: projectIdFilter, apiKeyId: keyIdFilter, userId: userIdFilter || undefined });
      const accounts = await store.listAccounts();
      const meta = new Map(
        accounts
          .filter((account) => !ownScope || account.ownerId === ownScope)
          .map(a => [a.id, { id: a.id, provider: a.provider ?? "openai", email: a.email, enabled: a.enabled }]),
      );
      report.byAccount = report.byAccount.map((entry: any) => ({ ...entry, account: meta.get(entry.accountId) ?? { id: entry.accountId } }));
      return res.json({ ok: true, filters: { sinceMs, untilMs, accountId: accountIdFilter || undefined, route: routeFilter || undefined, application: applicationFilter || undefined, projectId: projectIdFilter || undefined, apiKeyId: keyIdFilter || undefined, userId: userIdFilter || undefined }, ...report, analytics: traceManager.getPersistenceStatus().analytics });
    }

    const traces = filterVisibleTraces(await readStatsHistoryRange(sinceMs, untilMs));
    const filtered = traces.filter((t) => {
      if (accountIdFilter && t.accountId !== accountIdFilter) return false;
      if (routeFilter && t.route !== routeFilter) return false;
      if (applicationFilter && t.application !== applicationFilter) return false;
      if (projectIdFilter && t.projectId !== projectIdFilter) return false;
      if (keyIdFilter && t.apiKeyId !== keyIdFilter) return false;
      if (userIdFilter && t.userId !== userIdFilter) return false;
      return true;
    });
    const usageTraces = filtered.filter(
      (trace) =>
        trace.traceKind === undefined || trace.traceKind === "upstream-attempt",
    );

    const globalAgg = createUsageAggregate();
    const byAccount = new Map<string, ReturnType<typeof createUsageAggregate>>();
    const byRoute = new Map<string, ReturnType<typeof createUsageAggregate>>();
    const byApplication = new Map<string, ReturnType<typeof createUsageAggregate>>();
    const byApiKey = new Map<string, ReturnType<typeof emptyUsage>>();
    const apiKeyMeta = new Map<string, { application?: string; keyPreview?: string; firstAt?: number; lastAt?: number }>();

    for (const trace of usageTraces) {
      addTraceToAggregate(globalAgg, trace);

      const accountKey = trace.accountId ?? "unknown";
      if (!byAccount.has(accountKey))
        byAccount.set(accountKey, createUsageAggregate());
      addTraceToAggregate(byAccount.get(accountKey)!, trace);

      const routeKey = trace.route ?? "unknown";
      if (!byRoute.has(routeKey)) byRoute.set(routeKey, createUsageAggregate());
      addTraceToAggregate(byRoute.get(routeKey)!, trace);

      const applicationKey = trace.application ?? "unattributed";
      if (!byApplication.has(applicationKey))
        byApplication.set(applicationKey, createUsageAggregate());
      addTraceToAggregate(byApplication.get(applicationKey)!, trace);

      const apiKeyId = trace.apiKeyId ?? "unattributed";
      if (!byApiKey.has(apiKeyId)) byApiKey.set(apiKeyId, emptyUsage());
      addProjectTrace(byApiKey.get(apiKeyId)!, trace);
      // "unattributed" is not an application; only real keys carry that label.
      const knownKey = apiKeyMeta.get(apiKeyId);
      const attribution = apiKeyId === "unattributed" ? {} : { application: trace.application, keyPreview: trace.apiKeyPreview };
      if (!knownKey) apiKeyMeta.set(apiKeyId, { ...attribution, firstAt: trace.at, lastAt: trace.at });
      else {
        if (!knownKey.keyPreview && trace.apiKeyPreview) knownKey.keyPreview = trace.apiKeyPreview;
        knownKey.firstAt = Math.min(knownKey.firstAt ?? trace.at, trace.at);
        knownKey.lastAt = Math.max(knownKey.lastAt ?? trace.at, trace.at);
      }
    }

    const accounts = await store.listAccounts();
    const membershipScope = scopedUserId(req);
    const accountMeta = new Map(
      accounts
        .filter((account) => !membershipScope || account.ownerId === membershipScope)
        .map((a) => [
        a.id,
        {
          id: a.id,
          provider: a.provider ?? "openai",
          email: a.email,
          enabled: a.enabled,
        },
      ]),
    );

    const byAccountOut = Array.from(byAccount.entries())
      .map(([accountId, agg]) => ({
        accountId,
        account: accountMeta.get(accountId) ?? {
          id: accountId,
          provider: undefined,
          email: undefined,
          enabled: undefined,
        },
        ...finalizeAggregate(agg),
      }))
      .sort((a, b) => b.requests - a.requests);

    const byRouteOut = Array.from(byRoute.entries())
      .map(([route, agg]) => ({ route, ...finalizeAggregate(agg) }))
      .sort((a, b) => b.requests - a.requests);
    const byApplicationOut = Array.from(byApplication.entries())
      .map(([application, agg]) => ({ application, ...finalizeAggregate(agg) }))
      .sort((a, b) => b.requests - a.requests);
    const byProjectOut = aggregateProjectUsage(usageTraces);
    const byApiKeyOut = Array.from(byApiKey.entries())
      .map(([apiKeyId, usage]) => ({ apiKeyId, ...(apiKeyMeta.get(apiKeyId) ?? {}), ...finalizeUsage(usage) }))
      .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests);

    res.json({
      ok: true,
      filters: {
        accountId: accountIdFilter || undefined,
        route: routeFilter || undefined,
        application: applicationFilter || undefined,
        projectId: projectIdFilter || undefined,
        apiKeyId: keyIdFilter || undefined,
        sinceMs,
        untilMs,
      },
      totals: finalizeAggregate(globalAgg),
      byAccount: byAccountOut,
      byRoute: byRouteOut,
      byApplication: byApplicationOut,
      byApiKey: byApiKeyOut,
      byProject: byProjectOut,
      tracesEvaluated: traces.length,
      tracesMatched: usageTraces.length,
    });
  });

  router.get("/stats/sessions", async (req, res) => {
    const applicationFilter =
      typeof req.query.application === "string"
        ? req.query.application.trim()
        : "";
    const projectIdFilter =
      typeof req.query.projectId === "string" ? req.query.projectId.trim() : "";
    const keyIdFilter =
      typeof req.query.keyId === "string" ? req.query.keyId.trim() : "";
    const sinceMs = parseQueryNumber(req.query.sinceMs);
    const untilMs = parseQueryNumber(req.query.untilMs);
    const ownScope = scopedUserId(req);
    const userIdFilter =
      ownScope ??
      (typeof req.query.userId === "string" ? req.query.userId.trim() : "");
    const limit = Math.max(
      1,
      Math.min(500, Math.floor(parseQueryNumber(req.query.limit) ?? 100)),
    );
    const offset = Math.max(
      0,
      Math.floor(parseQueryNumber(req.query.offset) ?? 0),
    );

    if (traceManager.queryAnalytics) {
      const report = await traceManager.queryAnalytics("sessions", { sinceMs, untilMs, application: applicationFilter, projectId: projectIdFilter, apiKeyId: keyIdFilter, userId: userIdFilter || undefined, limit, offset });
      return res.json({ ok: true, filters: { sinceMs, untilMs, application: applicationFilter || undefined, projectId: projectIdFilter || undefined, apiKeyId: keyIdFilter || undefined, userId: userIdFilter || undefined }, ...report,
        coverage: { totalAttempts: report.summary.totalAttempts, identifiedAttempts: report.summary.attempts, ratio: report.summary.coverage }, analytics: traceManager.getPersistenceStatus().analytics });
    }

    const traces = filterVisibleTraces(
      await readStatsHistoryRange(sinceMs, untilMs),
    );
    const filtered = traces.filter((t) => {
      if (applicationFilter && t.application !== applicationFilter) return false;
      if (projectIdFilter && t.projectId !== projectIdFilter) return false;
      if (keyIdFilter && t.apiKeyId !== keyIdFilter) return false;
      if (userIdFilter && t.userId !== userIdFilter) return false;
      return true;
    });
    const { summary, sessions } = aggregateSessionUsage(filtered);

    res.json({
      ok: true,
      filters: {
        application: applicationFilter || undefined,
        projectId: projectIdFilter || undefined,
        apiKeyId: keyIdFilter || undefined,
        sinceMs,
        untilMs,
      },
      coverage: {
        totalAttempts: summary.totalAttempts,
        identifiedAttempts: summary.attempts,
        ratio: summary.coverage,
      },
      summary,
      total: sessions.length,
      sessions: sessions.slice(offset, offset + limit),
    });
  });

  router.get("/stats/sessions/:key/turns", async (req, res) => {
    const sessionKey = String(req.params.key ?? "").trim().toLowerCase();
    if (!/^[0-9a-f]{8,64}$/.test(sessionKey)) {
      return res.status(400).json({ error: "invalid session key" });
    }
    const sinceMs = parseQueryNumber(req.query.sinceMs);
    const untilMs = parseQueryNumber(req.query.untilMs);
    const keyIdFilter =
      typeof req.query.keyId === "string" ? req.query.keyId.trim() : "";
    const ownScope = scopedUserId(req);
    const userIdFilter =
      ownScope ??
      (typeof req.query.userId === "string" ? req.query.userId.trim() : "");
    if (traceManager.queryAnalytics) {
      const report = await traceManager.queryAnalytics("turns", { sinceMs, untilMs, sessionKey, apiKeyId: keyIdFilter || undefined, userId: userIdFilter || undefined, limit: parseQueryNumber(req.query.limit), offset: parseQueryNumber(req.query.offset) });
      if (!report.total) return res.status(404).json({ error: "not found" });
      return res.json({ ok: true, filters: { sinceMs, untilMs, apiKeyId: keyIdFilter || undefined, userId: userIdFilter || undefined }, sessionKey, ...report, analytics: traceManager.getPersistenceStatus().analytics });
    }
    const traces = filterVisibleTraces(
      await readStatsHistoryRange(sinceMs, untilMs),
    ).filter((trace) => !userIdFilter || trace.userId === userIdFilter);
    const turns = sessionTurnsFor(traces, sessionKey);
    if (!turns.length) return res.status(404).json({ error: "not found" });
    res.json({ ok: true, filters: { sinceMs, untilMs, userId: userIdFilter || undefined }, sessionKey, turns });
  });

  router.get("/stats/traces", async (req, res) => {
    const sinceMs = parseQueryNumber(req.query.sinceMs);
    const untilMs = parseQueryNumber(req.query.untilMs);
    const keyIdFilter =
      typeof req.query.keyId === "string" ? req.query.keyId.trim() : "";
    const applicationFilter =
      typeof req.query.application === "string" ? req.query.application.trim() : "";
    const projectIdFilter =
      typeof req.query.projectId === "string" ? req.query.projectId.trim() : "";
    const ownScope = scopedUserId(req);
    const userIdFilter =
      ownScope ??
      (typeof req.query.userId === "string" ? req.query.userId.trim() : "");
    const filters = {
      application: applicationFilter || undefined,
      projectId: projectIdFilter || undefined,
      apiKeyId: keyIdFilter || undefined,
      userId: userIdFilter || undefined,
    };
    const [{ totalStored, matched, stats }, moduleAnalytics] = await Promise.all([
      getTraceStats(sinceMs, untilMs, filters),
      traceManager.queryModuleAnalytics(
        ownScope ? [] : moduleManager?.analyticsDescriptors() ?? [],
        { sinceMs, untilMs, ...filters },
      ),
    ]);
    // Extension-contributed metrics participate in the same time window and
    // filters as every other analytics panel.
    stats.moduleAnalytics = moduleAnalytics;

    res.json({
      ok: true,
      filters: { sinceMs, untilMs, application: applicationFilter || undefined, projectId: projectIdFilter || undefined, apiKeyId: keyIdFilter || undefined, userId: userIdFilter || undefined },
      totalStored,
      matched,
      stats,
      analytics: traceManager.getPersistenceStatus().analytics,
    });
  });

  router.post("/accounts", async (req, res) => {
    const body = req.body ?? {};
    if (body.provider === "github-copilot") {
      return res.status(400).json({ error: "Connect GitHub Copilot using device sign-in" });
    }
    if (!body.accessToken)
      return res.status(400).json({ error: "accessToken required" });
    const provider =
      body.provider === "ai-sdk" ? "ai-sdk" :
      body.provider === "mistral"
        ? "mistral"
        : body.provider === "zai"
          ? "zai"
          : body.provider === "xai"
            ? "xai"
          : body.provider === "opencode"
            ? "opencode"
          : body.provider === "openai-compatible"
            ? "openai-compatible"
            : "openai";
    if (provider === "ai-sdk") {
      try { validateSdkAccount(body); } catch (error: any) {
        return res.status(400).json({ error: error.message });
      }
    }
    const allowPrivate = getAuth(req)?.role === "admin";
    let baseUrl: string | undefined;
    try {
      baseUrl = normalizeBaseUrl(body.baseUrl, { allowPrivate });
    } catch (error: any) {
      return res.status(400).json({ error: error?.message ?? String(error) });
    }
    const upstreamMode = normalizeUpstreamMode(body.upstreamMode);
    const compatibilityMode = normalizeCompatibilityMode(
      body.compatibilityMode,
    );
    if (provider === "openai-compatible" && !baseUrl) {
      return res.status(400).json({ error: "baseUrl required for openai-compatible accounts" });
    }
    let capacityProfile: CapacityProfile | undefined;
    try {
      capacityProfile = normalizeCapacityProfile(body.capacityProfile);
      if (!allowPrivate) assertPublicCapacityProfile(capacityProfile);
    } catch (error: any) {
      return res.status(400).json({ error: error?.message ?? String(error) });
    }
    const effectiveLocation =
      body.location === "local" || body.location === "personal-cluster" || body.location === "cloud"
        ? body.location
        : inferAccountLocation({ provider, baseUrl });
    const carbon = parseCarbonSettings(body.carbon);
    if (!carbon.ok) return res.status(400).json({ error: carbon.error });
    if (carbon.value && effectiveLocation === "cloud") {
      return res.status(400).json({ error: "carbon settings need a local or personal-cluster runtime" });
    }
    const account: Account = {
      id: body.id ?? randomUUID(),
      ownerId: scopedUserId(req),
      provider,
      sdkProvider: provider === "ai-sdk" ? body.sdkProvider : undefined,
      sdkModels: provider === "ai-sdk" ? body.sdkModels : undefined,
      upstreamMode: provider === "ai-sdk" ? "chat/completions" : upstreamMode,
      compatibilityMode,
      email: body.email,
      accessToken: body.accessToken,
      refreshToken: body.refreshToken,
      expiresAt: body.expiresAt,
      chatgptAccountId: body.chatgptAccountId,
      xaiUserId: body.xaiUserId,
      xaiAuthScope:
        provider === "xai"
          ? body.xaiAuthScope ??
            `${XAI_OAUTH_ISSUER}::${XAI_OAUTH_CLIENT_ID}`
          : undefined,
      oidcIssuer:
        provider === "xai"
          ? body.oidcIssuer ?? XAI_OAUTH_ISSUER
          : body.oidcIssuer,
      oidcClientId:
        provider === "xai"
          ? body.oidcClientId ?? XAI_OAUTH_CLIENT_ID
          : body.oidcClientId,
      baseUrl: provider === "opencode" ? baseUrl ?? OPENCODE_BASE_URL : baseUrl,
      location: effectiveLocation,
      carbon: carbon.value,
      capacityProfile,
      enabled: body.enabled ?? true,
      priority: body.priority ?? 0,
      usage: body.usage,
      state: body.state,
    };
    if (provider === "opencode") {
      await refreshUsageIfNeeded(account, account.baseUrl!, true);
    }
    await store.addOrUpdate(account);
    res.json({ ok: true, account: redact(account) });
  });

  router.patch("/accounts/:id", async (req, res) => {
    const body = { ...(req.body ?? {}) };
    const allowPrivate = getAuth(req)?.role === "admin";
    if ("baseUrl" in body) {
      try {
        body.baseUrl = normalizeBaseUrl(body.baseUrl, { allowPrivate });
      } catch (error: any) {
        return res.status(400).json({ error: error?.message ?? String(error) });
      }
    }
    if ("upstreamMode" in body) {
      body.upstreamMode = normalizeUpstreamMode(body.upstreamMode);
    }
    if ("compatibilityMode" in body) {
      body.compatibilityMode = normalizeCompatibilityMode(
        body.compatibilityMode,
      );
    }
    if ("location" in body && body.location !== "local" && body.location !== "personal-cluster" && body.location !== "cloud") {
      return res.status(400).json({ error: "location must be local, personal-cluster, or cloud" });
    }
    if ("capacityProfile" in body) {
      try {
        body.capacityProfile = normalizeCapacityProfile(body.capacityProfile);
        if (!allowPrivate) assertPublicCapacityProfile(body.capacityProfile as CapacityProfile | undefined);
      } catch (error: any) {
        return res.status(400).json({ error: error?.message ?? String(error) });
      }
    }
    const existing = (await store.listAccounts()).find((a) => a.id === req.params.id);
    if (!existing || !accountVisible(req, existing)) return res.status(404).json({ error: "not found" });
    if (existing.multivibeTeam?.readOnly) return res.status(409).json({ error: "Synchronized Team providers are read-only; duplicate the provider for local changes" });
    if (getAuth(req)?.role !== "admin") delete body.ownerId;
    const next = { ...existing, ...body };
    if ("carbon" in body) {
      const carbon = parseCarbonSettings(body.carbon);
      if (!carbon.ok) return res.status(400).json({ error: carbon.error });
      body.carbon = carbon.value;
      const carbonLocation = body.location ?? existing.location;
      if (carbon.value && carbonLocation !== "local" && carbonLocation !== "personal-cluster") {
        return res.status(400).json({ error: "carbon settings need a local or personal-cluster runtime" });
      }
    }
    if (next.provider === "github-copilot") {
      if (existing.provider !== "github-copilot") return res.status(400).json({ error: "Connect GitHub Copilot using device sign-in" });
      try { trustedCopilotBaseUrl(next.baseUrl); } catch (error: any) { return res.status(400).json({ error: error.message }); }
    }
    if (next.provider === "ai-sdk") {
      try { validateSdkAccount(next); } catch (error: any) { return res.status(400).json({ error: error.message }); }
      body.upstreamMode = "chat/completions";
    }
    if (normalizeProvider(next) === "openai-compatible" && !next.baseUrl) {
      return res.status(400).json({ error: "baseUrl required for openai-compatible accounts" });
    }
    const updated = await store.patchAccount(req.params.id, body);
    if (!updated) return res.status(404).json({ error: "not found" });
    await store.flushIfDirty();
    res.json({ ok: true, account: redact(updated) });
  });

  router.delete("/accounts/:id", async (req, res) => {
    const existing=(await store.listAccounts()).find(account=>account.id===req.params.id);
    if(existing && !accountVisible(req, existing)) return res.status(404).json({ error: "not found" });
    if(existing?.multivibeTeam?.readOnly)return res.status(409).json({error:"Synchronized Team providers must be removed from Multivibe Cloud"});
    const ok = await store.deleteAccount(req.params.id);
    if (!ok) return res.status(404).json({ error: "not found" });
    res.json({ ok: true });
  });

  router.post("/accounts/:id/unblock", async (req, res) => {
    const account = (await store.listAccounts()).find(
      (a) => a.id === req.params.id,
    );
    if (!account || !accountVisible(req, account)) return res.status(404).json({ error: "not found" });
    const targetModel = typeof req.query.model === "string" && req.query.model.trim()
      ? req.query.model.trim().toLowerCase()
      : undefined;
    if (targetModel) {
      const modelBlocks = { ...account.state?.modelBlocks };
      delete modelBlocks[targetModel];
      account.state = { ...account.state, modelBlocks };
    } else {
      account.state = { ...account.state, modelBlocks: {} };
    }
    await store.addOrUpdate(account);
    res.json({ ok: true, account: redact(account) });
  });

  router.post("/accounts/:id/refresh-usage", async (req, res) => {
    let account = (await store.listAccounts()).find(
      (a) => a.id === req.params.id,
    );
    if (!account || !accountVisible(req, account)) return res.status(404).json({ error: "not found" });
    account = await ensureValidToken(account, oauthConfig);
    await refreshUsageIfNeeded(account, usageBaseUrlForAccount(account), true);
    await store.addOrUpdate(account);
    await maybeConsumeScheduledWeeklyReset(account.id, store, openaiBaseUrl);
    res.json({ ok: true, account: redact(account) });
  });

  router.get("/accounts/:id/rate-limit-reset-credit", async (req, res) => {
    let account = (await store.listAccounts()).find(
      (candidate) => candidate.id === req.params.id,
    );
    if (!account || !accountVisible(req, account)) return res.status(404).json({ error: "not found" });
    if (normalizeProvider(account) !== "openai") {
      return res.status(400).json({ error: "only OpenAI accounts support reset credits" });
    }
    account = await ensureValidToken(account, oauthConfig);
    await store.addOrUpdate(account);
    try {
      const credit = await rateLimitResetCreditRequest(account, openaiBaseUrl, false);
      res.json({ ok: true, credit });
    } catch (error: any) {
      res.status(502).json({ error: error?.message ?? String(error) });
    }
  });

  router.post("/accounts/:id/rate-limit-reset-credit/consume", async (req, res) => {
    let account = (await store.listAccounts()).find(
      (candidate) => candidate.id === req.params.id,
    );
    if (!account || !accountVisible(req, account)) return res.status(404).json({ error: "not found" });
    if (normalizeProvider(account) !== "openai") {
      return res.status(400).json({ error: "only OpenAI accounts support reset credits" });
    }
    account = await ensureValidToken(account, oauthConfig);
    await store.addOrUpdate(account);
    try {
      const result = await rateLimitResetCreditRequest(account, openaiBaseUrl, true);
      await refreshUsageIfNeeded(account, openaiBaseUrl, true);
      await store.addOrUpdate(account);
      res.json({ ok: true, result, account: redact(account) });
    } catch (error: any) {
      res.status(502).json({ error: error?.message ?? String(error) });
    }
  });

  router.post("/accounts/:id/rate-limit-reset-credit/schedule", async (req, res) => {
    let account = (await store.listAccounts()).find(
      (candidate) => candidate.id === req.params.id,
    );
    if (!account || !accountVisible(req, account)) return res.status(404).json({ error: "not found" });
    if (normalizeProvider(account) !== "openai") {
      return res.status(400).json({ error: "only OpenAI accounts support reset credits" });
    }
    if (account.state?.scheduledWeeklyReset) {
      return res.status(409).json({ error: "an automatic weekly reset is already scheduled" });
    }

    // Scheduling is a local, persisted operation. Do not refresh usage,
    // refresh authentication, check credit availability, or contact the reset
    // endpoint until the monitor observes the configured quota threshold.
    await scheduleWeeklyReset(account, store);
    res.json({ ok: true, account: redact(account) });
  });

  router.delete("/accounts/:id/rate-limit-reset-credit/schedule", async (req, res) => {
    const account = (await store.listAccounts()).find(
      (candidate) => candidate.id === req.params.id,
    );
    if (!account || !accountVisible(req, account)) return res.status(404).json({ error: "not found" });
    const { scheduledWeeklyReset: _cancelled, ...remainingState } =
      account.state ?? {};
    account.state = remainingState;
    await store.addOrUpdate(account);
    res.json({ ok: true, account: redact(account) });
  });

  router.post("/usage/refresh", async (req, res) => {
    const accounts = await refreshAccountsUsage(
      true,
      (account) => accountVisible(req, account),
    );
    res.json({
      ok: true,
      accounts: accounts.map(redact),
    });
  });

  // The dashboard uses this endpoint for lightweight polling. Fresh usage
  // snapshots are left untouched; snapshots whose cache TTL or quota reset
  // has elapsed are refreshed before the current account state is returned.
  router.post("/usage/refresh-stale", async (req, res) => {
    const accounts = await refreshStaleAccountsUsage(
      (account) => accountVisible(req, account),
      accountScopeKey(req),
    );
    res.json({
      ok: true,
      accounts: accounts.map(redact),
    });
  });

  async function completeOpenAiOAuthFlow(
    flow: NonNullable<Awaited<ReturnType<OAuthStateStore["get"]>>>,
    code: string,
    codeVerifier: string,
    redirectUri?: string,
  ) {
    const tokenData = await exchangeCodeForToken(
      oauthConfig,
      code,
      codeVerifier,
      redirectUri,
    );
    let account: Account;
    const accounts = await store.listAccounts();
    if (flow.targetAccountId) {
      const existing = accounts.find((a) => a.id === flow.targetAccountId);
      if (!existing) {
        throw new Error("target account not found for reauth");
      }
      account = mergeTokenIntoAccount(existing, tokenData);
    } else {
      const created = accountFromOAuth(flow, tokenData);
      const duplicate = created.chatgptAccountId
        ? accounts.find((candidate) =>
            candidate.chatgptAccountId === created.chatgptAccountId,
          )
        : undefined;
      account = duplicate
        ? mergeTokenIntoAccount(duplicate, tokenData)
        : created;
    }
    if (flow.ownerId) account.ownerId = flow.ownerId;
    account = await refreshUsageIfNeeded(account, openaiBaseUrl, true);
    await store.addOrUpdate(account);
    await oauthStore.update(flow.id, {
      status: "success",
      completedAt: Date.now(),
      accountId: account.id,
    });
    return account;
  }

  function deviceExpiresAt(device: { expires_at?: number | string; expires_in?: number | string }) {
    if (device.expires_at !== undefined) {
      const raw = device.expires_at;
      const numeric = Number(raw);
      if (Number.isFinite(numeric)) {
        return numeric > 10_000_000_000 ? numeric : numeric * 1000;
      }
      const parsed = Date.parse(String(raw));
      if (Number.isFinite(parsed)) return parsed;
    }
    return Date.now() + (Number(device.expires_in ?? 900) || 900) * 1000;
  }

  router.post("/oauth/start", createAuthRateLimiter({ limit: 10 }), async (req, res) => {
    const email = String(req.body?.email ?? "").trim();
    const targetAccountId = String(req.body?.accountId ?? "").trim() || undefined;
    const provider =
      req.body?.provider === "github-copilot" ? "github-copilot" :
      req.body?.provider === "xai"
        ? "xai"
        : req.body?.provider === "opencode"
          ? "opencode"
          : "openai";
    const method =
      provider === "github-copilot" || provider === "xai" || provider === "opencode" || req.body?.method === "device"
        ? "device"
        : "browser";
    if (provider === "openai" && !email) {
      return res.status(400).json({ error: "email required" });
    }
    if (targetAccountId) {
      const account = (await store.listAccounts()).find((a) => a.id === targetAccountId);
      if (!account || !accountVisible(req, account)) return res.status(404).json({ error: "account not found" });
      if (normalizeProvider(account) !== provider) {
        return res.status(400).json({
          error: `oauth reauth target must be a ${provider} account`,
        });
      }
    }
    const flow = createOAuthState(email, targetAccountId, method, provider);
    flow.ownerId = scopedUserId(req);
    if (method === "device") {
      try {
        if (provider === "xai") {
          const device = await requestXaiDeviceCode();
          await oauthStore.create({
            ...flow,
            deviceAuthId: device.deviceCode,
            userCode: device.userCode,
            verificationUrl:
              device.verificationUrlComplete ?? device.verificationUrl,
            intervalSeconds: device.intervalSeconds,
            expiresAt: device.expiresAt,
          });
          if (options.hostApplication) publishDeviceSignIn({ id: flow.id, provider, code: device.userCode, expiresAt: device.expiresAt });
          return res.json({
            ok: true,
            flowId: flow.id,
            provider,
            method,
            userCode: device.userCode,
            verificationUrl:
              device.verificationUrlComplete ?? device.verificationUrl,
            intervalSeconds: device.intervalSeconds,
            expiresAt: device.expiresAt,
          });
        }
        if (provider === "opencode" || provider === "github-copilot") {
          const device = provider === "github-copilot" ? await requestCopilotDeviceCode() : await requestOpenCodeDeviceCode();
          await oauthStore.create({
            ...flow,
            deviceAuthId: device.deviceCode,
            userCode: device.userCode,
            verificationUrl: device.verificationUrl,
            intervalSeconds: device.intervalSeconds,
            expiresAt: device.expiresAt,
          });
          if (options.hostApplication) publishDeviceSignIn({ id: flow.id, provider, code: device.userCode, expiresAt: device.expiresAt });
          return res.json({
            ok: true,
            flowId: flow.id,
            provider,
            method,
            userCode: device.userCode,
            verificationUrl: device.verificationUrl,
            intervalSeconds: device.intervalSeconds,
            expiresAt: device.expiresAt,
          });
        }
        const device = await requestDeviceCode(oauthConfig);
        const intervalSeconds = Number(device.interval ?? 5) || 5;
        const expiresAt = deviceExpiresAt(device);
        const verificationUrl =
          device.verification_url ??
          device.verification_uri ??
          oauthConfig.deviceVerificationUrl;
        await oauthStore.create({
          ...flow,
          deviceAuthId: device.device_auth_id,
          userCode: device.user_code,
          verificationUrl,
          intervalSeconds,
          expiresAt,
        });
        if (options.hostApplication) publishDeviceSignIn({ id: flow.id, provider, code: device.user_code, expiresAt });
        return res.json({
          ok: true,
          flowId: flow.id,
          method,
          userCode: device.user_code,
          verificationUrl,
          intervalSeconds,
          expiresAt,
        });
      } catch (err: any) {
        return res.status(500).json({
          error: `Device authorization failed: ${err?.message ?? String(err)}`,
        });
      }
    }

    await oauthStore.create(flow);
    const authorizeUrl = buildAuthorizationUrl(oauthConfig, flow);
    res.json({
      ok: true,
      flowId: flow.id,
      method,
      authorizeUrl,
      expectedRedirectUri: oauthConfig.redirectUri,
    });
  });

  router.get("/oauth/status/:flowId", async (req, res) => {
    const flow = await oauthStore.get(req.params.flowId);
    if (!flow || !ownsResource(req, flow.ownerId)) {
      return res.status(404).json({ error: "not found" });
    }
    res.json({
      ok: true,
      flow: {
        ...flow,
        codeVerifier: undefined,
        deviceAuthId: undefined,
      },
    });
  });

  router.post("/oauth/complete", createAuthRateLimiter({ limit: 30 }), async (req, res) => {
    const flowId = String(req.body?.flowId ?? "").trim();
    const input = String(req.body?.input ?? "").trim();
    if (!flowId || !input)
      return res
        .status(400)
        .json({ error: "flowId and input are required" });

    const flow = await oauthStore.get(flowId);
    if (!flow || !ownsResource(req, flow.ownerId)) {
      return res.status(404).json({ error: "flow not found" });
    }
    if (flow.provider === "github-copilot" || flow.provider === "xai" || flow.provider === "opencode") {
      return res.status(400).json({
        error: `${flow.provider === "github-copilot" ? "GitHub Copilot" : flow.provider === "xai" ? "Grok Build" : "OpenCode"} OAuth uses the device-code completion endpoint`,
      });
    }

    const parsed = parseAuthorizationInput(input);
    if (!parsed.code)
      return res.status(400).json({ error: "missing code in pasted input" });
    if (parsed.state && parsed.state !== flow.id)
      return res.status(400).json({ error: "state mismatch" });

    try {
      const account = await completeOpenAiOAuthFlow(flow, parsed.code, flow.codeVerifier);
      return res.json({ ok: true, account: redact(account) });
    } catch (err: any) {
      const message = err?.message ?? String(err);
      await oauthStore.update(flow.id, {
        status: "error",
        error: message,
        completedAt: Date.now(),
      });
      return res
        .status(500)
        .json({ error: `OAuth exchange failed: ${message}` });
    }
  });

  router.post("/oauth/device/poll", createAuthRateLimiter({ limit: 60 }), async (req, res) => {
    const flowId = String(req.body?.flowId ?? "").trim();
    if (!flowId) return res.status(400).json({ error: "flowId is required" });

    const flow = await oauthStore.get(flowId);
    if (!flow || !ownsResource(req, flow.ownerId)) {
      return res.status(404).json({ error: "flow not found" });
    }
    if (flow.method !== "device") {
      return res.status(400).json({ error: "flow is not a device authorization flow" });
    }
    // Authorization codes are single-use. A dashboard refresh failure must not
    // exchange an already completed code again on the next poll.
    if (flow.status === "success") {
      const account = (await store.listAccounts()).find((account) => account.id === flow.accountId);
      return res.json({ ok: true, status: "success", account: account ? redact(account) : undefined });
    }
    if (flow.status === "error") return res.status(400).json({ error: "Device authorization failed. Start a new sign-in." });
    if (flow.expiresAt && flow.expiresAt < Date.now()) {
      await oauthStore.update(flow.id, {
        status: "error",
        error: "device code expired",
        completedAt: Date.now(),
      });
      return res.status(410).json({ error: "device code expired" });
    }

    try {
      if (flow.provider === "github-copilot") {
        if (!flow.deviceAuthId) throw new Error("GitHub device code is missing");
        const result = await pollCopilotDeviceCode(flow.deviceAuthId, flow.intervalSeconds);
        if (result.status === "pending") {
          await oauthStore.update(flow.id, { intervalSeconds: result.intervalSeconds });
          return res.json({ ok: true, status: "pending", intervalSeconds: result.intervalSeconds });
        }
        const existing = flow.targetAccountId
          ? (await store.listAccounts()).find((account) => account.id === flow.targetAccountId)
          : undefined;
        if (flow.targetAccountId && (!existing || normalizeProvider(existing) !== "github-copilot")) {
          throw new Error("Target GitHub Copilot account not found for reauth");
        }
        const account = await accountFromCopilotOAuth(flow, result.githubToken, existing);
        if (flow.ownerId) account.ownerId = flow.ownerId;
        await refreshUsageIfNeeded(account, account.baseUrl ?? COPILOT_BASE_URL, true);
        await store.addOrUpdate(account);
        await oauthStore.update(flow.id, { status: "success", completedAt: Date.now(), accountId: account.id });
        return res.json({ ok: true, status: "success", account: redact(account) });
      }
      if (flow.provider === "opencode") {
        if (!flow.deviceAuthId) {
          throw new Error("OpenCode device authorization is missing its device code");
        }
        const result = await pollOpenCodeDeviceCode(
          flow.deviceAuthId,
          flow.intervalSeconds,
        );
        if (result.status === "pending") {
          await oauthStore.update(flow.id, {
            intervalSeconds: result.intervalSeconds,
          });
          return res.json({
            ok: true,
            status: "pending",
            intervalSeconds: result.intervalSeconds,
          });
        }
        const accounts = await store.listAccounts();
        const existing = flow.targetAccountId
          ? accounts.find((account) => account.id === flow.targetAccountId)
          : undefined;
        if (flow.targetAccountId && !existing) {
          throw new Error("target OpenCode account not found for reauth");
        }
        let account = await accountFromOpenCodeOAuth(flow, result.token, existing);
        if (!existing && account.opencodeAccountId) {
          const duplicate = accounts.find(
            (candidate) =>
              normalizeProvider(candidate) === "opencode" &&
              candidate.opencodeAccountId === account.opencodeAccountId &&
              candidate.opencodeOrgId === account.opencodeOrgId,
          );
          if (duplicate) {
            account = await accountFromOpenCodeOAuth(flow, result.token, duplicate);
          }
        }
        if (flow.ownerId) account.ownerId = flow.ownerId;
        account = await refreshUsageIfNeeded(
          account,
          account.baseUrl ?? OPENCODE_BASE_URL,
          true,
        );
        await store.addOrUpdate(account);
        await oauthStore.update(flow.id, {
          status: "success",
          completedAt: Date.now(),
          accountId: account.id,
        });
        return res.json({
          ok: true,
          status: "success",
          account: redact(account),
        });
      }
      if (flow.provider === "xai") {
        if (!flow.deviceAuthId) {
          throw new Error("xAI device authorization is missing its device code");
        }
        const result = await pollXaiDeviceCode(
          flow.deviceAuthId,
          flow.intervalSeconds,
        );
        if (result.status === "pending") {
          await oauthStore.update(flow.id, {
            intervalSeconds: result.intervalSeconds,
          });
          return res.json({
            ok: true,
            status: "pending",
            intervalSeconds: result.intervalSeconds,
          });
        }
        const existing = flow.targetAccountId
          ? (await store.listAccounts()).find(
              (account) => account.id === flow.targetAccountId,
            )
          : undefined;
        if (flow.targetAccountId && !existing) {
          throw new Error("target xAI account not found for reauth");
        }
        const account = accountFromXaiOAuth(flow, result.token, existing);
        if (flow.ownerId) account.ownerId = flow.ownerId;
        await refreshUsageIfNeeded(
          account,
          account.baseUrl ?? XAI_BASE_URL,
          true,
        );
        await store.addOrUpdate(account);
        await oauthStore.update(flow.id, {
          status: "success",
          completedAt: Date.now(),
          accountId: account.id,
        });
        return res.json({
          ok: true,
          status: "success",
          account: redact(account),
        });
      }
      console.log("[oauth-device] polling OpenAI", {
        flowId: flow.id,
        userCode: flow.userCode,
      });
      const codeData = await pollDeviceCode(oauthConfig, flow);
      console.log("[oauth-device] OpenAI approved", { flowId: flow.id });
      if (!codeData.code_verifier) {
        throw new Error("device authorization response missing code_verifier");
      }
      const account = await completeOpenAiOAuthFlow(
        flow,
        codeData.authorization_code,
        codeData.code_verifier,
        oauthConfig.deviceRedirectUri,
      );
      return res.json({ ok: true, status: "success", account: redact(account) });
    } catch (err: any) {
      const message = err?.message ?? String(err);
      const pendingErrors = new Set([
        "authorization_pending",
        "deviceauth_authorization_pending",
        "deviceauth_authorization_unknown",
      ]);
      if (pendingErrors.has(message)) {
        console.log("[oauth-device] OpenAI pending", {
          flowId: flow.id,
          status: message,
        });
        return res.json({
          ok: true,
          status: "pending",
          intervalSeconds: flow.intervalSeconds ?? 5,
        });
      }
      await oauthStore.update(flow.id, {
        status: "error",
        error: message,
        completedAt: Date.now(),
      });
      console.error("[oauth-device] OpenAI poll failed", {
        flowId: flow.id,
        error: message,
      });
      return res.status(500).json({ error: `Device authorization failed: ${message}` });
    }
  });

  return router;
}
