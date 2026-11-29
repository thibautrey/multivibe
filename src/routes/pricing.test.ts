import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { AccountStore } from "../store.js";
import { createPricingRouter } from "./pricing.js";

async function withPricingServer(
  run: (baseUrl: string, store: AccountStore) => Promise<void>,
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "multivibe-pricing-"));
  const store = new AccountStore(path.join(root, "accounts.json"));
  await store.init();
  const app = express();
  app.use(express.json());
  app.use("/admin/pricing", createPricingRouter({ store }));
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

test("publishes enabled plans and configured model rates only", async () => {
  await withPricingServer(async (baseUrl, store) => {
    await store.patchSettings({
      subscriptionPlans: [
        { id: "pro", name: "Pro", priceUsd: 19, week: { maxRequests: 500 } },
        { id: "legacy", name: "Legacy", enabled: false, priceUsd: 9 },
      ],
      modelBilling: {
        "gpt-5.4": {
          inputPer1M: 3,
          outputPer1M: 18,
          offPeak: { inputPer1M: 1.5, outputPer1M: 9 },
        },
      },
      offPeak: {
        enabled: true,
        timezone: "UTC",
        days: { mon: [{ start: "22:00", end: "06:00" }] },
      },
    });

    const response = await fetch(`${baseUrl}/admin/pricing`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    assert.deepEqual(body.plans.map((plan: any) => plan.id), ["pro"]);
    assert.equal(body.plans[0].priceUsd, 19);
    assert.equal(body.modelBilling["gpt-5.4"].outputPer1M, 18);
    assert.equal(body.offPeakActive, true);
    // Operator scheduling data never travels with the published prices.
    assert.equal("offPeak" in body, false);
    assert.equal("schedule" in body, false);
  });
});

test("an unconfigured workspace publishes empty price lists", async () => {
  await withPricingServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/admin/pricing`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    assert.deepEqual(body.plans, []);
    assert.deepEqual(body.modelBilling, {});
    assert.equal(body.offPeakActive, false);
  });
});
