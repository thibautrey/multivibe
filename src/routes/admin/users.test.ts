import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { AccountStore } from "../../store.js";
import type { NotificationEvent } from "../../notifications/types.js";
import { createAdminUsersRouter, type AdminUserNotifier } from "./users.js";

type TestAuth = { role: "admin"; via: "token" } | { role: "admin" | "member"; via: "session"; userId: string };

async function withUsersServer(
  run: (
    baseUrl: string,
    store: AccountStore,
    sessions: Array<{ userId: string; role: string }>,
  ) => Promise<void>,
  options: {
    notifyUser?: AdminUserNotifier;
    publicBaseUrl?: string;
    /** Identity the dashboard guard would attach; defaults to a token session. */
    auth?: TestAuth;
  } = {},
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "multivibe-users-routes-"));
  const store = new AccountStore(path.join(root, "accounts.json"));
  await store.init();
  const sessions: Array<{ userId: string; role: string }> = [];
  const { auth, ...routerOptions } = options;
  const app = express();
  app.use(express.json());
  // The dashboard guard normally attaches this identity.
  app.use((req, _res, next) => {
    req.auth = auth ?? { role: "admin", via: "token" };
    next();
  });
  app.use(
    "/admin/users",
    createAdminUsersRouter({
      store,
      ...routerOptions,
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

const json = async (response: Response) => ({ status: response.status, body: (await response.json()) as any });

test("an admin can revoke a passkey but cannot create one", async () => {
  await withUsersServer(async (baseUrl, store) => {
    const created = await json(
      await fetch(`${baseUrl}/admin/users`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "passkey@example.com", password: "secret12" }),
      }),
    );
    const id = created.body.user.id as string;
    await store.patchUser(id, {
      passkeys: [
        {
          id: "cred-1",
          publicKey: "pk",
          counter: 0,
          name: "Laptop",
          createdAt: Date.now(),
        },
      ],
    });

    const removed = await json(
      await fetch(`${baseUrl}/admin/users/${id}/passkeys/cred-1`, { method: "DELETE" }),
    );
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body.user.passkeys, []);

    // The user route never accepts credential material.
    const patched = await json(
      await fetch(`${baseUrl}/admin/users/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ passkeys: [{ id: "forged" }] }),
      }),
    );
    assert.equal(patched.status, 200);
    assert.deepEqual(patched.body.user.passkeys, []);
  });
});

test("model access is stored per user and cleared with an empty list", async () => {
  await withUsersServer(async (baseUrl, store) => {
    const created = await json(
      await fetch(`${baseUrl}/admin/users`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "restricted@example.com",
          password: "secret12",
          allowedModels: ["openai/gpt-5.4", "openai/gpt-5.4", " coding "],
        }),
      }),
    );
    assert.equal(created.status, 201);
    assert.deepEqual(created.body.user.allowedModels, ["openai/gpt-5.4", "coding"]);

    const patched = await json(
      await fetch(`${baseUrl}/admin/users/${created.body.user.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ allowedModels: [] }),
      }),
    );
    assert.equal(patched.status, 200);
    assert.equal(patched.body.user.allowedModels, undefined);
    assert.equal((await store.findUser(created.body.user.id))?.allowedModels, undefined);

    const invalid = await json(
      await fetch(`${baseUrl}/admin/users/${created.body.user.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ allowedModels: "gpt-5.4" }),
      }),
    );
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, "invalid_allowed_models");
  });
});

test("user plans persist subscription windows, credit and a usage reset", async () => {
  await withUsersServer(async (baseUrl) => {
    const created = await json(
      await fetch(`${baseUrl}/admin/users`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "member@example.com",
          password: "secret12",
          plan: {
            mode: "subscription",
            name: "Pro",
            priceUsd: 20,
            windows: [
              { id: "5h", period: "5h", maxRequests: 120 },
              { id: "week", period: "week", maxTokens: 2_000_000, creditUsd: 18 },
            ],
          },
        }),
      }),
    );
    assert.equal(created.status, 201);
    assert.equal(created.body.user.plan.mode, "subscription");
    assert.equal(created.body.user.plan.windows.length, 2);
    assert.equal(created.body.user.usage.remainingCreditUsd, 18);

    const id = created.body.user.id as string;
    const patched = await json(
      await fetch(`${baseUrl}/admin/users/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          plan: { mode: "subscription", windows: [{ id: "week", period: "week", maxRequests: 40 }] },
        }),
      }),
    );
    assert.equal(patched.status, 200);
    assert.equal(patched.body.user.plan.windows.length, 1);
    assert.equal(patched.body.user.quotaWindows[0].maxRequests, 40);

    const credited = await json(
      await fetch(`${baseUrl}/admin/users/${id}/credit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amountUsd: 5 }),
      }),
    );
    assert.equal(credited.status, 200);
    assert.equal(credited.body.user.usage.remainingCreditUsd, 5);

    const listing = await json(await fetch(`${baseUrl}/admin/users`));
    assert.equal(listing.body.users.length, 1);
    assert.equal(listing.body.users[0].plan.mode, "subscription");

    // Switching back to pay-as-you-go removes the windows and their counters.
    const usage = await json(
      await fetch(`${baseUrl}/admin/users/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ plan: { mode: "usage" } }),
      }),
    );
    assert.equal(usage.body.user.plan.mode, "usage");
    assert.equal(usage.body.user.quotaWindows, undefined);
  });
});

test("the prepaid wallet is credited, debited and audit-logged", async () => {
  await withUsersServer(async (baseUrl, store) => {
    const created = await json(
      await fetch(`${baseUrl}/admin/users`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "wallet@example.com", password: "secret12" }),
      }),
    );
    assert.equal(created.status, 201);
    const id = created.body.user.id as string;
    assert.equal(created.body.user.walletUsd, undefined);

    const topped = await json(
      await fetch(`${baseUrl}/admin/users/${id}/wallet`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amountUsd: 20, note: "pack Starter" }),
      }),
    );
    assert.equal(topped.status, 200);
    assert.equal(topped.body.walletUsd, 20);
    assert.equal(topped.body.user.walletUsd, 20);
    assert.equal(topped.body.ledger.length, 1);
    assert.equal(topped.body.ledger[0].kind, "topup");
    assert.equal(topped.body.ledger[0].amountUsd, 20);
    assert.equal(topped.body.ledger[0].note, "pack Starter");

    // The period allowance is untouched by a purchase.
    assert.equal(topped.body.user.quota.creditUsd, undefined);

    const debited = await json(
      await fetch(`${baseUrl}/admin/users/${id}/wallet`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amountUsd: -3.5, note: "geste commercial" }),
      }),
    );
    assert.equal(debited.status, 200);
    assert.equal(debited.body.walletUsd, 16.5);
    assert.equal(debited.body.ledger[0].kind, "debit");
    assert.equal(debited.body.ledger[1].kind, "topup");

    const listing = await json(await fetch(`${baseUrl}/admin/users/${id}/credits`));
    assert.equal(listing.status, 200);
    assert.equal(listing.body.walletUsd, 16.5);
    assert.equal(listing.body.ledger.length, 2);

    // Zero, non-finite and oversized amounts are rejected.
    for (const amountUsd of [0, Number.NaN, 2_000_000]) {
      const invalid = await json(
        await fetch(`${baseUrl}/admin/users/${id}/wallet`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ amountUsd }),
        }),
      );
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.error, "invalid_amount");
    }

    // The manual allowance route now records an `allowance` entry too.
    const granted = await json(
      await fetch(`${baseUrl}/admin/users/${id}/credit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amountUsd: 7 }),
      }),
    );
    assert.equal(granted.body.user.quota.creditUsd, 7);
    // Purchased credit is preserved across the allowance grant.
    assert.equal(granted.body.user.walletUsd, 16.5);

    // A direct quota edit is audited as an allowance movement too.
    const patched = await json(
      await fetch(`${baseUrl}/admin/users/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ quota: { period: "month", creditUsd: 9 } }),
      }),
    );
    assert.equal(patched.body.user.quota.creditUsd, 9);

    const persisted = await store.findUser(id);
    assert.equal(persisted?.walletUsd, 16.5);
    assert.equal(persisted?.creditLedger?.length, 4);
    assert.equal(persisted?.creditLedger?.[0]?.kind, "allowance");
    assert.equal(persisted?.creditLedger?.[0]?.amountUsd, 2);
  });
});

test("administrators can schedule a free monthly auto-recharge credit", async () => {
  await withUsersServer(async (baseUrl, store) => {
    const grants: Array<{ userId: string; amountUsd: number; period: string }> = [];
    store.setMonthlyCreditNotifier((grant) => grants.push(grant));
    const created = await json(
      await fetch(`${baseUrl}/admin/users`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "monthly-route@example.com",
          password: "secret12",
          monthlyCredit: { enabled: true, amountUsd: 10 },
        }),
      }),
    );
    assert.equal(created.status, 201);
    const id = created.body.user.id as string;
    assert.equal(created.body.user.monthlyCredit.enabled, true);
    assert.equal(created.body.user.monthlyCredit.amountUsd, 10);
    assert.equal(created.body.user.walletUsd, 10);
    assert.equal(created.body.user.usage.remainingCreditUsd, 10);
    assert.match(created.body.user.monthlyCredit.lastGrantedPeriod, /^\d{4}-\d{2}$/);
    assert.equal(grants.length, 1);
    assert.equal(grants[0]?.userId, id);
    assert.equal(grants[0]?.amountUsd, 10);

    const ledger = await json(await fetch(`${baseUrl}/admin/users/${id}/credits`));
    assert.equal(ledger.body.ledger[0].kind, "auto_recharge");
    assert.equal(ledger.body.ledger[0].amountUsd, 10);
    assert.equal(ledger.body.ledger[0].balanceAfterUsd, 10);

    // Changing the amount mid-month applies from the next month: no double grant.
    const patched = await json(
      await fetch(`${baseUrl}/admin/users/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ monthlyCredit: { enabled: true, amountUsd: 25 } }),
      }),
    );
    assert.equal(patched.status, 200);
    assert.equal(patched.body.user.monthlyCredit.amountUsd, 25);
    assert.equal(patched.body.user.walletUsd, 10);
    assert.equal(grants.length, 1);

    // Disabling then re-enabling in the same month keeps the idempotency marker.
    const off = await json(
      await fetch(`${baseUrl}/admin/users/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ monthlyCredit: { enabled: false, amountUsd: 25 } }),
      }),
    );
    assert.equal(off.body.user.monthlyCredit.enabled, false);
    const on = await json(
      await fetch(`${baseUrl}/admin/users/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ monthlyCredit: { enabled: true, amountUsd: 25 } }),
      }),
    );
    assert.equal(on.body.user.monthlyCredit.enabled, true);
    assert.equal(on.body.user.walletUsd, 10);
    assert.equal(grants.length, 1);

    const invalid = await json(
      await fetch(`${baseUrl}/admin/users/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ monthlyCredit: { enabled: true, amountUsd: 0 } }),
      }),
    );
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, "invalid_monthly_credit");

    const disabled = await json(
      await fetch(`${baseUrl}/admin/users`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "monthly-off@example.com",
          password: "secret12",
          monthlyCredit: { enabled: false, amountUsd: 5 },
        }),
      }),
    );
    assert.equal(disabled.status, 201);
    assert.equal(disabled.body.user.monthlyCredit.enabled, false);
    assert.equal(disabled.body.user.monthlyCredit.amountUsd, 5);
    assert.equal(disabled.body.user.walletUsd, undefined);
  });
});

test("crediting a member emails them, unless the movement is a debit", async () => {
  const sent: Array<{ userId: string; event: NotificationEvent }> = [];
  const notifyUser: AdminUserNotifier = async (_store, userId, event) => {
    sent.push({ userId, event });
    return { status: "sent", type: event.type, to: "member@example.com" };
  };

  await withUsersServer(
    async (baseUrl, store) => {
      const created = await json(
        await fetch(`${baseUrl}/admin/users`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "member@example.com", password: "secret12" }),
        }),
      );
      const id = created.body.user.id as string;

      const granted = await json(
        await fetch(`${baseUrl}/admin/users/${id}/credit`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ amountUsd: 12.5 }),
        }),
      );
      assert.equal(granted.status, 200);
      assert.equal(granted.body.user.quota.creditUsd, 12.5);

      const topped = await json(
        await fetch(`${baseUrl}/admin/users/${id}/wallet`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ amountUsd: 20, note: "Pack Starter" }),
        }),
      );
      assert.equal(topped.status, 200);

      // A debit is a correction, not a credit: it stays silent.
      const debited = await json(
        await fetch(`${baseUrl}/admin/users/${id}/wallet`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ amountUsd: -5 }),
        }),
      );
      assert.equal(debited.status, 200);

      // Invalid amounts never reach the notifier.
      await fetch(`${baseUrl}/admin/users/${id}/credit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amountUsd: 0 }),
      });

      assert.equal(sent.length, 2);
      assert.deepEqual(
        sent.map((entry) => entry.userId),
        [id, id],
      );
      const creditEvents = sent
        .map((entry) => entry.event)
        .filter((event): event is Extract<NotificationEvent, { type: "credit_added" }> =>
          event.type === "credit_added",
        );
      assert.equal(creditEvents.length, 2);
      const [allowance, topup] = creditEvents;
      assert.equal(allowance.data.amountUsd, 12.5);
      assert.match(allowance.data.ctaUrl ?? "", /^http:\/\/127\.0\.0\.1:\d+\/\?tab=billing$/);
      assert.equal(topup.data.amountUsd, 20);
      assert.equal(topup.data.balanceUsd, 20);
      assert.equal(topup.data.note, "Pack Starter");

      assert.equal((await store.findUser(id))?.walletUsd, 15);
    },
    { notifyUser, publicBaseUrl: "" },
  );
});

test("a configured public URL is used for the credit email link", async () => {
  const links: string[] = [];
  const notifyUser: AdminUserNotifier = async (_store, _userId, event) => {
    if (event.type === "credit_added") links.push(event.data.ctaUrl ?? "");
    return { status: "sent", type: event.type, to: "member@example.com" };
  };

  await withUsersServer(
    async (baseUrl) => {
      const created = await json(
        await fetch(`${baseUrl}/admin/users`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "public@example.com", password: "secret12" }),
        }),
      );
      await fetch(`${baseUrl}/admin/users/${created.body.user.id}/wallet`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amountUsd: 5 }),
      });
      assert.deepEqual(links, ["https://dash.example.test/?tab=billing"]);
    },
    { notifyUser, publicBaseUrl: "https://dash.example.test/" },
  );
});

test("a token session can claim an administrator account without touching the rest of the instance", async () => {
  await withUsersServer(async (baseUrl, store, sessions) => {
    // Existing instance state: a member account and settings that must survive.
    await store.addUser({
      id: "usr_member",
      email: "member@example.com",
      role: "member",
      status: "active",
      quota: { period: "month" },
      usage: { periodStart: undefined, requests: 4, tokens: 120, costUsd: 0.02 },
      walletUsd: 7,
      createdAt: 1,
      updatedAt: 1,
    });
    await store.patchSettings({ voiceLocalModel: "llama3" });

    const claimed = await json(
      await fetch(`${baseUrl}/admin/users/claim`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "Owner@Example.com",
          name: "Owner",
          password: "longenough",
        }),
      }),
    );
    assert.equal(claimed.status, 201);
    assert.equal(claimed.body.user.email, "owner@example.com");
    assert.equal(claimed.body.user.role, "admin");
    assert.equal(claimed.body.user.password, undefined, "the password hash never leaves the server");
    // Creating the account retires the token form under the automatic policy.
    assert.deepEqual(claimed.body.adminTokenLogin, {
      enabled: false,
      mode: "auto",
      reason: "admin_account",
    });
    assert.equal(sessions.length, 1, "the claim signs the operator in");
    assert.equal(sessions[0].userId, claimed.body.user.id);
    assert.equal(sessions[0].role, "admin");

    const member = await store.findUser("usr_member");
    assert.equal(member?.walletUsd, 7, "member balances are untouched");
    assert.equal((await store.getSettings()).voiceLocalModel, "llama3");

    // A second claim is refused: the replacement credential now exists.
    const second = await json(
      await fetch(`${baseUrl}/admin/users/claim`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "other@example.com", password: "longenough" }),
      }),
    );
    assert.equal(second.status, 409);
    assert.equal(second.body.error, "admin_account_exists");
    assert.equal(sessions.length, 1);
  });
});

test("claiming refuses an already linked session and invalid credentials", async () => {
  await withUsersServer(
    async (baseUrl, store, sessions) => {
      const linked = await json(
        await fetch(`${baseUrl}/admin/users/claim`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "owner@example.com", password: "longenough" }),
        }),
      );
      assert.equal(linked.status, 409);
      assert.equal(linked.body.error, "session_already_linked");
      assert.equal(sessions.length, 0);
    },
    { auth: { role: "admin", via: "session", userId: "usr_existing" } },
  );

  await withUsersServer(async (baseUrl, store) => {
    const weak = await json(
      await fetch(`${baseUrl}/admin/users/claim`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "owner@example.com", password: "short" }),
      }),
    );
    assert.equal(weak.status, 400);
    assert.equal(weak.body.error, "weak_password");

    const invalid = await json(
      await fetch(`${baseUrl}/admin/users/claim`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "not-an-email", password: "longenough" }),
      }),
    );
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, "invalid_email");

    await store.addUser({
      id: "usr_taken",
      email: "taken@example.com",
      role: "member",
      status: "active",
      quota: { period: "month" },
      usage: { periodStart: undefined, requests: 0, tokens: 0, costUsd: 0 },
      createdAt: 1,
      updatedAt: 1,
    });
    const taken = await json(
      await fetch(`${baseUrl}/admin/users/claim`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "taken@example.com", password: "longenough" }),
      }),
    );
    assert.equal(taken.status, 409);
    assert.equal(taken.body.error, "email_in_use");
    assert.equal((await store.getCachedUsers()).filter((user) => user.role === "admin").length, 0);
  });
});

test("creating an invited member sends the invitation email and keeps the link", async () => {
  const events: Array<{ userId: string; event: NotificationEvent }> = [];
  const notifyUser: AdminUserNotifier = async (_store, userId, event) => {
    events.push({ userId, event });
    return { status: "sent", type: event.type, to: "invitee@example.com" };
  };
  await withUsersServer(
    async (baseUrl, store) => {
      const created = await json(
        await fetch(`${baseUrl}/admin/users`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "invitee@example.com", role: "member" }),
        }),
      );
      assert.equal(created.status, 201);
      assert.equal(created.body.inviteEmail.status, "sent");
      assert.match(created.body.invitePath, /^\/\?invite=/);
      assert.equal(events.length, 1);
      const sent = events[0].event;
      assert.equal(sent.type, "member_invite");
      if (sent.type !== "member_invite") return;
      assert.ok(
        sent.data.inviteUrl.startsWith("https://dash.example.test/?invite="),
      );
      assert.ok((sent.data.expiresAt ?? 0) > Date.now());
      assert.equal(events[0].userId, created.body.user.id);

      // The invitation record still has only the token hash, never the token.
      const user = await store.findUserByEmail("invitee@example.com");
      assert.ok(user?.invite?.tokenHash);
      assert.equal((user as unknown as { inviteToken?: string }).inviteToken, undefined);

      // Re-inviting an existing member emails a fresh single-use link too.
      const resent = await json(
        await fetch(`${baseUrl}/admin/users/${created.body.user.id}/invite`, {
          method: "POST",
        }),
      );
      assert.equal(resent.status, 200);
      assert.equal(resent.body.inviteEmail.status, "sent");
      assert.equal(events.length, 2);
      assert.notEqual(resent.body.invitePath, created.body.invitePath);
    },
    { notifyUser, publicBaseUrl: "https://dash.example.test" },
  );
});

test("a member concurrency cap is optional, stored and cleared", async () => {
  await withUsersServer(async (baseUrl, store) => {
    const created = await json(
      await fetch(`${baseUrl}/admin/users`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "capped@example.com",
          role: "member",
          maxConcurrentRequests: 3,
        }),
      }),
    );
    assert.equal(created.status, 201);
    assert.equal(created.body.user.maxConcurrentRequests, 3);
    assert.equal((await store.findUser(created.body.user.id))?.maxConcurrentRequests, 3);

    const patched = await json(
      await fetch(`${baseUrl}/admin/users/${created.body.user.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ maxConcurrentRequests: 2 }),
      }),
    );
    assert.equal(patched.status, 200);
    assert.equal(patched.body.user.maxConcurrentRequests, 2);

    // Another edit never clears or rewrites the cap.
    const renamed = await json(
      await fetch(`${baseUrl}/admin/users/${created.body.user.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Renamed" }),
      }),
    );
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.user.maxConcurrentRequests, 2);

    // A fractional or oversized value is refused rather than silently changed.
    for (const invalid of [2.9, 1025, "3", true]) {
      const response = await fetch(`${baseUrl}/admin/users/${created.body.user.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ maxConcurrentRequests: invalid }),
      });
      assert.equal(response.status, 400, `refuses ${JSON.stringify(invalid)}`);
    }

    // `null`, an empty field and `0` all mean "no cap", and the field then
    // disappears from the public user instead of reading as unlimited-by-zero.
    for (const cleared of [null, "", 0]) {
      const response = await json(
        await fetch(`${baseUrl}/admin/users/${created.body.user.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ maxConcurrentRequests: cleared }),
        }),
      );
      assert.equal(response.status, 200);
      assert.equal(response.body.user.maxConcurrentRequests, undefined);
      assert.equal(
        (await store.findUser(created.body.user.id))?.maxConcurrentRequests,
        undefined,
      );
    }

    const negative = await fetch(`${baseUrl}/admin/users/${created.body.user.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ maxConcurrentRequests: -1 }),
    });
    assert.equal(negative.status, 400);
    assert.equal((await negative.json()).error, "invalid_max_concurrent_requests");

    const garbled = await fetch(`${baseUrl}/admin/users`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "garbled@example.com",
        role: "member",
        maxConcurrentRequests: "many",
      }),
    });
    assert.equal(garbled.status, 400);
    assert.equal((await garbled.json()).error, "invalid_max_concurrent_requests");
  });
});

test("a failing invitation email never blocks account creation", async () => {
  const notifyUser: AdminUserNotifier = async () => {
    throw new Error("relay down");
  };
  await withUsersServer(
    async (baseUrl, store) => {
      const created = await json(
        await fetch(`${baseUrl}/admin/users`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "invitee@example.com" }),
        }),
      );
      assert.equal(created.status, 201);
      assert.equal(created.body.inviteEmail.status, "failed");
      assert.ok(created.body.invitePath);
      assert.ok(await store.findUserByEmail("invitee@example.com"));
    },
    { notifyUser, publicBaseUrl: "https://dash.example.test" },
  );
});

test("a member created with a password receives no invitation email", async () => {
  let calls = 0;
  const notifyUser: AdminUserNotifier = async (_store, _userId, event) => {
    calls += 1;
    return { status: "sent", type: event.type, to: "member@example.com" };
  };
  await withUsersServer(
    async (baseUrl) => {
      const created = await json(
        await fetch(`${baseUrl}/admin/users`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "member@example.com", password: "secret12" }),
        }),
      );
      assert.equal(created.status, 201);
      assert.equal(created.body.invitePath, undefined);
      assert.equal(created.body.inviteEmail, undefined);
      assert.equal(calls, 0);
    },
    { notifyUser, publicBaseUrl: "https://dash.example.test" },
  );
});

test("an admin sends a single-use recovery link for a member", async () => {
  const events: NotificationEvent[] = [];
  const notifyUser: AdminUserNotifier = async (_store, userId, event) => {
    assert.equal(userId, createdId);
    events.push(event);
    return { status: "sent", type: event.type, to: "member@example.com" };
  };
  let createdId = "";

  await withUsersServer(
    async (baseUrl, store) => {
      const created = await json(
        await fetch(`${baseUrl}/admin/users`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "member@example.com", password: "secret12" }),
        }),
      );
      createdId = created.body.user.id as string;

      const reset = await json(
        await fetch(`${baseUrl}/admin/users/${createdId}/password-reset`, {
          method: "POST",
        }),
      );
      assert.equal(reset.status, 200);
      assert.match(reset.body.passwordResetPath, /^\/\?reset=/);
      assert.equal(
        reset.body.passwordResetUrl,
        `https://dash.example.test${reset.body.passwordResetPath}`,
      );
      assert.equal(reset.body.passwordResetEmail.status, "sent");
      assert.equal(events.length, 1);
      assert.equal(events[0].type, "password_reset");
      const event = events[0];
      if (event.type !== "password_reset") return;
      assert.equal(event.data.resetUrl.startsWith("https://dash.example.test/?reset="), true);

      // The raw token is returned for manual sharing but only its hash is stored.
      const stored = await store.findUser(createdId);
      assert.ok(stored?.passwordReset?.tokenHash);
      assert.notEqual(stored?.passwordReset?.tokenHash, reset.body.passwordResetToken);
      assert.equal(reset.body.passwordResetPath.includes(reset.body.passwordResetToken), true);
    },
    { notifyUser, publicBaseUrl: "https://dash.example.test" },
  );
});

test("a password or email change retires a pending recovery link", async () => {
  const notifyUser: AdminUserNotifier = async (_store, _userId, event) => ({
    status: "sent",
    type: event.type,
    to: "member@example.com",
  });
  await withUsersServer(
    async (baseUrl, store) => {
      const created = await json(
        await fetch(`${baseUrl}/admin/users`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "member@example.com", password: "secret12" }),
        }),
      );
      const id = created.body.user.id as string;

      await fetch(`${baseUrl}/admin/users/${id}/password-reset`, { method: "POST" });
      assert.ok((await store.findUser(id))?.passwordReset?.tokenHash);

      await fetch(`${baseUrl}/admin/users/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "another-secret" }),
      });
      assert.equal((await store.findUser(id))?.passwordReset, null);

      await fetch(`${baseUrl}/admin/users/${id}/password-reset`, { method: "POST" });
      assert.ok((await store.findUser(id))?.passwordReset?.tokenHash);

      await fetch(`${baseUrl}/admin/users/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "moved@example.com" }),
      });
      assert.equal((await store.findUser(id))?.passwordReset, null);
    },
    { notifyUser, publicBaseUrl: "https://dash.example.test" },
  );
});

test("a recovery link for a suspended member is refused before any email", async () => {
  let calls = 0;
  const notifyUser: AdminUserNotifier = async () => {
    calls += 1;
    return { status: "sent", type: "password_reset", to: "member@example.com" };
  };
  await withUsersServer(
    async (baseUrl, store) => {
      const created = await json(
        await fetch(`${baseUrl}/admin/users`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "member@example.com", password: "secret12" }),
        }),
      );
      const id = created.body.user.id as string;
      await store.patchUser(id, { status: "suspended" });

      const reset = await json(
        await fetch(`${baseUrl}/admin/users/${id}/password-reset`, { method: "POST" }),
      );
      assert.equal(reset.status, 409);
      assert.equal(reset.body.error, "user_suspended");
      assert.equal(calls, 0);
      assert.equal((await store.findUser(id))?.passwordReset, undefined);
    },
    { notifyUser, publicBaseUrl: "https://dash.example.test" },
  );
});

test("a recovery link for a missing member is not found and sends nothing", async () => {
  let calls = 0;
  const notifyUser: AdminUserNotifier = async () => {
    calls += 1;
    return { status: "sent", type: "password_reset", to: "member@example.com" };
  };
  await withUsersServer(
    async (baseUrl) => {
      const reset = await json(
        await fetch(`${baseUrl}/admin/users/usr_missing/password-reset`, { method: "POST" }),
      );
      assert.equal(reset.status, 404);
      assert.equal(calls, 0);
    },
    { notifyUser, publicBaseUrl: "https://dash.example.test" },
  );
});
