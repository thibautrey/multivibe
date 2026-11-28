import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { AccountStore } from "../../store.js";
import { createAdminSubscriptionPlansRouter } from "./subscription-plans.js";

async function withPlansServer(
  run: (baseUrl: string, store: AccountStore) => Promise<void>,
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "multivibe-plans-"));
  const store = new AccountStore(path.join(root, "accounts.json"));
  await store.init();
  const app = express();
  app.use(express.json());
  app.use("/admin/subscription-plans", createAdminSubscriptionPlansRouter({ store }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${address.port}`, store);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  }
}

const json = async (response: Response) => ({
  status: response.status,
  body: (await response.json()) as any,
});

test("saved plans round-trip through the settings store", async () => {
  await withPlansServer(async (baseUrl, store) => {
    const empty = await json(await fetch(`${baseUrl}/admin/subscription-plans`));
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.plans, []);

    const saved = await json(
      await fetch(`${baseUrl}/admin/subscription-plans`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          plans: [
            {
              id: "pro",
              name: "Pro",
              priceUsd: 19,
              fiveHour: { maxRequests: 40, creditUsd: 2 },
              week: { maxTokens: 500_000 },
            },
          ],
        }),
      }),
    );
    assert.equal(saved.status, 200);
    assert.equal(saved.body.plans[0].id, "pro");
    assert.deepEqual(saved.body.plans[0].fiveHour, {
      creditUsd: 2,
      maxRequests: 40,
    });
    assert.equal(store.getCachedSettings().subscriptionPlans?.[0]?.name, "Pro");

    const reloaded = await json(await fetch(`${baseUrl}/admin/subscription-plans`));
    assert.deepEqual(reloaded.body.plans, saved.body.plans);
  });
});

test("an invalid plan list is refused and leaves the saved list untouched", async () => {
  await withPlansServer(async (baseUrl, store) => {
    const accepted = await fetch(`${baseUrl}/admin/subscription-plans`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ plans: [{ id: "keep", name: "Keep" }] }),
    });
    assert.equal(accepted.status, 200);

    for (const body of [
      { plans: [{ id: "bad id", name: "Broken" }] },
      { plans: [{ id: "missing-name" }] },
      { plans: "not an array" },
    ]) {
      const refused = await json(
        await fetch(`${baseUrl}/admin/subscription-plans`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      assert.equal(refused.status, 400);
      assert.equal(refused.body.error, "invalid_plans");
    }
    assert.deepEqual(
      store.getCachedSettings().subscriptionPlans?.map((plan) => plan.id),
      ["keep"],
    );
  });
});
