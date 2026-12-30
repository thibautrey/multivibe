import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import { createAdminRouter, type AdminRoutesOptions } from "./index.js";
import type { Account } from "../../types.js";

/**
 * Provider connections are personal: a dashboard shows the accounts the caller
 * connected, plus the instance pool for admins. Admins are not exempt — seeing
 * a peer's ChatGPT connection is seeing their credentials usage, quota and
 * invoices.
 */

const ACCOUNTS: Account[] = [
  {
    id: "host-account",
    provider: "openai-compatible",
    email: "pool@instance.test",
    baseUrl: "https://pool.example.test/v1",
    accessToken: "host-token",
    enabled: true,
  } as Account,
  {
    id: "admin-account",
    ownerId: "usr_admin",
    provider: "openai-compatible",
    email: "thibaut@example.test",
    baseUrl: "https://admin.example.test/v1",
    accessToken: "admin-token",
    enabled: true,
  } as Account,
  {
    id: "marine-account",
    ownerId: "usr_marine",
    provider: "openai-compatible",
    email: "marine@example.test",
    baseUrl: "https://marine.example.test/v1",
    accessToken: "marine-token",
    enabled: true,
  } as Account,
  {
    id: "marine-sdk",
    ownerId: "usr_marine",
    provider: "ai-sdk",
    sdkProvider: "anthropic",
    sdkModels: ["claude-sonnet-4"],
    accessToken: "marine-sdk-token",
    enabled: true,
  } as Account,
];

function fakeStore() {
  let accounts = structuredClone(ACCOUNTS);
  return {
    listAccounts: async () => structuredClone(accounts),
    getCachedAccounts: () => structuredClone(accounts),
    addOrUpdate: async (account: Account) => {
      accounts = [...accounts.filter((entry) => entry.id !== account.id), structuredClone(account)];
    },
    patchAccount: async (id: string, patch: Partial<Account>) => {
      const index = accounts.findIndex((entry) => entry.id === id);
      if (index === -1) return null;
      accounts[index] = { ...accounts[index], ...patch, id };
      return structuredClone(accounts[index]);
    },
    deleteAccount: async (id: string) => {
      const before = accounts.length;
      accounts = accounts.filter((entry) => entry.id !== id);
      return accounts.length < before;
    },
    flushIfDirty: async () => {},
    getSettings: async () => ({}),
    listUsers: async () => [],
    findUser: async () => undefined,
  } as unknown as AdminRoutesOptions["store"];
}

function options(store: AdminRoutesOptions["store"]): AdminRoutesOptions {
  return {
    store,
    oauthStore: {} as AdminRoutesOptions["oauthStore"],
    traceManager: { pageSizeMax: 100 } as AdminRoutesOptions["traceManager"],
    codexProjectRegistry: {} as AdminRoutesOptions["codexProjectRegistry"],
    oauthConfig: {} as AdminRoutesOptions["oauthConfig"],
    openaiBaseUrl: "https://example.test",
    mistralBaseUrl: "https://example.test",
    zaiBaseUrl: "https://example.test",
    codexProjectRegistrationToken: "",
    configuredProxyApiKeys: [],
    storagePaths: {
      accountsPath: "/data/accounts.json",
      oauthStatePath: "/data/oauth.json",
      tracePath: "/data/traces.jsonl",
      traceStatsHistoryPath: "/data/trace-stats.jsonl",
      codexProjectsPath: "/data/projects.json",
    },
  };
}

async function withServer(
  auth: { role: "admin" | "member"; userId?: string } | undefined,
  run: (baseUrl: string) => Promise<void>,
  store = fakeStore(),
) {
  const app = express();
  app.use(express.json());
  if (auth) {
    app.use((req, _res, next) => {
      req.auth = { ...auth, via: auth.userId ? "session" : "token" };
      next();
    });
  }
  app.use("/admin", createAdminRouter(options(store)));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  try {
    const { port } = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const ids = (accounts: Array<{ id: string }>) => accounts.map((account) => account.id).sort();

test("the legacy admin token sees the instance pool, never a user's connections", async () => {
  await withServer({ role: "admin" }, async (baseUrl) => {
    const body = await (await fetch(`${baseUrl}/admin/accounts`)).json() as { accounts: Array<{ id: string }> };
    assert.deepEqual(ids(body.accounts), ["host-account"]);
  });
});

test("an admin session sees its own connections and the instance pool, not a peer's", async () => {
  await withServer({ role: "admin", userId: "usr_admin" }, async (baseUrl) => {
    const body = await (await fetch(`${baseUrl}/admin/accounts`)).json() as { accounts: Array<{ id: string }> };
    assert.deepEqual(ids(body.accounts), ["admin-account", "host-account"]);
  });
});

test("a member still sees only their own connections", async () => {
  await withServer({ role: "member", userId: "usr_marine" }, async (baseUrl) => {
    const body = await (await fetch(`${baseUrl}/admin/accounts`)).json() as { accounts: Array<{ id: string }> };
    assert.deepEqual(ids(body.accounts), ["marine-account", "marine-sdk"]);
  });
});

test("an admin cannot read or change a peer's connection by id", async () => {
  for (const auth of [{ role: "admin" as const }, { role: "admin" as const, userId: "usr_admin" }]) {
    await withServer(auth, async (baseUrl) => {
      const patch = await fetch(`${baseUrl}/admin/accounts/marine-account`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(patch.status, 404, "PATCH must not reach a peer's account");
      const deletion = await fetch(`${baseUrl}/admin/accounts/marine-account`, { method: "DELETE" });
      assert.equal(deletion.status, 404, "DELETE must not reach a peer's account");
      const models = await fetch(`${baseUrl}/admin/accounts/marine-sdk/models`);
      assert.equal(models.status, 404, "the peer's model catalog stays private");
      const unblock = await fetch(`${baseUrl}/admin/accounts/marine-account/unblock`, { method: "POST" });
      assert.equal(unblock.status, 404, "the peer's blocked models stay private");
      const listing = await (await fetch(`${baseUrl}/admin/accounts`)).json() as { accounts: Array<{ id: string }> };
      assert.ok(!listing.accounts.some((account) => account.id === "marine-account"));
    });
  }
});

test("an admin keeps full control of the instance pool", async () => {
  await withServer({ role: "admin" }, async (baseUrl) => {
    const patch = await fetch(`${baseUrl}/admin/accounts/host-account`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(patch.status, 200);
  });
});

test("saving an account with the masked credentials it was shown keeps the stored ones", async () => {
  const store = fakeStore();
  await store.patchAccount("host-account", { refreshToken: "host-refresh-token" });
  const stored = async () => (await store.listAccounts()).find((account) => account.id === "host-account")!;
  await withServer({ role: "admin" }, async (baseUrl) => {
    const save = (body: Partial<Account>) => fetch(`${baseUrl}/admin/accounts/host-account`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const listing = await (await fetch(`${baseUrl}/admin/accounts`)).json() as { accounts: Account[] };
    const { accessToken, refreshToken } = listing.accounts.find((account) => account.id === "host-account")!;
    assert.notEqual(accessToken, "host-token", "the listing masks credentials");

    assert.equal((await save({ accessToken, refreshToken, priority: 7 })).status, 200);
    const edited = await stored();
    assert.equal(edited.priority, 7);
    assert.equal(edited.accessToken, "host-token");
    assert.equal(edited.refreshToken, "host-refresh-token");

    assert.equal((await save({ accessToken: "typed-token" })).status, 200);
    const rekeyed = await stored();
    assert.equal(rekeyed.accessToken, "typed-token", "a typed key still replaces the stored one");
    assert.equal(rekeyed.refreshToken, "host-refresh-token");
  }, store);
});

test("usage polling only refreshes and returns the caller's own connections", async () => {
  await withServer({ role: "admin" }, async (baseUrl) => {
    const stale = await (await fetch(`${baseUrl}/admin/usage/refresh-stale`, { method: "POST" })).json() as {
      accounts: Array<{ id: string }>;
    };
    assert.deepEqual(ids(stale.accounts), ["host-account"]);

    const forced = await (await fetch(`${baseUrl}/admin/usage/refresh`, { method: "POST" })).json() as {
      accounts: Array<{ id: string }>;
    };
    assert.deepEqual(ids(forced.accounts), ["host-account"]);
  });

  await withServer({ role: "admin", userId: "usr_admin" }, async (baseUrl) => {
    const stale = await (await fetch(`${baseUrl}/admin/usage/refresh-stale`, { method: "POST" })).json() as {
      accounts: Array<{ id: string }>;
    };
    assert.deepEqual(ids(stale.accounts), ["admin-account", "host-account"]);
  });
});
