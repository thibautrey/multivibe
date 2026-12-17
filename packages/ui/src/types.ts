export type ProviderId =
  | "ai-sdk"
  | "openai"
  | "openai-compatible"
  | "opencode"
  | "mistral"
  | "zai"
  | "github-copilot"
  | "xai";

export type LocalRuntimeAdapterId =
  | "ollama" | "lm-studio" | "llama-cpp" | "vllm" | "sglang" | "localai"
  | "huggingface-tgi" | "transformers-serve" | "xinference" | "mlx-lm" | "omlx"
  | "mlc-llm" | "exo" | "jan" | "gpt4all" | "koboldcpp" | "text-generation-webui"
  | "aphrodite" | "tabbyapi" | "llama-box" | "mistral-rs" | "nvidia-nim"
  | "tensorrt-llm" | "triton" | "openllm" | "bentoml" | "mtplx" | "nvidia-pair"
  | "manual-openai-compatible";

export type LocalRuntimeMetadata = {
  source: "multivibe-local-discovery" | "multivibe-local-configuration";
  adapter: LocalRuntimeAdapterId;
  endpoint: string;
  confirmedModelIds: string[];
  authentication: "none";
};

export type Account = {
  actions?: {edit?: boolean; delete?: boolean; refreshUsage?: boolean; quotaReset?: boolean; unblock?: boolean; reauthenticate?: boolean};
  accessSource?: "personal" | "team" | "cloud";
  multivibeCloud?: boolean;
  id: string;
  provider?: ProviderId;
  sdkProvider?: string;
  sdkModels?: string[];
  upstreamMode?: "responses" | "chat/completions";
  compatibilityMode?: "auto" | "responses" | "chat-completions-bridge";
  email?: string;
  enabled: boolean;
  accessToken?: string;
  refreshToken?: string;
  chatgptAccountId?: string;
  opencodeAccountId?: string;
  opencodeOrgId?: string;
  opencodeOrgName?: string;
  opencodeConsoleUrl?: string;
  xaiUserId?: string;
  xaiAuthScope?: string;
  oidcIssuer?: string;
  oidcClientId?: string;
  baseUrl?: string;
  priority?: number;
  location?: "local" | "personal-cluster" | "cloud";
  /** Grid country and daily energy estimate used for carbon accounting. */
  carbon?: { country?: string; energyKwhPerDay?: number; whPerThousandTokens?: number };
  localRuntime?: LocalRuntimeMetadata;
  capacityProfile?: {
    maxConcurrent?: number;
    prefillTokensPerSecond?: number;
    decodeTokensPerSecond?: number;
    contextWindow?: number;
    healthUrl?: string;
    metricsUrl?: string;
  };
  usage?: any;
  state?: {
    modelBlocks?: Record<string, { until: number; reason: string }>;
    lastError?: string;
    lastSelectedAt?: number;
    recentErrors?: Array<{ at: number; message: string }>;
    recentEmptyResponses?: Array<{ at: number; message: string }>;
    needsTokenRefresh?: boolean;
    authBlockedUntil?: number;
    lastUsageRefreshAt?: number;
    scheduledWeeklyReset?: {
      scheduledAt: number;
      idempotencyKey: string;
      thresholdRemainingPercent: number;
      lastAttemptAt?: number;
      lastError?: string;
    };
  };
};

export type Trace = {
  id: string;
  at: number;
  route: string;
  clientRequestId?: string;
  traceKind?: "client-request" | "upstream-attempt" | "diagnostic";
  upstreamAttempt?: number;
  providerAttempts?: number;
  recoveredRetry?: boolean;
  application?: string;
  projectId?: string;
  projectName?: string;
  projectRemote?: string;
  projectRoot?: string;
  projectHost?: string;
  accountId?: string;
  accountEmail?: string;
  provider?: ProviderId;
  accountSelection?: {
    reason: "sticky" | "policy-preferred" | "quota-headroom";
    provider: ProviderId;
    candidateCount: number;
    eligibleCount: number;
    nearLimitCount: number;
    rotated: boolean;
    selectedHeadroomPercent?: number;
    selectedWeeklyRemainingPercent?: number;
    selectedFiveHourRemainingPercent?: number;
  };
  model?: string;
  requestedModel?: string;
  resolvedModel?: string;
  status: number;
  isError: boolean;
  stream: boolean;
  latencyMs: number | null;
  ttftMs?: number;
  lifecycleState?: "started" | "completed" | "interrupted";
  startedAt?: number;
  completedAt?: number;
  tokensInput?: number | null;
  tokensInputCached?: number | null;
  tokensInputCacheWrite?: number | null;
  tokensOutput?: number | null;
  tokensTotal?: number | null;
  costUsd?: number | null;
  pricingVersion?: string;
  usageStatus?: "measured" | "missing";
  costStatus?: "estimated" | "unpriced" | "unknown";
  usage?: any;
  error?: string;
  requestHeaders?: Record<string, string>;
  hasRequestHeaders?: boolean;
};

export type ModuleAnalyticsValue = {
  id: string;
  label: string;
  description?: string;
  unit?: "count" | "tokens" | "ms" | "ratio" | "usd";
  aggregation: "sum" | "count" | "average";
  value: number;
  samples: number;
};

export type TraceStats = {
  totals: {
    requests: number;
    upstreamAttempts: number;
    retriedRequests: number | null;
    recoveredRequests: number | null;
    requestsWithUsage: number;
    requestsWithCost: number;
    unpricedRequests: number;
    errors: number;
    errorRate: number;
    tokensInput: number | null;
    tokensInputCached: number | null;
    tokensOutput: number | null;
    tokensTotal: number | null;
    inferenceTokensPerSecond: number | null;
    inferenceRequests: number | null;
    costUsd: number | null;
    costUsdWithoutCache: number | null;
    latencyAvgMs: number | null;
  };
  models: Array<{
    model: string;
    count: number;
    okCount: number;
    tokensInput: number | null;
    tokensInputCached: number | null;
    tokensOutput: number | null;
    tokensTotal: number | null;
    costUsd: number | null;
  }>;
  timeseries: Array<{
    at: number;
    requests: number;
    upstreamAttempts: number;
    retriedRequests: number | null;
    recoveredRequests: number | null;
    errors: number;
    tokensInput: number | null;
    tokensInputCached: number | null;
    tokensOutput: number | null;
    tokensTotal: number | null;
    inferenceTokensPerSecond: number | null;
    inferenceRequests: number | null;
    costUsd: number | null;
    latencyP50Ms: number | null;
    latencyP95Ms: number | null;
  }>;
  ttftByProviderModel: Array<{
    provider: ProviderId;
    model: string;
    inputTokenBucket: TtftInputTokenBucket;
    samples: number;
    ttftP50Ms: number;
    ttftP95Ms: number;
    medianInputTokens?: number | null;
    cachedInputRatio?: number | null;
    confidence: "low" | "sufficient";
    rank?: number;
  }>;
  accountSelection: {
    attempts: number;
    rotations: number;
    maxNearLimit: number;
    averageHeadroom?: number;
    reasonCounts: {
      sticky: number;
      "policy-preferred": number;
      "quota-headroom": number;
    };
  };
  /** Dashboard metrics contributed by extensions, keyed by module id. */
  moduleAnalytics?: Record<string, ModuleAnalyticsValue[]>;
};

export type TracePagination = {
  page: number;
  pageSize: number;
  total: number | null;
  totalPages: number;
  hasPrev: boolean;
  hasNext: boolean;
};

export type ApiKeyUsage = {
  apiKeyId: string;
  application?: string;
  keyPreview?: string;
  requests: number;
  ok: number;
  errors: number;
  stream: number;
  successRate: number;
  streamingRate: number;
  requestsWithUsage: number;
  requestsWithCost: number;
  unpricedRequests: number;
  costUsd: number | null;
  avgLatencyMs: number | null;
  latencyMsTotal: number | null;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  tokens: {
    prompt: number | null;
    completion: number | null;
    input: number | null;
    cachedInput: number | null;
    output: number | null;
    total: number | null;
  };
};

export type ProjectUsageStats = {
  byProject: Array<{
    projectId: string;
    projectName?: string;
    projectRemote?: string;
    requests: number;
    ok: number;
    errors: number;
    stream: number;
    successRate: number;
    streamingRate: number;
    requestsWithUsage: number;
    requestsWithCost: number;
    unpricedRequests: number;
    costUsd: number | null;
    avgLatencyMs: number | null;
    latencyMsTotal: number | null;
    latencyP50Ms: number | null;
    latencyP95Ms: number | null;
    tokens: {
      prompt: number | null;
      completion: number | null;
      input: number | null;
      cachedInput: number | null;
      output: number | null;
      total: number | null;
    };
    models: Array<{
      model: string;
      requests: number;
      ok: number;
      errors: number;
      stream: number;
      successRate: number;
      streamingRate: number;
      requestsWithUsage: number;
      requestsWithCost: number;
      unpricedRequests: number;
      costUsd: number | null;
      avgLatencyMs: number | null;
      latencyMsTotal: number | null;
      latencyP50Ms: number | null;
      latencyP95Ms: number | null;
      tokens: {
        prompt: number | null;
        completion: number | null;
        input: number | null;
        cachedInput: number | null;
        output: number | null;
        total: number | null;
      };
    }>;
    firstAt?: number;
    lastAt?: number;
  }>;
  byApiKey?: ApiKeyUsage[];
};

export type TraceRange = TraceRangePreset | { startDate: string; endDate: string };

export type TraceRangePreset = "24h" | "7d" | "30d" | "all";

export type ActivityView = "overview" | "queue" | "performance" | "sessions" | "usage" | "carbon" | "requests";

export type SessionTurn = {
  at: number;
  lastAt: number;
  clientRequestId: string;
  application?: string;
  projectId?: string;
  projectName?: string;
  provider?: ProviderId;
  model?: string;
  status: number;
  isError: boolean;
  upstreamAttempts: number;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  ttftMs?: number;
  latencyMs: number | null;
  costUsd: number | null;
  costUsdWithoutCache: number | null;
};

export type SessionUsage = {
  sessionKey: string;
  application?: string;
  projectId?: string;
  projectName?: string;
  provider?: ProviderId;
  models: string[];
  turns: number;
  firstAt: number;
  lastAt: number;
  durationMs: number;
  initialInputTokens?: number | null;
  initialInputTokenBucket: TtftInputTokenBucket;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  medianInputTokens?: number | null;
  maxInputTokens?: number | null;
  medianOutputTokens?: number | null;
  cachedInputRatio?: number | null;
  cacheHitTurns: number;
  cacheMissTurns: number;
  cacheWriteTurns: number;
  contextGrowthTokens?: number | null;
  medianTurnGrowthTokens?: number | null;
  errorTurns: number;
  costUsd: number | null;
  costUsdWithoutCache: number | null;
  cacheSavingsUsd: number | null;
};

export type TtftInputTokenBucket =
  | "lt1k"
  | "1k-8k"
  | "8k-32k"
  | "32k-64k"
  | "64k-128k"
  | "128k-plus"
  | "unknown";

export type SessionUsageSummary = {
  sessions: number;
  turns: number;
  attempts: number;
  totalAttempts: number;
  coverage: number;
  initialInputTokensMedian?: number;
  initialInputTokenBuckets: Record<TtftInputTokenBucket, number>;
  turnsPerSessionMedian: number;
  cachedInputRatio?: number | null;
  cacheHitTurns: number;
  cacheHitRatio: number;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  cacheSavingsUsd: number | null;
};

export type SessionsResponse = {
  ok: boolean;
  coverage: {
    totalAttempts: number;
    identifiedAttempts: number;
    ratio: number;
  };
  summary: SessionUsageSummary;
  total: number;
  sessions: SessionUsage[];
};

export type Tab =
  | "invoices"
  | "models"
  | "pricing"
  | "overview"
  | "accounts"
  | "aliases"
  | "api-keys"
  | "plugins"
  | "updates"
  | "tracing"
  | "docs"
  | "billing"
  | "users"
  | "payments"
  | "notifications"
  | "security"
  | "privacy"
  | "email"
  | "account";

export type HostUpdateStatus = {
  schema_version: "multivibe-host-updater-state-v1";
  mode: "automatic" | "download" | "notify";
  channel: "stable" | "beta";
  current_version: string;
  status: "idle" | "checking" | "available" | "downloading" | "downloaded" | "installing" | "current" | "deferred" | "failed";
  last_checked_at: string | null;
  next_check_at: string | null;
  next_automatic_at?: string | null;
  available_version: string | null;
  available_critical: boolean;
  rollout_eligible: boolean;
  downloaded: boolean;
  download_requested: boolean;
  install_requested: boolean;
  last_installed_at: string | null;
  last_error_code: string | null;
  last_error: string | null;
  container_managed: boolean;
};

export type ExposedModel = {
  id: string;
  name?: string;
  owned_by?: string;
  metadata?: {
    accessSource?: "cloud" | "personal" | "team";
    priceSummary?: string;
    availabilityLabel?: string;
    ready?: boolean;
    account_ids?: string[];
    model_author?: string;
    sdk_provider?: string;
    provider?: ProviderId;
    provider_candidates?: Array<
      ProviderId
    >;
    is_alias?: boolean;
    alias_targets?: string[];
    runtime?: string;
    upstream_model_id?: string;
  };
};

export type ModelAlias = {
  schemaVersion: 2;
  id: string;
  rules: RoutingRule[];
  enabled: boolean;
  description?: string;
  /** Dashboard member who owns this policy; absent for shared host policies. */
  ownerId?: string;
  defaults?: {
    priority?: PriorityClass;
    executionMode?: "sync" | "auto" | "defer";
  };
};

export type PriorityClass = "critical" | "interactive" | "standard" | "batch";

export type RoutingCandidate = {
  model: string;
  provider?: ProviderId;
  accountIds?: string[];
  location?: "local" | "personal-cluster" | "cloud";
  quality?: number;
  inputCostPerMillionUsd?: number;
  outputCostPerMillionUsd?: number;
  capacityProfile?: {
    maxConcurrent?: number;
    prefillTokensPerSecond?: number;
    decodeTokensPerSecond?: number;
    contextWindow?: number;
    healthUrl?: string;
    metricsUrl?: string;
  };
};

export type RoutingRule = {
  id: string;
  enabled?: boolean;
  match?: {
    applications?: string[];
    priorities?: PriorityClass[];
    efforts?: string[];
    modalities?: Array<"text" | "image" | "audio" | "video">;
    requiresTools?: boolean;
    executionModes?: Array<"sync" | "auto" | "defer">;
    minInputTokens?: number;
    maxInputTokens?: number;
    timeWindows?: Array<{ days?: number[]; start: string; end: string; timezone?: string }>;
  };
  constraints?: {
    allowedLocations?: Array<"local" | "personal-cluster" | "cloud">;
    maxPredictedWaitMs?: number;
    minContextWindow?: number;
    minQuality?: number;
  };
  objectives?: { latency: number; cost: number; quality: number; locality: number };
  candidates: RoutingCandidate[];
  onNoCapacity?: "next-rule" | "queue" | "reject";
  cloudBudget?: { amountUsd: number; period: "hour" | "day" | "month" };
};

export type StoreSettings = {
  defaultPassthroughAccountId?: string;
  imageRequestModelOverride?: string;
  /** Instance language: every account email is rendered in it. */
  locale?: "en" | "fr";
  anonymousUsageSharingEnabled?: boolean;
  anonymousUsageSharingEnabledAt?: string;
  communityBenchmarksSharingEnabled?: boolean;
  communityBenchmarksSharingEnabledAt?: string;
};

export type ModuleView = {
  id: string;
  origin: string;
  commit: string;
  enabled: boolean;
  source: "external" | "bundled";
  restartRequired?: boolean;
  loaded: boolean;
  healthy: boolean;
  error?: string;
  removable: boolean;
  execution?: "wasm-sandbox" | "host-builtin";
  settings: Record<string, unknown>;
  manifest?: {
    name: string;
    version: string;
    description: string;
    hooks: string[];
    categories?: string[];
    tags?: string[];
    author?: string;
    homepage?: string;
    settingsSchema?: Record<string, unknown>;
  };
};

export type MarketplaceModule = {
  id: string;
  origin: string;
  commit: string;
  submittedAt: string;
  manifest: NonNullable<ModuleView["manifest"]>;
};

export type ProxyApiKeyCloudflareAccess = {
  applicationId: string;
  clientId: string;
  serviceTokenId: string;
  policyId?: string;
  expiresAt?: string;
};

export type ProxyApiKey = {
  scopes?: string[];
  expiresAt?: string | null;
  monthlyLimitUsd?: string | null;
  id: string;
  application: string;
  keyPreview: string;
  createdAt?: number;
  lastUsedAt?: number;
  source: "dashboard" | "environment";
  cloudflareAccess?: ProxyApiKeyCloudflareAccess;
};

export type CreatedProxyApiKey = ProxyApiKey & {
  warning?: string;
  key: string;
  cloudflareAccess?: ProxyApiKeyCloudflareAccess & { clientSecret: string };
};

export type HostHarness = {
  codexConnection?: { authentication: "ready" | "expired" | "sign-in-required"; relay: "running" | "unavailable"; restartRequired: true };
  projectTracking?: "installed" | "not-installed" | "unavailable";
  id: string;
  name: string;
  category: "cli" | "editor" | "agent" | "framework" | "service";
  detected: boolean;
  detectedBy: string[];
  configured: boolean;
  managed: boolean;
  drifted: boolean;
  canInstall: boolean;
  repairable: boolean;
  canUninstall: boolean;
  configPath?: string;
  unavailableReason?: string;
  configurationIssue?: string;
  effectiveProvider?: string;
  effectiveBaseUrl?: string;
};

export type ApplicationWebhook = {
  id: string;
  url: string;
  enabled: boolean;
  createdAt: number;
  secret?: string;
};

export type ApplicationPolicy = {
  application: string;
  fairnessWeight: number;
  webhooks: ApplicationWebhook[];
};

export type DashboardUserRole = "admin" | "member";
export type DashboardUserStatus = "active" | "suspended";
export type DashboardUserQuotaPeriod = "day" | "month" | "total";
export type DashboardUserQuotaWindowPeriod = "5h" | "day" | "week" | "month";

export type DashboardUserQuota = {
  period: DashboardUserQuotaPeriod;
  creditUsd?: number;
  maxTokens?: number;
  maxRequests?: number;
};

export type DashboardUserQuotaWindow = {
  id: string;
  label?: string;
  period: DashboardUserQuotaWindowPeriod;
  creditUsd?: number;
  maxTokens?: number;
  maxRequests?: number;
};

export type DashboardUserPlan = {
  mode: "usage" | "subscription";
  name?: string;
  priceUsd?: number;
  windows?: DashboardUserQuotaWindow[];
};

export type DashboardSubscriptionPlanLimits = {
  creditUsd?: number;
  maxTokens?: number;
  maxRequests?: number;
};

export type DashboardSubscriptionPlan = {
  id: string;
  name: string;
  /** Optional illustration shown on the plan card. */
  imageUrl?: string;
  priceUsd?: number;
  /** Amount charged per period, in the instance sale currency. */
  amountCents?: number;
  enabled?: boolean;
  fiveHour?: DashboardSubscriptionPlanLimits;
  week?: DashboardSubscriptionPlanLimits;
};

export type DashboardModelBillingRate = {
  inputPer1M: number;
  outputPer1M: number;
  cachedInputPer1M?: number;
  offPeak?: {
    inputPer1M: number;
    outputPer1M: number;
    cachedInputPer1M?: number;
  };
};

/** Published prices: enabled subscription plans and configured model rates. */
export type DashboardPricing = {
  plans: DashboardSubscriptionPlan[];
  modelBilling: Record<string, DashboardModelBillingRate>;
  /** Whether configured off-peak rates can currently apply. */
  offPeakActive: boolean;
};

export type DashboardOffPeakDay = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

export type DashboardOffPeakWindow = { start: string; end: string };

export type DashboardOffPeakSchedule = {
  enabled: boolean;
  timezone: string;
  days: Partial<Record<DashboardOffPeakDay, DashboardOffPeakWindow[]>>;
};

export type DashboardUserQuotaWindowState = DashboardUserQuotaWindow & {
  startedAt: number;
  resetsAt?: number;
  usage: { requests: number; tokens: number; costUsd: number };
  remaining: { creditUsd?: number; tokens?: number; requests?: number };
  blocked: boolean;
};

export type DashboardUserUsage = {
  periodStart?: string;
  updatedAt?: number;
  requests: number;
  tokens: number;
  costUsd: number;
  /** Input tokens, cached part included. Absent on records from before the breakdown. */
  tokensInput?: number;
  /** Part of `tokensInput` served from the provider prompt cache. */
  tokensInputCached?: number;
  tokensOutput?: number;
  remainingCreditUsd?: number;
};

export type DashboardCreditEntryKind =
  | "allowance"
  | "auto_recharge"
  | "topup"
  | "adjust"
  | "refund"
  | "debit";

/** One audited movement of the prepaid balance. */
export type DashboardCreditEntry = {
  id: string;
  kind: DashboardCreditEntryKind;
  amountUsd: number;
  balanceAfterUsd: number;
  at: number;
  actor?: string;
  note?: string;
  paymentId?: string;
};

export type DashboardUser = {
  id: string;
  email: string;
  name?: string;
  role: DashboardUserRole;
  status: DashboardUserStatus;
  createdAt: number;
  updatedAt: number;
  lastLoginAt?: number;
  hasPassword: boolean;
  passkeys: Array<{
    id: string;
    name?: string;
    createdAt: number;
    lastUsedAt?: number;
  }>;
  quota: DashboardUserQuota;
  usage: DashboardUserUsage;
  /** Prepaid balance, when the member has one. Never reset by the quota period. */
  walletUsd?: number;
  /** Unspent allowance carried into this period, when the setting granted one. */
  carryUsd?: number;
  plan?: DashboardUserPlan;
  allowedModels?: string[];
  /** Optional cap on simultaneous inference requests; absent means no cap. */
  maxConcurrentRequests?: number;
  quotaWindows?: DashboardUserQuotaWindowState[];
  invitePending?: boolean;
  inviteExpiresAt?: number;
  /** False when the member opted out of onboarding product tips. */
  productTips: boolean;
  /** False when the member opted out of the weekly and yearly usage recaps. */
  weeklyRecap: boolean;
  /** False when the member opted out of promotional subscription offers. */
  subscriptionOffers: boolean;
  /** False when the member muted every optional email at once. */
  allEmails: boolean;
  /** Low-balance alert preference, resolved to the $5 default when unset. */
  lowBalanceAlert: { enabled: boolean; thresholdUsd: number };
  /** Auto top-up policy, with the threshold resolved to its default. */
  autoRecharge: {
    enabled: boolean;
    thresholdUsd: number;
    packId?: string;
    lastAttemptAt?: number;
    lastAttemptStatus?: "pending" | "succeeded" | "failed";
    lastAttemptPaymentId?: string;
  };
  /** Optional free monthly auto-recharge credited to the prepaid balance. */
  monthlyCredit: {
    enabled: boolean;
    amountUsd?: number;
    lastGrantedPeriod?: string;
    lastGrantedAt?: number;
  };
};

export type DashboardSession = {
  role: DashboardUserRole;
  via?: "token" | "session";
  adminToken?: boolean;
  authDisabled?: boolean;
  user?: DashboardUser;
  /**
   * Legacy admin-token sign-in policy, reported by `GET /admin/session`.
   * `enabled: false` means the browser token form is retired.
   */
  tokenLogin?: {
    enabled: boolean;
    mode: "auto" | "enabled" | "disabled";
    reason:
      | "explicit_enabled"
      | "explicit_disabled"
      | "no_admin_account"
      | "admin_account";
  };
};

/** Marketplace billing: Stripe Connect through the MultiVibe broker. */
export type DashboardPaymentPack = {
  id: string;
  label?: string;
  amountCents: number;
  currency: string;
  creditUsd: number;
  bonusUsd?: number;
  enabled?: boolean;
};

export type DashboardConnectStatus = {
  status: "not_connected" | "pending" | "restricted" | "active";
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  requirementsDue: string[];
  /** Stripe received the file and is reviewing it. */
  verificationPending?: boolean;
  accountId?: string;
  dashboardUrl?: string;
  updatedAt?: number;
};

export type DashboardPaymentStatus =
  | "open"
  | "paid"
  | "expired"
  | "refunded"
  | "disputed";

export type DashboardPayment = {
  paymentId: string;
  sessionId?: string;
  userRef: string;
  kind: "topup" | "subscription";
  status: DashboardPaymentStatus;
  amountCents: number;
  feeCents: number;
  netCents: number;
  currency: string;
  creditUsd?: number;
  planRef?: string;
  createdAt: number;
  paidAt?: number;
  refundedCents?: number;
  invoiceUrl?: string;
  invoicePdf?: string;
};

export type DashboardMemberPlanLimits = {
  creditUsd?: number;
  maxTokens?: number;
  maxRequests?: number;
};

/** A plan a member can buy, as the instance publishes it. */
export type DashboardMemberPlan = {
  id: string;
  name: string;
  /** Optional illustration shown on the plan card. */
  imageUrl?: string;
  priceUsd?: number;
  /** Amount charged per period, in the instance sale currency. */
  amountCents?: number;
  fiveHour?: DashboardMemberPlanLimits;
  week?: DashboardMemberPlanLimits;
};

/** The member's recurring subscription, mirroring the broker state. */
export type DashboardMemberSubscription = {
  id: string;
  planRef: string;
  status: "active" | "past_due" | "unpaid" | "incomplete" | "canceled";
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd?: number;
  interval: "month" | "year";
  amountCents: number;
  currency: string;
  paidPeriods: number;
};

export type DashboardMemberBilling = {
  enabled: boolean;
  connected: boolean;
  currency: string;
  walletUsd: number;
  remainingCreditUsd?: number;
  packs: DashboardPaymentPack[];
  plans?: DashboardMemberPlan[];
  subscription?: DashboardMemberSubscription | null;
  payments: DashboardPayment[];
  connect: DashboardConnectStatus;
  /** Card the broker keeps for an off-session auto top-up, when known. */
  paymentMethod: { saved: boolean; brand?: string; last4?: string };
};

export type DashboardPaymentsSettings = {
  enabled: boolean;
  brokerUrl?: string;
  instanceId?: string;
  commissionBps?: number;
  chargeMode?: "direct" | "destination";
  currency: string;
  packs: DashboardPaymentPack[];
  /** Subscription credit rollover, configured by the administrator. */
  carryOverUnusedCredits?: boolean;
  lastEventCursor?: number;
  lastSyncAt?: number;
  connect?: DashboardConnectStatus;
  brokerConfigured: boolean;
  secretConfigured: boolean;
  pendingEnrollment?: {
    code: string;
    verificationUrl: string;
    expiresAt: number;
  };
};

export type DashboardEarnings = {
  currency: string;
  grossCents: number;
  feeCents: number;
  netCents: number;
  refundedCents: number;
  paidCount: number;
  payments: DashboardPayment[];
  refunds: { refundId: string; paymentId: string; amountCents: number; createdAt: number }[];
};

export type DashboardPaymentsOverview = {
  settings: DashboardPaymentsSettings;
  earnings?: DashboardEarnings;
  payments: DashboardPayment[];
};

/**
 * One attempt in the delivery history. Routing metadata only: the dashboard
 * never receives the rendered subject or body.
 */
export type DashboardNotificationDelivery = {
  id: string;
  at: number;
  type: string;
  status: "sent" | "failed" | "skipped";
  to?: string;
  userId?: string;
  provider?: "gmail" | "smtp";
  reason?: string;
  error?: string;
  messageId?: string;
};

/**
 * Admin email delivery settings. The Google client secret and the refresh
 * token are write-only: the API only reports whether they exist.
 */
export type DashboardEmailNotifications = {
  provider: "smtp" | "gmail";
  enabled: boolean;
  from?: string;
  replyTo?: string;
  gmail: {
    clientId?: string;
    hasClientSecret: boolean;
    hasRefreshToken: boolean;
    account?: string;
    connectedAt?: number;
    lastError?: string;
  };
  pendingGoogle: boolean;
  updatedAt?: number;
  /** Instance language for outgoing email; the panel edits it here. */
  language?: { current: "en" | "fr"; available: readonly ("en" | "fr")[] };
  /** Exact URI to register in Google Cloud for the OAuth client. */
  redirectUri: string;
  effective: { kind: "smtp" | "gmail"; ready: boolean };
  smtp: {
    configured: boolean;
    enabled: boolean;
    host?: string;
    port?: number;
    secure?: boolean;
    from?: string;
    hasUser?: boolean;
    hasPassword?: boolean;
  };
};
