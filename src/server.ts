import { installModelsDevPricing, setModelBillingOverrides } from "./model-pricing.js";
import { setOffPeakSchedule } from "./off-peak.js";
import { COMMUNITY_BENCHMARKS_API_BASE_URL, COMMUNITY_BENCHMARKS_ENABLED, COMMUNITY_BENCHMARKS_STATE_PATH } from "./config.js";
import { createCommunityReportSharingWorker } from "./community-report-sharing.js";
import { detectCommunityHost } from "./community-host-profile.js";
import { takeDeviceSignIn } from "./host/device-signin.js";
import { getHostMenuProviderActivity, recordHostMenuTraceUsage } from "./host/menu-bar.js";
import { automaticRouterManifest, createAutomaticRouter } from "./automatic-router.js";
import { audioPluginManifest, createAudioPlugin } from "./audio-plugin.js";
import { headroomPluginManifest, createHeadroomPlugin, HEADROOM_PLUGIN } from "./headroom-plugin.js";
import { HeadroomEdgeClient } from "./headroom-edge-client.js";
import { HeadroomProvisioner } from "./headroom-provisioner.js";
import { codingEconomyManifest, createCodingEconomy } from "./coding-economy.js";
import { syncVirtualModelAliases } from "./virtual-model-registry.js";
import { createAuthRateLimiter } from "./auth-rate-limit.js";
import { rateLimit } from "express-rate-limit";
import { ADMIN_RATE_LIMIT_OPTIONS } from "./http-rate-limit.js";
import { adminTokenLoginState } from "./admin-token-login.js";
import { getAuth, requireAdmin, scopedUserId, type AuthIdentity } from "./auth-context.js";
import {
  hashInviteToken,
  hashPassword,
  isValidEmail,
  isValidPassword,
  normalizeEmail,
  publicUser,
  sessionPayload,
  signSession,
  verifyPassword,
  verifySession,
} from "./users.js";
import { updateOwnAccount } from "./account.js";
import {
  authenticationOptions,
  finishAuthentication,
  finishRegistration,
  findPasskeyOwner,
  PasskeyError,
  registrationOptions,
} from "./passkeys.js";
import { createSdkAdapterRouter } from "./ai-sdk/routes.js";
import { SDK_INTERNAL_TOKEN } from "./ai-sdk/connection.js";
import { LiveModelCatalog } from "./ai-sdk/live-model-catalog.js";
import { UnifiedModelCatalog } from "./model-metadata/catalog.js";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Sentry from "@sentry/node";
import crypto from "node:crypto";
import { AccountStore, OAuthStateStore, cleanupOrphanedTmpFiles } from "./store.js";
import { createAnonymousUsageSharingWorker } from "./anonymous-usage-sharing.js";
import { createTraceManager } from "./traces.js";
import {
  backfillUserTokenBreakdown,
  drainUserUsage,
  memberUsageDelta,
  recapStatsFilter,
} from "./user-usage-accounting.js";
import { MultivibeTeamSyncService } from "./team-sync.js";
import { AccountStoreManagedEnrollmentInstaller, ManagedTeamEnrollmentService } from "./managed-team-enrollment.js";
import { createAdminRouter } from "./routes/admin/index.js";
import { CarbonService, utcDateKey } from "./carbon/service.js";
import { warmTokenHistory } from "./carbon/token-history.js";
import { createAdminUsersRouter } from "./routes/admin/users.js";
import { createPasswordResetRouter } from "./routes/password-reset.js";
import { createAdminSubscriptionPlansRouter } from "./routes/admin/subscription-plans.js";
import { createAdminModelBillingRouter } from "./routes/admin/model-billing.js";
import { createPricingRouter } from "./routes/pricing.js";
import { createAdminPaymentsRouter } from "./routes/admin/payments.js";
import { createAdminNotificationsRouter } from "./routes/admin/notifications.js";
import { createBillingRouter } from "./routes/billing.js";
import { PaymentsService, startPaymentsPoller } from "./payments/service.js";
import { announceCarryOver } from "./payments/carry-over-announcement.js";
import { HostHarnessIntegrationManager } from "./host/harness-integrations.js";
import { HostConversationHarnessManager } from "./host/conversation-harnesses.js";
import { HostHarnessRuntime } from "./host/harness-runtime/runtime.js";
import { InstanceRelay } from "./host/instance-relay.js";
import { oauthConfig } from "./oauth-config.js";
import {
  ADMIN_TOKEN,
  CONTROL_PLANE_PORT,
  CODEX_PROJECT_REGISTRATION_TOKEN,
  CODEX_PROJECTS_PATH,
  INFERENCE_IDEMPOTENCY_IN_FLIGHT_TIMEOUT_MS,
  INFERENCE_IDEMPOTENCY_MAX_BYTES,
  INFERENCE_IDEMPOTENCY_MAX_ENTRIES,
  INFERENCE_IDEMPOTENCY_MAX_RESPONSE_BYTES,
  INFERENCE_IDEMPOTENCY_TTL_MS,
  JOBS_DB_PATH,
  JOB_WORKER_CONCURRENCY,
  HOST,
  MODULES_PATH,
  MULTIVIBE_CONTROL_PLANE,
  BUNDLED_SECURITY_MODULE_PATH,
  CHATGPT_BASE_URL,
  MISTRAL_BASE_URL,
  MISTRAL_UPSTREAM_PATH,
  OPENCODE_BASE_URL,
  MISTRAL_COMPACT_UPSTREAM_PATH,
  ZAI_BASE_URL,
  ZAI_UPSTREAM_PATH,
  ZAI_COMPACT_UPSTREAM_PATH,
  XAI_BASE_URL,
  XAI_RESPONSES_PATH,
  STORE_PATH,
  TRACE_FILE_PATH,
  TRACE_STATS_HISTORY_PATH,
  CARBON_DB_PATH,
  CARBON_BACKFILL_DAYS,
  SDK_MODELS_DEV_CACHE_PATH,
  SDK_LIVE_MODEL_CACHE_PATH,
  ANONYMOUS_USAGE_STATE_PATH,
  ANONYMOUS_USAGE_API_BASE_URL,
  TRACE_RETENTION_MAX,
  TRACE_INCLUDE_HEADERS,
  UPSTREAM_PATH,
  OAUTH_STATE_PATH,
  PORT,
  V1_EDGE_BASE_URL,
  V1_EDGE_INTERNAL_JOB_TOKEN,
  MULTIVIBE_HOST_APPLICATION,
  MULTIVIBE_HOST_UPDATER_BINARY,
  HOST_HARNESS_INTEGRATIONS_STATE_PATH,
  HOST_HARNESS_HOME_DIRECTORY,
  PROXY_API_KEY,
  PROXY_API_KEYS,
  REQUEST_BODY_LIMIT,
  REALTIME_PROVIDER,
  REALTIME_REQUEST_TIMEOUT_MS,
  REALTIME_WEBRTC_CALL_URL,
  MULTIVIBE_CLOUD_AUTH_BASE_URL,
  MULTIVIBE_CLOUD_API_BASE_URL,
  MULTIVIBE_CLOUD_INFERENCE_BASE_URL,
  MULTIVIBE_CLOUD_REDIRECT_URI,
  MULTIVIBE_CLOUD_PRIVACY_MODE,
  MULTIVIBE_CONFIDENTIAL_INFERENCE_TRUST_POLICY,
  CLOUDFLARE_ACCESS_APPS,
  CLOUDFLARE_ACCESS_APPS_ERROR,
  CLOUDFLARE_ACCESS_PROVISIONING,
  CLOUDFLARE_ACCESS_TOKEN_DURATION,
  CLOUDFLARE_ACCOUNT_ID,
  CLOUDFLARE_API_TOKEN,
  MARKETPLACE_URL,
  MARKETPLACE_SECRET_PATH,
  MARKETPLACE_POLL_INTERVAL_MS,
  NOTIFICATION_CREDENTIALS_PATH,
  NOTIFICATION_DELIVERY_LOG_PATH,
  MULTIVIBE_LOW_BALANCE_ALERTS,
  MULTIVIBE_ONBOARDING_EMAILS,
  MULTIVIBE_SUBSCRIPTION_NUDGE,
  MULTIVIBE_WEEKLY_DIGEST,
  MULTIVIBE_YEARLY_RECAP,
  PUBLIC_DASHBOARD_URL,
} from "./config.js";
import { createCloudflareAccessProvisioner } from "./cloudflare-access.js";
import { NotificationDeliveryLog } from "./notifications/deliveries.js";
import {
  createNotificationService,
  setDefaultNotificationDeliveryLog,
  setDefaultNotificationLocaleLoader,
} from "./notifications/service.js";
import { normalizeEmailLocale } from "./notifications/i18n.js";
import {
  hasCompleteMailConfig,
  resolveMailConfig,
} from "./notifications/settings.js";
import { runOnboardingJourney } from "./onboarding/journey.js";
import {
  findUserByOnboardingToken,
  optOutOfOnboarding,
  renderOnboardingUnsubscribePage,
} from "./onboarding/unsubscribe.js";
import {
  isWeeklyDigestDue,
  runWeeklyDigest,
  weeklyDigestSchedule,
} from "./weekly-digest/digest.js";
import { weeklyCarbonForUser } from "./weekly-digest/carbon.js";
import {
  findUserByWeeklyDigestToken,
  optOutOfWeeklyDigest,
  renderWeeklyDigestUnsubscribePage,
} from "./weekly-digest/unsubscribe.js";
import {
  isYearlyRecapDue,
  runYearlyRecap,
  yearlyRecapSchedule,
} from "./yearly-recap/recap.js";
import {
  isSubscriptionNudgeDue,
  runSubscriptionNudge,
  subscriptionNudgeSchedule,
} from "./subscription-nudge/nudge.js";
import {
  findUserBySubscriptionOfferToken,
  optOutOfSubscriptionOffers,
  renderSubscriptionOfferUnsubscribePage,
} from "./subscription-nudge/unsubscribe.js";
import {
  optOutOfOptionalEmails,
  renderOptionalEmailUnsubscribePage,
  resubscribeToOptionalEmails,
} from "./notifications/email-preferences.js";
import {
  createRecapScheduler,
  createSerialQueue,
  type RecapReadiness,
} from "./recap-scheduler.js";
import { ModuleManager } from "./module-manager.js";
import { createBodyParserMiddleware } from "./middleware/decompression.js";
import http from "node:http";
import {
  findAvailableResetCreditCount,
  rateLimitResetCreditRequest,
  ResetCreditIncreaseMonitor,
  scheduleWeeklyReset,
  startScheduledWeeklyResetMonitor,
} from "./rate-limit-reset.js";
import {
  startUsageRefreshMonitor,
} from "./usage-refresh-monitor.js";
import { UsageRefreshCoordinator } from "./usage-refresh.js";
import {
  identifyProxyApplication,
  parseProxyApiKeys,
} from "./proxy-api-keys.js";
import { createQuotaSurfaceRouter } from "./quota-surface-routes.js";
import { createNotificationStreamRouter } from "./notifications/stream-routes.js";
import { publishInApp } from "./notifications/in-app.js";
import {
  createOpenCodeApprovalRouter,
  createOpenCodeProvisioningRouter,
} from "./opencode-provisioning-routes.js";
import { OpenCodeDeviceAuthorizations } from "./opencode-provisioning.js";
import { CodexProjectRegistry } from "./codex-projects.js";
import { anthropicErrorEnvelope } from "./anthropic-compat.js";
import { CapacityTracker } from "./smart-routing.js";
import { JobStore } from "./jobs.js";
import {
  SmartRoutingCoordinator,
  createAdmissionMiddleware,
  createSmartRoutingRouter,
} from "./smart-routing-routes.js";
import { createRequestTracingMiddleware } from "./request-tracing.js";
import { createInternalV1EdgeRouter } from "./internal-v1-edge-routes.js";
import {
  buildHostMenuBarAccountsSummary,
  buildHostMenuBarExtensionWidgets,
  buildHostMenuBarGitHubStarPrompt,
} from "./host/menu-bar.js";
import {
  buildHostNotifications,
  selectWeeklyAutoResetAccount,
} from "./host/notifications.js";
import { CodexQuotaResetForecastCache } from "./quota-reset-forecast.js";
import { HostUpdateController } from "./host/update-controller.js";
import { MultivibeCloudService } from "./multivibe-cloud.js";
import {
  ConfidentialInferenceClient,
  parseConfidentialTrustPolicy,
} from "./confidential-inference.js";

const app = express();
app.use(createBodyParserMiddleware());
app.use((req, res, next) => {
  if (
    MULTIVIBE_CLOUD_PRIVACY_MODE === "confidential_verified"
    && req.method === "POST"
  ) {
    const confidentialPath = /\/(?:responses|chat\/completions)$/.test(req.path);
    const unsupportedSensitivePath = req.path.startsWith("/v1/")
      || /\/(?:messages|responses\/compact|realtime)$/.test(req.path);
    if (!confidentialPath && unsupportedSensitivePath) {
      return res.status(409).json({
        error: {
          message: "This request is not yet supported by verified confidential computing.",
          type: "invalid_request_error",
          code: "confidential_surface_not_supported",
        },
      });
    }
    if (!confidentialPath) return next();
    const requested = req.header("x-multivibe-privacy");
    if (requested && requested !== "confidential_verified") {
      return res.status(409).json({
        error: {
          message: "This Core instance requires verified confidential computing.",
          type: "invalid_request_error",
          code: "privacy_policy_downgrade_rejected",
        },
      });
    }
    req.headers["x-multivibe-privacy"] = "confidential_verified";
  }
  next();
});
const nodePort = MULTIVIBE_CONTROL_PLANE ? CONTROL_PLANE_PORT : PORT;
const nodeHost = MULTIVIBE_CONTROL_PLANE ? "127.0.0.1" : HOST;
if (MULTIVIBE_CONTROL_PLANE && !V1_EDGE_INTERNAL_JOB_TOKEN) {
  throw new Error(
    "V1_EDGE_INTERNAL_JOB_TOKEN is required when MULTIVIBE_CONTROL_PLANE=true",
  );
}


app.use(
  (err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err?.type === "entity.too.large") {
      if (/(?:^|\/)messages$/.test(_req.path)) {
        return res.status(413).json(
          anthropicErrorEnvelope(413, {
            message: `Request body is too large. Limit is ${REQUEST_BODY_LIMIT}.`,
          }),
        );
      }
      return res.status(413).json({
        error: {
          message: `Request body is too large. Limit is ${REQUEST_BODY_LIMIT}.`,
          type: "invalid_request_error",
          code: "payload_too_large",
        },
      });
    }
    next(err);
  },
);

const dataDir = path.dirname(STORE_PATH);
await cleanupOrphanedTmpFiles(dataDir);

const store = new AccountStore(STORE_PATH);

const paymentsService = new PaymentsService({
  store,
  credentialsPath: MARKETPLACE_SECRET_PATH,
  brokerUrl: MARKETPLACE_URL,
});
/**
 * Automatic top-up. The account store owns the once-per-low-period decision
 * and this sink charges the member's saved card through the broker. A declined
 * card is recorded on the member and never retried for the same drop.
 */
store.setAutoRechargeNotifier(async ({ userId, attemptedAt }) => {
  // Persist the attempt marker before charging: a crash between the decision
  // and the write would otherwise let a restart charge the same drop again.
  try {
    await store.flushIfDirty();
  } catch {
    return { status: "failed", reason: "store_unavailable" };
  }
  return paymentsService.autoRecharge(userId, `${userId}:${attemptedAt}`);
});

const teamSync = new MultivibeTeamSyncService(store, `${STORE_PATH}.team-instance.json`);
const appVersion = process.env.APP_VERSION ?? "unknown";
const managedTeamEnrollment = new ManagedTeamEnrollmentService({
  profilePath: path.join(dataDir, "managed-team-enrollment.json"),
  statePath: path.join(dataDir, "managed-team-enrollment-state.json"),
  identity: teamSync,
  installer: { install: (result, profile) => multivibeCloud.installManagedConnection(() => new AccountStoreManagedEnrollmentInstaller(store).install(result, profile)) },
  appVersion,
});
const hostHarnessIntegrations = MULTIVIBE_HOST_APPLICATION
  ? new HostHarnessIntegrationManager({
      homeDirectory: HOST_HARNESS_HOME_DIRECTORY,
      projectRegistrationToken: CODEX_PROJECT_REGISTRATION_TOKEN,
      statePath: HOST_HARNESS_INTEGRATIONS_STATE_PATH,
      apiKeyForId: (id) => store.getCachedProxyApiKeys().find((entry) => entry.id === id)?.key,
      baseUrl: MULTIVIBE_CONTROL_PLANE
        ? V1_EDGE_BASE_URL
        : `http://127.0.0.1:${nodePort}`,
    })
  : undefined;
const hostConversationHarnesses = hostHarnessIntegrations
  ? new HostConversationHarnessManager(hostHarnessIntegrations, path.join(dataDir, "conversation-harness-sessions"))
  : undefined;
const hostHarnessRuntime = hostHarnessIntegrations
  ? new HostHarnessRuntime(path.join(dataDir, "harness-runtime-v1"), hostHarnessIntegrations, undefined, PROXY_API_KEY ? {modelConnection:()=>({baseUrl:MULTIVIBE_CONTROL_PLANE?V1_EDGE_BASE_URL:`http://127.0.0.1:${nodePort}`,apiKey:PROXY_API_KEY})} : {})
  : undefined;
const instanceRelay = hostHarnessRuntime ? new InstanceRelay(hostHarnessRuntime, path.join(dataDir, 'instance-relay-v1.json')) : undefined;
const capacityTracker = new CapacityTracker();
const jobStore = new JobStore(
  JOBS_DB_PATH,
  (application) => store.getApplicationPolicy(application).fairnessWeight,
);
const smartRouting = new SmartRoutingCoordinator(store, jobStore, capacityTracker);
const oauthStore = new OAuthStateStore(OAUTH_STATE_PATH);
const codexProjectRegistry = new CodexProjectRegistry(CODEX_PROJECTS_PATH);
const moduleManager = new ModuleManager(
  MODULES_PATH,
  BUNDLED_SECURITY_MODULE_PATH,
  !MULTIVIBE_CONTROL_PLANE,
);
moduleManager.registerBuiltin(automaticRouterManifest, createAutomaticRouter());
moduleManager.registerBuiltin(audioPluginManifest, createAudioPlugin());
moduleManager.registerBuiltin(headroomPluginManifest, createHeadroomPlugin());
const headroomEdge = new HeadroomEdgeClient({
  baseUrl: V1_EDGE_BASE_URL,
  token: V1_EDGE_INTERNAL_JOB_TOKEN,
});
const headroomProvisioner = new HeadroomProvisioner({
  statePath: path.join(dataDir, "headroom-provision.json"),
  edge: headroomEdge,
  moduleState: () => {
    const module = moduleManager.list().find((entry) => entry.id === HEADROOM_PLUGIN);
    return module ? { enabled: module.enabled, settings: module.settings } : null;
  },
  network: process.env.MULTIVIBE_EXTENSION_NETWORK?.trim() || undefined,
});
moduleManager.registerBuiltin(codingEconomyManifest, createCodingEconomy());
const modelsDevCatalog = new UnifiedModelCatalog({ cachePath: SDK_MODELS_DEV_CACHE_PATH, onUpdate: installModelsDevPricing });
await modelsDevCatalog.ensure();
const pricingRefreshTimer = setInterval(() => { void modelsDevCatalog.ensure(); }, 60_000);
pricingRefreshTimer.unref();
const traceManager = createTraceManager({
  pricingCachePath: SDK_MODELS_DEV_CACHE_PATH,
  onCompleted: async (trace) => {
    recordHostMenuTraceUsage(trace, store.getCachedAccounts());
    if (trace.userId) {
      // Quota accounting: one client request, and the provider attempt's tokens
      // and priced cost. Attempts carry the usage; client traces carry the count.
      // A member's own provider account pays upstream, so it is never billed.
      store.recordUserUsage(
        trace.userId,
        memberUsageDelta(trace, store.getCachedAccounts()),
        trace.id,
      );
    }
    const principal = trace.application
      ? store.getCachedProxyApiKeys().find((entry) => entry.application === trace.application)?.principal
        ?? { type: "service" as const, id: trace.application, name: trace.application }
      : { type: "unassigned" as const };
    await teamSync.recordTrace(trace, principal);
    if (!trace.clientRequestId) return;
    // Never expose trace bodies, credentials, account details, or headers to analytics hooks.
    // `requestedModel` is the model the client named (for example a virtual model id);
    // `model` is the model that actually served the attempt.
    const value = { traceId: trace.id, traceKind: trace.traceKind, requestedModel: trace.model, model: trace.resolvedModel ?? trace.model,
      status: trace.status, usageStatus: trace.usageStatus, costUsd: trace.costUsd,
      tokensInput: trace.tokensInput, tokensOutput: trace.tokensOutput,
      tokensInputCached: trace.tokensInputCached, tokensInputCacheWrite: trace.tokensInputCacheWrite,
      latencyMs: trace.latencyMs, pricingVersion: trace.pricingVersion };
    await moduleManager.runHook("request.completed", value, { requestId: trace.clientRequestId,
      application: trace.application, route: trace.route, model: value.model,
      transport: trace.stream ? "sse" : "http", signal: AbortSignal.timeout(5000) });
  },
  filePath: TRACE_FILE_PATH,
  externalWriter: MULTIVIBE_CONTROL_PLANE,
  historyFilePath: TRACE_STATS_HISTORY_PATH,
  indexedHistoryPath: process.env.TRACE_ANALYTICS_DB_PATH ?? `${TRACE_STATS_HISTORY_PATH}.sqlite`,
  retentionMax: TRACE_RETENTION_MAX,
  resolveCodexProject: (sessionId, projectRoot, projectHost) =>
    codexProjectRegistry.resolve(sessionId, projectRoot, projectHost),
});
const configuredProxyApiKeys = parseProxyApiKeys(PROXY_API_KEY, PROXY_API_KEYS);
const carbonService = new CarbonService({
  dbPath: CARBON_DB_PATH,
  backfillDays: CARBON_BACKFILL_DAYS,
}).initialize();
carbonService.start();
await Promise.all([
  store.init(),
  teamSync.initialize(),
  oauthStore.init(),
  codexProjectRegistry.init(),
  traceManager.initialize(),
  moduleManager.initialize(),
]);
// The carbon report prices a month of history: aggregate its closed days once,
// in the background, so the dashboard never pays for the journal scan.
void warmTokenHistory({
  traceManager,
  store: carbonService.store,
  days: 90,
  today: utcDateKey(),
  log: (message) => console.log(message),
}).catch((error: unknown) => {
  console.warn(
    "Carbon token warm-up failed",
    error instanceof Error ? error.message : String(error),
  );
});
/**
 * The Rust edge owns the trace journal, so its inference traces never reach
 * the in-process `onCompleted` observer. Reconcile member quota from the
 * analytics index instead, in idempotent batches: the indexed revision is the
 * cursor and each applied trace id is recorded with the usage it produced.
 */
let userUsageSync: Promise<void> | undefined;
function reconcileUserUsage(): Promise<void> {
  const query = traceManager.queryAnalytics;
  if (!MULTIVIBE_CONTROL_PLANE || !query || userUsageSync) return userUsageSync ?? Promise.resolve();
  userUsageSync = drainUserUsage({
    query,
    record: (trace) => {
      if (trace.userId) {
        store.recordUserUsage(
          trace.userId,
          memberUsageDelta(trace, store.getCachedAccounts()),
          trace.id,
        );
      }
    },
    flush: () => store.flushIfDirty(),
  })
    .then(() => undefined)
    .catch((error: unknown) => {
      console.warn(
        "Member usage reconciliation failed",
        error instanceof Error ? error.message : String(error),
      );
    })
    .finally(() => {
      userUsageSync = undefined;
    });
  return userUsageSync;
}
const userUsageReconcileTimer = setInterval(() => { void reconcileUserUsage(); }, 10_000);
userUsageReconcileTimer.unref();

/**
 * One-time upgrade for records written before the token breakdown existed.
 * The analytics index still holds the per-request input, cached and output
 * tokens, so the existing period counters gain their breakdown without the
 * quota totals being recounted. Runs before the incremental reconciler does.
 */
async function backfillMemberTokenBreakdown(): Promise<void> {
  const query = traceManager.queryAnalytics;
  if (!MULTIVIBE_CONTROL_PLANE || !query) return;
  const result = await backfillUserTokenBreakdown({
    users: store.getCachedUsers(),
    stats: async (userId, sinceMs) =>
      (await query("stats", { userId, sinceMs })) as
        | {
            stats?: {
              totals?: {
                tokensInput?: number;
                tokensInputCached?: number;
                tokensOutput?: number;
              };
            };
          }
        | undefined,
    patch: async (userId, breakdown) => {
      const user = await store.findUser(userId);
      if (!user) return;
      // Merge into the live record: the reconciler may have accrued a trace
      // while the analytics index was being summed.
      await store.patchUser(userId, { usage: { ...user.usage, ...breakdown } });
    },
  });
  if (result.updated > 0) {
    console.info(`Token breakdown restored for ${result.updated} member account(s)`);
  }
}
await backfillMemberTokenBreakdown().catch((error: unknown) => {
  console.warn(
    "Token breakdown backfill failed",
    error instanceof Error ? error.message : String(error),
  );
});
void reconcileUserUsage();
// Admin-set billed rates are independent of the upstream catalog and must be
// live before the first trace is priced.
setModelBillingOverrides(store.getCachedSettings().modelBilling);
setOffPeakSchedule(store.getCachedSettings().offPeak);
// Reconcile virtual models declared by bundled modules once the store and the
// module locks are loaded, so a restart can never leave a stale managed alias
// behind or publish an alias for a disabled module.
if (!MULTIVIBE_CONTROL_PLANE) {
  try { await syncVirtualModelAliases(store, moduleManager); }
  catch (error) { console.warn("Virtual model synchronization failed", error instanceof Error ? error.message : String(error)); }
}
// The extension owns the container and the saved endpoint; reconcile it after
// the module locks are loaded so a restart resumes compression without an
// operator click. Failures are logged and never block startup.
void headroomProvisioner.reconcile();
const attemptManagedTeamEnrollment = async () => {
  try { await managedTeamEnrollment.enrollIfPresent(); }
  catch (error) { Sentry.captureException(error, { tags: { subsystem: "managed-team-enrollment" } }); }
};
void attemptManagedTeamEnrollment();
const managedTeamEnrollmentTimer = setInterval(() => { void attemptManagedTeamEnrollment(); }, 60_000);
managedTeamEnrollmentTimer.unref();
if (MULTIVIBE_CONTROL_PLANE) {
  const incompatibleInferenceModules = moduleManager
    .list()
    .filter(
      (entry) =>
        entry.enabled &&
        entry.loaded &&
        Boolean(entry.manifest?.hooks?.length),
    )
    .map((entry) => entry.id);
  if (incompatibleInferenceModules.length) {
    throw new Error(
      `Native Rust inference cannot start while JavaScript inference modules are enabled: ${incompatibleInferenceModules.join(
        ", ",
      )}`,
    );
  }
}
const hostUpdateController = MULTIVIBE_HOST_APPLICATION
  ? new HostUpdateController(
      MULTIVIBE_HOST_UPDATER_BINARY,
      MULTIVIBE_CONTROL_PLANE && V1_EDGE_INTERNAL_JOB_TOKEN
        ? {
            baseUrl: V1_EDGE_BASE_URL,
            internalToken: V1_EDGE_INTERNAL_JOB_TOKEN,
          }
        : undefined,
    )
  : undefined;
if (hostUpdateController) {
  app.use("/v1", hostUpdateController.inferenceMiddleware);
}

const confidentialTrustPolicy = parseConfidentialTrustPolicy(
  MULTIVIBE_CONFIDENTIAL_INFERENCE_TRUST_POLICY,
);
if (MULTIVIBE_CLOUD_PRIVACY_MODE === "confidential_verified" && !confidentialTrustPolicy) {
  throw new Error(
    "MULTIVIBE_CONFIDENTIAL_INFERENCE_TRUST_POLICY is required for confidential_verified mode",
  );
}
const confidentialInference = confidentialTrustPolicy
  ? new ConfidentialInferenceClient(confidentialTrustPolicy)
  : undefined;
const multivibeCloud = new MultivibeCloudService(store, oauthStore, {
  authBaseUrl: MULTIVIBE_CLOUD_AUTH_BASE_URL,
  apiBaseUrl: MULTIVIBE_CLOUD_API_BASE_URL,
  inferenceBaseUrl: MULTIVIBE_CLOUD_INFERENCE_BASE_URL,
  redirectUri: MULTIVIBE_CLOUD_REDIRECT_URI,
  topupUrl: `${MULTIVIBE_CLOUD_API_BASE_URL}/billing`,
  privacyMode: MULTIVIBE_CLOUD_PRIVACY_MODE,
  managedTeamIdentity: teamSync,
});
multivibeCloud.start();
instanceRelay?.start();

const teamSyncTimer=setInterval(()=>{void multivibeCloud.syncTeam(teamSync).catch(()=>undefined);},60_000);
teamSyncTimer.unref();
const quotaResetForecastCache = new CodexQuotaResetForecastCache();
const resetCreditIncreaseMonitor = new ResetCreditIncreaseMonitor({
  listAccounts: () => store.listAccounts(),
  readAvailableCount: async (account) => {
    const response = await rateLimitResetCreditRequest(
      account,
      CHATGPT_BASE_URL,
      false,
    );
    return findAvailableResetCreditCount(response);
  },
});
const HOST_CLOUD_STATUS_CACHE_MS = 60_000;
let hostCloudStatusCache: {
  value: Awaited<ReturnType<MultivibeCloudService["getStatus"]>>;
  expiresAt: number;
  revision: number;
} | undefined;
let hostCloudStatusInFlight: ReturnType<MultivibeCloudService["getStatus"]> | undefined;

async function hostCloudStatus() {
  const revision = multivibeCloud.sessionRevision;
  if (hostCloudStatusCache?.revision === revision && Date.now() < hostCloudStatusCache.expiresAt) {
    return hostCloudStatusCache.value;
  }
  if (hostCloudStatusInFlight) return hostCloudStatusInFlight;
  hostCloudStatusInFlight = multivibeCloud.getStatus().then((value) => {
    hostCloudStatusCache = { value, revision, expiresAt: Date.now() + HOST_CLOUD_STATUS_CACHE_MS };
    return value;
  }).finally(() => {
    hostCloudStatusInFlight = undefined;
  });
  return hostCloudStatusInFlight;
}
await traceManager.seedStatsHistoryIfMissing();
const anonymousUsageSharing = createAnonymousUsageSharingWorker({
  settingsStore: store,
  traceSource: traceManager,
  statePath: ANONYMOUS_USAGE_STATE_PATH,
  apiBaseUrl: ANONYMOUS_USAGE_API_BASE_URL,
});
void anonymousUsageSharing.start();
// Opt-in community benchmarks report. The machine descriptor prefers the
// supervised Provider Agent capability and falls back to bounded local
// detection; nothing is ever sent while the operator setting is off.
const communityReportSharing = COMMUNITY_BENCHMARKS_ENABLED
  ? createCommunityReportSharingWorker({
      settingsStore: store,
      traceSource: traceManager,
      hostProvider: detectCommunityHost,
      statePath: COMMUNITY_BENCHMARKS_STATE_PATH,
      apiBaseUrl: COMMUNITY_BENCHMARKS_API_BASE_URL,
    })
  : undefined;
void communityReportSharing?.start();
startScheduledWeeklyResetMonitor({
  store,
  oauthConfig,
  openaiBaseUrl: CHATGPT_BASE_URL,
});
if (MULTIVIBE_HOST_APPLICATION) resetCreditIncreaseMonitor.start();
const usageRefreshCoordinator = new UsageRefreshCoordinator();
const usageRefreshMonitor = startUsageRefreshMonitor({
  store,
  oauthConfig,
  openaiBaseUrl: CHATGPT_BASE_URL,
  mistralBaseUrl: MISTRAL_BASE_URL,
  zaiBaseUrl: ZAI_BASE_URL,
  opencodeBaseUrl: OPENCODE_BASE_URL,
  xaiBaseUrl: XAI_BASE_URL,
  coordinator: usageRefreshCoordinator,
});

app.use(
  createRequestTracingMiddleware({
    traceManager,
    includeHeaders: TRACE_INCLUDE_HEADERS,
  }),
);

const liveModelCatalog = new LiveModelCatalog({ cachePath: SDK_LIVE_MODEL_CACHE_PATH });

// Minting service tokens delegates real access to the Cloudflare API, so it is
// opt-in, requires an admin boundary, and never runs implicitly for a key.
const cloudflareAccess = CLOUDFLARE_ACCESS_PROVISIONING
  ? createCloudflareAccessProvisioner({
      enabled: true,
      apiToken: CLOUDFLARE_API_TOKEN,
      defaultAccountId: CLOUDFLARE_ACCOUNT_ID,
      tokenDuration: CLOUDFLARE_ACCESS_TOKEN_DURATION,
      applications: CLOUDFLARE_ACCESS_APPS,
      error:
        CLOUDFLARE_ACCESS_APPS_ERROR ??
        (!ADMIN_TOKEN || ADMIN_TOKEN === "change-me"
          ? "ADMIN_TOKEN must be set to a non-placeholder value before Cloudflare Access provisioning can be enabled."
          : undefined),
    })
  : undefined;

const adminRouter = createAdminRouter({
  store,
  oauthStore,
  traceManager,
  codexProjectRegistry,
  oauthConfig,
  openaiBaseUrl: CHATGPT_BASE_URL,
  mistralBaseUrl: MISTRAL_BASE_URL,
  zaiBaseUrl: ZAI_BASE_URL,
  codexProjectRegistrationToken: CODEX_PROJECT_REGISTRATION_TOKEN,
  configuredProxyApiKeys,
  smartRouting,
  usageRefreshCoordinator,
  anonymousUsageSharing,
  communityBenchmarks: communityReportSharing,
  hostApplication: MULTIVIBE_HOST_APPLICATION,
  hostHarnessIntegrations,
  hostConversationHarnesses,
  hostHarnessRuntime,
  instanceRelay,
  moduleManager,
  headroomProvisioner,
  hostUpdateController,
  multivibeCloud,
  teamSync,
  managedTeamEnrollment,
  appVersion,
  liveModelCatalog,
  modelsDevCatalog,
  quotaResetForecastCache,
  cloudflareAccess,
  carbon: carbonService,
  storagePaths: {
    accountsPath: STORE_PATH,
    oauthStatePath: OAUTH_STATE_PATH,
    tracePath: TRACE_FILE_PATH,
    traceStatsHistoryPath: TRACE_STATS_HISTORY_PATH,
    codexProjectsPath: CODEX_PROJECTS_PATH,
  },
});

const ADMIN_SESSION_COOKIE = "multivibe_admin_session";
const ADMIN_SESSION_MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000;
const USER_SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const DESKTOP_SESSION_MAX_AGE_MS = 60 * 1000;
const desktopSessionCodes = new Map<string, number>();
const INTERNAL_JOB_TOKEN =
  V1_EDGE_INTERNAL_JOB_TOKEN || crypto.randomBytes(32).toString("base64url");

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function readCookie(req: express.Request, name: string): string | undefined {
  const cookieHeader = req.header("cookie");
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const [rawKey, ...rawValue] = part.trim().split("=");
    if (rawKey !== name) continue;
    return decodeURIComponent(rawValue.join("="));
  }
  return undefined;
}

function shouldUseSecureCookie(req: express.Request): boolean {
  return req.secure || req.header("x-forwarded-proto") === "https";
}

/**
 * Resolve the caller once per request. The cookie is the only source of user
 * identity, and the store is re-read so a suspended or demoted user loses
 * access immediately instead of when their 30-day cookie expires.
 */
function resolveAuth(req: express.Request): AuthIdentity | null {
  if (!ADMIN_TOKEN) return { role: "admin", via: "token" };
  const token =
    req.header("x-admin-token") ||
    req.header("authorization")?.replace(/^Bearer\s+/i, "");
  if (token && safeEqual(token, ADMIN_TOKEN)) return { role: "admin", via: "token" };
  const claims = verifySession(readCookie(req, ADMIN_SESSION_COOKIE), ADMIN_TOKEN);
  if (!claims) return null;
  // Legacy admin cookie (HMAC of a constant) carries no user id.
  if (!claims.userId) return { role: "admin", via: "session" };
  const user = store.getCachedUsers().find((candidate) => candidate.id === claims.userId);
  if (!user || user.status !== "active") return null;
  // A credential or authority change bumps the version, so a stolen cookie
  // cannot outlive a password reset or a role change.
  if ((claims.sessionVersion ?? 0) !== (user.sessionVersion ?? 0)) return null;
  return { role: user.role, userId: user.id, via: "session" };
}

function setSessionCookie(
  req: express.Request,
  res: express.Response,
  claims: {
    userId?: string;
    role: "admin" | "member";
    expiresAt: number;
    sessionVersion?: number;
  },
) {
  res.cookie(ADMIN_SESSION_COOKIE, signSession(claims, ADMIN_TOKEN), {
    httpOnly: true,
    sameSite: "strict",
    secure: shouldUseSecureCookie(req),
    maxAge: Math.max(0, claims.expiresAt - Date.now()),
    path: "/",
  });
}

function clearSessionCookie(req: express.Request, res: express.Response) {
  res.clearCookie(ADMIN_SESSION_COOKIE, {
    httpOnly: true,
    sameSite: "strict",
    secure: shouldUseSecureCookie(req),
    path: "/",
  });
}

function adminGuard(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  // OAuth returns via a cross-site top-level navigation. The Strict admin
  // cookie is intentionally unavailable on that request; the callback route
  // still requires the flow's unpredictable state and PKCE-bound code.
  if (req.path === "/cloud/oauth/callback") return next();
  const auth = resolveAuth(req);
  if (!auth) return res.status(401).json({ error: "unauthorized" });
  req.auth = auth;
  next();
}

app.use("/internal/ai-sdk", createSdkAdapterRouter({ store, internalToken: SDK_INTERNAL_TOKEN, liveModelCatalog, modelsDevCatalog }));

// Usage, quota and subscription views for clients that expect a provider
// accounting shape. Keys are validated here; the Rust edge forwards its known
// `/v1/*` accounting paths to this router.
app.use(
  createQuotaSurfaceRouter({
    store,
    configuredKeys: configuredProxyApiKeys,
    ...(ADMIN_TOKEN ? { adminToken: ADMIN_TOKEN } : {}),
  }),
);

// Notifications for connected clients. Same key as inference; the channel is
// the member behind the key, or the shared pool for an administrator key.
app.use(
  createNotificationStreamRouter({
    store,
    configuredKeys: configuredProxyApiKeys,
    ...(ADMIN_TOKEN ? { adminToken: ADMIN_TOKEN } : {}),
  }),
);

// OpenCode plug-and-play provisioning: the public discovery manifest, the
// device authorization the generated auth command uses, and the authenticated
// provider config OpenCode merges as an integration. One shared device store so
// the approval mounted under `/admin` can resolve a pending login.
const openCodeDevices = new OpenCodeDeviceAuthorizations();
const openCodeProvisioning = {
  store,
  configuredKeys: configuredProxyApiKeys,
  ...(ADMIN_TOKEN ? { adminToken: ADMIN_TOKEN } : {}),
  edgeBaseUrl: V1_EDGE_BASE_URL,
  ...(process.env.MULTIVIBE_OPENCODE_ORIGIN
    ? { publicOrigin: process.env.MULTIVIBE_OPENCODE_ORIGIN }
    : {}),
  devices: openCodeDevices,
  memberForRequest: (req: express.Request) => {
    const auth = resolveAuth(req);
    return auth ? { ...(auth.userId ? { userId: auth.userId } : {}) } : null;
  },
  // The control plane is reached over loopback, so these budgets are global by
  // design: a forwarded header cannot be trusted to key them. Polling has its
  // own, larger budget, while creation (which no legitimate client loops) is
  // tightly bounded so a flood cannot fill the pending-authorization table.
  rateLimit: createAuthRateLimiter({ limit: 600 }),
  createRateLimit: createAuthRateLimiter({ limit: 60 }),
};
app.use(createOpenCodeProvisioningRouter(openCodeProvisioning));

if (MULTIVIBE_CONTROL_PLANE) {
  app.use(
    "/internal/v1-edge",
    createInternalV1EdgeRouter({ store, internalToken: INTERNAL_JOB_TOKEN }),
  );
}

function projectRegistrationGuard(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  if (!CODEX_PROJECT_REGISTRATION_TOKEN) {
    return res.status(503).json({ error: "Codex project registration is disabled" });
  }
  const token =
    req.header("x-codex-project-token") ||
    req.header("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token || !safeEqual(token, CODEX_PROJECT_REGISTRATION_TOKEN)) {
    return res.status(401).json({ error: "unauthorized" });
  }
  next();
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDist = path.resolve(__dirname, "../web-dist");
const scriptsDirectory = path.resolve(__dirname, "../scripts");

function sendHookInstallerFile(
  res: express.Response,
  fileName: string,
  contentType: string,
) {
  res.setHeader("cache-control", "no-cache");
  res.type(contentType);
  res.sendFile(path.join(scriptsDirectory, fileName));
}

app.get("/install-codex-project-hook.sh", (_req, res) =>
  sendHookInstallerFile(res, "install-codex-project-hook.sh", "text/x-shellscript"),
);
app.get("/install-codex-project-hook.mjs", (_req, res) =>
  sendHookInstallerFile(res, "install-codex-project-hook.mjs", "text/javascript"),
);
app.get("/codex-project-hook.mjs", (_req, res) =>
  sendHookInstallerFile(res, "codex-project-hook.mjs", "text/javascript"),
);

app.get("/health", (_req, res) =>
  res.json({
    ok: true,
    version: process.env.APP_VERSION ?? "unknown",
    gitSha: process.env.APP_GIT_SHA ?? "unknown",
    buildId: process.env.APP_BUILD_ID ?? "unknown",
  }),
);

app.head("/api/hello", (_req, res) => res.sendStatus(200));

// Every operator surface below touches users, credentials, settings or payment
// state. One generous budget covers them all while the dashboard and the
// menu-bar app keep polling.
app.use(
  "/admin",
  rateLimit(ADMIN_RATE_LIMIT_OPTIONS),
);

/**
 * Blue-green handover (docs/zero-downtime-deploys.md). The colour that just
 * stopped receiving new requests flushes its account document and then stops
 * rewriting the file, so the colour now serving traffic is the only writer.
 * The deploy calls this before letting the outgoing instance drain.
 */
app.post("/admin/drain", adminGuard, requireAdmin, async (_req, res) => {
  const status = await store.freezeForHandover();
  console.log(`store handover freeze: ${JSON.stringify(status)}`);
  res.setHeader("cache-control", "no-store");
  res.json({
    ok: true,
    ...status,
    buildId: process.env.APP_BUILD_ID ?? "unknown",
  });
});


if (!MULTIVIBE_CONTROL_PLANE) {
  app.get("/admin/session", (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.json({
      authenticated: Boolean(resolveAuth(req)),
      tokenLogin: adminTokenLoginState(
        store.getCachedUsers(),
        store.getCachedSettings(),
      ),
    });
  });
}

app.get("/admin/host/menu-bar/activity", adminGuard, requireAdmin, (_req, res) => {
  res.setHeader("cache-control", "no-store");
  const eligibleIds = buildHostMenuBarAccountsSummary(store.getCachedAccounts()).providers
    .filter((provider) => provider.windows.length > 0 || provider.balance !== undefined)
    .map((provider) => provider.id);
  res.json({ activity: getHostMenuProviderActivity(Date.now(), eligibleIds) ?? null, ...(MULTIVIBE_HOST_APPLICATION ? { deviceSignIn: takeDeviceSignIn() ?? null } : {}) });
});

/**
 * The menu-bar app polls this endpoint every 15 s, and an unbounded trace-stats
 * report costs seconds on a large analytics index. Generated token totals move
 * slowly, so one report per minute is plenty; concurrent polls share the read.
 */
const MENU_BAR_STATS_TTL_MS = 60_000;
let menuBarOutputTokensCache: { value: number; expiresAt: number } | undefined;
let menuBarOutputTokensInFlight: Promise<number> | undefined;

/**
 * The endpoint only needs the lifetime generated-token total for its badge, so
 * it reads one aggregate instead of an unbounded trace report (1.7 s on the
 * production index). The value moves slowly; a minute of staleness is fine.
 */
function menuBarOutputTokens(): Promise<number> {
  if (menuBarOutputTokensCache && Date.now() < menuBarOutputTokensCache.expiresAt) {
    return Promise.resolve(menuBarOutputTokensCache.value);
  }
  if (menuBarOutputTokensInFlight) return menuBarOutputTokensInFlight;
  menuBarOutputTokensInFlight = traceManager
    .getOutputTokensTotal()
    .then((value) => {
      menuBarOutputTokensCache = { value, expiresAt: Date.now() + MENU_BAR_STATS_TTL_MS };
      return value;
    })
    .finally(() => {
      menuBarOutputTokensInFlight = undefined;
    });
  return menuBarOutputTokensInFlight;
}

app.get("/admin/host/menu-bar", adminGuard, requireAdmin, async (req, res) => {
  res.setHeader("cache-control", "no-store");
  const [accounts, generatedOutputTokens, forecast, cloud] = await Promise.all([
    store.listAccounts(),
    menuBarOutputTokens(),
    quotaResetForecastCache.get().catch(() => undefined),
    hostCloudStatus().catch(() => undefined),
  ]);
  const accountSummary = buildHostMenuBarAccountsSummary(accounts);
  const previousForecastScoreValue = Number(req.query.previous_forecast_score);
  const previousForecastScore = Number.isFinite(previousForecastScoreValue)
    && previousForecastScoreValue >= 0 && previousForecastScoreValue <= 100
    ? previousForecastScoreValue
    : undefined;
  const resetCreditIncreases = req.query.consume_notifications === "1"
    ? resetCreditIncreaseMonitor.drainIncreases()
    : [];
  res.json({
    operational: true,
    ...accountSummary,
    extensionWidgets: buildHostMenuBarExtensionWidgets(),
    githubStarPrompt: buildHostMenuBarGitHubStarPrompt(generatedOutputTokens),
    ...(forecast ? { forecast } : {}),
    ...(cloud ? { cloud } : {}),
    notifications: buildHostNotifications({
      accounts,
      resetCreditIncreases,
      ...(forecast ? { forecast } : {}),
      ...(previousForecastScore === undefined ? {} : { previousForecastScore }),
      ...(cloud ? { cloud } : {}),
      workerConfigured: false,
      generatedOutputTokens,
    }),
    earnings: {
      available: false,
      currency: null,
      today: null,
      week: null,
      month: null,
      reason: "provider_earnings_not_active",
    },
  });
});

app.post("/admin/host/weekly-auto-reset", adminGuard, requireAdmin, async (_req, res) => {
  const account = selectWeeklyAutoResetAccount(
    await store.listAccounts(),
    10,
  );
  if (!account) {
    return res.status(409).json({ error: "weekly_auto_reset_not_available" });
  }
  await scheduleWeeklyReset(account, store);
  return res.json({ ok: true });
});

if (!MULTIVIBE_CONTROL_PLANE) {
  app.post("/admin/desktop-session", adminGuard, (_req, res) => {
    const now = Date.now();
    for (const [code, expiresAt] of desktopSessionCodes) {
      if (expiresAt <= now) desktopSessionCodes.delete(code);
    }
    if (desktopSessionCodes.size >= 16) {
      const oldest = desktopSessionCodes.keys().next().value;
      if (oldest) desktopSessionCodes.delete(oldest);
    }
    const code = crypto.randomBytes(32).toString("base64url");
    desktopSessionCodes.set(code, now + DESKTOP_SESSION_MAX_AGE_MS);
    res.setHeader("cache-control", "no-store");
    res.json({ path: `/desktop/session?code=${encodeURIComponent(code)}` });
  });

  app.get("/desktop/session", (req, res) => {
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const expiresAt = desktopSessionCodes.get(code);
    if (!code || !expiresAt || expiresAt <= Date.now()) {
      if (code) desktopSessionCodes.delete(code);
      return res.status(401).type("text/plain").send("This desktop session link is invalid or expired.");
    }
    desktopSessionCodes.delete(code);
    setSessionCookie(req, res, { role: "admin", expiresAt: Date.now() + ADMIN_SESSION_MAX_AGE_MS });
    res.setHeader("cache-control", "no-store");
    res.setHeader("referrer-policy", "no-referrer");
    return res.redirect(303, "/");
  });
}

app.post(
  "/admin/codex-sessions",
  projectRegistrationGuard,
  async (req, res) => {
    try {
      const registration = await codexProjectRegistry.register(req.body);
      res.status(201).json({ ok: true, ...registration });
    } catch (error: any) {
      res.status(400).json({ error: error?.message ?? String(error) });
    }
  },
);

if (!MULTIVIBE_CONTROL_PLANE) {
  app.post("/admin/session", createAuthRateLimiter({ limit: 20 }), (req, res) => {
    if (!ADMIN_TOKEN) return res.json({ authenticated: true });
    // Retired as soon as an admin account can sign in. The token stays valid
    // for native tooling that sends `x-admin-token`; only the browser session
    // it used to mint is refused.
    const policy = adminTokenLoginState(
      store.getCachedUsers(),
      store.getCachedSettings(),
    );
    if (!policy.enabled) {
      return res.status(403).json({
        error: "token_login_disabled",
        mode: policy.mode,
        reason: policy.reason,
      });
    }
    const token = String(req.body?.token ?? "");
    if (!safeEqual(token, ADMIN_TOKEN))
      return res.status(401).json({ error: "unauthorized" });
    setSessionCookie(req, res, { role: "admin", expiresAt: Date.now() + ADMIN_SESSION_MAX_AGE_MS });
    res.json({ authenticated: true });
  });

  app.delete("/admin/session", (req, res) => {
    clearSessionCookie(req, res);
    res.json({ authenticated: false });
  });
}

// --- Dashboard authentication (users) -------------------------------------
// These routes run before the admin guard: login and invite acceptance are the
// only unauthenticated dashboard entry points.

function inviteForToken(token: string) {
  const hash = hashInviteToken(token);
  return store
    .getCachedUsers()
    .find((candidate) => candidate.invite?.tokenHash === hash);
}

app.get("/admin/auth/invite", (req, res) => {
  const token = typeof req.query.token === "string" ? req.query.token : "";
  const user = token ? inviteForToken(token) : undefined;
  if (!user?.invite || user.invite.expiresAt <= Date.now()) {
    return res.status(404).json({ error: "invite_invalid" });
  }
  res.setHeader("cache-control", "no-store");
  res.json({ email: user.email, ...(user.name ? { name: user.name } : {}) });
});

app.post(
  "/admin/auth/invite/accept",
  createAuthRateLimiter({ limit: 20 }),
  async (req, res) => {
    const token = String(req.body?.token ?? "");
    const password = String(req.body?.password ?? "");
    const name = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 120) : "";
    if (!token || !isValidPassword(password)) {
      return res.status(400).json({ error: "invalid_request" });
    }
    const user = inviteForToken(token);
    if (!user?.invite || user.invite.expiresAt <= Date.now()) {
      return res.status(410).json({ error: "invite_invalid" });
    }
    const updated = await store.patchUser(user.id, {
      password: await hashPassword(password),
      invite: null,
      passwordReset: null,
      status: "active",
      lastLoginAt: Date.now(),
      ...(name ? { name } : {}),
    });
    if (!updated) return res.status(410).json({ error: "invite_invalid" });
    setSessionCookie(req, res, {
      userId: updated.id,
      role: updated.role,
      expiresAt: Date.now() + USER_SESSION_MAX_AGE_MS,
      sessionVersion: updated.sessionVersion,
    });
    res.setHeader("cache-control", "no-store");
    res.json(sessionPayload(updated));
  },
);

app.post(
  "/admin/auth/login",
  createAuthRateLimiter({ limit: 20 }),
  async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    const password = String(req.body?.password ?? "");
    const user = email ? await store.findUserByEmail(email) : undefined;
    const valid = user ? await verifyPassword(password, user.password) : false;
    if (!user || !valid) {
      return res.status(401).json({ error: "invalid_credentials" });
    }
    if (user.status !== "active") {
      return res.status(403).json({ error: "user_suspended" });
    }
    const updated = await store.patchUser(user.id, { lastLoginAt: Date.now() });
    setSessionCookie(req, res, {
      userId: user.id,
      role: user.role,
      expiresAt: Date.now() + USER_SESSION_MAX_AGE_MS,
      sessionVersion: user.sessionVersion,
    });
    res.setHeader("cache-control", "no-store");
    res.json(sessionPayload(updated ?? user));
  },
);

app.post("/admin/auth/logout", (req, res) => {
  clearSessionCookie(req, res);
  res.setHeader("cache-control", "no-store");
  res.json({ authenticated: false });
});

// --- Password recovery (users) --------------------------------------------
// A member may request a recovery link from the login form, and an
// administrator can trigger the same sequence from the Users tab. Requesting a
// link for an unrelated address always answers `{ ok: true }`, so the endpoint
// cannot be used to enumerate accounts.
app.use(
  "/admin/auth/password-reset",
  createPasswordResetRouter({
    store,
    ...(PUBLIC_DASHBOARD_URL ? { publicBaseUrl: PUBLIC_DASHBOARD_URL } : {}),
    startSession: (req, res, user) => {
      setSessionCookie(req, res, {
        userId: user.id,
        role: user.role,
        expiresAt: Date.now() + USER_SESSION_MAX_AGE_MS,
        sessionVersion: user.sessionVersion,
      });
    },
  }),
);

function passkeyFailure(res: express.Response, error: unknown) {
  if (error instanceof PasskeyError) {
    return res.status(error.status).json({ error: error.code });
  }
  return res.status(400).json({ error: "passkey_failed" });
}

// Passkey ceremonies are unauthenticated entry points, like the password login.
app.post(
  "/admin/auth/passkey/options",
  createAuthRateLimiter({ limit: 30 }),
  async (req, res) => {
    try {
      const email = normalizeEmail(req.body?.email);
      const user = email ? await store.findUserByEmail(email) : undefined;
      if (user && user.status !== "active") {
        return res.status(403).json({ error: "user_suspended" });
      }
      // With an email the browser is restricted to that account's credentials;
      // without one it may offer any discoverable passkey for this site.
      const { flowId, options } = await authenticationOptions(req, user);
      res.setHeader("cache-control", "no-store");
      res.json({ flowId, options });
    } catch (error) {
      passkeyFailure(res, error);
    }
  },
);

app.post(
  "/admin/auth/passkey/login",
  createAuthRateLimiter({ limit: 20 }),
  async (req, res) => {
    try {
      const result = await finishAuthentication(
        req,
        req.body?.flowId,
        req.body?.response,
        (credentialId) => findPasskeyOwner(store.getCachedUsers(), credentialId),
      );
      if (result.user.status !== "active") {
        return res.status(403).json({ error: "user_suspended" });
      }
      const updated = await store.patchUser(result.user.id, {
        passkeys: (result.user.passkeys ?? []).map((passkey) =>
          passkey.id === result.passkeyId
            ? { ...passkey, counter: result.counter, lastUsedAt: Date.now() }
            : passkey,
        ),
        lastLoginAt: Date.now(),
      });
      setSessionCookie(req, res, {
        userId: result.user.id,
        role: result.user.role,
        expiresAt: Date.now() + USER_SESSION_MAX_AGE_MS,
        sessionVersion: (updated ?? result.user).sessionVersion,
      });
      res.setHeader("cache-control", "no-store");
      res.json(sessionPayload(updated ?? result.user));
    } catch (error) {
      passkeyFailure(res, error);
    }
  },
);

app.post("/admin/auth/passkey/register/options", adminGuard, async (req, res) => {
  const auth = getAuth(req);
  if (!auth?.userId) {
    return res.status(400).json({ error: "passkey_requires_account" });
  }
  const user = await store.findUser(auth.userId);
  if (!user) return res.status(401).json({ error: "unauthorized" });
  try {
    const { flowId, options } = await registrationOptions(user, req);
    res.setHeader("cache-control", "no-store");
    res.json({ flowId, options });
  } catch (error) {
    passkeyFailure(res, error);
  }
});

app.post("/admin/auth/passkey/register", adminGuard, async (req, res) => {
  const auth = getAuth(req);
  if (!auth?.userId) {
    return res.status(400).json({ error: "passkey_requires_account" });
  }
  const user = await store.findUser(auth.userId);
  if (!user) return res.status(401).json({ error: "unauthorized" });
  try {
    const passkey = await finishRegistration(
      req,
      user,
      req.body?.flowId,
      req.body?.response,
      req.body?.name,
    );
    const updated = await store.patchUser(user.id, {
      passkeys: [...(user.passkeys ?? []).filter((entry) => entry.id !== passkey.id), passkey],
    });
    res.json({ user: publicUser(updated ?? user) });
  } catch (error) {
    passkeyFailure(res, error);
  }
});

app.delete("/admin/auth/passkey/:id", adminGuard, async (req, res) => {
  const auth = getAuth(req);
  if (!auth?.userId) {
    return res.status(400).json({ error: "passkey_requires_account" });
  }
  const user = await store.findUser(auth.userId);
  if (!user) return res.status(401).json({ error: "unauthorized" });
  const remaining = (user.passkeys ?? []).filter((passkey) => passkey.id !== req.params.id);
  const updated = await store.patchUser(user.id, { passkeys: remaining });
  res.json({ user: publicUser(updated ?? user) });
});

app.post(
  "/admin/auth/password",
  adminGuard,
  createAuthRateLimiter({ limit: 20 }),
  async (req, res) => {
    const auth = getAuth(req);
    if (!auth?.userId) return res.status(400).json({ error: "password_managed_by_token" });
    const user = await store.findUser(auth.userId);
    if (!user) return res.status(401).json({ error: "unauthorized" });
    const next = String(req.body?.newPassword ?? "");
    if (!isValidPassword(next)) return res.status(400).json({ error: "weak_password" });
    if (user.password) {
      const current = String(req.body?.currentPassword ?? "");
      if (!(await verifyPassword(current, user.password))) {
        return res.status(403).json({ error: "invalid_password" });
      }
    }
    const sessionVersion = (user.sessionVersion ?? 0) + 1;
    const updated = await store.patchUser(user.id, {
      password: await hashPassword(next),
      passwordReset: null,
      sessionVersion,
    });
    // Keep the current tab signed in while every other cookie for this user
    // stops working on its next request.
    setSessionCookie(req, res, {
      userId: user.id,
      role: (updated ?? user).role,
      expiresAt: Date.now() + USER_SESSION_MAX_AGE_MS,
      sessionVersion,
    });
    res.json({ ok: true });
  },
);

/**
 * Self-service profile: display name and email. Changing the email requires the
 * current password when the account has one, so a borrowed session cannot move
 * an account to an address the attacker controls.
 */
app.patch(
  "/admin/auth/account",
  adminGuard,
  createAuthRateLimiter({ limit: 20 }),
  async (req, res) => {
    const auth = getAuth(req);
    if (!auth?.userId) {
      return res.status(400).json({ error: "account_requires_user" });
    }
    try {
      const result = await updateOwnAccount(store, auth.userId, req.body ?? {});
      if (!result.ok) return res.status(result.status).json({ error: result.error });
      res.setHeader("cache-control", "no-store");
      res.json({ user: publicUser(result.user) });
    } catch (error) {
      console.error("account update failed", error);
      res.status(500).json({ error: "account_update_failed" });
    }
  },
);

app.get("/admin/me", adminGuard, async (req, res) => {
  const auth = getAuth(req);
  if (!auth) return res.status(401).json({ error: "unauthorized" });
  if (!auth.userId) {
    return res.json({
      role: "admin",
      via: auth.via,
      adminToken: true,
      ...(ADMIN_TOKEN ? {} : { authDisabled: true }),
    });
  }
  const user = await store.findUser(auth.userId);
  if (!user) return res.status(401).json({ error: "unauthorized" });
  res.setHeader("cache-control", "no-store");
  res.json({ role: user.role, via: auth.via, user: publicUser(user) });
});

app.use("/admin/users", adminGuard, createAdminUsersRouter({
  store,
  ...(PUBLIC_DASHBOARD_URL ? { publicBaseUrl: PUBLIC_DASHBOARD_URL } : {}),
  startSession: (req, res, user) =>
    setSessionCookie(req, res, {
      userId: user.id,
      role: user.role,
      expiresAt: Date.now() + USER_SESSION_MAX_AGE_MS,
      sessionVersion: user.sessionVersion,
    }),
}));
app.use("/admin/model-billing", adminGuard, createAdminModelBillingRouter({ store }));
// Published prices: enabled plans and billed rates, readable by members.
app.use("/admin/pricing", adminGuard, createPricingRouter({ store }));
app.use(
  "/admin/subscription-plans",
  adminGuard,
  requireAdmin,
  createAdminSubscriptionPlansRouter({ store }),
);
app.use("/admin/billing", adminGuard, createBillingRouter({ store, payments: paymentsService }));
app.use(
  "/admin/payments",
  adminGuard,
  createAdminPaymentsRouter({
    store,
    payments: paymentsService,
    ...(PUBLIC_DASHBOARD_URL ? { publicBaseUrl: PUBLIC_DASHBOARD_URL } : {}),
    // Turning the credit rollover on mails the members once. The mail config is
    // resolved per send, like the balance alerts, so an admin can enable email
    // later without a restart and a missing mailbox only skips the campaign.
    announceCarryOver: () =>
      announceCarryOver({
        store,
        notifications: createNotificationService({
          deliveryLog: notificationDeliveryLog,
          loadConfig: () =>
            resolveMailConfig({
              credentialsPath: NOTIFICATION_CREDENTIALS_PATH,
              appUrl: PUBLIC_DASHBOARD_URL,
            }),
        }),
        ...(PUBLIC_DASHBOARD_URL ? { appUrl: PUBLIC_DASHBOARD_URL } : {}),
      }),
  }),
);
// Google's OAuth redirect cannot carry the Strict dashboard cookie, so the
// callback alone is unauthenticated and relies on its stored single-use state.
const notificationDeliveryLog = new NotificationDeliveryLog(NOTIFICATION_DELIVERY_LOG_PATH);
setDefaultNotificationDeliveryLog(notificationDeliveryLog);

/**
 * Instance language for account email. Read per send from the admin setting, so
 * switching the instance to French applies to the next email without a restart;
 * an unknown or unreadable value falls back to English inside the resolver.
 */
const loadEmailLocale = async () => normalizeEmailLocale((await store.getSettings()).locale);
setDefaultNotificationLocaleLoader(loadEmailLocale);

/**
 * Low-balance alert. The store detects the downward crossing while recording
 * usage, so the email follows the balance without a second scan of every
 * member. Configuration is resolved per send, which lets an admin enable email
 * later without a restart; a disabled or failing mailbox never blocks quota
 * accounting.
 */
const lowBalanceNotifications = createNotificationService({
  deliveryLog: notificationDeliveryLog,
  loadLocale: loadEmailLocale,
  loadConfig: () =>
    resolveMailConfig({
      credentialsPath: NOTIFICATION_CREDENTIALS_PATH,
      appUrl: PUBLIC_DASHBOARD_URL,
      loadLocale: loadEmailLocale,
    }),
});
// The notifier is always installed: the in-app channel is independent of
// email delivery, so a member who never enabled alerts still sees the warning
// in a connected client. Account email stays gated by MULTIVIBE_LOW_BALANCE_ALERTS.
store.setLowBalanceNotifier(({ userId, remainingUsd, thresholdUsd, notifiedAt }) => {
  const event = {
    type: "balance_low",
    data: {
      remainingCreditUsd: remainingUsd,
      thresholdUsd,
      ...(PUBLIC_DASHBOARD_URL
        ? { ctaUrl: `${PUBLIC_DASHBOARD_URL}/?tab=billing` }
        : {}),
    },
  } as const;
  if (!MULTIVIBE_LOW_BALANCE_ALERTS) {
    publishInApp(userId, event);
    return;
  }
  void lowBalanceNotifications
    .notifyUserEvent(store, userId, event)
    .then((result) => {
      // A transport failure releases the optimistic marker for this attempt,
      // so the next balance movement retries instead of losing the warning for
      // the whole low period. A skipped send keeps it: delivery is disabled.
      if (result.status === "failed") store.clearLowBalanceNotified(userId, notifiedAt);
    })
    .catch(() => undefined);
});

/**
 * Scheduled free monthly credit. The store owns the idempotent once-per-month
 * grant; this sink announces the credit through the same account channels as
 * an administrator top-up. A mail failure never blocks or undoes the credit.
 */
const monthlyCreditNotifications = createNotificationService({
  deliveryLog: notificationDeliveryLog,
  loadLocale: loadEmailLocale,
  loadConfig: () =>
    resolveMailConfig({
      credentialsPath: NOTIFICATION_CREDENTIALS_PATH,
      appUrl: PUBLIC_DASHBOARD_URL,
      loadLocale: loadEmailLocale,
    }),
});
store.setMonthlyCreditNotifier(({ userId, amountUsd, balanceUsd }) => {
  const event = {
    type: "credit_added",
    data: {
      amountUsd,
      balanceUsd,
      ...(PUBLIC_DASHBOARD_URL
        ? { ctaUrl: `${PUBLIC_DASHBOARD_URL}/?tab=billing` }
        : {}),
    },
  } as const;
  void monthlyCreditNotifications
    .notifyUserEvent(store, userId, event)
    .catch(() => undefined);
});
const monthlyCreditBoot = setTimeout(() => {
  store.applyDueMonthlyCredits();
  void store.flushIfDirty().catch(() => undefined);
}, 5_000);
monthlyCreditBoot.unref();
const monthlyCreditTimer = setInterval(() => {
  store.applyDueMonthlyCredits();
  void store.flushIfDirty().catch(() => undefined);
}, 60_000);
monthlyCreditTimer.unref();

/**
 * The onboarding journey reads member state hourly and sends at most one tip
 * per member per run. It reuses the account-email transport, but resolves the
 * dashboard origin from this instance so the CTA opens the member's own
 * Providers, API keys or Activity page instead of the hosted cloud dashboard.
 */
if (MULTIVIBE_ONBOARDING_EMAILS) {
  const loadOnboardingMailConfig = () =>
    resolveMailConfig({
      credentialsPath: NOTIFICATION_CREDENTIALS_PATH,
      appUrl: PUBLIC_DASHBOARD_URL,
      loadLocale: loadEmailLocale,
    });
  const onboardingNotifications = createNotificationService({
    deliveryLog: notificationDeliveryLog,
    loadConfig: loadOnboardingMailConfig,
  });
  let onboardingRun: Promise<void> | undefined;
  const runOnboarding = (): Promise<void> => {
    if (onboardingRun) return onboardingRun;
    onboardingRun = runOnboardingJourney({
      store,
      appUrl: PUBLIC_DASHBOARD_URL,
      send: (user, event) =>
        onboardingNotifications.notifyUserEvent(store, user.id, event),
      mailReady: async () => {
        const config = await loadOnboardingMailConfig();
        return config.enabled && hasCompleteMailConfig(config);
      },
      logger: { warn: (message) => console.warn(message) },
    })
      .then((result) => {
        if (result.sent.length || result.failed.length) {
          console.log(
            `Onboarding journey: ${result.sent.length} sent, ${result.failed.length} failed`,
          );
        }
      })
      .catch((error: unknown) => {
        console.warn(
          "Onboarding journey failed",
          error instanceof Error ? error.message : String(error),
        );
      })
      .finally(() => {
        onboardingRun = undefined;
      });
    return onboardingRun;
  };
  const onboardingBootTimer = setTimeout(() => {
    void runOnboarding();
  }, 60_000);
  onboardingBootTimer.unref();
  const onboardingTimer = setInterval(() => {
    void runOnboarding();
  }, 60 * 60 * 1_000);
  onboardingTimer.unref();
}

/**
 * Recap and offer scheduling. One quarter-hour tick delivers the Sunday 18:00
 * weekly digest, the December 24 10:00 annual review and the first-Monday
 * 09:00 subscription offer, each only inside its own catch-up window. A
 * completed period is remembered in memory and, per member, in
 * `weeklyEmails.lastSentFor` / `lastYearSentFor` /
 * `subscriptionOffers.lastSentFor`, so repeated ticks and a restart never send
 * the same period twice. Members with no request in the window are counted and
 * left alone. Numbers come from the exact user-scoped analytics report, not
 * from the account counters, which cover a billing period. The runs share one
 * serial queue so a late retry cannot replace state another run just wrote.
 */
if (MULTIVIBE_WEEKLY_DIGEST || MULTIVIBE_YEARLY_RECAP || MULTIVIBE_SUBSCRIPTION_NUDGE) {
  const loadRecapMailConfig = () =>
    resolveMailConfig({
      credentialsPath: NOTIFICATION_CREDENTIALS_PATH,
      appUrl: PUBLIC_DASHBOARD_URL,
      loadLocale: loadEmailLocale,
    });
  const recapNotifications = createNotificationService({
    deliveryLog: notificationDeliveryLog,
    loadConfig: loadRecapMailConfig,
  });
  const queryAnalytics = traceManager.queryAnalytics;
  const recapQueue = createSerialQueue();
  const recapReadiness = (): RecapReadiness => {
    if (!queryAnalytics) return "unavailable";
    const analytics = traceManager.getPersistenceStatus?.().analytics;
    if (analytics && (!analytics.ready || analytics.error)) {
      // Indexing catches up in the background; retry on a later tick.
      return "defer";
    }
    return "ready";
  };
  const recapReport = (args: {
    userId: string;
    sinceMs: number;
    untilMs: number;
  }) => {
    if (!queryAnalytics) throw new Error("trace analytics is unavailable");
    // Attempts served by the member's own provider account keep their tokens
    // and requests in the report, but never their price: the member pays that
    // provider directly, so a recap must not present it as prepaid consumption
    // or as an amount MultiVibe would bill.
    return queryAnalytics(
      "stats",
      recapStatsFilter(args, store.getCachedAccounts()),
    );
  };
  const recapMailReady = async () => {
    const config = await loadRecapMailConfig();
    return config.enabled && hasCompleteMailConfig(config);
  };

  /**
   * Carbon context of one recap week, built once per run: the footprint of every
   * configured runtime, and the grid intensities the comparison profiles need.
   * Returns null when no runtime is configured, which keeps the carbon block out
   * of every email on an instance that has not opted in.
   */
  const weeklyCarbonContext = async (schedule: { sinceMs: number; untilMs: number }) => {
    if (!queryAnalytics) return null;
    const settings = await store.getSettings();
    const accounts = await store.listAccounts();
    const from = new Date(schedule.sinceMs).toISOString().slice(0, 10);
    const to = new Date(schedule.untilMs - 1).toISOString().slice(0, 10);
    const usage = (await queryAnalytics("usage", {
      sinceMs: schedule.sinceMs,
      untilMs: schedule.untilMs,
    })) as {
      byAccount?: Array<{ accountId: string; tokens?: { total?: number; completion?: number } }>;
    };
    const tokensByAccount = new Map<string, { total: number; generated: number }>();
    for (const entry of usage.byAccount ?? []) {
      if (!entry?.accountId) continue;
      tokensByAccount.set(entry.accountId, {
        total: Number(entry.tokens?.total) || 0,
        generated: Number(entry.tokens?.completion) || 0,
      });
    }
    const week = carbonService.weekFootprint({ accounts, from, to, tokensByAccount });
    if (week.accounts.length === 0) return null;
    const intensityByCountry = new Map<string, number>();
    for (const entry of week.accounts) intensityByCountry.set(entry.country, entry.gramsPerKwh);
    for (const profile of settings.carbonComparisons?.profiles ?? []) {
      // A published provider estimate already carries its grams.
      if (profile.gramsPerThousandTokens !== undefined) continue;
      if (!profile.country) continue;
      if (intensityByCountry.has(profile.country)) continue;
      const average = carbonService.averageIntensity(profile.country, from, to);
      if (average) intensityByCountry.set(profile.country, average.gramsPerKwh);
    }
    return { week, comparisons: settings.carbonComparisons, intensityByCountry };
  };

  if (MULTIVIBE_WEEKLY_DIGEST) {
    createRecapScheduler({
      label: "Weekly digest",
      schedule: weeklyDigestSchedule,
      isDue: isWeeklyDigestDue,
      key: (schedule) => schedule.key,
      ready: recapReadiness,
      run: (schedule, at) =>
        recapQueue(async () => {
          // One carbon context per run: every recipient shares the instance's
          // per-runtime footprint, only their own token split differs.
          const carbonContext = weeklyCarbonContext(schedule);
          const result = await runWeeklyDigest({
            store,
            now: at,
            schedule,
            appUrl: PUBLIC_DASHBOARD_URL,
            report: recapReport,
            monthlyReport: recapReport,
            send: (user, event) =>
              recapNotifications.notifyUserEvent(store, user.id, event),
            mailReady: recapMailReady,
            carbon: {
              forUser: async (userId) => {
                const context = await carbonContext;
                if (!context || !queryAnalytics) return undefined;
                const memberUsage = (await queryAnalytics("usage", {
                  userId,
                  sinceMs: schedule.sinceMs,
                  untilMs: schedule.untilMs,
                })) as {
                  byAccount?: Array<{ accountId: string; tokens?: { total?: number } }>;
                  byModel?: Array<{ model: string; tokens?: { total?: number; completion?: number } }>;
                };
                return weeklyCarbonForUser({
                  week: context.week,
                  usage: {
                    byAccount: (memberUsage.byAccount ?? []).map((entry) => ({
                      accountId: entry.accountId,
                      tokens: Number(entry.tokens?.total) || 0,
                    })),
                    // The comparison prices generated tokens: a reference profile
                    // is a measured Wh per 1k completion tokens.
                    byModel: (memberUsage.byModel ?? []).map((entry) => ({
                      model: entry.model,
                      tokens: Number(entry.tokens?.completion) || 0,
                    })),
                  },
                  comparisons: context.comparisons,
                  intensityByCountry: context.intensityByCountry,
                });
              },
            },
            logger: { warn: (message) => console.warn(message) },
          });
          return {
            sent: result.sent.length,
            failed: result.failed.length,
            ...(result.skipped === "not_configured"
              ? { skipped: "not_configured" as const }
              : {}),
          };
        }),
      logger: console,
    }).start();
  }

  if (MULTIVIBE_YEARLY_RECAP) {
    createRecapScheduler({
      label: "Yearly recap",
      schedule: yearlyRecapSchedule,
      isDue: isYearlyRecapDue,
      key: (schedule) => schedule.key,
      ready: recapReadiness,
      run: (schedule, at) =>
        recapQueue(async () => {
          const result = await runYearlyRecap({
            store,
            now: at,
            schedule,
            appUrl: PUBLIC_DASHBOARD_URL,
            report: recapReport,
            send: (user, event) =>
              recapNotifications.notifyUserEvent(store, user.id, event),
            mailReady: recapMailReady,
            logger: { warn: (message) => console.warn(message) },
          });
          return {
            sent: result.sent.length,
            failed: result.failed.length,
            ...(result.skipped === "not_configured"
              ? { skipped: "not_configured" as const }
              : {}),
          };
        }),
      logger: console,
    }).start();
  }

  if (MULTIVIBE_SUBSCRIPTION_NUDGE) {
    createRecapScheduler({
      label: "Subscription offers",
      schedule: subscriptionNudgeSchedule,
      isDue: isSubscriptionNudgeDue,
      key: (schedule) => schedule.key,
      ready: recapReadiness,
      run: (schedule, at) =>
        recapQueue(async () => {
          const result = await runSubscriptionNudge({
            store,
            now: at,
            schedule,
            appUrl: PUBLIC_DASHBOARD_URL,
            report: recapReport,
            send: (user, event) =>
              recapNotifications.notifyUserEvent(store, user.id, event),
            mailReady: recapMailReady,
            logger: { warn: (message) => console.warn(message) },
          });
          return {
            sent: result.sent.length,
            failed: result.failed.length,
            ...(result.skipped === "not_configured" ||
            result.skipped === "no_plans"
              ? { skipped: result.skipped }
              : {}),
          };
        }),
      logger: console,
    }).start();
  }
}

function unsubscribeHeaders(res: express.Response): void {
  res.setHeader("cache-control", "no-store");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader(
    "content-security-policy",
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
  );
}

/** GET only renders the confirmation; link prefetchers must not opt anyone out. */
app.get(
  "/unsubscribe/onboarding",
  async (req, res) => {
    const token = typeof req.query.token === "string" ? req.query.token : "";
    const user = findUserByOnboardingToken(await store.listUsers(), token);
    const status = !user
      ? "invalid"
      : user.onboardingEmails?.optedOutAt
        ? "done"
        : "confirm";
    unsubscribeHeaders(res);
    res
      .status(user ? 200 : 404)
      .type("html")
      .send(renderOnboardingUnsubscribePage({ status, token }));
  },
);

app.post(
  "/unsubscribe/onboarding",
  express.urlencoded({ extended: false, limit: "4kb" }),
  async (req, res) => {
    const token = typeof req.body?.token === "string" ? req.body.token : "";
    const user = await optOutOfOnboarding(store, token);
    unsubscribeHeaders(res);
    res
      .status(user ? 200 : 404)
      .type("html")
      .send(
        renderOnboardingUnsubscribePage({
          status: user ? "done" : "invalid",
          token,
        }),
      );
  },
);
/** Same confirmation-then-POST contract as the onboarding unsubscribe link. */
app.get(
  "/unsubscribe/weekly",
  async (req, res) => {
    const token = typeof req.query.token === "string" ? req.query.token : "";
    const user = findUserByWeeklyDigestToken(await store.listUsers(), token);
    const status = !user
      ? "invalid"
      : user.weeklyEmails?.optedOutAt
        ? "done"
        : "confirm";
    unsubscribeHeaders(res);
    res
      .status(user ? 200 : 404)
      .type("html")
      .send(renderWeeklyDigestUnsubscribePage({ status, token }));
  },
);

app.post(
  "/unsubscribe/weekly",
  express.urlencoded({ extended: false, limit: "4kb" }),
  async (req, res) => {
    const token = typeof req.body?.token === "string" ? req.body.token : "";
    const user = await optOutOfWeeklyDigest(store, token);
    unsubscribeHeaders(res);
    res
      .status(user ? 200 : 404)
      .type("html")
      .send(
        renderWeeklyDigestUnsubscribePage({
          status: user ? "done" : "invalid",
          token,
        }),
      );
  },
);
/** Same confirmation-then-POST contract as the other unsubscribe links. */
app.get(
  "/unsubscribe/subscription-offers",
  async (req, res) => {
    const token = typeof req.query.token === "string" ? req.query.token : "";
    const user = findUserBySubscriptionOfferToken(await store.listUsers(), token);
    const status = !user
      ? "invalid"
      : user.subscriptionOffers?.optedOutAt
        ? "done"
        : "confirm";
    unsubscribeHeaders(res);
    res
      .status(user ? 200 : 404)
      .type("html")
      .send(renderSubscriptionOfferUnsubscribePage({ status, token }));
  },
);

app.post(
  "/unsubscribe/subscription-offers",
  express.urlencoded({ extended: false, limit: "4kb" }),
  async (req, res) => {
    const token = typeof req.body?.token === "string" ? req.body.token : "";
    const user = await optOutOfSubscriptionOffers(store, token);
    unsubscribeHeaders(res);
    res
      .status(user ? 200 : 404)
      .type("html")
      .send(
        renderSubscriptionOfferUnsubscribePage({
          status: user ? "done" : "invalid",
          token,
        }),
      );
  },
);
/**
 * Master unsubscribe: the footer link of every optional email lands here.
 *
 * Unlike the per-list links, the GET applies the change — the member asked for
 * one click — and the page offers an undo button right below the confirmation.
 * Mail clients that advertise RFC 8058 post `List-Unsubscribe=One-Click` to the
 * same path with no intent, which also opts out.
 */
app.get("/unsubscribe/all", async (req, res) => {
  const token = typeof req.query.token === "string" ? req.query.token : "";
  const user = await optOutOfOptionalEmails(store, token);
  unsubscribeHeaders(res);
  // Answer in the instance language, like the email that carried the link.
  const locale = (await loadEmailLocale()) ?? "en";
  res
    .status(user ? 200 : 404)
    .type("html")
    .send(
      renderOptionalEmailUnsubscribePage({
        status: user ? "unsubscribed" : "invalid",
        token,
        locale,
      }),
    );
});

app.post(
  "/unsubscribe/all",
  express.urlencoded({ extended: false, limit: "4kb" }),
  async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    // RFC 8058 posts to the same URL the header carried, token in the query;
    // the page's own form posts it in the body.
    const token =
      typeof body.token === "string"
        ? body.token
        : typeof req.query.token === "string"
          ? req.query.token
          : "";
    // A one-click post carries no token, only this marker; the button on the
    // page carries `intent`. Anything else is treated as an opt-out.
    const oneClick = typeof body["List-Unsubscribe"] === "string";
    const undo = !oneClick && body.intent === "resubscribed";
    const user = undo
      ? await resubscribeToOptionalEmails(store, token)
      : await optOutOfOptionalEmails(store, token);
    unsubscribeHeaders(res);
    const locale = (await loadEmailLocale()) ?? "en";
    res
      .status(user ? 200 : 404)
      .type("html")
      .send(
        renderOptionalEmailUnsubscribePage({
          status: user ? (undo ? "resubscribed" : "unsubscribed") : "invalid",
          token,
          locale,
        }),
      );
  },
);
app.use(
  "/admin/notifications",
  // Google's redirect carries no dashboard cookie; the callback authenticates
  // itself with the single-use state written by /google/start.
  (req, res, next) =>
    req.path === "/google/callback" ? next() : adminGuard(req, res, next),
  (req, res, next) =>
    req.path === "/google/callback" ? next() : requireAdmin(req, res, next),
  createAdminNotificationsRouter({
    store,
    credentialsPath: NOTIFICATION_CREDENTIALS_PATH,
    deliveryLog: notificationDeliveryLog,
    loadLocale: loadEmailLocale,
    ...(PUBLIC_DASHBOARD_URL ? { publicBaseUrl: PUBLIC_DASHBOARD_URL } : {}),
  }),
);

app.use("/admin/opencode", adminGuard, createOpenCodeApprovalRouter(openCodeProvisioning));
app.use("/admin", adminGuard, adminRouter);

// Public inference, realtime, and WebSocket routes are owned by the Rust edge.
app.use(express.static(webDist));
app.get(
  "/{*path}",
  rateLimit(ADMIN_RATE_LIMIT_OPTIONS),
  (req, res, next) => {
    if (
      req.path.startsWith("/admin/") ||
      req.path.startsWith("/v1/") ||
      req.path === "/health" ||
      req.path === "/chat/completions" ||
      req.path === "/responses" ||
      req.path === "/responses/compact" ||
      req.path === "/messages" ||
      req.path === "/models" ||
      /^\/models\//.test(req.path)
    )
      return next();
    res.sendFile(path.join(webDist, "index.html"), (err) => {
      if (err) next();
    });
  },
);

// Sentry error handler must be registered after all routes and before listen().
Sentry.setupExpressErrorHandler(app);

const server = http.createServer(app);
// The shipped Compose default is a well-known placeholder. Serving the admin
// boundary with it would let anyone on the reachable network authenticate.
const INSECURE_ADMIN_TOKENS = new Set(["change-me"]);
if (ADMIN_TOKEN && INSECURE_ADMIN_TOKENS.has(ADMIN_TOKEN)) {
  console.warn(
    "multivibe admin token is a well-known placeholder value; set ADMIN_TOKEN before exposing this instance",
  );
}

const paymentsPoller = startPaymentsPoller(paymentsService, {
  intervalMs: MARKETPLACE_POLL_INTERVAL_MS,
});
void paymentsPoller.tick();

server.listen(nodeHost ? { port: nodePort, host: nodeHost } : { port: nodePort }, () => {
  smartRouting.startHealthMonitoring();
  hostHarnessIntegrations?.startCatalogSynchronization();
  console.log(
    `multivibe control plane listening on ${nodeHost ?? "all interfaces"}:${nodePort}`,
  );
  console.log(
    `store=${STORE_PATH} oauth=${OAUTH_STATE_PATH} trace=${TRACE_FILE_PATH} traceStats=${TRACE_STATS_HISTORY_PATH} codexProjects=${CODEX_PROJECTS_PATH} redirect=${oauthConfig.redirectUri} openaiUpstream=${CHATGPT_BASE_URL}${UPSTREAM_PATH} mistralUpstream=${MISTRAL_BASE_URL}${MISTRAL_UPSTREAM_PATH} zaiUpstream=${ZAI_BASE_URL}${ZAI_UPSTREAM_PATH} xaiUpstream=${XAI_BASE_URL}${XAI_RESPONSES_PATH}`,
  );
});

let shuttingDown = false;
async function shutdown(signal: NodeJS.Signals) {
  paymentsPoller.stop();
  multivibeCloud.stop();
  instanceRelay?.stop();
  if (shuttingDown) return;
  shuttingDown = true;
  smartRouting.stopHealthMonitoring();
  hostHarnessIntegrations?.stopCatalogSynchronization();
  await hostHarnessRuntime?.close();
  usageRefreshMonitor.stop();
  carbonService.close();
  anonymousUsageSharing.stop();
  communityReportSharing?.stop();
  console.log(`received ${signal}, flushing persistent state`);
  server.close(async (error) => {
    try {
      await Promise.all([
        store.flushIfDirty(),
        codexProjectRegistry.flushPendingWrites(),
        traceManager.flushPendingWrites(),
      ]);
      clearInterval(pricingRefreshTimer);
      await traceManager.close();
      moduleManager.close();
      jobStore.close();
      if (error) throw error;
      process.exitCode = 0;
    } catch (shutdownError) {
      console.error("graceful shutdown failed", shutdownError);
      process.exitCode = 1;
    }
  });
}

process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));
