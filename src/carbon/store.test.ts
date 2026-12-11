import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { CarbonStore } from "./store.js";

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "multivibe-carbon-"));
  const store = new CarbonStore(path.join(dir, "carbon.sqlite")).initialize();
  return { store, dir };
}

const france = {
  country: "fr",
  date: "2026-12-10",
  gramsPerKwh: 52.418,
  mixMwh: { nuclear: 48_000, fossil_gas: 4_000 },
  generationMwh: 52_000,
  unclassifiedMwh: 0,
  intervalMinutes: 15,
  timezone: "Europe/Paris",
  resolution: "PT15M",
  source: "energy-charts",
  methodology: "production-mix-lifecycle-factors-v1",
  fetchedAt: 1_700_000_000_000,
};

test("a daily snapshot round-trips mix and intensity", () => {
  const { store, dir } = tempStore();
  try {
    store.upsertIntensity(france);
    const row = store.getIntensity("fr", "2026-12-10");
    assert.equal(row?.gramsPerKwh, 52.42);
    assert.deepEqual(row?.mixMwh, { nuclear: 48_000, fossil_gas: 4_000 });
    assert.equal(row?.generationMwh, 52_000);
    assert.equal(row?.timezone, "Europe/Paris");
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("re-saving the same country and day replaces the snapshot", () => {
  const { store, dir } = tempStore();
  try {
    store.upsertIntensity(france);
    store.upsertIntensity({ ...france, gramsPerKwh: 60, fetchedAt: 1_700_000_000_999 });
    assert.equal(store.getIntensity("fr", "2026-12-10")?.gramsPerKwh, 60);
    assert.equal(store.status().days, 1);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the latest saved day is picked per country, cheapest intensity first", () => {
  const { store, dir } = tempStore();
  try {
    store.upsertIntensity({ ...france, date: "2026-12-09", gramsPerKwh: 80 });
    store.upsertIntensity({ ...france, date: "2026-12-10", gramsPerKwh: 50 });
    store.upsertIntensity({ ...france, country: "de", gramsPerKwh: 300, date: "2026-12-10" });
    const latest = store.latestByCountry();
    assert.deepEqual(latest.map((row) => [row.country, row.date, row.gramsPerKwh]), [
      ["fr", "2026-12-10", 50],
      ["de", "2026-12-10", 300],
    ]);
    assert.deepEqual(store.latestByCountry("2026-12-09").map((row) => [row.country, row.date]), [
      ["fr", "2026-12-09"],
    ]);
    assert.equal(store.status().countries, 2);
    assert.equal(store.status().latestDate, "2026-12-10");
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runtime rollups are idempotent and filterable", () => {
  const { store, dir } = tempStore();
  try {
    const row = {
      accountId: "runtime-1",
      date: "2026-12-09",
      country: "fr",
      basis: "daily-energy" as const,
      whPerThousandTokens: null,
      energyKwh: 12,
      gramsPerKwh: 50,
      co2Grams: 600,
      tokensTotal: 3_000_000,
            tokensGenerated: 3_000_000,
      gramsPerMillionTokens: 200,
      computedAt: 1,
    };
    store.upsertRuntimeEmission(row);
    store.upsertRuntimeEmission({ ...row, co2Grams: 660, computedAt: 2 });
    const rows = store.listRuntimeEmissions({ from: "2026-12-01", to: "2026-12-31" });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].co2Grams, 660);
    assert.equal(rows[0].gramsPerMillionTokens, 200);
    assert.equal(rows[0].basis, "daily-energy");
    assert.equal(rows[0].whPerThousandTokens, null);
    assert.equal(store.listRuntimeEmissions({ accountId: "other" }).length, 0);
    assert.equal(store.status().runtimeRows, 1);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a token-basis rollup keeps its efficiency and survives a reopen", () => {
  const { store, dir } = tempStore();
  try {
    store.upsertRuntimeEmission({
      accountId: "runtime-2",
      date: "2026-12-09",
      country: "fr",
      basis: "tokens",
      whPerThousandTokens: 1.03,
      energyKwh: 2.06,
      gramsPerKwh: 40,
      co2Grams: 82.4,
      tokensTotal: 2_000_000,
            tokensGenerated: 2_000_000,
      gramsPerMillionTokens: 41.2,
      computedAt: 1,
    });
    const [row] = store.listRuntimeEmissions({ accountId: "runtime-2" });
    assert.equal(row.basis, "tokens");
    assert.equal(row.whPerThousandTokens, 1.03);
    assert.equal(row.energyKwh, 2.06);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a database written before the efficiency mode gains the new columns", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "multivibe-carbon-migrate-"));
  const file = path.join(dir, "carbon.sqlite");
  const legacy = new Database(file);
  legacy.exec(`CREATE TABLE runtime_emissions_daily (
    account_id TEXT NOT NULL, date TEXT NOT NULL, country TEXT NOT NULL, energy_kwh REAL NOT NULL,
    grams_per_kwh REAL NOT NULL, co2_grams REAL NOT NULL, tokens_total INTEGER NOT NULL,
    grams_per_million_tokens REAL, computed_at INTEGER NOT NULL, PRIMARY KEY (account_id, date))`);
  legacy.prepare("INSERT INTO runtime_emissions_daily VALUES (?,?,?,?,?,?,?,?,?)")
    .run("old", "2026-12-09", "fr", 5, 40, 200, 1_000_000, 200, 1);
  legacy.close();
  const store = new CarbonStore(file).initialize();
  try {
    const [row] = store.listRuntimeEmissions({ accountId: "old" });
    assert.equal(row.basis, "daily-energy");
    assert.equal(row.co2Grams, 200);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
