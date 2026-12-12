import type { Account, RuntimeCarbonSettings } from "../types.js";
import { CARBON_COUNTRIES, carbonCountryName, normalizeCarbonCountry } from "./countries.js";
import { CARBON_METHODOLOGY } from "./emission-factors.js";
import { createCarbonFetchClient, type CarbonFetchClient, type CarbonSnapshotResult } from "./energy-charts.js";
import { CarbonStore, type CarbonIntensityRow, type RuntimeEmissionRow } from "./store.js";

/** Carbon settings an administrator can attach to one self-hosted runtime. */
export type { RuntimeCarbonSettings };

const MAX_ENERGY_KWH_PER_DAY = 1_000_000;
/** A GPU serving 1k tokens for more than 1 kWh is a measurement error, not a runtime. */
const MAX_WH_PER_THOUSAND_TOKENS = 1_000;
const MAX_SNAPSHOT_AGE_DAYS = 7;

/** How a runtime's electricity is accounted: a flat day, or per 1k tokens served. */
export type CarbonEnergyBasis = "daily-energy" | "tokens";
const DAY_MS = 86_400_000;

export function parseCarbonSettings(
  value: unknown,
): { ok: true; value: RuntimeCarbonSettings | undefined } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: "carbon must be an object" };
  }
  const input = value as Record<string, unknown>;
  const settings: RuntimeCarbonSettings = {};
  if (input.country !== undefined && input.country !== null && input.country !== "") {
    const country = normalizeCarbonCountry(input.country);
    if (!country) return { ok: false, error: "carbon.country must be a supported European country code" };
    settings.country = country;
  }
  if (input.energyKwhPerDay !== undefined && input.energyKwhPerDay !== null && input.energyKwhPerDay !== "") {
    const energy = Number(input.energyKwhPerDay);
    if (!Number.isFinite(energy) || energy < 0 || energy > MAX_ENERGY_KWH_PER_DAY) {
      return { ok: false, error: `carbon.energyKwhPerDay must be between 0 and ${MAX_ENERGY_KWH_PER_DAY}` };
    }
    settings.energyKwhPerDay = Math.round(energy * 1000) / 1000;
  }
  if (input.whPerThousandTokens !== undefined && input.whPerThousandTokens !== null && input.whPerThousandTokens !== "") {
    const wh = Number(input.whPerThousandTokens);
    if (!Number.isFinite(wh) || wh < 0 || wh > MAX_WH_PER_THOUSAND_TOKENS) {
      return { ok: false, error: `carbon.whPerThousandTokens must be between 0 and ${MAX_WH_PER_THOUSAND_TOKENS}` };
    }
    if (wh > 0) settings.whPerThousandTokens = Math.round(wh * 10_000) / 10_000;
  }
  if (
    settings.country === undefined &&
    settings.energyKwhPerDay === undefined &&
    settings.whPerThousandTokens === undefined
  ) {
    return { ok: true, value: undefined };
  }
  return { ok: true, value: settings };
}

/**
 * Only runtimes whose electricity the administrator actually controls can be
 * accounted: cloud providers do not expose their grid or their power draw.
 */
export function accountSupportsCarbon(account: Account): boolean {
  if (account.multivibeTeam?.readOnly) return false;
  if (account.location !== "local" && account.location !== "personal-cluster") return false;
  if (account.localRuntime) return false;
  return true;
}

/** UTC calendar day key, the accounting key of every saved snapshot. */
export function utcDateKey(timestamp: number = Date.now()): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

export function shiftDateKey(date: string, days: number): string {
  const started = Date.parse(`${date}T00:00:00.000Z`);
  return utcDateKey(started + days * DAY_MS);
}

export function dateKeyRange(from: string, to: string): string[] {
  const dates: string[] = [];
  let cursor = from;
  let guard = 0;
  while (cursor <= to && guard < 400) {
    dates.push(cursor);
    cursor = shiftDateKey(cursor, 1);
    guard += 1;
  }
  return dates;
}

export type CarbonRefreshResult = {
  date: string;
  stored: string[];
  skipped: string[];
  noData: string[];
  failed: Array<{ country: string; reason: string }>;
};

export type CarbonRefreshReport = {
  startedAt: number;
  finishedAt: number;
  dates: CarbonRefreshResult[];
  stored: number;
  failed: number;
};

export type CarbonSummaryAccountDay = {
  accountId: string;
  country: string;
  countryName: string;
  /** Which input produced the energy: a flat day, or the tokens served. */
  basis: CarbonEnergyBasis;
  /** Daily energy: configured, or derived from tokens × efficiency. Null when unknown. */
  energyKwh: number | null;
  /** Configured efficiency, only for the token basis. */
  whPerThousandTokens: number | null;
  gramsPerKwh: number | null;
  /** Snapshot day whose intensity was used; older than `date` when today is not saved yet. */
  intensityDate: string | null;
  intensityEstimated: boolean;
  co2Grams: number | null;
  /** Every token the runtime moved that day (prompt included). */
  tokens: number | null;
  /** Completion tokens only: the unit of the efficiency and of g/M tokens. */
  generatedTokens: number | null;
  gramsPerMillionTokens: number | null;
  source: "snapshot" | "rollup";
};

export type CarbonAccountFootprint = {
  accountId: string;
  country: string;
  basis: CarbonEnergyBasis;
  /** Every token the runtime moved in the window (the attribution denominator). */
  tokens: number;
  /** Completion tokens: what a measured Wh-per-1k figure applies to. */
  generatedTokens: number;
  energyKwh: number;
  gramsPerKwh: number;
  /** Snapshots averaged into the intensity (1 when it fell back to a single day). */
  intensityDays: number;
  co2Grams: number;
};

export type CarbonWeekFootprint = {
  from: string;
  to: string;
  days: number;
  accounts: CarbonAccountFootprint[];
  totals: { co2Grams: number; energyKwh: number; tokens: number };
};

export type CarbonSummaryDay = {
  date: string;
  co2Grams: number;
  energyKwh: number;
  tokens: number;
  generatedTokens: number;
  gramsPerMillionTokens: number | null;
  accounts: CarbonSummaryAccountDay[];
};

export type CarbonSummary = {
  from: string;
  to: string;
  days: CarbonSummaryDay[];
  totals: {
    co2Grams: number;
    energyKwh: number;
    /** Tokens served by carbon-configured runtimes only. */
    tokens: number;
    /** Tokens served by every account in the period (coverage denominator). */
    allTokens: number;
    /** Completion tokens of every priced runtime, the g/M denominator. */
    generatedTokens: number;
    gramsPerMillionTokens: number | null;
  };
  runtimes: Array<{
    accountId: string;
    provider: string | null;
    email?: string;
    country: string;
    countryName: string;
    basis: CarbonEnergyBasis;
    /** Flat daily estimate, or the average day implied by the efficiency. */
    energyKwhPerDay: number | null;
    whPerThousandTokens: number | null;
    /** Machine the runtime answers on, when its URL names one. */
    host: string | null;
  }>;
  /**
   * Local runtimes the report cannot price yet. They carry everything the UI
   * needs to prefill an editor: the host they share, the grid already chosen for
   * them, the tokens they moved and, when another runtime on the same machine is
   * already priced, who owns that count.
   */
  unconfigured: Array<{
    accountId: string;
    provider: string | null;
    email?: string;
    reason: string;
    host?: string | null;
    country?: string | null;
    tokens?: number;
    machineAccountId?: string;
    machineLabel?: string;
  }>;
  snapshots: {
    latestDate?: string;
    missingIntensity: Array<{ accountId: string; date: string }>;
  };
};

export type CarbonServiceOptions = {
  dbPath: string;
  client?: CarbonFetchClient;
  now?: () => number;
  /** Days of history fetched at startup (complete days only). */
  backfillDays?: number;
  /** How often the daily snapshot is checked, default 6 h. */
  refreshIntervalMs?: number;
  /** Disable the background snapshot loop (tests, CLI). */
  autoRefresh?: boolean;
  log?: (message: string) => void;
};

/** How long a computed summary is reused before the traces are read again. */
const SUMMARY_CACHE_TTL_MS = 30_000;

export class CarbonService {
  readonly store: CarbonStore;
  private summaryCache = new Map<string, { at: number; summary: CarbonSummary }>();
  private readonly client: CarbonFetchClient;
  private readonly now: () => number;
  private readonly backfillDays: number;
  private readonly refreshIntervalMs: number;
  private readonly autoRefresh: boolean;
  private readonly log: (message: string) => void;
  private timer: NodeJS.Timeout | null = null;
  private kickoff: NodeJS.Timeout | null = null;
  private inFlight: Promise<CarbonRefreshReport> | null = null;
  private lastRefresh: { finishedAt: number; stored: number; failed: number; dates: string[] } | undefined;
  private readonly rollupCache = new Map<string, RuntimeEmissionRow[]>();

  constructor(options: CarbonServiceOptions) {
    this.store = new CarbonStore(options.dbPath);
    this.client = options.client ?? createCarbonFetchClient({
      minRequestIntervalMs: Number(process.env.CARBON_REQUEST_INTERVAL_MS) || undefined,
      maxRequestIntervalMs: Number(process.env.CARBON_MAX_REQUEST_INTERVAL_MS) || undefined,
    });
    this.now = options.now ?? Date.now;
    this.backfillDays = Math.max(1, Math.min(options.backfillDays ?? 2, 60));
    this.refreshIntervalMs = Math.max(60_000, options.refreshIntervalMs ?? 6 * 3_600_000);
    this.autoRefresh = options.autoRefresh ?? true;
    const logger = options.log ?? ((message: string) => console.warn(`[carbon] ${message}`));
    this.log = logger;
  }

  initialize() {
    this.store.initialize();
    return this;
  }

  /**
   * The day this service works on. Routes must take it from here, never from a
   * bare `utcDateKey()`: the helper's default argument is the wall clock, so a
   * route that forgets it prices a window that can differ from the service's own
   * rollups across midnight (and a frozen-clock test goes red only on some days).
   */
  todayKey() {
    return utcDateKey(this.now());
  }

  start() {
    if (!this.autoRefresh || this.timer) return;
    const tick = () => {
      void this.ensureDailySnapshots().catch((error) => {
        this.log(`snapshot refresh failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    };
    // Give the host a moment to finish booting before touching the network.
    this.kickoff = setTimeout(tick, 30_000);
    this.kickoff.unref?.();
    this.timer = setInterval(tick, this.refreshIntervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.kickoff) clearTimeout(this.kickoff);
    this.timer = null;
    this.kickoff = null;
  }

  close() {
    this.stop();
    this.store.close();
  }

  status() {
    return {
      ...this.store.status(),
      countriesTracked: CARBON_COUNTRIES.length,
      methodology: CARBON_METHODOLOGY,
      requestIntervalMs: this.client.intervalMs,
      refreshing: this.inFlight !== null,
      lastRefresh: this.lastRefresh,
    };
  }

  /**
   * Save the snapshot of every European grid for the complete days that are
   * missing one. Today is never snapshotted here: its day is not over, and the
   * estimate for today uses the latest saved day with `intensityEstimated`.
   */
  async ensureDailySnapshots(): Promise<CarbonRefreshReport | null> {
    const today = utcDateKey(this.now());
    const dates: string[] = [];
    for (let offset = 1; offset <= this.backfillDays; offset += 1) {
      const date = shiftDateKey(today, -offset);
      const saved = this.store.listIntensity({ from: date, to: date, limit: CARBON_COUNTRIES.length });
      if (saved.length >= CARBON_COUNTRIES.length) continue;
      dates.push(date);
    }
    if (dates.length === 0) return null;
    return this.refresh({ dates });
  }

  /** Fetch and save snapshots. Concurrent calls share one run. */
  async refresh(input: { dates?: string[]; force?: boolean } = {}): Promise<CarbonRefreshReport> {
    if (this.inFlight) return this.inFlight;
    const run = this.performRefresh(input).finally(() => {
      this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private async performRefresh(input: { dates?: string[]; force?: boolean }): Promise<CarbonRefreshReport> {
    const today = utcDateKey(this.now());
    const requested = (input.dates && input.dates.length > 0 ? input.dates : [shiftDateKey(today, -1)])
      .slice()
      .sort();
    const report: CarbonRefreshReport = { startedAt: this.now(), finishedAt: 0, dates: [], stored: 0, failed: 0 };
    const perDate = new Map<string, CarbonRefreshResult>();
    const pending = new Map<string, string[]>();
    for (const date of requested) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      const result: CarbonRefreshResult = { date, stored: [], skipped: [], noData: [], failed: [] };
      perDate.set(date, result);
      for (const { code } of CARBON_COUNTRIES) {
        if (!input.force && this.store.getIntensity(code, date)) {
          result.skipped.push(code);
          continue;
        }
        const dates = pending.get(code) ?? [];
        dates.push(date);
        pending.set(code, dates);
      }
    }

    let consecutiveFailures = 0;
    const save = (date: string, code: string, response: CarbonSnapshotResult) => {
      const result = perDate.get(date);
      if (!result) return;
      if (response.ok) {
        this.store.upsertIntensity({
          country: response.snapshot.country,
          date: response.snapshot.date,
          gramsPerKwh: response.snapshot.gramsPerKwh ?? 0,
          mixMwh: response.snapshot.mixMwh,
          generationMwh: response.snapshot.generationMwh,
          unclassifiedMwh: response.snapshot.unclassifiedMwh,
          intervalMinutes: response.snapshot.intervalMinutes,
          timezone: response.snapshot.timezone,
          resolution: response.snapshot.resolution,
          source: response.snapshot.source,
          methodology: response.snapshot.methodology,
          fetchedAt: response.snapshot.fetchedAt,
        });
        result.stored.push(code);
        consecutiveFailures = 0;
        return;
      }
      // A grid with nothing to report that day is not a broken upstream: an
      // answer without an HTTP status comes from parsing the payload.
      if (response.status === 404 || response.status === undefined) {
        result.noData.push(code);
        return;
      }
      result.failed.push({ country: code, reason: response.reason });
      consecutiveFailures += 1;
    };

    // One request per country covers the whole window, so a month of backfill
    // costs 37 requests instead of 37 × days.
    for (const [code, dates] of pending) {
      if (dates.length === 1) {
        save(dates[0], code, await this.client.fetchDay(code, dates[0]));
      } else {
        const range = await this.client.fetchRange(code, dates[0], dates[dates.length - 1]);
        for (const date of dates) {
          save(date, code, range.get(date) ?? { ok: false, reason: "no data for this day" });
        }
      }
      if (consecutiveFailures >= 5) {
        this.log(`stopping snapshot run after ${consecutiveFailures} consecutive failures`);
        break;
      }
    }

    for (const date of requested) {
      const result = perDate.get(date);
      if (!result) continue;
      report.dates.push(result);
      report.stored += result.stored.length;
      report.failed += result.failed.length;
    }
    report.finishedAt = this.now();
    this.summaryCache.clear();
    this.lastRefresh = {
      finishedAt: report.finishedAt,
      stored: report.stored,
      failed: report.failed,
      dates: report.dates.map((entry) => entry.date),
    };
    return report;
  }

  getIntensity(country: string, date: string): CarbonIntensityRow | null {
    return this.store.getIntensity(country, date);
  }

  /**
   * Carbon intensity saved for that grid on that day, falling back to the most
   * recent saved day when today has no snapshot yet.
   */
  resolveIntensity(country: string, date: string): { row: CarbonIntensityRow; estimated: boolean } | null {
    const exact = this.store.getIntensity(country, date);
    if (exact) return { row: exact, estimated: false };
    let cursor = date;
    for (let offset = 0; offset < MAX_SNAPSHOT_AGE_DAYS; offset += 1) {
      cursor = shiftDateKey(cursor, -1);
      const row = this.store.getIntensity(country, cursor);
      if (row) return { row, estimated: true };
    }
    return null;
  }

  async summarize(input: {
    accounts: Account[];
    days: string[];
    /**
     * Tokens served per account per day, keyed `accountId` then `date`. A
     * function is only called on a cache miss, so a memoised report never pays
     * for the journal scan.
     */
    tokens:
      | Map<string, Map<string, { total: number; generated: number }>>
      | (() => Promise<Map<string, Map<string, { total: number; generated: number }>>>);
    persist?: boolean;
  }): Promise<CarbonSummary> {
    const dates = input.days.slice().sort();
    // The dashboard reloads this on every visit; the arithmetic over a month of
    // rollups is cheap, but rebuilding it at each reload is not. A short-lived
    // memo keeps the page instant without showing a stale day for long.
    const cacheable = input.persist !== false;
    const cacheKey = cacheable ? this.summaryCacheKey(dates, input.accounts) : "";
    if (cacheable) {
      const cached = this.summaryCache.get(cacheKey);
      if (cached && this.now() - cached.at < SUMMARY_CACHE_TTL_MS) return cached.summary;
    }
    const tokenSource = typeof input.tokens === "function" ? await input.tokens() : input.tokens;
    const from = dates[0] ?? utcDateKey(this.now());
    const to = dates[dates.length - 1] ?? from;
    const today = utcDateKey(this.now());
    const runtimes: CarbonSummary["runtimes"] = [];
    const unconfigured: CarbonSummary["unconfigured"] = [];
    const tokensFor = (accountId: string) => {
      let sum = 0;
      for (const day of tokenSource.get(accountId)?.values() ?? []) sum += Math.max(0, day.total);
      return sum;
    };
    for (const account of input.accounts) {
      const provider = account.provider ?? null;
      const host = accountHost(account);
      const chosenCountry = normalizeCarbonCountry(account.carbon?.country);
      if (!accountSupportsCarbon(account)) {
        unconfigured.push({ accountId: account.id, provider, email: account.email, reason: "cloud-provider" });
        continue;
      }
      if (!chosenCountry) {
        unconfigured.push({
          accountId: account.id,
          provider,
          email: account.email,
          reason: "missing-country",
          host,
          country: null,
          tokens: tokensFor(account.id),
        });
        continue;
      }
      const country = chosenCountry;
      // A measured efficiency beats a flat estimate: the runtime then pays for
      // the tokens it actually served, not for being switched on.
      const wh = Number(account.carbon?.whPerThousandTokens);
      const tokenBasis = Number.isFinite(wh) && wh > 0;
      const dailyEnergy = Number(account.carbon?.energyKwhPerDay);
      const dailyBasis = !tokenBasis && Number.isFinite(dailyEnergy) && dailyEnergy > 0;
      if (!tokenBasis && !dailyBasis) {
        unconfigured.push({
          accountId: account.id,
          provider,
          email: account.email,
          reason: "missing-energy",
          host,
          country,
          tokens: tokensFor(account.id),
        });
        continue;
      }
      runtimes.push({
        accountId: account.id,
        provider,
        email: account.email,
        host,
        country,
        countryName: carbonCountryName(country),
        basis: tokenBasis ? "tokens" : "daily-energy",
        energyKwhPerDay: tokenBasis ? null : dailyEnergy,
        whPerThousandTokens: tokenBasis ? wh : null,
      });
    }

    // A machine is priced once: its other runtimes inherit the count instead of
    // asking the administrator to enter the same draw again.
    const pricedByHost = new Map<string, { accountId: string; label: string }>();
    for (const runtime of runtimes) {
      if (runtime.host && !pricedByHost.has(runtime.host)) {
        pricedByHost.set(runtime.host, {
          accountId: runtime.accountId,
          label: runtime.email || runtime.accountId,
        });
      }
    }
    for (const entry of unconfigured) {
      if (entry.reason === "cloud-provider" || !entry.host) continue;
      const owner = pricedByHost.get(entry.host);
      if (!owner || owner.accountId === entry.accountId) continue;
      entry.machineAccountId = owner.accountId;
      entry.machineLabel = owner.label;
    }
    const savedRollups = input.persist === false
      ? []
      : this.store.listRuntimeEmissions({ from, to }).filter((row) => row.date < today);
    const rollupByKey = new Map(savedRollups.map((row) => [`${row.accountId}\u0000${row.date}`, row]));

    const days: CarbonSummaryDay[] = [];
    const missingIntensity: Array<{ accountId: string; date: string }> = [];
    let allTokens = 0;
    for (const [accountId, byDay] of tokenSource) {
      void accountId;
      for (const day of byDay.values()) allTokens += Math.max(0, day.total);
    }
    for (const date of dates) {
      const accountDays: CarbonSummaryAccountDay[] = [];
      for (const runtime of runtimes) {
        const counted = tokenSource.get(runtime.accountId)?.get(date);
        const tokenTotal = counted ? counted.total : null;
        const tokenGenerated = counted ? counted.generated : null;
        // Energy of the day: configured, or the generated tokens × the efficiency.
        const energyKwh = runtime.basis === "tokens"
          ? tokenGenerated === null
            ? null
            : (tokenGenerated / 1000) * (runtime.whPerThousandTokens ?? 0) / 1000
          : runtime.energyKwhPerDay;
        const saved = rollupByKey.get(`${runtime.accountId}\u0000${date}`);
        // A row written before generated tokens were recorded cannot be trusted
        // for g/M: recompute it once the live count is known, then it stays.
        const staleRollup = Boolean(saved) && saved!.tokensGenerated === 0 && (tokenGenerated ?? 0) > 0;
        if (saved && !staleRollup) {
          accountDays.push({
            accountId: runtime.accountId,
            country: saved.country,
            countryName: carbonCountryName(saved.country),
            basis: saved.basis,
            energyKwh: saved.energyKwh,
            whPerThousandTokens: saved.whPerThousandTokens,
            gramsPerKwh: saved.gramsPerKwh,
            intensityDate: saved.date,
            intensityEstimated: false,
            co2Grams: saved.co2Grams,
            tokens: tokenTotal ?? saved.tokensTotal,
            generatedTokens: tokenGenerated ?? saved.tokensGenerated,
            gramsPerMillionTokens:
              tokenGenerated && tokenGenerated > 0
                ? (saved.co2Grams / tokenGenerated) * 1_000_000
                : saved.gramsPerMillionTokens,
            source: "rollup",
          });
          continue;
        }
        const resolved = this.resolveIntensity(runtime.country, date);
        if (!resolved) {
          missingIntensity.push({ accountId: runtime.accountId, date });
          accountDays.push({
            accountId: runtime.accountId,
            country: runtime.country,
            countryName: runtime.countryName,
            basis: runtime.basis,
            energyKwh,
            whPerThousandTokens: runtime.whPerThousandTokens,
            gramsPerKwh: null,
            intensityDate: null,
            intensityEstimated: false,
            co2Grams: null,
            tokens: tokenTotal,
            generatedTokens: tokenGenerated,
            gramsPerMillionTokens: null,
            source: "snapshot",
          });
          continue;
        }
        const co2Grams = energyKwh === null ? null : energyKwh * resolved.row.gramsPerKwh;
        const gramsPerMillionTokens = co2Grams !== null && tokenGenerated && tokenGenerated > 0
          ? (co2Grams / tokenGenerated) * 1_000_000
          : null;
        accountDays.push({
          accountId: runtime.accountId,
          country: runtime.country,
          countryName: runtime.countryName,
          basis: runtime.basis,
          energyKwh,
          whPerThousandTokens: runtime.whPerThousandTokens,
          gramsPerKwh: resolved.row.gramsPerKwh,
          intensityDate: resolved.row.date,
          intensityEstimated: resolved.estimated,
          co2Grams,
          tokens: tokenTotal,
          generatedTokens: tokenGenerated,
          gramsPerMillionTokens,
          source: "snapshot",
        });
        if (input.persist !== false && date < today && tokenTotal !== null && energyKwh !== null && co2Grams !== null) {
          const row: RuntimeEmissionRow = {
            accountId: runtime.accountId,
            date,
            country: runtime.country,
            basis: runtime.basis,
            whPerThousandTokens: runtime.whPerThousandTokens,
            energyKwh,
            gramsPerKwh: resolved.row.gramsPerKwh,
            co2Grams,
            tokensTotal: tokenTotal,
            tokensGenerated: tokenGenerated ?? 0,
            gramsPerMillionTokens,
            computedAt: this.now(),
          };
          this.store.upsertRuntimeEmission(row);
          rollupByKey.set(`${runtime.accountId}\u0000${date}`, row);
        }
      }
      const co2Grams = accountDays.reduce((sum, entry) => sum + (entry.co2Grams ?? 0), 0);
      const energyKwh = accountDays.reduce((sum, entry) => sum + (entry.energyKwh ?? 0), 0);
      const tokens = accountDays.reduce((sum, entry) => sum + (entry.tokens ?? 0), 0);
      const generatedTokens = accountDays.reduce((sum, entry) => sum + (entry.generatedTokens ?? 0), 0);
      days.push({
        date,
        co2Grams,
        energyKwh,
        tokens,
        generatedTokens,
        gramsPerMillionTokens: generatedTokens > 0 ? (co2Grams / generatedTokens) * 1_000_000 : null,
        accounts: accountDays,
      });
    }
    const totalCo2 = days.reduce((sum, day) => sum + day.co2Grams, 0);
    const totalEnergy = days.reduce((sum, day) => sum + day.energyKwh, 0);
    const totalTokens = days.reduce((sum, day) => sum + day.tokens, 0);
    const totalGenerated = days.reduce((sum, day) => sum + day.generatedTokens, 0);
    const summary: CarbonSummary = {
      from,
      to,
      days,
      totals: {
        co2Grams: totalCo2,
        energyKwh: totalEnergy,
        tokens: totalTokens,
        allTokens,
        generatedTokens: totalGenerated,
        gramsPerMillionTokens: totalGenerated > 0 ? (totalCo2 / totalGenerated) * 1_000_000 : null,
      },
      runtimes,
      unconfigured,
      snapshots: {
        latestDate: this.store.status().latestDate,
        missingIntensity: missingIntensity.slice(0, 50),
      },
    };
    if (cacheable) {
      // Bounded: an instance does not serve many ranges, and a signature change
      // makes the previous entries unreachable.
      if (this.summaryCache.size > 12) this.summaryCache.clear();
      this.summaryCache.set(cacheKey, { at: this.now(), summary });
    }
    return summary;
  }

  /** Two calls describe the same report when the days and the runtimes match. */
  private summaryCacheKey(dates: string[], accounts: Account[]): string {
    const signature = accounts
      .map((account) => `${account.id}:${JSON.stringify(account.carbon ?? null)}`)
      .sort()
      .join(",");
    return `${dates[0] ?? ""}|${dates[dates.length - 1] ?? ""}|${dates.length}|${signature}`;
  }

  /** Forget the memo: a snapshot run or a settings change makes it stale. */
  invalidateSummaryCache() {
    this.summaryCache.clear();
  }

  /**
   * Mean saved intensity of one grid over a window.
   *
   * A weekly recap spans several snapshots; averaging them keeps the comparison
   * honest when a grid moves during the week. Falls back to the latest saved
   * day at or before the window when the period itself has no snapshot.
   */
  averageIntensity(country: string, from: string, to: string): { gramsPerKwh: number; days: number; from: string; to: string } | null {
    const rows = this.store
      .listIntensity({ country, from, to, limit: 400 })
      .filter((row) => row.date >= from && row.date <= to);
    if (rows.length === 0) {
      const latest = this.store.latestByCountry(to).find((row) => row.country === country);
      return latest ? { gramsPerKwh: latest.gramsPerKwh, days: 1, from: latest.date, to: latest.date } : null;
    }
    const gramsPerKwh = rows.reduce((sum, row) => sum + row.gramsPerKwh, 0) / rows.length;
    return { gramsPerKwh, days: rows.length, from: rows[rows.length - 1].date, to: rows[0].date };
  }

  /**
   * Footprint of every configured runtime over a window, without per-day detail.
   *
   * The weekly recap only knows a member's week totals, so the token basis is
   * priced with the window's mean intensity; the daily summary keeps the exact
   * per-day figures. Runtimes whose grid has no saved snapshot are omitted —
   * never priced at zero.
   */
  weekFootprint(input: {
    accounts: Account[];
    from: string;
    to: string;
    /** Tokens served by each account over the window, all members included. */
    tokensByAccount: Map<string, { total: number; generated: number }>;
  }): CarbonWeekFootprint {
    const days = Math.max(1, dateKeyRange(input.from, input.to).length);
    const accounts: CarbonAccountFootprint[] = [];
    for (const account of input.accounts) {
      if (!accountSupportsCarbon(account)) continue;
      const country = normalizeCarbonCountry(account.carbon?.country);
      if (!country) continue;
      const wh = Number(account.carbon?.whPerThousandTokens);
      const tokenBasis = Number.isFinite(wh) && wh > 0;
      const dailyEnergy = Number(account.carbon?.energyKwhPerDay);
      const dailyBasis = !tokenBasis && Number.isFinite(dailyEnergy) && dailyEnergy > 0;
      if (!tokenBasis && !dailyBasis) continue;
      const intensity = this.averageIntensity(country, input.from, input.to);
      if (!intensity) continue;
      const counted = input.tokensByAccount.get(account.id);
      const tokens = Math.max(0, Math.round(counted?.total ?? 0));
      const generatedTokens = Math.max(0, Math.round(counted?.generated ?? 0));
      const energyKwh = tokenBasis
        ? (generatedTokens / 1000) * wh / 1000
        : dailyEnergy * days;
      accounts.push({
        accountId: account.id,
        country,
        basis: tokenBasis ? "tokens" : "daily-energy",
        tokens,
        generatedTokens,
        energyKwh,
        gramsPerKwh: intensity.gramsPerKwh,
        intensityDays: intensity.days,
        co2Grams: energyKwh * intensity.gramsPerKwh,
      });
    }
    const totals = {
      co2Grams: accounts.reduce((sum, entry) => sum + entry.co2Grams, 0),
      energyKwh: accounts.reduce((sum, entry) => sum + entry.energyKwh, 0),
      tokens: accounts.reduce((sum, entry) => sum + entry.tokens, 0),
    };
    return { from: input.from, to: input.to, days, accounts, totals };
  }

  /** Latest saved snapshot per grid, cheapest first. */
  listCountries(options: { date?: string } = {}) {
    return this.store.latestByCountry(options.date).map((row) => ({
      code: row.country,
      name: carbonCountryName(row.country),
      date: row.date,
      gramsPerKwh: row.gramsPerKwh,
      mixMwh: row.mixMwh,
      generationMwh: row.generationMwh,
    }));
  }
}

/** Hostname behind a runtime URL, tolerating a missing scheme and a port. */
export function accountHost(account: { baseUrl?: string | null }): string | null {
  const raw = String(account.baseUrl ?? "").trim();
  if (!raw) return null;
  const candidate = raw.includes("://") ? raw : `http://${raw}`;
  try {
    return new URL(candidate).hostname || null;
  } catch {
    return null;
  }
}

export function listCarbonCountries() {
  return CARBON_COUNTRIES.map((country) => ({ ...country }));
}
