import express from "express";
import { CARBON_COUNTRIES } from "../../carbon/countries.js";
import { CARBON_BENCHMARKS_SOURCE, CARBON_PROVIDER_BENCHMARKS } from "../../carbon/provider-benchmarks.js";
import { parseCarbonComparisons } from "../../carbon/comparison.js";
import { CARBON_METHODOLOGY } from "../../carbon/emission-factors.js";
import type { CarbonService } from "../../carbon/service.js";
import { shiftDateKey, utcDateKey } from "../../carbon/service.js";
import type { AccountStore } from "../../store.js";
import type { TraceManager } from "../../traces.js";

const DAY_MS = 86_400_000;
const MAX_DAYS = 120;

type CarbonRoutesOptions = {
  service: CarbonService;
  store: AccountStore;
  traceManager: Pick<TraceManager, "readStatsHistoryRange"> & Partial<Pick<TraceManager, "getTraceStats">>;
};

function parseDayCount(value: unknown, fallback: number): number {
  const days = Number(value);
  if (!Number.isFinite(days)) return fallback;
  return Math.max(1, Math.min(Math.trunc(days), MAX_DAYS));
}

function isDateKey(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/**
 * Tokens served per account and per UTC day.
 *
 * One pass over the saved statistics history per day keeps this off the hot
 * request path and works with or without the analytics index. Attempts only:
 * a retried request must not count its prompt twice.
 */
/**
 * Tokens a runtime served per day, split the way the carbon report needs it:
 * `total` attributes a machine's draw between the runtimes sharing it, while
 * `generated` (completion tokens) is what a measured Wh-per-1k-token figure and
 * a grams-per-million-token headline are expressed in.
 */
export type AccountDayTokens = { total: number; generated: number };

async function tokensByAccountDay(
  traceManager: Pick<TraceManager, "readStatsHistoryRange">,
  dates: string[],
): Promise<Map<string, Map<string, AccountDayTokens>>> {
  const byAccount = new Map<string, Map<string, AccountDayTokens>>();
  for (const date of dates) {
    const start = Date.parse(`${date}T00:00:00.000Z`);
    if (!Number.isFinite(start)) continue;
    const traces = await traceManager.readStatsHistoryRange(start, start + DAY_MS - 1);
    for (const trace of traces) {
      if (trace.traceKind && trace.traceKind !== "upstream-attempt") continue;
      if (!trace.accountId) continue;
      const prompt = Math.max(0, Number(trace.tokensInput) || 0);
      const generated = Math.max(0, Number(trace.tokensOutput) || 0);
      if (prompt + generated <= 0) continue;
      const byDay = byAccount.get(trace.accountId) ?? new Map<string, AccountDayTokens>();
      const day = byDay.get(date) ?? { total: 0, generated: 0 };
      day.total += prompt + generated;
      day.generated += generated;
      byDay.set(date, day);
      byAccount.set(trace.accountId, byDay);
    }
  }
  return byAccount;
}

export function carbonRoutes(options: CarbonRoutesOptions) {
  const { service, store, traceManager } = options;
  const router = express.Router();

  router.get("/countries", (_req, res) => {
    const latest = new Map(service.listCountries().map((row) => [row.code, row]));
    res.setHeader("cache-control", "no-store");
    res.json({
      ok: true,
      methodology: CARBON_METHODOLOGY,
      status: service.status(),
      countries: CARBON_COUNTRIES.map((country) => {
        const saved = latest.get(country.code);
        return {
          ...country,
          date: saved?.date,
          gramsPerKwh: saved?.gramsPerKwh,
          generationMwh: saved?.generationMwh,
        };
      }),
    });
  });

  router.get("/intensity", (req, res) => {
    const country = typeof req.query.country === "string" ? req.query.country.trim().toLowerCase() : undefined;
    const from = isDateKey(req.query.from) ? req.query.from : undefined;
    const to = isDateKey(req.query.to) ? req.query.to : undefined;
    const limit = Number(req.query.limit);
    res.setHeader("cache-control", "no-store");
    res.json({
      ok: true,
      status: service.status(),
      rows: service.store.listIntensity({
        country: country || undefined,
        from,
        to,
        limit: Number.isFinite(limit) ? limit : undefined,
      }),
    });
  });

  router.get("/summary", async (req, res) => {
    const days = parseDayCount(req.query.days, 30);
    const today = utcDateKey();
    const dates: string[] = [];
    for (let offset = days - 1; offset >= 0; offset -= 1) dates.push(shiftDateKey(today, -offset));
    const accounts = await store.listAccounts();
    const tokens = await tokensByAccountDay(traceManager, dates);
    const summary = await service.summarize({ accounts, days: dates, tokens });
    res.setHeader("cache-control", "no-store");
    res.json({ ok: true, methodology: CARBON_METHODOLOGY, status: service.status(), ...summary });
  });

  router.post("/refresh", (req, res) => {
    const body = req.body ?? {};
    const force = body.force === true;
    let dates: string[] | undefined;
    if (Array.isArray(body.dates)) {
      dates = body.dates.map((value: unknown) => String(value ?? "").trim()).filter(isDateKey).slice(0, MAX_DAYS);
    } else if (body.days !== undefined) {
      const count = parseDayCount(body.days, 1);
      const today = utcDateKey();
      dates = [];
      for (let offset = 1; offset <= count; offset += 1) dates.push(shiftDateKey(today, -offset));
    }
    if (service.status().refreshing) {
      return res.status(202).json({ ok: true, started: false, refreshing: true, methodology: CARBON_METHODOLOGY, status: service.status() });
    }
    // The full sweep touches every European grid, so it runs in the background
    // and the dashboard polls `/status` instead of holding the request open.
    void service.refresh({ dates, force }).catch(() => undefined);
    return res.status(202).json({ ok: true, started: true, refreshing: true, methodology: CARBON_METHODOLOGY, status: service.status() });
  });

  router.get("/status", (_req, res) => {
    res.setHeader("cache-control", "no-store");
    res.json({ ok: true, methodology: CARBON_METHODOLOGY, status: service.status() });
  });

  router.get("/comparisons", async (_req, res) => {
    const settings = await store.getSettings();
    let availableModels: string[] = [];
    if (traceManager.getTraceStats) {
      try {
        const report = (await traceManager.getTraceStats(Date.now() - 30 * DAY_MS, Date.now())) as {
          stats?: { models?: Array<{ model?: unknown }> };
        };
        const models = report.stats?.models ?? [];
        availableModels = [
          ...new Set(models.map((entry) => (typeof entry.model === "string" ? entry.model : "")).filter(Boolean)),
        ].slice(0, 200);
      } catch {
        availableModels = [];
      }
    }
    res.setHeader("cache-control", "no-store");
    res.json({
      ok: true,
      comparisons: settings.carbonComparisons ?? { profiles: [], models: {} },
      availableModels,
      countries: CARBON_COUNTRIES,
      // Known providers with their published estimates, so the dashboard can
      // offer a prefilled reference instead of an empty form.
      benchmarks: CARBON_PROVIDER_BENCHMARKS,
      benchmarksSource: CARBON_BENCHMARKS_SOURCE,
    });
  });

  router.put("/comparisons", async (req, res) => {
    const parsed = parseCarbonComparisons(req.body ?? {});
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const settings = await store.patchSettings({ carbonComparisons: parsed.value });
    await store.flushIfDirty();
    return res.json({
      ok: true,
      comparisons: settings.carbonComparisons ?? { profiles: [], models: {} },
    });
  });

  return router;
}

export { tokensByAccountDay };
