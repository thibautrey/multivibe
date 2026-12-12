import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AddressInfo } from "node:net";
import express from "express";
import { createCarbonFetchClient } from "../../carbon/energy-charts.js";
import { CarbonService, shiftDateKey, utcDateKey } from "../../carbon/service.js";
import type { Account } from "../../types.js";
import { carbonRoutes } from "./carbon-routes.js";

const NOW = Date.parse("2026-12-11T09:00:00.000Z");
const TODAY = utcDateKey(NOW);
const YESTERDAY = shiftDateKey(TODAY, -1);

const runtime: Account = {
  id: "gpu-1",
  provider: "openai-compatible",
  accessToken: "local",
  enabled: true,
  location: "personal-cluster",
  email: "rig@example.test",
  carbon: { country: "fr", energyKwhPerDay: 10 },
};
const cloud: Account = { id: "openai-1", provider: "openai", accessToken: "x", enabled: true, location: "cloud" };

async function withServer(
  run: (base: string, service: CarbonService, dir: string) => Promise<void>,
  fetchImpl?: typeof fetch,
  accounts: Account[] = [runtime, cloud],
  traceManagerOverride?: any,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "multivibe-carbon-routes-"));
  const service = new CarbonService({
    dbPath: path.join(dir, "carbon.sqlite"),
    autoRefresh: false,
    now: () => NOW,
    client: fetchImpl
      ? createCarbonFetchClient({ minRequestIntervalMs: 0, fetchImpl })
      : createCarbonFetchClient({ minRequestIntervalMs: 0, fetchImpl: (async () => new Response("", { status: 404 })) as typeof fetch }),
  }).initialize();
  service.store.upsertIntensity({
    country: "fr",
    date: YESTERDAY,
    gramsPerKwh: 50,
    mixMwh: { nuclear: 10, fossil_gas: 1 },
    generationMwh: 11,
    unclassifiedMwh: 0,
    intervalMinutes: 60,
    source: "energy-charts",
    methodology: "production-mix-lifecycle-factors-v1",
    fetchedAt: NOW,
  });
  const app = express();
  app.use(express.json());
  app.use(
    "/admin/carbon",
    carbonRoutes({
      service,
      store: { listAccounts: async () => accounts, getSettings: async () => ({}) } as any,
      traceManager: traceManagerOverride ?? {
        readStatsHistoryRange: async (sinceMs: number, untilMs: number) =>
          sinceMs <= NOW && untilMs >= NOW
            ? [
                { at: NOW - 1000, accountId: "gpu-1", traceKind: "upstream-attempt", tokensInput: 900_000, tokensOutput: 100_000, status: 200, isError: false },
                { at: NOW - 900, accountId: "gpu-1", traceKind: "client-request", tokensInput: 900_000, tokensOutput: 100_000, status: 200, isError: false },
                { at: NOW - 800, accountId: "openai-1", traceKind: "upstream-attempt", tokensInput: 5_000_000, tokensOutput: 1_000_000, status: 200, isError: false },
              ]
            : [],
      } as any,
    }),
  );
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/admin`;
  try {
    await run(base, service, dir);
  } finally {
    server.close();
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("GET /carbon/summary prices only configured runtimes and counts attempts once", async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/carbon/summary?days=1`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.from, TODAY);
    const day = body.days[0];
    assert.equal(day.accounts.length, 1);
    assert.equal(day.accounts[0].accountId, "gpu-1");
    // Today has no snapshot yet: yesterday's intensity is used and flagged.
    assert.equal(day.accounts[0].intensityDate, YESTERDAY);
    assert.equal(day.accounts[0].intensityEstimated, true);
    assert.equal(day.accounts[0].co2Grams, 500);
    // Every token moved, prompt included: the denominator of a member's share.
    assert.equal(day.accounts[0].tokens, 1_000_000);
    assert.equal(day.accounts[0].generatedTokens, 100_000);
    // g/M is per million *generated* tokens: 500 g over 0.1M.
    assert.equal(day.accounts[0].gramsPerMillionTokens, 5000);
    assert.equal(body.totals.allTokens, 7_000_000);
    assert.deepEqual(body.unconfigured.map((entry: any) => entry.accountId), ["openai-1"]);
    assert.equal(body.snapshots.latestDate, YESTERDAY);
  });
});

test("GET /carbon/countries lists every European grid with its latest saved intensity", async () => {
  await withServer(async (base) => {
    const body = await (await fetch(`${base}/carbon/countries`)).json();
    assert.equal(body.countries.length, 37);
    const france = body.countries.find((entry: any) => entry.code === "fr");
    assert.equal(france.gramsPerKwh, 50);
    assert.equal(france.date, YESTERDAY);
    assert.equal(body.countries.find((entry: any) => entry.code === "de").gramsPerKwh, undefined);
  });
});

test("GET /carbon/intensity filters by day and country", async () => {
  await withServer(async (base) => {
    const rows = await (await fetch(`${base}/carbon/intensity?country=fr&from=${YESTERDAY}&to=${YESTERDAY}`)).json();
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0].mixMwh.nuclear, 10);
    const empty = await (await fetch(`${base}/carbon/intensity?country=de`)).json();
    assert.equal(empty.rows.length, 0);
  });
});

test("POST /carbon/refresh accepts a background sweep", async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/carbon/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dates: [YESTERDAY], force: true }),
    });
    assert.equal(response.status, 202);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.methodology, "production-mix-lifecycle-factors-v1");
  });
});

test("a runtime measured in Wh per 1k tokens is priced from the tokens it served", async () => {
  const measured: Account = {
    id: "gpu-1",
    provider: "openai-compatible",
    accessToken: "local",
    enabled: true,
    location: "personal-cluster",
    carbon: { country: "fr", whPerThousandTokens: 1.03 },
  };
  await withServer(async (base) => {
    const body = await (await fetch(`${base}/carbon/summary?days=1`)).json();
    const day = body.days[0].accounts[0];
    assert.equal(day.basis, "tokens");
    assert.equal(day.tokens, 1_000_000);
    // 100k generated tokens at 1.03 Wh/1k = 0.103 kWh; the prompt draws nothing.
    assert.equal(day.generatedTokens, 100_000);
    assert.equal(day.energyKwh, 0.103);
    assert.equal(day.co2Grams, 0.103 * 50);
    assert.equal(day.gramsPerMillionTokens, (0.103 * 50) / 0.1, "51.5 g per million generated");
    assert.equal(body.runtimes[0].whPerThousandTokens, 1.03);
    assert.equal(body.runtimes[0].energyKwhPerDay, null);
  }, undefined, [measured]);
});

test("the comparison form lists served models without building a report", async () => {
  const asked: Array<{ sinceMs?: number; untilMs?: number }> = [];
  const modelsOnly = {
    readStatsHistoryRange: async () => [],
    // A whole report over the same window used to answer this list; the route
    // must ask for names only.
    listServedModels: async (sinceMs?: number, untilMs?: number) => {
      asked.push({ sinceMs, untilMs });
      return ["gpt-6.1-sol", "qwen3-embedding-8b"];
    },
    getTraceStats: async () => {
      throw new Error("a full report must not be built for the model list");
    },
  } as any;
  await withServer(async (base) => {
    const before = Date.now();
    const body = await (await fetch(`${base}/carbon/comparisons`)).json();
    const after = Date.now();
    assert.deepEqual(body.availableModels, ["gpt-6.1-sol", "qwen3-embedding-8b"]);
    assert.equal(asked.length, 1);
    // A 30-day window that ends at request time, never an unbounded scan.
    assert.equal(asked[0].untilMs! - asked[0].sinceMs!, 30 * 86_400_000);
    assert.equal(asked[0].untilMs! >= before && asked[0].untilMs! <= after, true);
  }, undefined, [runtime, cloud], modelsOnly);
});

test("a second dashboard load does not scan the journal again", async () => {
  let scans = 0;
  const counting = {
    readStatsHistoryRange: async (sinceMs: number, untilMs: number) => {
      scans += 1;
      return sinceMs <= NOW && untilMs >= NOW
        ? [
            { at: NOW - 1000, accountId: "gpu-1", traceKind: "upstream-attempt", tokensInput: 900_000, tokensOutput: 100_000, status: 200, isError: false },
          ]
        : [];
    },
  } as any;
  await withServer(async (base) => {
    await fetch(`${base}/carbon/summary?days=1`);
    assert.equal(scans, 1);
    await fetch(`${base}/carbon/summary?days=1`);
    assert.equal(scans, 1, "the memo answers without touching the traces");

    // A different window is a different report and does scan.
    await fetch(`${base}/carbon/summary?days=2`);
    assert.equal(scans, 3, "yesterday and today for the 2-day window");
  }, undefined, [runtime, cloud], counting);
});
