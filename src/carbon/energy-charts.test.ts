import assert from "node:assert/strict";
import test from "node:test";
import {
  createCarbonFetchClient,
  parsePublicPowerPayload,
  parsePublicPowerRange,
  publicPowerRangeUrl,
  publicPowerUrl,
} from "./energy-charts.js";

const payload = {
  schema_version: "2.0",
  endpoint: "public_power",
  country: "fr",
  timezone: "Europe/Paris",
  resolution: "PT15M",
  interval_minutes: 15,
  unit: "MW",
  data: [
    { timestamp: "2026-12-10T00:00:00+01:00", values: { nuclear: 48000, fossil_gas: 4000, load: 62000, cross_border_electricity_trading: -3000 } },
    { timestamp: "2026-12-10T00:15:00+01:00", values: { nuclear: 48000, fossil_gas: 4000, load: 61000, cross_border_electricity_trading: -2800 } },
    { timestamp: "2026-12-10T00:30:00+01:00", values: { nuclear: 48000, fossil_gas: 4000, load: 61000, cross_border_electricity_trading: -2700 } },
    { timestamp: "2026-12-10T00:45:00+01:00", values: { nuclear: 48000, fossil_gas: 4000, load: 61000, cross_border_electricity_trading: -2600 } },
  ],
};

test("the public power URL targets one country and one day", () => {
  const url = publicPowerUrl("fr", "2026-12-10");
  assert.match(url, /^https:\/\/api\.energy-charts\.info\/v2\/public_power\?/);
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get("country"), "fr");
  assert.equal(parsed.searchParams.get("start"), "2026-12-10");
  assert.equal(parsed.searchParams.get("end"), "2026-12-10");
});

test("a full day payload becomes a snapshot with mix, energy and intensity", () => {
  const result = parsePublicPowerPayload("fr", "2026-12-10", payload, 1_700_000_000_000);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.snapshot.country, "fr");
  assert.equal(result.snapshot.date, "2026-12-10");
  assert.equal(result.snapshot.intervalMinutes, 15);
  assert.equal(result.snapshot.timezone, "Europe/Paris");
  // 4 samples × 0.25 h × 48 GW = 48 GWh
  assert.equal(result.snapshot.mixMwh.nuclear, 48_000);
  assert.equal(result.snapshot.generationMwh, 52_000);
  const expected = (48_000 * 1000 * 12 + 4_000 * 1000 * 490) / (52_000 * 1000);
  assert.ok(Math.abs((result.snapshot.gramsPerKwh ?? 0) - expected) < 1e-6);
  assert.equal(result.snapshot.methodology, "production-mix-lifecycle-factors-v1");
  assert.equal(result.snapshot.fetchedAt, 1_700_000_000_000);
});

test("an empty day is reported as no data, not as zero emissions", () => {
  const result = parsePublicPowerPayload("ua", "2026-12-10", { data: [] });
  assert.deepEqual(result, { ok: false, reason: "no production data for this day" });
});

test("a day with no generation is not saved", () => {
  const result = parsePublicPowerPayload("fr", "2026-12-10", {
    interval_minutes: 15,
    data: [{ values: { load: 5000 } }],
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "no generation reported for this day");
});

test("an API error body never becomes a snapshot", () => {
  const result = parsePublicPowerPayload("fr", "2026-12-10", { error: "country not found" });
  assert.equal(result.ok, false);
});

test("a 404 from the API means this grid has no data for the day", async () => {
  const client = createCarbonFetchClient({
    minRequestIntervalMs: 0,
    fetchImpl: (async () => new Response("", { status: 404 })) as typeof fetch,
  });
  const result = await client.fetchDay("ua", "2026-12-10");
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.status, 404);
});

test("a throttled day is retried after widening the spacing, then it narrows", async () => {
  let slept = 0;
  const statuses = [429, 200, 200];
  const client = createCarbonFetchClient({
    minRequestIntervalMs: 10,
    maxRequestIntervalMs: 1000,
    backoffMultiplier: 4,
    sleep: async (ms) => { slept += ms; },
    fetchImpl: (async () => {
      const status = statuses.shift() ?? 200;
      return status === 200 ? Response.json(payload) : new Response("", { status });
    }) as typeof fetch,
  });
  assert.equal(client.intervalMs, 10);
  const first = await client.fetchDay("fr", "2026-12-10");
  assert.equal(first.ok, true, "the retry after a 429 returns the day");
  assert.equal(client.intervalMs, 20, "a success halves the widened spacing");
  assert.equal((await client.fetchDay("fr", "2026-12-10")).ok, true);
  assert.equal(client.intervalMs, 10);
  assert.ok(slept > 0, "the retry waits for the widened window");
});

test("a day that stays throttled gives up after the configured retries", async () => {
  let calls = 0;
  const client = createCarbonFetchClient({
    minRequestIntervalMs: 10,
    maxRequestIntervalMs: 40,
    backoffMultiplier: 4,
    retries: 2,
    sleep: async () => {},
    fetchImpl: (async () => {
      calls += 1;
      return new Response("", { status: 429 });
    }) as typeof fetch,
  });
  const result = await client.fetchDay("fr", "2026-12-10");
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.status, 429);
  assert.equal(calls, 3, "initial attempt plus two retries");
  assert.equal(client.intervalMs, 40, "the spacing is capped");
});

test("a network error is retried before it is reported", async () => {
  let calls = 0;
  const client = createCarbonFetchClient({
    minRequestIntervalMs: 10,
    sleep: async () => {},
    fetchImpl: (async () => {
      calls += 1;
      if (calls === 1) throw new Error("ECONNRESET");
      return Response.json(payload);
    }) as typeof fetch,
  });
  const result = await client.fetchDay("fr", "2026-12-10");
  assert.equal(result.ok, true);
  assert.equal(calls, 2);
});

test("one range request becomes one snapshot per calendar day", () => {
  const url = publicPowerRangeUrl("fr", "2026-12-08", "2026-12-10");
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get("start"), "2026-12-08");
  assert.equal(parsed.searchParams.get("end"), "2026-12-10");

  const range = parsePublicPowerRange(
    "fr",
    {
      timezone: "Europe/Paris",
      interval_minutes: 60,
      data: [
        { timestamp: "2026-12-08T00:00:00+01:00", values: { nuclear: 1000, fossil_gas: 0 } },
        { timestamp: "2026-12-08T01:00:00+01:00", values: { nuclear: 1000, fossil_gas: 0 } },
        { timestamp: "2026-12-09T00:00:00+01:00", values: { nuclear: 0, fossil_gas: 1000 } },
        { timestamp: "2026-12-09T01:00:00+01:00", values: { nuclear: 0, fossil_gas: 1000 } },
      ],
    },
    1_700_000_000_000,
  );
  assert.deepEqual([...range.keys()].sort(), ["2026-12-08", "2026-12-09"]);
  const clean = range.get("2026-12-08");
  const dirty = range.get("2026-12-09");
  assert.equal(clean?.ok, true);
  assert.equal(dirty?.ok, true);
  if (!clean?.ok || !dirty?.ok) return;
  assert.equal(clean.snapshot.gramsPerKwh, 12, "nuclear only");
  assert.equal(dirty.snapshot.gramsPerKwh, 490, "gas only");
  assert.equal(clean.snapshot.date, "2026-12-08");
  assert.equal(clean.snapshot.methodology, "production-mix-lifecycle-factors-v1");
});

test("a range backfill costs one request per country, not one per day", async () => {
  let calls = 0;
  const client = createCarbonFetchClient({
    minRequestIntervalMs: 0,
    fetchImpl: (async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          interval_minutes: 60,
          data: [
            { timestamp: "2026-12-08T00:00:00+01:00", values: { nuclear: 500 } },
            { timestamp: "2026-12-09T00:00:00+01:00", values: { nuclear: 500 } },
            { timestamp: "2026-12-10T00:00:00+01:00", values: { nuclear: 500 } },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch,
  });
  const days = await client.fetchRange("fr", "2026-12-08", "2026-12-10");
  assert.equal(calls, 1);
  assert.equal(days.size, 3);
  assert.equal(days.get("2026-12-10")?.ok, true);
});

test("a throttled range is retried like a single day", async () => {
  let calls = 0;
  const client = createCarbonFetchClient({
    minRequestIntervalMs: 0,
    fetchImpl: (async () => {
      calls += 1;
      if (calls === 1) return new Response("", { status: 429 });
      return new Response(
        JSON.stringify({
          interval_minutes: 60,
          data: [
            { timestamp: "2026-12-08T00:00:00+01:00", values: { nuclear: 500 } },
            { timestamp: "2026-12-09T00:00:00+01:00", values: { nuclear: 500 } },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch,
  });
  const days = await client.fetchRange("fr", "2026-12-08", "2026-12-09");
  assert.equal(calls, 2);
  assert.equal(days.get("2026-12-09")?.ok, true);
});
