import assert from "node:assert/strict";
import test from "node:test";
import { createDemoApi, DEMO_READ_ONLY } from "../../demo/api";

const now = Date.UTC(2026, 8, 7, 12);
const api = createDemoApi(now);
const read = (path: string) => api("GET", path).body as any;

test("demo request totals, costs, projects, and chart buckets reconcile", () => {
  const stats = read("/admin/stats/traces").stats;
  const projects = read("/admin/stats/usage").byProject;
  assert.ok(stats.totals.requests > 1000);
  assert.ok(stats.totals.errors > 0);
  assert.ok(stats.totals.costUsd > 0);
  assert.ok(stats.ttftByProviderModel.length > 0);
  assert.equal(stats.totals.requests, stats.totals.upstreamAttempts);
  assert.equal(stats.totals.tokensTotal, stats.totals.tokensInput + stats.totals.tokensOutput);
  assert.equal(projects.reduce((sum: number, project: any) => sum + project.requests, 0), stats.totals.requests);
  assert.equal(stats.timeseries.reduce((sum: number, bucket: any) => sum + bucket.requests, 0), stats.totals.requests);
  assert.ok(Math.abs(projects.reduce((sum: number, project: any) => sum + project.costUsd, 0) - stats.totals.costUsd) < 0.00001);
});

test("demo time ranges, pagination, and details operate on the same dataset", () => {
  const since = now - 86400000;
  const range = `sinceMs=${since}&untilMs=${now}`;
  const day = read(`/admin/stats/traces?${range}`).stats;
  assert.ok(day.totals.requests > 0 && day.totals.requests < read("/admin/stats/traces").stats.totals.requests);
  const first = read(`/admin/traces?${range}&pageSize=7`);
  const second = read(`/admin/traces?${range}&pageSize=7&page=2`);
  assert.equal(first.pagination.total, day.totals.requests + day.totals.upstreamAttempts);
  assert.equal(first.traces.length, 7);
  assert.ok(first.traces.every((trace: any) => trace.at >= since && trace.at <= now));
  assert.ok(second.traces.every((trace: any) => !first.traces.some((other: any) => other.id === trace.id)));
  assert.ok(read(`/admin/traces/${first.traces[0].id}`).trace.requestBody);
  assert.equal(read("/admin/traces?pageSize=0&page=-1").pagination.pageSize, 100);
  assert.equal(read(`/admin/traces?sinceMs=${now + 1}`).traces.length, 0);
});

test("demo rejects writes, OAuth, inference, and exports without changing fixtures", () => {
  const original = structuredClone(read("/admin/accounts"));
  for (const [method, path] of [["POST", "/admin/local-runtimes/discover"], ["POST", "/admin/accounts"], ["PATCH", "/admin/settings"], ["DELETE", "/admin/accounts/demo-openai-studio"], ["POST", "/admin/oauth/start"], ["POST", "/v1/responses"], ["GET", "/admin/traces/export.zip"]]) {
    assert.deepEqual(api(method, path), { status: 403, body: { error: DEMO_READ_ONLY } });
  }
  assert.deepEqual(read("/admin/accounts"), original);
  assert.equal(api("GET", "/admin/unknown").status, 404);
  assert.deepEqual(api("POST", "/admin/usage/refresh-stale").body, original);
  assert.equal(read("/admin/settings").settings.anonymousUsageSharingEnabled, false);
});


test("demo session stats aggregate harness turns and cache reuse", () => {
  const response = read("/admin/stats/sessions");
  assert.ok(response.summary.sessions > 0);
  assert.ok(response.sessions.length > 0);
  assert.equal(response.coverage.ratio, 1);
  assert.ok(response.summary.initialInputTokensMedian > 0);
  assert.ok(response.summary.cachedInputTokens > 0);
  assert.ok(response.summary.cacheSavingsUsd > 0);
  const multiTurn = response.sessions.find((session: any) => session.turns > 1);
  assert.ok(multiTurn);
  const detail = read(`/admin/stats/sessions/${multiTurn.sessionKey}/turns`);
  assert.equal(detail.turns.length, multiTurn.turns);
  assert.equal(read(`/admin/stats/sessions/${"0".repeat(24)}/turns`).error, "not found");
});

test("demo invoice sources match configured billable providers and enforce the billing role", () => {
  const overview = read("/admin/invoices");
  assert.deepEqual(overview.providers.map((provider: any) => provider.id), ["openai", "mistral"]);
  assert.equal(overview.providers[0].accounts.length, 2);
  assert.ok(overview.providers.every((provider: any) => provider.invoices.length === 0));
  assert.equal(createDemoApi(now, "member")("GET", "/admin/invoices").status, 403);
  assert.equal(createDemoApi(now, "billing")("GET", "/admin/invoices").status, 200);
});

test("demo member policies stay private while shared aliases remain models", () => {
  const member = createDemoApi(now, "member");
  const memberAliases = (member("GET", "/admin/model-aliases").body as any).modelAliases;
  assert.deepEqual(memberAliases.map((alias: any) => alias.id), ["sam-fast"]);
  const memberModels = (member("GET", "/v1/models").body as any).data.map((model: any) => model.id);
  assert.ok(memberModels.includes("coding"), "a host alias shared through allowedModels is a model");
  assert.ok(memberModels.includes("sam-fast"), "the member's own policy is a model for them");
  assert.ok(!memberModels.includes("background"), "a host alias not granted to the member stays hidden");

  const adminAliases = read("/admin/model-aliases").modelAliases.map((alias: any) => alias.id);
  assert.deepEqual(adminAliases.sort(), ["background", "coding", "sam-fast"]);
  const hostModels = read("/v1/models").data.map((model: any) => model.id);
  assert.ok(!hostModels.includes("sam-fast"), "a member policy is not a host model");
});

test("demo member accounts stay owner-scoped so the overview is not the host pool", () => {
  const member = createDemoApi(now, "member");
  const memberAccounts = (member("GET", "/admin/accounts").body as any).accounts;
  assert.equal(memberAccounts.length, 0, "the host provider pool stays hidden from members");
  assert.ok((read("/admin/accounts").accounts as any[]).length > 0, "the host still sees its pool");
});

test("demo member purchase history exposes the Stripe-hosted invoice only to members", () => {
  const member = createDemoApi(now, "member");
  const history = member("GET", "/admin/billing/history");
  assert.equal(history.status, 200);
  const payments = (history.body as any).payments;
  assert.equal(payments.length, 1);
  assert.match(payments[0].invoiceUrl, /^https:\/\/invoice\.stripe\.com\//);
  assert.match(payments[0].invoicePdf, /\.pdf$/);
  assert.equal((member("GET", "/admin/billing").body as any).payments[0].invoiceUrl, payments[0].invoiceUrl);
  assert.equal(createDemoApi(now, "personal")("GET", "/admin/billing/history").status, 403);
});

test("demo email delivery is admin-only, masked and read-only", () => {
  const notifications = read("/admin/notifications").notifications;
  assert.equal(notifications.provider, "smtp");
  assert.equal(notifications.gmail.hasClientSecret, true);
  assert.equal(notifications.gmail.hasRefreshToken, false);
  assert.equal("clientSecret" in notifications.gmail, false);
  assert.match(notifications.redirectUri, /\/admin\/notifications\/google\/callback$/);
  assert.equal(notifications.effective.ready, false);
  assert.equal(createDemoApi(now, "member")("GET", "/admin/notifications").status, 403);
  assert.equal(api("PUT", "/admin/notifications").status, 403);
});

test("demo users surface exposes roles and denies member administration", () => {
  const users = read("/admin/users").users;
  assert.ok(users.length >= 2);
  assert.ok(users.some((user: any) => user.role === "member"));
  assert.ok(users.some((user: any) => user.hasPassword));
  assert.equal(createDemoApi(now, "member")("GET", "/admin/users").status, 403);
  assert.equal(createDemoApi(now, "member")("GET", "/admin/me").body.role, "member");
  assert.equal(createDemoApi(now, "admin")("GET", "/admin/me").body.role, "admin");
  assert.equal(api("POST", "/admin/users").status, 403);
});
