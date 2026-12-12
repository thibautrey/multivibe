import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CarbonStore } from "./store.js";
import { tokensByAccountDay, warmTokenHistory } from "./token-history.js";

const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const TODAY = "2026-12-11";
const YESTERDAY = "2026-12-10";

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "multivibe-token-history-"));
  const store = new CarbonStore(path.join(dir, "carbon.sqlite")).initialize();
  return { dir, store };
}

function manager(readings?: Record<string, Array<{ accountId: string; tokensInput: number; tokensOutput: number }>>) {
  const calls: string[] = [];
  return {
    calls,
    async readStatsHistoryRange(sinceMs: number) {
      const date = new Date(sinceMs).toISOString().slice(0, 10);
      calls.push(date);
      const rows = readings?.[date] ?? [
        { accountId: "gpu-1", tokensInput: 900, tokensOutput: 100 },
      ];
      return rows.map((row) => ({ traceKind: "upstream-attempt", ...row }));
    },
  };
}

test("a closed day is scanned once, then served from the aggregate", async () => {
  const { dir, store } = tempStore();
  try {
    const trace = manager();
    const first = await tokensByAccountDay({
      traceManager: trace,
      store,
      dates: [YESTERDAY, TODAY],
      today: TODAY,
      now: () => NOW,
    });
    assert.deepEqual(trace.calls, [YESTERDAY, TODAY]);
    assert.equal(first.get("gpu-1")?.get(YESTERDAY)?.total, 1000);
    assert.equal(first.get("gpu-1")?.get(YESTERDAY)?.generated, 100);

    // Today is still moving: never frozen, always rescanned.
    trace.calls.length = 0;
    const second = await tokensByAccountDay({
      traceManager: trace,
      store,
      dates: [YESTERDAY, TODAY],
      today: TODAY,
      now: () => NOW,
    });
    assert.deepEqual(trace.calls, [TODAY], "the closed day is not read again");
    assert.equal(second.get("gpu-1")?.get(YESTERDAY)?.total, 1000);
    assert.equal(second.get("gpu-1")?.get(TODAY)?.total, 1000);
    assert.deepEqual([...store.scannedDates({ from: YESTERDAY, to: TODAY })], [YESTERDAY]);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the aggregate keeps every runtime of the day, prompt and generated apart", async () => {
  const { dir, store } = tempStore();
  try {
    const trace = manager({
      [YESTERDAY]: [
        { accountId: "gpu-1", tokensInput: 900, tokensOutput: 100 },
        { accountId: "gpu-1", tokensInput: 400, tokensOutput: 50 },
        { accountId: "gpu-2", tokensInput: 0, tokensOutput: 30 },
      ],
    });
    await tokensByAccountDay({ traceManager: trace, store, dates: [YESTERDAY], today: TODAY, now: () => NOW });
    const rows = store.listAccountTokens({ from: YESTERDAY, to: YESTERDAY });
    assert.deepEqual(
      rows.sort((a, b) => a.accountId.localeCompare(b.accountId)),
      [
        { accountId: "gpu-1", date: YESTERDAY, total: 1450, generated: 150 },
        { accountId: "gpu-2", date: YESTERDAY, total: 30, generated: 30 },
      ],
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a day is read from the hourly rollups when the analytics index offers them", async () => {
  const { dir, store } = tempStore();
  try {
    const calls: Array<[number, number]> = [];
    const trace = {
      calls: [] as string[],
      async readStatsHistoryRange() {
        throw new Error("the raw journal must not be read when rollups answer");
      },
      async readAccountDayTokens(sinceMs: number, untilMs: number) {
        calls.push([sinceMs, untilMs]);
        return [
          { accountId: "gpu-1", promptTokens: 900, completionTokens: 100 },
          // A runtime with no traffic that day stays out of the report.
          { accountId: "gpu-idle", promptTokens: 0, completionTokens: 0 },
        ];
      },
    };
    const report = await tokensByAccountDay({ traceManager: trace, store, dates: [YESTERDAY, TODAY], today: TODAY, now: () => NOW });
    assert.equal(calls.length, 2, "one window per day, today included");
    assert.equal(calls[0][1] - calls[0][0], 86_399_999, "a whole UTC day");
    assert.equal(report.get("gpu-1")?.get(YESTERDAY)?.total, 1000);
    assert.equal(report.get("gpu-1")?.get(YESTERDAY)?.generated, 100);
    assert.equal(report.has("gpu-idle"), false);
    // The closed day is frozen, so the next report reads it from the aggregate.
    calls.length = 0;
    await tokensByAccountDay({ traceManager: trace, store, dates: [YESTERDAY, TODAY], today: TODAY, now: () => NOW });
    assert.equal(calls.length, 1, "only the day in progress is asked again");
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the warm-up fills the window once and skips what is already known", async () => {
  const { dir, store } = tempStore();
  const messages: string[] = [];
  try {
    const trace = manager();
    const scanned = await warmTokenHistory({
      traceManager: trace,
      store,
      days: 4,
      today: TODAY,
      now: () => NOW,
      log: (message) => messages.push(message),
    });
    assert.equal(scanned, 3, "the three closed days of a 4-day window");
    assert.deepEqual(trace.calls.sort(), ["2026-12-08", "2026-12-09", "2026-12-10"]);

    trace.calls.length = 0;
    const again = await warmTokenHistory({
      traceManager: trace,
      store,
      days: 4,
      today: TODAY,
      now: () => NOW,
      log: (message) => messages.push(message),
    });
    assert.equal(again, 0, "nothing left to aggregate");
    assert.deepEqual(trace.calls, []);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
