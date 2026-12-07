/**
 * MultiVibe notification client for OpenCode.
 *
 * Kept independent of `@opencode/plugin/tui` so it can be tested without the
 * OpenCode runtime: the TUI entry only adapts these callbacks to toasts and
 * system notifications.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export const DEFAULT_BASE_URL = "https://api.multivibe.cloud";
export const CLIENT_CONFIG_PATH = "~/.config/multivibe/opencode.json";

function configDirectory(env = process.env) {
  const base = env.XDG_CONFIG_HOME
    ? path.join(env.XDG_CONFIG_HOME, "multivibe")
    : path.join(os.homedir(), ".config", "multivibe");
  return base;
}

function normalizeBaseUrl(value) {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

/**
 * Resolves the API key and origin the stream uses.
 *
 * Precedence: plugin options, then environment, then the file the auth command
 * writes. The file is what makes `opencode auth login <origin>` enough: the
 * same key the provider uses is reused here without asking twice.
 */
export function loadClientConfig(input = {}) {
  const env = input.env ?? process.env;
  const options = input.options ?? {};
  const file = input.configPath ?? path.join(configDirectory(env), "opencode.json");
  let stored = {};
  try {
    stored = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    stored = {};
  }
  const apiKey =
    (typeof options.apiKey === "string" && options.apiKey.trim()) ||
    (typeof env.MULTIVIBE_API_KEY === "string" && env.MULTIVIBE_API_KEY.trim()) ||
    (typeof stored.apiKey === "string" && stored.apiKey.trim()) ||
    undefined;
  if (!apiKey) return undefined;
  const baseUrl =
    normalizeBaseUrl(options.baseUrl) ??
    normalizeBaseUrl(env.MULTIVIBE_BASE_URL) ??
    normalizeBaseUrl(stored.baseUrl) ??
    DEFAULT_BASE_URL;
  return { apiKey, baseUrl, configPath: file };
}

/**
 * Incremental SSE parser. `feed` returns the complete frames it saw and keeps
 * the trailing partial frame for the next chunk, so a frame split across
 * network reads is never dropped.
 */
export function createSseParser() {
  let buffer = "";
  return {
    feed(chunk) {
      buffer += chunk;
      const frames = [];
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const frame = { event: "message", data: "", id: undefined };
        for (const line of raw.split("\n")) {
          if (!line || line.startsWith(":")) continue;
          const separator = line.indexOf(":");
          const field = separator < 0 ? line : line.slice(0, separator);
          const value = separator < 0 ? "" : line.slice(separator + 1).replace(/^ /u, "");
          if (field === "event") frame.event = value;
          else if (field === "data") frame.data = frame.data ? `${frame.data}\n${value}` : value;
          else if (field === "id") frame.id = value;
        }
        // `retry:` and comment-only frames carry no event; they are control
        // data, not something a callback should ever see.
        if (frame.data || frame.event !== "message") frames.push(frame);
        boundary = buffer.indexOf("\n\n");
      }
      return frames;
    },
    get pending() {
      return buffer;
    },
  };
}

/**
 * Streams notifications until the returned function is called.
 *
 * A dropped connection is retried with a bounded backoff. The snapshot that
 * every connection starts with only seeds the seen set: replaying a reconnect
 * must not repeat a toast the member already dismissed.
 */
export function startNotificationStream(input) {
  const baseUrl = normalizeBaseUrl(input.baseUrl) ?? DEFAULT_BASE_URL;
  const { apiKey, onNotification, onError, fetchImpl = fetch } = input;
  const seen = new Set(input.seenIds ?? []);
  const maxSeen = 200;
  let stopped = false;
  let controller;
  let timer;
  let attempt = 0;

  const remember = (id) => {
    if (!id) return false;
    if (seen.has(id)) return false;
    seen.add(id);
    if (seen.size > maxSeen) {
      const oldest = seen.values().next().value;
      seen.delete(oldest);
    }
    return true;
  };

  const schedule = (delay) => {
    if (stopped) return;
    timer = setTimeout(() => {
      void connect();
    }, delay);
    timer.unref?.();
  };

  const connect = async () => {
    if (stopped) return;
    controller = new AbortController();
    let failure;
    let clean = false;
    let openedAt = 0;
    try {
      const response = await fetchImpl(`${baseUrl}/v1/notifications/stream`, {
        headers: { authorization: `Bearer ${apiKey}`, accept: "text/event-stream" },
        signal: controller.signal,
      });
      if (!response.ok) {
        const error = new Error(`MultiVibe notifications returned ${response.status}`);
        error.status = response.status;
        throw error;
      }
      attempt = 0;
      openedAt = Date.now();
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = createSseParser();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        for (const frame of parser.feed(decoder.decode(chunk.value, { stream: true }))) {
          let payload;
          try {
            payload = JSON.parse(frame.data);
          } catch {
            continue;
          }
          if (frame.event === "snapshot") {
            for (const notification of payload.notifications ?? []) remember(notification.id);
            continue;
          }
          if (frame.event !== "notification") continue;
          if (!remember(payload.id)) continue;
          try {
            onNotification?.(payload);
          } catch {
            // A failing display must not kill the stream.
          }
        }
      }
      clean = true;
    } catch (error) {
      failure = error;
    }
    if (stopped) return;
    if (failure?.status === 401 || failure?.status === 403) {
      // A revoked or expired key will never recover by retrying; stop polling
      // the instance and let the plugin be reloaded after a new login.
      onError?.(failure);
      return;
    }
    if (clean && Date.now() - openedAt > 5_000) {
      // The server ends a stream at its lifetime so the client re-authenticates;
      // reconnecting at once keeps the gap short without a hot loop. An instant
      // clean close is a broken endpoint, not a lifetime expiry, and falls
      // through to the backoff so it cannot turn into one request per second.
      attempt = 0;
      schedule(1_000);
      return;
    }
    attempt += 1;
    if (attempt === 1) onError?.(failure);
    schedule(Math.min(60_000, 2_000 * 2 ** Math.min(attempt, 5)));
  };

  void connect();

  return function stop() {
    stopped = true;
    if (timer) clearTimeout(timer);
    controller?.abort();
  };
}
