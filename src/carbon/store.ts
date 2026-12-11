import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

/**
 * Saved carbon data lives in its own SQLite file next to the account store.
 *
 * Two tables:
 * - `carbon_intensity_daily` is the once-a-day snapshot of every European grid:
 *   production mix (MWh per source) and the resulting gCO2e/kWh.
 * - `runtime_emissions_daily` is the per-runtime rollup kept for closed days so
 *   a past estimate never changes when the admin edits a runtime's settings.
 */
export type CarbonIntensityRow = {
  country: string;
  /** YYYY-MM-DD, UTC calendar day used as the accounting key. */
  date: string;
  gramsPerKwh: number;
  mixMwh: Record<string, number>;
  generationMwh: number;
  unclassifiedMwh: number;
  intervalMinutes: number;
  timezone?: string;
  resolution?: string;
  source: string;
  methodology: string;
  fetchedAt: number;
};

export type RuntimeEmissionRow = {
  accountId: string;
  date: string;
  country: string;
  /** `daily-energy` for a flat day, `tokens` when energy came from the efficiency. */
  basis: "daily-energy" | "tokens";
  whPerThousandTokens: number | null;
  energyKwh: number;
  gramsPerKwh: number;
  co2Grams: number;
  tokensTotal: number;
  /** Completion tokens of the day: the unit behind the efficiency basis. */
  tokensGenerated: number;
  gramsPerMillionTokens: number | null;
  computedAt: number;
};

export type CarbonStoreStatus = {
  countries: number;
  days: number;
  latestDate?: string;
  oldestDate?: string;
  runtimeRows: number;
};

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export class CarbonStore {
  private db: Database.Database | null = null;

  constructor(private readonly dbPath: string) {}

  initialize() {
    if (this.db) return this;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new Database(this.dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS carbon_intensity_daily (
        country TEXT NOT NULL,
        date TEXT NOT NULL,
        grams_per_kwh REAL NOT NULL,
        mix_json TEXT NOT NULL,
        generation_mwh REAL NOT NULL,
        unclassified_mwh REAL NOT NULL,
        interval_minutes REAL NOT NULL,
        timezone TEXT,
        resolution TEXT,
        source TEXT NOT NULL,
        methodology TEXT NOT NULL,
        fetched_at INTEGER NOT NULL,
        PRIMARY KEY (country, date)
      );
      CREATE INDEX IF NOT EXISTS carbon_intensity_by_date ON carbon_intensity_daily (date);
      CREATE TABLE IF NOT EXISTS runtime_emissions_daily (
        account_id TEXT NOT NULL,
        date TEXT NOT NULL,
        country TEXT NOT NULL,
        basis TEXT NOT NULL DEFAULT 'daily-energy',
        wh_per_thousand_tokens REAL,
        energy_kwh REAL NOT NULL,
        grams_per_kwh REAL NOT NULL,
        co2_grams REAL NOT NULL,
        tokens_total INTEGER NOT NULL,
        tokens_generated INTEGER NOT NULL DEFAULT 0,
        grams_per_million_tokens REAL,
        computed_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, date)
      );
      CREATE INDEX IF NOT EXISTS runtime_emissions_by_date ON runtime_emissions_daily (date);
      CREATE TABLE IF NOT EXISTS account_tokens_daily (
        account_id TEXT NOT NULL,
        date TEXT NOT NULL,
        tokens_total INTEGER NOT NULL,
        tokens_generated INTEGER NOT NULL,
        captured_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, date)
      );
      CREATE INDEX IF NOT EXISTS account_tokens_by_date ON account_tokens_daily (date);
      CREATE TABLE IF NOT EXISTS carbon_scanned_days (
        date TEXT PRIMARY KEY,
        captured_at INTEGER NOT NULL
      );
    `);
    this.migrateRuntimeEmissions();
    try {
      fs.chmodSync(this.dbPath, 0o600);
    } catch {
      // Windows and tmpfs may refuse the mode change; the file stays private.
    }
    return this;
  }

  /**
   * A database written before the efficiency mode existed has no `basis`
   * column; add it in place so a running instance keeps its history.
   */
  private migrateRuntimeEmissions() {
    const columns = new Set(
      (this.database.prepare("PRAGMA table_info(runtime_emissions_daily)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!columns.has("basis")) {
      this.database.exec("ALTER TABLE runtime_emissions_daily ADD COLUMN basis TEXT NOT NULL DEFAULT 'daily-energy'");
    }
    if (!columns.has("wh_per_thousand_tokens")) {
      this.database.exec("ALTER TABLE runtime_emissions_daily ADD COLUMN wh_per_thousand_tokens REAL");
    }
    if (!columns.has("tokens_generated")) {
      this.database.exec(
        "ALTER TABLE runtime_emissions_daily ADD COLUMN tokens_generated INTEGER NOT NULL DEFAULT 0",
      );
    }
  }

  /** Days whose traces were fully aggregated, so no scan is needed again. */
  scannedDates(filter: { from: string; to: string }): Set<string> {
    const rows = this.database
      .prepare("SELECT date FROM carbon_scanned_days WHERE date >= ? AND date <= ?")
      .all(filter.from, filter.to) as Array<{ date: string }>;
    return new Set(rows.map((row) => row.date));
  }

  listAccountTokens(filter: { from: string; to: string }): Array<{
    accountId: string;
    date: string;
    total: number;
    generated: number;
  }> {
    const rows = this.database
      .prepare(
        `SELECT account_id, date, tokens_total, tokens_generated
           FROM account_tokens_daily WHERE date >= ? AND date <= ?`,
      )
      .all(filter.from, filter.to) as Array<{
      account_id: string;
      date: string;
      tokens_total: number;
      tokens_generated: number;
    }>;
    return rows.map((row) => ({
      accountId: row.account_id,
      date: row.date,
      total: Number(row.tokens_total) || 0,
      generated: Number(row.tokens_generated) || 0,
    }));
  }

  /** Store a closed day's per-runtime tokens and mark the day as scanned. */
  saveDayTokens(input: {
    date: string;
    rows: Array<{ accountId: string; total: number; generated: number }>;
    capturedAt: number;
  }) {
    const insert = this.database.prepare(
      `INSERT INTO account_tokens_daily (account_id, date, tokens_total, tokens_generated, captured_at)
       VALUES (?,?,?,?,?)
       ON CONFLICT(account_id, date) DO UPDATE SET
         tokens_total=excluded.tokens_total,
         tokens_generated=excluded.tokens_generated,
         captured_at=excluded.captured_at`,
    );
    const mark = this.database.prepare(
      `INSERT INTO carbon_scanned_days (date, captured_at) VALUES (?,?)
       ON CONFLICT(date) DO UPDATE SET captured_at=excluded.captured_at`,
    );
    this.database.transaction(() => {
      this.database.prepare("DELETE FROM account_tokens_daily WHERE date = ?").run(input.date);
      for (const row of input.rows) {
        insert.run(
          row.accountId,
          input.date,
          Math.max(0, Math.round(row.total)),
          Math.max(0, Math.round(row.generated)),
          input.capturedAt,
        );
      }
      mark.run(input.date, input.capturedAt);
    })();
  }

  close() {
    this.db?.close();
    this.db = null;
  }

  private get database(): Database.Database {
    if (!this.db) this.initialize();
    return this.db!;
  }

  upsertIntensity(row: CarbonIntensityRow) {
    this.database
      .prepare(
        `INSERT INTO carbon_intensity_daily
           (country, date, grams_per_kwh, mix_json, generation_mwh, unclassified_mwh,
            interval_minutes, timezone, resolution, source, methodology, fetched_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(country, date) DO UPDATE SET
           grams_per_kwh=excluded.grams_per_kwh,
           mix_json=excluded.mix_json,
           generation_mwh=excluded.generation_mwh,
           unclassified_mwh=excluded.unclassified_mwh,
           interval_minutes=excluded.interval_minutes,
           timezone=excluded.timezone,
           resolution=excluded.resolution,
           source=excluded.source,
           methodology=excluded.methodology,
           fetched_at=excluded.fetched_at`,
      )
      .run(
        row.country,
        row.date,
        round(row.gramsPerKwh, 2),
        JSON.stringify(row.mixMwh),
        round(row.generationMwh, 3),
        round(row.unclassifiedMwh, 3),
        row.intervalMinutes,
        row.timezone ?? null,
        row.resolution ?? null,
        row.source,
        row.methodology,
        row.fetchedAt,
      );
  }

  getIntensity(country: string, date: string): CarbonIntensityRow | null {
    const row = this.database
      .prepare("SELECT * FROM carbon_intensity_daily WHERE country=? AND date=?")
      .get(country, date) as any;
    return row ? this.rowToIntensity(row) : null;
  }

  /** Latest saved snapshot per country, optionally not newer than `untilDate`. */
  latestByCountry(untilDate?: string): CarbonIntensityRow[] {
    const rows = untilDate
      ? this.database
          .prepare(
            `SELECT c.* FROM carbon_intensity_daily c
               JOIN (SELECT country, MAX(date) AS date FROM carbon_intensity_daily
                      WHERE date<=? GROUP BY country) latest
                 ON latest.country=c.country AND latest.date=c.date
             ORDER BY c.grams_per_kwh ASC`,
          )
          .all(untilDate)
      : this.database
          .prepare(
            `SELECT c.* FROM carbon_intensity_daily c
               JOIN (SELECT country, MAX(date) AS date FROM carbon_intensity_daily
                      GROUP BY country) latest
                 ON latest.country=c.country AND latest.date=c.date
             ORDER BY c.grams_per_kwh ASC`,
          )
          .all();
    return (rows as any[]).map((row) => this.rowToIntensity(row));
  }

  listIntensity(filter: { from?: string; to?: string; country?: string; limit?: number } = {}): CarbonIntensityRow[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.country) {
      clauses.push("country=?");
      params.push(filter.country);
    }
    if (filter.from) {
      clauses.push("date>=?");
      params.push(filter.from);
    }
    if (filter.to) {
      clauses.push("date<=?");
      params.push(filter.to);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(filter.limit ?? 5000, 20000));
    const rows = this.database
      .prepare(`SELECT * FROM carbon_intensity_daily ${where} ORDER BY date DESC, country ASC LIMIT ?`)
      .all(...params, limit);
    return (rows as any[]).map((row) => this.rowToIntensity(row));
  }

  upsertRuntimeEmission(row: RuntimeEmissionRow) {
    this.database
      .prepare(
        `INSERT INTO runtime_emissions_daily
           (account_id, date, country, basis, wh_per_thousand_tokens, energy_kwh, grams_per_kwh,
            co2_grams, tokens_total, tokens_generated, grams_per_million_tokens, computed_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(account_id, date) DO UPDATE SET
           country=excluded.country,
           basis=excluded.basis,
           wh_per_thousand_tokens=excluded.wh_per_thousand_tokens,
           energy_kwh=excluded.energy_kwh,
           grams_per_kwh=excluded.grams_per_kwh,
           co2_grams=excluded.co2_grams,
           tokens_total=excluded.tokens_total,
           tokens_generated=excluded.tokens_generated,
           grams_per_million_tokens=excluded.grams_per_million_tokens,
           computed_at=excluded.computed_at`,
      )
      .run(
        row.accountId,
        row.date,
        row.country,
        row.basis,
        row.whPerThousandTokens === null ? null : round(row.whPerThousandTokens, 4),
        round(row.energyKwh, 4),
        round(row.gramsPerKwh, 2),
        round(row.co2Grams, 2),
        Math.max(0, Math.round(row.tokensTotal)),
        Math.max(0, Math.round(row.tokensGenerated)),
        row.gramsPerMillionTokens === null ? null : round(row.gramsPerMillionTokens, 2),
        row.computedAt,
      );
  }

  listRuntimeEmissions(filter: { from?: string; to?: string; accountId?: string } = {}): RuntimeEmissionRow[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.accountId) {
      clauses.push("account_id=?");
      params.push(filter.accountId);
    }
    if (filter.from) {
      clauses.push("date>=?");
      params.push(filter.from);
    }
    if (filter.to) {
      clauses.push("date<=?");
      params.push(filter.to);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.database
      .prepare(`SELECT * FROM runtime_emissions_daily ${where} ORDER BY date ASC, account_id ASC`)
      .all(...params);
    return (rows as any[]).map((row) => ({
      accountId: row.account_id,
      date: row.date,
      country: row.country,
      basis: row.basis === "tokens" ? "tokens" : "daily-energy",
      whPerThousandTokens: row.wh_per_thousand_tokens ?? null,
      energyKwh: row.energy_kwh,
      gramsPerKwh: row.grams_per_kwh,
      co2Grams: row.co2_grams,
      tokensTotal: row.tokens_total,
      tokensGenerated: Number(row.tokens_generated) || 0,
      gramsPerMillionTokens: row.grams_per_million_tokens ?? null,
      computedAt: row.computed_at,
    }));
  }

  deleteRuntimeEmission(accountId: string, date: string) {
    this.database.prepare("DELETE FROM runtime_emissions_daily WHERE account_id=? AND date=?").run(accountId, date);
  }

  status(): CarbonStoreStatus {
    const countries = (this.database.prepare("SELECT COUNT(DISTINCT country) AS n FROM carbon_intensity_daily").get() as any).n;
    const span = this.database
      .prepare("SELECT COUNT(DISTINCT date) AS days, MIN(date) AS oldest, MAX(date) AS latest FROM carbon_intensity_daily")
      .get() as any;
    const runtimeRows = (this.database.prepare("SELECT COUNT(*) AS n FROM runtime_emissions_daily").get() as any).n;
    return {
      countries,
      days: span?.days ?? 0,
      oldestDate: span?.oldest ?? undefined,
      latestDate: span?.latest ?? undefined,
      runtimeRows,
    };
  }

  private rowToIntensity(row: any): CarbonIntensityRow {
    let mixMwh: Record<string, number> = {};
    try {
      const parsed = JSON.parse(row.mix_json);
      if (parsed && typeof parsed === "object") mixMwh = parsed as Record<string, number>;
    } catch {
      mixMwh = {};
    }
    return {
      country: row.country,
      date: row.date,
      gramsPerKwh: row.grams_per_kwh,
      mixMwh,
      generationMwh: row.generation_mwh,
      unclassifiedMwh: row.unclassified_mwh,
      intervalMinutes: row.interval_minutes,
      timezone: row.timezone ?? undefined,
      resolution: row.resolution ?? undefined,
      source: row.source,
      methodology: row.methodology,
      fetchedAt: row.fetched_at,
    };
  }
}
