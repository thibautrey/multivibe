import assert from "node:assert/strict";
import test from "node:test";
import {
  createRecapScheduler,
  createSerialQueue,
  type RecapReadiness,
  type RecapRunOutcome,
} from "./recap-scheduler.js";

const MINUTE = 60 * 1_000;
const HOUR = 60 * MINUTE;

function makeScheduler(overrides: {
  due?: (now: number) => boolean;
  readiness?: () => RecapReadiness;
  run?: (now: number) => Promise<RecapRunOutcome>;
} = {}) {
  let clock = 1_000_000;
  const runs: number[] = [];
  const logs: string[] = [];
  const warnings: string[] = [];
  let readiness: RecapReadiness = "ready";
  const scheduler = createRecapScheduler<{ key: string }>({
    label: "Recap",
    schedule: (now) => ({ key: String(Math.floor(now / HOUR)) }),
    isDue: () => overrides.due?.(clock) ?? true,
    key: (schedule) => schedule.key,
    ready: () => overrides.readiness?.() ?? readiness,
    run: async (_schedule, now) => {
      runs.push(now);
      return overrides.run
        ? overrides.run(now)
        : { sent: 1, failed: 0 };
    },
    now: () => clock,
    logger: {
      log: (message) => logs.push(message),
      warn: (message) => warnings.push(message),
    },
  });
  return {
    scheduler,
    runs,
    logs,
    warnings,
    setClock: (value: number) => {
      clock = value;
    },
    setReadiness: (value: RecapReadiness) => {
      readiness = value;
    },
  };
}

test("a completed period is not delivered again", async () => {
  const { scheduler, runs, setClock } = makeScheduler();
  await scheduler.runOnce();
  await scheduler.runOnce();
  assert.equal(runs.length, 1);

  // Same hour bucket: still the completed period.
  setClock(1_000_000 + 5 * MINUTE);
  await scheduler.runOnce();
  assert.equal(runs.length, 1);

  // Next hour bucket: a new period is due.
  setClock(1_000_000 + HOUR);
  await scheduler.runOnce();
  assert.equal(runs.length, 2);
});

test("nothing runs outside the due window", async () => {
  const { scheduler, runs } = makeScheduler({ due: () => false });
  await scheduler.runOnce();
  assert.equal(runs.length, 0);
});

test("a deferred analytics index retries on a later tick", async () => {
  const { scheduler, runs, setClock, setReadiness } = makeScheduler();
  setReadiness("defer");
  await scheduler.runOnce();
  assert.equal(runs.length, 0);

  setReadiness("ready");
  setClock(1_000_000 + MINUTE);
  await scheduler.runOnce();
  assert.equal(runs.length, 1);
});

test("an unavailable analytics index skips the period with a warning", async () => {
  const { scheduler, runs, warnings, setClock, setReadiness } = makeScheduler();
  setReadiness("unavailable");
  await scheduler.runOnce();
  assert.equal(runs.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /trace analytics is unavailable/);

  // The period is remembered: a later tick with a working index stays quiet.
  setReadiness("ready");
  setClock(1_000_000 + MINUTE);
  await scheduler.runOnce();
  assert.equal(runs.length, 0);
});

test("a failed delivery backs off an hour before retrying", async () => {
  const { scheduler, runs, setClock } = makeScheduler({
    run: async () => ({ sent: 0, failed: 1 }),
  });
  await scheduler.runOnce();
  assert.equal(runs.length, 1);

  setClock(1_000_000 + MINUTE);
  await scheduler.runOnce();
  assert.equal(runs.length, 1);

  setClock(1_000_000 + HOUR);
  await scheduler.runOnce();
  assert.equal(runs.length, 2);
});

test("an unconfigured relay keeps the period open", async () => {
  let attempts = 0;
  const { scheduler, runs, setClock } = makeScheduler({
    run: async () => {
      attempts += 1;
      return attempts === 1
        ? { sent: 0, failed: 0, skipped: "not_configured" }
        : { sent: 2, failed: 0 };
    },
  });
  await scheduler.runOnce();
  setClock(1_000_000 + MINUTE);
  await scheduler.runOnce();
  assert.equal(runs.length, 2);
});

test("concurrent ticks share one run", async () => {
  let release: (outcome: RecapRunOutcome) => void = () => undefined;
  const gate = new Promise<RecapRunOutcome>((resolve) => {
    release = resolve;
  });
  const { scheduler, runs } = makeScheduler({ run: () => gate });
  const first = scheduler.runOnce();
  const second = scheduler.runOnce();
  assert.equal(runs.length, 1);
  release({ sent: 1, failed: 0 });
  await Promise.all([first, second]);
  assert.equal(runs.length, 1);
});

test("the serial queue runs tasks one at a time and survives a failure", async () => {
  const queue = createSerialQueue();
  const events: string[] = [];
  const first = queue(async () => {
    events.push("first:start");
    await Promise.resolve();
    events.push("first:end");
    throw new Error("boom");
  });
  const second = queue(async () => {
    events.push("second");
    return "done";
  });
  await assert.rejects(first, /boom/);
  assert.equal(await second, "done");
  assert.deepEqual(events, ["first:start", "first:end", "second"]);
});
