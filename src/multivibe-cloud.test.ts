import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { AccountStore, OAuthStateStore } from "./store.js";
import { MultivibeCloudService } from "./multivibe-cloud.js";
import type { ManagedEnrollmentIdentity } from "./managed-team-enrollment.js";
import type { Account, OAuthFlowState, StoreSettings } from "./types.js";

const projectId = "00000000-0000-4000-8000-000000000001";

function fakeStores(initial: {
  settings?: StoreSettings;
  accounts?: Account[];
} = {}) {
  let settings = { ...(initial.settings ?? {}) };
  let accounts = [...(initial.accounts ?? [])];
  const states = new Map<string, OAuthFlowState>();
  const settingsPatches: Partial<StoreSettings>[] = [];
  const store = {
    async getSettings() { return settings; },
    async patchSettings(patch: Partial<StoreSettings>) {
      settingsPatches.push(patch);
      settings = { ...settings, ...patch };
      return settings;
    },
    async listAccounts() { return [...accounts]; },
    async deleteAccount(id: string) {
      const before = accounts.length;
      accounts = accounts.filter((account) => account.id !== id);
      return accounts.length !== before;
    },
    async upsertAccount(account: Account) {
      const index = accounts.findIndex((candidate) => candidate.id === account.id);
      if (index === -1) accounts.push(account);
      else accounts[index] = account;
      return account;
    },
    async patchAccount(id: string, patch: Partial<Account>) {
      const index = accounts.findIndex((candidate) => candidate.id === id);
      if (index === -1) throw new Error("account not found");
      accounts[index] = { ...accounts[index]!, ...patch };
      return accounts[index]!;
    },
    async flushIfDirty() {},
  } as unknown as AccountStore;
  const oauthStore = {
    async create(state: OAuthFlowState) { states.set(state.id, state); },
    async get(id: string) { return states.get(id); },
    async update(id: string, patch: Partial<OAuthFlowState>) {
      const current = states.get(id);
      if (!current) return undefined;
      const next = { ...current, ...patch };
      states.set(id, next);
      return next;
    },
  } as unknown as OAuthStateStore;
  return {
    store,
    oauthStore,
    states,
    settingsPatches,
    get settings() { return settings; },
    get accounts() { return accounts; },
  };
}

function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function service(
  stores: ReturnType<typeof fakeStores>,
  fetchImpl: typeof fetch,
  privacyMode: "standard" | "confidential_verified" = "standard",
  managedTeamIdentity?: ManagedEnrollmentIdentity,
) {
  return new MultivibeCloudService(stores.store, stores.oauthStore, {
    authBaseUrl: "https://auth.example.test",
    apiBaseUrl: "https://app.example.test",
    inferenceBaseUrl: "https://api.example.test",
    redirectUri: "http://127.0.0.1:1455/admin/cloud/oauth/callback",
    topupUrl: "https://app.example.test/billing",
    privacyMode,
    fetchImpl,
    managedTeamIdentity,
  });
}

test("managed Team connections rotate through the signed instance refresh route", async () => {
  const instanceId = "30000000-0000-4000-8000-000000000003";
  const enrollmentId = "60000000-0000-4000-8000-000000000006";
  const oldRefreshToken = `mvir_${"q".repeat(43)}`;
  const stores = fakeStores({
    settings: {
      multivibeCloud: { accessToken: `mvmi_${"o".repeat(43)}`, refreshToken: oldRefreshToken, expiresAt: Date.now() - 1000 },
      multivibeTeam: { enabled: true, instanceId, instanceName: "Managed Mac", syncCursor: 0, managedEnrollmentId: enrollmentId },
    },
    accounts: [{ id: "multivibe-cloud", provider: "openai-compatible", accessToken: "mvk_local", baseUrl: "https://api.example.test", enabled: true, location: "cloud", multivibeCloud: true, expiresAt: Date.now() + 2 * 86_400_000 }],
  });
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const identity: ManagedEnrollmentIdentity = {
    getIdentity: () => ({ instanceId, publicKeySpki: "signing-public", encryptionPublicKeySpki: "encryption-public" }),
    signRequest: (payload) => ({ schemaVersion: "multivibe-team-instance-envelope-v1", instanceId, issuedAt: new Date().toISOString(), payload, signature: "s".repeat(86) }),
  };
  const cloud = service(stores, async (input, init) => {
    const url = String(input); calls.push({ url, init });
    if (url.endsWith("/team/v1/instances/managed-refresh")) return response({ schemaVersion: "multivibe-managed-refresh-result-v1", accessToken: `mvmi_${"a".repeat(43)}`, refreshToken: `mvir_${"r".repeat(43)}`, expiresIn: 3600 });
    if (url.endsWith("/client/v1/credits")) return response({ totalAvailableUsd: "1" });
    if (url.endsWith("/client/v1/billing/subscription")) return response({ data: null });
    if (url.endsWith("/client/v1/auto-recharge")) return response({});
    if (url.endsWith("/provider/v1/earnings")) return response({});
    throw new Error(`unexpected Cloud call: ${url}`);
  }, "standard", identity);

  assert.equal((await cloud.getStatus()).status, "connected");
  const refresh = calls.find((call) => call.url.endsWith("/team/v1/instances/managed-refresh"))!;
  assert.equal(new Headers(refresh.init?.headers).get("authorization"), `Bearer ${oldRefreshToken}`);
  assert.deepEqual(JSON.parse(String(refresh.init?.body)).payload, { schemaVersion: "multivibe-team-managed-refresh-v1", enrollmentId });
  assert.equal(calls.some((call) => call.url.endsWith("/oauth/token")), false);
  assert.match(stores.settings.multivibeCloud?.accessToken ?? "", /^mvmi_/);
  assert.match(stores.settings.multivibeCloud?.refreshToken ?? "", /^mvir_/);
});

test("Cloud connection persists confidential mode on an existing managed account", async () => {
  const stores = fakeStores({
    settings: { multivibeCloud: { accessToken: "cloud-access", projectId } },
    accounts: [{
      id: "multivibe-cloud",
      provider: "openai-compatible",
      accessToken: "mvk_cloud_secret",
      baseUrl: "https://api.example.test",
      enabled: true,
      location: "cloud",
      multivibeCloud: true,
      expiresAt: Date.now() + 2 * 86_400_000,
    }],
  });
  const cloud = service(stores, async (input) => {
    if (String(input).endsWith("/client/v1/credits")) return response({ totalAvailableUsd: "1" });
    if (String(input).endsWith("/client/v1/billing/subscription")) return response({ data: null });
    throw new Error("unexpected Cloud call");
  }, "confidential_verified");

  assert.equal((await cloud.getStatus()).status, "connected");
  assert.equal(stores.accounts[0]?.privacyMode, "confidential_verified");
});

test("Cloud connection uses PKCE and provisions a local API-key account", async () => {
  const stores = fakeStores();
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const cloud = service(stores, async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/oauth/token")) {
      return response({ access_token: "cloud-access", refresh_token: "cloud-refresh", expires_in: 3600 });
    }
    const parsedUrl = new URL(url);
    if (parsedUrl.pathname === "/client/v1/projects" && init?.method === "GET") return response({ data: [] });
    if (parsedUrl.pathname === "/client/v1/projects" && init?.method === "POST") return response({ id: projectId });
    if (url.includes(`/client/v1/projects/${projectId}/integrations/multivibe-core/credential`)) {
      return response({
        secret: "mvk_cloud_secret",
        apiKey: { expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
      });
    }
    throw new Error(`unexpected Cloud call: ${url}`);
  });

  const started = await cloud.startConnection("http://192.168.250.149:1455");
  const authorizeUrl = new URL(started.authorizeUrl);
  const flow = stores.states.get(started.flowId)!;
  assert.equal(authorizeUrl.pathname, "/oauth/authorize");
  assert.equal(authorizeUrl.searchParams.get("client_id"), "multivibe-core");
  assert.equal(authorizeUrl.searchParams.get("redirect_uri"), "http://192.168.250.149:1455/admin/cloud/oauth/callback");
  assert.equal(flow.redirectUri, "http://192.168.250.149:1455/admin/cloud/oauth/callback");
  assert.equal(authorizeUrl.searchParams.get("code_challenge_method"), "S256");
  assert.match(authorizeUrl.searchParams.get("scope") ?? "", /(?:^| )provider:read(?: |$)/);
  assert.match(authorizeUrl.searchParams.get("scope") ?? "", /(?:^| )core:credential:create(?: |$)/);
  assert.equal(
    authorizeUrl.searchParams.get("code_challenge"),
    createHash("sha256").update(flow.codeVerifier).digest("base64url"),
  );

  await cloud.completeConnection(started.flowId, "authorization-code");
  const tokenCall = calls.find((call) => call.url.endsWith("/oauth/token"));
  assert.equal(
    new URLSearchParams(String(tokenCall?.init?.body ?? "")).get("redirect_uri"),
    "http://192.168.250.149:1455/admin/cloud/oauth/callback",
  );
  assert.equal(stores.states.get(started.flowId)?.status, "success");
  assert.deepEqual(stores.accounts.map((account) => ({
    id: account.id,
    provider: account.provider,
    baseUrl: account.baseUrl,
    accessToken: account.accessToken,
    location: account.location,
    multivibeCloud: account.multivibeCloud,
  })), [{
    id: "multivibe-cloud",
    provider: "openai-compatible",
    baseUrl: "https://api.example.test",
    accessToken: "mvk_cloud_secret",
    location: "cloud",
    multivibeCloud: true,
  }]);
  assert.equal(stores.settings.multivibeCloud?.projectId, projectId);
  const credentialCall = calls.find((call) => call.url.includes("/integrations/multivibe-core/credential"));
  assert.equal(credentialCall?.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(credentialCall?.init?.body)), {});
  assert.equal(calls.filter((call) => call.init?.method === "POST").length, 3);
});

test("Cloud connection rejects non-local-host callback origins", async () => {
  const stores = fakeStores();
  const cloud = service(stores, async () => response({}));
  await assert.rejects(
    () => cloud.startConnection("https://core.example.test"),
    /must use an IP address or localhost/,
  );
  await assert.rejects(
    () => cloud.startConnection("http://192.168.250.149:1455/admin"),
    /must be an HTTP\(S\) origin/,
  );
});

test("Cloud status reports balance and subscription without exposing the API key", async () => {
  const stores = fakeStores({
    settings: {
      multivibeCloud: {
        accessToken: "cloud-access",
        projectId,
      },
    },
    accounts: [{
      id: "multivibe-cloud",
      provider: "openai-compatible",
      accessToken: "mvk_cloud_secret",
      baseUrl: "https://api.example.test",
      enabled: true,
      location: "cloud",
      multivibeCloud: true,
      expiresAt: Date.now() + 2 * 86_400_000,
    }],
  });
  const seen: string[] = [];
  const cloud = service(stores, async (input, init) => {
    seen.push(`${String(input)} ${new Headers(init?.headers).get("authorization")}`);
    if (String(input).endsWith("/client/v1/credits")) return response({ totalAvailableUsd: "12.50", topUpAvailableUsd: "2.50" });
    if (String(input).endsWith("/client/v1/billing/subscription")) return response({ data: { planCode: "pro", state: "active" }, quota: { status: "available", name: "Pro", remainingPercent: 25, resetsAt: "2026-10-01T00:00:00Z" } });
    if (String(input).endsWith("/client/v1/auto-recharge")) return response({ current: { state: "active", thresholdUsd: "5", rechargeUsd: "20" }, monetaryEffectsApplied: true });
    if (String(input).endsWith("/provider/v1/earnings")) return response({ currency: "USD", lifetimeNetUsd: "120", monthNetUsd: "45", averageMonthlyNetUsd: "30", monetaryEffectsApplied: true });
    throw new Error("unexpected Cloud call");
  });

  const status = await cloud.getStatus();
  assert.deepEqual(status, {
    status: "connected",
    balanceUsd: "12.50",
    dollarCreditsUsd: "2.50",
    subscription: "Pro",
    apiKeyExpiresAt: new Date(stores.accounts[0]!.expiresAt!).toISOString(),
    topupUrl: "https://app.example.test/billing",
    autoTopup: { enabled: true, thresholdUsd: "5", rechargeUsd: "20" },
    workerEarnings: { currency: "USD", lifetimeNetUsd: "120", monthNetUsd: "45", averageMonthlyNetUsd: "30" },
  });
  assert.equal(seen.length, 4);
  assert.equal(seen.every((entry) => entry.endsWith("Bearer cloud-access")), true);
  assert.equal(JSON.stringify(status).includes("mvk_cloud_secret"), false);
});

test("Cloud status rotates an expired OAuth session and keeps the local API key", async () => {
  const stores = fakeStores({
    settings: {
      multivibeCloud: {
        accessToken: "expired-access",
        refreshToken: "old-refresh",
        expiresAt: Date.now() - 1_000,
        projectId,
      },
    },
    accounts: [{
      id: "multivibe-cloud",
      provider: "openai-compatible",
      accessToken: "mvk_cloud_secret",
      baseUrl: "https://api.example.test",
      enabled: true,
      location: "cloud",
      multivibeCloud: true,
      expiresAt: Date.now() + 2 * 86_400_000,
    }],
  });
  const calls: string[] = [];
  const cloud = service(stores, async (input, init) => {
    const url = String(input);
    calls.push(`${url} ${init?.method ?? "GET"}`);
    if (url.endsWith("/oauth/token")) return response({ access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 3600 });
    if (url.endsWith("/client/v1/credits")) return response({ totalAvailableUsd: "0" });
    if (url.endsWith("/client/v1/billing/subscription")) return response({ data: null });
    throw new Error(`unexpected Cloud call: ${url}`);
  });

  const status = await cloud.getStatus();
  assert.equal(status.status, "connected");
  assert.equal(status.balanceUsd, "0");
  assert.equal(stores.settings.multivibeCloud?.accessToken, "rotated-access");
  assert.equal(stores.settings.multivibeCloud?.refreshToken, "rotated-refresh");
  assert.deepEqual(stores.accounts[0]?.accessToken, "mvk_cloud_secret");
  assert.equal(calls[0]?.endsWith("/oauth/token POST"), true);
});

test("Cloud provisioning fresh-auth requirement does not declare the session revoked", async () => {
  const stores = fakeStores({
    settings: { multivibeCloud: { accessToken: "stale-cloud-access" } },
  });
  const calls: string[] = [];
  const cloud = service(stores, async (input, init) => {
    const url = String(input);
    calls.push(`${new URL(url).pathname} ${init?.method ?? "GET"}`);
    if (url.includes("/client/v1/projects?limit=50")) {
      return response({ data: [{ id: projectId, name: "Default", slug: "default" }] });
    }
    if (url.endsWith("/client/v1/projects") && init?.method === "POST") {
      return response({
        error: {
          code: "fresh_authentication_required",
          message: "Fresh authentication is required",
        },
      }, 403);
    }
    throw new Error(`unexpected Cloud call: ${url}`);
  });

  assert.deepEqual(await cloud.getStatus(), {
    status: "unavailable", reconnecting: true,
    topupUrl: "https://app.example.test/billing",
  });
  assert.deepEqual(calls, ["/client/v1/projects GET", "/client/v1/projects POST"]);
  assert.equal(stores.accounts.length, 0);
});

test("Cloud status keeps unrelated authorization failures unavailable", async () => {
  const stores = fakeStores({
    settings: { multivibeCloud: { accessToken: "cloud-access", projectId } },
  });
  const cloud = service(stores, async (input) => {
    if (String(input).includes(`/client/v1/projects/${projectId}/integrations/multivibe-core/credential`)) {
      return response({ error: { code: "project_access_denied" } }, 403);
    }
    throw new Error(`unexpected Cloud call: ${String(input)}`);
  });

  assert.equal((await cloud.getStatus()).status, "unavailable");
});

test("Cloud status does not turn shadow money into user notifications", async () => {
  const stores = fakeStores({
    settings: { multivibeCloud: { accessToken: "cloud-access", projectId } },
    accounts: [{
      id: "multivibe-cloud", provider: "openai-compatible", accessToken: "key",
      baseUrl: "https://api.example.test", enabled: true, location: "cloud",
      multivibeCloud: true, expiresAt: Date.now() + 2 * 86_400_000,
    }],
  });
  const cloud = service(stores, async (input) => {
    const url = String(input);
    if (url.endsWith("/client/v1/credits")) return response({ totalAvailableUsd: "5.25" });
    if (url.endsWith("/client/v1/billing/subscription")) return response({ data: null });
    if (url.endsWith("/client/v1/auto-recharge")) return response({
      current: { state: "active", thresholdUsd: "5", rechargeUsd: "20" },
      monetaryEffectsApplied: false,
    });
    if (url.endsWith("/provider/v1/earnings")) return response({
      currency: "USD", lifetimeNetUsd: "100", monthNetUsd: "100", averageMonthlyNetUsd: "100",
      monetaryEffectsApplied: false,
    });
    throw new Error("unexpected Cloud call");
  });
  const status = await cloud.getStatus();
  assert.equal(status.autoTopup, undefined);
  assert.equal(status.workerEarnings, undefined);
});

test("Cloud disconnect clears credentials and managed account, preserving other accounts", async () => {
  const other = { id: "other-provider" } as Account;
  const stores = fakeStores({
    settings: { multivibeCloud: { accessToken: "cloud-access", refreshToken: "cloud-refresh", projectId } },
    accounts: [
      { id: "multivibe-cloud", multivibeCloud: true, accessToken: "cloud-key" } as Account,
      other,
    ],
  });
  const cloud = service(stores, async () => { throw new Error("Unexpected network call"); });
  await cloud.disconnect();
  assert.equal(stores.settings.multivibeCloud, undefined);
  assert.deepEqual(stores.accounts, [other]);
  assert.equal((await cloud.getStatus()).status, "disconnected");
  await cloud.disconnect();
  assert.deepEqual(stores.accounts, [other]);
});

for (const role of ["owner", "admin", "member", "billing"] as const) {
  test(`Team workspace uses the verified ${role} role without returning credentials`, async () => {
    const stores = fakeStores({ settings: { multivibeCloud: { accessToken: "private-token", expiresAt: Date.now()+3600000 } } });
    const cloud = service(stores, (async () => response({role, subscription:{state:"active"}})) as typeof fetch);
    assert.deepEqual(await cloud.teamWorkspace(), {state:"team",role});
  });
}
test("personal workspace does not require a Cloud request", async () => {
  const cloud = service(fakeStores(), (async () => { throw new Error("unexpected request"); }) as typeof fetch);
  assert.deepEqual(await cloud.teamWorkspace(), {state:"personal",role:null});
});
test("a failed optional Team lookup keeps a Cloud-connected personal workspace accessible", async () => {
  const stores = fakeStores({settings:{multivibeCloud:{accessToken:"private-token",expiresAt:Date.now()+3600000}}});
  const cloud = service(stores, (async () => response({},503)) as typeof fetch);
  assert.deepEqual(await cloud.teamWorkspace(), {state:"personal",role:null});
});
test("enrollment does not imply admin privileges when role lookup fails", async () => {
  const stores = fakeStores({settings:{multivibeTeam:{enabled:true,instanceId:projectId,instanceName:"Work Mac",syncCursor:0},multivibeCloud:{accessToken:"private-token",expiresAt:Date.now()+3600000}}});
  const cloud = service(stores, (async () => response({},503)) as typeof fetch);
  assert.deepEqual(await cloud.teamWorkspace(), {state:"team",role:null});
});
test("inactive personal subscriptions do not enable Team UI", async () => {
  const stores = fakeStores({settings:{multivibeCloud:{accessToken:"private-token",expiresAt:Date.now()+3600000}}});
  const cloud = service(stores, (async () => response({role:"owner",subscription:{state:"inactive"}})) as typeof fetch);
  assert.deepEqual(await cloud.teamWorkspace(), {state:"personal",role:null});
});

test("invoice retrieval uses the Cloud access token with a bounded request and keeps it server-side", async () => {
  const stores = fakeStores({ settings: { multivibeCloud: { accessToken: "cloud-secret", expiresAt: Date.now() + 3600000 } } });
  const cloud = service(stores, async (url, init) => {
    assert.equal(String(url), "https://app.example.test/client/v1/billing/invoices?limit=100");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer cloud-secret");
    assert.ok(init?.signal);
    return response({ environment: "live", financialEnvironment: "live", data: [{ invoiceId: "in_real", amountDueMinor: "1000", currency: "USD", paid: true }] });
  });
  const invoices = await cloud.getInvoices();
  assert.equal(invoices[0].amountMinor, "1000");
  assert.ok(!JSON.stringify(invoices).includes("cloud-secret"));
  assert.deepEqual(await service(fakeStores(), async () => { throw new Error("must not fetch"); }).getInvoices(), []);
});

test('authenticated catalog uses only inference credentials and returns IDs, not upstream secrets', async () => {
  const stores = fakeStores({ accounts: [{ id: 'multivibe-cloud', multivibeCloud: true, enabled: true, accessToken: 'private-inference-token', provider: 'openai-compatible' }] });
  const cloud = service(stores, (async (url, init) => {
    assert.equal(String(url), 'https://api.example.test/v1/models');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer private-inference-token');
    assert.equal(init?.redirect, 'error');
    return response({ data: [{ id: 'actual-model', secret: 'do-not-expose' }, { id: 'actual-model' }] });
  }) as typeof fetch);
  const result = await cloud.getAccessibleModels();
  assert.equal(result.status, 'available'); assert.deepEqual(result.modelIds, ['actual-model']);
  assert.ok(result.checkedAt); assert.equal(JSON.stringify(result).includes('do-not-expose'), false);
});

test('authenticated catalog distinguishes no connection, denied, empty, malformed and network errors', async () => {
  const account: Account = { id: 'multivibe-cloud', multivibeCloud: true, enabled: true, accessToken: 'secret', provider: 'openai-compatible' };
  let calls = 0;
  const untouched = (async () => { calls++; throw new Error('must not fetch'); }) as typeof fetch;
  assert.equal((await service(fakeStores(), untouched).getAccessibleModels()).status, 'disconnected');
  for (const patch of [{ enabled: false }, { expiresAt: 1 }, { state: { needsTokenRefresh: true } }]) {
    assert.equal((await service(fakeStores({ accounts: [{ ...account, ...patch }] }), untouched).getAccessibleModels()).status, 'access_denied');
  }
  assert.equal(calls, 0);
  for (const status of [401, 403, 500]) {
    const result = await service(fakeStores({ accounts: [account] }), (async () => response({ secret: 'hidden' }, status)) as typeof fetch).getAccessibleModels();
    assert.equal(result.status, status === 500 ? 'unavailable' : 'access_denied'); assert.deepEqual(result.modelIds, []);
  }
  const empty = await service(fakeStores({ accounts: [account] }), (async () => response({ data: [] })) as typeof fetch).getAccessibleModels();
  assert.equal(empty.status, 'available'); assert.deepEqual(empty.modelIds, []);
  for (const body of [{}, { data: [{ name: 'invented' }] }, { data: [{ id: '' }] }]) {
    assert.equal((await service(fakeStores({ accounts: [account] }), (async () => response(body)) as typeof fetch).getAccessibleModels()).status, 'unavailable');
  }
  assert.equal((await service(fakeStores({ accounts: [account] }), untouched).getAccessibleModels()).status, 'unavailable');
});

 test('authenticated catalog rejects oversized responses without exposing their content', async () => {
  const stores = fakeStores({ accounts: [{ id: 'multivibe-cloud', multivibeCloud: true, enabled: true, accessToken: 'secret', provider: 'openai-compatible' }] });
  const result = await service(stores, (async () => response({ data: [], padding: 'x'.repeat(4 * 1024 * 1024) })) as typeof fetch).getAccessibleModels();
  assert.equal(result.status, 'unavailable');
  assert.deepEqual(result.modelIds, []);
});

function renewableStores() {
  return fakeStores({settings: {multivibeCloud: {accessToken: "old-access", refreshToken: "old-refresh", expiresAt: Date.now() - 1000, projectId}},
    accounts: [{id: "multivibe-cloud", provider: "openai-compatible", accessToken: "mvk_existing", baseUrl: "https://api.example.test", enabled: true, location: "cloud", multivibeCloud: true, expiresAt: Date.now() + 2 * 86_400_000}]});
}
const renewed = {access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600};
const cloudRead = (url: string) => url.endsWith("/client/v1/credits") ? response({totalAvailableUsd: "1"}) : response({data: []});

test("background renewal and concurrent status/invoices rotate once and persist clean credentials", async () => {
  const stores = renewableStores(); let rotations = 0;
  const cloud = service(stores, async (input) => {
    if (String(input).endsWith("/oauth/token")) { rotations++; await new Promise(resolve => setTimeout(resolve, 10)); return response(renewed); }
    return cloudRead(String(input));
  });
  await Promise.all([cloud.maintainSession(), cloud.getStatus(), cloud.getStatus(), cloud.getInvoices(), cloud.maintainSession()]);
  assert.equal(rotations, 1);
  assert.equal(stores.settings.multivibeCloud?.refreshToken, "new-refresh");
  assert.equal(stores.settings.multivibeCloud?.refreshAttemptId, undefined);
  assert.equal(stores.accounts[0]?.accessToken, "mvk_existing");
});

test("response loss retains credentials, backs off and retries the persisted attempt after restart", async () => {
  const stores = renewableStores(); let calls = 0; let attempt: string | null = null;
  const cloud = service(stores, async (_input, init) => {
    calls++; attempt = new Headers(init?.headers).get("idempotency-key");
    assert.equal(attempt, stores.settings.multivibeCloud?.refreshAttemptId);
    throw new TypeError("network response lost");
  });
  await assert.rejects(cloud.maintainSession());
  assert.equal((await cloud.getStatus()).status, "unavailable");
  await cloud.maintainSession();
  assert.equal(calls, 1);
  assert.equal(stores.settings.multivibeCloud?.refreshToken, "old-refresh");
  const restarted = service(stores, async (input, init) => {
    if (String(input).endsWith("/oauth/token")) { assert.equal(new Headers(init?.headers).get("idempotency-key"), attempt); return response(renewed); }
    return cloudRead(String(input));
  });
  await restarted.maintainSession();
  assert.equal(stores.settings.multivibeCloud?.refreshToken, "new-refresh");
});

test("disconnect during rotation cannot restore credentials and revokes the consumed family", async () => {
  const stores = renewableStores(); let release!: () => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let revoked = false;
  const cloud = service(stores, async (input, init) => {
    if (String(input).endsWith("/oauth/revoke")) { revoked = true; assert.equal(new URLSearchParams(String(init?.body)).get("token"), "old-refresh"); return response({}); }
    entered(); await new Promise<void>(resolve => { release = resolve; }); return response(renewed);
  });
  const pending = cloud.maintainSession();
  await started;
  const disconnected = cloud.disconnect(); release();
  await assert.rejects(pending); await disconnected;
  assert.equal(revoked, true);
  assert.equal(stores.settings.multivibeCloud, undefined);
  assert.equal(stores.accounts.length, 0);
  await cloud.maintainSession();
  await assert.rejects(cloud.installManagedConnection(async () => { throw new Error("must not run"); }), /explicitly disconnected/);
  assert.equal((await cloud.getStatus()).status, "disconnected");
});

test("confirmed invalid_grant requires sign-in but transient HTTP failures do not", async () => {
  for (const [status, error, expected] of [[400, "invalid_grant", "disconnected"], [503, "unavailable", "unavailable"]] as const) {
    const stores = renewableStores(); let calls = 0;
    const cloud = service(stores, async () => { calls++; return response({error}, status); });
    assert.equal((await cloud.getStatus()).status, expected);
    await cloud.getStatus(); assert.equal(calls, 1);
    assert.equal(stores.settings.multivibeCloud?.authenticationRequired === true, error === "invalid_grant");
  }
});

test("concurrent resource 401s force only one rotation before retrying", async () => {
  const stores = renewableStores(); stores.settings.multivibeCloud!.expiresAt = Date.now() + 3600_000;
  let rotations = 0;
  const cloud = service(stores, async (input, init) => {
    if (String(input).endsWith("/oauth/token")) { rotations++; return response(renewed); }
    if (new Headers(init?.headers).get("authorization") === "Bearer old-access") return response({error: {code: "invalid_token"}}, 401);
    return cloudRead(String(input));
  });
  const results = await Promise.all([cloud.getStatus(), cloud.getStatus(), cloud.getInvoices()]);
  assert.equal((results[0] as {status: string}).status, "connected");
  assert.equal(rotations, 1);
});

test("startup renews without opening the UI and stop removes the timer", async () => {
  const stores = renewableStores(); let rotated!: () => void;
  const done = new Promise<void>(resolve => { rotated = resolve; });
  const cloud = service(stores, async () => { rotated(); return response(renewed); });
  cloud.start(); cloud.start();
  try { await done; await cloud.maintainSession(); assert.equal(stores.settings.multivibeCloud?.refreshToken, "new-refresh"); }
  finally { cloud.stop(); }
});

test("disconnect invalidates a pending OAuth callback across process restart", async () => {
  const stores = fakeStores(); const cloud = service(stores, async () => { throw new Error("No network expected"); });
  const flow = await cloud.startConnection();
  await cloud.disconnect();
  const restarted = service(stores, async () => { throw new Error("No exchange expected"); });
  await assert.rejects(restarted.completeConnection(flow.flowId, "valid-code-value"), /disconnected/);
});
