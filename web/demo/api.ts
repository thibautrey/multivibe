import { configuredInvoiceProviders } from "../../src/provider-invoices";
import { sdkProviderCatalog } from "../../src/ai-sdk/catalog";
import { buildTraceStats } from "../../src/traces";
import { aggregateModuleAnalytics, moduleAnalyticsDescriptors } from "../../src/module-analytics";
import { headroomPluginManifest } from "../../src/headroom-plugin";
import { aggregateProjectUsage } from "../../src/project-usage";
import { aggregateSessionUsage, sessionTurnsFor } from "../../src/session-usage";
import { createDemoFixtures } from "./fixtures";
import { getCatalogModelPricing } from "../../src/model-pricing";
import { carbonCountryName } from "../../packages/ui/src/domain/carbon";

export const DEMO_READ_ONLY = "Demo instance is read-only. Provider connections, configuration changes, exports, and inference are unavailable.";


/** Grid intensities of the demo carbon tab, in gCO₂e/kWh. */
const DEMO_GRID_INTENSITY: Record<string, number> = {
  fr: 56, se: 24, no: 30, at: 92, be: 138, dk: 141, es: 158, pt: 172, it: 224, nl: 246, de: 331, pl: 662,
};

/** Plausible production mixes (MWh) so the demo shows the sources behind each intensity. */
const DEMO_GRID_MIX: Record<string, Record<string, number>> = {
  fr: { nuclear: 41_000, hydro_water_reservoir: 6_200, wind_onshore: 3_100, solar: 900, fossil_gas: 700 },
  se: { nuclear: 6_800, hydro_water_reservoir: 9_400, wind_onshore: 4_100, biomass: 900 },
  no: { hydro_water_reservoir: 14_500, wind_onshore: 1_200, fossil_gas: 200 },
  at: { hydro_water_reservoir: 6_900, wind_onshore: 2_400, solar: 600, fossil_gas: 900 },
  be: { nuclear: 4_600, wind_onshore: 1_900, solar: 700, fossil_gas: 1_600 },
  dk: { wind_onshore: 3_400, wind_offshore: 1_800, biomass: 1_100, fossil_gas: 500 },
  es: { wind_onshore: 8_100, solar: 4_600, nuclear: 4_100, hydro_water_reservoir: 2_600, fossil_gas: 1_900 },
  pt: { wind_onshore: 2_700, hydro_water_reservoir: 1_800, solar: 900, fossil_gas: 1_100 },
  it: { solar: 3_100, fossil_gas: 8_600, hydro_water_reservoir: 2_400, wind_onshore: 1_700 },
  nl: { wind_offshore: 2_200, fossil_gas: 5_400, solar: 1_100, biomass: 700 },
  de: { wind_onshore: 14_000, solar: 3_200, biomass: 2_900, fossil_hard_coal: 6_100, fossil_gas: 3_800 },
  pl: { fossil_hard_coal: 14_200, wind_onshore: 2_600, solar: 900, fossil_gas: 1_400 },
};

/** The provider estimates the server ships, kept short for the demo picker. */
const DEMO_CARBON_BENCHMARKS = [
  { id: "openai", label: "OpenAI", wh: { low: 0.4, central: 1, high: 3.5 }, gramsLocation: { low: 0.13, central: 0.46, high: 1.75 }, gramsMarket: 0.46, confidence: "medium", modelPrefixes: ["gpt", "o3", "codex"] },
  { id: "anthropic", label: "Anthropic", wh: { low: 0.8, central: 1.8, high: 5 }, gramsLocation: { low: 0.23, central: 0.68, high: 2.5 }, gramsMarket: null, confidence: "low", modelPrefixes: ["claude"] },
  { id: "google", label: "Google", wh: { low: 0.3, central: 0.7, high: 2 }, gramsLocation: { low: 0.06, central: 0.25, high: 0.9 }, gramsMarket: 0.09, confidence: "medium", modelPrefixes: ["gemini", "gemma"] },
];

function demoCarbon(now: number, demoAccounts: Array<{ id: string; provider?: string; email?: string }>) {
  const dayKey = (offset: number) => new Date(now - offset * 86_400_000).toISOString().slice(0, 10);
  const latest = dayKey(1);
  const countries = Object.entries(DEMO_GRID_INTENSITY)
    .map(([code, gramsPerKwh]) => ({
      code,
      name: carbonCountryName(code),
      date: latest,
      gramsPerKwh,
      generationMwh: Object.values(DEMO_GRID_MIX[code] ?? {}).reduce((sum, mwh) => sum + mwh, 0),
      mixMwh: DEMO_GRID_MIX[code] ?? {},
    }))
    .sort((left, right) => left.gramsPerKwh - right.gramsPerKwh);
  const runtimes = [
    { accountId: "demo-gpu-lab", provider: "openai-compatible", email: "rig@example.com", country: "fr", countryName: "France", basis: "daily-energy" as const, energyKwhPerDay: 9, whPerThousandTokens: null, host: "192.168.250.149" },
    { accountId: "demo-gpu-office", provider: "openai-compatible", email: "office@example.com", country: "de", countryName: "Germany", basis: "daily-energy" as const, energyKwhPerDay: 3.5, whPerThousandTokens: null, host: "10.0.0.24" },
    { accountId: "demo-gpu-measured", provider: "openai-compatible", email: "cluster@example.com", country: "se", countryName: "Sweden", basis: "tokens" as const, energyKwhPerDay: null, whPerThousandTokens: 1.03, host: "spark-1.lan" },
  ];
  const days = [6, 5, 4, 3, 2, 1, 0].map((offset) => {
    const date = dayKey(offset);
    const accounts = runtimes.map((runtime, index) => {
      const gramsPerKwh = DEMO_GRID_INTENSITY[runtime.country];
      const generatedTokens = Math.round(120_000 - offset * 8_000 + index * 12_000);
      const tokens = generatedTokens + Math.round(1_680_000 - offset * 112_000 + index * 228_000);
      const energyKwh = runtime.basis === "tokens"
        ? (tokens / 1000) * (runtime.whPerThousandTokens ?? 0) / 1000
        : runtime.energyKwhPerDay;
      const co2Grams = energyKwh * gramsPerKwh;
      return {
        accountId: runtime.accountId,
        country: runtime.country,
        countryName: runtime.countryName,
        basis: runtime.basis,
        whPerThousandTokens: runtime.whPerThousandTokens,
        energyKwh,
        gramsPerKwh,
        intensityDate: latest,
        intensityEstimated: offset === 0,
        co2Grams,
        tokens,
        generatedTokens,
        gramsPerMillionTokens: (co2Grams / generatedTokens) * 1_000_000,
        source: offset === 0 ? "snapshot" : "rollup",
      };
    });
    const co2Grams = accounts.reduce((sum, entry) => sum + entry.co2Grams, 0);
    const tokens = accounts.reduce((sum, entry) => sum + (entry.tokens ?? 0), 0);
    const generatedTokens = accounts.reduce((sum, entry) => sum + entry.generatedTokens, 0);
    const energyKwh = accounts.reduce((sum, entry) => sum + entry.energyKwh, 0);
    return { date, co2Grams, energyKwh, tokens, generatedTokens, gramsPerMillionTokens: (co2Grams / generatedTokens) * 1_000_000, accounts };
  });
  const co2Grams = days.reduce((sum, day) => sum + day.co2Grams, 0);
  const tokens = days.reduce((sum, day) => sum + day.tokens, 0);
  const generatedTotal = days.reduce((sum, day) => sum + day.generatedTokens, 0);
  return {
    summary: {
      ok: true,
      methodology: "production-mix-lifecycle-factors-v1",
      from: days[0].date,
      to: days[days.length - 1].date,
      days,
      totals: { co2Grams, energyKwh: days.reduce((sum, day) => sum + day.energyKwh, 0), tokens, allTokens: tokens * 3, generatedTokens: generatedTotal, gramsPerMillionTokens: (co2Grams / generatedTotal) * 1_000_000 },
      runtimes,
      unconfigured: [
        ...demoAccounts.map((account) => ({
          accountId: account.id,
          provider: account.provider,
          email: account.email,
          reason: "cloud-provider",
        })),
        // A local runtime that shares a priced machine, and one that still needs
        // its own figure: both belong to the table, not to a dead empty state.
        {
          accountId: "demo-gpu-lab-router",
          provider: "openai-compatible",
          email: "router@example.com",
          reason: "missing-energy",
          host: "192.168.250.149",
          country: "fr",
          tokens: 2_400_000,
          machineAccountId: "demo-gpu-lab",
          machineLabel: "rig@example.com",
        },
        {
          accountId: "demo-gpu-nas",
          provider: "openai-compatible",
          email: "nas@example.com",
          reason: "missing-energy",
          host: "nas.lan",
          country: null,
          tokens: 640_000,
        },
      ],
      snapshots: { latestDate: latest, missingIntensity: [] },
      status: { countries: countries.length, days: 30, latestDate: latest, refreshing: false },
    },
    countries: { ok: true, methodology: "production-mix-lifecycle-factors-v1", countries },
    comparisons: {
      ok: true,
      comparisons: {
        profiles: [
          { id: "openai-us", label: "OpenAI GPT-5.5 (US grid)", country: "uk", whPerThousandTokens: 1.2 },
          {
            id: "openai-central",
            label: "OpenAI · central",
            gramsPerThousandTokens: 0.46,
            gramsBasis: "location",
            whPerThousandTokens: 1,
            benchmarkId: "openai",
            confidence: "medium",
          },
        ],
        models: { "gpt-5.4": "openai-us", "gpt-5.3-codex": "openai-central" },
        benchmarks: DEMO_CARBON_BENCHMARKS,
      },
      availableModels: ["gpt-5.4", "gpt-5.3-codex", "claude-sonnet-5", "gemini-3-pro", "mistral-small-latest"],
      countries: [],
    },
    status: { ok: true, status: { countries: countries.length, days: 30, latestDate: latest, refreshing: false } },
  };
}

export function createDemoApi(now = Date.now(), workspace: "personal" | "owner" | "admin" | "member" | "billing" = "personal", hostApplication = false) {
  const fixtures = createDemoFixtures(now);
  const carbon = demoCarbon(now, fixtures.accounts);
  const json = (body: unknown, status = 200) => ({ status, body });
  // Paid marketplace purchase made by the demo member, with the Stripe-hosted
  // document the broker resolves when the payment settles.
  const demoMemberPayments = [
    {
      paymentId: "pay_demo_1", sessionId: "cs_demo_1", userRef: "demo-user-member",
      kind: "topup", status: "paid", amountCents: 2000, feeCents: 100, netCents: 1900,
      currency: "EUR", creditUsd: 22, createdAt: now - 20 * 86_400_000, paidAt: now - 20 * 86_400_000,
      invoiceUrl: "https://invoice.stripe.com/demo/in_demo_1",
      invoicePdf: "https://invoice.stripe.com/demo/in_demo_1.pdf",
    },
  ];
  return (method: string, input: string) => {
    const url = new URL(input, "http://demo.invalid");
    const path = url.pathname;
    // These POSTs normally run automatically. In the demo they only return fixtures.
    if (method === "POST" && path === "/admin/usage/refresh-stale") return json({ accounts: fixtures.accounts });
    // The carbon sweep is harmless to simulate: the demo never calls the network.
    if (method === "POST" && path === "/admin/carbon/refresh") {
      return json({ ok: true, started: false, refreshing: false, methodology: "production-mix-lifecycle-factors-v1" }, 202);
    }
    if (method !== "GET" && method !== "HEAD") return json({ error: DEMO_READ_ONLY }, 403);
    if (path === "/admin/billing" || path === "/admin/billing/return") {
      if (workspace !== "member") return json({ error: "forbidden" }, 403);
      return json({
        enabled: true,
        connected: true,
        currency: "EUR",
        walletUsd: 12.5,
        remainingCreditUsd: 14.32,
        packs: [
          { id: "pack_5", label: "5 € — 5 USD", amountCents: 500, currency: "EUR", creditUsd: 5 },
          { id: "pack_20", label: "20 € — 22 USD", amountCents: 2000, currency: "EUR", creditUsd: 20, bonusUsd: 2 },
        ],
        plans: [
          { id: "plus", name: "Plus", priceUsd: 9, amountCents: 900, imageUrl: "/model-publishers/nousresearch.png", fiveHour: { creditUsd: 3 }, week: { creditUsd: 15 } },
          { id: "pro", name: "Pro", priceUsd: 19, amountCents: 1900, fiveHour: { creditUsd: 6 }, week: { creditUsd: 30 } },
          { id: "max", name: "Max", priceUsd: 39, amountCents: 3900, fiveHour: { creditUsd: 12 }, week: { creditUsd: 60 } },
        ],
        subscription: null,
        payments: demoMemberPayments,
        connect: { status: "active", chargesEnabled: true, payoutsEnabled: true, requirementsDue: [] },
        paymentMethod: { saved: false },
      });
    }
    if (path === "/admin/billing/history") {
      if (workspace !== "member") return json({ error: "forbidden" }, 403);
      return json({ payments: demoMemberPayments });
    }
    if (path === "/admin/payments") {
      if (workspace === "member") return json({ error: "forbidden" }, 403);
      const demoPayment = demoMemberPayments[0];
      return json({
        settings: {
          enabled: true,
          brokerUrl: "https://marketplace.multivibe.cloud",
          instanceId: "ins_demo",
          commissionBps: 500,
          chargeMode: "direct",
          currency: "EUR",
          packs: [
            { id: "pack_5", label: "5 € — 5 USD", amountCents: 500, currency: "EUR", creditUsd: 5 },
            { id: "pack_20", label: "20 € — 22 USD", amountCents: 2000, currency: "EUR", creditUsd: 20, bonusUsd: 2 },
          ],
          lastEventCursor: 4,
          lastSyncAt: now - 120_000,
          connect: {
            status: "active", chargesEnabled: true, payoutsEnabled: true,
            requirementsDue: [], accountId: "acct_demo",
          },
          brokerConfigured: true,
          secretConfigured: true,
        },
        earnings: {
          currency: "EUR", grossCents: 2000, feeCents: 100, netCents: 1900,
          refundedCents: 0, paidCount: 1, payments: [demoPayment], refunds: [],
        },
        payments: [demoPayment],
      });
    }
    if (path === "/admin/invoices" && workspace === "member") return json({ error: "Billing access is unavailable for this workspace." }, 403);
    if (path === "/admin/users" && workspace === "member") return json({ error: "forbidden" }, 403);
    if (path === "/admin/notifications" && workspace === "member") return json({ error: "forbidden" }, 403);
    const accountModels = path.match(/^\/admin\/accounts\/([^/]+)\/models$/);
    if (accountModels) {
      const account = fixtures.accounts.find((entry: { id?: string }) => entry.id === decodeURIComponent(accountModels[1]));
      if (!account || account.provider !== "ai-sdk") return json({ error: "Provider account unavailable" }, 404);
      const provider = sdkProviderCatalog().providers.find((entry) => entry.id === account.sdkProvider);
      const selection: string[] = account.sdkModels ?? [];
      return json({
        object: "list",
        provider: account.sdkProvider ?? null,
        selection,
        discovered: false,
        live: null,
        catalog: null,
        data: (selection.length ? selection : (provider?.models ?? []).map((model) => model.id)).map((id: string) => ({
          id: `${account.sdkProvider}/${id}`,
          name: id,
          input_modalities: ["text"],
          output_modalities: ["text"],
        })),
      });
    }
    const reads: Record<string, unknown> = {
      "/admin/carbon/summary": carbon.summary,
      "/admin/carbon/countries": carbon.countries,
      "/admin/carbon/status": carbon.status,
      "/admin/carbon/comparisons": carbon.comparisons,
      "/admin/team/workspace": {state: workspace === "personal" ? "personal" : "team", role: workspace === "personal" ? null : workspace},
      "/admin/session": { authenticated: true },
      "/admin/me": workspace === "member"
        ? { role: "member", via: "session", user: fixtures.users[1] }
        : { role: "admin", via: "token", adminToken: true },
      "/admin/users": { users: fixtures.users },
      "/admin/provider-catalog": sdkProviderCatalog(),
      "/admin/accounts": {
        // The server scopes accounts to their owner, so a member never sees the
        // host provider pool in the dashboard or the overview metrics.
        accounts: workspace === "member"
          ? fixtures.accounts.filter((account) => account.ownerId === fixtures.users[1]?.id)
          : fixtures.accounts,
      },
      "/admin/invoices": { providers: workspace === "member" ? [] : configuredInvoiceProviders(fixtures.accounts), cloudUnavailable: false },
      "/admin/cloud/models": { models: [{ id: "hf:demo/cloud-model", name: "Demo Cloud model", aliases: [], availability: "unknown", network: false }] },
      "/admin/cloud/accessible-models": { status: "available", modelIds: ["hf:demo/cloud-model"], checkedAt: new Date(now).toISOString() },
      "/admin/cloud": { status: "disconnected", topupUrl: "https://app.multivibe.cloud/billing" },
      "/admin/config": { hostApplication, usageCacheTtlMs: 86400000, oauthRedirectUri: "http://localhost:4173/auth/callback", cloudflareAccess: { provisioningEnabled: false, configured: false, applications: [] } },
      "/v1/models": { object: "list", data: fixtures.models },
      // The dashboard adapter maps `/v1/models` to its admin path.
      "/admin/dashboard/models": { object: "list", data: fixtures.models },
      "/admin/model-aliases": { modelAliases: fixtures.aliases },
      "/admin/model-billing": {
        billing: {
          "gpt-5.4": {
            inputPer1M: 3,
            outputPer1M: 18,
            cachedInputPer1M: 0.3,
            offPeak: { inputPer1M: 1.5, outputPer1M: 9, cachedInputPer1M: 0.15 },
          },
        },
        schedule: {
          enabled: true,
          timezone: "Europe/Paris",
          days: {
            mon: [{ start: "22:00", end: "06:00" }],
            tue: [{ start: "22:00", end: "06:00" }],
            wed: [{ start: "22:00", end: "06:00" }],
            thu: [{ start: "22:00", end: "06:00" }],
            fri: [{ start: "22:00", end: "06:00" }],
            sat: [{ start: "00:00", end: "23:59" }],
            sun: [{ start: "00:00", end: "23:59" }],
          },
        },
      },
      "/admin/pricing": {
        offPeakActive: true,
        plans: [
          { id: "starter", name: "Starter", priceUsd: 0, fiveHour: { maxRequests: 40, creditUsd: 1 }, week: { maxRequests: 250, creditUsd: 5 } },
          { id: "pro", name: "Pro", priceUsd: 19, fiveHour: { maxRequests: 150, creditUsd: 4 }, week: { maxRequests: 1200, creditUsd: 30 } },
          { id: "studio", name: "Studio", priceUsd: 49, week: { maxTokens: 8_000_000, creditUsd: 90 } },
        ],
        modelBilling: {
          "gpt-5.4": { inputPer1M: 3, cachedInputPer1M: 0.3, outputPer1M: 18, offPeak: { inputPer1M: 1.5, cachedInputPer1M: 0.15, outputPer1M: 9 } },
          "gpt-5.3-codex": { inputPer1M: 1.25, cachedInputPer1M: 0.125, outputPer1M: 10 },
          "mistral-small-latest": { inputPer1M: 0.2, outputPer1M: 0.6 },
        },
      },
      "/admin/settings": { settings: { anonymousUsageSharingEnabled: false, locale: "fr", defaultPassthroughAccountId: fixtures.accounts[0].id } },
      // Email delivery is read-only in the demo: the read-only guard rejects the
      // PUT and the Google consent flow before they reach a transport.
      "/admin/notifications": {
        notifications: {
          version: 1,
          provider: "smtp",
          enabled: false,
          from: "MultiVibe <no-reply@multivibe.cloud>",
          gmail: { clientId: "demo.apps.googleusercontent.com", hasClientSecret: true, hasRefreshToken: false },
          pendingGoogle: false,
          language: { current: "fr", available: ["en", "fr"] },
          redirectUri: "http://localhost:4173/admin/notifications/google/callback",
          effective: { kind: "smtp", ready: false },
          smtp: {
            configured: false,
            enabled: false,
            port: 587,
            secure: false,
            from: "MultiVibe <no-reply@multivibe.cloud>",
            hasUser: false,
            hasPassword: false,
          },
        },
      },
      "/admin/proxy-api-keys": { proxyApiKeys: fixtures.apiKeys },
      "/admin/application-policies": { applicationPolicies: fixtures.apiKeys.map((key) => ({ application: key.application, fairnessWeight: key.application === "Documentation bot" ? 1 : 3, webhooks: [] })) },
      "/admin/modules": { modules: fixtures.modules, marketplace: fixtures.modules.map((module) => ({ ...module, submittedAt: new Date(now).toISOString() })) },
      "/admin/host-harnesses": { hostApplication, harnesses: hostApplication ? [
        { id: "openai-codex", name: "Codex", category: "cli", detected: true, detectedBy: ["command:codex"], configured: true, managed: true, drifted: false, canInstall: true, repairable: false, canUninstall: true, projectTracking: "not-installed" },
        { id: "claude-code", name: "Claude Code", category: "cli", detected: true, detectedBy: ["command:claude"], configured: false, managed: false, drifted: false, canInstall: true, repairable: false, canUninstall: false },
        { id: "opencode", name: "OpenCode", category: "cli", detected: true, detectedBy: ["command:opencode"], configured: true, managed: true, drifted: true, canInstall: true, repairable: true, canUninstall: true },
      ] : [] },
      "/admin/quota-reset-forecast": { forecast: { score: 18, state: "low", horizonHours: 24 } },
      "/health": { status: "ok", demo: true },
    };
    if (path === "/admin/model-billing/suggestion") {
      const requested = (url.searchParams.get("model") ?? "").trim();
      if (!requested) return json({ error: "invalid_model" }, 400);
      let current = requested;
      let viaAlias = false;
      const visited = new Set<string>();
      for (let hop = 0; hop < 3; hop += 1) {
        if (visited.has(current)) break;
        const alias = fixtures.aliases.find((entry) => entry.id === current);
        if (!alias) break;
        visited.add(alias.id);
        let target: string | undefined;
        for (const rule of alias.rules ?? []) {
          if (rule.enabled === false) continue;
          const candidate = (rule.candidates ?? []).find((entry) => entry.model?.trim());
          if (candidate) { target = candidate.model.trim(); break; }
        }
        if (!target) break;
        viaAlias = true;
        current = target;
      }
      const pricing = getCatalogModelPricing(current);
      return json({
        model: requested,
        resolvedModel: current,
        viaAlias,
        source: pricing ? "catalog" : null,
        pricing: pricing
          ? {
              inputPer1M: pricing.inputPer1M,
              outputPer1M: pricing.outputPer1M,
              ...(pricing.cachedInputPer1M !== undefined ? { cachedInputPer1M: pricing.cachedInputPer1M } : {}),
            }
          : null,
      });
    }
    if (hostApplication && path === "/admin/host-update") return json({
      schema_version: "multivibe-host-updater-state-v1", mode: "notify", channel: "stable", current_version: "0.2.0-demo", status: "current",
      last_checked_at: new Date(now).toISOString(), next_check_at: new Date(now + 3600000).toISOString(), available_version: null,
      available_critical: false, rollout_eligible: false, downloaded: false, download_requested: false, install_requested: false,
      last_installed_at: null, last_error_code: null, last_error: null, container_managed: false,
    });
    if (workspace === "member") {
      // The edge rejects operator-only billing changes and hides models the
      // member is not allowed to call, so the demo mirrors both.
      if (path === "/admin/model-billing" || path.startsWith("/admin/model-billing/")) {
        return json({ error: "forbidden" }, 403);
      }
      if (path === "/admin/model-aliases") {
        // Member policies stay private; host aliases granted through the model
        // configuration surface as models instead.
        const memberId = fixtures.users[1]?.id;
        return json({ modelAliases: fixtures.aliases.filter((alias) => alias.ownerId === memberId) });
      }
      if (path === "/v1/models" || path === "/admin/dashboard/models") {
        const allowed = (fixtures.users[1]?.allowedModels ?? []).map((id) => id.replace(/^[^/]+\//, "").toLowerCase());
        const own = fixtures.aliases
          .filter((alias) => alias.ownerId === fixtures.users[1]?.id)
          .map((alias) => alias.id.toLowerCase());
        const data = fixtures.models.filter((model) => {
          const key = model.id.replace(/^[^/]+\//, "").toLowerCase();
          return own.includes(key) || !allowed.length || allowed.includes(key);
        });
        return json({ object: "list", data });
      }
    }
    if (workspace !== "member" && (path === "/v1/models" || path === "/admin/dashboard/models")) {
      // Member-owned policies are private models, never part of the host catalog.
      const memberOwned = new Set(
        fixtures.aliases.filter((alias) => alias.ownerId).map((alias) => alias.id),
      );
      return json({ object: "list", data: fixtures.models.filter((model) => !memberOwned.has(model.id)) });
    }
    if (Object.hasOwn(reads, path)) return json(reads[path]);
    if (path === "/admin/traces/export.zip") return json({ error: DEMO_READ_ONLY }, 403);
    if (path.startsWith("/admin/traces/")) {
      const trace = fixtures.traces.find((trace) => trace.id === decodeURIComponent(path.slice("/admin/traces/".length)));
      return trace ? json({ trace: { ...trace, hasRequestBody: true } }) : json({ error: "Unknown demo trace" }, 404);
    }
    if (["/admin/traces", "/admin/stats/traces", "/admin/stats/usage"].includes(path)) {
      const since = Number(url.searchParams.get("sinceMs") ?? "0");
      const until = Number(url.searchParams.get("untilMs") ?? now);
      const selected = fixtures.traces.filter((trace) => trace.at >= since && trace.at <= until);
      if (path === "/admin/stats/traces") {
        const stats = buildTraceStats(selected);
        stats.moduleAnalytics = aggregateModuleAnalytics(selected, moduleAnalyticsDescriptors([
          { id: headroomPluginManifest.id, manifest: headroomPluginManifest },
        ]));
        return json({ stats });
      }
      if (path === "/admin/stats/usage") return json({ byProject: aggregateProjectUsage(selected.filter((trace) => trace.traceKind === "client-request")) });
      const positiveInt = (value: string | null, fallback: number) => value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
      const pageSize = Math.min(100, positiveInt(url.searchParams.get("pageSize"), 100));
      const totalPages = Math.max(1, Math.ceil(selected.length / pageSize));
      const page = Math.min(totalPages, positiveInt(url.searchParams.get("page"), 1));
      return json({
        traces: selected.slice((page - 1) * pageSize, page * pageSize).map(({ requestBody, ...trace }) => ({ ...trace, hasRequestBody: Boolean(requestBody) })),
        pagination: { page, pageSize, total: selected.length, totalPages, hasPrev: page > 1, hasNext: page < totalPages },
      });
    }
    if (path === "/admin/stats/sessions" || path.startsWith("/admin/stats/sessions/")) {
      const since = Number(url.searchParams.get("sinceMs") ?? "0");
      const until = Number(url.searchParams.get("untilMs") ?? now);
      const selected = fixtures.traces.filter((trace) => trace.at >= since && trace.at <= until);
      if (path === "/admin/stats/sessions") {
        const { summary, sessions } = aggregateSessionUsage(selected);
        return json({
          ok: true,
          coverage: { totalAttempts: summary.totalAttempts, identifiedAttempts: summary.attempts, ratio: summary.coverage },
          summary,
          total: sessions.length,
          sessions: sessions.slice(0, 100),
        });
      }
      const suffix = path.slice("/admin/stats/sessions/".length);
      const key = decodeURIComponent(suffix.endsWith("/turns") ? suffix.slice(0, -"/turns".length) : suffix);
      const turns = sessionTurnsFor(selected, key);
      return turns.length ? json({ ok: true, sessionKey: key, turns }) : json({ error: "not found" }, 404);
    }
    return json({ error: "This endpoint is not available in the demo instance." }, 404);
  };
}
