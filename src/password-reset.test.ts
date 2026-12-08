import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acceptPasswordReset, issuePasswordReset } from "./password-reset.js";
import { AccountStore } from "./store.js";
import type { User } from "./types.js";
import { hashInviteToken, hashPasswordResetToken, hashPassword } from "./users.js";

async function withStore(run: (store: AccountStore) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "multivibe-password-reset-"));
  const store = new AccountStore(path.join(root, "accounts.json"));
  await store.init();
  try {
    await run(store);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function member(store: AccountStore, overrides: Partial<User> = {}): Promise<User> {
  const now = Date.now();
  const user: User = {
    id: `usr_${Math.random().toString(36).slice(2)}`,
    email: `member-${Math.random().toString(36).slice(2)}@example.com`,
    role: "member",
    status: "active",
    password: await hashPassword("old-secret"),
    quota: { period: "month" },
    usage: { periodStart: undefined, requests: 0, tokens: 0, costUsd: 0, updatedAt: now },
    sessionVersion: 3,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  await store.addUser(user);
  return user;
}

test("a recovery link replaces the password once and invalidates old sessions", async () => {
  await withStore(async (store) => {
    const user = await member(store);
    const reset = await issuePasswordReset(store, user);
    assert.ok(reset);

    const accepted = await acceptPasswordReset(store, reset.token, "new-secret");
    assert.equal(accepted.ok, true);
    if (!accepted.ok) return;
    assert.equal(accepted.user.id, user.id);
    assert.equal(accepted.user.passwordReset, null);
    assert.equal(accepted.user.invite, null);
    assert.equal(accepted.user.sessionVersion, 4);
    assert.ok(accepted.user.lastLoginAt);

    const replay = await acceptPasswordReset(store, reset.token, "another-secret");
    assert.equal(replay.ok, false);
    if (replay.ok) return;
    assert.equal(replay.status, 410);
    assert.equal(replay.error, "reset_invalid");
  });
});

test("expired and replaced recovery links are refused", async () => {
  await withStore(async (store) => {
    const user = await member(store);
    const first = await issuePasswordReset(store, user);
    const second = await issuePasswordReset(store, user);
    assert.ok(first && second);

    const replaced = await acceptPasswordReset(store, first.token, "new-secret");
    assert.equal(replaced.ok, false);
    if (!replaced.ok) assert.equal(replaced.error, "reset_invalid");

    await store.patchUser(user.id, {
      passwordReset: {
        tokenHash: hashPasswordResetToken(second.token),
        createdAt: Date.now() - 2 * 60 * 60 * 1000,
        expiresAt: Date.now() - 1,
      },
    });
    const expired = await acceptPasswordReset(store, second.token, "new-secret");
    assert.equal(expired.ok, false);
    if (!expired.ok) assert.equal(expired.error, "reset_invalid");
  });
});

test("a weak password is rejected before the token is consumed", async () => {
  await withStore(async (store) => {
    const user = await member(store);
    const reset = await issuePasswordReset(store, user);
    assert.ok(reset);

    const weak = await acceptPasswordReset(store, reset.token, "short");
    assert.equal(weak.ok, false);
    if (!weak.ok) {
      assert.equal(weak.status, 400);
      assert.equal(weak.error, "weak_password");
    }

    const accepted = await acceptPasswordReset(store, reset.token, "long-enough");
    assert.equal(accepted.ok, true);
  });
});

test("a suspended account keeps its blocked status after a recovery attempt", async () => {
  await withStore(async (store) => {
    const user = await member(store, { status: "suspended" });
    const reset = await issuePasswordReset(store, user);
    assert.ok(reset);

    const result = await acceptPasswordReset(store, reset.token, "new-secret");
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.status, 403);
    assert.equal(result.error, "user_suspended");

    const stored = await store.findUser(user.id);
    assert.equal(stored?.password?.hash, user.password?.hash);
    assert.equal(stored?.passwordReset?.tokenHash, hashPasswordResetToken(reset.token));
  });
});

test("a recovery link also retires a pending invitation", async () => {
  await withStore(async (store) => {
    const now = Date.now();
    const user = await member(store, {
      password: undefined,
      invite: { tokenHash: hashInviteToken("invite"), createdAt: now, expiresAt: now + 60_000 },
    });
    const reset = await issuePasswordReset(store, user);
    assert.ok(reset);

    const accepted = await acceptPasswordReset(store, reset.token, "new-secret");
    assert.equal(accepted.ok, true);
    if (!accepted.ok) return;
    assert.equal(accepted.user.invite, null);
    assert.ok(accepted.user.password);
  });
});
