import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCarbonFetchClient, type CarbonFetchClient } from "./energy-charts.js";
import { CarbonService, dateKeyRange, parseCarbonSettings, shiftDateKey, utcDateKey } from "./service.js";
import { CARBON_COUNTRIES } from "./countries.js";
import type { Account } from "../types.js";

const DAY_MS = 86_400_000;
const NOW = Date.parse("2026-12-11T09:00:00.000Z");
const YESTERDAY = shiftDateKey(utcDateKey(NOW), -1);

function serviceWith(dir: string, client?: CarbonFetchClient, now = () => NOW) {
  return new CarbonService({
    dbPath: path.join(dir, "carbon.sqlite"),
    client,
    now,
    autoRefresh: false,
    backfillDays: 2,
  }).initialize();
}

const TODAY_ISO = () => utcDateKey(NOW);

function toks(generated: number, total = generated) {
  return { total, generated };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "multivibe-carbon-svc-"));
}

const runtime: Account = {
  id: "gpu-1",
  provider: "openai-compatible",
  accessToken: "local",
  enabled: true,
  location: "personal-cluster",
  carbon: { country: "fr", energyKwhPerDay: 9 },
};

function snapshotResponse(gramsPerKwh: number) {
  return Response.json({
    interval_minutes: 60,
    data: [
      {
        values: {
          // 15 % nuclear (12 g), 85 % coal (820 g) — then scaled to the wanted value.
          nuclear: 1000,
          fossil_hard_coal: gramsPerKwh > 0 ? 1 : 0,
        },
      },
    ],
  });
}

test("carbon settings accept a European code and a daily energy estimate", () => {
  assert.deepEqual(parseCarbonSettings({ country: "FR", energyKwhPerDay: "12.3456" }), {
    ok: true,
    value: { country: "fr", energyKwhPerDay: 12.346 },
  });
  assert.deepEqual(parseCarbonSettings(undefined), { ok: true, value: undefined });
  assert.deepEqual(parseCarbonSettings({}), { ok: true, value: undefined });
  assert.equal(parseCarbonSettings({ country: "us" }).ok, false);
  assert.equal(parseCarbonSettings({ energyKwhPerDay: -1 }).ok, false);
  assert.equal(parseCarbonSettings({ energyKwhPerDay: "abc" }).ok, false);
});

test("a measured efficiency in Wh per 1k tokens is accepted next to the flat estimate", () => {
  assert.deepEqual(parseCarbonSettings({ country: "fr", whPerThousandTokens: "1.03" }), {
    ok: true,
    value: { country: "fr", whPerThousandTokens: 1.03 },
  });
  assert.deepEqual(parseCarbonSettings({ country: "fr", whPerThousandTokens: 0 }), {
    ok: true,
    value: { country: "fr" },
  });
  assert.equal(parseCarbonSettings({ whPerThousandTokens: -1 }).ok, false);
  assert.equal(parseCarbonSettings({ whPerThousandTokens: 5000 }).ok, false);
});

test("the token basis derives the day from the tokens served", async () => {
  const dir = tempDir();
  const service = serviceWith(dir);
  try {
    service.store.upsertIntensity({
      country: "fr",
      date: YESTERDAY,
      gramsPerKwh: 40,
      mixMwh: { nuclear: 1 },
      generationMwh: 1,
      unclassifiedMwh: 0,
      intervalMinutes: 60,
      source: "energy-charts",
      methodology: "production-mix-lifecycle-factors-v1",
      fetchedAt: NOW,
    });
    const measured: Account = { ...runtime, id: "gpu-measured", carbon: { country: "fr", whPerThousandTokens: 1.03 } };
    const summary = await service.summarize({
      accounts: [measured],
      days: [YESTERDAY],
      tokens: new Map([["gpu-measured", new Map([[YESTERDAY, toks(2_000_000)]])]]),
      persist: false,
    });
    const day = summary.days[0].accounts[0];
    assert.equal(summary.runtimes[0].basis, "tokens");
    assert.equal(day.basis, "tokens");
    assert.equal(day.energyKwh, 2.06, "2M tokens at 1.03 Wh/1k = 2.06 kWh");
    assert.equal(day.co2Grams, 2.06 * 40);
    // 1M tokens = 1.03 kWh here, so the per-token ratio is intensity × efficiency.
    assert.equal(day.gramsPerMillionTokens, 41.2);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the token basis prices generated tokens, not the prompt", async () => {
  const dir = tempDir();
  const service = serviceWith(dir);
  try {
    service.store.upsertIntensity({
      country: "fr",
      date: YESTERDAY,
      gramsPerKwh: 40,
      mixMwh: { nuclear: 1 },
      generationMwh: 1,
      unclassifiedMwh: 0,
      intervalMinutes: 60,
      source: "energy-charts",
      methodology: "production-mix-lifecycle-factors-v1",
      fetchedAt: NOW,
    });
    // A member sent 10M prompt tokens and the runtime generated 1M.
    const measured: Account = { ...runtime, id: "gpu-measured", carbon: { country: "fr", whPerThousandTokens: 1.03 } };
    const summary = await service.summarize({
      accounts: [measured],
      days: [YESTERDAY],
      tokens: new Map([["gpu-measured", new Map([[YESTERDAY, toks(1_000_000, 11_000_000)]])]]),
      persist: false,
    });
    const day = summary.days[0].accounts[0];
    assert.equal(day.energyKwh, 1.03, "only the 1M generated tokens draw the GPU");
    assert.equal(day.co2Grams, 41.2);
    assert.equal(day.gramsPerMillionTokens, 41.2, "g/M is per generated million");
    assert.equal(day.tokens, 11_000_000, "the day still reports every token moved");
    assert.equal(day.generatedTokens, 1_000_000);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the token basis without token history leaves the day unpriced", async () => {
  const dir = tempDir();
  const service = serviceWith(dir);
  try {
    service.store.upsertIntensity({
      country: "fr",
      date: YESTERDAY,
      gramsPerKwh: 40,
      mixMwh: { nuclear: 1 },
      generationMwh: 1,
      unclassifiedMwh: 0,
      intervalMinutes: 60,
      source: "energy-charts",
      methodology: "production-mix-lifecycle-factors-v1",
      fetchedAt: NOW,
    });
    const measured: Account = { ...runtime, id: "gpu-measured", carbon: { country: "fr", whPerThousandTokens: 1.03 } };
    const summary = await service.summarize({ accounts: [measured], days: [YESTERDAY], tokens: new Map() });
    const day = summary.days[0].accounts[0];
    assert.equal(day.energyKwh, null);
    assert.equal(day.co2Grams, null);
    assert.equal(service.store.listRuntimeEmissions({}).length, 0, "nothing is rolled up without tokens");
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a measured efficiency wins over a flat daily estimate", async () => {
  const dir = tempDir();
  const service = serviceWith(dir);
  try {
    service.store.upsertIntensity({
      country: "fr",
      date: YESTERDAY,
      gramsPerKwh: 40,
      mixMwh: { nuclear: 1 },
      generationMwh: 1,
      unclassifiedMwh: 0,
      intervalMinutes: 60,
      source: "energy-charts",
      methodology: "production-mix-lifecycle-factors-v1",
      fetchedAt: NOW,
    });
    const both: Account = { ...runtime, carbon: { country: "fr", energyKwhPerDay: 99, whPerThousandTokens: 1 } };
    const summary = await service.summarize({
      accounts: [both],
      days: [YESTERDAY],
      tokens: new Map([["gpu-1", new Map([[YESTERDAY, toks(1_000_000)]])]]),
      persist: false,
    });
    assert.equal(summary.runtimes[0].basis, "tokens");
    assert.equal(summary.days[0].accounts[0].energyKwh, 1);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the daily sweep stores every grid of a complete day and skips saved rows", async () => {
  const dir = tempDir();
  let calls = 0;
  const client = createCarbonFetchClient({
    minRequestIntervalMs: 0,
    fetchImpl: (async () => {
      calls += 1;
      return snapshotResponse(0);
    }) as typeof fetch,
  });
  const service = serviceWith(dir, client);
  try {
    const report = await service.refresh({ dates: [YESTERDAY] });
    assert.equal(report.stored, 37);
    assert.equal(calls, 37);
    assert.equal(service.store.status().days, 1);
    // The startup sweep only fills the days that are missing: the day before
    // yesterday is still absent, yesterday is complete.
    const second = await service.ensureDailySnapshots();
    assert.equal(second?.stored, 37);
    assert.deepEqual(second?.dates.map((entry) => entry.date), [shiftDateKey(YESTERDAY, -1)]);
    assert.equal(calls, 74);
    assert.equal(await service.ensureDailySnapshots(), null);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a failing grid does not abort the sweep", async () => {
  const dir = tempDir();
  let calls = 0;
  const client = createCarbonFetchClient({
    minRequestIntervalMs: 0,
    fetchImpl: (async (input: string | URL | Request) => {
      calls += 1;
      const url = new URL(String(input));
      return url.searchParams.get("country") === "ua"
        ? new Response("", { status: 404 })
        : snapshotResponse(0);
    }) as typeof fetch,
  });
  const service = serviceWith(dir, client);
  try {
    const report = await service.refresh({ dates: [YESTERDAY] });
    assert.equal(calls, 37);
    assert.equal(report.dates[0].noData.includes("ua"), true);
    assert.equal(report.stored, 36);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("today's estimate uses the latest saved day and says so", async () => {
  const dir = tempDir();
  const service = serviceWith(dir);
  try {
    service.store.upsertIntensity({
      country: "fr",
      date: YESTERDAY,
      gramsPerKwh: 50,
      mixMwh: { nuclear: 1 },
      generationMwh: 1,
      unclassifiedMwh: 0,
      intervalMinutes: 60,
      source: "energy-charts",
      methodology: "production-mix-lifecycle-factors-v1",
      fetchedAt: NOW,
    });
    const today = utcDateKey(NOW);
    const tokens = new Map([["gpu-1", new Map([[today, toks(2_000_000)]])]]);
    const summary = await service.summarize({ accounts: [runtime], days: [today], tokens });
    const day = summary.days[0];
    assert.equal(day.accounts[0].intensityDate, YESTERDAY);
    assert.equal(day.accounts[0].intensityEstimated, true);
    assert.equal(day.co2Grams, 9 * 50);
    assert.equal(day.gramsPerMillionTokens, (9 * 50) / 2_000_000 * 1_000_000);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a closed day is rolled up once and keeps its saved intensity afterwards", async () => {
  const dir = tempDir();
  const service = serviceWith(dir, undefined, () => NOW);
  try {
    service.store.upsertIntensity({
      country: "fr",
      date: YESTERDAY,
      gramsPerKwh: 40,
      mixMwh: { nuclear: 1 },
      generationMwh: 1,
      unclassifiedMwh: 0,
      intervalMinutes: 60,
      source: "energy-charts",
      methodology: "production-mix-lifecycle-factors-v1",
      fetchedAt: NOW,
    });
    const tokens = new Map([["gpu-1", new Map([[YESTERDAY, toks(1_000_000)]])]]);
    const first = await service.summarize({ accounts: [runtime], days: [YESTERDAY], tokens });
    assert.equal(first.days[0].accounts[0].source, "snapshot");
    const saved = service.store.listRuntimeEmissions({ from: YESTERDAY, to: YESTERDAY });
    assert.equal(saved.length, 1);
    // A later settings change must not rewrite the closed day.
    const account: Account = { ...runtime, carbon: { country: "de", energyKwhPerDay: 100 } };
    const again = await service.summarize({ accounts: [account], days: [YESTERDAY], tokens });
    assert.equal(again.days[0].accounts[0].source, "rollup");
    assert.equal(again.days[0].accounts[0].country, "fr");
    assert.equal(again.days[0].co2Grams, 9 * 40);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cloud and unconfigured runtimes are reported, never estimated", async () => {
  const dir = tempDir();
  const service = serviceWith(dir);
  try {
    const cloud: Account = { id: "openai", provider: "openai", accessToken: "x", enabled: true, location: "cloud" };
    const noEnergy: Account = { ...runtime, id: "gpu-2", carbon: { country: "fr" } };
    const noCountry: Account = { ...runtime, id: "gpu-3", carbon: { energyKwhPerDay: 4 } };
    const summary = await service.summarize({
      accounts: [cloud, noEnergy, noCountry],
      days: [YESTERDAY],
      tokens: new Map(),
    });
    assert.equal(summary.runtimes.length, 0);
    assert.deepEqual(
      summary.unconfigured.map((entry) => entry.reason).sort(),
      ["cloud-provider", "missing-country", "missing-energy"],
    );
    assert.equal(summary.totals.co2Grams, 0);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing intensity leaves the day unpriced instead of zero", async () => {
  const dir = tempDir();
  const service = serviceWith(dir);
  try {
    const summary = await service.summarize({ accounts: [runtime], days: [YESTERDAY], tokens: new Map() });
    assert.equal(summary.days[0].accounts[0].co2Grams, null);
    assert.deepEqual(summary.snapshots.missingIntensity, [{ accountId: "gpu-1", date: YESTERDAY }]);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("date helpers walk UTC days", () => {
  assert.equal(shiftDateKey("2026-03-01", -1), "2026-02-28");
  assert.equal(shiftDateKey("2026-12-31", 1), "2027-01-01");
  assert.equal(utcDateKey(NOW + DAY_MS), "2026-12-12");
});

test("a multi-day backfill asks each country once for the whole window", async () => {
  const dir = tempDir();
  const calls: Array<{ kind: string; from: string; to?: string }> = [];
  const snapshot = (country: string, date: string) => ({
    ok: true as const,
    snapshot: {
      country,
      date,
      gramsPerKwh: 40,
      mixMwh: { nuclear: 1 },
      generationMwh: 1,
      unclassifiedMwh: 0,
      intervalMinutes: 60,
      source: "energy-charts" as const,
      methodology: "production-mix-lifecycle-factors-v1",
      fetchedAt: NOW,
    },
  });
  const client = {
    intervalMs: 0,
    async fetchDay(country: string, date: string) {
      calls.push({ kind: "day", from: date });
      return snapshot(country, date);
    },
    async fetchRange(country: string, from: string, to: string) {
      calls.push({ kind: "range", from, to });
      const days = new Map<string, ReturnType<typeof snapshot>>();
      for (const date of dateKeyRange(from, to)) days.set(date, snapshot(country, date));
      return days;
    },
  } as unknown as CarbonFetchClient;
  const service = serviceWith(dir, client);
  try {
    const days = dateKeyRange(shiftDateKey(TODAY_ISO(), -3), shiftDateKey(TODAY_ISO(), -1));
    await service.refresh({ dates: days });
    assert.equal(calls.filter((call) => call.kind === "range").length, CARBON_COUNTRIES.length, "one range request per grid");
    assert.equal(calls.filter((call) => call.kind === "day").length, 0, "no per-day request");
    const stored = service.store.listIntensity({ country: "fr" });
    assert.equal(stored.length, 3, "every day of the window is saved");
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a rollup written before generated tokens existed is recomputed once", async () => {
  const dir = tempDir();
  const service = serviceWith(dir);
  try {
    service.store.upsertIntensity({
      country: "fr",
      date: YESTERDAY,
      gramsPerKwh: 50,
      mixMwh: { nuclear: 1 },
      generationMwh: 1,
      unclassifiedMwh: 0,
      intervalMinutes: 60,
      source: "energy-charts",
      methodology: "production-mix-lifecycle-factors-v1",
      fetchedAt: NOW,
    });
    // Written by a build that only knew the prompt-inclusive count.
    service.store.upsertRuntimeEmission({
      accountId: "gpu-1",
      date: YESTERDAY,
      country: "fr",
      basis: "daily-energy",
      whPerThousandTokens: null,
      energyKwh: 10,
      gramsPerKwh: 50,
      co2Grams: 500,
      tokensTotal: 1_000_000,
      tokensGenerated: 0,
      gramsPerMillionTokens: 500,
      computedAt: NOW - 1000,
    });
    const measured: Account = { ...runtime, id: "gpu-1", carbon: { country: "fr", energyKwhPerDay: 10 } };
    const summary = await service.summarize({
      accounts: [measured],
      days: [YESTERDAY],
      tokens: new Map([["gpu-1", new Map([[YESTERDAY, toks(100_000, 1_000_000)]])]]),
    });
    const day = summary.days[0].accounts[0];
    assert.equal(day.gramsPerMillionTokens, 5000, "500 g over 0.1M generated");
    const reread = service.store.listRuntimeEmissions({ accountId: "gpu-1" })[0];
    assert.equal(reread.tokensGenerated, 100_000, "the stale row is rewritten");
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a day with no generation inside a range never stops the sweep", async () => {
  const dir = tempDir();
  const requested: string[] = [];
  const snapshot = (country: string, date: string) => ({
    ok: true as const,
    snapshot: {
      country,
      date,
      gramsPerKwh: 40,
      mixMwh: { nuclear: 1 },
      generationMwh: 1,
      unclassifiedMwh: 0,
      intervalMinutes: 60,
      source: "energy-charts" as const,
      methodology: "production-mix-lifecycle-factors-v1",
      fetchedAt: NOW,
    },
  });
  const client = {
    intervalMs: 0,
    async fetchDay(country: string, date: string) {
      requested.push(country);
      return snapshot(country, date);
    },
    async fetchRange(country: string, from: string, to: string) {
      requested.push(country);
      const days = new Map<string, ReturnType<typeof snapshot> | { ok: false; reason: string }>();
      for (const date of dateKeyRange(from, to)) {
        // Every grid reports the first day, then five days without generation.
        const offset = dateKeyRange(from, to).indexOf(date);
        days.set(date, offset > 0 && offset < 6 ? { ok: false, reason: "no generation reported for this day" } : snapshot(country, date));
      }
      return days;
    },
  } as unknown as CarbonFetchClient;
  const service = serviceWith(dir, client);
  try {
    const days = dateKeyRange(shiftDateKey(TODAY_ISO(), -8), shiftDateKey(TODAY_ISO(), -1));
    const report = await service.refresh({ dates: days });
    assert.equal(report.failed, 0, "an empty day is not an upstream failure");
    assert.equal(requested.length, CARBON_COUNTRIES.length, "every grid is asked, none is dropped");
    assert.ok(service.store.listIntensity({ country: "xk" }).length > 0, "the last grid is stored too");
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unpriced local runtimes carry their host, tokens and machine owner", async () => {
  const dir = tempDir();
  const service = serviceWith(dir);
  try {
    service.store.upsertIntensity({
      country: "fr",
      date: YESTERDAY,
      gramsPerKwh: 40,
      mixMwh: { nuclear: 1 },
      generationMwh: 1,
      unclassifiedMwh: 0,
      intervalMinutes: 60,
      source: "energy-charts",
      methodology: "production-mix-lifecycle-factors-v1",
      fetchedAt: NOW,
    });
    const priced: Account = {
      ...runtime,
      id: "embed",
      email: "rig@example.test",
      baseUrl: "http://192.168.250.149:8100",
      carbon: { country: "fr", energyKwhPerDay: 2.326 },
    };
    const sibling: Account = {
      ...runtime,
      id: "router",
      baseUrl: "http://192.168.250.149:8102",
      carbon: { country: "fr" },
    };
    const lonely: Account = {
      ...runtime,
      id: "nas",
      baseUrl: "nas.lan:9000",
      carbon: {},
    };
    const cloud: Account = { id: "cloud", provider: "openai", accessToken: "x", enabled: true, location: "cloud" };
    const summary = await service.summarize({
      accounts: [priced, sibling, lonely, cloud],
      days: [YESTERDAY],
      tokens: new Map([
        ["embed", new Map([[YESTERDAY, toks(50_000, 900_000)]])],
        ["router", new Map([[YESTERDAY, toks(10_000, 120_000)]])],
        ["nas", new Map([[YESTERDAY, toks(2_000, 40_000)]])],
      ]),
      persist: false,
    });
    assert.equal(summary.runtimes.length, 1);
    assert.equal(summary.runtimes[0].host, "192.168.250.149", "the priced runtime names its machine");
    const byId = new Map(summary.unconfigured.map((entry) => [entry.accountId, entry]));
    assert.equal(byId.get("router")?.host, "192.168.250.149");
    assert.equal(byId.get("router")?.machineAccountId, "embed", "the machine is already priced");
    assert.equal(byId.get("router")?.machineLabel, "rig@example.test");
    assert.equal(byId.get("router")?.tokens, 120_000);
    assert.equal(byId.get("nas")?.host, "nas.lan", "a URL without a scheme still yields a host");
    assert.equal(byId.get("nas")?.machineAccountId, undefined, "a machine of its own");
    assert.equal(byId.get("nas")?.country ?? null, null, "no grid chosen yet");
    assert.equal(byId.get("cloud")?.reason, "cloud-provider");
    assert.equal(byId.get("cloud")?.host, undefined, "cloud providers are never grouped");
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a summary is reused for a moment instead of recomputed", async () => {
  const dir = tempDir();
  let clock = NOW;
  const service = serviceWith(dir, undefined, () => clock);
  try {
    service.store.upsertIntensity({
      country: "fr",
      date: YESTERDAY,
      gramsPerKwh: 40,
      mixMwh: { nuclear: 1 },
      generationMwh: 1,
      unclassifiedMwh: 0,
      intervalMinutes: 60,
      source: "energy-charts",
      methodology: "production-mix-lifecycle-factors-v1",
      fetchedAt: NOW,
    });
    const measured: Account = { ...runtime, id: "gpu-1", carbon: { country: "fr", energyKwhPerDay: 10 } };
    const input = {
      accounts: [measured],
      days: [YESTERDAY],
      tokens: new Map([["gpu-1", new Map([[YESTERDAY, toks(100_000, 1_000_000)]])]]),
    };
    const first = await service.summarize(input);
    const second = await service.summarize(input);
    assert.equal(second, first, "the same report object comes back from the memo");

    clock = NOW + 31_000;
    const third = await service.summarize(input);
    assert.notEqual(third, first, "past the TTL the report is rebuilt");

    service.invalidateSummaryCache();
    const fourth = await service.summarize(input);
    assert.notEqual(fourth, third, "a refresh clears the memo");
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
