import type { TraceEntry } from "./traces.js";

export type UserUsageQuery = (
  action: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

/**
 * Quota delta for one completed trace. Attempts carry the tokens and the
 * priced cost; a client trace carries the request count.
 */
export function userUsageDelta(trace: TraceEntry): {
  requests: number;
  tokens: number;
  costUsd: number;
} {
  const isAttempt = !trace.traceKind || trace.traceKind === "upstream-attempt";
  return {
    requests: trace.traceKind === "client-request" ? 1 : 0,
    tokens: isAttempt ? trace.tokensTotal ?? 0 : 0,
    costUsd: isAttempt ? trace.costUsd ?? 0 : 0,
  };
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
 */
export async function drainUserUsage(options: {
  query: UserUsageQuery;
  record: (trace: TraceEntry) => void;
  flush: () => Promise<void>;
  batchSize?: number;
}): Promise<{ applied: number; cursor: number }> {
  const { query, record, flush } = options;
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 200, 2000));
  let cursor = Number(await query("user-usage-cursor", {})) || 0;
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
    await flush();
    await query("set-user-usage-cursor", { value: next || cursor });
    if (next <= cursor) break;
    cursor = next;
    if ((batch?.count ?? 0) < batchSize) break;
  }
  return { applied, cursor };
}
