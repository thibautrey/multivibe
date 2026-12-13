import type { Account } from "./types.js";
import type { TraceEntry } from "./traces.js";

export type UserUsageQuery = (
  action: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

/** Minimal account view needed to resolve which member paid for an attempt. */
export type UsageAccount = Pick<Account, "id" | "ownerId">;

/**
 * Whether the provider account that served this attempt belongs to the
 * requesting member. Such usage runs on the member's own upstream credentials,
 * so it must never consume their MultiVibe allowance or prepaid wallet.
 *
 * An absent `ownerId` is the shared pool, and an unknown `accountId` (deleted
 * account, stale trace) is billed: only a positive match exempts usage, so a
 * missing record can never turn shared inference into free inference.
 */
export function traceServedByOwnAccount(
  trace: Pick<TraceEntry, "accountId" | "userId">,
  accounts: Iterable<UsageAccount>,
): boolean {
  if (!trace.userId || !trace.accountId) return false;
  for (const account of accounts) {
    if (account.id === trace.accountId) {
      return account.ownerId !== undefined && account.ownerId === trace.userId;
    }
  }
  return false;
}

/**
 * Ids of the provider accounts owned by `userId`.
 *
 * Usage served by one of these accounts runs on the member's own credentials:
 * they pay the provider directly, so MultiVibe must never present that usage as
 * prepaid consumption or as a cost it would bill. Sorted so a caller building a
 * cache key from the list stays stable.
 */
export function memberOwnedAccountIds(
  accounts: Iterable<UsageAccount>,
  userId: string,
): string[] {
  const ids: string[] = [];
  for (const account of accounts) {
    if (account.ownerId === userId) ids.push(account.id);
  }
  return ids.sort();
}

/**
 * Arguments of one user-scoped recap report.
 *
 * The recap must price only what MultiVibe bills, so the member's own provider
 * accounts are passed as cost exclusions; tokens and requests stay in the
 * report. Keeping the construction here lets a test prove the wiring without
 * starting the server.
 */
export function recapStatsFilter(
  args: { userId: string; sinceMs: number; untilMs: number },
  accounts: Iterable<UsageAccount>,
): {
  userId: string;
  sinceMs: number;
  untilMs: number;
  excludeCostAccountIds?: string[];
} {
  const owned = memberOwnedAccountIds(accounts, args.userId);
  return owned.length ? { ...args, excludeCostAccountIds: owned } : { ...args };
}

/**
 * Quota delta for one completed trace. Attempts carry the tokens and the
 * priced cost; a client trace carries the request count.
 *
 * `tokensInput` already includes the cached part; `tokensInputCached` is the
 * subset the provider served from its prompt cache, kept separately so the
 * dashboard can show where the volume came from.
 *
 * `billMember` is false when the attempt was served by the member's own
 * provider account: the request and tokens remain observable, but no priced
 * cost is recorded, so the allowance and wallet are not debited.
 */
export function userUsageDelta(
  trace: TraceEntry,
  options: { billMember?: boolean } = {},
): {
  requests: number;
  tokens: number;
  tokensInput: number;
  tokensInputCached: number;
  tokensOutput: number;
  costUsd: number;
} {
  const isAttempt = !trace.traceKind || trace.traceKind === "upstream-attempt";
  const billMember = options.billMember !== false;
  return {
    requests: trace.traceKind === "client-request" ? 1 : 0,
    tokens: isAttempt ? trace.tokensTotal ?? 0 : 0,
    tokensInput: isAttempt ? Math.max(0, trace.tokensInput ?? 0) : 0,
    tokensInputCached: isAttempt ? Math.max(0, trace.tokensInputCached ?? 0) : 0,
    tokensOutput: isAttempt ? Math.max(0, trace.tokensOutput ?? 0) : 0,
    costUsd: isAttempt && billMember ? trace.costUsd ?? 0 : 0,
  };
}

/**
 * Member accounting delta: bill only attempts served by the shared pool. A
 * trace served by an account the member owns adds tokens and requests but no
 * cost, which keeps their balance and period allowance untouched.
 */
export function memberUsageDelta(
  trace: TraceEntry,
  accounts: Iterable<UsageAccount>,
): ReturnType<typeof userUsageDelta> {
  return userUsageDelta(trace, {
    billMember: !traceServedByOwnAccount(trace, accounts),
  });
}

export type UserTokenBreakdown = {
  tokensInput: number;
  tokensInputCached: number;
  tokensOutput: number;
};

type StoredUsage = {
  tokens: number;
  periodStart?: string;
  tokensInput?: number;
  tokensInputCached?: number;
  tokensOutput?: number;
};

/**
 * Restore the token breakdown for usage recorded before it was tracked.
 *
 * The analytics index still holds every request's input, cached and output
 * tokens, so one sum per user over the current period fills the new counters
 * without touching totals the quota already enforced. Users that already have
 * a breakdown, or no usage at all, are left untouched.
 */
export async function backfillUserTokenBreakdown(options: {
  users: Array<{ id: string; usage: StoredUsage }>;
  stats: (
    userId: string,
    sinceMs: number,
  ) => Promise<
    | {
        stats?: {
          totals?: {
            tokensInput?: number;
            tokensInputCached?: number;
            tokensOutput?: number;
          };
        };
      }
    | undefined
  >;
  patch: (userId: string, breakdown: UserTokenBreakdown) => Promise<unknown>;
}): Promise<{ updated: number }> {
  let updated = 0;
  for (const user of options.users) {
    const usage = user.usage;
    if (usage.tokensInput !== undefined) continue;
    if (!(Number(usage.tokens) > 0)) continue;
    const started = usage.periodStart ? Date.parse(usage.periodStart) : Number.NaN;
    const sinceMs = Number.isFinite(started) ? started : 0;
    const result = await options.stats(user.id, sinceMs).catch(() => undefined);
    const totals = result?.stats?.totals;
    if (!totals) continue;
    const breakdown: UserTokenBreakdown = {
      tokensInput: Math.max(0, Math.round(totals.tokensInput ?? 0)),
      tokensInputCached: Math.max(0, Math.round(totals.tokensInputCached ?? 0)),
      tokensOutput: Math.max(0, Math.round(totals.tokensOutput ?? 0)),
    };
    // Nothing in the index covers this usage (retention, missing identity):
    // leave the record alone rather than assert zeros we cannot prove.
    if (
      breakdown.tokensInput === 0 &&
      breakdown.tokensInputCached === 0 &&
      breakdown.tokensOutput === 0
    ) {
      continue;
    }
    await options.patch(user.id, breakdown);
    updated += 1;
  }
  return { updated };
}

type UserUsageBatch = {
  next?: number;
  count?: number;
  traces?: TraceEntry[];
};

/**
 * Apply member quota for traces the in-process observer never sees.
 *
 * The Rust edge writes the trace journal, so the control plane reconciles from
 * the analytics index instead. The indexed revision is the cursor and the
 * caller records each applied trace id with the usage it produced, which makes
 * a replay after a crash idempotent. The cursor only advances once the usage it
 * accounts for has been flushed.
 *
 * Usage accumulates in memory for the whole pass and is written once at the
 * end: flushing per batch rewrote the whole account document every 200 traces.
 * A crash before the flush leaves the cursor where it was, so the replayed
 * batch is recorded again and the trace ids keep it from double-counting.
 */
export async function drainUserUsage(options: {
  query: UserUsageQuery;
  record: (trace: TraceEntry) => void;
  flush: () => Promise<void>;
  batchSize?: number;
}): Promise<{ applied: number; cursor: number }> {
  const { query, record, flush } = options;
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 200, 2000));
  const startCursor = Number(await query("user-usage-cursor", {})) || 0;
  let cursor = startCursor;
  // Highest revision recorded during this pass; committed only after the flush.
  let pendingCursor = startCursor;
  let applied = 0;
  for (;;) {
    const batch = (await query("user-usage", { after: cursor, limit: batchSize })) as
      | UserUsageBatch
      | undefined;
    const traces = batch?.traces ?? [];
    const next = Number(batch?.next) || 0;
    if (!traces.length && next <= cursor) break;
    for (const trace of traces) {
      if (!trace.userId) continue;
      record(trace);
      applied += 1;
    }
    // A batch of only skipped entries still advances the cursor, otherwise the
    // same rows would be re-read forever.
    pendingCursor = next || cursor;
    if (next <= cursor) break;
    cursor = next;
    if ((batch?.count ?? 0) < batchSize) break;
  }
  // Flush first, commit the cursor second: a crash in between replays the pass
  // instead of skipping usage that was never persisted.
  await flush();
  if (pendingCursor !== startCursor) {
    await query("set-user-usage-cursor", { value: pendingCursor });
  }
  return { applied, cursor: pendingCursor };
}
