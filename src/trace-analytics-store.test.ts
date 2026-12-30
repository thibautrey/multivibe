import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TraceAnalyticsStore } from "./trace-analytics-store.js";
import { createTraceManager, normalizeTrace, toStatsHistoryEntry, buildTraceStats, buildBucketTraceStats, createUsageAggregate, addTraceToAggregate, finalizeAggregate, createEmptyBucket, addTraceToBucket, MAX_BUCKET_SAMPLES, type TraceEntry } from "./traces.js";
import { aggregateSessionUsage, sessionTurnsFor } from "./session-usage.js";
import { sessionKeyOf } from "./session-identity.js";
import { aggregateProjectUsage } from "./project-usage.js";
import { installModelsDevPricing } from "./model-pricing.js";
import { drainUserUsage } from "./user-usage-accounting.js";

const BASE = 1_790_000_000_000;
function trace(id: string, at=BASE): TraceEntry {
  return { id, at, completedAt: at+10, route: "/responses", status: 200, isError: false, stream: true, lifecycleState: "completed", latencyMs: 100, ttftMs: 20,
    model: "gpt-4o-mini", provider: "openai", usageStatus: "measured", tokensInput: 20, tokensInputCached: 10, tokensOutput: 5, tokensTotal: 25,
    application: "codex", codexSessionId: "session-one", clientRequestId: id, projectId: "project-one", costUsd: 0.1 };
}
async function fixture(t: test.TestContext) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"multivibe-index-"));
  const config={dbPath:path.join(dir,"stats.sqlite"),historyFilePath:path.join(dir,"history.jsonl"),filePath:path.join(dir,"journal.jsonl"),externalWriter:true,retentionMax:3};
  let store=await TraceAnalyticsStore.open(config);
  t.after(async()=>{await store.close();await fs.rm(dir,{recursive:true,force:true});});
  return {config,get store(){return store;},async reopen(){await store.close();store=await TraceAnalyticsStore.open(config);return store;}};
}
const lines=(records:TraceEntry[])=>records.map(t=>JSON.stringify(t)).join("\n")+"\n";

test("models.dev backfills absent costs once, preserves recorded/free costs and rebuilds reports", async t => {
  const f = await fixture(t);
  f.config.retentionMax = 10;
  const missing = { ...trace("missing"), model: "future-sol", costUsd: undefined, costStatus: "unpriced" as const,
    tokensInput: 100000, tokensInputCached: 20000, tokensOutput: 10000 };
  f.store.append([missing, { ...missing, id: "recorded", costUsd: 0.7 }, { ...missing, id: "free", costUsd: 0 },
    { ...missing, id: "unknown", model: "unpublished" }, { ...missing, id: "no-usage", usageStatus: "missing" }], undefined, true);
  f.store.sessions({}); // Materialize the old report before correcting the history.
  installModelsDevPricing({ openai: [{ id: "future-sol", cost: { input: 2, output: 10, cache_read: 0.1 } }] }, BASE);
  t.after(() => installModelsDevPricing({}, BASE));
  f.store.enablePricingBackfill();
  await f.store.sync();
  const records = f.store.query("range", {}) as TraceEntry[];
  const priced = records.find(r => r.id === "missing")!;
  assert.ok(Math.abs(priced.costUsd! - 0.262) < 1e-12);
  assert.equal(priced.costStatus, "estimated");
  assert.match(priced.pricingVersion!, /^models.dev:/);
  assert.equal(records.find(r => r.id === "recorded")!.costUsd, 0.7);
  assert.equal(records.find(r => r.id === "free")!.costUsd, 0);
  assert.equal(records.find(r => r.id === "unknown")!.costUsd, undefined);
  assert.equal(records.find(r => r.id === "no-usage")!.costUsd, undefined);
  assert.equal(f.store.status.pricingBackfill?.updated, 1);
  const total = f.store.stats({}).stats.totals.costUsd;
  assert.ok(Math.abs(total - 0.962) < 1e-12);
  assert.ok(Math.abs(f.store.sessions({}).sessions[0].costUsd - total) < 1e-12);
  assert.ok(Math.abs(f.store.query("trace", { id: "missing" }).costUsd - 0.262) < 1e-12);
  await f.reopen();
  installModelsDevPricing({ openai: [{ id: "future-sol", cost: { input: 100, output: 100 } },
    { id: "unpublished", cost: { input: 1, output: 1 } }] }, BASE + 1);
  f.store.enablePricingBackfill();
  await f.store.sync();
  const after = f.store.query("range", {}) as TraceEntry[];
  assert.equal(after.find(r => r.id === "missing")!.costUsd, priced.costUsd);
  assert.equal(after.find(r => r.id === "unknown")!.costUsd, undefined, "a later catalog does not trigger a second backfill");
  assert.equal(f.store.status.pricingBackfill?.updated, 1);
  assert.equal(f.store.status.pricingBackfill?.state, "complete");
  assert.ok(Math.abs(f.store.sessions({}).sessions[0].costUsd - total) < 1e-12, "report rebuilds preserve the migration result after a price change");
  f.store.append([missing, { ...missing, id: "unknown", model: "unpublished" }], undefined, true);
  assert.equal(f.store.query("trace", { id: "missing" }).costUsd, priced.costUsd, "journal replay preserves recorded costs");
  assert.equal(f.store.query("trace", { id: "unknown" }).costUsd, undefined, "journal replay preserves the one-time unknown result");
});

test("interrupted cost backfill resumes committed batches and rebuilds affected hours", async t => {
  const f = await fixture(t);
  f.store.append(Array.from({ length: 1005 }, (_, i) => ({ ...trace(`backfill-${i}`), model: "future-resume", costUsd: undefined })));
  installModelsDevPricing({ openai: [{ id: "future-resume", cost: { input: 2, output: 10 } }] }, BASE);
  t.after(() => installModelsDevPricing({}, BASE));
  // Finish import IO first, then interrupt at the first migration batch yield.
  f.config.externalWriter = false;
  await f.store.sync();
  f.store.enablePricingBackfill();
  const closing = new Promise<void>((resolve, reject) => setImmediate(() => { f.store.close().then(resolve, reject); }));
  const syncing = f.store.sync();
  await Promise.all([syncing, closing]);
  assert.equal(f.store.status.pricingBackfill?.state, "running");
  assert.equal(f.store.status.pricingBackfill?.updated, 1000);
  await f.reopen();
  f.store.enablePricingBackfill();
  await f.store.sync();
  assert.equal(f.store.status.pricingBackfill?.updated, 1005);
  assert.equal(f.store.status.pricingBackfill?.state, "complete");
  assert.equal(f.store.stats({}).stats.totals.requests, 1005);
  assert.ok(Math.abs(f.store.stats({}).stats.totals.costUsd - 1005 * 0.00009) < 1e-12);
});

test("indexed migration/restart and journal rotation preserve exact counts and bounded recent traces",async t=>{
  const f=await fixture(t);
  const records=Array.from({length:2100},(_,i)=>trace(`id-${i}`,BASE+i));
  await fs.writeFile(f.config.historyFilePath,lines(records.slice(0,2000)));
  await fs.writeFile(f.config.filePath,lines(records));
  await f.store.sync();
  assert.equal(f.store.status.indexed,2100);
  assert.equal(f.store.query("recent",{}).length,3);
  assert.equal(f.store.stats({}).stats.totals.tokensTotal,2100*25);
  await f.reopen();await f.store.sync();assert.equal(f.store.status.indexed,2100);
  await fs.rename(f.config.filePath,`${f.config.filePath}.previous`);
  await fs.writeFile(f.config.filePath,lines([trace("new-one")]));
  await f.store.sync();
  assert.equal(f.store.status.indexed,2101);
  await assert.rejects(fs.stat(`${f.config.filePath}.previous`),{code:"ENOENT"});
  assert.equal(f.store.query("trace",{id:"new-one"}).id,"new-one");
  const recent=f.store.query("recent",{});
  assert.ok(recent.length<=3);
});

test("time boundaries, filters, usage and retry/session semantics match existing implementations",async t=>{
  const f=await fixture(t);
  const hour=Math.floor(BASE/3_600_000)*3_600_000;
  const records=[trace("before",hour+1),trace("inside",hour+100),trace("hour2",hour+3_600_000),trace("hour3",hour+7_200_000),
    {...trace("retry",hour+102),isError:true,status:429,clientRequestId:"inside"},
    {...trace("client",hour+103),traceKind:"client-request" as const},
    {...trace("outside",hour+8_000_000),application:"other",projectId:"other"}];
  const canonical=records.map(t=>normalizeTrace(toStatsHistoryEntry(t))!);
  f.store.append(records);
  for(const filter of [{},{sinceMs:hour+100,untilMs:hour+7_200_000},{sinceMs:hour+101,untilMs:hour+101},{sinceMs:hour+7_200_001}]){
    const selected=canonical.filter(t=>(filter.sinceMs===undefined||t.at>=filter.sinceMs)&&(filter.untilMs===undefined||t.at<=filter.untilMs));
    const actual=f.store.stats(filter).stats,expected=buildTraceStats(selected);
    assert.equal(actual.totals.tokensTotal,expected.totals.tokensTotal);
    assert.equal(actual.totals.requests,expected.totals.requests);
    assert.equal(actual.totals.errors,expected.totals.errors);
    const report=f.store.sessions({...filter,limit:1});const legacy=aggregateSessionUsage(selected);
    assert.deepEqual(report.summary,legacy.summary);
    assert.deepEqual(report.sessions,JSON.parse(JSON.stringify(legacy.sessions.slice(0,1))));assert.equal(report.total,legacy.sessions.length);
  }
  const filter={sinceMs:hour+100,untilMs:hour+7_200_000,application:"codex",projectId:"project-one"};
  const selected=canonical.filter(t=>t.at>=filter.sinceMs&&t.at<=filter.untilMs&&(!t.traceKind||t.traceKind==="upstream-attempt"));
  const agg=createUsageAggregate();selected.forEach(t=>addTraceToAggregate(agg,t));
  const usage=f.store.usage(filter);
  assert.deepEqual(usage.totals,finalizeAggregate(agg));
  assert.deepEqual(usage.byProject,aggregateProjectUsage(selected));
  const sessionKey=aggregateSessionUsage(canonical).sessions[0].sessionKey;
  assert.deepEqual(f.store.query("turns",{sessionKey}).turns,sessionTurnsFor(canonical,sessionKey));
});

test("split UTF-8, invalid lines and truncated journal never advance past an incomplete record",async t=>{
  const f=await fixture(t);const first=trace("étoile");const buffer=Buffer.from(lines([first]));
  await fs.writeFile(f.config.filePath,buffer.subarray(0,buffer.length-2));
  await f.store.sync();assert.equal(f.store.status.indexed,0);
  await fs.appendFile(f.config.filePath,buffer.subarray(buffer.length-2));
  await f.store.sync();assert.equal(f.store.status.indexed,1);
  await fs.appendFile(f.config.filePath,"broken\n"+lines([trace("second")]));
  await f.store.sync();assert.equal(f.store.status.indexed,2);assert.equal(f.store.status.invalidLines,1);
  await fs.writeFile(f.config.filePath,lines([trace("third")]));
  await f.store.sync();assert.equal(f.store.status.indexed,3);
});

test("worker RPC queries remain independent from synchronous HTTP-thread storage",async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"multivibe-worker-"));
  const filePath=path.join(dir,"journal.jsonl"),historyFilePath=path.join(dir,"history.jsonl");
  await fs.writeFile(historyFilePath,lines([trace("existing")]));
  const manager=createTraceManager({filePath,historyFilePath,indexedHistoryPath:path.join(dir,"index.sqlite"),externalWriter:true});
  t.after(async()=>{await manager.close();await fs.rm(dir,{recursive:true,force:true});});
  await manager.initialize();
  await manager.queryAnalytics!("sync",{});
  const results=await Promise.all(Array.from({length:10},()=>manager.getTraceStats()));
  assert.ok(results.every(result=>result.stats.totals.requests===1));
  assert.equal(manager.getPersistenceStatus().analytics?.ready,true);
});

test("oversized sessions spill to disk while preserving turn medians, growth and retry costs",async t=>{
  const f=await fixture(t);
  const records=Array.from({length:10002},(_,i)=>({...trace(`large-${i}`,BASE+i),tokensInput:20+i,clientRequestId:`turn-${i}`}));
  for(let i=0;i<records.length;i+=1000)f.store.append(records.slice(i,i+1000));
  const actual=f.store.sessions({limit:1}).sessions[0];
  const expected=aggregateSessionUsage(records.map(t=>normalizeTrace(toStatsHistoryEntry(t))!)).sessions[0];
  for(const field of ["costUsd","costUsdWithoutCache","cacheSavingsUsd"] as const) {
    assert.ok(Math.abs(actual[field]-expected[field])<1e-8);
    actual[field]=expected[field];
  }
  assert.deepEqual(actual,JSON.parse(JSON.stringify(expected)));
  const page=f.store.query("turns",{sessionKey:actual.sessionKey,limit:10,offset:500});
  assert.equal(page.total,10002);assert.equal(page.turns.length,10);assert.equal(page.turns[0].clientRequestId,"turn-500");
});


test("analytics database and SQLite sidecars keep private permissions", async t => {
  const f=await fixture(t);
  for (const suffix of ["", "-wal", "-shm"]) {
    const info=await fs.stat(f.config.dbPath+suffix);
    assert.equal(info.mode & 0o777,0o600);
  }
});

test("large session turn state updates incrementally, including late retries after restart",async t=>{
  const f=await fixture(t);
  const records=Array.from({length:10002},(_,i)=>trace(`delta-${i}`,BASE+i));
  for(let i=0;i<records.length;i+=1000)f.store.append(records.slice(i,i+1000));
  const until=BASE+20000;
  assert.equal(f.store.sessions({untilMs:until}).summary.turns,10002);
  const added={...trace('new-delta',BASE+10003),clientRequestId:'new-delta'};
  f.store.append([added]);
  assert.equal(f.store.sessions({untilMs:until+1}).summary.turns,10003);
  await f.reopen();
  const late={...trace('late-delta',BASE+1),clientRequestId:'delta-1'};
  f.store.append([late]);
  const report=f.store.sessions({untilMs:until+2});
  const expected=aggregateSessionUsage([...records,added,late].map(t=>normalizeTrace(toStatsHistoryEntry(t))!));
  assert.equal(report.summary.turns,expected.summary.turns);
  assert.equal(report.summary.inputTokens,expected.summary.inputTokens);
  assert.ok(Math.abs(report.summary.costUsd-expected.summary.costUsd)<1e-8);
  assert.deepEqual(report.summary.initialInputTokenBuckets,expected.summary.initialInputTokenBuckets);
});

test("API key attribution: byApiKey, filters and legacy schema upgrade", async t => {
  const f = await fixture(t);
  f.config.retentionMax = 20;
  const at = BASE + 3_600_000;
  const a = { ...trace("key-a", at), apiKeyId: "configured:codex", apiKeyPreview: "mv_first••••abcd" };
  const b = { ...trace("key-b", at), apiKeyId: "configured:codex", apiKeyPreview: "mv_first••••abcd", tokensOutput: 9, tokensTotal: 29, costUsd: 0.2 };
  const c = { ...trace("key-c", at), apiKeyId: "11111111-2222-4333-8444-555555555555", apiKeyPreview: "mv_second••••wxyz", application: "harness-opencode" };
  const keyless = { ...trace("key-none", at), apiKeyId: undefined };
  f.store.append([a, b, c, keyless], undefined, true);

  const usage = f.store.usage({});
  const byKey = new Map(usage.byApiKey.map((entry: any) => [entry.apiKeyId, entry]));
  assert.equal(byKey.get("configured:codex").requests, 2, "attempts from one key aggregate together");
  assert.equal(byKey.get("configured:codex").keyPreview, "mv_first••••abcd");
  assert.equal(byKey.get("configured:codex").application, "codex");
  assert.equal(byKey.get("11111111-2222-4333-8444-555555555555").requests, 1);
  assert.equal(byKey.get("11111111-2222-4333-8444-555555555555").application, "harness-opencode");
  assert.equal(byKey.get("unattributed").requests, 1, "keyless calls stay visible");
  // Key rows must expose the project-grade money and percentile dimensions.
  for (const field of ["costUsd", "requestsWithCost", "unpricedRequests", "avgLatencyMs", "latencyP50Ms", "latencyP95Ms", "firstAt", "lastAt"]) {
    assert.ok(field in byKey.get("configured:codex"), `byApiKey exposes ${field}`);
  }
  assert.ok(Math.abs(byKey.get("configured:codex").costUsd - 0.3) < 1e-12);
  assert.equal(byKey.get("unattributed").application, undefined, "unattributed is not an application");
  const summedCost = (usage.byApiKey as any[]).reduce((sum, entry) => sum + entry.costUsd, 0);
  const byProjectCost = (usage.byProject as any[]).reduce((sum, entry) => sum + entry.costUsd, 0);
  assert.ok(Math.abs(summedCost - byProjectCost) < 1e-9, "per-key costs reconcile with the project range total");

  // Aggregated hourly rollups must honour the narrowing filter, not just raw edges.
  const filtered = f.store.usage({ apiKeyId: "configured:codex" });
  assert.equal(filtered.totals.requests, 2);
  assert.equal((filtered as any).byApiKey.length, 1);
  const exactHour = f.store.usage({ sinceMs: at, untilMs: at + 60_000, apiKeyId: "11111111-2222-4333-8444-555555555555" });
  assert.equal(exactHour.totals.requests, 1);
  assert.equal(f.store.sessions({ apiKeyId: "configured:codex" }).sessions.length, 1);
  assert.equal(f.store.sessions({ apiKeyId: "11111111-2222-4333-8444-555555555555" }).sessions.length, 1);

  // Reopening an older database shape must add the column without losing rows.
  await f.reopen();
  assert.equal((f.store.usage({}).byApiKey as any[]).length, 3);
  assert.equal(f.store.usage({ apiKeyId: "configured:codex" }).totals.requests, 2);
});

test("key-filtered trace stats stay bounded to the key and exclude other keys", async t => {
  const f = await fixture(t);
  f.config.retentionMax = 20;
  // Complete hours (not edge hours): these only resolve through hourly rollups.
  const hour = Math.floor(BASE / 3_600_000) * 3_600_000 + 3_600_000;
  const keyed = { ...trace("hour-a", hour + 1_000), apiKeyId: "configured:codex", apiKeyPreview: "mv_a••••1111" };
  const other = { ...trace("hour-b", hour + 2_000), apiKeyId: "configured:other", apiKeyPreview: "mv_b••••2222" };
  const keyless = { ...trace("hour-c", hour + 3_000), apiKeyId: undefined };
  f.store.append([keyed, other, keyless], undefined, true);

  const narrow = { sinceMs: hour, untilMs: hour + 3_600_000 - 1 };
  assert.equal(f.store.stats({ ...narrow, apiKeyId: "configured:codex" }).stats.totals.requests, 1);
  assert.equal(f.store.stats(narrow).stats.totals.requests, 3);
  assert.equal(f.store.stats({ ...narrow, apiKeyId: "configured:other" }).stats.totals.requests, 1);
  // The key filter must not leak another key's cost or tokens.
  const filtered = f.store.usage({ ...narrow, apiKeyId: "configured:codex" });
  assert.equal(filtered.totals.requests, 1);
  assert.equal((filtered as any).byApiKey.length, 1);

  // Session turns must honour the same narrowing, including their total count.
  const sessionKey = sessionKeyOf(keyed)!;
  const allTurns = f.store.query("turns", { ...narrow, sessionKey, limit: 50 }) as { total: number; turns: any[] };
  const ownTurns = f.store.query("turns", { ...narrow, sessionKey, apiKeyId: "configured:codex", limit: 50 }) as { total: number; turns: any[] };
  const otherTurns = f.store.query("turns", { ...narrow, sessionKey, apiKeyId: "configured:ghost", limit: 50 }) as { total: number; turns: any[] };
  // The fixture shares one Codex session across keys, so the unfiltered session
  // has one turn per key while each key sees only its own.
  assert.equal(allTurns.total, 3);
  assert.equal(ownTurns.total, 1);
  assert.equal(ownTurns.turns.length, 1);
  assert.equal(ownTurns.turns[0].clientRequestId, "hour-a", "only the selected key's turn is returned");
  assert.equal(otherTurns.total, 0, "a foreign key reports no turns");
  assert.equal(otherTurns.turns.length, 0);
});

test("legacy history without per-key buckets is rebuilt once by the backfill", async t => {
  const f = await fixture(t);
  f.config.retentionMax = 20;
  const hour = Math.floor(BASE / 3_600_000) * 3_600_000 + 7_200_000;
  f.store.append([
    { ...trace("bf-a", hour + 1_000), apiKeyId: "configured:legacy", apiKeyPreview: "mv_l••••9999" },
    { ...trace("bf-b", hour + 2_000), apiKeyId: "configured:legacy", apiKeyPreview: "mv_l••••9999" },
  ], undefined, true);
  // Simulate a database produced before the per-key buckets existed.
  (f.store as any).db.prepare("DELETE FROM buckets_by_key").run();
  (f.store as any).db.prepare("DELETE FROM metadata WHERE key=?").run("api-key-buckets-2026-11-16-v1");
  await f.reopen();
  assert.equal(f.store.status.keyBucketBackfill?.state, "running");
  await f.store.sync();
  assert.equal(f.store.status.keyBucketBackfill?.state, "complete");
  const narrow = { sinceMs: hour, untilMs: hour + 3_600_000 - 1, apiKeyId: "configured:legacy" };
  assert.equal(f.store.stats(narrow).stats.totals.requests, 2);
  // A second sync is a no-op, not a re-scan.
  const scanned = f.store.status.keyBucketBackfill?.scanned;
  await f.store.sync();
  assert.equal(f.store.status.keyBucketBackfill?.scanned, scanned);
});

test("user usage batches follow the revision cursor and skip anonymous traces", async t => {
  const f = await fixture(t);
  f.store.append([
    trace("anonymous"),
    { ...trace("one"), userId: "usr_a" },
    { ...trace("started"), userId: "usr_a", lifecycleState: "started" },
    { ...trace("failed"), userId: "usr_b", status: 0 },
    { ...trace("two"), userId: "usr_b" },
  ]);
  const first = f.store.query("user-usage", { after: 0, limit: 1 }) as {
    next: number; count: number; traces: TraceEntry[];
  };
  assert.equal(first.count, 1);
  assert.deepEqual(first.traces.map((entry) => entry.id), ["one"]);
  assert.equal(first.traces[0].userId, "usr_a");

  const rest = f.store.query("user-usage", { after: first.next, limit: 100 }) as {
    next: number; count: number; traces: TraceEntry[];
  };
  assert.deepEqual(rest.traces.map((entry) => entry.id), ["two"], "anonymous, started and failed traces are not billable");
  assert.equal(rest.count, 2, "the skipped failed trace still advances the cursor");
  assert.ok(rest.next > first.next);

  f.store.query("set-user-usage-cursor", { value: rest.next });
  assert.equal(f.store.query("user-usage-cursor", {}), rest.next);
  await f.reopen();
  assert.equal(f.store.query("user-usage-cursor", {}), rest.next, "the accounting cursor survives a restart");
  const none = f.store.query("user-usage", { after: rest.next, limit: 100 }) as { traces: TraceEntry[] };
  assert.deepEqual(none.traces, []);
});

test("user usage accounting reads an anonymous history only once", async t => {
  const f = await fixture(t);
  const billed: string[] = [];
  const drain = () => drainUserUsage({
    query: async (action, args) => f.store.query(action, args),
    record: entry => { billed.push(entry.id); },
    flush: async () => {},
  });
  f.store.append([trace("anonymous-one"), trace("anonymous-two")]);
  assert.deepEqual(await drain(), { applied: 0, cursor: 2 }, "traces without a user still move the cursor");
  assert.equal(f.store.query("user-usage-cursor", {}), 2, "the next pass starts behind them");

  f.store.append([trace("anonymous-three"), { ...trace("member"), userId: "usr_a" }]);
  await drain();
  await drain();
  assert.deepEqual(billed, ["member"], "a later member trace is counted exactly once");
});

const HOUR_MS = 3_600_000;
function legacyBucketStats(store: TraceAnalyticsStore) {
  const reviver = (_key: string, value: any) => value && value.$map ? new Map(value.$map) : value;
  const rows = (store as any).db.prepare("SELECT payload FROM buckets ORDER BY at").all() as Array<{ payload: string }>;
  return buildBucketTraceStats(rows.map(row => JSON.parse(row.payload, reviver)), 0);
}
function normalized(records: TraceEntry[]): TraceEntry[] {
  return records.map(record => normalizeTrace(toStatsHistoryEntry(record))!);
}

test("columnar counters accumulate batches, avoid the JSON blob and survive duplicate appends", async t => {
  const f = await fixture(t);
  // Completing the gate on an empty database makes new hours columnar immediately.
  await f.store.sync();
  assert.equal(f.store.status.bucketColumnsBackfill?.state, "complete");
  const hour = Math.floor(BASE / HOUR_MS) * HOUR_MS;
  const first = [
    trace("counters-a", hour + 1),
    { ...trace("counters-b", hour + 2), status: 429, isError: true, providerAttempts: 2, recoveredRetry: true },
  ];
  const second = [
    { ...trace("counters-c", hour + 3), tokensInput: 40, tokensInputCached: 8, tokensInputCacheWrite: 3, tokensOutput: 9, tokensTotal: 49, costUsd: 0.25 },
    { ...trace("counters-d", hour + 4), model: "totally-unpriced-model-xyz", costUsd: undefined, costStatus: "unpriced" as const },
    { ...trace("counters-e", hour + HOUR_MS + 5) },
  ];
  f.store.append(first);
  f.store.append(second);
  const db = (f.store as any).db;
  const row = db.prepare("SELECT * FROM bucket_counters WHERE at=?").get(hour);
  assert.equal(row.requests, 4);
  assert.equal(row.upstream_attempts, 4);
  assert.equal(row.errors, 1);
  assert.equal(row.retried_requests, 1);
  assert.equal(row.recovered_requests, 1);
  assert.equal(row.tokens_input, 20 * 4 + 20);
  assert.equal(row.tokens_input_cached, 10 * 3 + 8);
  assert.equal(row.tokens_cache_write, 3);
  assert.equal(row.tokens_output, 5 * 4 + 4);
  assert.equal(row.tokens_total, 25 * 4 + 24);
  assert.equal(row.unpriced_requests, 1);
  assert.equal(row.latency_samples, 4);
  assert.equal(db.prepare("SELECT count(*) AS n FROM buckets WHERE at=?").get(hour).n, 0, "a columnar hour never rewrites the legacy blob");
  assert.equal(db.prepare("SELECT count(*) AS n FROM bucket_samples WHERE at=?").get(hour).n, 4 + 3 + 3, "four latency plus three TTFT and input-token samples (the 429 is excluded)");
  const keyRows = db.prepare("SELECT key, at FROM bucket_key_counters").all();
  assert.equal(keyRows.length, 2, "both hours carry an unattributed key rollup");
  assert.equal(db.prepare("SELECT count(*) AS n FROM bucket_key_counters WHERE at=?").get(hour).n, 1, "keyless traffic is still a key rollup");
  // Replaying the same trace ids must change neither counters nor samples.
  const before = db.prepare("SELECT requests, errors, tokens_total, latency_samples FROM bucket_counters WHERE at=?").get(hour);
  const samplesBefore = db.prepare("SELECT count(*) AS n FROM bucket_samples WHERE at=?").get(hour).n;
  f.store.append(first);
  assert.deepEqual(db.prepare("SELECT requests, errors, tokens_total, latency_samples FROM bucket_counters WHERE at=?").get(hour), before);
  assert.equal(db.prepare("SELECT count(*) AS n FROM bucket_samples WHERE at=?").get(hour).n, samplesBefore);
  // The report reads the same numbers from columns, without any blob.
  const stats = f.store.stats({}).stats;
  assert.equal(stats.totals.requests, 5);
  assert.equal(stats.totals.tokensTotal, 25 * 4 + 24 + 25);
  assert.equal(stats.totals.costUsd, 0.55);  await f.reopen();
  assert.equal(f.store.stats({}).stats.totals.requests, 5, "columns survive a restart");
});

test("bounded samples keep the legacy reservoir slots and cap every group at 2000", async t => {
  const f = await fixture(t);
  await f.store.sync();
  const hour = Math.floor(BASE / HOUR_MS) * HOUR_MS;
  const records = Array.from({ length: 2_100 }, (_, i) => ({
    ...trace(`cap-${i}`, hour + i % 3_000_000),
    latencyMs: 40 + i,
    ttftMs: 5 + (i % 400),
    tokensInput: 100 + (i % 50),
    tokensInputCached: i % 10,
    tokensOutput: 3 + (i % 7),
  }));
  for (let i = 0; i < records.length; i += 700) f.store.append(records.slice(i, i + 700));
  const expected = createEmptyBucket(hour);
  for (const record of normalized(records)) addTraceToBucket(expected, record);
  assert.equal(expected.latencies.length, MAX_BUCKET_SAMPLES);
  const db = (f.store as any).db;
  const latency = db.prepare("SELECT seq, value FROM bucket_samples WHERE at=? AND kind='latency' ORDER BY seq").all(hour) as Array<{ seq: number; value: number }>;
  assert.equal(latency.length, MAX_BUCKET_SAMPLES);
  for (const row of latency) assert.equal(row.value, expected.latencies[row.seq], `latency slot ${row.seq} matches the legacy reservoir`);
  const groups = [...expected.ttftGroups.values()];
  assert.equal(groups.length, 1);
  const ttft = db.prepare("SELECT seq, value FROM bucket_samples WHERE at=? AND kind='ttft' ORDER BY seq").all(hour) as Array<{ seq: number; value: number }>;
  const inputs = db.prepare("SELECT seq, value FROM bucket_samples WHERE at=? AND kind='input-token' ORDER BY seq").all(hour) as Array<{ seq: number; value: number }>;
  assert.equal(ttft.length, MAX_BUCKET_SAMPLES);
  assert.equal(inputs.length, MAX_BUCKET_SAMPLES);
  for (const row of ttft) assert.equal(row.value, groups[0].ttftSamples[row.seq]);
  for (const row of inputs) assert.equal(row.value, groups[0].inputTokenSamples[row.seq]);
  const counters = db.prepare("SELECT * FROM bucket_counters WHERE at=?").get(hour);
  assert.equal(counters.requests, 2_100);
  assert.equal(counters.latency_samples, MAX_BUCKET_SAMPLES);
  const groupRow = db.prepare("SELECT * FROM bucket_ttft_counters WHERE at=?").get(hour);
  assert.equal(groupRow.samples, 2_100);
  assert.equal(groupRow.ttft_samples, MAX_BUCKET_SAMPLES);
  assert.equal(groupRow.input_token_samples, MAX_BUCKET_SAMPLES);
  // Percentiles read the same bounded set as the legacy report.
  assert.deepEqual(f.store.stats({}).stats.timeseries[0].latencyP95Ms, buildBucketTraceStats([expected], 0).stats.timeseries[0].latencyP95Ms);
});

test("columnar reports are deeply identical to the legacy blob path over the same fixture", async t => {
  const f = await fixture(t);
  f.config.retentionMax = 100;
  const hour = Math.floor(BASE / HOUR_MS) * HOUR_MS;
  const records: TraceEntry[] = [];
  for (let i = 0; i < 40; i += 1) {
    records.push({ ...trace(`eq-a-${i}`, hour + i * 1_000), apiKeyId: i % 2 ? "key-alpha" : "key-beta", apiKeyPreview: i % 2 ? "mv_a" : "mv_b" });
  }
  for (let i = 0; i < 25; i += 1) {
    records.push({
      ...trace(`eq-b-${i}`, hour + HOUR_MS + i * 1_000),
      apiKeyId: i % 3 ? "key-alpha" : undefined,
      model: i % 2 ? "gpt-5" : "gpt-4o-mini",
      isError: i % 7 === 0,
      status: i % 7 === 0 ? 500 : 200,
      stream: i % 2 === 0,
      ttftMs: i % 2 === 0 ? 10 + i : undefined,
      tokensInputCacheWrite: i,
      costUsd: i % 4 === 0 ? undefined : 0.013 * i,
      costStatus: i % 4 === 0 ? "unpriced" as const : undefined,
      clientRequestId: `turn-${i % 3}`,
    });
  }
  for (let i = 0; i < 12; i += 1) {
    records.push({
      ...trace(`eq-c-${i}`, hour + 2 * HOUR_MS + i * 1_000),
      apiKeyId: "key-gamma",
      traceKind: "client-request" as const,
      providerAttempts: (i % 3) + 1,
      recoveredRetry: i % 2 === 0,
      accountSelection: { reason: i % 2 ? "sticky" : "quota-headroom", nearLimitCount: i, rotated: i % 3 === 0, selectedHeadroomPercent: 10 + i } as any,
    });
  }
  f.store.append(records);
  const db = (f.store as any).db;
  assert.equal(f.store.status.bucketColumnsBackfill?.state, "running");
  assert.equal(db.prepare("SELECT count(*) AS n FROM bucket_counters").get().n, 0, "appends before the gate complete use the legacy blob");
  const legacy = legacyBucketStats(f.store);
  const windows = [
    {},
    { sinceMs: hour + 500, untilMs: hour + HOUR_MS + 500 },
    { sinceMs: hour + HOUR_MS, untilMs: hour + 2 * HOUR_MS - 1 },
    { untilMs: hour },
  ];
  const before = windows.map(filter => f.store.stats(filter));
  const keys = ["key-alpha", "key-beta", "key-gamma"];
  const beforeKeys = keys.map(apiKeyId => f.store.stats({ apiKeyId }));
  const beforeEdges = f.store.stats({ sinceMs: hour + 500, untilMs: hour + HOUR_MS + 500, apiKeyId: "key-alpha" });
  assert.deepEqual(before[0].stats, legacy.stats, "the pre-migration report is the legacy blob report");
  await f.store.sync();
  assert.equal(f.store.status.bucketColumnsBackfill?.state, "complete");
  assert.ok(Number(db.prepare("SELECT count(*) AS n FROM bucket_counters").get().n) >= 3);
  assert.ok(Number(db.prepare("SELECT count(*) AS n FROM bucket_samples").get().n) > 0);
  // Same fixture, old path (blob) and new path (columns) must be deeply equal.
  assert.deepEqual(f.store.stats({}).stats, legacyBucketStats(f.store).stats);
  assert.deepEqual(windows.map(filter => f.store.stats(filter)), before);
  assert.deepEqual(keys.map(apiKeyId => f.store.stats({ apiKeyId })), beforeKeys);
  assert.deepEqual(f.store.stats({ sinceMs: hour + 500, untilMs: hour + HOUR_MS + 500, apiKeyId: "key-alpha" }), beforeEdges);
  // A second sync is a no-op and a restart keeps the same values.
  await f.store.sync();
  assert.deepEqual(windows.map(filter => f.store.stats(filter)), before);
  await f.reopen();
  assert.equal(f.store.status.bucketColumnsBackfill?.state, "complete");
  assert.deepEqual(windows.map(filter => f.store.stats(filter)), before);
});

test("an hour without a counters row still falls back to its legacy blob", async t => {
  const f = await fixture(t);
  const hour = Math.floor(BASE / HOUR_MS) * HOUR_MS;
  f.store.append([trace("fallback-a", hour + 1), { ...trace("fallback-b", hour + 2), apiKeyId: "key-fallback" }]);
  const before = f.store.stats({});
  const beforeKey = f.store.stats({ apiKeyId: "key-fallback" });
  await f.store.sync();
  assert.deepEqual(f.store.stats({}), before);
  const db = (f.store as any).db;
  for (const table of ["bucket_counters", "bucket_model_counters", "bucket_ttft_counters", "bucket_samples"]) {
    db.prepare(`DELETE FROM ${table} WHERE at=?`).run(hour);
  }
  for (const table of ["bucket_key_counters", "bucket_key_model_counters", "bucket_key_ttft_counters", "bucket_key_samples"]) {
    db.prepare(`DELETE FROM ${table} WHERE at=?`).run(hour);
  }
  assert.deepEqual(f.store.stats({}), before, "a missing counters row falls back to the blob");
  assert.deepEqual(f.store.stats({ apiKeyId: "key-fallback" }), beforeKey);
});

test("served models come from the hourly rollups and the open hour, never a report", async t => {
  const f = await fixture(t);
  const hour = Math.floor(BASE / HOUR_MS) * HOUR_MS;
  f.store.append([
    trace("models-a", hour + 100),
    { ...trace("models-b", hour + 200), model: "gpt-6.1-sol" },
    { ...trace("models-c", hour + HOUR_MS + 100), model: "qwen3-embedding-8b" },
  ]);
  assert.deepEqual(f.store.query("models", {}), ["gpt-4o-mini", "gpt-6.1-sol", "qwen3-embedding-8b"]);
  // A window inside one hour is served from the raw entries of that hour.
  assert.deepEqual(f.store.query("models", { sinceMs: hour + 1, untilMs: hour + HOUR_MS - 1 }), ["gpt-4o-mini", "gpt-6.1-sol"]);
  // A complete hour is served from its rollup, and only from that hour.
  assert.deepEqual(f.store.query("models", { sinceMs: hour + HOUR_MS, untilMs: hour + 2 * HOUR_MS - 1 }), ["qwen3-embedding-8b"]);
  // Nothing served in this window, so no model leaks in from another day.
  assert.deepEqual(f.store.query("models", { sinceMs: hour + 5 * HOUR_MS, untilMs: hour + 6 * HOUR_MS }), []);
});

test("per-account token totals match a raw scan of the same window", async t => {
  const f = await fixture(t);
  const hour = Math.floor(BASE / HOUR_MS) * HOUR_MS;
  f.store.append([
    { ...trace("tokens-a", hour + 100), accountId: "gpu-1" },
    { ...trace("tokens-b", hour + 200), accountId: "gpu-1", tokensInput: 40, tokensOutput: 6, tokensTotal: 46 },
    // A client-request row is not an upstream attempt and never bills tokens.
    { ...trace("tokens-c", hour + 300), accountId: "gpu-1", traceKind: "client-request", tokensInput: 999, tokensOutput: 999 },
    { ...trace("tokens-d", hour + HOUR_MS + 100), accountId: "cloud-1", model: "gpt-6.1-sol" },
  ]);
  const window = { sinceMs: hour, untilMs: hour + 2 * HOUR_MS };
  const expected = new Map<string, { promptTokens: number; completionTokens: number }>();
  for (const row of f.store.query("range", window) as TraceEntry[]) {
    if (row.traceKind && row.traceKind !== "upstream-attempt") continue;
    if (!row.accountId) continue;
    const current = expected.get(row.accountId) ?? { promptTokens: 0, completionTokens: 0 };
    current.promptTokens += row.tokensInput ?? 0;
    current.completionTokens += row.tokensOutput ?? 0;
    expected.set(row.accountId, current);
  }
  const reported = f.store.query("account-tokens", window) as Array<{ accountId: string; promptTokens: number; completionTokens: number }>;
  assert.deepEqual(
    reported,
    [...expected.entries()].map(([accountId, row]) => ({ accountId, ...row })).sort((left, right) => left.accountId.localeCompare(right.accountId)),
  );
  assert.deepEqual(reported.map((row) => row.accountId), ["cloud-1", "gpu-1"]);
  assert.equal(reported.find((row) => row.accountId === "gpu-1")!.promptTokens, 60);
});

test("key-last-used returns one timestamp per API key without a usage report", async t => {
  const f = await fixture(t);
  const hour = Math.floor(BASE / HOUR_MS) * HOUR_MS;
  f.store.append([
    { ...trace("key-used-a", hour + 100), apiKeyId: "configured:alpha" },
    { ...trace("key-used-b", hour + 900), apiKeyId: "configured:alpha" },
    { ...trace("key-used-c", hour + 400), apiKeyId: "configured:beta" },
    trace("key-used-none", hour + 999),
  ]);
  const report = f.store.query("key-last-used", {});
  assert.deepEqual(report, { "configured:alpha": hour + 900, "configured:beta": hour + 400 });
  f.store.append([{ ...trace("key-used-d", hour + 1_000), apiKeyId: "configured:beta" }]);
  assert.equal(f.store.query("key-last-used", {})["configured:beta"], hour + 1_000, "cached report expires or reflects new activity");
});

test("recent-page pages and filters the live tail in SQLite", async t => {
  const f = await fixture(t);
  f.config.retentionMax = 200;
  const hour = Math.floor(BASE / HOUR_MS) * HOUR_MS;
  const records: TraceEntry[] = [];
  for (let i = 0; i < 30; i += 1) {
    records.push({ ...trace(`page-${i}`, hour + i * 1_000), projectId: i % 2 ? "project-a" : "project-b", userId: i % 3 ? "user-a" : "user-b" });
  }
  records.push({ ...trace("page-hidden", hour + 40_000), route: "/admin/traces" });
  f.store.append(records, undefined, true);
  const all = f.store.query("recent-page", { limit: 5, offset: 0 }) as { items: TraceEntry[]; total: number };
  assert.equal(all.total, 30, "hidden admin routes are excluded like the route filter");
  assert.equal(all.items.length, 5);
  assert.deepEqual(all.items.map(item => item.id), ["page-29", "page-28", "page-27", "page-26", "page-25"]);
  const second = f.store.query("recent-page", { limit: 5, offset: 5 }) as { items: TraceEntry[]; total: number };
  assert.equal(second.total, 30);
  assert.deepEqual(second.items.map(item => item.id), ["page-24", "page-23", "page-22", "page-21", "page-20"]);
  const project = f.store.query("recent-page", { projectId: "project-a", limit: 50 }) as { items: TraceEntry[]; total: number };
  assert.equal(project.total, 15);
  assert.ok(project.items.every(item => item.projectId === "project-a"));
  const user = f.store.query("recent-page", { userId: "user-b", limit: 50 }) as { items: TraceEntry[]; total: number };
  assert.equal(user.total, 10);
  assert.ok(user.items.every(item => item.userId === "user-b"));
  const windowed = f.store.query("recent-page", { sinceMs: hour + 5_000, untilMs: hour + 9_000, limit: 50 }) as { items: TraceEntry[]; total: number };
  assert.equal(windowed.total, 5);
  assert.deepEqual(windowed.items.map(item => item.id), ["page-9", "page-8", "page-7", "page-6", "page-5"]);
  const beyond = f.store.query("recent-page", { offset: 100 }) as { items: TraceEntry[]; total: number };
  assert.equal(beyond.total, 30);
  assert.deepEqual(beyond.items, []);
});

test("session report aggregates keep the exact pre-column output, including the incremental path", async t => {
  const f = await fixture(t);
  const alpha: Array<[number, number, number, number, number]> = [
    [1_200, 0, 0, 100, 0.01], [3_000, 500, 400, 200, 0.02], [6_000, 2_000, 0, 300, 0.03], [1_000, 0, 0, 50, 0.04],
  ];
  const beta: Array<[number, number, number, number, number, string]> = [
    [500, 100, 0, 10, 0.05, "openai"], [90_000, 0, 700, 20, 0.06, "anthropic"], [40_000, 80_000, 0, 30, 0.07, "anthropic"],
  ];
  const records: TraceEntry[] = [
    ...alpha.map((v, i) => ({
      ...trace(`alpha-${i}`, BASE + i * 1_000), codexSessionId: "session-alpha", clientRequestId: `alpha-turn-${i}`,
      tokensInput: v[0], tokensInputCached: v[1], tokensInputCacheWrite: v[2], tokensOutput: v[3], tokensTotal: v[0] + v[3], costUsd: v[4],
      isError: i === 3, status: i === 3 ? 500 : 200, model: i === 2 ? "gpt-5" : "gpt-4o-mini",
    })),
    ...beta.map((v, i) => ({
      ...trace(`beta-${i}`, BASE + 10_000 + i * 1_000), codexSessionId: "session-beta", clientRequestId: `beta-turn-${i}`, projectId: "project-two",
      tokensInput: v[0], tokensInputCached: v[1], tokensInputCacheWrite: v[2], tokensOutput: v[3], tokensTotal: v[0] + v[3], costUsd: v[4], provider: v[5] as TraceEntry["provider"],
    })),
    { ...trace("gamma-0", BASE + 20_000), codexSessionId: "session-gamma", clientRequestId: "gamma-turn-0", projectId: "project-three",
      usageStatus: "missing", tokensInput: undefined, tokensInputCached: undefined, tokensInputCacheWrite: undefined, tokensOutput: undefined, tokensTotal: undefined, costUsd: 0.08 },
    { ...trace("gamma-1", BASE + 21_000), codexSessionId: "session-gamma", clientRequestId: "gamma-turn-1", projectId: "project-three",
      tokensInput: 40_000, tokensInputCached: 10_000, tokensOutput: 400, tokensTotal: 40_400, costUsd: 0.09 },
    { ...trace("delta-0", BASE + 30_000), codexSessionId: "session-delta", clientRequestId: "delta-turn-0", projectId: "project-one",
      tokensInput: 800, tokensInputCached: 0, tokensOutput: 80, tokensTotal: 880, costUsd: 0.005 },
  ];
  // Captured from the same fixture before the aggregate columns existed.
  const expectedFirst = {
    summary: {
      sessions: 4, turns: 10, attempts: 10, totalAttempts: 10, coverage: 1,
      initialInputTokensMedian: 1000,
      initialInputTokenBuckets: { lt1k: 2, "1k-8k": 1, "8k-32k": 0, "32k-64k": 1, "64k-128k": 0, "128k-plus": 0, unknown: 0 },
      turnsPerSessionMedian: 2.5, cachedInputRatio: 0.5073972602739726, cacheHitTurns: 5, cacheHitRatio: 0.5,
      inputTokens: 182500, cachedInputTokens: 92600, cacheWriteTokens: 1100, outputTokens: 1190,
      costUsd: 0.45499999999999996, cacheSavingsUsd: 0,
    },
    total: 4,
    sessions: [
      { sessionKey: "a0e6c2e0af521cd7f71ebcdf", application: "codex", projectId: "project-two", models: ["gpt-4o-mini"], turns: 3,
        firstAt: 1790000010000, lastAt: 1790000012000, durationMs: 2000, initialInputTokens: 500, initialInputTokenBucket: "lt1k",
        inputTokens: 130500, cachedInputTokens: 80100, cacheWriteTokens: 700, outputTokens: 60, totalTokens: 130560,
        medianInputTokens: 40000, maxInputTokens: 90000, medianOutputTokens: 20, cachedInputRatio: 0.6137931034482759,
        cacheHitTurns: 2, cacheMissTurns: 1, cacheWriteTurns: 1, contextGrowthTokens: 39500, medianTurnGrowthTokens: 19750,
        errorTurns: 0, costUsd: 0.18, costUsdWithoutCache: 0.06609899999999999, cacheSavingsUsd: 0 },
      { sessionKey: "c2b84c947fb8f8e51a28873e", application: "codex", projectId: "project-three", provider: "openai", models: ["gpt-4o-mini"],
        turns: 2, firstAt: 1790000020000, lastAt: 1790000021000, durationMs: 1000, initialInputTokens: 40000,
        initialInputTokenBucket: "32k-64k", inputTokens: 40000, cachedInputTokens: 10000, cacheWriteTokens: 0, outputTokens: 400,
        totalTokens: 40400, medianInputTokens: 40000, maxInputTokens: 40000, medianOutputTokens: 400, cachedInputRatio: 0.25,
        cacheHitTurns: 1, cacheMissTurns: 0, cacheWriteTurns: 0, contextGrowthTokens: 0, errorTurns: 0,
        costUsd: 0.16999999999999998, costUsdWithoutCache: 0.08624, cacheSavingsUsd: 0 },
      { sessionKey: "630d62b91c187831a97e8aea", application: "codex", projectId: "project-one", provider: "openai", models: ["gpt-4o-mini", "gpt-5"],
        turns: 4, firstAt: 1790000000000, lastAt: 1790000003000, durationMs: 3000, initialInputTokens: 1200,
        initialInputTokenBucket: "1k-8k", inputTokens: 11200, cachedInputTokens: 2500, cacheWriteTokens: 400, outputTokens: 650,
        totalTokens: 11850, medianInputTokens: 2100, maxInputTokens: 6000, medianOutputTokens: 150, cachedInputRatio: 0.22321428571428573,
        cacheHitTurns: 2, cacheMissTurns: 2, cacheWriteTurns: 1, contextGrowthTokens: -200, medianTurnGrowthTokens: 1800,
        errorTurns: 1, costUsd: 0.1, costUsdWithoutCache: 0.08507, cacheSavingsUsd: 0 },
      { sessionKey: "c624576ede1880020975d939", application: "codex", projectId: "project-one", provider: "openai", models: ["gpt-4o-mini"],
        turns: 1, firstAt: 1790000030000, lastAt: 1790000030000, durationMs: 0, initialInputTokens: 800,
        initialInputTokenBucket: "lt1k", inputTokens: 800, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 80,
        totalTokens: 880, medianInputTokens: 800, maxInputTokens: 800, medianOutputTokens: 80, cachedInputRatio: 0,
        cacheHitTurns: 0, cacheMissTurns: 1, cacheWriteTurns: 0, contextGrowthTokens: 0, errorTurns: 0,
        costUsd: 0.005, costUsdWithoutCache: 0.005, cacheSavingsUsd: 0 },
    ],
  };
  const expectedIncremental = {
    summary: {
      sessions: 4, turns: 11, attempts: 11, totalAttempts: 11, coverage: 1,
      initialInputTokensMedian: 1000,
      initialInputTokenBuckets: { lt1k: 2, "1k-8k": 1, "8k-32k": 0, "32k-64k": 1, "64k-128k": 0, "128k-plus": 0, unknown: 0 },
      turnsPerSessionMedian: 3, cachedInputRatio: 0.48123393316195373, cacheHitTurns: 6, cacheHitRatio: 0.5454545454545454,
      inputTokens: 194500, cachedInputTokens: 93600, cacheWriteTokens: 1100, outputTokens: 1310, costUsd: 0.565, cacheSavingsUsd: 0,
    },
    total: 4,
    sessions: [
      { sessionKey: "a0e6c2e0af521cd7f71ebcdf", application: "codex", projectId: "project-two", provider: "openai", models: ["gpt-4o-mini"],
        turns: 4, firstAt: 1790000010000, lastAt: 1790000031000, durationMs: 21000, initialInputTokens: 500,
        initialInputTokenBucket: "lt1k", inputTokens: 142500, cachedInputTokens: 81100, cacheWriteTokens: 700, outputTokens: 180,
        totalTokens: 142680, medianInputTokens: 26000, maxInputTokens: 90000, medianOutputTokens: 25, cachedInputRatio: 0.5691228070175438,
        cacheHitTurns: 3, cacheMissTurns: 1, cacheWriteTurns: 1, contextGrowthTokens: 11500, medianTurnGrowthTokens: -28000,
        errorTurns: 0, costUsd: 0.29, costUsdWithoutCache: 0.06797099999999999, cacheSavingsUsd: 0 },
      { sessionKey: "c2b84c947fb8f8e51a28873e", application: "codex", projectId: "project-three", provider: "openai", models: ["gpt-4o-mini"],
        turns: 2, firstAt: 1790000020000, lastAt: 1790000021000, durationMs: 1000, initialInputTokens: 40000,
        initialInputTokenBucket: "32k-64k", inputTokens: 40000, cachedInputTokens: 10000, cacheWriteTokens: 0, outputTokens: 400,
        totalTokens: 40400, medianInputTokens: 40000, maxInputTokens: 40000, medianOutputTokens: 400, cachedInputRatio: 0.25,
        cacheHitTurns: 1, cacheMissTurns: 0, cacheWriteTurns: 0, contextGrowthTokens: 0, errorTurns: 0,
        costUsd: 0.16999999999999998, costUsdWithoutCache: 0.08624, cacheSavingsUsd: 0 },
      { sessionKey: "630d62b91c187831a97e8aea", application: "codex", projectId: "project-one", provider: "openai", models: ["gpt-4o-mini", "gpt-5"],
        turns: 4, firstAt: 1790000000000, lastAt: 1790000003000, durationMs: 3000, initialInputTokens: 1200,
        initialInputTokenBucket: "1k-8k", inputTokens: 11200, cachedInputTokens: 2500, cacheWriteTokens: 400, outputTokens: 650,
        totalTokens: 11850, medianInputTokens: 2100, maxInputTokens: 6000, medianOutputTokens: 150, cachedInputRatio: 0.22321428571428573,
        cacheHitTurns: 2, cacheMissTurns: 2, cacheWriteTurns: 1, contextGrowthTokens: -200, medianTurnGrowthTokens: 1800,
        errorTurns: 1, costUsd: 0.1, costUsdWithoutCache: 0.08507, cacheSavingsUsd: 0 },
      { sessionKey: "c624576ede1880020975d939", application: "codex", projectId: "project-one", provider: "openai", models: ["gpt-4o-mini"],
        turns: 1, firstAt: 1790000030000, lastAt: 1790000030000, durationMs: 0, initialInputTokens: 800,
        initialInputTokenBucket: "lt1k", inputTokens: 800, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 80,
        totalTokens: 880, medianInputTokens: 800, maxInputTokens: 800, medianOutputTokens: 80, cachedInputRatio: 0,
        cacheHitTurns: 0, cacheMissTurns: 1, cacheWriteTurns: 0, contextGrowthTokens: 0, errorTurns: 0,
        costUsd: 0.005, costUsdWithoutCache: 0.005, cacheSavingsUsd: 0 },
    ],
  };
  f.store.append(records);
  const until = BASE + 60_000;
  assert.deepEqual(f.store.sessions({ untilMs: until }), expectedFirst);
  f.store.append([{ ...trace("beta-late", BASE + 31_000), codexSessionId: "session-beta", clientRequestId: "beta-turn-3", projectId: "project-two",
    tokensInput: 12_000, tokensInputCached: 1_000, tokensOutput: 120, tokensTotal: 12_120, costUsd: 0.11 }]);
  assert.deepEqual(f.store.sessions({ untilMs: until + 1_000 }), expectedIncremental);
  // Every report row carries the columns its aggregates read, including the
  // incrementally rewritten one.
  const db = (f.store as any).db;
  const rows = db.prepare("SELECT * FROM session_reports").all() as any[];
  assert.equal(rows.length, 4);
  for (const row of rows) {
    const payload = JSON.parse(row.payload);
    assert.equal(row.turns, payload.turns);
    assert.equal(row.cost, payload.costUsd);
    assert.equal(row.input_tokens, payload.inputTokens);
    assert.equal(row.cached_input_tokens, payload.cachedInputTokens);
    assert.equal(row.output_tokens, payload.outputTokens);
    assert.equal(row.cache_hit_turns, payload.cacheHitTurns);
    assert.equal(row.cache_write_tokens, payload.cacheWriteTokens);
    assert.equal(row.cache_savings_usd, payload.cacheSavingsUsd);
    assert.equal(row.initial_input_tokens, payload.initialInputTokens ?? null);
    assert.equal(row.initial_input_token_bucket, payload.initialInputTokenBucket);
  }
  assert.equal(db.pragma("temp_store", { simple: true }), 2, "MEMORY is 2");
});

test("existing session reports gain aggregate columns and are rebuilt on the next report", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "multivibe-legacy-reports-"));
  const config = { dbPath: path.join(dir, "stats.sqlite"), historyFilePath: path.join(dir, "history.jsonl"), filePath: path.join(dir, "journal.jsonl"), externalWriter: false, retentionMax: 3 };
  const Database = (await import("better-sqlite3")).default;
  const legacy = new Database(config.dbPath);
  legacy.exec("CREATE TABLE session_reports (scope TEXT, key TEXT, payload TEXT, cost REAL, turns INTEGER, last_at INTEGER, PRIMARY KEY(scope,key))");
  legacy.prepare("INSERT INTO session_reports VALUES (?,?,?,?,?,?)").run("old", "old", JSON.stringify({ turns: 1 }), 0, 1, BASE);
  legacy.close();
  const store = await TraceAnalyticsStore.open(config);
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const columns = new Set(((store as any).db.prepare("PRAGMA table_info(session_reports)").all() as any[]).map(row => String(row.name)));
  for (const name of ["input_tokens", "cached_input_tokens", "output_tokens", "cache_hit_turns", "cache_write_tokens", "cache_savings_usd", "initial_input_tokens", "initial_input_token_bucket"]) {
    assert.ok(columns.has(name), `legacy database gains ${name}`);
  }
  assert.equal((store as any).db.prepare("SELECT count(*) AS n FROM session_scopes").get().n, 0, "cached report scopes are invalidated so the columns are repopulated");
  store.append([{ ...trace("legacy-report", BASE), codexSessionId: "session-legacy" }]);
  (store as any).db.exec("DELETE FROM session_reports");
  const report = store.sessions({});
  assert.equal(report.total, 1);
  const row = (store as any).db.prepare("SELECT * FROM session_reports").get() as any;
  assert.equal(row.input_tokens, 20, "the rebuilt report populates the new column");
});

test("user-scoped stats can exclude a member's own provider accounts from cost only", async t => {
  const f = await fixture(t);
  f.config.retentionMax = 100;
  const hour = Math.floor(BASE / HOUR_MS) * HOUR_MS;
  f.store.append([
    { ...trace("own-1", hour + 1_000), userId: "usr_a", accountId: "acct_own", model: "gpt-5", costUsd: 0.4, tokensInput: 100, tokensInputCached: 0, tokensOutput: 50, tokensTotal: 150 },
    { ...trace("own-2", hour + 2_000), userId: "usr_a", accountId: "acct_own", model: "gpt-5", costUsd: 0.2, tokensInput: 100, tokensInputCached: 0, tokensOutput: 50, tokensTotal: 150 },
    { ...trace("shared", hour + 3_000), userId: "usr_a", accountId: "acct_shared", model: "gpt-4o-mini", costUsd: 0.1, tokensInput: 20, tokensInputCached: 0, tokensOutput: 5, tokensTotal: 25 },
  ]);
  await f.store.sync();
  assert.equal((f.store as any).userBucketsComplete, true);

  const all = f.store.stats({ userId: "usr_a" }).stats;
  assert.equal(all.totals.requests, 3);
  assert.ok(Math.abs(all.totals.costUsd - 0.7) < 1e-12);
  assert.ok(Math.abs(all.totals.costUsdWithoutCache - 0.7) < 1e-12);
  assert.equal(all.totals.tokensInput, 220);

  const billed = f.store.stats({ userId: "usr_a", excludeCostAccountIds: ["acct_own"] }).stats;
  // Requests, tokens and models stay complete: only the money moves.
  assert.equal(billed.totals.requests, 3);
  assert.equal(billed.totals.upstreamAttempts, 3);
  assert.equal(billed.totals.tokensInput, 220);
  assert.equal(billed.totals.tokensOutput, 105);
  assert.ok(Math.abs(billed.totals.costUsd - 0.1) < 1e-12);
  assert.ok(Math.abs(billed.totals.costUsdWithoutCache - 0.1) < 1e-12);
  assert.equal(billed.totals.requestsWithCost, 1);
  const own = billed.models.find(model => model.model === "gpt-5")!;
  assert.equal(own.count, 2, "the own-account model keeps its request count");
  assert.equal(own.tokensInput, 200);
  assert.equal(own.costUsd, 0, "the own-account model carries no cost");
  const shared = billed.models.find(model => model.model === "gpt-4o-mini")!;
  assert.ok(Math.abs(shared.costUsd - 0.1) < 1e-12);
  assert.equal(billed.timeseries.reduce((sum, bucket) => sum + bucket.costUsd, 0), 0.1);

  // Excluding a peer-owned or unknown id changes nothing.
  const peer = f.store.stats({ userId: "usr_a", excludeCostAccountIds: ["acct_peer"] }).stats;
  assert.ok(Math.abs(peer.totals.costUsd - 0.7) < 1e-12);
  // A global report has no account dimension to exclude from.
  assert.throws(
    () => f.store.stats({ excludeCostAccountIds: ["acct_own"] }),
    /excludeCostAccountIds requires a userId/,
  );
});

test("a non-billable attempt keeps usage but counts no cost and no unpriced request", () => {
  const bucket = createEmptyBucket(Math.floor(BASE / HOUR_MS) * HOUR_MS);
  addTraceToBucket(
    bucket,
    { ...trace("unpriced-own"), costStatus: "unpriced", costUsd: undefined },
    { billCost: false },
  );
  assert.equal(bucket.upstreamAttempts, 1);
  assert.equal(bucket.tokensInput, 20);
  assert.equal(bucket.costUsd, 0);
  assert.equal(bucket.costUsdWithoutCache, 0);
  assert.equal(bucket.requestsWithCost, 0);
  assert.equal(bucket.unpricedRequests, 0);
  assert.equal(bucket.models.get("gpt-4o-mini")?.costUsd, 0);
});

test("user-scoped stats read per-user hourly rollups and match the raw scan", async t => {
  const f = await fixture(t);
  f.config.retentionMax = 100;
  const hour = Math.floor(BASE / HOUR_MS) * HOUR_MS;
  const records: TraceEntry[] = [];
  for (let i = 0; i < 40; i += 1) {
    records.push({ ...trace(`usr-a-${i}`, hour + i * 1_000), userId: "usr_a",
      tokensInput: 100 + i * 10, tokensInputCached: i % 4, tokensInputCacheWrite: i % 9 === 0 ? 5 : 0,
      tokensOutput: 10 + i, tokensTotal: 110 + i * 11, costUsd: 0.001 * i, model: i % 2 ? "gpt-4o-mini" : "gpt-5" });
  }
  for (let i = 0; i < 15; i += 1) {
    records.push({ ...trace(`usr-b-${i}`, hour + HOUR_MS + i * 2_000), userId: "usr_b", projectId: "project-b" });
  }
  records.push({ ...trace("usr-a-client", hour + HOUR_MS + 30_000), userId: "usr_a", traceKind: "client-request" as const, providerAttempts: 2 });
  // Equal-count models in first-seen order: the count sort keeps insertion
  // order for ties, so the rollup must preserve it too.
  records.push({ ...trace("usr-c-a", hour + 40_000), userId: "usr_c", model: "gpt-5" });
  records.push({ ...trace("usr-c-b", hour + 41_000), userId: "usr_c", model: "gpt-4o-mini" });
  for (let i = 0; i < 8; i += 1) records.push({ ...trace(`usr-a-h2-${i}`, hour + 2 * HOUR_MS + i * 1_000), userId: "usr_a" });
  records.push({ ...trace("anonymous-hour", hour + 5_000) });
  f.store.append(records);
  const windows = [
    { userId: "usr_a", sinceMs: hour, untilMs: hour + 3 * HOUR_MS - 1 },
    { userId: "usr_a", sinceMs: hour + 1_500, untilMs: hour + HOUR_MS + 2_500 },
    { userId: "usr_b", sinceMs: hour, untilMs: hour + 3 * HOUR_MS - 1 },
    { userId: "usr_c", sinceMs: hour, untilMs: hour + 3 * HOUR_MS - 1 },
    { userId: "usr_a" },
  ];
  assert.equal((f.store as any).userBucketsComplete, false);
  // Before the gate runs, the report is the raw entries scan.
  const raw = windows.map(args => f.store.stats(args));
  await f.store.sync();
  assert.equal((f.store as any).userBucketsComplete, true);
  assert.deepEqual(windows.map(args => f.store.stats(args)), raw, "the rollup report equals the pre-gate raw scan");
  const db = (f.store as any).db;
  assert.ok(Number(db.prepare("SELECT count(*) AS n FROM bucket_user_counters").get().n) > 0);
  assert.ok(Number(db.prepare("SELECT count(*) AS n FROM bucket_user_samples").get().n) > 0);
  // A late row inside an hour that was already rebuilt goes through append and
  // stays exact, including the report's `matched` count.
  f.store.append([{ ...trace("usr-a-late", hour + 2 * HOUR_MS + 45_000), userId: "usr_a", tokensInput: 777 }]);
  const late = windows.map(args => f.store.stats(args));
  (f.store as any).userBucketsComplete = false;
  const lateRaw = windows.map(args => f.store.stats(args));
  (f.store as any).userBucketsComplete = true;
  assert.deepEqual(late, lateRaw, "an incremental append stays exact");
  // A restart reads the completed gate from metadata.
  await f.reopen();
  assert.equal((f.store as any).userBucketsComplete, true);
  assert.deepEqual(windows.map(args => f.store.stats(args)), late);
});
