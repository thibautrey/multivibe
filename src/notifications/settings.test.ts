import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { SmtpConfig } from "./config.js";
import {
  writeNotificationCredentials,
  type NotificationCredentials,
} from "./credentials.js";
import { mailConfigFromCredentials, resolveMailConfig } from "./settings.js";

const ENV: SmtpConfig = {
  enabled: true,
  host: "smtp.env.test",
  port: 587,
  secure: false,
  user: "relay-user",
  password: "relay-password",
  from: "Env <env@example.test>",
  appUrl: "https://app.example.test",
};

async function credentialsPath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mv-settings-"));
  return path.join(dir, "notification-credentials.json");
}

function store(overrides: Partial<NotificationCredentials> = {}): NotificationCredentials {
  return {
    version: 1,
    provider: "gmail",
    enabled: true,
    from: "MultiVibe <alerts@example.test>",
    gmail: {
      clientId: "client-id",
      clientSecret: "client-secret",
      refreshToken: "refresh-token",
      account: "alerts@example.test",
    },
    ...overrides,
  };
}

test("a connected mailbox wins over the environment relay", async () => {
  const file = await credentialsPath();
  await writeNotificationCredentials(file, store());
  const config = await resolveMailConfig({ credentialsPath: file, env: ENV });
  assert.equal(config.kind, "gmail");
  if (config.kind !== "gmail") return;
  assert.equal(config.clientId, "client-id");
  assert.equal(config.refreshToken, "refresh-token");
  assert.equal(config.from, "MultiVibe <alerts@example.test>");
  assert.equal(config.appUrl, ENV.appUrl);
});

test("an absent or corrupt file falls back to the environment", async () => {
  const file = await credentialsPath();
  const missing = await resolveMailConfig({ credentialsPath: file, env: ENV });
  assert.equal(missing.kind, "smtp");
  assert.equal(missing.enabled, true);

  await fs.writeFile(file, "{ not json");
  const corrupt = await resolveMailConfig({ credentialsPath: file, env: ENV });
  assert.equal(corrupt.kind, "smtp");
  assert.equal(corrupt.enabled, true);
});

test("the dashboard switch also disables an environment relay", async () => {
  const file = await credentialsPath();
  await writeNotificationCredentials(
    file,
    store({ provider: "smtp", enabled: false, gmail: undefined }),
  );
  const config = await resolveMailConfig({ credentialsPath: file, env: ENV });
  assert.equal(config.kind, "smtp");
  assert.equal(config.enabled, false);
  assert.equal(config.host, "smtp.env.test");
});

test("switching back to SMTP honours the saved switch", () => {
  const config = mailConfigFromCredentials(
    store({ provider: "smtp", enabled: true }),
    ENV,
    "https://app.example.test",
  );
  assert.equal(config.kind, "smtp");
  assert.equal(config.enabled, true);
  assert.equal(config.host, "smtp.env.test");
});

test("a mailbox without a refresh token is incomplete, never a silent sender", async () => {
  const file = await credentialsPath();
  await writeNotificationCredentials(
    file,
    store({ from: undefined, gmail: { clientId: "client-id", clientSecret: "client-secret" } }),
  );
  const config = await resolveMailConfig({ credentialsPath: file, env: ENV });
  assert.equal(config.kind, "gmail");
  if (config.kind !== "gmail") return;
  assert.equal(config.refreshToken, "");
  assert.equal(config.from, "");
});
