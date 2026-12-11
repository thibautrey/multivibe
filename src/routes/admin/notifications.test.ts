import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { createAdminNotificationsRouter } from "./notifications.js";
import { NotificationDeliveryLog } from "../../notifications/deliveries.js";
import { NotificationCenter } from "../../notifications/center.js";
import type { EmailMessage, EmailTransport } from "../../notifications/types.js";
import {
  readNotificationCredentials,
  writeNotificationCredentials,
} from "../../notifications/credentials.js";
import { resetGmailTokenCache } from "../../notifications/google.js";
import type { SmtpConfig } from "../../notifications/config.js";

const NOW = Date.UTC(2026, 10, 27, 9);

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "mv-notify-"));
}

function fakeStore(settings: Record<string, unknown> = {}) {
  return {
    getSettings: async () => ({ ...settings }),
    patchSettings: async (patch: Record<string, unknown>) => {
      Object.assign(settings, patch);
      return { ...settings };
    },
    findUser: async (id: string) =>
      id === "usr_admin"
        ? {
            id,
            email: "admin@example.test",
            name: "Admin",
            role: "admin" as const,
            status: "active" as const,
            createdAt: NOW,
            updatedAt: NOW,
            quota: { period: "month" as const },
            usage: { periodStart: undefined, requests: 0, tokens: 0, costUsd: 0 },
          }
        : undefined,
  };
}

function googleFetch(calls: { url: string; init?: RequestInit }[]) {
  return async (input: string, init?: RequestInit) => {
    calls.push({ url: input, init });
    if (input === "https://oauth2.googleapis.com/token") {
      return new Response(
        JSON.stringify({
          access_token: "access-1",
          refresh_token: "refresh-1",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (input === "https://openidconnect.googleapis.com/v1/userinfo") {
      return new Response(
        JSON.stringify({ email: "Alerts@Example.com", email_verified: true }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ id: "gmail-1" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

async function withServer(
  run: (input: {
    baseUrl: string;
    credentialsPath: string;
    sent: EmailMessage[];
    calls: { url: string; init?: RequestInit }[];
    deliveryLog: NotificationDeliveryLog;
    center: NotificationCenter;
    settings: Record<string, unknown>;
  }) => Promise<void>,
  env?: SmtpConfig,
): Promise<void> {
  const settings: Record<string, unknown> = {};
  const dir = await tempDir();
  const credentialsPath = path.join(dir, "notification-credentials.json");
  const deliveryLog = new NotificationDeliveryLog(
    path.join(dir, "notification-deliveries.jsonl"),
  );
  const sent: EmailMessage[] = [];
  const calls: { url: string; init?: RequestInit }[] = [];
  const transport: EmailTransport = {
    async send(message) {
      sent.push(message);
      return { messageId: "test-transport-1" };
    },
  };
  resetGmailTokenCache();
  const center = new NotificationCenter({ now: () => NOW });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.auth = { role: "admin", userId: "usr_admin", via: "token" };
    next();
  });
  app.use(
    "/admin/notifications",
    createAdminNotificationsRouter({
      store: fakeStore(settings) as never,
      credentialsPath,
      loadLocale: async () => settings.locale as "en" | "fr" | undefined,
      now: () => NOW,
      fetchImpl: googleFetch(calls),
      transport,
      deliveryLog,
      center,
      ...(env ? { env } : {}),
    }),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  try {
    const address = server.address() as AddressInfo;
    await run({
      baseUrl: `http://127.0.0.1:${address.port}`,
      credentialsPath,
      sent,
      calls,
      deliveryLog,
      center,
      settings,
    });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

async function put(baseUrl: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/admin/notifications`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const SECRET = "gmail-client-secret-value";

test("status starts from SMTP, never exposes a secret and names the callback URL", async () => {
  await withServer(async ({ baseUrl }) => {
    const response = await fetch(`${baseUrl}/admin/notifications`);
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.equal(text.includes(SECRET), false);
    const body = JSON.parse(text) as any;
    assert.equal(body.notifications.provider, "smtp");
    assert.equal(body.notifications.enabled, false);
    assert.equal(body.notifications.gmail.hasClientSecret, false);
    assert.equal(body.notifications.gmail.hasRefreshToken, false);
    assert.match(
      body.notifications.redirectUri,
      /^http:\/\/127\.0\.0\.1:\d+\/admin\/notifications\/google\/callback$/,
    );
    assert.equal(body.notifications.effective.ready, false);
  });
});

test("an environment SMTP relay is reported until the dashboard settings exist", async () => {
  await withServer(async ({ baseUrl }) => {
    const body = (await (await fetch(`${baseUrl}/admin/notifications`)).json()) as any;
    // No file yet: the panel must show the relay that actually delivers,
    // otherwise the first save would silently disable it.
    assert.equal(body.notifications.enabled, true);
    assert.equal(body.notifications.effective.ready, true);
    assert.equal(body.notifications.smtp.configured, true);
    assert.equal(body.notifications.smtp.enabled, true);
    assert.equal(body.notifications.smtp.host, "smtp.env.test");
    assert.equal(body.notifications.smtp.from, "Env <env@example.test>");
  }, {
    enabled: true,
    host: "smtp.env.test",
    port: 587,
    secure: false,
    from: "Env <env@example.test>",
    appUrl: "https://app.example.test",
  });
});

test("a stored client secret is write-only and can be kept, replaced or cleared", async () => {
  await withServer(async ({ baseUrl, credentialsPath }) => {
    const saved = await put(baseUrl, {
      provider: "gmail",
      from: "MultiVibe <alerts@example.test>",
      gmail: { clientId: "client-id.apps.googleusercontent.com", clientSecret: SECRET },
    });
    assert.equal(saved.status, 200);
    const savedText = await saved.text();
    assert.equal(savedText.includes(SECRET), false);
    assert.equal((JSON.parse(savedText) as any).notifications.gmail.hasClientSecret, true);

    // An empty value keeps what is stored: the dashboard never round-trips it.
    const kept = await put(baseUrl, { gmail: { clientSecret: "" } });
    assert.equal(kept.status, 200);
    assert.equal((await readNotificationCredentials(credentialsPath))!.gmail!.clientSecret, SECRET);

    const replaced = await put(baseUrl, { gmail: { clientSecret: "rotated-secret" } });
    assert.equal(replaced.status, 200);
    assert.equal(
      (await readNotificationCredentials(credentialsPath))!.gmail!.clientSecret,
      "rotated-secret",
    );

    const cleared = await put(baseUrl, { gmail: { clientSecret: null } });
    assert.equal((JSON.parse(await cleared.text()) as any).notifications.gmail.hasClientSecret, false);
    assert.equal((await readNotificationCredentials(credentialsPath))!.gmail!.clientSecret, undefined);
  });
});

test("an invalid sender or provider is refused before anything is written", async () => {
  await withServer(async ({ baseUrl, credentialsPath }) => {
    assert.equal((await put(baseUrl, { from: "not an address" })).status, 400);
    assert.equal((await put(baseUrl, { provider: "carrier-pigeon" })).status, 400);
    assert.equal((await put(baseUrl, { enabled: "yes" })).status, 400);
    assert.equal(await readNotificationCredentials(credentialsPath), null);
  });
});

test("the consent flow stores a 0600 refresh token and marks the mailbox connected", async () => {
  await withServer(async ({ baseUrl, credentialsPath, calls }) => {
    assert.equal(
      (await fetch(`${baseUrl}/admin/notifications/google/start`, { method: "POST" })).status,
      400,
      "connecting before saving a client id/secret is refused",
    );

    await put(baseUrl, {
      gmail: { clientId: "client-id.apps.googleusercontent.com", clientSecret: SECRET },
    });
    const start = await fetch(`${baseUrl}/admin/notifications/google/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ loginHint: "alerts@example.com" }),
    });
    assert.equal(start.status, 200);
    const { url, redirectUri } = (await start.json()) as { url: string; redirectUri: string };
    const authUrl = new URL(url);
    const state = authUrl.searchParams.get("state")!;
    assert.equal(authUrl.searchParams.get("access_type"), "offline");
    assert.equal(authUrl.searchParams.get("prompt"), "consent");
    assert.equal(authUrl.searchParams.get("redirect_uri"), redirectUri);
    assert.equal(authUrl.searchParams.get("login_hint"), "alerts@example.com");
    assert.match(authUrl.searchParams.get("scope")!, /gmail\.send/);

    const denied = await fetch(
      `${baseUrl}/admin/notifications/google/callback?state=forged&code=abc`,
      { redirect: "manual" },
    );
    assert.equal(denied.status, 302);
    assert.match(denied.headers.get("location")!, /google=error/);
    assert.match(denied.headers.get("location")!, /reason=state/);
    assert.equal(
      (await readNotificationCredentials(credentialsPath))!.gmail!.refreshToken,
      undefined,
    );

    const callback = await fetch(
      `${baseUrl}/admin/notifications/google/callback?state=${encodeURIComponent(state)}&code=consent-code`,
      { redirect: "manual" },
    );
    assert.equal(callback.status, 302);
    assert.match(callback.headers.get("location")!, /google=connected/);

    const stored = (await readNotificationCredentials(credentialsPath))!;
    assert.equal(stored.provider, "gmail");
    assert.equal(stored.enabled, true);
    assert.equal(stored.gmail!.refreshToken, "refresh-1");
    assert.equal(stored.gmail!.account, "alerts@example.com");
    assert.equal(stored.from, "MultiVibe <alerts@example.com>");
    assert.equal(stored.pendingGoogle, undefined);
    const mode = (await fs.stat(credentialsPath)).mode & 0o777;
    assert.equal(mode, 0o600);

    const exchange = calls.find((call) => call.url === "https://oauth2.googleapis.com/token")!;
    assert.match(String(exchange.init!.body), /code=consent-code/);
    assert.match(String(exchange.init!.body), /redirect_uri=/);
  });
});

test("the instance language is shown, saved and applied to the test email", async () => {
  await withServer(async ({ baseUrl, credentialsPath, sent, settings }) => {
    const initial = (await (await fetch(`${baseUrl}/admin/notifications`)).json()) as any;
    assert.deepEqual(initial.notifications.language, {
      current: "en",
      available: ["en", "fr"],
    });

    await writeNotificationCredentials(credentialsPath, {
      version: 1,
      provider: "smtp",
      enabled: true,
      from: "MultiVibe <alerts@example.com>",
    });

    const saved = await fetch(`${baseUrl}/admin/notifications`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ language: "fr" }),
    });
    assert.equal(saved.status, 200);
    const body = (await saved.json()) as any;
    assert.equal(body.notifications.language.current, "fr");
    // The choice lives in the workspace settings, next to the other admin flags.
    assert.equal(settings.locale, "fr");

    const invalid = await fetch(`${baseUrl}/admin/notifications`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ language: "de" }),
    });
    assert.equal(invalid.status, 400);
    assert.equal(((await invalid.json()) as any).error, "invalid_language");

    const test = await fetch(`${baseUrl}/admin/notifications/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: "alice@example.test" }),
    });
    assert.equal(test.status, 200);
    const result = ((await test.json()) as any).result;
    assert.equal(result.status, "sent", JSON.stringify(result));
    assert.equal(sent.length, 1);
    // The store says French, so the very next email is French.
    assert.match(sent[0].subject, /Vos notifications e-mail MultiVibe fonctionnent/);
    assert.match(sent[0].text, /Bonjour Admin,/);
    assert.match(sent[0].html, /<html lang="fr">/);
  }, {
    enabled: true,
    host: "smtp.example.test",
    port: 587,
    secure: false,
    from: "MultiVibe <no-reply@example.test>",
    appUrl: "https://app.example.test",
  });
});

test("the test email goes through the configured provider and reports skips", async () => {
  await withServer(async ({ baseUrl, credentialsPath, sent }) => {
    const skipped = await fetch(`${baseUrl}/admin/notifications/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(skipped.status, 200);
    assert.deepEqual((await skipped.json() as any).result, {
      status: "skipped",
      type: "test_email",
      reason: "disabled",
    });
    assert.equal(sent.length, 0);

    await writeNotificationCredentials(credentialsPath, {
      version: 1,
      provider: "gmail",
      enabled: true,
      from: "MultiVibe <alerts@example.com>",
      gmail: {
        clientId: "client-id",
        clientSecret: "client-secret",
        refreshToken: "refresh-1",
        account: "alerts@example.com",
      },
    });

    const response = await fetch(`${baseUrl}/admin/notifications/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    assert.equal(body.result.status, "sent");
    assert.equal(body.result.to, "admin@example.test");
    assert.equal(body.provider, "gmail");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "admin@example.test");
    assert.match(sent[0].subject, /working/);

    // Both attempts appear in the history the dashboard lists, newest first.
    const history = await fetch(`${baseUrl}/admin/notifications/deliveries?limit=10`);
    assert.equal(history.status, 200);
    const entries = ((await history.json()) as any).deliveries as any[];
    assert.deepEqual(
      entries.map((entry) => [entry.type, entry.status]),
      [
        ["test_email", "sent"],
        ["test_email", "skipped"],
      ],
    );
    assert.equal(entries[0].to, "admin@example.test");
    assert.equal(entries[0].provider, "gmail");
    assert.equal(entries[1].reason, "disabled");
  });
});

test("disconnecting the mailbox clears the token and falls back to SMTP", async () => {
  await withServer(async ({ baseUrl, credentialsPath }) => {
    await writeNotificationCredentials(credentialsPath, {
      version: 1,
      provider: "gmail",
      enabled: true,
      from: "MultiVibe <alerts@example.com>",
      gmail: {
        clientId: "client-id",
        clientSecret: "client-secret",
        refreshToken: "refresh-1",
        account: "alerts@example.com",
        connectedAt: NOW,
      },
    });
    const response = await fetch(`${baseUrl}/admin/notifications/gmail`, { method: "DELETE" });
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    assert.equal(body.notifications.provider, "smtp");
    assert.equal(body.notifications.gmail.hasRefreshToken, false);
    const stored = (await readNotificationCredentials(credentialsPath))!;
    assert.equal(stored.gmail!.refreshToken, undefined);
    assert.equal(stored.gmail!.clientSecret, "client-secret", "the OAuth client is kept");
  });
});

test("an administrator can announce a service message to every connected client", async () => {
  await withServer(async ({ baseUrl, center }) => {
    const invalid = await fetch(`${baseUrl}/admin/notifications/announce`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "", message: "" }),
    });
    assert.equal(invalid.status, 400);

    const created = await fetch(`${baseUrl}/admin/notifications/announce`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Scheduled maintenance",
        message: "Inference pauses tonight at 23:00 for 10 minutes.",
        severity: "warning",
        ttlSeconds: 3600,
      }),
    });
    assert.equal(created.status, 201);
    const body = (await created.json()) as any;
    assert.equal(body.notification.type, "service.announcement");
    assert.equal(body.notification.expiresAt, NOW + 3600_000);

    // The shared channel is merged into a member's view without being copied.
    assert.deepEqual(
      center.list("usr_member").map((entry) => entry.title),
      ["Scheduled maintenance"],
    );
    assert.equal(center.channelCount, 1);
  });
});
