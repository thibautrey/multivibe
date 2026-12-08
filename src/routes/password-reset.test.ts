import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import type { NotificationEvent, NotificationResult } from "../notifications/types.js";
import { AccountStore } from "../store.js";
import type { User } from "../types.js";
import { hashPassword, verifyPassword } from "../users.js";
import { createPasswordResetRouter, type PasswordResetNotifier } from "./password-reset.js";

async function withResetServer(
  run: (
    baseUrl: string,
    store: AccountStore,
    sessions: Array<{ userId: string; role: string }>,
  ) => Promise<void>,
  options: {
    notifyUser?: PasswordResetNotifier;
    publicBaseUrl?: string;
  } = {},
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "multivibe-reset-routes-"));
  const store = new AccountStore(path.join(root, "accounts.json"));
  await store.init();
  const sessions: Array<{ userId: string; role: string }> = [];
  const app = express();
  app.use(express.json());
  app.use(
    "/admin/auth/password-reset",
    createPasswordResetRouter({
      store,
      ...options,
      startSession: (_req, _res, user) => {
        sessions.push({ userId: user.id, role: user.role });
      },
    }),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${address.port}`, store, sessions);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  }
}

const json = async (response: Response) => ({
  status: response.status,
  body: (await response.json()) as any,
});

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition was not met before the timeout");
}

async function member(store: AccountStore, overrides: Partial<User> = {}): Promise<User> {
  const now = Date.now();
  const user: User = {
    id: "usr_member",
    email: "member@example.com",
    name: "Sam",
    role: "member",
    status: "active",
    password: await hashPassword("old-secret"),
    quota: { period: "month" },
    usage: { periodStart: undefined, requests: 0, tokens: 0, costUsd: 0, updatedAt: now },
    sessionVersion: 2,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  await store.addUser(user);
  return user;
}

test("an unknown or expired reset token cannot open the reset page", async () => {
  await withResetServer(
    async (baseUrl) => {
      const response = await json(
        await fetch(`${baseUrl}/admin/auth/password-reset?token=nope`),
      );
      assert.equal(response.status, 404);
      assert.equal(response.body.error, "reset_invalid");
    },
    { publicBaseUrl: "https://dash.example.test" },
  );
});

test("a request for an unknown address succeeds without revealing or sending", async () => {
  let calls = 0;
  const notifyUser: PasswordResetNotifier = async () => {
    calls += 1;
    return { status: "sent", type: "password_reset", to: "nobody@example.com" };
  };
  await withResetServer(
    async (baseUrl) => {
      const response = await json(
        await fetch(`${baseUrl}/admin/auth/password-reset/request`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "nobody@example.com" }),
        }),
      );
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, { ok: true });
      assert.equal(calls, 0);
    },
    { notifyUser, publicBaseUrl: "https://dash.example.test" },
  );
});

test("a member requests a link, then sets a password and is signed in", async () => {
  const events: NotificationEvent[] = [];
  const notifyUser: PasswordResetNotifier = async (_store, userId, event) => {
    assert.equal(userId, "usr_member");
    events.push(event);
    return { status: "sent", type: event.type, to: "member@example.com" };
  };
  await withResetServer(
    async (baseUrl, store, sessions) => {
      await member(store);

      const requested = await json(
        await fetch(`${baseUrl}/admin/auth/password-reset/request`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "Member@Example.com" }),
        }),
      );
      assert.equal(requested.status, 200);
      assert.deepEqual(requested.body, { ok: true });
      await waitFor(async () => Boolean((await store.findUser("usr_member"))?.passwordReset?.tokenHash));
      await waitFor(() => events.length === 1);
      const event = events[0];
      assert.equal(event.type, "password_reset");
      if (event.type !== "password_reset") return;
      const resetUrl = new URL(event.data.resetUrl);
      assert.equal(resetUrl.origin, "https://dash.example.test");
      const token = resetUrl.searchParams.get("reset");
      assert.ok(token);

      // The raw token is never stored.
      const stored = await store.findUser("usr_member");
      assert.ok(stored?.passwordReset?.tokenHash);
      assert.notEqual(stored?.passwordReset?.tokenHash, token);

      const link = await json(
        await fetch(
          `${baseUrl}/admin/auth/password-reset?token=${encodeURIComponent(token)}`,
        ),
      );
      assert.equal(link.status, 200);
      assert.equal(link.body.email, "member@example.com");
      assert.equal(link.body.name, "Sam");

      const accepted = await json(
        await fetch(`${baseUrl}/admin/auth/password-reset/accept`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token, password: "new-secret" }),
        }),
      );
      assert.equal(accepted.status, 200);
      assert.equal(accepted.body.authenticated, true);
      assert.equal(accepted.body.role, "member");
      assert.deepEqual(sessions, [{ userId: "usr_member", role: "member" }]);

      const updated = await store.findUser("usr_member");
      assert.ok(updated);
      assert.equal(updated.passwordReset, null);
      assert.equal(updated.sessionVersion, 3);
      assert.equal(await verifyPassword("new-secret", updated.password), true);
      assert.equal(await verifyPassword("old-secret", updated.password), false);

      const replay = await json(
        await fetch(`${baseUrl}/admin/auth/password-reset/accept`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token, password: "third-secret" }),
        }),
      );
      assert.equal(replay.status, 410);
      assert.equal(replay.body.error, "reset_invalid");
    },
    { notifyUser, publicBaseUrl: "https://dash.example.test" },
  );
});

test("a suspended member receives no link and keeps the blocked status", async () => {
  let calls = 0;
  const notifyUser: PasswordResetNotifier = async () => {
    calls += 1;
    return { status: "sent", type: "password_reset", to: "member@example.com" };
  };
  await withResetServer(
    async (baseUrl, store) => {
      await member(store, { status: "suspended" });
      const requested = await json(
        await fetch(`${baseUrl}/admin/auth/password-reset/request`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "member@example.com" }),
        }),
      );
      assert.equal(requested.status, 200);
      assert.equal(calls, 0);
      assert.equal((await store.findUser("usr_member"))?.passwordReset, undefined);
    },
    { notifyUser, publicBaseUrl: "https://dash.example.test" },
  );
});

test("a recent self-service link is reused instead of mailing the member again", async () => {
  let calls = 0;
  const notifyUser: PasswordResetNotifier = async () => {
    calls += 1;
    return { status: "sent", type: "password_reset", to: "member@example.com" };
  };
  await withResetServer(
    async (baseUrl, store) => {
      await member(store);
      const now = Date.now();
      await store.patchUser("usr_member", {
        passwordReset: {
          tokenHash: "existing-hash",
          createdAt: now,
          expiresAt: now + 60 * 60 * 1000,
        },
      });
      const requested = await json(
        await fetch(`${baseUrl}/admin/auth/password-reset/request`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "member@example.com" }),
        }),
      );
      assert.equal(requested.status, 200);
      assert.equal(calls, 0);
      assert.equal((await store.findUser("usr_member"))?.passwordReset?.tokenHash, "existing-hash");
    },
    { notifyUser, publicBaseUrl: "https://dash.example.test" },
  );
});

test("a failing mailbox never fails the public request", async () => {
  const notifyUser: PasswordResetNotifier = async (): Promise<NotificationResult> => {
    throw new Error("relay down");
  };
  await withResetServer(
    async (baseUrl, store) => {
      await member(store);
      const requested = await json(
        await fetch(`${baseUrl}/admin/auth/password-reset/request`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "member@example.com" }),
        }),
      );
      assert.equal(requested.status, 200);
      assert.deepEqual(requested.body, { ok: true });
      await waitFor(async () => Boolean((await store.findUser("usr_member"))?.passwordReset?.tokenHash));
    },
    { notifyUser, publicBaseUrl: "https://dash.example.test" },
  );
});

test("without a configured public origin the request stays generic and sends nothing", async () => {
  let calls = 0;
  const notifyUser: PasswordResetNotifier = async () => {
    calls += 1;
    return { status: "sent", type: "password_reset", to: "member@example.com" };
  };
  await withResetServer(
    async (baseUrl, store) => {
      await member(store);
      const requested = await json(
        await fetch(`${baseUrl}/admin/auth/password-reset/request`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "member@example.com" }),
        }),
      );
      assert.equal(requested.status, 200);
      assert.deepEqual(requested.body, { ok: true });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(calls, 0);
      assert.equal((await store.findUser("usr_member"))?.passwordReset, undefined);
    },
    { notifyUser },
  );
});
