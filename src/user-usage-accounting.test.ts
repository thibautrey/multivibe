import test from "node:test";
import assert from "node:assert/strict";
import {
  backfillUserTokenBreakdown,
  drainUserUsage,
  memberOwnedAccountIds,
  memberUsageDelta,
  recapStatsFilter,
  traceServedByOwnAccount,
  userUsageDelta,
} from "./user-usage-accounting.js";
import type { TraceEntry } from "./traces.js";

const BASE = 1_790_000_000_000;
function trace(id: string, userId: string | undefined, patch: Partial<TraceEntry> = {}): TraceEntry {
  return {
    id,
    at: BASE,
    completedAt: BASE + 10,
    route: "/v1/chat/completions",
    status: 200,
    isError: false,
    lifecycleState: "completed",
    traceKind: "upstream-attempt",
    stream: false,
    model: "gpt-4o-mini",
    provider: "openai",
    usageStatus: "measured",
    tokensInput: 10,
    tokensOutput: 5,
    tokensTotal: 15,
    costUsd: 0.01,
    ...(userId ? { userId } : {}),
    ...patch,
  } as TraceEntry;
}

function index(rows: Array<{ revision: number; trace: TraceEntry }>) {
  const state = { cursor: 0, calls: [] as string[] };
  return {
    state,
    async query(action: string, args: Record<string, unknown>): Promise<unknown> {
      state.calls.push(action);
      if (action === "user-usage-cursor") return state.cursor;
      if (action === "user-usage") {
        const after = Number(args.after) || 0;
        const limit = Number(args.limit) || 200;
        const page = rows.filter((row) => row.revision > after).slice(0, limit);
        return {
          next: page.length ? page[page.length - 1].revision : after,
          count: page.length,
          traces: page.map((row) => row.trace).filter((entry) => entry.userId),
        };
      }
      if (action === "set-user-usage-cursor") {
        state.cursor = Number(args.value) || 0;
        return true;
      }
      throw new Error(`unexpected action ${action}`);
    },
  };
}

test("drained batches apply every user trace once and advance the cursor", async () => {
  const source = index(
    Array.from({ length: 5 }, (_, index) => ({
      revision: index + 1,
      trace: trace(`trace-${index}`, index === 2 ? undefined : "usr_a"),
    })),
  );
  const applied: TraceEntry[] = [];
  let flushes = 0;
  const result = await drainUserUsage({
    query: source.query,
    record: (entry) => applied.push(entry),
    flush: async () => { flushes += 1; },
    batchSize: 2,
  });
  assert.deepEqual(applied.map((entry) => entry.id), ["trace-0", "trace-1", "trace-3", "trace-4"]);
  assert.equal(result.applied, 4);
  assert.equal(result.cursor, 5);
  assert.equal(source.state.cursor, 5);
  // One document write per drain pass: usage is accumulated in memory and
  // flushed once, after the whole pass and before the cursor is committed.
  assert.equal(flushes, 1);
});

test("a batch of unattributed traces still advances the cursor", async () => {
  const source = index([
    { revision: 1, trace: trace("anonymous-1", undefined) },
    { revision: 2, trace: trace("anonymous-2", undefined) },
    { revision: 3, trace: trace("owned", "usr_a") },
  ]);
  const applied: TraceEntry[] = [];
  const result = await drainUserUsage({
    query: source.query,
    record: (entry) => applied.push(entry),
    flush: async () => undefined,
    batchSize: 2,
  });
  assert.deepEqual(applied.map((entry) => entry.id), ["owned"]);
  assert.equal(result.cursor, 3);
});

test("a failed flush leaves the cursor untouched so the batch is replayed", async () => {
  const source = index([{ revision: 1, trace: trace("one", "usr_a") }]);
  await assert.rejects(
    drainUserUsage({
      query: source.query,
      record: () => undefined,
      flush: async () => { throw new Error("disk full"); },
    }),
    /disk full/,
  );
  assert.equal(source.state.cursor, 0);
});

test("usage deltas keep attempts and client requests distinct", () => {
  assert.deepEqual(userUsageDelta(trace("attempt", "usr_a")), {
    requests: 0,
    tokens: 15,
    tokensInput: 10,
    tokensInputCached: 0,
    tokensOutput: 5,
    costUsd: 0.01,
  });
  assert.deepEqual(
    userUsageDelta(trace("client", "usr_a", { traceKind: "client-request", tokensTotal: undefined, costUsd: undefined })),
    {
      requests: 1,
      tokens: 0,
      tokensInput: 0,
      tokensInputCached: 0,
      tokensOutput: 0,
      costUsd: 0,
    },
  );
  // The cached part is a subset of the input tokens, not extra volume.
  assert.deepEqual(
    userUsageDelta(trace("cached", "usr_a", { tokensInput: 12, tokensInputCached: 8, tokensOutput: 3, tokensTotal: 15 })),
    {
      requests: 0,
      tokens: 15,
      tokensInput: 12,
      tokensInputCached: 8,
      tokensOutput: 3,
      costUsd: 0.01,
    },
  );
});

test("usage served by the member's own provider account is never billed", () => {
  const accounts = [
    { id: "acct_own", ownerId: "usr_a" },
    { id: "acct_shared" },
    { id: "acct_peer", ownerId: "usr_b" },
  ];
  const attempt = trace("own", "usr_a", { accountId: "acct_own", costUsd: 0.42 });

  assert.equal(traceServedByOwnAccount(attempt, accounts), true);
  // Tokens and requests stay observable; only the priced cost is suppressed.
  assert.deepEqual(memberUsageDelta(attempt, accounts), {
    requests: 0,
    tokens: 15,
    tokensInput: 10,
    tokensInputCached: 0,
    tokensOutput: 5,
    costUsd: 0,
  });
});

test("shared, peer-owned and unknown accounts keep billing the member", () => {
  const accounts = [{ id: "acct_shared" }, { id: "acct_peer", ownerId: "usr_b" }];
  for (const [accountId, label] of [
    ["acct_shared", "shared pool"],
    ["acct_peer", "another member"],
    ["acct_deleted", "deleted account"],
  ] as const) {
    const attempt = trace(label, "usr_a", { accountId, costUsd: 0.42 });
    assert.equal(traceServedByOwnAccount(attempt, accounts), false, label);
    assert.equal(memberUsageDelta(attempt, accounts).costUsd, 0.42, label);
  }
  // An unattributed trace cannot prove ownership either.
  assert.equal(
    traceServedByOwnAccount(trace("anonymous", undefined, { accountId: "acct_own" }), accounts),
    false,
  );
});

test("member-owned account ids are scoped, sorted and never include shared ones", () => {
  const accounts = [
    { id: "acct_shared" },
    { id: "acct_peer", ownerId: "usr_b" },
    { id: "acct_own_b", ownerId: "usr_a" },
    { id: "acct_own_a", ownerId: "usr_a" },
  ];
  assert.deepEqual(memberOwnedAccountIds(accounts, "usr_a"), [
    "acct_own_a",
    "acct_own_b",
  ]);
  assert.deepEqual(memberOwnedAccountIds(accounts, "usr_b"), ["acct_peer"]);
  assert.deepEqual(memberOwnedAccountIds(accounts, "usr_unknown"), []);
});

test("recap reports exclude only the member's own accounts from cost", () => {
  const args = { userId: "usr_a", sinceMs: 10, untilMs: 20 };
  const accounts = [
    { id: "acct_shared" },
    { id: "acct_own", ownerId: "usr_a" },
    { id: "acct_peer", ownerId: "usr_b" },
  ];
  assert.deepEqual(recapStatsFilter(args, accounts), {
    ...args,
    excludeCostAccountIds: ["acct_own"],
  });
  // A member with no owned account keeps the fast rollup path untouched.
  assert.deepEqual(
    recapStatsFilter(args, [{ id: "acct_shared" }, { id: "acct_peer", ownerId: "usr_b" }]),
    args,
  );
});

test("the token breakdown is restored from analytics without touching totals", async () => {
  const calls: Array<{ userId: string; sinceMs: number }> = [];
  const patched: Record<string, unknown> = {};
  const periodStart = "2026-11-01T00:00:00.000Z";
  const result = await backfillUserTokenBreakdown({
    users: [
      // No usage yet: nothing to restore.
      { id: "usr_new", usage: { tokens: 0 } },
      // Already carries a breakdown.
      { id: "usr_done", usage: { tokens: 500, tokensInput: 500, tokensInputCached: 0, tokensOutput: 0 } },
      { id: "usr_old", usage: { tokens: 900, periodStart } },
      // Analytics no longer has the traces: leave the record as it is.
      { id: "usr_gone", usage: { tokens: 100, periodStart } },
    ],
    stats: async (userId, sinceMs) => {
      calls.push({ userId, sinceMs });
      if (userId === "usr_gone") return { stats: { totals: {} } };
      return { stats: { totals: { tokensInput: 812.4, tokensInputCached: 300.2, tokensOutput: 87.6 } } };
    },
    patch: async (userId, breakdown) => {
      patched[userId] = breakdown;
    },
  });

  assert.deepEqual(calls.map((call) => call.userId), ["usr_old", "usr_gone"]);
  assert.equal(calls[0].sinceMs, Date.parse(periodStart));
  assert.deepEqual(patched, {
    usr_old: { tokensInput: 812, tokensInputCached: 300, tokensOutput: 88 },
  });
  assert.equal(result.updated, 1);
});

test("an analytics failure leaves the recorded totals alone", async () => {
  const result = await backfillUserTokenBreakdown({
    users: [{ id: "usr_a", usage: { tokens: 10 } }],
    stats: async () => {
      throw new Error("analytics unavailable");
    },
    patch: async () => {
      throw new Error("must not patch");
    },
  });
  assert.equal(result.updated, 0);
});
