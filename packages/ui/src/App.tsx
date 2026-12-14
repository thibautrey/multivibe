import type { DashboardPageContext, SharedDashboardProps } from "./SharedDashboard";
import { useDashboardApi, useDashboardRuntime } from "./adapter";
import { InvoicesTab } from "./components/tabs/InvoicesTab";
import { configuredInvoiceProviders, type InvoiceOverview } from "./domain/provider-invoices";
import { canManageWorkspace, workspaceLabel, type TeamWorkspace } from "./lib/teamWorkspace";
import { tabVisibleForRole } from "./lib/tabAccess";
import { AccountMenu } from "./components/ui/AccountMenu";
import { AccountTab } from "./components/tabs/AccountTab";
import { getRangeBounds } from "./lib/trace-range";
import { TRACE_LIST_POLL_MS, TRACE_STATS_POLL_MS, activityDataNeed } from "./domain/activity-view";
import { ModelsTab, type ModelsTabSection } from "./components/tabs/ModelsTab";
import { PricingTab } from "./components/tabs/PricingTab";
import { CarbonTab } from "./components/tabs/CarbonTab";
import type { ModelRoute } from "./lib/modelCatalog";
import { findAvailableCount } from "./lib/resetCredits";
import ModalPortal from "./components/ModalPortal";
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import "./styles.css";
import "./host/styles.css";
import "./workspace-refresh.css";
import { ApiError } from "./lib/api";
import {
  EMPTY_SESSIONS_RESPONSE,
  EMPTY_TRACE_PAGINATION,
  EMPTY_TRACE_STATS,
  TRACE_PAGE_SIZE,
} from "./lib/ui";
import type {
  Account,
  ActivityView,
  ApplicationPolicy,
  ApplicationWebhook,
  DashboardPayment,
  DashboardSession,
  DashboardUser,
  ExposedModel,
  ModelAlias,
  ModuleView,
  MarketplaceModule,
  PriorityClass,
  ProxyApiKey,
  CreatedProxyApiKey,
  ProjectUsageStats,
  SessionTurn,
  SessionsResponse,
  StoreSettings,
  Tab,
  Trace,
  TracePagination,
  TraceRange,
  TraceStats,
} from "./types";
import { AccountsTab, type MultivibeCloudProvider } from "./components/tabs/AccountsTab";
import { DocsTab } from "./components/tabs/DocsTab";
import { OverviewTab } from "./components/tabs/OverviewTab";
import { TracingTab } from "./components/tabs/TracingTab";
import { AliasesTab } from "./components/tabs/AliasesTab";
import { ApiKeysTab } from "./components/tabs/ApiKeysTab";
import { UsersTab } from "./components/tabs/UsersTab";
import { BillingTab } from "./components/tabs/BillingTab";
import { PaymentsPanel } from "./components/tabs/PaymentsPanel";
import { EmailTab } from "./components/tabs/EmailTab";
import { PluginsTab } from "./components/tabs/PluginsTab";
import { UpdatesTab } from "./components/tabs/UpdatesTab";
import { ReleaseAnnouncementCard, ReleaseNotesModal } from "./components/ReleaseAnnouncement";
import { HostOnboarding } from "./host/HostOnboarding";
import {
  initialThemeMode,
  ThemeSwitcher,
  type ThemeMode,
} from "./components/ui/ThemeSwitcher";
import { dismissGitHubPromotion, GITHUB_NEW_ISSUE_URL, GITHUB_REPOSITORY_URL, readGitHubPromotionState } from "./github-promotion";
import { completeHostOnboarding, hasCompletedHostOnboarding, shouldShowHostOnboarding } from "./host/onboarding";
import { activeLocale, useT } from "./i18n";
import { LanguageSwitcher } from "./components/ui/LanguageSwitcher";
import {
  dismissReleaseAnnouncement,
  fetchGitHubReleaseNotes,
  readReleaseAnnouncement,
  releaseUrl,
  type GitHubReleaseNotes,
} from "./release-announcement";

/** Pages a non-admin dashboard user may reach. Everything else is admin-only. */
// Plans and credits share one Payment page, so members never get the separate
// pricing tab; administrators keep it for plan and rate configuration.
const MEMBER_TAB_IDS: ReadonlyArray<string> = ["overview", "models", "accounts", "invoices", "aliases", "tracing", "api-keys", "billing", "docs", "account", "notifications", "security"];

/** Member-owned pages reached from the account menu, never from the sidebar. */
const ACCOUNT_PAGE_IDS: ReadonlyArray<string> = ["account", "notifications", "security", "privacy"];

const TAB_ITEMS: Array<{ id: Tab; label: string; description: string; group: "Operate" | "Build" | "Advanced"; hiddenFromNavigation?: boolean }> = [
  { id: "overview", label: "Overview", description: "System status and next steps", group: "Operate" },
  { id: "models", label: "Models", description: "Explore providers, local models, and MultiVibe Cloud", group: "Operate" },
  { id: "pricing", label: "Pricing", description: "Plans and model prices", group: "Operate" },
  { id: "accounts", label: "Providers", description: "Accounts, models and quotas", group: "Operate" },
  { id: "invoices", label: "Invoices", description: "Subscriptions and API purchases", group: "Operate" },
  { id: "aliases", label: "Routing", description: "Rules and fallbacks", group: "Operate" },
  { id: "tracing", label: "Activity", description: "Requests, performance and cost", group: "Operate" },
  { id: "billing", label: "Payment", description: "Plan, credits and invoices", group: "Operate" },
  // Reached from the account menu, never listed among the workspace sections.
  { id: "account", label: "Account", description: "Profile and sign-in email", group: "Operate", hiddenFromNavigation: true },
  { id: "notifications", label: "Notifications", description: "Email preferences", group: "Operate", hiddenFromNavigation: true },
  { id: "security", label: "Security", description: "Password and passkeys", group: "Operate", hiddenFromNavigation: true },
  { id: "privacy", label: "Privacy", description: "Anonymous sharing", group: "Operate", hiddenFromNavigation: true },
  { id: "api-keys", label: "API access", description: "Application keys and webhooks", group: "Build" },
  { id: "docs", label: "Playground & docs", description: "Quick start and full reference", group: "Build" },
  { id: "plugins", label: "Extensions", description: "Optional lifecycle modules", group: "Advanced" },
  { id: "updates", label: "Host updates", description: "Verified releases and update policy", group: "Advanced" },
  { id: "users", label: "Users", description: "Accounts, quotas and credit", group: "Advanced" },
  { id: "payments", label: "Payments", description: "Marketplace billing and Stripe payouts", group: "Advanced" },
  { id: "email", label: "Email delivery", description: "Sender and delivery history", group: "Advanced" },
];

function tabFromSearch(search: string): Tab {
  const requestedTab = new URLSearchParams(search).get("tab");
  // The carbon page moved inside Activity: old links keep working.
  if (requestedTab === "carbon") return "tracing";
  return TAB_ITEMS.some((item) => item.id === requestedTab)
    ? (requestedTab as Tab)
    : "overview";
}

function activityViewFromSearch(search: string): ActivityView {
  const params = new URLSearchParams(search);
  const requestedView = params.get("view");
  if (params.get("tab") === "carbon") return "carbon";
  return requestedView === "queue" ||
    requestedView === "performance" ||
    requestedView === "sessions" ||
    requestedView === "usage" ||
    requestedView === "carbon" ||
    requestedView === "requests"
    ? requestedView
    : "overview";
}

/**
 * Resolve an own entry from a record addressed by a possibly user-controlled key.
 * The key can originate from the host `activePage` prop or the URL, so this never
 * reads `record[key]` directly: it iterates the record's own enumerable entries
 * and returns the value whose key matches exactly. That excludes inherited
 * `Object.prototype` members (`__proto__`, `constructor`, ...) and never produces
 * a dynamic property read keyed by untrusted input.
 */
function ownEntry<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  if (!record) return undefined;
  for (const [entryKey, value] of Object.entries(record)) {
    if (entryKey === key) return value;
  }
  return undefined;
}

const demo = import.meta.env.DEV && import.meta.env.MODE === "demo";

const initialTab = tabFromSearch(window.location.search);
const initialActivityView = activityViewFromSearch(window.location.search);
const initialTraceUserFilter = new URLSearchParams(window.location.search).get("user") ?? "";
/** A journey email can land directly on the Providers page with its add dialog. */
const initialProviderSetup =
  initialTab === "accounts" &&
  new URLSearchParams(window.location.search).get("setup") === "provider";

const USAGE_REFRESH_MIN_INTERVAL_MS = 50_000;
const USAGE_REFRESH_MAX_INTERVAL_MS = 60_000;

function TabIcon({ tab }: { tab: string }) {
  if (tab === "overview") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/></svg>;
  }
  if (tab === "models") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5"/></svg>;
  }
  if (tab === "accounts") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="4"/><path d="M3 20c.6-4 2.6-6 6-6s5.4 2 6 6"/><path d="M16 7h5M18.5 4.5v5"/></svg>;
  }
  if (tab === "pricing") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 13.5 13.5 20.5a2.1 2.1 0 0 1-3 0l-7-7A2 2 0 0 1 3 12V5a2 2 0 0 1 2-2h7a2 2 0 0 1 1.5.6l7 7a2.1 2.1 0 0 1 0 3Z"/><circle cx="7.5" cy="7.5" r="1.4"/></svg>;
  }
  if (tab === "aliases") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4v5a3 3 0 0 0 3 3h9"/><path d="m15 9 3 3-3 3"/><path d="M6 20v-3a5 5 0 0 1 5-5"/></svg>;
  }
  if (tab === "api-keys") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8" cy="15" r="4"/><path d="m11 12 8-8M15 8l3 3M17 6l2 2"/></svg>;
  }
  if (tab === "tracing") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 17h3l2-7 4 10 3-13 2 10h2"/></svg>;
  }
  if (tab === "account") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="3.6"/><path d="M4.8 20c.6-3.7 3.3-5.6 7.2-5.6s6.6 1.9 7.2 5.6"/></svg>;
  }
  if (tab === "plugins") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3v4M16 3v4M5 7h14v4a7 7 0 0 1-14 0z"/><path d="M12 18v3"/></svg>;
  }
  if (tab === "updates") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5"/><path d="M5 20h14"/></svg>;
  }
  if (tab === "users") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.5-4 2.7-6 6.5-6s6 2 6.5 6"/><path d="M17 8h5M19.5 5.5v5"/></svg>;
  }
  if (tab === "notifications" || tab === "email") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 6.5 8.5 6 8.5-6"/></svg>;
  }
  if (tab === "security") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 5 6v5c0 4.4 3 8.4 7 10 4-1.6 7-5.6 7-10V6z"/><path d="m9 12 2 2 4-4"/></svg>;
  }
  if (tab === "privacy") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/><path d="M12 3.5c2.4 2.4 3.7 5.3 3.7 8.5s-1.3 6.1-3.7 8.5c-2.4-2.4-3.7-5.3-3.7-8.5S9.6 5.9 12 3.5Z"/></svg>;
  }
  if (tab === "billing" || tab === "payments") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M2.5 10h19M6 15h4"/></svg>;
  }
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3h10l4 4v14H5z"/><path d="M15 3v5h5M8 12h8M8 16h8"/></svg>;
}
function PasskeyIcon() {
  // Presentation attributes keep the glyph at the icon scale outside the
  // sidebar (e.g. in the auth buttons), where no sizing rule applies.
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="9" cy="9" r="4"/>
      <path d="M12.5 12.5 20 20m-4-4 2-2m-4 0 2-2"/>
    </svg>
  );
}

/**
 * WebAuthn only accepts a registrable domain or `localhost` as the RP ID, so
 * an origin addressed by an IP literal (127.0.0.1, [::1], a LAN address) can
 * never complete a passkey ceremony. The browser rejects the options with
 * `SecurityError: The RP ID "..." is invalid for this domain`.
 */
const RP_ID_HOST_PATTERN = /^(?:localhost|(?:(?:xn--[a-z0-9-]+|[a-z0-9]+(?:-[a-z0-9]+)*)\.)+(?:[a-z]{2,}|xn--[a-z0-9-]+))$/i;

function passkeyHostSupported(): boolean {
  return typeof window !== "undefined" && RP_ID_HOST_PATTERN.test(window.location.hostname);
}

function activeModelBlockCount(account: Account) {
  return Object.values(account.state?.modelBlocks ?? {}).filter(
    (block) => block.until > Date.now(),
  ).length;
}

export default function App({ pages = [], pageOverrides = {}, pageAddons = {}, activePage, onNavigate, apiKeyExtensions, userMenu, workspaceSelector, brandSubtitle = "Your AI workspace", chatUrl }: SharedDashboardProps) {
  const t = useT();
  const api = useDashboardApi();
  const { capabilities, adapter, allowedPages } = useDashboardRuntime();
  const fetch = adapter.fetch;
  const allTabs = [...TAB_ITEMS.filter(item => !pages.some(page => page.id === item.id)).map(item => ({ ...item, label: t(item.label), description: t(item.description) })), ...pages];
  const [sidebarScrolling, setSidebarScrolling] = useState(false);
  const sidebarScrollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const revealSidebarScrollbar = () => {
    setSidebarScrolling(true);
    clearTimeout(sidebarScrollTimer.current);
    sidebarScrollTimer.current = setTimeout(() => setSidebarScrolling(false), 1200);
  };
  useEffect(() => () => clearTimeout(sidebarScrollTimer.current), []);

  const [githubPromotion] = useState(() => readGitHubPromotionState(localStorage));
  const [requestedTab, updateTab] = useState<string>(activePage ?? initialTab);
  const setTab = (page: string) => { updateTab(page); onNavigate?.(page); };
  useEffect(() => { if (activePage) { updateTab(activePage); setLocationSearch(window.location.search); } }, [activePage]);
  const [activityView, setActivityView] = useState<ActivityView>(initialActivityView);
  const [locationSearch, setLocationSearch] = useState(window.location.search);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [multivibeCloud, setMultivibeCloud] = useState<MultivibeCloudProvider>({
    status: "unavailable",
    topupUrl: "https://app.multivibe.cloud/billing",
  });
  const [hostApplication, setHostApplication] = useState(false);
  const [teamWorkspace, setTeamWorkspace] = useState<TeamWorkspace>({ state: capabilities.host ? "personal" : "unavailable", role: null });
  const [baseLoaded, setBaseLoaded] = useState(false);
  const [hostOnboardingComplete, setHostOnboardingComplete] = useState(() =>
    hasCompletedHostOnboarding(localStorage),
  );
  const [modelSetupTarget, setModelSetupTarget] = useState<ModelRoute | undefined>();
  const [providerSetupRequest, setProviderSetupRequest] = useState(initialProviderSetup ? 1 : 0);
  const [providerSetupActive, setProviderSetupActive] = useState(false);
  const [traces, setTraces] = useState<Trace[]>([]);
  const [traceStatsLoading, setTraceStatsLoading] = useState(true);
  const [traceStatsLoaded, setTraceStatsLoaded] = useState(false);
  const traceStatsPendingRef = useRef(0);
  const tracingInFlightRef = useRef(false);
  const traceStatsInFlightRef = useRef(false);
  const traceRequestEpochRef = useRef(0);
  const [traceStats, setTraceStats] = useState<TraceStats>(EMPTY_TRACE_STATS);
  const [projectUsageStats, setProjectUsageStats] = useState<ProjectUsageStats>({
    byProject: [],
    byApiKey: [],
  });
  const [traceApiKeyFilter, setTraceApiKeyFilter] = useState<string>("");
  const [traceUserFilter, setTraceUserFilter] = useState<string>(initialTraceUserFilter);
  const [dashboardUsers, setDashboardUsers] = useState<DashboardUser[]>([]);
  const [sessionStats, setSessionStats] = useState<SessionsResponse>(EMPTY_SESSIONS_RESPONSE);
  const [sessionStatsLoading, setSessionStatsLoading] = useState(false);
  const sessionStatsLoadedRef = useRef<string | null>(null);
  const sessionStatsInFlightRef = useRef(false);
  const [expandedSessionKey, setExpandedSessionKey] = useState<string | null>(null);
  const [sessionTurns, setSessionTurns] = useState<SessionTurn[]>([]);
  const [sessionTurnsLoading, setSessionTurnsLoading] = useState(false);
  const [sessionTurnsTotal, setSessionTurnsTotal] = useState(0);
  const [sessionTurnsOffset, setSessionTurnsOffset] = useState(0);
  const sessionTurnRequestRef = useRef(0);
  const [tracePagination, setTracePagination] = useState<TracePagination>(EMPTY_TRACE_PAGINATION);
  const [models, setModels] = useState<ExposedModel[]>([]);
  const [aliases, setAliases] = useState<ModelAlias[]>([]);
  const [proxyApiKeys, setProxyApiKeys] = useState<ProxyApiKey[]>([]);
  const [applicationPolicies, setApplicationPolicies] = useState<ApplicationPolicy[]>([]);
  const [settings, setSettings] = useState<StoreSettings>({});
  const [modules, setModules] = useState<ModuleView[]>([]);
  const [marketplaceModules, setMarketplaceModules] = useState<MarketplaceModule[]>([]);
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [loginToken, setLoginToken] = useState("");
  const [loginEmail, setLoginEmail] = useState("");
  const [loginPassword, setLoginPassword] = useState("");
  const [loginMode, setLoginMode] = useState<"password" | "token">("password");
  // Optimistic until `GET /admin/session` answers: hiding the form is only
  // correct once the server says the token login is retired.
  const [tokenLogin, setTokenLogin] = useState<DashboardSession["tokenLogin"]>({
    enabled: true,
    mode: "auto",
    reason: "no_admin_account",
  });
  const [loginBusy, setLoginBusy] = useState(false);
  const [inviteToken, setInviteToken] = useState(() => new URLSearchParams(window.location.search).get("invite") ?? "");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteName, setInviteName] = useState("");
  const [invitePassword, setInvitePassword] = useState("");
  const [inviteBusy, setInviteBusy] = useState(false);
  const [resetToken, setResetToken] = useState(() => new URLSearchParams(window.location.search).get("reset") ?? "");
  const [resetEmail, setResetEmail] = useState("");
  const [resetPassword, setResetPassword] = useState("");
  const [resetConfirm, setResetConfirm] = useState("");
  const [resetBusy, setResetBusy] = useState(false);
  const [resetInvalid, setResetInvalid] = useState(false);
  const [resetRequestOpen, setResetRequestOpen] = useState(false);
  const [resetRequestEmail, setResetRequestEmail] = useState("");
  const [resetRequestBusy, setResetRequestBusy] = useState(false);
  const [resetRequestNotice, setResetRequestNotice] = useState("");
  const [sessionRole, setSessionRole] = useState<"admin" | "member" | null>(null);
  const [sessionUser, setSessionUser] = useState<DashboardUser | null>(null);
  const sessionRoleRef = useRef<"admin" | "member" | null>(null);
  const applySession = (session: DashboardSession | null) => {
    const role = session?.role === "member" ? "member" : session?.role === "admin" ? "admin" : null;
    sessionRoleRef.current = role;
    setSessionRole(role);
    setSessionUser(session?.user ?? null);
  };
  /**
   * Sign-in responses must carry the role so the dashboard loads the member or
   * admin surface immediately. Older servers (or a cached bundle) only return
   * the user record, so ask /admin/me rather than defaulting to admin and
   * tripping 403s on member-unsafe endpoints.
   */
  const applyAuthSession = async (session: DashboardSession | null) => {
    applySession(session?.role ? session : ((await api("me")) as DashboardSession));
  };
  const refreshIdentity = async () => {
    try {
      applySession((await api("me")) as DashboardSession);
    } catch {
      // A legacy admin token session has no user record; treat it as an admin.
      applySession({ role: "admin", via: "token" });
    }
  };
  const [themeMode, setThemeMode] = useState<ThemeMode>(initialThemeMode);
  // One-shot landing section so the pricing alert opens the price editor.
  const [modelsLandingSection, setModelsLandingSection] = useState<ModelsTabSection | undefined>(undefined);
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false);
  const [githubPromotionOpen, setGitHubPromotionOpen] = useState(capabilities.githubPromotion && !demo && !githubPromotion.dismissed && Date.now() >= githubPromotion.showAt);
  const [githubPromotionDismissed, setGitHubPromotionDismissed] = useState(!capabilities.githubPromotion || demo || githubPromotion.dismissed);
  const [releaseAnnouncementVersion, setReleaseAnnouncementVersion] = useState<string | null>(null);
  const [releaseDetails, setReleaseDetails] = useState<GitHubReleaseNotes | null>(null);
  const [releaseDetailsLoading, setReleaseDetailsLoading] = useState(false);
  const [releaseDetailsError, setReleaseDetailsError] = useState("");
  const [releaseModalVersion, setReleaseModalVersion] = useState<string | null>(null);
  const [usageCacheTtlMs, setUsageCacheTtlMs] = useState(300_000);
  const [oauthRedirectUri, setOauthRedirectUri] = useState("");
  const [cloudflareAccess, setCloudflareAccess] = useState<{
    provisioningEnabled: boolean;
    configured: boolean;
    applications: string[];
    error?: string;
  }>({ provisioningEnabled: false, configured: false, applications: [] });
  const [error, setError] = useState("");
  const [expandedTraceId, setExpandedTraceId] = useState<string | null>(null);
  const [expandedTrace, setExpandedTrace] = useState<Trace | null>(null);
  const [expandedTraceLoading, setExpandedTraceLoading] = useState(false);
  const [traceRange, setTraceRange] = useState<TraceRange>("7d");
  const [traceExportInProgress, setTraceExportInProgress] = useState(false);
  const tracePageRef = useRef(tracePagination.page);
  const traceRangeRef = useRef(traceRange);
  // The session boot reads it before any effect body runs, like `traceRangeRef`.
  const activityViewRef = useRef(activityView);
  // The 10s pollers keep their own closure; a ref keeps them on the selected key.
  const traceApiKeyFilterRef = useRef(traceApiKeyFilter);
  const traceUserFilterRef = useRef(traceUserFilter);
  const mobileNavigationRef = useRef<HTMLDialogElement>(null);
  const mobileNavigationTriggerRef = useRef<HTMLButtonElement>(null);
  const [invoiceData, setInvoiceData] = useState<InvoiceOverview>({ providers: [], cloudUnavailable: false });
  const [memberPurchases, setMemberPurchases] = useState<DashboardPayment[]>([]);
  const [invoicesLoading, setInvoicesLoading] = useState(true);
  const [invoicesError, setInvoicesError] = useState("");
  const [invoiceRefresh, setInvoiceRefresh] = useState(0);
  const cloudConnected = multivibeCloud.status === "connected";
  const isMember = sessionRole === "member";
  const passkeyRpIdSupported = passkeyHostSupported();
  const passkeyContextSupported =
    !demo &&
    capabilities.localAuthentication &&
    typeof window !== "undefined" &&
    window.isSecureContext &&
    "PublicKeyCredential" in window;
  const passkeysSupported = passkeyContextSupported && passkeyRpIdSupported;
  // The dashboard is served on 127.0.0.1 by default, which cannot be a WebAuthn
  // RP ID; the same listener also answers on localhost, where passkeys work.
  const passkeyLocalhostUrl = (() => {
    if (typeof window === "undefined" || !passkeyContextSupported || passkeyRpIdSupported) return "";
    const { protocol, port, pathname, search } = window.location;
    return `${protocol}//localhost${port ? `:${port}` : ""}${pathname}${search}`;
  })();
  const canManage = !isMember && (capabilities.host ? canManageWorkspace(teamWorkspace) : teamWorkspace.role === "owner" || teamWorkspace.role === "admin");
  const canViewInvoices = isMember || canManage || (teamWorkspace.state === "team" && teamWorkspace.role === "billing");
  const invoiceAccountSignature = JSON.stringify(accounts.map(account => [account.id, account.provider, account.sdkProvider, account.email, account.multivibeCloud]));
  useEffect(() => {
    if (!baseLoaded || !authenticated || pageOverrides.invoices || pages.some(page => page.id === "invoices")) { setInvoicesLoading(false); return; }
    if (isMember) {
      // Members only see their own Stripe purchases; provider invoices stay
      // with the host that owns those accounts.
      setInvoiceData({ providers: [], cloudUnavailable: false });
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 20000);
      let active = true;
      setInvoicesLoading(true);
      setInvoicesError("");
      api("billing/history", { signal: controller.signal }).then(data => {
        if (active) setMemberPurchases(Array.isArray(data?.payments) ? data.payments as DashboardPayment[] : []);
      }).catch(() => {
        if (active) setInvoicesError(t("Your purchases could not be loaded. Try refreshing."));
      }).finally(() => {
        window.clearTimeout(timeout);
        if (active) setInvoicesLoading(false);
      });
      return () => { active = false; window.clearTimeout(timeout); controller.abort(); };
    }
    if (!canViewInvoices) { setInvoiceData({ providers: [], cloudUnavailable: false }); setInvoicesLoading(false); return; }
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 20000);
    let active = true;
    setInvoicesLoading(true);
    setInvoicesError("");
    // Keep configured portal links usable during failures; remove sources for disconnected accounts.
    setInvoiceData({ providers: configuredInvoiceProviders(accounts), cloudUnavailable: false });
    api("invoices", { signal: controller.signal }).then(data => {
      if (active) setInvoiceData(data as InvoiceOverview);
    }).catch(() => {
      if (active) setInvoicesError(t("Invoices could not be loaded. Try refreshing."));
    }).finally(() => {
      window.clearTimeout(timeout);
      if (active) setInvoicesLoading(false);
    });
    return () => { active = false; window.clearTimeout(timeout); controller.abort(); };
  }, [baseLoaded, authenticated, canViewInvoices, isMember, invoiceAccountSignature, multivibeCloud.status, invoiceRefresh]);
  const availableTabItems = allTabs.filter(item =>
    // The account pages exist for sessions that have local credentials to
    // manage; a Cloud-hosted dashboard owns its own account surface.
    (ACCOUNT_PAGE_IDS.includes(item.id) ? capabilities.localAuthentication : true) &&
    (!isMember || MEMBER_TAB_IDS.includes(item.id)) &&
    tabVisibleForRole(item.id, isMember) &&
    (item.id !== "users" || (capabilities.localAuthentication && canManage)) &&
    (item.id !== "updates" || (capabilities.hostUpdates && hostApplication)) &&
    (item.id !== "plugins" || capabilities.plugins) &&
    (allowedPages ? (ACCOUNT_PAGE_IDS.includes(item.id) || allowedPages.includes(item.id)) :
      (item.id !== "invoices" || (canViewInvoices && (isMember || Boolean(pageOverrides.invoices) || pages.some(page => page.id === "invoices") || invoiceData.providers.length > 0))) &&
      (canManage || (item.id === "invoices" && canViewInvoices) || (isMember ? MEMBER_TAB_IDS.includes(item.id) : ["overview", "models", "updates", ...ACCOUNT_PAGE_IDS].includes(item.id)))));
  const visibleTabItems = availableTabItems.filter(item => !("hiddenFromNavigation" in item && item.hiddenFromNavigation));
  const tab = requestedTab === "invoices" && canViewInvoices && (invoicesLoading || invoicesError) ? "invoices" : availableTabItems.some(item => item.id === requestedTab) ? requestedTab : (visibleTabItems[0]?.id ?? "overview");
  // The pricing alert lands on the price editor once; later visits start clean.
  useEffect(() => {
    if (tab === "models" && modelsLandingSection) setModelsLandingSection(undefined);
  }, [tab, modelsLandingSection]);
  const activeTabItem = availableTabItems.find((item) => item.id === tab) ?? visibleTabItems[0];
  const sanitized = useMemo(() => {
    const params = new URLSearchParams(locationSearch);
    return params.get("sanitized") === "1" || params.get("safe") === "1";
  }, [locationSearch]);
  const docsLink = useMemo(() => {
    const params = new URLSearchParams(locationSearch);
    return {
      endpointId: params.get("endpoint") ?? undefined,
      model: params.get("model") ?? undefined,
    };
  }, [locationSearch]);

  useEffect(() => {
    localStorage.removeItem("adminToken");
  }, []);

  // The add-provider dialog consumes the deep link once; a later reload must
  // land on the Providers page without reopening it.
  useEffect(() => {
    if (!initialProviderSetup) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("setup");
    window.history.replaceState({}, "", url.toString());
    setLocationSearch(url.search);
  }, []);

  const closeGitHubPromotion = () => {
    dismissGitHubPromotion(localStorage);
    setGitHubPromotionOpen(false);
    setGitHubPromotionDismissed(true);
  };

  const dismissCurrentReleaseAnnouncement = () => {
    if (!releaseAnnouncementVersion) return;
    dismissReleaseAnnouncement(localStorage, releaseAnnouncementVersion);
    setReleaseAnnouncementVersion(null);
  };

  const openCurrentReleaseNotes = () => {
    if (!releaseAnnouncementVersion) return;
    const version = releaseAnnouncementVersion;
    dismissReleaseAnnouncement(localStorage, version);
    setReleaseAnnouncementVersion(null);
    setReleaseModalVersion(version);
    setMobileNavigationOpen(false);
  };

  useEffect(() => {
    if (githubPromotionDismissed || githubPromotionOpen) return;
    const remaining = githubPromotion.showAt - Date.now();
    if (remaining <= 0) {
      setGitHubPromotionOpen(true);
      return;
    }
    const timeout = window.setTimeout(() => setGitHubPromotionOpen(true), remaining);
    return () => window.clearTimeout(timeout);
  }, [githubPromotion.showAt, githubPromotionDismissed, githubPromotionOpen]);

  useEffect(() => {
    if (!githubPromotionOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeGitHubPromotion();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [githubPromotionOpen]);

  useEffect(() => {
    if (!releaseModalVersion) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setReleaseModalVersion(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [releaseModalVersion]);

  useEffect(() => {
    if (authenticated !== true || !hostApplication || !capabilities.hostUpdates) return;
    let cancelled = false;
    const loadReleaseAnnouncement = async () => {
      try {
        const status = await api("host-update");
        const version = readReleaseAnnouncement(
          localStorage,
          String(status?.current_version ?? ""),
          typeof status?.last_installed_at === "string" ? status.last_installed_at : null,
        );
        if (!version || cancelled) return;
        setReleaseAnnouncementVersion(version);
        setReleaseDetails(null);
        setReleaseDetailsError("");
        setReleaseDetailsLoading(true);
        try {
          const details = await fetchGitHubReleaseNotes(version);
          if (!cancelled) setReleaseDetails(details);
        } catch (reason) {
          if (!cancelled) setReleaseDetailsError(reason instanceof Error ? reason.message : String(reason));
        } finally {
          if (!cancelled) setReleaseDetailsLoading(false);
        }
      } catch {
        // A non-native or temporarily unavailable updater must not interrupt the dashboard.
      }
    };
    void loadReleaseAnnouncement();
    return () => { cancelled = true; };
  }, [authenticated, hostApplication]);

  useEffect(() => {
    const dialog = mobileNavigationRef.current;
    if (!dialog) return;
    if (mobileNavigationOpen && !dialog.open) {
      dialog.showModal();
    } else if (!mobileNavigationOpen && dialog.open) {
      dialog.close();
    }
  }, [mobileNavigationOpen]);

  useEffect(() => {
    const desktopNavigation = window.matchMedia("(min-width: 901px)");
    const closeOnDesktop = (event: MediaQueryListEvent) => {
      if (event.matches) setMobileNavigationOpen(false);
    };
    desktopNavigation.addEventListener("change", closeOnDesktop);
    return () => desktopNavigation.removeEventListener("change", closeOnDesktop);
  }, []);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = themeMode;
    localStorage.setItem("themeMode", themeMode);
  }, [themeMode]);

  const invalidateLocalRuntimeDiscovery = () => {
  };

  /**
   * A sign-in route answers 403 only for `user_suspended`. Any other 403 — a
   * proxy, or a dashboard load — is not a suspended account.
   */
  const signInSuspended = (err: any) =>
    err instanceof ApiError && err.status === 403 && /user_suspended/.test(err.message);

  const handleError = (e: any) => {
    if (e instanceof ApiError && e.status === 401) {
      invalidateLocalRuntimeDiscovery();
      setAuthenticated(false);
      adapter.onAuthenticationRequired?.();
      setError("");
      return;
    }
    setError(e?.message ?? String(e));
  };

  const stats = useMemo(
    () => ({
      total: accounts.length,
      enabled: accounts.filter((a) => a.enabled).length,
      blocked: accounts.filter((a) => activeModelBlockCount(a) > 0).length,
    }),
    [accounts],
  );

  const usageStats = useMemo(() => {
    const primary = accounts
      .filter((a) => {
        const weeklyUsed = a.usage?.secondary?.usedPercent;
        return typeof weeklyUsed !== "number" || weeklyUsed < 100;
      })
      .map((a) => a.usage?.primary?.usedPercent)
      .filter((v): v is number => typeof v === "number");
    const secondary = accounts
      .map((a) => a.usage?.secondary?.usedPercent)
      .filter((v): v is number => typeof v === "number");
    const avg = (arr: number[]) => (arr.length ? arr.reduce((sum, n) => sum + n, 0) / arr.length : 0);
    return {
      primaryAvg: avg(primary),
      secondaryAvg: avg(secondary),
      primaryCount: primary.length,
      secondaryCount: secondary.length,
    };
  }, [accounts]);

  const filteredTraceStats = useMemo(() => {
    if (!traceStats.models.length) return traceStats;
    if (!models.length) return { ...traceStats, models: [] };
    const allowed = new Set(models.map((m) => m.id));
    const filteredModels = traceStats.models.filter((m) => allowed.has(m.model) && m.okCount > 0);
    return { ...traceStats, models: filteredModels };
  }, [models, traceStats]);

  const modelChartData = useMemo(
    () => filteredTraceStats.models.slice(0, 8).map((m) => ({ ...m, label: m.model })),
    [filteredTraceStats.models],
  );
  const modelCostChartData = useMemo(
    () => [...filteredTraceStats.models].sort((a, b) => (b.costUsd ?? -Infinity) - (a.costUsd ?? -Infinity)).slice(0, 8).map((m) => ({ ...m, label: m.model })),
    [filteredTraceStats.models],
  );

  const tokensTimeseries = useMemo(
    () => traceStats.timeseries.map((b) => ({
      ...b,
      inferenceTokensPerSecond:
        (b.inferenceRequests ?? 0) > 0 ? b.inferenceTokensPerSecond : null,
      label: new Date(b.at).toLocaleTimeString(activeLocale(), { hour: "2-digit", minute: "2-digit" }),
    })),
    [traceStats.timeseries],
  );
  useEffect(() => {
    if (onNavigate || !baseLoaded || (requestedTab === "invoices" && invoicesLoading)) return;
    const u = new URL(window.location.href);
    u.searchParams.set("tab", tab);
    if (tab === "tracing") {
      if (activityView !== "overview") u.searchParams.set("view", activityView);
      else u.searchParams.delete("view");
      // Keep a filtered analytics view linkable and reload-safe.
      if (traceUserFilter) u.searchParams.set("user", traceUserFilter);
      else u.searchParams.delete("user");
    } else {
      u.searchParams.delete("view");
      u.searchParams.delete("user");
    }
    window.history.replaceState({}, "", u.toString());
    setLocationSearch(u.search);
  }, [activityView, tab, traceUserFilter, baseLoaded, requestedTab, invoicesLoading]);

  useEffect(() => {
    const onPopstate = () => {
      const search = window.location.search;
      setLocationSearch(search);
      if (!onNavigate) setTab(tabFromSearch(search));
      setActivityView(activityViewFromSearch(search));
      setTraceUserFilter(new URLSearchParams(search).get("user") ?? "");
    };
    window.addEventListener("popstate", onPopstate);
    return () => window.removeEventListener("popstate", onPopstate);
  }, []);

  /** Jump from a member row to the analytics view already filtered to them. */
  const openUserAnalytics = (userId: string) => {
    setTraceUserFilter(userId);
    setActivityView("usage");
    setTab("tracing");
  };

  const openModelInDocs = (modelId: string) => {
    if (onNavigate) { const query = new URLSearchParams(window.location.search); query.set("endpoint", "create-response"); query.set("model", modelId); setLocationSearch(query.toString()); updateTab("docs"); onNavigate("docs", {endpoint: "create-response", model: modelId}); return; }
    const url = new URL(window.location.href);
    url.searchParams.set("tab", "docs");
    url.searchParams.set("endpoint", "create-response");
    url.searchParams.set("model", modelId);
    window.history.pushState({}, "", url.toString());
    setLocationSearch(url.search);
    setTab("docs");
  };

  const loadBase = async (options: { forceModels?: boolean } = {}) => {
    const modelsUrl = options.forceModels ? "/v1/models?refresh=true" : "/v1/models";
    const member = sessionRoleRef.current === "member";
    // Team is an optional Cloud capability. Never hold the local workspace launch
    // behind its network request, and keep personal access when it is unavailable.
    // Members cannot read team administration at all, so skip the request.
    const workspace = member
      ? Promise.resolve(setTeamWorkspace({ state: "personal", role: null }))
      : api("team/workspace").then((teamRes) => {
          if (!capabilities.host && (!teamRes || !['personal', 'team'].includes(teamRes.state))) throw new Error(t("Workspace permissions are unavailable."));
          setTeamWorkspace(teamRes as TeamWorkspace);
        });
    if (capabilities.host) void workspace.catch(() => setTeamWorkspace({ state: "personal", role: null }));
    else await workspace;
    const [acc, cloudRes, cfg, mdl, aliasRes, settingsRes, apiKeysRes, usersRes, policiesRes, modulesRes] = await Promise.all([
      api("accounts"),
      member
        ? Promise.resolve({ status: "unavailable", topupUrl: "https://app.multivibe.cloud/billing" })
        : api("cloud").catch(() => ({ status: "unavailable", topupUrl: "https://app.multivibe.cloud/billing" })),
      api("config").catch(() => ({})),
      fetch(modelsUrl).then((r) => r.json()),
      api("model-aliases").catch(() => ({ modelAliases: [] })),
      api("settings").catch(() => ({ settings: {} })),
      api("proxy-api-keys"),
      member ? Promise.resolve({ users: [] }) : api("users").catch(() => ({ users: [] })),
      member
        ? Promise.resolve({ applicationPolicies: [] })
        : api("application-policies").catch(() => ({ applicationPolicies: [] })),
      capabilities.plugins && !member ? api("modules") : Promise.resolve({ modules: [], marketplace: [] }),
    ]);
    setAccounts((acc.accounts ?? []) as Account[]);
    setMultivibeCloud(cloudRes as MultivibeCloudProvider);
    setHostApplication(capabilities.host && Boolean(cfg.hostApplication));
    if (Number.isFinite(Number(cfg.usageCacheTtlMs)) && Number(cfg.usageCacheTtlMs) > 0) {
      setUsageCacheTtlMs(Number(cfg.usageCacheTtlMs));
    }
    setOauthRedirectUri(String(cfg.oauthRedirectUri ?? ""));
    const cloudflareConfig = cfg.cloudflareAccess;
    if (cloudflareConfig && typeof cloudflareConfig === "object") {
      setCloudflareAccess({
        provisioningEnabled: Boolean(cloudflareConfig.provisioningEnabled),
        configured: Boolean(cloudflareConfig.configured),
        applications: Array.isArray(cloudflareConfig.applications)
          ? cloudflareConfig.applications.map(String)
          : [],
        ...(typeof cloudflareConfig.error === "string" && cloudflareConfig.error
          ? { error: cloudflareConfig.error }
          : {}),
      });
    }
    setModels((mdl.data ?? []) as ExposedModel[]);
    setAliases((aliasRes.modelAliases ?? []) as ModelAlias[]);
    setSettings((settingsRes.settings ?? {}) as StoreSettings);
    setProxyApiKeys((apiKeysRes.proxyApiKeys ?? []) as ProxyApiKey[]);
    setDashboardUsers((usersRes.users ?? []) as DashboardUser[]);
    setApplicationPolicies((policiesRes.applicationPolicies ?? []) as ApplicationPolicy[]);
    setModules((modulesRes.modules ?? []) as ModuleView[]);
    setMarketplaceModules((modulesRes.marketplace ?? []) as MarketplaceModule[]);
    setBaseLoaded(true);
  };

  // Re-ask every active upstream for its model list, then re-read the catalog.
  const refreshProviderModels = async () => {
    await fetch("/v1/models?refresh=true").then((response) => response.json())
      .then((result) => setModels((result.data ?? []) as ExposedModel[]));
  };

  const mergeDiscoveredAccounts = (discovered: Account[]) => {
    if (!discovered.length) return;
    setAccounts((current) => {
      const next = [...current];
      const indexes = new Map(next.map((account, index) => [account.id, index]));
      for (const account of discovered) {
        const index = indexes.get(account.id);
        if (index === undefined) {
          indexes.set(account.id, next.length);
          next.push(account);
        } else {
          next[index] = account;
        }
      }
      return next;
    });
  };

  const finishHostOnboarding = () => {
    completeHostOnboarding(localStorage);
    setHostOnboardingComplete(true);
    setProviderSetupActive(false);
  };

  const openOnboardingProviderSetup = () => {
    setModelSetupTarget(undefined);
    setProviderSetupActive(true);
    setTab("accounts");
    setProviderSetupRequest((current) => current + 1);
  };

  const refreshModels = async (options: {
    signal?: AbortSignal;
    isCurrent?: () => boolean;
  } = {}) => {
    const mdl = await fetch("/v1/models", { signal: options.signal }).then((r) => r.json());
    if (options.isCurrent && !options.isCurrent()) return;
    setModels((mdl.data ?? []) as ExposedModel[]);
  };

  const refreshStaleUsage = async () => {
    const result = await api("usage/refresh-stale", { method: "POST" });
    setAccounts((result.accounts ?? []) as Account[]);
  };

  const traceRangeParams = (range: TraceRange) => {
    const { sinceMs, untilMs } = getRangeBounds(range, Math.floor(Date.now() / 10_000) * 10_000);
    const params = new URLSearchParams();
    if (typeof sinceMs === "number") params.set("sinceMs", String(sinceMs));
    if (typeof untilMs === "number") params.set("untilMs", String(untilMs));
    if (traceApiKeyFilterRef.current) params.set("keyId", traceApiKeyFilterRef.current);
    if (traceUserFilterRef.current) params.set("userId", traceUserFilterRef.current);
    return params;
  };

  const loadTraceStats = async (range: TraceRange = traceRange) => {
    if (traceStatsInFlightRef.current) return;
    traceStatsInFlightRef.current = true;
    const epoch = traceRequestEpochRef.current;
    traceStatsPendingRef.current += 1;
    setTraceStatsLoading(true);
    try {
      const params = traceRangeParams(range).toString();
      const [statsRes, usageRes] = await Promise.all([
        api(`stats/traces?${params}`),
        api(`stats/usage?${params}`),
      ]);
      if (epoch !== traceRequestEpochRef.current) return;
      setTraceStats((statsRes.stats ?? EMPTY_TRACE_STATS) as TraceStats);
      setTraceStatsLoaded(true);
      setProjectUsageStats({ byProject: usageRes.byProject ?? [], byApiKey: usageRes.byApiKey ?? [] });
    } finally {
      traceStatsInFlightRef.current = false;
      traceStatsPendingRef.current -= 1;
      setTraceStatsLoading(traceStatsPendingRef.current > 0);
      if (epoch !== traceRequestEpochRef.current) void loadTraceStats(traceRangeRef.current).catch(handleError);
    }
  };

  const loadSessionStats = async (range: TraceRange = traceRange, background = false) => {
    if (sessionStatsInFlightRef.current) return;
    sessionStatsInFlightRef.current = true;
    const epoch = traceRequestEpochRef.current;
    const params = traceRangeParams(range).toString();
    if (!background) setSessionStatsLoading(true);
    try {
      const res = await api(`stats/sessions?${params}`);
      if (epoch !== traceRequestEpochRef.current) return;
      setSessionStats((res ?? EMPTY_SESSIONS_RESPONSE) as SessionsResponse);
      sessionStatsLoadedRef.current = params;
    } finally {
      sessionStatsInFlightRef.current = false;
      if (!background) setSessionStatsLoading(false);
      if (epoch !== traceRequestEpochRef.current) void loadSessionStats(traceRangeRef.current).catch(handleError);
    }
  };

  const loadSessionTurns = (sessionKey: string, offset = 0) => {
    const request = ++sessionTurnRequestRef.current;
    setSessionTurnsLoading(true);
    const params = traceRangeParams(traceRangeRef.current);
    params.set("limit", "200"); params.set("offset", String(offset));
    void api(`stats/sessions/${encodeURIComponent(sessionKey)}/turns?${params}`)
      .then(res => {
        if (request !== sessionTurnRequestRef.current) return;
        setSessionTurns((res?.turns ?? []) as SessionTurn[]);
        setSessionTurnsTotal(res.total ?? res.turns?.length ?? 0);
        setSessionTurnsOffset(offset);
      })
      .catch(handleError)
      .finally(() => { if (request === sessionTurnRequestRef.current) setSessionTurnsLoading(false); });
  };
  const toggleSession = (sessionKey: string) => {
    sessionTurnRequestRef.current += 1;
    if (expandedSessionKey === sessionKey) { setExpandedSessionKey(null); setSessionTurns([]); return; }
    setExpandedSessionKey(sessionKey); setSessionTurns([]); setSessionTurnsTotal(0); setSessionTurnsOffset(0);
    loadSessionTurns(sessionKey);
  };

  useEffect(() => {
    traceRequestEpochRef.current += 1;
    sessionTurnRequestRef.current += 1;
    setExpandedSessionKey(null);
    setSessionTurns([]);
    sessionStatsLoadedRef.current = null;
  }, [traceRange]);

  useEffect(() => {
    if (tab !== "tracing" || activityView !== "sessions") return;
    const params = traceRangeParams(traceRange).toString();
    if (sessionStatsLoadedRef.current !== params) {
      void loadSessionStats(traceRange).catch(handleError);
    }
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadSessionStats(traceRangeRef.current, true).catch(handleError);
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [activityView, tab, traceRange]);

  /**
   * Refreshes the recorded-request page alone. The list poll runs on this:
   * the stats report behind it costs seconds and is refreshed separately.
   */
  const loadTraceList = async (page: number, range: TraceRange = traceRange) => {
    const safePage = Math.max(1, page || 1);
    const params = traceRangeParams(range);
    params.set("page", String(safePage));
    params.set("pageSize", String(TRACE_PAGE_SIZE));
    const tr = await api(`traces?${params.toString()}`);
    setTraces((tr.traces ?? []) as Trace[]);
    setTracePagination((tr.pagination ?? { ...EMPTY_TRACE_PAGINATION, page: safePage }) as TracePagination);
  };

  const loadTracing = async (page: number, range: TraceRange = traceRange, background = false) => {
    if (tracingInFlightRef.current) return;
    tracingInFlightRef.current = true;
    const epoch = traceRequestEpochRef.current;
    // Poll in place: loading placeholders are only for explicit navigation.
    if (!background) {
      traceStatsPendingRef.current += 1;
      setTraceStatsLoading(true);
    }
    try {
      const safePage = Math.max(1, page || 1);
      // The analytics endpoints ignore page/pageSize: passing them only gave the
      // same report a second query key, so the server computed it twice instead
      // of sharing the in-flight query with `loadTraceStats`.
      const listParams = traceRangeParams(range);
      listParams.set("page", String(safePage));
      listParams.set("pageSize", String(TRACE_PAGE_SIZE));
      const analyticsParams = traceRangeParams(range);

      const [tr, statsRes, usageRes] = await Promise.all([
        api(`traces?${listParams.toString()}`),
        api(`stats/traces?${analyticsParams.toString()}`),
        api(`stats/usage?${analyticsParams.toString()}`),
      ]);
      if (epoch !== traceRequestEpochRef.current) return;
      setTraces((tr.traces ?? []) as Trace[]);
      setTraceStats((statsRes.stats ?? tr.stats ?? EMPTY_TRACE_STATS) as TraceStats);
      setTraceStatsLoaded(true);
      setProjectUsageStats({ byProject: usageRes.byProject ?? [], byApiKey: usageRes.byApiKey ?? [] });
      setTracePagination((tr.pagination ?? { ...EMPTY_TRACE_PAGINATION, page: safePage }) as TracePagination);
      if (!background) {
        setExpandedTraceId(null);
        setExpandedTrace(null);
      }
    } finally {
      tracingInFlightRef.current = false;
      if (!background) {
        traceStatsPendingRef.current -= 1;
        setTraceStatsLoading(traceStatsPendingRef.current > 0);
      }
      if (epoch !== traceRequestEpochRef.current) void loadTracing(1, traceRangeRef.current).catch(handleError);
    }
  };

  useEffect(() => {
    tracePageRef.current = tracePagination.page;
  }, [tracePagination.page]);

  useEffect(() => {
    traceRangeRef.current = traceRange;
  }, [traceRange]);

  useEffect(() => {
    activityViewRef.current = activityView;
  }, [activityView]);

  useEffect(() => {
    traceApiKeyFilterRef.current = traceApiKeyFilter;
  }, [traceApiKeyFilter]);

  useEffect(() => {
    traceUserFilterRef.current = traceUserFilter;
  }, [traceUserFilter]);

  // A filter narrows every tracing panel at once; reload the visible view.
  const traceFilterReadyRef = useRef(false);
  useEffect(() => {
    if (!traceFilterReadyRef.current) { traceFilterReadyRef.current = true; return; }
    if (tab !== "tracing") return;
    if (activityView === "sessions") {
      sessionStatsLoadedRef.current = null;
      void loadSessionStats(traceRangeRef.current).catch(handleError);
    } else if (activityView === "usage") {
      void loadTraceStats(traceRangeRef.current).catch(handleError);
    } else if (activityDataNeed(activityView).traceStats) {
      void loadTracing(tracePagination.page, traceRangeRef.current, true).catch(handleError);
    }
  }, [traceApiKeyFilter, traceUserFilter]);

  useEffect(() => {
    // A retired token form must never stay selected: fall back to the account
    // credentials the admin can actually use.
    if (tokenLogin?.enabled === false && loginMode === "token") setLoginMode("password");
  }, [tokenLogin?.enabled, loginMode]);

  const login = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginBusy(true);
    setError("");
    let signedIn = false;
    try {
      if (loginMode === "password") {
        const session = await api("auth/login", {
          method: "POST",
          body: JSON.stringify({ email: loginEmail, password: loginPassword }),
        });
        await applyAuthSession(session as DashboardSession);
        setLoginPassword("");
      } else {
        await api("session", {
          method: "POST",
          body: JSON.stringify({ token: loginToken }),
        });
        setLoginToken("");
        applySession({ role: "admin", via: "token" });
      }
      signedIn = true;
      setAuthenticated(true);
    } catch (err: any) {
      const message =
        signInSuspended(err)
          ? t("This account is suspended.")
          : err instanceof ApiError &&
              err.status === 403 &&
              /token_login_disabled/.test(err.message)
          ? t("Admin token sign-in is retired. Use your administrator account.")
          : err instanceof ApiError && err.status === 401
          ? loginMode === "password"
            ? t("Invalid email or password.")
            : t("Invalid admin token.")
          : err?.message ?? String(err);
      setError(message);
      setAuthenticated(false);
    } finally {
      setLoginBusy(false);
    }
    if (!signedIn) return;
    // The session is established. A failing dashboard load is a load error, not
    // a rejected sign-in, so it must never report the account as suspended.
    try {
      await Promise.all([loadBase(), loadTraceStats(traceRangeRef.current)]);
    } catch (err) {
      handleError(err);
    }
  };

  const signInWithPasskey = async () => {
    setLoginBusy(true);
    setError("");
    let signedIn = false;
    try {
      const { startAuthentication } = await import("@simplewebauthn/browser");
      const start = await api("auth/passkey/options", {
        method: "POST",
        body: JSON.stringify(loginEmail.trim() ? { email: loginEmail.trim() } : {}),
      });
      const response = await startAuthentication({ optionsJSON: start.options });
      const session = await api("auth/passkey/login", {
        method: "POST",
        body: JSON.stringify({ flowId: start.flowId, response }),
      });
      await applyAuthSession(session as DashboardSession);
      signedIn = true;
      setAuthenticated(true);
    } catch (err: any) {
      const message =
        signInSuspended(err)
          ? t("This account is suspended.")
          : err instanceof ApiError && err.status === 401
            ? t("That passkey is not recognised.")
            : err?.name === "NotAllowedError"
              ? t("Passkey sign-in was cancelled.")
              : err?.name === "SecurityError" || err?.code === "ERROR_INVALID_RP_ID" || err?.code === "ERROR_INVALID_DOMAIN"
                ? t("Passkeys need the dashboard on localhost or an HTTPS domain.")
                : err?.message ?? t("Passkey sign-in failed.");
      setError(message);
      setAuthenticated(false);
    } finally {
      setLoginBusy(false);
    }
    if (!signedIn) return;
    try {
      await Promise.all([loadBase(), loadTraceStats(traceRangeRef.current)]);
    } catch (err) {
      handleError(err);
    }
  };

  const logout = async () => {
    invalidateLocalRuntimeDiscovery();
    try {
      await api("auth/logout", { method: "POST" });
    } catch {
      // Treat logout as local even if the session is already gone.
    }
    // The policy can change during a session: creating the first admin account
    // retires the token form, and the login page must say so right away.
    try {
      const status = await api("session");
      if (status?.tokenLogin) setTokenLogin(status.tokenLogin);
    } catch {
      // Keep the last known policy when the status cannot be refreshed.
    }
    applySession(null);
    setAuthenticated(false);
    setAccounts([]);
    setTraces([]);
    setAliases([]);
    setError("");
  };

  useEffect(() => {
    if (!inviteToken) return;
    void (async () => {
      try {
        const info = await api(`auth/invite?token=${encodeURIComponent(inviteToken)}`);
        setInviteEmail(String(info?.email ?? ""));
        setInviteName(String(info?.name ?? ""));
      } catch (err: any) {
        setError(
          err instanceof ApiError && (err.status === 404 || err.status === 410)
            ? t("This invite link is invalid or expired.")
            : err?.message ?? String(err),
        );
      }
    })();
  }, [inviteToken]);

  const acceptInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setInviteBusy(true);
    setError("");
    let accepted = false;
    try {
      const session = await api("auth/invite/accept", {
        method: "POST",
        body: JSON.stringify({
          token: inviteToken,
          password: invitePassword,
          ...(inviteName.trim() ? { name: inviteName.trim() } : {}),
        }),
      });
      await applyAuthSession(session as DashboardSession);
      setInviteToken("");
      setInvitePassword("");
      const url = new URL(window.location.href);
      url.searchParams.delete("invite");
      window.history.replaceState({}, "", url.toString());
      setLocationSearch(url.search);
      setAuthenticated(true);
      accepted = true;
    } catch (err: any) {
      setError(
        err instanceof ApiError && (err.status === 404 || err.status === 410)
          ? t("This invite link is invalid or expired.")
          : err instanceof ApiError && err.status === 400
            ? t("Use at least 8 characters for the password.")
            : err?.message ?? String(err),
      );
    } finally {
      setInviteBusy(false);
    }
    // The invite is consumed and the password is stored: a failing dashboard
    // load must not read as an expired link, or the member retries with a
    // password that was actually saved.
    if (!accepted) return;
    try {
      await Promise.all([loadBase(), loadTraceStats(traceRangeRef.current)]);
    } catch (err) {
      handleError(err);
    }
  };

  useEffect(() => {
    if (!resetToken) return;
    setResetInvalid(false);
    void (async () => {
      try {
        const info = await api(`auth/password-reset?token=${encodeURIComponent(resetToken)}`);
        setResetEmail(String(info?.email ?? ""));
      } catch (err: any) {
        const invalid = err instanceof ApiError && (err.status === 404 || err.status === 410);
        if (invalid) setResetInvalid(true);
        setError(
          invalid
            ? t("This password reset link is invalid or expired.")
            : err?.message ?? String(err),
        );
      }
    })();
  }, [resetToken]);

  const acceptReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (resetPassword !== resetConfirm) {
      setError(t("The passwords do not match."));
      return;
    }
    setResetBusy(true);
    let accepted = false;
    try {
      const session = await api("auth/password-reset/accept", {
        method: "POST",
        body: JSON.stringify({ token: resetToken, password: resetPassword }),
      });
      await applyAuthSession(session as DashboardSession);
      setResetToken("");
      setResetPassword("");
      setResetConfirm("");
      const url = new URL(window.location.href);
      url.searchParams.delete("reset");
      window.history.replaceState({}, "", url.toString());
      setLocationSearch(url.search);
      setAuthenticated(true);
      accepted = true;
    } catch (err: any) {
      const invalid = err instanceof ApiError && (err.status === 404 || err.status === 410);
      if (invalid) setResetInvalid(true);
      setError(
        invalid
          ? t("This password reset link is invalid or expired.")
          : err instanceof ApiError && err.status === 403
            ? t("This account is suspended.")
            : err instanceof ApiError && err.status === 400
              ? t("Use at least 8 characters for the password.")
              : err?.message ?? String(err),
      );
    } finally {
      setResetBusy(false);
    }
    if (!accepted) return;
    try {
      await Promise.all([loadBase(), loadTraceStats(traceRangeRef.current)]);
    } catch (err) {
      handleError(err);
    }
  };

  const cancelReset = () => {
    setResetToken("");
    setResetPassword("");
    setResetConfirm("");
    setResetInvalid(false);
    setError("");
    const url = new URL(window.location.href);
    url.searchParams.delete("reset");
    window.history.replaceState({}, "", url.toString());
    setLocationSearch(url.search);
  };

  const requestPasswordReset = async () => {
    setResetRequestBusy(true);
    setError("");
    setResetRequestNotice("");
    try {
      await api("auth/password-reset/request", {
        method: "POST",
        body: JSON.stringify({ email: resetRequestEmail.trim() }),
      });
      // The server never reveals whether the address exists, and neither does
      // this confirmation.
      setResetRequestNotice(t("If an account exists for that address, a reset email has been sent."));
    } catch (err: any) {
      setError(
        err instanceof ApiError && err.status === 429
          ? t("Too many attempts. Try again later.")
          : err?.message ?? String(err),
      );
    } finally {
      setResetRequestBusy(false);
    }
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    const state = params.get("state");
    if (!capabilities.localAuthentication || !code || !state) return;

    const complete = async () => {
      try {
        if (window.opener) {
          window.opener.postMessage(
            { type: "multivibe-oauth-callback", callbackUrl: window.location.href },
            window.location.origin
          );
          window.close();
          return;
        }

        const pendingRaw = sessionStorage.getItem("multivibe-oauth-pending");
        const pending = pendingRaw ? JSON.parse(pendingRaw) : null;

        const result = await api("oauth/complete", {
          method: "POST",
          body: JSON.stringify({ flowId: state, input: window.location.href }),
        });
        const accountId = String(result?.account?.id ?? "").trim();

        if (pending?.mode === "create" && accountId && (pending.pendingPriority !== 0 || pending.pendingEnabled === false)) {
          await api(`accounts/${accountId}`, {
            method: "PATCH",
            body: JSON.stringify({
              priority: pending.pendingPriority ?? 0,
              enabled: pending.pendingEnabled ?? true,
            }),
          });
        }

        const u = new URL(window.location.href);
        u.searchParams.delete("code");
        u.searchParams.delete("state");
        window.history.replaceState({}, "", u.toString());
        setLocationSearch(u.search);
        sessionStorage.removeItem("multivibe-oauth-pending");
        await refreshIdentity();
        await Promise.all([
          loadBase(),
          activityDataNeed(activityViewRef.current).traceStats
            ? loadTraceStats(traceRangeRef.current)
            : Promise.resolve(),
        ]);
        setAuthenticated(true);
        setTab("accounts");
      } catch (e: any) {
        handleError(e);
      }
    };

    void complete();
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (capabilities.localAuthentication && params.get("code") && params.get("state")) return;

    const load = async () => {
      try {
        setError("");
        const session = await api("session");
        if (session?.tokenLogin) setTokenLogin(session.tokenLogin);
        if (!session?.authenticated) {
          adapter.onAuthenticationRequired?.();
          setAuthenticated(false);
          return;
        }
        await refreshIdentity();
        setAuthenticated(true);
        // Only a view that renders the trace report pays for it before the first
        // paint: Carbon and Sessions read their own endpoints, and the report
        // costs seconds of analytics on a large index.
        await Promise.all([
          loadBase(),
          activityDataNeed(activityViewRef.current).traceStats
            ? loadTraceStats(traceRangeRef.current)
            : Promise.resolve(),
        ]);
      } catch (e: any) {
        handleError(e);
      }
    };
    void load();
  }, []);

  useEffect(() => {
    if (tab !== "tracing") return;
    const need = activityDataNeed(activityView);
    if (!need.traceStats && !need.traceList) return;
    const load = async () => {
      try {
        setError("");
        if (activityView === "usage") await loadTraceStats(traceRange);
        else await loadTracing(1, traceRange);
      } catch (e: any) {
        handleError(e);
      }
    };
    void load();
  }, [tab, traceRange, activityView]);

  // The request page is cheap (one page), so it keeps the short cadence.
  useEffect(() => {
    if (tab !== "tracing" || !activityDataNeed(activityView).traceList) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        void loadTraceList(tracePagination.page, traceRangeRef.current).catch(handleError);
      }
    }, TRACE_LIST_POLL_MS);
    return () => window.clearInterval(timer);
  }, [tab, tracePagination.page, traceRange, activityView, traceApiKeyFilter, traceUserFilter]);

  // The full report costs seconds on a large index and is only polled for the
  // views that display it, once a minute: a 10 s interval kept recomputing it
  // nonstop for a page nobody was reading.
  useEffect(() => {
    if (tab !== "tracing" || !activityDataNeed(activityView).traceStats) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadTraceStats(traceRangeRef.current).catch(handleError);
    }, TRACE_STATS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [tab, traceRange, activityView, traceApiKeyFilter, traceUserFilter]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      void refreshModels().catch(handleError);
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // The Models tab filters the catalog against the member's grant. Refresh that
  // grant alongside the catalog so a model the administrator just assigned is
  // not hidden until the whole page is reloaded. Scoped to the Models tab so a
  // background refresh never resets an unsaved profile draft.
  useEffect(() => {
    if (!isMember || tab !== "models") return;
    let cancelled = false;
    const refreshGrant = () => {
      if (cancelled) return;
      // A failed refresh keeps the current grant: never fall back to the
      // token-session shape here, which would swap the member's surface.
      void (api("me") as Promise<DashboardSession>)
        .then((session) => {
          if (!cancelled) applySession(session);
        })
        .catch(() => {});
    };
    refreshGrant();
    const timer = window.setInterval(refreshGrant, 30_000);
    window.addEventListener("focus", refreshGrant);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshGrant);
    };
  }, [isMember, tab]);

  useEffect(() => {
    if (authenticated !== true || !capabilities.usageRefresh) return;
    let timer: number | undefined;
    let cancelled = false;

    const scheduleRefresh = () => {
      const range =
        USAGE_REFRESH_MAX_INTERVAL_MS - USAGE_REFRESH_MIN_INTERVAL_MS;
      const delay =
        USAGE_REFRESH_MIN_INTERVAL_MS + Math.floor(Math.random() * (range + 1));
      timer = window.setTimeout(async () => {
        try {
          await refreshStaleUsage();
        } catch (error) {
          if (!cancelled) handleError(error);
        } finally {
          if (!cancelled) scheduleRefresh();
        }
      }, delay);
    };

    scheduleRefresh();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [authenticated]);

  const patch = async (id: string, body: any) => {
    await api(`accounts/${id}`, { method: "PATCH", body: JSON.stringify(body) });
    await loadBase();
  };

  const del = async (id: string) => {
    if (confirm(t("Delete account?"))) {
      await api(`accounts/${id}`, { method: "DELETE" });
      await loadBase();
    }
  };

  const unblock = async (id: string) => {
    await api(`accounts/${id}/unblock`, { method: "POST" });
    await loadBase();
  };

  const refreshUsage = async (id: string) => {
    await api(`accounts/${id}/refresh-usage`, { method: "POST" });
    await loadBase();
  };

  const consumeRateLimitResetCredit = async (id: string) => {
    try {
      const availability = await api(
        `accounts/${id}/rate-limit-reset-credit`,
      );
      const credit = availability?.credit;
      const amount = findAvailableCount(credit);
      if (amount === undefined) {
        throw new Error(t("OpenAI did not report an available reset-credit count."));
      }
      if (amount < 1) {
        throw new Error(t("No rate-limit reset credits are available for this account."));
      }
      const description = amount === 1 ? t("1 reset credit available") : t("{count} reset credits available", { count: amount });
      if (!confirm(t("{description}. Consume one now?", { description }))) return;
      await api(`accounts/${id}/rate-limit-reset-credit/consume`, {
        method: "POST",
      });
      await loadBase();
    } catch (error) {
      handleError(error);
    }
  };

  const scheduleRateLimitResetCredit = async (id: string) => {
    try {
      await api(`accounts/${id}/rate-limit-reset-credit/schedule`, {
        method: "POST",
      });
      await loadBase();
    } catch (error) {
      handleError(error);
    }
  };

  const cancelScheduledRateLimitResetCredit = async (id: string) => {
    try {
      await api(`accounts/${id}/rate-limit-reset-credit/schedule`, {
        method: "DELETE",
      });
      await loadBase();
    } catch (error) {
      handleError(error);
    }
  };

  const createAccount = async (body: any) => {
    await api("accounts", { method: "POST", body: JSON.stringify(body) });
    await loadBase();
  };

  const importGrokAuth = async () => {
    const result = await api("grok/import", { method: "POST" });
    await loadBase();
    return result;
  };

  const patchSettings = async (body: Partial<StoreSettings>) => {
    await api("settings", { method: "PATCH", body: JSON.stringify(body) });
    await loadBase();
  };

  const disconnectMultivibeCloud = async () => {
    await api("cloud/disconnect", { method: "POST" });
    await loadBase();
  };

  const connectMultivibeCloud = async () => {
    const result = await api("cloud/connect", {
      method: "POST",
      body: JSON.stringify({ callbackOrigin: window.location.origin }),
    });
    const authorizeUrl = String(result?.authorizeUrl ?? "");
    if (!authorizeUrl) throw new Error(t("MultiVibe Cloud authorization is unavailable."));
    window.location.assign(authorizeUrl);
  };

  const startOAuth = async (
    email: string,
    accountId?: string,
    method: "browser" | "device" = "browser",
    provider: "openai" | "opencode" | "xai" | "github-copilot" = "openai",
  ) => {
    return api("oauth/start", {
      method: "POST",
      body: JSON.stringify({ email, accountId, method, provider }),
    });
  };

  const pollDeviceOAuth = async (flowId: string) => {
    const result = await api("oauth/device/poll", {
      method: "POST",
      body: JSON.stringify({ flowId }),
    });
    if (result?.status === "success") await loadBase().catch(handleError);
    return result;
  };

  const completeOAuth = async (flowId: string, input: string) => {
    const result = await api("oauth/complete", {
      method: "POST",
      body: JSON.stringify({ flowId, input }),
    });
    await loadBase();
    return result;
  };

  const saveAlias = async (body: ModelAlias) => {
    await api("model-aliases", {
      method: "POST",
      body: JSON.stringify(body),
    });
    await loadBase();
  };

  const patchAlias = async (id: string, body: Partial<ModelAlias>) => {
    await api(`model-aliases/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
    await loadBase();
  };

  const deleteAlias = async (id: string) => {
    if (confirm(t("Delete model alias?"))) {
      await api(`model-aliases/${id}`, { method: "DELETE" });
      await loadBase();
    }
  };

  const simulateAlias = async (
    alias: ModelAlias,
    request: Record<string, unknown>,
  ) => api("model-aliases/simulate", {
    method: "POST",
    body: JSON.stringify({ alias, request }),
  });

  const loadCapacity = async (model: string, priority: PriorityClass) =>
    api(`/v1/capacity?model=${encodeURIComponent(model)}&priority=${priority}`);

  const createProxyApiKey = async (application: string, extras: Record<string, unknown> = {}): Promise<CreatedProxyApiKey> => {
    const result = await api("proxy-api-keys", {
      method: "POST",
      body: JSON.stringify({ ...extras, application }),
    });
    const created = result.proxyApiKey as CreatedProxyApiKey;
    try { await loadBase(); } catch {
      return { ...created, warning: [created.warning, t("The key was created, but the workspace could not refresh. Save this secret before reloading.")].filter(Boolean).join(" ") };
    }
    return created;
  };

  const deleteProxyApiKey = async (id: string) => {
    const result = (await api(`proxy-api-keys/${encodeURIComponent(id)}`, {
      method: "DELETE",
    })) as { warning?: unknown } | undefined;
    await loadBase();
    // Revocation can succeed while leaving Cloudflare cleanup incomplete; the
    // operator needs to know before assuming the credential is fully gone.
    if (typeof result?.warning === "string" && result.warning) {
      window.alert(result.warning);
    }
  };

  const setApplicationWeight = async (application: string, fairnessWeight: number) => {
    await api(`application-policies/${encodeURIComponent(application)}`, {
      method: "PATCH",
      body: JSON.stringify({ fairnessWeight }),
    });
    await loadBase();
  };

  const createApplicationWebhook = async (
    application: string,
    url: string,
  ): Promise<ApplicationWebhook> => {
    const result = await api(
      `application-policies/${encodeURIComponent(application)}/webhooks`,
      { method: "POST", body: JSON.stringify({ url }) },
    );
    await loadBase();
    return result.webhook as ApplicationWebhook;
  };

  const deleteApplicationWebhook = async (application: string, id: string) => {
    await api(
      `application-policies/${encodeURIComponent(application)}/webhooks/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
    await loadBase();
  };

  const gotoTracePage = async (page: number) => {
    try {
      setError("");
      await loadTracing(page, traceRange);
    } catch (e: any) {
      handleError(e);
    }
  };

  const toggleExpandedTrace = async (id: string) => {
    if (expandedTraceId === id) {
      setExpandedTraceId(null);
      setExpandedTrace(null);
      setExpandedTraceLoading(false);
      return;
    }

    setExpandedTraceId(id);
    setExpandedTrace(null);
    setExpandedTraceLoading(true);
    try {
      setError("");
      const res = await api(`traces/${encodeURIComponent(id)}`);
      setExpandedTrace((res.trace ?? null) as Trace | null);
    } catch (e: any) {
      setExpandedTraceId(null);
      handleError(e);
    } finally {
      setExpandedTraceLoading(false);
    }
  };

  const exportTracesZip = async () => {
    const { sinceMs, untilMs } = getRangeBounds(traceRange);
    const params = new URLSearchParams();
    if (typeof sinceMs === "number") params.set("sinceMs", String(sinceMs));
    if (typeof untilMs === "number") params.set("untilMs", String(untilMs));
    const query = params.toString();
    const path = `traces/export.zip${query ? `?${query}` : ""}`;

    setTraceExportInProgress(true);
    try {
      setError("");
      const res = await fetch(path, {
        credentials: "same-origin",
      });
      if (!res.ok) {
        const txt = await res.text();
        if (res.status === 401) throw new ApiError(401, txt || t("unauthorized"));
        throw new Error(txt || `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement("a");
      const contentDisposition = res.headers.get("content-disposition") ?? "";
      const match = contentDisposition.match(/filename="([^"]+)"/);
      link.href = url;
      link.download = match?.[1] ?? "traces-export.zip";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
    } catch (e: any) {
      handleError(e);
    } finally {
      setTraceExportInProgress(false);
    }
  };

  if (authenticated === null || (!capabilities.host && authenticated && !baseLoaded)) {
    return (
      <div className="auth-page">
        <LanguageSwitcher className="auth-language" />
        <div className="auth-shell panel">
          <div className="auth-wordmark" aria-hidden="true" />
          <div>
            <h1 className="sr-only">MultiVibe</h1>
            <span className="eyebrow">{t("Multi-provider routing")}</span>
            <p className="muted">{t("Checking your session...")}</p>
          </div>
          {error ? <p role="alert" className="error">{error}</p> : <div className="auth-loading" aria-label={t("Loading")} />}
        </div>
      </div>
    );
  }

  if (!authenticated && inviteToken) {
    return (
      <div className="auth-page">
        <LanguageSwitcher className="auth-language" />
        <form className="auth-shell panel" onSubmit={acceptInvite}>
          <div className="auth-wordmark" aria-hidden="true" />
          <div>
            <h1 className="sr-only">MultiVibe</h1>
            <span className="eyebrow">{t("Accept your invite")}</span>
            <p className="muted">
              {inviteEmail
                ? t("Choose a password for {email}.", { email: inviteEmail })
                : t("Choose a password to activate your account.")}
            </p>
          </div>
          <label className="control-field">
            <span className="control-label">{t("Name")}</span>
            <input
              value={inviteName}
              onChange={(e) => setInviteName(e.target.value)}
              placeholder={t("Optional")}
              autoComplete="name"
            />
          </label>
          <label className="control-field">
            <span className="control-label">{t("Password")}</span>
            <input
              autoFocus
              type="password"
              required
              minLength={8}
              value={invitePassword}
              onChange={(e) => setInvitePassword(e.target.value)}
              placeholder={t("At least 8 characters")}
              autoComplete="new-password"
            />
          </label>
          {error && <div className="error auth-error">{error}</div>}
          <button className="btn" type="submit" disabled={inviteBusy || invitePassword.length < 8}>
            {inviteBusy ? t("Activating...") : t("Activate account")}
          </button>
        </form>
      </div>
    );
  }

  if (resetToken && capabilities.localAuthentication) {
    if (resetInvalid) {
      return (
        <div className="auth-page">
          <LanguageSwitcher className="auth-language" />
          <div className="auth-shell panel" role="alert">
            <div className="auth-wordmark" aria-hidden="true" />
            <div>
              <h1 className="sr-only">MultiVibe</h1>
              <span className="eyebrow">{t("Reset your password")}</span>
              <p className="error auth-error">
                {error || t("This password reset link is invalid or expired.")}
              </p>
            </div>
            <button className="btn" type="button" onClick={cancelReset}>
              {t("Back to sign in")}
            </button>
          </div>
        </div>
      );
    }
    return (
      <div className="auth-page">
        <LanguageSwitcher className="auth-language" />
        <form className="auth-shell panel" onSubmit={acceptReset}>
          <div className="auth-wordmark" aria-hidden="true" />
          <div>
            <h1 className="sr-only">MultiVibe</h1>
            <span className="eyebrow">{t("Reset your password")}</span>
            <p className="muted">
              {resetEmail
                ? t("Choose a new password for {email}.", { email: resetEmail })
                : t("Choose a new password for your account.")}
            </p>
          </div>
          <label className="control-field">
            <span className="control-label">{t("New password")}</span>
            <input
              autoFocus
              type="password"
              required
              minLength={8}
              value={resetPassword}
              onChange={(e) => setResetPassword(e.target.value)}
              placeholder={t("At least 8 characters")}
              autoComplete="new-password"
            />
          </label>
          <label className="control-field">
            <span className="control-label">{t("Confirm password")}</span>
            <input
              type="password"
              required
              minLength={8}
              value={resetConfirm}
              onChange={(e) => setResetConfirm(e.target.value)}
              placeholder={t("At least 8 characters")}
              autoComplete="new-password"
            />
          </label>
          {resetConfirm && resetPassword !== resetConfirm && (
            <p className="muted">{t("The passwords do not match.")}</p>
          )}
          {error && <div className="error auth-error">{error}</div>}
          <button
            className="btn"
            type="submit"
            disabled={resetBusy || resetPassword.length < 8 || resetPassword !== resetConfirm}
          >
            {resetBusy ? t("Saving...") : t("Set new password")}
          </button>
          <button className="btn ghost" type="button" onClick={cancelReset}>
            {t("Cancel")}
          </button>
        </form>
      </div>
    );
  }

  if (!authenticated && !capabilities.localAuthentication) {
    return <div className="auth-page"><LanguageSwitcher className="auth-language" /><div className="auth-shell panel" role="alert"><p>{t("Your session is unavailable.")}</p><button className="btn" onClick={() => adapter.onAuthenticationRequired?.()}>{t("Sign in")}</button></div></div>;
  }

  if (!authenticated) {
    return (
      <div className="auth-page">
        <LanguageSwitcher className="auth-language" />
        <form className="auth-shell panel" onSubmit={login}>
          <div className="auth-wordmark" aria-hidden="true" />
          <div>
            <h1 className="sr-only">MultiVibe</h1>
            <span className="eyebrow">{t("Your workspace")}</span>
            <p className="muted">{t("Sign in to manage your providers, keys and request activity.")}</p>
          </div>
          {tokenLogin?.enabled !== false && (
            <div className="inline" style={{ gap: 8 }} role="tablist" aria-label={t("Sign-in method")}>
              <button
                type="button"
                role="tab"
                aria-selected={loginMode === "password"}
                className={loginMode === "password" ? "btn" : "btn secondary"}
                onClick={() => { setLoginMode("password"); setError(""); }}
              >
                {t("Email & password")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={loginMode === "token"}
                className={loginMode === "token" ? "btn" : "btn secondary"}
                onClick={() => { setLoginMode("token"); setError(""); }}
              >
                {t("Admin token")}
              </button>
            </div>
          )}
          {tokenLogin?.enabled === false && (
            <p className="muted auth-token-retired">
              {t("Admin token sign-in is retired because an administrator account can sign in. Use your email and password.")}
            </p>
          )}
          {loginMode === "password" ? (
            <>
              <label className="control-field">
                <span className="control-label">{t("Email")}</span>
                <input
                  autoFocus
                  type="email"
                  required
                  value={loginEmail}
                  onChange={(e) => setLoginEmail(e.target.value)}
                  placeholder={t("you@example.com")}
                  autoComplete="username"
                />
              </label>
              <label className="control-field">
                <span className="control-label">{t("Password")}</span>
                <input
                  type="password"
                  required
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  placeholder={t("Your password")}
                  autoComplete="current-password"
                />
              </label>
              <div className="inline" style={{ justifyContent: "flex-end" }}>
                <button
                  className="btn text"
                  type="button"
                  onClick={() => {
                    setResetRequestOpen((open) => !open);
                    setResetRequestNotice("");
                    setError("");
                    if (!resetRequestEmail.trim()) setResetRequestEmail(loginEmail);
                  }}
                >
                  {t("Forgot password?")}
                </button>
              </div>
              {resetRequestOpen && (
                <div className="auth-reset-request">
                  <p className="muted">
                    {t("Enter your email address and we will send a reset link if the account exists.")}
                  </p>
                  <label className="control-field">
                    <span className="control-label">{t("Email")}</span>
                    <input
                      type="email"
                      value={resetRequestEmail}
                      onChange={(e) => setResetRequestEmail(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key !== "Enter") return;
                        e.preventDefault();
                        if (resetRequestEmail.trim()) void requestPasswordReset();
                      }}
                      placeholder={t("you@example.com")}
                      autoComplete="email"
                    />
                  </label>
                  {resetRequestNotice && (
                    <div className="notice" role="status">{resetRequestNotice}</div>
                  )}
                  <button
                    className="btn secondary"
                    type="button"
                    disabled={resetRequestBusy || !resetRequestEmail.trim()}
                    onClick={() => void requestPasswordReset()}
                  >
                    {resetRequestBusy ? t("Sending...") : t("Send reset link")}
                  </button>
                </div>
              )}
            </>
          ) : (
            <label className="control-field">
              <span className="control-label">{t("Admin token")}</span>
              <input
                autoFocus
                type="password"
                value={loginToken}
                onChange={(e) => setLoginToken(e.target.value)}
                placeholder={t("Enter your token")}
                autoComplete="current-password"
              />
            </label>
          )}
          {error && <div className="error auth-error">{error}</div>}
          <button
            className="btn"
            type="submit"
            disabled={loginBusy || (loginMode === "password" ? !loginEmail.trim() || !loginPassword : !loginToken.trim())}
          >
            {loginBusy ? t("Signing in...") : t("Sign in")}
          </button>
          {loginMode === "password" && passkeysSupported && (
            <button
              className="btn secondary"
              type="button"
              disabled={loginBusy}
              onClick={() => void signInWithPasskey()}
            >
              <PasskeyIcon />
              <span>{loginBusy ? t("Waiting for passkey...") : t("Sign in with a passkey")}</span>
            </button>
          )}
          {loginMode === "password" && !passkeysSupported && passkeyLocalhostUrl && (
            <p className="auth-passkey-hint muted">
              {t("Passkeys need the dashboard on localhost or an HTTPS domain.")}{" "}
              <a href={passkeyLocalhostUrl}>{t("Open on localhost")}</a>
            </p>
          )}
        </form>
      </div>
    );
  }

  const pageContext = { accounts, models, refresh: loadBase };
  const customPage = pages.find(page => page.id === tab);
  // Resolve page overrides/addons through own-entry lookups: `tab` can originate
  // from the host `activePage` prop or the URL, so an unvalidated dynamic dispatch
  // could resolve `__proto__`/`constructor` or a non-function value and throw.
  const override = ownEntry<(context: DashboardPageContext) => React.ReactNode>(pageOverrides, tab);
  const pageAddon = ownEntry(pageAddons, tab);
  return (
    <div className="page">
      <div className={`shell app-shell${tab === "models" ? " app-shell-models" : ""}`}>
        <aside className="sidebar">
          <div className="sidebar-brand">
            <img className="brand-mark" src="/assets/brand/multivibe-app-icon.svg" alt="" />
            <div className="brand-copy">
              <strong>MultiVibe</strong><small className="brand-subtitle">{t(brandSubtitle)}</small>
            </div>
          </div>

          {workspaceSelector}
          <button
            ref={mobileNavigationTriggerRef}
            type="button"
            className="mobile-navigation-trigger"
            aria-haspopup="dialog"
            aria-expanded={mobileNavigationOpen}
            aria-controls="mobile-navigation-dialog"
            onClick={() => setMobileNavigationOpen(true)}
          >
            <span className="mobile-navigation-current-icon"><TabIcon tab={tab} /></span>
            <span className="mobile-navigation-current-copy">
              <small>{workspaceLabel(teamWorkspace)}</small>
              <strong>{activeTabItem.label}</strong>
            </span>
            <span className="mobile-navigation-trigger-label">
              {t("Menu")}
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16" /></svg>
            </span>
          </button>

          <div
            className={`sidebar-scroll-area${sidebarScrolling ? " is-scrolling" : ""}`}
            onScroll={revealSidebarScrollbar}
            onPointerEnter={revealSidebarScrollbar}
            onFocusCapture={revealSidebarScrollbar}
          >
            <nav className="sidebar-nav" aria-label={t("Primary navigation")}>
              {(chatUrl || cloudConnected) && <a className="btn workspace-chat-link" href={chatUrl ?? "https://chat.multivibe.cloud"}>{t("Open chat")} →</a>}
              {visibleTabItems.map((item, index) => (
                <React.Fragment key={item.id}>
                {(index === 0 || (canManage && visibleTabItems[index - 1].group !== item.group)) && <span className="sidebar-nav-label">{canManage ? t(item.group) : t("Workspace")}</span>}
                <button
                  type="button"
                  className={tab === item.id ? "nav-tab active" : "nav-tab"}
                  onClick={() => setTab(item.id)}
                  aria-current={tab === item.id ? "page" : undefined}
                  aria-label={`${item.label}: ${item.description}`}
                >
                  <span className="nav-tab-icon"><TabIcon tab={item.id} /></span>
                  <span className="nav-tab-copy">
                    <span className="nav-tab-label">{item.label}</span>

                  </span>
                </button>
                </React.Fragment>
              ))}
            </nav>

            <div className="sidebar-footer">
              {releaseAnnouncementVersion && (
                <ReleaseAnnouncementCard
                  version={releaseAnnouncementVersion}
                  release={releaseDetails}
                  onOpen={openCurrentReleaseNotes}
                  onDismiss={dismissCurrentReleaseAnnouncement}
                />
              )}
              <div className="sidebar-status">
                <span className="status-dot" />
                <span>
                  <strong>{demo ? t("Demo instance") : sanitized ? t("Sanitized view") : t("System online")}</strong>
                  <small>{canManage ? `${accounts.length} ${accounts.length === 1 ? t("account") : t("accounts")} · ` : ""}{models.length} {models.length === 1 ? t("model") : t("models")}</small>
                </span>
              </div>
              <div className="sidebar-preferences">
                <ThemeSwitcher value={themeMode} onChange={setThemeMode} />
                <LanguageSwitcher />
              </div>
              {userMenu}
              <AccountMenu
                user={sessionUser}
                role={sessionRole}
                onOpenAccount={() => setTab("account")}
                onOpenNotifications={() => setTab("notifications")}
                onOpenSecurity={() => setTab("security")}
                onOpenPrivacy={canManage ? () => setTab("privacy") : undefined}
                onLock={capabilities.localAuthentication ? () => void logout() : undefined}
                showGitHub={capabilities.githubPromotion && githubPromotionDismissed}
                githubUrl={GITHUB_REPOSITORY_URL}
              />
            </div>
          </div>
        </aside>

        <dialog
          ref={mobileNavigationRef}
          id="mobile-navigation-dialog"
          className="mobile-navigation-dialog"
          aria-labelledby="mobile-navigation-title"
          onCancel={(event) => {
            event.preventDefault();
            setMobileNavigationOpen(false);
          }}
          onClose={() => {
            setMobileNavigationOpen(false);
            const trigger = mobileNavigationTriggerRef.current;
            if (trigger?.getClientRects().length) trigger.focus();
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              setMobileNavigationOpen(false);
            }
          }}
        >
          <div className="mobile-navigation-drawer">
            <header className="mobile-navigation-header">
              <div className="mobile-navigation-brand">
                <img className="brand-mark" src="/assets/brand/multivibe-app-icon.svg" alt="" />
                <div>
                  <small>MultiVibe</small>
                  <strong id="mobile-navigation-title">{t("Navigate workspace")}</strong>
                </div>
              </div>
              <button
                type="button"
                className="mobile-navigation-close"
                aria-label={t("Close navigation")}
                onClick={() => setMobileNavigationOpen(false)}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
              </button>
            </header>

            <nav className="mobile-navigation-list" aria-label={t("Mobile primary navigation")}>
              {visibleTabItems.map((item, index) => (
                <React.Fragment key={item.id}>
                {(index === 0 || (canManage && visibleTabItems[index - 1].group !== item.group)) && <span className="mobile-navigation-group">{canManage ? t(item.group) : t("Workspace")}</span>}
                <button
                  type="button"
                  className={tab === item.id ? "mobile-navigation-item active" : "mobile-navigation-item"}
                  aria-current={tab === item.id ? "page" : undefined}
                  onClick={() => {
                    setTab(item.id);
                    setMobileNavigationOpen(false);
                  }}
                >
                  <span className="mobile-navigation-item-icon"><TabIcon tab={item.id} /></span>
                  <span className="mobile-navigation-item-copy">
                    <strong>{item.label}</strong>
                    {canManage && <small>{item.description}</small>}
                  </span>
                  {tab === item.id && <span className="mobile-navigation-active-label">{t("Current")}</span>}
                </button>
                </React.Fragment>
              ))}
            </nav>

            <footer className="mobile-navigation-footer">
              {releaseAnnouncementVersion && (
                <ReleaseAnnouncementCard
                  version={releaseAnnouncementVersion}
                  release={releaseDetails}
                  onOpen={openCurrentReleaseNotes}
                  onDismiss={dismissCurrentReleaseAnnouncement}
                />
              )}
              <div className="mobile-navigation-status">
                <span className="status-dot" />
                <span>
                  <strong>{demo ? t("Demo instance") : sanitized ? t("Sanitized view") : t("System online")}</strong>
                  <small>{canManage ? `${accounts.length} ${accounts.length === 1 ? t("account") : t("accounts")} · ` : ""}{models.length} {models.length === 1 ? t("model") : t("models")}</small>
                </span>
              </div>
              <div className="sidebar-preferences">
                <ThemeSwitcher value={themeMode} onChange={setThemeMode} />
                <LanguageSwitcher />
              </div>
              {userMenu}
              <AccountMenu
                user={sessionUser}
                role={sessionRole}
                onOpenAccount={() => { setMobileNavigationOpen(false); setTab("account"); }}
                onOpenNotifications={() => { setMobileNavigationOpen(false); setTab("notifications"); }}
                onOpenSecurity={() => { setMobileNavigationOpen(false); setTab("security"); }}
                onOpenPrivacy={canManage ? () => { setMobileNavigationOpen(false); setTab("privacy"); } : undefined}
                onLock={capabilities.localAuthentication ? () => { setMobileNavigationOpen(false); void logout(); } : undefined}
                showGitHub={capabilities.githubPromotion && githubPromotionDismissed}
                githubUrl={GITHUB_REPOSITORY_URL}
              />
            </footer>
          </div>
        </dialog>

        {releaseModalVersion && authenticated && (
          <ModalPortal><div className="modal-backdrop release-notes-backdrop" role="presentation" onClick={(event) => {
            if (event.target === event.currentTarget) setReleaseModalVersion(null);
          }}>
            <ReleaseNotesModal
              version={releaseModalVersion}
              release={releaseDetails}
              loading={releaseDetailsLoading}
              error={releaseDetailsError}
              fallbackUrl={releaseUrl(releaseModalVersion)}
              onClose={() => setReleaseModalVersion(null)}
            />
          </div></ModalPortal>
        )}

        {githubPromotionOpen && authenticated && canManage && !releaseModalVersion && (
          <ModalPortal><div className="modal-backdrop github-promotion-backdrop" role="presentation" onClick={(event) => {
            if (event.target === event.currentTarget) closeGitHubPromotion();
          }}>
            <section className="modal panel github-promotion-modal" role="dialog" aria-modal="true" aria-labelledby="github-promotion-title">
              <button className="modal-close-button github-promotion-close" type="button" onClick={closeGitHubPromotion} aria-label={t("Close")}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
              </button>
              <div className="github-promotion-icon" aria-hidden="true">★</div>
              <span className="eyebrow">{t("Enjoying MultiVibe?")}</span>
              <h2 id="github-promotion-title">{t("Help the project grow")}</h2>
              <p>{t("If MultiVibe is useful to you, a GitHub star helps more people discover it. Feedback and bug reports are just as valuable.")}</p>
              <div className="github-promotion-actions">
                <a className="btn" href={GITHUB_REPOSITORY_URL} target="_blank" rel="noreferrer" onClick={closeGitHubPromotion}>{t("Star on GitHub")}</a>
                <a className="btn secondary" href={GITHUB_NEW_ISSUE_URL} target="_blank" rel="noreferrer">{t("Submit an issue")}</a>
              </div>
              <button className="github-promotion-later" type="button" onClick={closeGitHubPromotion}>{t("Maybe later")}</button>
            </section>
          </div></ModalPortal>
        )}

        {capabilities.hostOnboarding && shouldShowHostOnboarding({
          baseLoaded,
          completed: hostOnboardingComplete,
          hostApplication,
          sanitized,
        }) && canManage && !providerSetupActive && (
          <HostOnboarding
            accountCount={accounts.length}
            cloudUrl="https://app.multivibe.cloud"
            onComplete={finishHostOnboarding}
            onHarnessesChanged={loadBase}
            onOpenProviderSetup={openOnboardingProviderSetup}
          />
        )}

        <div className="workspace">
          {(chatUrl || cloudConnected) && <a className="btn core-mobile-chat" href={chatUrl ?? "https://chat.multivibe.cloud"}>{t("Open chat")} →</a>}

          {demo && <div className="demo-notice" role="note"><strong>{t("Demo instance")}</strong><span>{t("Fictional data · Read-only · No providers connected")}</span></div>}

          {error && <div className="panel error workspace-error">{error}</div>}

          <main className={`workspace-content workspace-${tab}`}>
        {!["overview", "models", "invoices"].includes(tab) && (
          <h1 className="sr-only">{activeTabItem.label}</h1>
        )}
        {typeof pageAddon?.before === "function" ? pageAddon.before(pageContext) : null}
        {typeof override === "function" ? override(pageContext) : customPage ? customPage.render(pageContext) : <>

        {tab === "overview" && capabilities.teamHome && teamWorkspace.state === "team" && (
          <section className="panel team-workspace-home">
            <span className="eyebrow">{workspaceLabel(teamWorkspace)}</span>
            <h1>{canManage ? t("Your team, in one place") : t("Ready when you are")}</h1>
            <p>{canManage ? t("Manage shared resources in Cloud, or configure this instance using the navigation.") : t("Start a conversation or explore the models available to this machine. Your team manages shared providers and configuration.")}</p>
            <div className="team-workspace-actions">
              {cloudConnected && <a className="btn" href="https://chat.multivibe.cloud">{t("Open chat")} →</a>}
              <button className="btn secondary" onClick={() => setTab("models")}>{t("Browse models")}</button>
              <a className="btn secondary" href="https://app.multivibe.cloud/team">{canManage ? t("Manage team") : t("View my team")}</a>
              {teamWorkspace.role === "billing" && <a className="btn secondary" href="https://app.multivibe.cloud/billing">{t("Team billing")}</a>}
              {teamWorkspace.role === null && <button className="btn secondary" onClick={() => void loadBase().catch(() => setError(t("Could not refresh workspace access.")))}>{t("Retry connection")}</button>}
            </div>
          </section>
        )}

        {tab === "overview" && (canManage || !allowedPages || allowedPages.includes("overview")) && (!capabilities.teamHome || teamWorkspace.state !== "team") && (
          <OverviewTab
            stats={stats}
            usageStats={usageStats}
            traceStats={filteredTraceStats}
            traceStatsLoading={traceStatsLoading}
            traceStatsLoaded={traceStatsLoaded}
            traceRange={traceRange}
            onTraceRangeChange={setTraceRange}
            models={models}
            openModelInDocs={openModelInDocs}
            navigate={(nextTab, nextActivityView) => {
              if (nextActivityView) setActivityView(nextActivityView);
              setTab(nextTab);
            }}
            hostApplication={hostApplication}
            onHarnessesChanged={loadBase}
            canConfigurePricing={canManage && capabilities.host}
            onConfigurePricing={() => { setModelsLandingSection("pricing"); setTab("models"); }}
            member={isMember}
            apiKeyCount={proxyApiKeys.length}
            baseLoading={!baseLoaded}
          />
        )}

        {tab === "models" && <ModelsTab canConfigure={canManage || (!capabilities.host && allowedPages?.includes("models") === true)} member={isMember} initialSection={modelsLandingSection} models={models} accounts={accounts}
          allowedModels={isMember ? sessionUser?.allowedModels : undefined}
          onDetails={!capabilities.host && onNavigate ? model => onNavigate("models", { model }) : undefined}
          cloudConnected={cloudConnected} onUse={canManage || isMember || (!capabilities.host && allowedPages?.includes("docs") === true) ? openModelInDocs : () => { if (cloudConnected) window.location.assign("https://chat.multivibe.cloud"); }}
          onConnectCloud={connectMultivibeCloud} onConfigure={(route) => {
            if (route.accessSource === "team" && onNavigate) { onNavigate("team"); return; }
            if (route.source === "cloud") {
              if (onNavigate) { onNavigate("models", { model: route.modelId }); return; }
              window.location.assign(`https://app.multivibe.cloud/models/${encodeURIComponent(route.modelId)}`);
              return;
            }
            setModelSetupTarget(route);
            setProviderSetupRequest(value => value + 1);
            setTab("accounts");
          }} />}

        {tab === "pricing" && <PricingTab
          canManage={canManage}
          canConfigurePrices={canManage && capabilities.host}
          currentPlanName={sessionUser?.plan?.name}
          onManagePlans={() => setTab("users")}
          onConfigurePrices={() => setTab("models")}
        />}


        {tab === "invoices" && <InvoicesTab sanitized={sanitized} overview={invoiceData} loading={invoicesLoading} error={invoicesError} onRefresh={() => setInvoiceRefresh(value => value + 1)} purchases={isMember ? memberPurchases : undefined} onOpenCredit={isMember ? () => setTab("billing") : undefined} />}

        {tab === "accounts" && (
          <AccountsTab
            traceStats={filteredTraceStats}
            accounts={accounts}
            member={isMember}
            models={models}
            multivibeCloud={multivibeCloud}
            usageCacheTtlMs={usageCacheTtlMs}
            settings={settings}
            sanitized={sanitized}
            patch={patch}
            del={del}
            unblock={unblock}
            refreshUsage={refreshUsage}
            consumeRateLimitResetCredit={consumeRateLimitResetCredit}
            scheduleRateLimitResetCredit={scheduleRateLimitResetCredit}
            cancelScheduledRateLimitResetCredit={
              cancelScheduledRateLimitResetCredit
            }
            createAccount={createAccount}
            importGrokAuth={importGrokAuth}
            patchSettings={patchSettings}
            onConnectCloud={connectMultivibeCloud}
            onDisconnectCloud={disconnectMultivibeCloud}
            startOAuth={startOAuth}
            pollDeviceOAuth={pollDeviceOAuth}
            completeOAuth={completeOAuth}
            oauthRedirectUri={oauthRedirectUri}
            onRefreshModels={refreshProviderModels}
            onRefreshAccounts={loadBase}
            providerSetupRequest={providerSetupRequest}
            modelSetupTarget={modelSetupTarget}
            onModelSetupConsumed={() => { setModelSetupTarget(undefined); setProviderSetupRequest(0); }}
            onboardingProviderSetup={providerSetupActive}
            onProviderSetupClosed={() => setProviderSetupActive(false)}
            onSkipOnboarding={finishHostOnboarding}
          />
        )}

        {tab === "aliases" && (
          <AliasesTab
            aliases={aliases}
            models={models}
            settings={settings}
            member={isMember}
            saveAlias={saveAlias}
            patchAlias={patchAlias}
            deleteAlias={deleteAlias}
            patchSettings={patchSettings}
            simulateAlias={simulateAlias}
            loadCapacity={loadCapacity}
          />
        )}

        {tab === "api-keys" && (
          <ApiKeysTab
            extensions={apiKeyExtensions}
            apiKeys={proxyApiKeys}
            policies={applicationPolicies}
            cloudflareAccess={cloudflareAccess}
            createApiKey={createProxyApiKey}
            deleteApiKey={deleteProxyApiKey}
            setApplicationWeight={setApplicationWeight}
            createWebhook={createApplicationWebhook}
            deleteWebhook={deleteApplicationWebhook}
            onHarnessesChanged={loadBase}
          />
        )}

        {tab === "billing" && (
          <>
            <BillingTab api={api} />
            <PricingTab
              canManage={false}
              canConfigurePrices={false}
              currentPlanName={sessionUser?.plan?.name}
              onManagePlans={() => setTab("users")}
              onConfigurePrices={() => setTab("models")}
              showPlans={false}
            />
          </>
        )}

        {ACCOUNT_PAGE_IDS.includes(tab) && (
          <AccountTab
            page={tab as "account" | "notifications" | "security" | "privacy"}
            api={api}
            user={sessionUser}
            role={sessionRole}
            demo={demo}
            tokenSession={!sessionUser}
            onUser={setSessionUser}
            onOpenUsers={() => setTab("users")}
            passkeysSupported={passkeysSupported}
            passkeyLocalhostUrl={passkeyLocalhostUrl}
            settings={settings}
            patchSettings={patchSettings}
          />
        )}

        {tab === "users" && canManage && (
          <UsersTab api={api} onSession={refreshIdentity} onViewAnalytics={openUserAnalytics} />
        )}
        {tab === "payments" && canManage && <PaymentsPanel api={api} />}
        {tab === "email" && canManage && <EmailTab api={api} />}

        {tab === "tracing" && (
          <TracingTab
            request={api}
            canViewQueue={sessionRole === "admin"}
            traceStatsLoading={traceStatsLoading}
            accounts={accounts}
            traceStats={filteredTraceStats}
            tokensTimeseries={tokensTimeseries}
            modelChartData={modelChartData}
            modelCostChartData={modelCostChartData}
            tracePagination={tracePagination}
            gotoTracePage={gotoTracePage}
            traceRange={traceRange}
            setTraceRange={setTraceRange}
            exportTracesZip={exportTracesZip}
            traceExportInProgress={traceExportInProgress}
            traces={traces}
            projectUsageStats={projectUsageStats}
            apiKeys={proxyApiKeys}
            apiKeyFilter={traceApiKeyFilter}
            setApiKeyFilter={(value) => {
              setTraceApiKeyFilter(value);
              traceRequestEpochRef.current += 1;
              sessionStatsLoadedRef.current = null;
            }}
            users={dashboardUsers}
            userFilter={traceUserFilter}
            setUserFilter={(value) => {
              setTraceUserFilter(value);
              traceRequestEpochRef.current += 1;
              sessionStatsLoadedRef.current = null;
            }}
            showUserFilter={sessionRole === "admin"}
            sessionStats={sessionStats}
            sessionStatsLoading={sessionStatsLoading}
            expandedSessionKey={expandedSessionKey}
            sessionTurns={sessionTurns}
            sessionTurnsLoading={sessionTurnsLoading}
            sessionTurnsTotal={sessionTurnsTotal}
            sessionTurnsOffset={sessionTurnsOffset}
            loadSessionTurnsPage={(offset) => { if (expandedSessionKey) loadSessionTurns(expandedSessionKey, offset); }}
            toggleSession={toggleSession}
            expandedTraceId={expandedTraceId}
            expandedTrace={expandedTrace}
            expandedTraceLoading={expandedTraceLoading}
            toggleExpandedTrace={toggleExpandedTrace}
            sanitized={sanitized}
            activeView={activityView}
            onActiveViewChange={setActivityView}
            carbonPane={
              canManage && capabilities.host ? (
                <CarbonTab api={api} onNavigate={(nextTab) => setTab(nextTab)} />
              ) : undefined
            }
          />
        )}

        {tab === "plugins" && (
          <PluginsTab modules={modules} marketplace={marketplaceModules} reload={loadBase} />
        )}

        {tab === "updates" && <UpdatesTab />}

        {tab === "docs" && (
          <DocsTab
            models={models}
            initialEndpointId={docsLink.endpointId}
            initialModel={docsLink.model}
            member={isMember}
            onOpenApiKeys={() => setTab("api-keys")}
          />
        )}
        </>}
        {typeof pageAddon?.after === "function" ? pageAddon.after(pageContext) : null}
          </main>
        </div>
      </div>
    </div>
  );
}
