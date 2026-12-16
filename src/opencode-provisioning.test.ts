import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import type { StoredProxyApiKey, User } from "./types.js";
import {
  buildOpenCodeConfig,
  buildOpenCodeManifest,
  openCodeAuthCommand,
  openCodeModelsFromEdge,
  OpenCodeDeviceAuthorizations,
  renderDeviceApprovalPage,
} from "./opencode-provisioning.js";
import {
  createOpenCodeApprovalRouter,
  createOpenCodeProvisioningRouter,
  openCodeOriginFor,
} from "./opencode-provisioning-routes.js";

const NOW = new Date("2026-12-07T10:00:00.000Z").getTime();

function member(id = "usr_member"): User {
  return {
    id,
    email: `${id}@example.com`,
    name: "Member",
    role: "member",
    status: "active",
    createdAt: NOW,
    updatedAt: NOW,
  } as User;
}

function deviceStore() {
  const keys: StoredProxyApiKey[] = [];
  return {
    keys,
    getCachedAccounts: () => [],
    getCachedUsers: () => [member()],
    getCachedProxyApiKeys: () => keys.map((entry) => ({ ...entry })),
    async addProxyApiKey(entry: StoredProxyApiKey) {
      keys.push({ ...entry });
      return { ...entry };
    },
    async deleteProxyApiKey(id: string) {
      const index = keys.findIndex((entry) => entry.id === id);
      if (index < 0) return false;
      keys.splice(index, 1);
      return true;
    },
  };
}

async function listen(app: express.Express): Promise<{ base: string; close: () => void }> {
  const server = app.listen(0);
  await once(server, "listening");
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => server.close(),
  };
}

test("manifest carries an auth command and a credential-substituted remote config", () => {
  const manifest = buildOpenCodeManifest("https://api.example.com/");
  assert.equal(manifest.auth.env, "MULTIVIBE_API_KEY");
  assert.deepEqual(manifest.auth.command.slice(0, 3), ["node", "--input-type=module", "-e"]);
  assert.match(manifest.auth.command[3]!, /https:\/\/api\.example\.com/u);
  assert.equal(manifest.remote_config.url, "https://api.example.com/v1/opencode/config");
  assert.deepEqual(manifest.remote_config.headers, {
    authorization: "Bearer {env:MULTIVIBE_API_KEY}",
  });
  assert.throws(() => buildOpenCodeManifest("ftp://api.example.com"), /http/u);
  assert.ok(openCodeAuthCommand("https://api.example.com").join(" ").includes("api_key"));
});

test("remote config only emits provider fields OpenCode V2 reads", () => {
  const models = openCodeModelsFromEdge({
    data: [
      {
        id: "anthropic/claude-sonnet-4",
        metadata: {
          display_name: "Claude Sonnet 4",
          context_window: 200000,
          max_output_tokens: 64000,
          supports_reasoning: true,
          supports_tools: true,
          reasoning_options: [
            { type: "effort", values: ["low", "high", "max"] },
            { type: "toggle" },
            { type: "budget_tokens", min: 1024, max: 8192 },
          ],
          input_modalities: ["text", "image"],
          output_modalities: ["text"],
        },
      },
      {
        id: "text-embedding-3-large",
        metadata: { output_modalities: ["embedding"] },
      },
      { id: "speech-tts", metadata: { output_modalities: ["audio"] } },
      { id: "glm-4.6" },
      { id: "glm-4.6" },
      { id: "" },
      null,
    ],
  });
  assert.deepEqual(models.map((model) => model.id), ["anthropic/claude-sonnet-4", "glm-4.6"]);

  const config = buildOpenCodeConfig({ baseUrl: "https://api.example.com/", models });
  assert.equal(config.$schema, "https://opencode.ai/config.json");
  const provider = config.providers.multivibe as any;
  assert.equal(provider.package, "@opencode/ai/providers/openai-compatible");
  assert.deepEqual(provider.settings, { baseURL: "https://api.example.com/v1" });
  assert.deepEqual(provider.models["anthropic/claude-sonnet-4"], {
    name: "Claude Sonnet 4",
    limit: { context: 200000, output: 64000 },
    capabilities: {
      reasoning: {
        supported: true,
        effort: ["low", "high", "max"],
        toggle: true,
        budget: { min: 1024, max: 8192 },
      },
      input: ["text", "image"],
      output: ["text"],
    },
  });
  assert.deepEqual(provider.models["glm-4.6"], { name: "glm-4.6" });
  // A remote config may not name a credential: the connection supplies it.
  assert.equal(JSON.stringify(config).includes("apiKey"), false);
  assert.equal(JSON.stringify(config).includes("plugins"), false);
});

test("auto reasoning effort is exposed to OpenCode as a native variant", () => {
  const models = openCodeModelsFromEdge({
    data: [
      {
        id: "auto-model",
        metadata: {
          display_name: "Auto model",
          supports_reasoning: true,
          reasoning_options: [
            { type: "effort", values: ["auto", "none", "low", "medium", "high"] },
          ],
        },
      },
    ],
  });
  assert.deepEqual(models[0]?.reasoning, {
    effort: ["auto", "none", "low", "medium", "high"],
  });
  const config = buildOpenCodeConfig({ baseUrl: "https://api.example.com", models });
  const provider = config.providers.multivibe as any;
  assert.deepEqual(provider.models["auto-model"].capabilities.reasoning.effort, [
    "auto",
    "none",
    "low",
    "medium",
    "high",
  ]);
});

test("device authorization is approved once and then refuses replay", () => {
  let clock = NOW;
  const devices = new OpenCodeDeviceAuthorizations({
    now: () => clock,
    random: (() => {
      let index = 1;
      return () => (index++ % 31) / 32;
    })(),
    intervalSeconds: 1,
  });
  const created = devices.create();
  assert.match(created.userCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/u);
  assert.deepEqual(devices.poll(created.deviceCode), { status: "pending" });
  assert.equal(devices.approve("WRONG-CODE", { apiKey: "mv_x" }), "unknown");
  assert.equal(devices.approve(created.userCode, { userId: "usr_member", apiKey: "mv_key" }), "approved");
  assert.deepEqual(devices.poll(created.deviceCode), { status: "approved", apiKey: "mv_key" });
  assert.deepEqual(devices.poll(created.deviceCode), { status: "consumed" });
  assert.equal(devices.approve(created.userCode, { apiKey: "mv_other" }), "already_resolved");

  const expiring = devices.create();
  clock += 11 * 60 * 1000;
  assert.deepEqual(devices.poll(expiring.deviceCode), { status: "expired" });
  assert.equal(devices.approve(expiring.userCode, { apiKey: "mv_late" }), "expired");
  assert.equal(devices.deny(expiring.userCode), "expired");

  const stale = devices.create();
  assert.equal(devices.deny(stale.userCode), "denied");

  const paced = devices.create();
  assert.deepEqual(devices.poll(paced.deviceCode), { status: "pending" });
  assert.deepEqual(devices.poll(paced.deviceCode), { status: "slow_down", intervalSeconds: 1 });
  clock += 1_000;
  assert.deepEqual(devices.poll(paced.deviceCode), { status: "pending" });
});

test("approval page escapes the code and asks signed-out visitors to sign in", () => {
  const signedOut = renderDeviceApprovalPage({ code: "<script>", signedIn: false });
  assert.match(signedOut, /Sign in to the MultiVibe dashboard/u);
  assert.equal(signedOut.includes("<script>"), false);

  const signedIn = renderDeviceApprovalPage({ code: "ABCD-EFGH", signedIn: true });
  assert.match(signedIn, /action="\/admin\/opencode\/device\/approve"/u);
  assert.match(signedIn, /value="ABCD-EFGH"/u);
});

test("public origin prefers the pinned value and never guesses the wrong scheme", () => {
  const request = (headers: Record<string, string>, protocol = "http") =>
    ({
      header: (name: string) => headers[name],
      protocol,
    }) as any;

  assert.equal(
    openCodeOriginFor(request({ "x-forwarded-host": "spoofed.example.com", "x-forwarded-proto": "https" }), {
      publicOrigin: "https://app.example.com",
    }),
    "https://app.example.com",
  );
  // The control plane is reached over loopback, so a missing forwarded scheme
  // on a public host means the proxy terminated TLS.
  assert.equal(
    openCodeOriginFor(request({ "x-forwarded-host": "app.example.com" }), {}),
    "https://app.example.com",
  );
  assert.equal(
    openCodeOriginFor(request({ host: "app.example.com", "x-forwarded-proto": "http" }), {}),
    "http://app.example.com",
  );
  // A local instance stays reachable without TLS.
  assert.equal(openCodeOriginFor(request({ host: "127.0.0.1:1455" }), {}), "http://127.0.0.1:1455");
  assert.equal(openCodeOriginFor(request({ host: "localhost:1455" }), {}), "http://localhost:1455");
  assert.equal(openCodeOriginFor(request({ host: "[::1]:1455" }), {}), "http://[::1]:1455");
  // Only http and https are honoured; anything else falls back to the heuristic.
  for (const proto of ["javascript", "file", "https, http", ""]) {
    assert.equal(
      openCodeOriginFor(request({ host: "app.example.com", "x-forwarded-proto": proto }), {}),
      "https://app.example.com",
    );
  }
  assert.throws(() => openCodeOriginFor(request({}), {}), /public origin/u);
});

test("device flow mints one member key and the config endpoint requires it", async (t) => {
  const store = deviceStore();
  const devices = new OpenCodeDeviceAuthorizations({ now: () => NOW, intervalSeconds: 1 });
  const options = {
    store,
    edgeBaseUrl: "http://127.0.0.1:9",
    publicOrigin: "https://app.example.com",
    devices,
    memberForRequest: () => ({ userId: "usr_member" }),
    now: () => NOW,
    loadModels: async () => [{ id: "glm-4.6", contextWindow: 128000 }],
  };

  const app = express();
  app.use(express.json());
  app.use(createOpenCodeProvisioningRouter(options));
  app.use("/admin/opencode", createOpenCodeApprovalRouter(options));
  const server = await listen(app);
  t.after(server.close);

  const manifest = await fetch(`${server.base}/.well-known/opencode`);
  assert.equal(manifest.status, 200);
  const manifestBody = (await manifest.json()) as any;
  assert.equal(manifestBody.remote_config.url, "https://app.example.com/v1/opencode/config");

  const anonymous = await fetch(`${server.base}/v1/opencode/config`);
  assert.equal(anonymous.status, 401);

  const created = await fetch(`${server.base}/.well-known/opencode/device`, { method: "POST" });
  assert.equal(created.status, 201);
  const authorization = (await created.json()) as any;
  assert.equal(authorization.verification_uri, "https://app.example.com/opencode/device");

  const pending = await fetch(`${server.base}/.well-known/opencode/device/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ device_code: authorization.device_code }),
  });
  assert.equal(pending.status, 400);
  assert.equal(((await pending.json()) as any).error, "authorization_pending");

  const guessed = await fetch(`${server.base}/admin/opencode/device/approve`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ code: "ZZZZ-ZZZZ" }),
  });
  assert.equal(guessed.status, 404);
  // A rejected code never mints a credential that would then be revoked.
  assert.equal(store.keys.length, 0);

  const approved = await fetch(`${server.base}/admin/opencode/device/approve`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ code: authorization.user_code }),
  });
  assert.equal(approved.status, 201);
  assert.equal(store.keys.length, 1);
  assert.equal(store.keys[0]!.ownerId, "usr_member");
  assert.equal(store.keys[0]!.application, "opencode");
  assert.match(store.keys[0]!.key, /^mv_/u);

  const issued = await fetch(`${server.base}/.well-known/opencode/device/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ device_code: authorization.device_code }),
  });
  assert.equal(issued.status, 200);
  assert.equal(((await issued.json()) as any).api_key, store.keys[0]!.key);

  const replayed = await fetch(`${server.base}/.well-known/opencode/device/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ device_code: authorization.device_code }),
  });
  assert.equal(replayed.status, 400);

  const config = await fetch(`${server.base}/v1/opencode/config`, {
    headers: { authorization: `Bearer ${store.keys[0]!.key}` },
  });
  assert.equal(config.status, 200);
  const configBody = (await config.json()) as any;
  assert.deepEqual(configBody.providers.multivibe.settings, { baseURL: "https://app.example.com/v1" });
  assert.equal(configBody.providers.multivibe.models["glm-4.6"].limit.context, 128000);

  const page = await fetch(`${server.base}/opencode/device?code=ABCD-EFGH`);
  assert.equal(page.status, 200);
  const pageHtml = await page.text();
  assert.match(pageHtml, /Authorize OpenCode/u);
  // A code in the URL must not prefill the form.
  assert.equal(pageHtml.includes('value="ABCD-EFGH"'), false);
});

test("the generated auth command prints the key and stores it for plugins", async (t) => {
  const store = deviceStore();
  const devices = new OpenCodeDeviceAuthorizations({ now: () => NOW, intervalSeconds: 1 });
  const options = {
    store,
    edgeBaseUrl: "http://127.0.0.1:9",
    publicOrigin: "http://127.0.0.1:1",
    devices,
    memberForRequest: () => ({ userId: "usr_member" }),
    now: () => NOW,
  };
  const app = express();
  app.use(express.json());
  app.use(createOpenCodeProvisioningRouter(options));
  app.use("/admin/opencode", createOpenCodeApprovalRouter(options));
  const server = await listen(app);
  t.after(server.close);

  const command = openCodeAuthCommand(server.base);
  const configHome = await (await import("node:fs/promises")).mkdtemp(
    `${process.env.TMPDIR ?? "/tmp"}/multivibe-opencode-auth-`,
  );
  t.after(() => import("node:fs/promises").then((fs) => fs.rm(configHome, { recursive: true, force: true })));

  const { spawn } = await import("node:child_process");
  const child = spawn(command[0]!, command.slice(1), {
    env: { ...process.env, XDG_CONFIG_HOME: configHome },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
    const code = stderr.match(/code: ([A-Z0-9-]{9})/u)?.[1];
    if (!code) return;
    child.stderr.removeAllListeners("data");
    void fetch(`${server.base}/admin/opencode/device/approve`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ code }),
    });
  });
  child.stdout.setEncoding("utf8");
  let stdout = "";
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  const exitCode = await new Promise<number | null>((resolve) => child.on("close", resolve));
  assert.equal(exitCode, 0, stderr);
  assert.match(stdout, /^mv_/u);
  assert.equal(stdout, store.keys[0]!.key);

  const fs = await import("node:fs/promises");
  const stored = JSON.parse(await fs.readFile(`${configHome}/multivibe/opencode.json`, "utf8"));
  assert.deepEqual(stored, { baseUrl: server.base, apiKey: store.keys[0]!.key });
  const mode = (await fs.stat(`${configHome}/multivibe/opencode.json`)).mode & 0o777;
  assert.equal(mode, 0o600);
});

test("approval and denial require a member and denial never mints a key", async (t) => {
  const store = deviceStore();
  const devices = new OpenCodeDeviceAuthorizations({ now: () => NOW, intervalSeconds: 1 });
  let signedIn = false;
  const options = {
    store,
    edgeBaseUrl: "http://127.0.0.1:9",
    publicOrigin: "https://app.example.com",
    devices,
    memberForRequest: () => (signedIn ? { userId: "usr_member" } : null),
    now: () => NOW,
  };
  const app = express();
  app.use(express.json());
  app.use("/admin/opencode", createOpenCodeApprovalRouter(options));
  const server = await listen(app);
  t.after(server.close);

  const authorization = devices.create();
  const anonymous = await fetch(`${server.base}/admin/opencode/device/approve`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ code: authorization.userCode }),
  });
  assert.equal(anonymous.status, 401);
  assert.equal(store.keys.length, 0);

  signedIn = true;
  const denied = await fetch(`${server.base}/admin/opencode/device/deny`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ code: authorization.userCode }),
  });
  assert.equal(denied.status, 200);
  assert.deepEqual(devices.poll(authorization.deviceCode), { status: "denied" });
  assert.equal(store.keys.length, 0);

  const second = devices.create();
  const approved = await fetch(`${server.base}/admin/opencode/device/approve`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ code: second.userCode }),
  });
  assert.equal(approved.status, 201);
  assert.equal(store.keys.length, 1);

  const lateDeny = await fetch(`${server.base}/admin/opencode/device/deny`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ code: second.userCode }),
  });
  assert.equal(lateDeny.status, 409);
  assert.equal(store.keys.length, 1, "a live key is not revoked by a late denial");
});

test("the approval page refuses to be framed", async (t) => {
  const store = deviceStore();
  const devices = new OpenCodeDeviceAuthorizations({ now: () => NOW });
  const options = {
    store,
    edgeBaseUrl: "http://127.0.0.1:9",
    publicOrigin: "https://app.example.com",
    devices,
    memberForRequest: () => ({ userId: "usr_member" }),
    now: () => NOW,
  };
  const app = express();
  app.use(createOpenCodeProvisioningRouter(options));
  const server = await listen(app);
  t.after(server.close);

  const page = await fetch(`${server.base}/opencode/device`);
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/u);
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
});

test("a denial of an expired code reports the expiry instead of a rejection", async (t) => {
  const store = deviceStore();
  let clock = NOW;
  const devices = new OpenCodeDeviceAuthorizations({ now: () => clock, intervalSeconds: 1 });
  const options = {
    store,
    edgeBaseUrl: "http://127.0.0.1:9",
    publicOrigin: "https://app.example.com",
    devices,
    memberForRequest: () => ({ userId: "usr_member" }),
    now: () => clock,
  };
  const app = express();
  app.use(express.json());
  app.use("/admin/opencode", createOpenCodeApprovalRouter(options));
  const server = await listen(app);
  t.after(server.close);

  const authorization = devices.create();
  clock += 11 * 60 * 1000;
  const response = await fetch(`${server.base}/admin/opencode/device/deny`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ code: authorization.userCode }),
  });
  assert.equal(response.status, 409);
  assert.match(((await response.json()) as any).error, /expired/u);
});
