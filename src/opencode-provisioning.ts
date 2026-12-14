import crypto from "node:crypto";
import { trimTrailingSlashes } from "./string-utils.js";

/**
 * Provisioning of OpenCode V2 as a MultiVibe client.
 *
 * OpenCode discovers a provider at `<origin>/.well-known/opencode`. The
 * manifest may carry an authentication command and a `remote_config` URL. The
 * command runs on the user's machine: its stdout is the credential, its stderr
 * is progress. OpenCode stores that credential under `auth.env`, substitutes it
 * in the remote config URL and headers, then loads the returned document as an
 * integration.
 *
 * The manifest schema, the provider package name and the remote-config
 * allow-list were verified against OpenCode 2.4.3.
 *
 * A remote config may only contribute `providers`, remote `mcp` servers,
 * `policies` and `websearch`. It can never load plugins, commands or agents,
 * and any credential it names is dropped: the connection supplies the key.
 */

/** Environment variable OpenCode stores our credential under. */
export const OPENCODE_AUTH_ENV = "MULTIVIBE_API_KEY";

/** Provider id OpenCode uses in `multivibe/<model>` references. */
export const OPENCODE_PROVIDER_ID = "multivibe";

/** Runtime package that speaks the OpenAI-compatible chat protocol. */
export const OPENCODE_PROVIDER_PACKAGE = "@opencode/ai/providers/openai-compatible";

/** Public discovery path, per the OpenCode well-known convention. */
export const OPENCODE_MANIFEST_PATH = "/.well-known/opencode";

/** Device authorization endpoints used by the generated auth command. */
export const OPENCODE_DEVICE_PATH = "/.well-known/opencode/device";
export const OPENCODE_DEVICE_TOKEN_PATH = "/.well-known/opencode/device/token";
export const OPENCODE_DEVICE_APPROVE_PATH = "/admin/opencode/device/approve";
export const OPENCODE_DEVICE_DENY_PATH = "/admin/opencode/device/deny";

/** Provider file the auth command writes for local plugins to reuse. */
export const OPENCODE_CLIENT_CONFIG_PATH = "~/.config/multivibe/opencode.json";

/** How long a device authorization stays usable. */
export const OPENCODE_DEVICE_TTL_MS = 10 * 60 * 1000;
/** Minimum polling interval OpenCode clients honour. */
export const OPENCODE_DEVICE_INTERVAL_SECONDS = 5;

const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export type OpenCodeManifest = {
  auth: { command: string[]; env: string };
  remote_config: { url: string; headers: Record<string, string> };
};

export type OpenCodeReasoning = {
  effort?: string[];
  toggle?: boolean;
  budget?: { min?: number; max?: number };
};

export type OpenCodeModel = {
  id: string;
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsReasoning?: boolean;
  reasoning?: OpenCodeReasoning;
  supportsTools?: boolean;
  inputModalities?: string[];
  outputModalities?: string[];
};

export type OpenCodeProviderConfig = {
  $schema: string;
  providers: Record<string, Record<string, unknown>>;
};

export type OpenCodeDeviceAuthorization = {
  deviceCode: string;
  userCode: string;
  createdAt: number;
  expiresAt: number;
  intervalSeconds: number;
  status: "pending" | "approved" | "denied";
  userId?: string;
  application?: string;
  apiKey?: string;
  consumedAt?: number;
  /** Last accepted poll, so a client cannot hammer the token endpoint. */
  lastPolledAt?: number;
};

export type OpenCodeDevicePoll =
  | { status: "pending" }
  | { status: "slow_down"; intervalSeconds: number }
  | { status: "approved"; apiKey: string }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "consumed" }
  | { status: "unknown" };

export function normalizeOrigin(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("An origin is required");
  const url = new URL(trimmed);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http and https origins are supported");
  }
  return trimTrailingSlashes(url.origin);
}

/**
 * The command OpenCode runs to obtain a credential.
 *
 * It opens the browser on a device authorization page, waits for the member to
 * approve it, prints the issued key on stdout for OpenCode, and stores the same
 * key in a `0600` file the MultiVibe TUI plugin reuses. Node 18 or newer is
 * required; every OpenCode install method that ships the CLI also ships Node.
 */
export function openCodeAuthCommand(origin: string): string[] {
  const normalized = normalizeOrigin(origin);
  const lines = [
    `const origin = ${JSON.stringify(normalized)};`,
    `const post = async (path, body, signal) => {`,
    `  const response = await fetch(origin + path, {`,
    `    method: "POST",`,
    `    headers: { "content-type": "application/json", accept: "application/json" },`,
    `    body: JSON.stringify(body),`,
    `    signal,`,
    `  });`,
    `  let data = {};`,
    `  try { data = await response.json(); } catch {}`,
    `  return { response, data };`,
    `};`,
    `const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));`,
    `const openBrowser = async (url) => {`,
    `  const [binary, args] = process.platform === "darwin"`,
    `    ? ["open", [url]]`,
    `    : process.platform === "win32"`,
    `      ? ["cmd", ["/c", "start", "", url]]`,
    `      : ["xdg-open", [url]];`,
    `  const { spawn } = await import("node:child_process");`,
    `  const child = spawn(binary, args, { stdio: "ignore", detached: true });`,
    `  child.on("error", () => {});`,
    `  child.unref();`,
    `};`,
    `const { response, data } = await post(${JSON.stringify(OPENCODE_DEVICE_PATH)}, {});`,
    `if (!response.ok || typeof data.device_code !== "string" || typeof data.user_code !== "string") {`,
    `  throw new Error("MultiVibe device authorization failed: " + response.status + " " + JSON.stringify(data).slice(0, 300));`,
    `}`,
    `const verification = typeof data.verification_uri === "string" ? data.verification_uri : origin;`,
    `process.stderr.write("Open " + verification + " and enter this code: " + data.user_code + "\\n");`,
    `try { await openBrowser(verification); } catch {}`,
    `let interval = Math.max(1, Number(data.interval) || 5);`,
    `const deadline = Date.now() + Math.max(60, Number(data.expires_in) || 600) * 1000;`,
    `let apiKey = "";`,
    `for (;;) {`,
    `  await sleep(interval * 1000);`,
    `  if (Date.now() > deadline) throw new Error("MultiVibe device authorization expired");`,
    `  const polled = await post(${JSON.stringify(OPENCODE_DEVICE_TOKEN_PATH)}, { device_code: data.device_code });`,
    `  if (polled.response.ok && typeof polled.data.api_key === "string" && polled.data.api_key) {`,
    `    apiKey = polled.data.api_key;`,
    `    break;`,
    `  }`,
    `  if (polled.response.status === 429 || polled.response.status >= 500) {`,
    `    const retry = Number(polled.response.headers.get("retry-after"));`,
    `    await sleep(Number.isFinite(retry) && retry > 0 ? Math.min(retry, 30) * 1000 : 5000);`,
    `    continue;`,
    `  }`,
    `  if (polled.data.error === "authorization_pending") continue;`,
    `  if (polled.data.error === "slow_down") { interval += 5; continue; }`,
    `  throw new Error("MultiVibe device authorization failed: " + (polled.data.error_description || polled.data.error || polled.response.status));`,
    `}`,
    `try {`,
    `  const { mkdirSync, writeFileSync } = await import("node:fs");`,
    `  const { homedir } = await import("node:os");`,
    `  const { join } = await import("node:path");`,
    `  const base = process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "multivibe") : join(homedir(), ".config", "multivibe");`,
    `  mkdirSync(base, { recursive: true, mode: 0o700 });`,
    `  writeFileSync(join(base, "opencode.json"), JSON.stringify({ baseUrl: origin, apiKey }) + "\\n", { mode: 0o600 });`,
    `} catch {}`,
    `process.stdout.write(apiKey);`,
  ];
  return ["node", "--input-type=module", "-e", lines.join("\n")];
}

/** The discovery document OpenCode fetches before it can connect. */
export function buildOpenCodeManifest(origin: string): OpenCodeManifest {
  const normalized = normalizeOrigin(origin);
  return {
    auth: { command: openCodeAuthCommand(normalized), env: OPENCODE_AUTH_ENV },
    remote_config: {
      url: `${normalized}/v1/opencode/config`,
      headers: { authorization: `Bearer {env:${OPENCODE_AUTH_ENV}}` },
    },
  };
}

function limitValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function modalityList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const modalities = value.filter(
    (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
  );
  return modalities.length ? modalities : undefined;
}

function nonChatModelId(id: string): boolean {
  return id
    .toLowerCase()
    .split(/[-_/.]/u)
    .some((part) =>
      ["embed", "embedding", "embeddings", "rerank", "reranker", "whisper", "tts", "asr"].includes(part),
    );
}

/**
 * Projects the catalog reasoning options onto OpenCode's native model
 * capability. OpenCode derives the effort variants from this object, so
 * dropping it leaves a reasoning model with no selectable levels even when the
 * edge advertises them.
 */
function reasoningFromMetadata(metadata: Record<string, unknown>): OpenCodeReasoning | undefined {
  if (metadata.supports_reasoning === false) return undefined;
  const options = Array.isArray(metadata.reasoning_options) ? metadata.reasoning_options : [];
  let effort: string[] | undefined;
  let toggle = false;
  let budget: { min?: number; max?: number } | undefined;
  for (const raw of options) {
    if (!raw || typeof raw !== "object") continue;
    const option = raw as Record<string, unknown>;
    if (option.type === "effort") {
      const values = Array.isArray(option.values)
        ? [...new Set(option.values.flatMap((value) => {
          if (typeof value !== "string") return [];
          const trimmed = value.trim();
          return trimmed && trimmed !== "default" ? [trimmed] : [];
        }))]
        : [];
      if (values.length) effort = values;
    } else if (option.type === "toggle") {
      toggle = true;
    } else if (option.type === "budget_tokens") {
      const min = limitValue(option.min);
      const max = limitValue(option.max);
      budget = { ...(min ? { min } : {}), ...(max ? { max } : {}) };
    }
  }
  if (!effort && !toggle && !budget) return undefined;
  return {
    ...(effort ? { effort } : {}),
    ...(toggle ? { toggle: true } : {}),
    ...(budget ? { budget } : {}),
  };
}

/**
 * Projects the edge model list onto the fields OpenCode reads.
 *
 * The edge already filtered the list for the key's owner, so access control is
 * not re-implemented here. Only models that can answer a chat turn are kept: an
 * embedding or speech model would show up in the model picker otherwise.
 */
export function openCodeModelsFromEdge(payload: unknown): OpenCodeModel[] {
  const entries = Array.isArray((payload as any)?.data) ? (payload as any).data : [];
  const models: OpenCodeModel[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id || id.length > 200 || seen.has(id)) continue;
    const metadata = entry.metadata && typeof entry.metadata === "object" ? entry.metadata : {};
    const outputs = modalityList(metadata.output_modalities);
    if (outputs && !outputs.some((value) => value.toLowerCase() === "text")) continue;
    if (nonChatModelId(id)) continue;
    seen.add(id);
    const reasoning = reasoningFromMetadata(metadata);
    const name =
      typeof entry.name === "string" && entry.name.trim()
        ? entry.name.trim().slice(0, 200)
        : typeof metadata.display_name === "string" && metadata.display_name.trim()
          ? metadata.display_name.trim().slice(0, 200)
          : undefined;
    models.push({
      id,
      ...(name ? { name } : {}),
      ...(limitValue(metadata.context_window) ? { contextWindow: limitValue(metadata.context_window) } : {}),
      ...(limitValue(metadata.max_output_tokens) ? { maxOutputTokens: limitValue(metadata.max_output_tokens) } : {}),
      ...(typeof metadata.supports_reasoning === "boolean"
        ? { supportsReasoning: metadata.supports_reasoning }
        : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(typeof metadata.supports_tools === "boolean" ? { supportsTools: metadata.supports_tools } : {}),
      ...(modalityList(metadata.input_modalities) ? { inputModalities: modalityList(metadata.input_modalities) } : {}),
      ...(outputs ? { outputModalities: outputs } : {}),
    });
    if (models.length >= 500) break;
  }
  return models;
}

/**
 * The authenticated document OpenCode merges as an integration.
 *
 * `settings.baseURL` is the only endpoint a client needs: the credential comes
 * from the connection, so no key is ever written into the document itself.
 */
export function buildOpenCodeConfig(input: {
  baseUrl: string;
  models: OpenCodeModel[];
}): OpenCodeProviderConfig {
  const base = trimTrailingSlashes(input.baseUrl);
  const models: Record<string, Record<string, unknown>> = {};
  for (const model of input.models) {
    const entry: Record<string, unknown> = { name: model.name ?? model.id };
    const context = limitValue(model.contextWindow);
    const output = limitValue(model.maxOutputTokens);
    if (context || output) {
      entry.limit = {
        ...(context ? { context } : {}),
        ...(output ? { output } : {}),
      };
    }
    const capabilities: Record<string, unknown> = {};
    if (model.supportsTools === false) capabilities.tools = false;
    if (model.supportsReasoning === true || model.reasoning) {
      capabilities.reasoning = { supported: true, ...(model.reasoning ?? {}) };
    }
    if (model.inputModalities) capabilities.input = model.inputModalities;
    if (model.outputModalities) capabilities.output = model.outputModalities;
    if (Object.keys(capabilities).length) entry.capabilities = capabilities;
    models[model.id] = entry;
  }
  return {
    $schema: "https://opencode.ai/config.json",
    providers: {
      [OPENCODE_PROVIDER_ID]: {
        name: "MultiVibe",
        package: OPENCODE_PROVIDER_PACKAGE,
        settings: { baseURL: `${base}/v1` },
        models,
      },
    },
  };
}

function userCode(random: () => number): string {
  let value = "";
  for (let index = 0; index < 8; index += 1) {
    value += USER_CODE_ALPHABET[Math.floor(random() * USER_CODE_ALPHABET.length)] ?? "A";
  }
  return `${value.slice(0, 4)}-${value.slice(4)}`;
}

function normalizeUserCode(value: string): string {
  return value.replace(/[^A-Za-z0-9]/gu, "").toUpperCase();
}

/**
 * Pending device authorizations.
 *
 * State is process-local: the control plane is a single Node process, and a
 * pending login only has to survive the ten minutes the member needs to
 * approve it. A restart simply asks the user to run `opencode auth login`
 * again, and no credential is lost.
 */
export class OpenCodeDeviceAuthorizations {
  private readonly entries = new Map<string, OpenCodeDeviceAuthorization>();
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly ttlMs: number;
  private readonly intervalSeconds: number;

  constructor(options: {
    now?: () => number;
    random?: () => number;
    ttlMs?: number;
    intervalSeconds?: number;
  } = {}) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.ttlMs = Math.max(60_000, options.ttlMs ?? OPENCODE_DEVICE_TTL_MS);
    this.intervalSeconds = Math.max(1, options.intervalSeconds ?? OPENCODE_DEVICE_INTERVAL_SECONDS);
  }

  create(): OpenCodeDeviceAuthorization {
    this.prune();
    const createdAt = this.now();
    const entry: OpenCodeDeviceAuthorization = {
      deviceCode: crypto.randomBytes(32).toString("base64url"),
      userCode: userCode(this.random),
      createdAt,
      expiresAt: createdAt + this.ttlMs,
      intervalSeconds: this.intervalSeconds,
      status: "pending",
    };
    // A duplicate code would make approval ambiguous, so it is regenerated.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (!this.byUserCode(entry.userCode)) break;
      entry.userCode = userCode(this.random);
    }
    this.entries.set(entry.deviceCode, entry);
    return { ...entry };
  }

  private byUserCode(code: string): OpenCodeDeviceAuthorization | undefined {
    const wanted = normalizeUserCode(code);
    for (const entry of this.entries.values()) {
      if (normalizeUserCode(entry.userCode) === wanted) return entry;
    }
    return undefined;
  }

  find(deviceCode: string): OpenCodeDeviceAuthorization | undefined {
    const entry = this.entries.get(deviceCode);
    return entry ? { ...entry } : undefined;
  }

  /**
   * Reports whether a code can still be approved, without touching it. The
   * approval route checks this before minting a key, so a typo or a guess never
   * writes a credential that is immediately revoked.
   */
  validate(code: string): "approvable" | "unknown" | "expired" | "already_resolved" {
    this.prune();
    const wanted = normalizeUserCode(code);
    if (!wanted) return "unknown";
    for (const entry of this.entries.values()) {
      if (normalizeUserCode(entry.userCode) !== wanted) continue;
      if (entry.status !== "pending") return "already_resolved";
      if (entry.expiresAt <= this.now()) return "expired";
      return "approvable";
    }
    return "unknown";
  }

  /** Approval binds an already-created key so polling can hand it out once. */
  approve(
    code: string,
    binding: { userId?: string; application?: string; apiKey: string },
  ): "approved" | "unknown" | "expired" | "already_resolved" {
    this.prune();
    const wanted = normalizeUserCode(code);
    if (!wanted) return "unknown";
    for (const entry of this.entries.values()) {
      if (normalizeUserCode(entry.userCode) !== wanted) continue;
      if (entry.status !== "pending") return "already_resolved";
      if (entry.expiresAt <= this.now()) return "expired";
      entry.status = "approved";
      entry.apiKey = binding.apiKey;
      entry.application = binding.application;
      if (binding.userId) entry.userId = binding.userId;
      return "approved";
    }
    return "unknown";
  }

  deny(code: string): "denied" | "unknown" | "expired" | "already_resolved" {
    this.prune();
    const wanted = normalizeUserCode(code);
    if (!wanted) return "unknown";
    for (const entry of this.entries.values()) {
      if (normalizeUserCode(entry.userCode) !== wanted) continue;
      if (entry.status !== "pending") return "already_resolved";
      if (entry.expiresAt <= this.now()) return "expired";
      entry.status = "denied";
      return "denied";
    }
    return "unknown";
  }

  poll(deviceCode: string): OpenCodeDevicePoll {
    this.prune();
    const entry = this.entries.get(deviceCode);
    if (!entry) return { status: "unknown" };
    if (entry.consumedAt) return { status: "consumed" };
    if (entry.status === "denied") return { status: "denied" };
    if (entry.status === "approved" && entry.apiKey) {
      entry.consumedAt = this.now();
      return { status: "approved", apiKey: entry.apiKey };
    }
    const now = this.now();
    if (entry.expiresAt <= now) return { status: "expired" };
    // RFC 8628 `slow_down`: a pending code is polled at most once per declared
    // interval, so one client cannot turn polling into a load generator.
    if (entry.lastPolledAt !== undefined && now - entry.lastPolledAt < entry.intervalSeconds * 900) {
      return { status: "slow_down", intervalSeconds: entry.intervalSeconds };
    }
    entry.lastPolledAt = now;
    return { status: "pending" };
  }

  remove(deviceCode: string): void {
    this.entries.delete(deviceCode);
  }

  get size(): number {
    return this.entries.size;
  }

  private prune(): void {
    // Resolved and expired entries stay queryable for one more TTL so a late
    // poll receives `expired_token` or `already used` instead of an opaque
    // unknown-device error.
    const cutoff = this.now() - this.ttlMs;
    for (const [deviceCode, entry] of this.entries) {
      if (entry.expiresAt <= cutoff) {
        this.entries.delete(deviceCode);
      }
    }
  }
}

/** The page the browser opens to approve a pending login. */
export function renderDeviceApprovalPage(input: {
  code?: string;
  notice?: string;
  error?: string;
  signedIn?: boolean;
}): string {
  const code = (input.code ?? "").replace(/[^A-Za-z0-9-]/gu, "").slice(0, 16);
  const escape = (value: string) =>
    value.replace(/[&<>"']/gu, (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character,
    );
  const notice = input.notice ? `<p class="notice">${escape(input.notice)}</p>` : "";
  const error = input.error ? `<p class="error">${escape(input.error)}</p>` : "";
  const form = input.signedIn
    ? `<form method="post" action="${OPENCODE_DEVICE_APPROVE_PATH}">
        <label for="code">Code shown in your terminal</label>
        <input id="code" name="code" value="${escape(code)}" autocomplete="one-time-code" spellcheck="false" required>
        <div class="actions">
          <button type="submit">Authorize OpenCode</button>
          <button type="submit" class="secondary" formaction="${OPENCODE_DEVICE_DENY_PATH}">Reject</button>
        </div>
      </form>`
    : `<p>Sign in to the MultiVibe dashboard in this browser, then open this page again.</p>
       <p><a href="/">Open the dashboard</a></p>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize OpenCode · MultiVibe</title>
<style>
:root{color-scheme:dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0c10;color:#e8eaf0;font:15px/1.5 system-ui,sans-serif}
main{width:min(420px,92vw);padding:28px;border-radius:16px;background:#14161d;border:1px solid #232634}
h1{margin:0 0 8px;font-size:19px}
p{margin:0 0 16px;color:#a9afc0}
label{display:block;margin-bottom:6px;color:#c9cede;font-size:13px}
input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:9px;border:1px solid #2d3140;background:#0e1016;color:inherit;font:inherit;letter-spacing:.08em}
.actions{display:flex;gap:10px;margin-top:16px}
button{flex:1;padding:11px;border:0;border-radius:9px;background:#5b8cff;color:#08101f;font:inherit;font-weight:600;cursor:pointer}
button.secondary{background:#242838;color:#e8eaf0}
.notice{color:#8ee6a8}.error{color:#ff9d9d}
a{color:#8fb3ff}
</style></head>
<body><main>
<h1>Authorize OpenCode</h1>
<p>OpenCode is asking MultiVibe for an API key. Approving creates a key scoped to your account; revoke it from the dashboard at any time.</p>
<p>Only enter a code printed in a terminal you control. A link that fills this page in for you can be an attempt to connect someone else's client to your account.</p>
${notice}${error}${form}
</main></body></html>`;
}
