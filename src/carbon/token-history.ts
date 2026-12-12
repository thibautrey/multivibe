import type { CarbonStore } from "./store.js";

const DAY_MS = 86_400_000;

export type AccountDayTokens = {
  /** Every token moved that day, prompt included. */
  total: number;
  /** Completion tokens only. */
  generated: number;
};

export type TokenHistoryTraceManager = {
  readStatsHistoryRange(sinceMs: number, untilMs: number): Promise<
    Array<{
      traceKind?: string;
      accountId?: string;
      tokensInput?: number;
      tokensOutput?: number;
    }>
  >;
  /**
   * Prompt and completion tokens per account over a window, from the hourly
   * rollups. Optional: an instance without an analytics index pays for the raw
   * scan below instead.
   */
  readAccountDayTokens?(sinceMs: number, untilMs: number): Promise<
    Array<{ accountId: string; promptTokens: number; completionTokens: number }>
  >;
};

/**
 * One scan per day and per process. The background warm-up and a dashboard
 * request that arrive together share the work instead of reading the journal
 * twice.
 */
const inFlightDays = new Map<string, Promise<Array<{ accountId: string; total: number; generated: number }>>>();

function dayStart(date: string): number | null {
  const value = Date.parse(`${date}T00:00:00.000Z`);
  return Number.isFinite(value) ? value : null;
}

/**
 * Tokens a runtime served per day, split the way the carbon report needs it.
 *
 * Reading a day of traces is a full scan of the journal (millions of rows for a
 * month), so a closed day is aggregated once and remembered in
 * `account_tokens_daily`: the dashboard then pays only for the day in progress.
 * Only upstream attempts count, so a retried request does not bill its prompt
 * twice.
 */
export async function tokensByAccountDay(input: {
  traceManager: TokenHistoryTraceManager;
  store: CarbonStore;
  dates: string[];
  today: string;
  now?: () => number;
}): Promise<Map<string, Map<string, AccountDayTokens>>> {
  const { traceManager, store, dates, today } = input;
  const now = input.now ?? Date.now;
  const byAccount = new Map<string, Map<string, AccountDayTokens>>();
  const wanted = new Set(dates.filter((date) => dayStart(date) !== null));
  const from = dates[0];
  const to = dates[dates.length - 1];
  const scanned = from && to ? store.scannedDates({ from, to }) : new Set<string>();

  const remember = (accountId: string, date: string, tokens: AccountDayTokens) => {
    const byDay = byAccount.get(accountId) ?? new Map<string, AccountDayTokens>();
    const current = byDay.get(date) ?? { total: 0, generated: 0 };
    current.total += tokens.total;
    current.generated += tokens.generated;
    byDay.set(date, current);
    byAccount.set(accountId, byDay);
  };

  for (const row of from && to ? store.listAccountTokens({ from, to }) : []) {
    if (!wanted.has(row.date) || !scanned.has(row.date)) continue;
    remember(row.accountId, row.date, { total: row.total, generated: row.generated });
  }

  const scanDay = async (date: string): Promise<Array<{ accountId: string; total: number; generated: number }>> => {
    const start = dayStart(date);
    if (start === null) return [];
    const end = start + DAY_MS - 1;
    const rows = await (async () => {
      // The hourly rollups already hold a per-account pair of token totals:
      // asking them keeps a day's report to a handful of numbers instead of
      // materialising every trace served that day.
      if (traceManager.readAccountDayTokens) {
        const totals = await traceManager.readAccountDayTokens(start, end);
        return totals
          .map((row) => ({
            accountId: row.accountId,
            total: Math.max(0, Number(row.promptTokens) || 0) + Math.max(0, Number(row.completionTokens) || 0),
            generated: Math.max(0, Number(row.completionTokens) || 0),
          }))
          .filter((row) => Boolean(row.accountId) && row.total > 0);
      }
      const traces = await traceManager.readStatsHistoryRange(start, end);
      const dayRows = new Map<string, AccountDayTokens>();
      for (const trace of traces) {
        if (trace.traceKind && trace.traceKind !== "upstream-attempt") continue;
        if (!trace.accountId) continue;
        const prompt = Math.max(0, Number(trace.tokensInput) || 0);
        const generated = Math.max(0, Number(trace.tokensOutput) || 0);
        if (prompt + generated <= 0) continue;
        const row = dayRows.get(trace.accountId) ?? { total: 0, generated: 0 };
        row.total += prompt + generated;
        row.generated += generated;
        dayRows.set(trace.accountId, row);
      }
      return [...dayRows.entries()].map(([accountId, row]) => ({ accountId, ...row }));
    })();
    // Today is still moving: never freeze it.
    if (date < today) {
      store.saveDayTokens({ date, rows, capturedAt: now() });
    }
    return rows;
  };

  for (const date of [...wanted].sort()) {
    if (scanned.has(date)) continue;
    // Another caller is already reading that day: share its answer instead of
    // scanning the journal twice. Today is shared the same way, which matters
    // because it is never stored.
    let pending = inFlightDays.get(date);
    if (!pending) {
      pending = scanDay(date).finally(() => inFlightDays.delete(date));
      inFlightDays.set(date, pending);
    }
    for (const row of await pending) {
      remember(row.accountId, date, { total: row.total, generated: row.generated });
    }
  }
  return byAccount;
}

/**
 * Fill the aggregate table for the history the dashboard can ask for, so the
 * first visit after a restart is as fast as the following ones. Days already
 * scanned are skipped, and a failure on one day never stops the warm-up.
 */
export async function warmTokenHistory(input: {
  traceManager: TokenHistoryTraceManager;
  store: CarbonStore;
  days: number;
  today: string;
  now?: () => number;
  log?: (message: string) => void;
}): Promise<number> {
  const warmStart = Date.now();
  let scannedNow = 0;
  const dates: string[] = [];
  for (let offset = input.days - 1; offset >= 0; offset -= 1) {
    const at = Date.parse(`${input.today}T00:00:00.000Z`) - offset * DAY_MS;
    dates.push(new Date(at).toISOString().slice(0, 10));
  }
  for (const date of dates) {
    if (date >= input.today) continue;
    try {
      const before = input.store.scannedDates({ from: date, to: date });
      if (before.has(date)) continue;
      await tokensByAccountDay({ ...input, dates: [date], today: input.today });
      scannedNow += 1;
      // Let requests through between two days of journal scan.
      await new Promise((resolve) => setTimeout(resolve, 50));
    } catch (error) {
      input.log?.(
        `carbon token warm-up failed for ${date}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (scannedNow > 0) {
    input.log?.(
      `carbon token history: ${scannedNow} day(s) aggregated in ${Math.round((Date.now() - warmStart) / 1000)}s`,
    );
  }
  return scannedNow;
}
