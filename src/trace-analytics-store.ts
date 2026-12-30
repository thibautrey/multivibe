import Database from "better-sqlite3";
import { open, unlink, mkdir, chmod } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { setImmediate as yieldToQueries } from "node:timers/promises";
import {
  normalizeTrace, toStatsHistoryEntry, isHiddenTraceRoute, stripConversationBody,
  createEmptyBucket, addTraceToBucket, buildBucketTraceStats, MAX_BUCKET_SAMPLES,
  createUsageAggregate, addTraceToAggregate, finalizeAggregate,
  type TraceEntry, type TraceBucketAggregate, type UsageAggregate, ttftInputTokenBucket,
} from "./traces.js";
import { emptyUsage, addTrace, finalizeUsage, type MutableUsage } from "./project-usage.js";
import { aggregateSessionUsage, sessionTurnsFor, createTurn, addTraceToTurn } from "./session-usage.js";
import { sessionKeyOf } from "./session-identity.js";
import { aggregateModuleAnalytics, analyticsTraceRoots, validateModuleAnalytics, type ModuleAnalyticsDescriptor, type ModuleAnalyticsResult } from "./module-analytics.js";
import type { AnalyticsStatus } from "./trace-analytics-client.js";
import { MODEL_PRICING_VERSION, estimateCostUsd } from "./model-pricing.js";

// Fixed release migration, deliberately independent of future catalog versions.
export const MODELS_DEV_COST_BACKFILL = "models-dev-missing-costs-2026-10-25-v1";
/** One release migration; entering a new key dimension needs its own buckets. */
export const KEY_BUCKET_BACKFILL = "api-key-buckets-2026-11-16-v1";
/**
 * Additive hourly counters and bounded samples. The legacy `buckets` JSON blob
 * stays readable: while this gate is running, hours without a counters row are
 * still reported from the blob, so a large database never blocks on a rewrite.
 */
export const BUCKET_COLUMNS_BACKFILL = "bucket_columns_v1";
/**
 * Per-user hourly counters and samples. User-scoped stats measured 43 ms for a
 * 24 h window but 293 ms for 7 days on a production-size fixture, so they read
 * these tables once the resumable gate completes and fall back to raw entries
 * while it runs.
 */
export const USER_BUCKET_BACKFILL = "user-buckets-2026-11-30-v1";
type PricingBackfill = { state: "running" | "complete"; cursor: number; upper: number; updated: number; unpriced: number };
type KeyBucketBackfill = { state: "running" | "complete"; cursor: number; upper: number; scanned: number };
type BucketColumnsBackfill = { state: "running" | "complete"; cursor: number; upper: number; scanned: number; rebuilt: number };
type UserBucketBackfill = { state: "running" | "complete"; seeded: number; rebuilt: number };

/** Global, per API key, or per dashboard user; each dimension has its own tables. */
type BucketScope = "global" | "key" | "user";

/** Columnar counters mirror {@link TraceBucketAggregate} sums, without any sample array. */
type ColumnBucket = {
  at: number;
  /** Empty string is the global bucket; otherwise the API-key or user identity. */
  key: string;
  scope: BucketScope;
  bucket: TraceBucketAggregate;
  baseRequests: number;
  baseGroups: Map<string, { samples: number; ord?: number }>;
  /** First-seen ordinal per model; only the user dimension stores it. */
  modelOrds: Map<string, number>;
  /** Total traces in the bucket; only the user dimension aggregates `matched`. */
  traceCount: number;
};
type BucketTarget = ColumnBucket & { mode: "columns" | "legacy" };

/**
 * Hourly counter columns in insertion order. `max` keeps the account-selection
 * peak, `set` stores bookkeeping counts that are absolute rather than summed.
 */
const COUNTER_FIELDS: ReadonlyArray<readonly [string, "sum" | "max" | "set"]> = [
  ["requests", "sum"],
  ["upstream_attempts", "sum"],
  ["retried_requests", "sum"],
  ["recovered_requests", "sum"],
  ["requests_with_usage", "sum"],
  ["requests_with_cost", "sum"],
  ["unpriced_requests", "sum"],
  ["errors", "sum"],
  ["tokens_input", "sum"],
  ["tokens_input_cached", "sum"],
  ["tokens_cache_write", "sum"],
  ["tokens_output", "sum"],
  ["tokens_total", "sum"],
  ["cost_usd", "sum"],
  ["cost_usd_without_cache", "sum"],
  ["latency_ms_total", "sum"],
  ["inference_speed_total", "sum"],
  ["inference_speed_count", "sum"],
  ["latency_samples", "set"],
  ["account_attempts", "sum"],
  ["account_rotations", "sum"],
  ["account_max_near_limit", "max"],
  ["account_headroom_total", "sum"],
  ["account_headroom_samples", "sum"],
  ["account_reason_sticky", "sum"],
  ["account_reason_policy_preferred", "sum"],
  ["account_reason_quota_headroom", "sum"],
];
const MODEL_COUNTER_FIELDS = ["requests", "ok_count", "tokens_input", "tokens_input_cached", "tokens_output", "tokens_total", "cost_usd"] as const;
const TTFT_COUNTER_FIELDS: ReadonlyArray<readonly [string, "sum" | "set"]> = [
  ["samples", "sum"],
  ["ttft_samples", "set"],
  ["input_token_samples", "set"],
  ["cached_input_tokens", "sum"],
  ["total_input_tokens", "sum"],
];

function upsertStatement(table: string, columns: string[], conflict: string, updates: string[]): string {
  return `INSERT INTO ${table}(${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`
    + ` ON CONFLICT(${conflict}) DO UPDATE SET ${updates.join(", ")}`;
}
function counterUpsert(table: string, keyed: boolean, extra: string[] = []): string {
  const columns = [...(keyed ? ["key"] : []), "at", ...extra, ...COUNTER_FIELDS.map(([name]) => name)];
  const updates = [...extra.map(name => `${name} = excluded.${name}`), ...COUNTER_FIELDS.map(([name, mode]) =>
    mode === "max" ? `${name} = max(${name}, excluded.${name})`
      : mode === "set" ? `${name} = excluded.${name}`
        : `${name} = ${name} + excluded.${name}`)];
  return upsertStatement(table, columns, keyed ? "key,at" : "at", updates);
}
function modelUpsert(table: string, keyed: boolean): string {
  const columns = [...(keyed ? ["key"] : []), "at", "model", "provider", ...MODEL_COUNTER_FIELDS];
  return upsertStatement(table, columns, keyed ? "key,at,model,provider" : "at,model,provider",
    MODEL_COUNTER_FIELDS.map((name) => `${name} = ${name} + excluded.${name}`));
}
function ttftUpsert(table: string, keyed: boolean): string {
  const columns = [...(keyed ? ["key"] : []), "at", "provider", "model", "bucket", ...TTFT_COUNTER_FIELDS.map(([name]) => name)];
  const updates = TTFT_COUNTER_FIELDS.map(([name, mode]) =>
    mode === "set" ? `${name} = excluded.${name}` : `${name} = ${name} + excluded.${name}`);
  return upsertStatement(table, columns, keyed ? "key,at,provider,model,bucket" : "at,provider,model,bucket", updates);
}
/** Per-user groups also keep their first-seen ordinal so report ordering is stable. */
function userTtftUpsert(table: string): string {
  const columns = ["key", "at", "provider", "model", "bucket", "ord", ...TTFT_COUNTER_FIELDS.map(([name]) => name)];
  const updates = ["ord = min(ord, excluded.ord)", ...TTFT_COUNTER_FIELDS.map(([name, mode]) =>
    mode === "set" ? `${name} = excluded.${name}` : `${name} = ${name} + excluded.${name}`)];
  return upsertStatement(table, columns, "key,at,provider,model,bucket", updates);
}
/** User model rows keep their first-seen ordinal for the same reason. */
function userModelUpsert(table: string): string {
  const columns = ["key", "at", "model", "provider", "ord", ...MODEL_COUNTER_FIELDS];
  const updates = ["ord = min(ord, excluded.ord)", ...MODEL_COUNTER_FIELDS.map(name => `${name} = ${name} + excluded.${name}`)];
  return upsertStatement(table, columns, "key,at,model,provider", updates);
}

const HOUR = 3_600_000;
const MIN = -Number.MAX_SAFE_INTEGER;
const MAX = Number.MAX_SAFE_INTEGER;
const BATCH = 1000;
/** Default reporting horizon; `0`/`off` in the environment keeps history forever. */
const DEFAULT_RETENTION_DAYS = 90;
/** Retention deletes at most this many rows per small transaction. */
const RETENTION_BATCH = 2000;
/** One retention sweep per hour at most, on the existing sync cadence. */
const RETENTION_INTERVAL = HOUR;
/** Result TTL per action: dashboards may read a few seconds behind the journal. */
const CACHE_TTL_MS: Record<string, number> = { "module-analytics": 2000, stats: 3000, usage: 4000, sessions: 5000, turns: 1000, models: 60_000, "account-tokens": 5000 };
const CACHE_MAX_ENTRIES = 16;
const encode = (value: unknown) => JSON.stringify(value, (_key, item) => item instanceof Map ? { $map: [...item] } : item);
const decode = (value: string) => JSON.parse(value, (_key, item) => item && item.$map ? new Map(item.$map) : item);
type Filter = { sinceMs?: number; untilMs?: number; accountId?: string; route?: string; application?: string; projectId?: string; apiKeyId?: string; userId?: string };
/**
 * Filters understood by the `stats` report.
 *
 * `excludeCostAccountIds` is deliberately only on this type: the other reports
 * have no account dimension and would silently ignore it.
 */
type StatsFilter = Filter & { excludeCostAccountIds?: string[] };
type Rollup = { meta: TraceEntry; usage: UsageAggregate; project: MutableUsage; sessionAttempts: number };
function bounds(args: Filter) { return [Number.isFinite(args.sinceMs) ? args.sinceMs! : MIN, Number.isFinite(args.untilMs) ? args.untilMs! : MAX]; }
function visible(t: TraceEntry) { return !isHiddenTraceRoute(t.route) && t.traceKind !== "diagnostic"; }
function attempt(t: TraceEntry) { return !t.traceKind || t.traceKind === "upstream-attempt"; }
function matches(t: TraceEntry, f: Filter) { return (!f.accountId || t.accountId === f.accountId) && (!f.route || t.route === f.route) && (!f.application || t.application === f.application) && (!f.projectId || t.projectId === f.projectId) && (!f.apiKeyId || t.apiKeyId === f.apiKeyId) && (!f.userId || t.userId === f.userId); }
function mergeUsage(target: UsageAggregate, source: UsageAggregate) {
  for (const key of ["requests", "ok", "errors", "stream", "latencyMsTotal", "requestsWithUsage", "promptTokens", "completionTokens", "totalTokens"] as const) target[key] += source[key];
  for (const [key, value] of Object.entries(source.statusCounts)) target.statusCounts[key] = (target.statusCounts[key] ?? 0) + value;
  if (source.firstAt !== undefined) target.firstAt = Math.min(target.firstAt ?? MAX, source.firstAt);
  if (source.lastAt !== undefined) target.lastAt = Math.max(target.lastAt ?? MIN, source.lastAt);
}
function mergeProject(target: MutableUsage, source: MutableUsage) {
  for (const key of ["requests", "ok", "errors", "stream", "requestsWithUsage", "requestsWithCost", "unpricedRequests", "costUsd", "tokensInput", "tokensCachedInput", "tokensOutput", "tokensTotal", "latencyMsTotal"] as const) target[key] += source[key];
  for (const [key, value] of Object.entries(source.statusCounts)) target.statusCounts[key] = (target.statusCounts[key] ?? 0) + value;
  // Percentile samples are explicitly bounded, counters and monetary totals remain exact.
  target.latencies.push(...source.latencies);
  if (target.latencies.length > 1024) target.latencies = target.latencies.slice(-1024);
}

export class TraceAnalyticsStore {
  private db: Database.Database;
  private stopped = false;
  private closed = false;
  private scanning?: Promise<void>;
  private pricingBackfillEnabled = false;
  private repricing = false;
  private retyping = false;
  private keyBucketBackfill?: KeyBucketBackfill;
  private bucketColumnsBackfill?: BucketColumnsBackfill;
  private bucketColumnsComplete = false;
  private userBucketBackfill?: UserBucketBackfill;
  private userBucketsComplete = false;
  private generation = 0;
  private cache = new Map<string, { generation: number; expires: number; value: any }>();
  private lastPruneAt = 0;
  private appendPlan?: ReturnType<typeof TraceAnalyticsStore.appendPlan>;
  private columnPlan?: ReturnType<typeof TraceAnalyticsStore.columnPlan>;
  status: AnalyticsStatus = { ready: false, indexed: 0, pendingBytes: 0, invalidLines: 0 };
  constructor(private config: { dbPath: string; filePath: string; historyFilePath: string; externalWriter?: boolean; retentionMax: number }, private publish: (status: AnalyticsStatus) => void = () => {}) {
    this.db = new Database(config.dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.pragma("cache_size = -32768");
    // Session aggregates now sort their scope's session rows, not extracted
    // JSON; the remaining sorts are bounded by one session's turns or by the
    // recent-trace ring. SQLite still spills to disk when this exceeds cache_size.
    this.db.pragma("temp_store = MEMORY");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, at INTEGER NOT NULL, completed_at INTEGER NOT NULL, session_key TEXT, application TEXT, project_id TEXT, turn_id TEXT NOT NULL, kind TEXT, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS entries_at ON entries(at);
      CREATE INDEX IF NOT EXISTS entries_completed ON entries(completed_at);
      CREATE INDEX IF NOT EXISTS entries_at_session ON entries(at, session_key);
      CREATE INDEX IF NOT EXISTS entries_session_at ON entries(session_key, at, id);
      CREATE INDEX IF NOT EXISTS entries_turn_at ON entries(session_key,turn_id,at,id);
      CREATE INDEX IF NOT EXISTS entries_project_at ON entries(project_id, at);
      CREATE INDEX IF NOT EXISTS entries_application_at ON entries(application, at);
      CREATE TABLE IF NOT EXISTS buckets (at INTEGER PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS buckets_by_key (at INTEGER NOT NULL, key TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(at, key));
      CREATE TABLE IF NOT EXISTS usage_buckets (at INTEGER NOT NULL, key TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(at, key));
      CREATE TABLE IF NOT EXISTS recent (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS api_key_last_used (api_key TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS cursors (identity TEXT PRIMARY KEY, offset INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pricing_backfill_hours (at INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS entry_revisions (id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS entry_revisions_number ON entry_revisions(revision);
      CREATE TABLE IF NOT EXISTS stored_session_turns (scope TEXT, session_key TEXT, id TEXT, payload TEXT, at INTEGER, last_at INTEGER, input_tokens REAL, cached_input REAL, cache_write REAL, output_tokens REAL, total_tokens REAL, cost REAL, cost_without REAL, is_error INTEGER, model TEXT, provider TEXT, PRIMARY KEY(scope,session_key,id));
      CREATE INDEX IF NOT EXISTS stored_turns_at ON stored_session_turns(scope,session_key,at,id,input_tokens);
      CREATE INDEX IF NOT EXISTS stored_turns_input ON stored_session_turns(scope,session_key,input_tokens);
      CREATE INDEX IF NOT EXISTS stored_turns_output ON stored_session_turns(scope,session_key,output_tokens,input_tokens);
      CREATE INDEX IF NOT EXISTS stored_turns_model ON stored_session_turns(scope,session_key,model);
      CREATE TABLE IF NOT EXISTS session_turn_states (scope TEXT, session_key TEXT, revision INTEGER, until_ms INTEGER, meta TEXT, PRIMARY KEY(scope,session_key));
      CREATE TABLE IF NOT EXISTS session_dirty (key TEXT PRIMARY KEY, revision INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS session_dirty_revision ON session_dirty(revision);
      CREATE TABLE IF NOT EXISTS session_scopes (scope TEXT PRIMARY KEY, revision INTEGER, until_ms INTEGER, accessed INTEGER);
      CREATE TABLE IF NOT EXISTS session_reports (scope TEXT, key TEXT, payload TEXT, cost REAL, turns INTEGER, last_at INTEGER, PRIMARY KEY(scope,key));
      CREATE INDEX IF NOT EXISTS session_reports_page ON session_reports(scope,cost DESC,turns DESC,last_at DESC,key);
      CREATE TABLE IF NOT EXISTS bucket_counters (
        at INTEGER PRIMARY KEY,
        requests INTEGER NOT NULL DEFAULT 0,
        upstream_attempts INTEGER NOT NULL DEFAULT 0,
        retried_requests INTEGER NOT NULL DEFAULT 0,
        recovered_requests INTEGER NOT NULL DEFAULT 0,
        requests_with_usage INTEGER NOT NULL DEFAULT 0,
        requests_with_cost INTEGER NOT NULL DEFAULT 0,
        unpriced_requests INTEGER NOT NULL DEFAULT 0,
        errors INTEGER NOT NULL DEFAULT 0,
        tokens_input REAL NOT NULL DEFAULT 0,
        tokens_input_cached REAL NOT NULL DEFAULT 0,
        tokens_cache_write REAL NOT NULL DEFAULT 0,
        tokens_output REAL NOT NULL DEFAULT 0,
        tokens_total REAL NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        cost_usd_without_cache REAL NOT NULL DEFAULT 0,
        latency_ms_total REAL NOT NULL DEFAULT 0,
        inference_speed_total REAL NOT NULL DEFAULT 0,
        inference_speed_count INTEGER NOT NULL DEFAULT 0,
        latency_samples INTEGER NOT NULL DEFAULT 0,
        account_attempts INTEGER NOT NULL DEFAULT 0,
        account_rotations INTEGER NOT NULL DEFAULT 0,
        account_max_near_limit INTEGER NOT NULL DEFAULT 0,
        account_headroom_total REAL NOT NULL DEFAULT 0,
        account_headroom_samples INTEGER NOT NULL DEFAULT 0,
        account_reason_sticky INTEGER NOT NULL DEFAULT 0,
        account_reason_policy_preferred INTEGER NOT NULL DEFAULT 0,
        account_reason_quota_headroom INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS bucket_model_counters (
        at INTEGER NOT NULL, model TEXT NOT NULL, provider TEXT NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0, ok_count INTEGER NOT NULL DEFAULT 0,
        tokens_input REAL NOT NULL DEFAULT 0, tokens_input_cached REAL NOT NULL DEFAULT 0,
        tokens_output REAL NOT NULL DEFAULT 0, tokens_total REAL NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        PRIMARY KEY(at, model, provider)
      );
      CREATE TABLE IF NOT EXISTS bucket_ttft_counters (
        at INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, bucket TEXT NOT NULL,
        samples INTEGER NOT NULL DEFAULT 0, ttft_samples INTEGER NOT NULL DEFAULT 0,
        input_token_samples INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens REAL NOT NULL DEFAULT 0, total_input_tokens REAL NOT NULL DEFAULT 0,
        PRIMARY KEY(at, provider, model, bucket)
      );
      CREATE TABLE IF NOT EXISTS bucket_samples (
        at INTEGER NOT NULL, kind TEXT NOT NULL, model TEXT NOT NULL, provider TEXT NOT NULL,
        bucket TEXT NOT NULL, seq INTEGER NOT NULL, value REAL NOT NULL,
        PRIMARY KEY(at, kind, model, provider, bucket, seq)
      );
      CREATE TABLE IF NOT EXISTS bucket_key_counters (
        key TEXT NOT NULL, at INTEGER NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0,
        upstream_attempts INTEGER NOT NULL DEFAULT 0,
        retried_requests INTEGER NOT NULL DEFAULT 0,
        recovered_requests INTEGER NOT NULL DEFAULT 0,
        requests_with_usage INTEGER NOT NULL DEFAULT 0,
        requests_with_cost INTEGER NOT NULL DEFAULT 0,
        unpriced_requests INTEGER NOT NULL DEFAULT 0,
        errors INTEGER NOT NULL DEFAULT 0,
        tokens_input REAL NOT NULL DEFAULT 0,
        tokens_input_cached REAL NOT NULL DEFAULT 0,
        tokens_cache_write REAL NOT NULL DEFAULT 0,
        tokens_output REAL NOT NULL DEFAULT 0,
        tokens_total REAL NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        cost_usd_without_cache REAL NOT NULL DEFAULT 0,
        latency_ms_total REAL NOT NULL DEFAULT 0,
        inference_speed_total REAL NOT NULL DEFAULT 0,
        inference_speed_count INTEGER NOT NULL DEFAULT 0,
        latency_samples INTEGER NOT NULL DEFAULT 0,
        account_attempts INTEGER NOT NULL DEFAULT 0,
        account_rotations INTEGER NOT NULL DEFAULT 0,
        account_max_near_limit INTEGER NOT NULL DEFAULT 0,
        account_headroom_total REAL NOT NULL DEFAULT 0,
        account_headroom_samples INTEGER NOT NULL DEFAULT 0,
        account_reason_sticky INTEGER NOT NULL DEFAULT 0,
        account_reason_policy_preferred INTEGER NOT NULL DEFAULT 0,
        account_reason_quota_headroom INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(key, at)
      );
      CREATE TABLE IF NOT EXISTS bucket_key_model_counters (
        key TEXT NOT NULL, at INTEGER NOT NULL, model TEXT NOT NULL, provider TEXT NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0, ok_count INTEGER NOT NULL DEFAULT 0,
        tokens_input REAL NOT NULL DEFAULT 0, tokens_input_cached REAL NOT NULL DEFAULT 0,
        tokens_output REAL NOT NULL DEFAULT 0, tokens_total REAL NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        PRIMARY KEY(key, at, model, provider)
      );
      CREATE TABLE IF NOT EXISTS bucket_key_ttft_counters (
        key TEXT NOT NULL, at INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, bucket TEXT NOT NULL,
        samples INTEGER NOT NULL DEFAULT 0, ttft_samples INTEGER NOT NULL DEFAULT 0,
        input_token_samples INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens REAL NOT NULL DEFAULT 0, total_input_tokens REAL NOT NULL DEFAULT 0,
        PRIMARY KEY(key, at, provider, model, bucket)
      );
      CREATE TABLE IF NOT EXISTS bucket_key_samples (
        key TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, model TEXT NOT NULL,
        provider TEXT NOT NULL, bucket TEXT NOT NULL, seq INTEGER NOT NULL, value REAL NOT NULL,
        PRIMARY KEY(key, at, kind, model, provider, bucket, seq)
      );
      CREATE INDEX IF NOT EXISTS bucket_key_counters_at ON bucket_key_counters(at);
      CREATE INDEX IF NOT EXISTS bucket_key_model_counters_at ON bucket_key_model_counters(at);
      CREATE INDEX IF NOT EXISTS bucket_key_ttft_counters_at ON bucket_key_ttft_counters(at);
      CREATE INDEX IF NOT EXISTS bucket_key_samples_at ON bucket_key_samples(at);
      CREATE TABLE IF NOT EXISTS bucket_user_counters (
        key TEXT NOT NULL, at INTEGER NOT NULL,
        traces INTEGER NOT NULL DEFAULT 0,
        requests INTEGER NOT NULL DEFAULT 0,
        upstream_attempts INTEGER NOT NULL DEFAULT 0,
        retried_requests INTEGER NOT NULL DEFAULT 0,
        recovered_requests INTEGER NOT NULL DEFAULT 0,
        requests_with_usage INTEGER NOT NULL DEFAULT 0,
        requests_with_cost INTEGER NOT NULL DEFAULT 0,
        unpriced_requests INTEGER NOT NULL DEFAULT 0,
        errors INTEGER NOT NULL DEFAULT 0,
        tokens_input REAL NOT NULL DEFAULT 0,
        tokens_input_cached REAL NOT NULL DEFAULT 0,
        tokens_cache_write REAL NOT NULL DEFAULT 0,
        tokens_output REAL NOT NULL DEFAULT 0,
        tokens_total REAL NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        cost_usd_without_cache REAL NOT NULL DEFAULT 0,
        latency_ms_total REAL NOT NULL DEFAULT 0,
        inference_speed_total REAL NOT NULL DEFAULT 0,
        inference_speed_count INTEGER NOT NULL DEFAULT 0,
        latency_samples INTEGER NOT NULL DEFAULT 0,
        account_attempts INTEGER NOT NULL DEFAULT 0,
        account_rotations INTEGER NOT NULL DEFAULT 0,
        account_max_near_limit INTEGER NOT NULL DEFAULT 0,
        account_headroom_total REAL NOT NULL DEFAULT 0,
        account_headroom_samples INTEGER NOT NULL DEFAULT 0,
        account_reason_sticky INTEGER NOT NULL DEFAULT 0,
        account_reason_policy_preferred INTEGER NOT NULL DEFAULT 0,
        account_reason_quota_headroom INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(key, at)
      );
      CREATE TABLE IF NOT EXISTS bucket_user_model_counters (
        key TEXT NOT NULL, at INTEGER NOT NULL, model TEXT NOT NULL, provider TEXT NOT NULL,
        ord INTEGER NOT NULL DEFAULT 0,
        requests INTEGER NOT NULL DEFAULT 0, ok_count INTEGER NOT NULL DEFAULT 0,
        tokens_input REAL NOT NULL DEFAULT 0, tokens_input_cached REAL NOT NULL DEFAULT 0,
        tokens_output REAL NOT NULL DEFAULT 0, tokens_total REAL NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        PRIMARY KEY(key, at, model, provider)
      );
      CREATE TABLE IF NOT EXISTS bucket_user_ttft_counters (
        key TEXT NOT NULL, at INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, bucket TEXT NOT NULL,
        ord INTEGER NOT NULL DEFAULT 0,
        samples INTEGER NOT NULL DEFAULT 0, ttft_samples INTEGER NOT NULL DEFAULT 0,
        input_token_samples INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens REAL NOT NULL DEFAULT 0, total_input_tokens REAL NOT NULL DEFAULT 0,
        PRIMARY KEY(key, at, provider, model, bucket)
      );
      CREATE TABLE IF NOT EXISTS bucket_user_samples (
        key TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, model TEXT NOT NULL,
        provider TEXT NOT NULL, bucket TEXT NOT NULL, seq INTEGER NOT NULL, value REAL NOT NULL,
        PRIMARY KEY(key, at, kind, model, provider, bucket, seq)
      );
      CREATE INDEX IF NOT EXISTS bucket_user_counters_at ON bucket_user_counters(at);
      CREATE INDEX IF NOT EXISTS bucket_user_model_counters_at ON bucket_user_model_counters(at);
      CREATE INDEX IF NOT EXISTS bucket_user_ttft_counters_at ON bucket_user_ttft_counters(at);
      CREATE INDEX IF NOT EXISTS bucket_user_samples_at ON bucket_user_samples(at);
      CREATE TABLE IF NOT EXISTS bucket_user_backfill_hours (at INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS bucket_backfill_hours (at INTEGER PRIMARY KEY);
    `);
    // Additive migration: existing databases gain the API-key column and index.
    const entryColumns = new Set((this.db.prepare("PRAGMA table_info(entries)").all() as any[]).map(row => String(row.name)));
    if (!entryColumns.has("api_key")) this.db.exec("ALTER TABLE entries ADD COLUMN api_key TEXT");
    this.db.exec("CREATE INDEX IF NOT EXISTS entries_api_key_at ON entries(api_key, at)");
    // Dashboard users are an additive dimension too; older rows simply have no owner.
    if (!entryColumns.has("user_id")) this.db.exec("ALTER TABLE entries ADD COLUMN user_id TEXT");
    this.db.exec("CREATE INDEX IF NOT EXISTS entries_user_at ON entries(user_id, at)");
    // The anonymous and community reports filter on completed_at, not at.
    this.db.exec("CREATE INDEX IF NOT EXISTS entries_user_completed ON entries(user_id, completed_at)");
    // Session scope reports aggregate these values directly instead of
    // json_extract()ing every payload; older databases gain the columns in
    // place. A report written before the upgrade is a pure cache, so dropping
    // the scope stamps forces the next session report to repopulate them.
    const reportColumns = new Set((this.db.prepare("PRAGMA table_info(session_reports)").all() as any[]).map(row => String(row.name)));
    // One transaction: a crash either adds every column and invalidates the
    // cached reports, or leaves the previous schema untouched.
    this.db.transaction(() => {
      let added = false;
      for (const [name, type] of [
        ["input_tokens", "REAL"], ["cached_input_tokens", "REAL"], ["output_tokens", "REAL"],
        ["cache_hit_turns", "INTEGER"], ["cache_write_tokens", "REAL"], ["cache_savings_usd", "REAL"],
        ["initial_input_tokens", "REAL"], ["initial_input_token_bucket", "TEXT"],
      ] as const) {
        if (reportColumns.has(name)) continue;
        this.db.exec(`ALTER TABLE session_reports ADD COLUMN ${name} ${type}`);
        added = true;
      }
      if (added) this.db.exec("DELETE FROM session_scopes");
    })();
    this.status.indexed = Number((this.db.prepare("SELECT value FROM metadata WHERE key='count'").get() as any)?.value ?? 0);
    this.status.ready = !!this.db.prepare("SELECT 1 FROM metadata WHERE key='history_imported'").get();
    const keyBackfillRow = this.db.prepare("SELECT value FROM metadata WHERE key=?").get(KEY_BUCKET_BACKFILL) as { value: string } | undefined;
    this.keyBucketBackfill = keyBackfillRow
      ? (JSON.parse(keyBackfillRow.value) as KeyBucketBackfill)
      : { state: "running", cursor: 0, upper: Number((this.db.prepare("SELECT MAX(rowid) AS id FROM entries").get() as any).id ?? 0), scanned: 0 };
    this.status.keyBucketBackfill = { version: KEY_BUCKET_BACKFILL, ...this.keyBucketBackfill };
    const columnsBackfillRow = this.db.prepare("SELECT value FROM metadata WHERE key=?").get(BUCKET_COLUMNS_BACKFILL) as { value: string } | undefined;
    this.bucketColumnsBackfill = columnsBackfillRow
      ? (JSON.parse(columnsBackfillRow.value) as BucketColumnsBackfill)
      : { state: "running", cursor: 0, upper: Number((this.db.prepare("SELECT MAX(rowid) AS id FROM entries").get() as any).id ?? 0), scanned: 0, rebuilt: 0 };
    this.bucketColumnsComplete = this.bucketColumnsBackfill.state === "complete";
    this.status.bucketColumnsBackfill = { version: BUCKET_COLUMNS_BACKFILL, ...this.bucketColumnsBackfill };
    const userBackfillRow = this.db.prepare("SELECT value FROM metadata WHERE key=?").get(USER_BUCKET_BACKFILL) as { value: string } | undefined;
    this.userBucketBackfill = userBackfillRow
      ? (JSON.parse(userBackfillRow.value) as UserBucketBackfill)
      : { state: "running", seeded: 0, rebuilt: 0 };
    this.userBucketsComplete = this.userBucketBackfill.state === "complete";
    // The paged trace list must mirror the hidden-route filter applied by callers.
    this.db.function("mv_hidden_route", { deterministic: true }, (route: unknown) =>
      isHiddenTraceRoute(typeof route === "string" ? route : String(route ?? "")) ? 1 : 0);
  }

  static async open(config: ConstructorParameters<typeof TraceAnalyticsStore>[0], publish?: (status: AnalyticsStatus) => void) {
    await mkdir(path.dirname(config.dbPath), { recursive: true });
    // Set permissions before SQLite creates WAL/SHM; they inherit the database mode.
    const handle = await open(config.dbPath, "a", 0o600);
    await handle.close();
    await chmod(config.dbPath, 0o600);
    const store = new TraceAnalyticsStore(config, publish);
    for (const suffix of ["-wal", "-shm"]) {
      await chmod(config.dbPath + suffix, 0o600).catch(error => { if (error.code !== "ENOENT") throw error; });
    }
    return store;
  }

  private saveMeta(key: string, value: string) { this.db.prepare("INSERT OR REPLACE INTO metadata VALUES (?,?)").run(key, value); }
  private emit() { this.publish({ ...this.status }); }

  enablePricingBackfill() { this.pricingBackfillEnabled = true; }

  private priceMissing(t: TraceEntry): TraceEntry {
    // An explicit zero is a recorded cost, including local/free executions.
    if (typeof t.costUsd === "number" && Number.isFinite(t.costUsd)) return t;
    if (t.usageStatus !== "measured" || t.lifecycleState === "started") return t;
    const cost = estimateCostUsd(t.resolvedModel ?? t.model, t.tokensInput ?? 0, t.tokensOutput ?? 0,
      t.tokensInputCached ?? 0, t.tokensInputCacheWrite ?? 0,
      t.startedAt ?? t.completedAt ?? t.at);
    return cost === undefined ? t : { ...t, costUsd: cost, costStatus: "estimated", pricingVersion: MODEL_PRICING_VERSION };
  }

  private rebuildHour(at: number) {
    const bucket = createEmptyBucket(at);
    const rollups = new Map<string, Rollup>();
    for (const t of this.range({ sinceMs: at, untilMs: at + HOUR - 1 })) {
      addTraceToBucket(bucket, t);
      if (!attempt(t)) continue;
      const key = JSON.stringify([t.accountId, t.route, t.application, t.apiKeyId, t.projectId, t.model]);
      let rollup = rollups.get(key);
      if (!rollup) {
        rollup = { meta: { accountId: t.accountId, route: t.route, application: t.application, apiKeyId: t.apiKeyId,
          apiKeyPreview: t.apiKeyPreview, userId: t.userId, projectId: t.projectId,
          projectName: t.projectName, projectRemote: t.projectRemote, model: t.model } as TraceEntry,
          usage: createUsageAggregate(), project: emptyUsage(), sessionAttempts: 0 };
        rollups.set(key, rollup);
      }
      if (sessionKeyOf(t)) rollup.sessionAttempts++;
      addTraceToAggregate(rollup.usage, t);
      addTrace(rollup.project, t);
    }
    this.db.prepare("INSERT OR REPLACE INTO buckets VALUES (?,?)").run(at, encode(bucket));
    this.db.prepare("DELETE FROM usage_buckets WHERE at=?").run(at);
    this.db.prepare("DELETE FROM buckets_by_key WHERE at=?").run(at);
    const perKey = new Map<string, TraceBucketAggregate>();
    for (const t of this.range({ sinceMs: at, untilMs: at + HOUR - 1 })) {
      const key = t.apiKeyId ?? "unattributed";
      const value = perKey.get(key) ?? createEmptyBucket(at);
      addTraceToBucket(value, t);
      perKey.set(key, value);
    }
    const insertKey = this.db.prepare("INSERT OR REPLACE INTO buckets_by_key VALUES (?,?,?)");
    for (const [key, value] of perKey) insertKey.run(at, key, encode(value));
    const insert = this.db.prepare("INSERT INTO usage_buckets VALUES (?,?,?)");
    for (const [key, rollup] of rollups) insert.run(at, key, JSON.stringify(rollup));
    // Pricing changes monetary sums, so the columnar counters must be rebuilt too.
    this.rebuildHourColumns(at);
    this.rebuildUserHourColumns(at);
  }

  private async backfillMissingCosts() {
    if (!this.pricingBackfillEnabled) return;
    const row = this.db.prepare("SELECT value FROM metadata WHERE key=?").get(MODELS_DEV_COST_BACKFILL) as { value: string } | undefined;
    let progress: PricingBackfill = row ? JSON.parse(row.value) : {
      state: "running", cursor: 0, upper: Number((this.db.prepare("SELECT MAX(rowid) AS id FROM entries").get() as any).id ?? 0), updated: 0, unpriced: 0,
    };
    this.status.pricingBackfill = { version: MODELS_DEV_COST_BACKFILL, ...progress };
    if (progress.state === "complete") return;
    this.repricing = true;
    this.status.ready = false; this.emit();
    try {
      this.saveMeta(MODELS_DEV_COST_BACKFILL, JSON.stringify(progress));
      // Keyset batches and committed progress allow a crash/restart to resume,
      // without rescanning or rewriting already priced rows or the Rust journal.
      const select = this.db.prepare("SELECT rowid AS cursor, id, at, payload FROM entries WHERE rowid>? AND rowid<=? AND (json_type(payload,'$.costUsd') IS NULL OR json_type(payload,'$.costUsd')='null') ORDER BY rowid LIMIT ?");
      const update = this.db.prepare("UPDATE entries SET payload=? WHERE id=?");
      while (!this.stopped) {
        const rows = select.all(progress.cursor, progress.upper, BATCH) as Array<{ cursor: number; id: string; at: number; payload: string }>;
        if (!rows.length) break;
        const next = { ...progress };
        this.db.transaction(() => {
          for (const row of rows) {
            const raw = JSON.parse(row.payload) as TraceEntry;
            const normalized = normalizeTrace(raw);
            // normalizeTrace may recover legacy token fields; retain the raw cost
            // absence so pricingVersion and costStatus are corrected together.
            const priced = normalized ? this.priceMissing({ ...normalized, costUsd: raw.costUsd }) : raw;
            if (typeof priced.costUsd === "number" && Number.isFinite(priced.costUsd)) {
              update.run(JSON.stringify(priced), row.id);
              this.db.prepare("INSERT OR IGNORE INTO pricing_backfill_hours VALUES (?)").run(Math.floor(row.at / HOUR) * HOUR);
              next.updated++;
            } else {
              // Freeze this migration's unknown-price result too: future report
              // rebuilds must not silently start repricing the old request.
              if (normalized?.usageStatus === "measured") {
                update.run(JSON.stringify({ ...normalized, costUsd: undefined, costStatus: "unpriced", pricingVersion: MODEL_PRICING_VERSION }), row.id);
                this.db.prepare("INSERT OR IGNORE INTO pricing_backfill_hours VALUES (?)").run(Math.floor(row.at / HOUR) * HOUR);
              }
              next.unpriced++;
            }
            next.cursor = row.cursor;
          }
          this.saveMeta(MODELS_DEV_COST_BACKFILL, JSON.stringify(next));
        })();
        progress = next;
        this.status.pricingBackfill = { version: MODELS_DEV_COST_BACKFILL, ...progress }; this.emit();
        await yieldToQueries();
      }
      if (this.stopped) return;
      while (!this.stopped) {
        const hour = this.db.prepare("SELECT at FROM pricing_backfill_hours ORDER BY at LIMIT 1").get() as { at: number } | undefined;
        if (!hour) break;
        this.db.transaction(() => {
          this.rebuildHour(hour.at);
          this.db.prepare("DELETE FROM pricing_backfill_hours WHERE at=?").run(hour.at);
        })();
        await yieldToQueries();
      }
      if (this.stopped) return;
      this.db.transaction(() => {
        for (const row of this.db.prepare("SELECT id,payload FROM recent").all() as Array<{ id: string; payload: string }>) {
          const raw = JSON.parse(row.payload);
          const normalized = normalizeTrace(raw);
          const indexed = this.db.prepare("SELECT payload FROM entries WHERE id=?").get(row.id) as { payload: string } | undefined;
          const saved = indexed ? JSON.parse(indexed.payload) : undefined;
          const priced = saved ? { ...raw, costUsd: saved.costUsd, costStatus: saved.costStatus, pricingVersion: saved.pricingVersion }
            : normalized ? this.priceMissing({ ...normalized, costUsd: raw.costUsd }) : raw;
          this.db.prepare("UPDATE recent SET payload=? WHERE id=?").run(JSON.stringify(priced), row.id);
        }
        // Session reports/turns contain monetary totals; rebuild them lazily from
        // the corrected entries instead of retaining stale materialized costs.
        this.db.exec("DELETE FROM stored_session_turns; DELETE FROM session_turn_states; DELETE FROM session_scopes; DELETE FROM session_reports;");
        progress.state = "complete";
        this.saveMeta(MODELS_DEV_COST_BACKFILL, JSON.stringify(progress));
      })();
      this.status.pricingBackfill = { version: MODELS_DEV_COST_BACKFILL, ...progress };
      this.generation++; this.cache.clear();
    } finally { this.repricing = false; }
  }

  /**
   * Backfill the per-key hourly buckets once for history indexed before
   * MULTIVIBE-270. Keyset batches over `entries` make it resumable after a
   * restart and idempotent; progress is durable in `metadata`.
   */
  private async backfillKeyBuckets() {
    const progress = this.keyBucketBackfill;
    if (!progress || progress.state === "complete") return;
    // Reports must not mix pre- and post-backfill key aggregates in one window.
    this.retyping = true;
    this.status.ready = false;
    this.emit();
    const select = this.db.prepare("SELECT rowid AS cursor, at, payload FROM entries WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT ?");
    const insertKey = this.db.prepare("INSERT OR REPLACE INTO buckets_by_key VALUES (?,?,?)");
    const getKey = this.db.prepare("SELECT payload FROM buckets_by_key WHERE at=? AND key=?");
    while (!this.stopped) {
      const rows = select.all(progress.cursor, progress.upper, BATCH) as Array<{ cursor: number; at: number; payload: string }>;
      if (!rows.length) break;
      const next = { ...progress };
      const pending = new Map<string, { at: number; key: string; value: TraceBucketAggregate }>();
      this.db.transaction(() => {
        for (const row of rows) {
          const t = JSON.parse(row.payload) as TraceEntry;
          const hour = Math.floor(t.at / HOUR) * HOUR;
          const key = t.apiKeyId ?? "unattributed";
          const combined = `${hour}:${key}`;
          let bucket = pending.get(combined);
          if (!bucket) {
            const existing = getKey.get(hour, key) as any;
            bucket = { at: hour, key, value: existing ? decode(existing.payload) : createEmptyBucket(hour) };
            pending.set(combined, bucket);
          }
          addTraceToBucket(bucket.value, t);
          next.cursor = row.cursor;
          next.scanned++;
        }
        for (const entry of pending.values()) insertKey.run(entry.at, entry.key, encode(entry.value));
        this.saveMeta(KEY_BUCKET_BACKFILL, JSON.stringify(next));
      })();
      Object.assign(progress, next);
      this.status.keyBucketBackfill = { version: KEY_BUCKET_BACKFILL, ...progress };
      this.emit();
      await yieldToQueries();
    }
    if (this.stopped) return;
    progress.state = "complete";
    this.saveMeta(KEY_BUCKET_BACKFILL, JSON.stringify(progress));
    this.status.keyBucketBackfill = { version: KEY_BUCKET_BACKFILL, ...progress };
    this.generation++; this.cache.clear();
    this.retyping = false;
    this.status.ready = true;
    this.emit();
  }

  /**
   * Rebuild hourly counters and bounded samples from `entries` once, so the
   * legacy JSON blob is never rewritten at runtime. Work is queued and resumed
   * through `metadata` + `bucket_backfill_hours`; hours already rebuilt are
   * removed from the queue, and reads keep using the blob for the rest.
   */
  private async backfillBucketColumns() {
    const progress = this.bucketColumnsBackfill;
    if (!progress) return;
    if (progress.state === "complete") { this.bucketColumnsComplete = true; return; }
    this.bucketColumnsComplete = false;
    this.status.bucketColumnsBackfill = { version: BUCKET_COLUMNS_BACKFILL, ...progress };
    this.emit();
    this.saveMeta(BUCKET_COLUMNS_BACKFILL, JSON.stringify(progress));
    const scan = this.db.prepare("SELECT rowid AS cursor, at FROM entries WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT ?");
    const queue = this.db.prepare("INSERT OR IGNORE INTO bucket_backfill_hours(at) VALUES (?)");
    while (!this.stopped) {
      const rows = scan.all(progress.cursor, progress.upper, BATCH) as Array<{ cursor: number; at: number }>;
      if (!rows.length) break;
      const next = { ...progress };
      this.db.transaction(() => {
        for (const row of rows) { queue.run(Math.floor(row.at / HOUR) * HOUR); next.cursor = row.cursor; next.scanned++; }
        this.saveMeta(BUCKET_COLUMNS_BACKFILL, JSON.stringify(next));
      })();
      Object.assign(progress, next);
      this.status.bucketColumnsBackfill = { version: BUCKET_COLUMNS_BACKFILL, ...progress };
      this.emit();
      await yieldToQueries();
    }
    if (this.stopped) return;
    const peek = this.db.prepare("SELECT at FROM bucket_backfill_hours ORDER BY at LIMIT 8");
    const drop = this.db.prepare("DELETE FROM bucket_backfill_hours WHERE at=?");
    while (!this.stopped) {
      const hours = peek.all() as Array<{ at: number }>;
      if (!hours.length) break;
      const next = { ...progress };
      // Rebuilding one hour reads that hour's entries once and replaces its
      // counters atomically, so a crash leaves either the old or the new hour.
      this.db.transaction(() => {
        for (const row of hours) { this.rebuildHourColumns(row.at); drop.run(row.at); next.rebuilt++; }
        this.saveMeta(BUCKET_COLUMNS_BACKFILL, JSON.stringify(next));
      })();
      Object.assign(progress, next);
      this.status.bucketColumnsBackfill = { version: BUCKET_COLUMNS_BACKFILL, ...progress };
      this.emit();
      await yieldToQueries();
    }
    if (this.stopped) return;
    // Appends made while the gate was running only wrote the legacy blob for
    // hours the scan had not reached; rebuild those before completing.
    const missing = this.db.prepare("SELECT DISTINCT (e.at / 3600000) * 3600000 AS at FROM entries e WHERE e.rowid > ? AND NOT EXISTS (SELECT 1 FROM bucket_counters c WHERE c.at = (e.at / 3600000) * 3600000) LIMIT 8");
    while (!this.stopped) {
      const hours = missing.all(progress.upper) as Array<{ at: number }>;
      if (!hours.length) break;
      const next = { ...progress };
      this.db.transaction(() => {
        for (const row of hours) { this.rebuildHourColumns(row.at); next.rebuilt++; }
        this.saveMeta(BUCKET_COLUMNS_BACKFILL, JSON.stringify(next));
      })();
      Object.assign(progress, next);
      this.status.bucketColumnsBackfill = { version: BUCKET_COLUMNS_BACKFILL, ...progress };
      this.emit();
      await yieldToQueries();
    }
    if (this.stopped) return;
    // No yield between this final check and the gate write: no append interleaves.
    for (const row of missing.all(progress.upper) as Array<{ at: number }>) this.db.transaction(() => this.rebuildHourColumns(row.at))();
    progress.state = "complete";
    this.saveMeta(BUCKET_COLUMNS_BACKFILL, JSON.stringify(progress));
    this.bucketColumnsComplete = true;
    this.status.bucketColumnsBackfill = { version: BUCKET_COLUMNS_BACKFILL, ...progress };
    this.generation++; this.cache.clear();
    this.emit();
  }

  /**
   * Build the per-user hourly rollups once. The hour list comes from the
   * completed global counters, so no second scan of rowids is needed; each
   * queued hour is rebuilt and removed in one transaction, which makes the
   * gate resumable after a restart. Live appends keep writing user rows, so an
   * hour that was already rebuilt and later receives a late entry stays exact.
   */
  private async backfillUserBuckets() {
    const progress = this.userBucketBackfill;
    if (!progress || progress.state === "complete") { this.userBucketsComplete = true; return; }
    this.userBucketsComplete = false;
    if (!progress.seeded) {
      this.db.prepare("INSERT OR IGNORE INTO bucket_user_backfill_hours(at) SELECT at FROM bucket_counters").run();
      progress.seeded = 1;
      this.saveMeta(USER_BUCKET_BACKFILL, JSON.stringify(progress));
    }
    const peek = this.db.prepare("SELECT at FROM bucket_user_backfill_hours ORDER BY at LIMIT 4");
    const drop = this.db.prepare("DELETE FROM bucket_user_backfill_hours WHERE at=?");
    while (!this.stopped) {
      const hours = peek.all() as Array<{ at: number }>;
      if (!hours.length) break;
      const next = { ...progress };
      this.db.transaction(() => {
        for (const row of hours) { this.rebuildUserHourColumns(row.at); drop.run(row.at); next.rebuilt++; }
        this.saveMeta(USER_BUCKET_BACKFILL, JSON.stringify(next));
      })();
      Object.assign(progress, next);
      await yieldToQueries();
    }
    if (this.stopped) return;
    // New hours created after the seed were written by append itself, so the
    // seeded hour list is the whole backfill; no second sweep can re-add work.
    progress.state = "complete";
    this.saveMeta(USER_BUCKET_BACKFILL, JSON.stringify(progress));
    this.userBucketsComplete = true;
    this.generation++; this.cache.clear();
    this.emit();
  }

  /**
   * Every statement an append batch needs, prepared once per store instance:
   * the old code re-prepared most of them and one of them per trace.
   */
  private static appendPlan(db: Database.Database) {
    return {
      insert: db.prepare("INSERT OR IGNORE INTO entries VALUES (?,?,?,?,?,?,?,?,?,?,?)"),
      getEntry: db.prepare("SELECT payload FROM entries WHERE id=?"),
      deleteRecent: db.prepare("DELETE FROM recent WHERE id=?"),
      insertRecent: db.prepare("INSERT INTO recent(id,payload) VALUES (?,?)"),
      getBucket: db.prepare("SELECT payload FROM buckets WHERE at=?"),
      putBucket: db.prepare("INSERT OR REPLACE INTO buckets VALUES (?,?)"),
      getKeyBucket: db.prepare("SELECT payload FROM buckets_by_key WHERE at=? AND key=?"),
      putKeyBucket: db.prepare("INSERT OR REPLACE INTO buckets_by_key VALUES (?,?,?)"),
      getRollup: db.prepare("SELECT payload FROM usage_buckets WHERE at=? AND key=?"),
      putRollup: db.prepare("INSERT OR REPLACE INTO usage_buckets VALUES (?,?,?)"),
      touchKey: db.prepare("INSERT INTO api_key_last_used(api_key, at) VALUES (?,?) ON CONFLICT(api_key) DO UPDATE SET at = max(at, excluded.at)"),
      markRevision: db.prepare("INSERT INTO entry_revisions VALUES (?,?)"),
      markSessionDirty: db.prepare("INSERT OR REPLACE INTO session_dirty VALUES (?,?)"),
      trimRecent: db.prepare("DELETE FROM recent WHERE seq < COALESCE((SELECT seq FROM recent ORDER BY seq DESC LIMIT 1 OFFSET ?),0)"),
      putCursor: db.prepare("INSERT OR REPLACE INTO cursors VALUES (?,?)"),
      putMeta: db.prepare("INSERT OR REPLACE INTO metadata VALUES (?,?)"),
      hasCounters: db.prepare("SELECT 1 AS present FROM bucket_counters WHERE at=?"),
    };
  }

  /** Statements shared by the live columnar writes and the hourly rebuild. */
  private static columnPlan(db: Database.Database) {
    return {
      globalCounters: db.prepare("SELECT requests, latency_samples FROM bucket_counters WHERE at=?"),
      keyCounters: db.prepare("SELECT requests, latency_samples FROM bucket_key_counters WHERE key=? AND at=?"),
      globalGroups: db.prepare("SELECT provider, model, bucket, samples, ttft_samples, input_token_samples FROM bucket_ttft_counters WHERE at=?"),
      keyGroups: db.prepare("SELECT provider, model, bucket, samples, ttft_samples, input_token_samples FROM bucket_key_ttft_counters WHERE key=? AND at=?"),
      globalCounterRow: db.prepare("SELECT * FROM bucket_counters WHERE at=?"),
      keyCounterRow: db.prepare("SELECT * FROM bucket_key_counters WHERE key=? AND at=?"),
      userCounters: db.prepare("SELECT requests, latency_samples, traces FROM bucket_user_counters WHERE key=? AND at=?"),
      userGroups: db.prepare("SELECT provider, model, bucket, samples, ttft_samples, input_token_samples, ord FROM bucket_user_ttft_counters WHERE key=? AND at=? ORDER BY ord, provider, model, bucket"),
      userCounterRow: db.prepare("SELECT * FROM bucket_user_counters WHERE key=? AND at=?"),
      userModelRows: db.prepare("SELECT model, sum(requests) AS requests, sum(ok_count) AS ok_count, sum(tokens_input) AS tokens_input, sum(tokens_input_cached) AS tokens_input_cached, sum(tokens_output) AS tokens_output, sum(tokens_total) AS tokens_total, sum(cost_usd) AS cost_usd FROM bucket_user_model_counters WHERE key=? AND at=? GROUP BY model ORDER BY min(ord), model"),
      userModelOrds: db.prepare("SELECT model, ord FROM bucket_user_model_counters WHERE key=? AND at=?"),
      userGroupRows: db.prepare("SELECT * FROM bucket_user_ttft_counters WHERE key=? AND at=? ORDER BY ord, provider, model, bucket"),
      userSampleRows: db.prepare("SELECT kind, model, provider, bucket, seq, value FROM bucket_user_samples WHERE key=? AND at=?"),
      userHours: db.prepare("SELECT at, traces FROM bucket_user_counters WHERE key=? AND at>=? AND at<?"),
      globalModelRows: db.prepare("SELECT model, sum(requests) AS requests, sum(ok_count) AS ok_count, sum(tokens_input) AS tokens_input, sum(tokens_input_cached) AS tokens_input_cached, sum(tokens_output) AS tokens_output, sum(tokens_total) AS tokens_total, sum(cost_usd) AS cost_usd FROM bucket_model_counters WHERE at=? GROUP BY model"),
      keyModelRows: db.prepare("SELECT model, sum(requests) AS requests, sum(ok_count) AS ok_count, sum(tokens_input) AS tokens_input, sum(tokens_input_cached) AS tokens_input_cached, sum(tokens_output) AS tokens_output, sum(tokens_total) AS tokens_total, sum(cost_usd) AS cost_usd FROM bucket_key_model_counters WHERE key=? AND at=? GROUP BY model"),
      globalGroupRows: db.prepare("SELECT * FROM bucket_ttft_counters WHERE at=?"),
      keyGroupRows: db.prepare("SELECT * FROM bucket_key_ttft_counters WHERE key=? AND at=?"),
      globalSampleRows: db.prepare("SELECT kind, model, provider, bucket, seq, value FROM bucket_samples WHERE at=?"),
      keySampleRows: db.prepare("SELECT kind, model, provider, bucket, seq, value FROM bucket_key_samples WHERE key=? AND at=?"),
      globalHours: db.prepare("SELECT at FROM bucket_counters WHERE at>=? AND at<? UNION SELECT at FROM buckets WHERE at>=? AND at<? ORDER BY at"),
      keyHours: db.prepare("SELECT at FROM bucket_key_counters WHERE key=? AND at>=? AND at<? UNION SELECT at FROM buckets_by_key WHERE key=? AND at>=? AND at<? ORDER BY at"),
      globalLegacyRow: db.prepare("SELECT payload FROM buckets WHERE at=?"),
      keyLegacyRow: db.prepare("SELECT payload FROM buckets_by_key WHERE key=? AND at=?"),
      putGlobalCounters: db.prepare(counterUpsert("bucket_counters", false)),
      putKeyCounters: db.prepare(counterUpsert("bucket_key_counters", true)),
      putUserCounters: db.prepare(counterUpsert("bucket_user_counters", true, ["traces"])),
      putGlobalModel: db.prepare(modelUpsert("bucket_model_counters", false)),
      putKeyModel: db.prepare(modelUpsert("bucket_key_model_counters", true)),
      putUserModel: db.prepare(userModelUpsert("bucket_user_model_counters")),
      putGlobalTtft: db.prepare(ttftUpsert("bucket_ttft_counters", false)),
      putKeyTtft: db.prepare(ttftUpsert("bucket_key_ttft_counters", true)),
      putUserTtft: db.prepare(userTtftUpsert("bucket_user_ttft_counters")),
      sampleStatements: new Map<string, Database.Statement>(),
      clearGlobal: [
        db.prepare("DELETE FROM bucket_counters WHERE at=?"),
        db.prepare("DELETE FROM bucket_model_counters WHERE at=?"),
        db.prepare("DELETE FROM bucket_ttft_counters WHERE at=?"),
        db.prepare("DELETE FROM bucket_samples WHERE at=?"),
      ],
      clearKeys: [
        db.prepare("DELETE FROM bucket_key_counters WHERE at=?"),
        db.prepare("DELETE FROM bucket_key_model_counters WHERE at=?"),
        db.prepare("DELETE FROM bucket_key_ttft_counters WHERE at=?"),
        db.prepare("DELETE FROM bucket_key_samples WHERE at=?"),
      ],
      clearUsers: [
        db.prepare("DELETE FROM bucket_user_counters WHERE at=?"),
        db.prepare("DELETE FROM bucket_user_model_counters WHERE at=?"),
        db.prepare("DELETE FROM bucket_user_ttft_counters WHERE at=?"),
        db.prepare("DELETE FROM bucket_user_samples WHERE at=?"),
      ],
    };
  }

  /**
   * Seed a batch bucket from the stored counters so the in-memory reservoir
   * assigns the exact same sample slots it would have used while appending.
   * Prior sample values are not loaded: only the new or replaced slots are
   * written back, and every other stored row keeps its value.
   */
  private loadColumnBucket(at: number, scope: BucketScope = "global", key: string | null = null): ColumnBucket {
    const plan = this.columnPlan ??= TraceAnalyticsStore.columnPlan(this.db);
    const row = (scope === "global" ? plan.globalCounters.get(at)
      : scope === "key" ? plan.keyCounters.get(key, at)
        : plan.userCounters.get(key, at)) as
      { requests?: number; latency_samples?: number; traces?: number } | undefined;
    const bucket = createEmptyBucket(at);
    bucket.requests = Number(row?.requests ?? 0);
    bucket.latencies = new Array(Math.max(0, Math.min(MAX_BUCKET_SAMPLES, Number(row?.latency_samples ?? 0))));
    const baseGroups = new Map<string, { samples: number; ord?: number }>();
    const groups = (scope === "global" ? plan.globalGroups.all(at)
      : scope === "key" ? plan.keyGroups.all(key, at)
        : plan.userGroups.all(key, at)) as Array<{
      provider: string; model: string; bucket: string; samples: number; ord?: number; ttft_samples: number; input_token_samples: number;
    }>;
    for (const group of groups) {
      const groupKey = JSON.stringify([group.provider, group.model, group.bucket]);
      const samples = Number(group.samples) || 0;
      bucket.ttftGroups.set(groupKey, {
        provider: group.provider as any, model: group.model, inputTokenBucket: group.bucket as any, samples,
        ttftSamples: new Array(Math.max(0, Math.min(MAX_BUCKET_SAMPLES, Number(group.ttft_samples) || 0))),
        inputTokenSamples: new Array(Math.max(0, Math.min(MAX_BUCKET_SAMPLES, Number(group.input_token_samples) || 0))),
        cachedInputTokens: 0, totalInputTokens: 0,
      });
      baseGroups.set(groupKey, { samples, ord: Number(group.ord) || 0 });
    }
    const modelOrds = new Map<string, number>();
    if (scope === "user") for (const row of plan.userModelOrds.all(key, at) as Array<{ model: string; ord: number }>) modelOrds.set(row.model, Number(row.ord) || 0);
    return { at, key: key ?? "", scope, bucket, baseRequests: bucket.requests, baseGroups, modelOrds, traceCount: Number(row?.traces ?? 0) };
  }

  /** Incremental counters and samples for one hour, global, per API key or per user. */
  private writeColumnBucket(target: ColumnBucket) {
    const plan = this.columnPlan ??= TraceAnalyticsStore.columnPlan(this.db);
    const scope = target.scope;
    const keyed = scope !== "global";
    const bucket = target.bucket;
    const selection = bucket.accountSelection;
    const counters = [
      bucket.requests - target.baseRequests,
      bucket.upstreamAttempts, bucket.retriedRequests, bucket.recoveredRequests,
      bucket.requestsWithUsage, bucket.requestsWithCost, bucket.unpricedRequests, bucket.errors,
      bucket.tokensInput, bucket.tokensInputCached, bucket.tokensCacheWrite ?? 0,
      bucket.tokensOutput, bucket.tokensTotal,
      bucket.costUsd, bucket.costUsdWithoutCache, bucket.latencyMsTotal,
      bucket.inferenceSpeedTotal, bucket.inferenceSpeedCount,
      bucket.latencies.length,
      selection.attempts, selection.rotations, selection.maxNearLimit,
      selection.headroomTotal, selection.headroomSamples,
      selection.reasonCounts.sticky, selection.reasonCounts["policy-preferred"], selection.reasonCounts["quota-headroom"],
    ];
    if (scope === "user") plan.putUserCounters.run(target.key, target.at, target.traceCount, ...counters);
    else if (keyed) plan.putKeyCounters.run(target.key, target.at, ...counters);
    else plan.putGlobalCounters.run(target.at, ...counters);
    const sampleRows: unknown[][] = [];
    const pushSample = (kind: string, model: string, provider: string, bucket: string, seq: number, value: number) => {
      sampleRows.push(keyed
        ? [target.key, target.at, kind, model, provider, bucket, seq, value]
        : [target.at, kind, model, provider, bucket, seq, value]);
    };
    let nextModelOrd = 1;
    if (scope === "user") for (const ord of target.modelOrds.values()) nextModelOrd = Math.max(nextModelOrd, ord + 1);
    for (const model of bucket.models.values()) {
      if (scope === "user") {
        plan.putUserModel.run(target.key, target.at, model.model, "", target.modelOrds.get(model.model) ?? nextModelOrd++,
          model.count, model.okCount, model.tokensInput, model.tokensInputCached, model.tokensOutput, model.tokensTotal, model.costUsd);
      } else {
        const values = [target.at, model.model, "", model.count, model.okCount,
          model.tokensInput, model.tokensInputCached, model.tokensOutput, model.tokensTotal, model.costUsd];
        if (keyed) plan.putKeyModel.run(target.key, ...values);
        else plan.putGlobalModel.run(...values);
      }
    }
    let nextOrd = 1;
    if (scope === "user") for (const entry of target.baseGroups.values()) nextOrd = Math.max(nextOrd, (entry.ord ?? 0) + 1);
    for (const [groupKey, group] of bucket.ttftGroups) {
      const base = target.baseGroups.get(groupKey);
      const delta = group.samples - (base?.samples ?? 0);
      // An untouched seeded group has no new or replaced sample slots.
      if (delta <= 0) continue;
      if (scope === "user") {
        plan.putUserTtft.run(target.key, target.at, group.provider, group.model, group.inputTokenBucket, base?.ord ?? nextOrd++,
          delta, group.ttftSamples.length, group.inputTokenSamples.length, group.cachedInputTokens, group.totalInputTokens);
      } else {
        const values = [target.at, group.provider, group.model, group.inputTokenBucket, delta,
          group.ttftSamples.length, group.inputTokenSamples.length, group.cachedInputTokens, group.totalInputTokens];
        if (keyed) plan.putKeyTtft.run(target.key, ...values);
        else plan.putGlobalTtft.run(...values);
      }
      for (let seq = 0; seq < group.ttftSamples.length; seq += 1) {
        const value = group.ttftSamples[seq];
        if (typeof value === "number") pushSample("ttft", group.model, group.provider, group.inputTokenBucket, seq, value);
      }
      for (let seq = 0; seq < group.inputTokenSamples.length; seq += 1) {
        const value = group.inputTokenSamples[seq];
        if (typeof value === "number") pushSample("input-token", group.model, group.provider, group.inputTokenBucket, seq, value);
      }
    }
    for (let seq = 0; seq < bucket.latencies.length; seq += 1) {
      const value = bucket.latencies[seq];
      if (typeof value === "number") pushSample("latency", "", "", "", seq, value);
    }
    this.flushSamples(scope, sampleRows);
  }

  /**
   * Row-by-row sample inserts dominated small batches; a chunked multi-row
   * statement keeps one prepared statement per size and binds a whole chunk.
   */
  private flushSamples(scope: BucketScope, rows: unknown[][]) {
    if (!rows.length) return;
    const plan = this.columnPlan!;
    const table = scope === "user" ? "bucket_user_samples" : scope === "key" ? "bucket_key_samples" : "bucket_samples";
    const columns = scope === "global" ? 7 : 8;
    const chunkSize = 120;
    for (let start = 0; start < rows.length; start += chunkSize) {
      const chunk = rows.slice(start, start + chunkSize);
      const id = `${table}:${columns}:${chunk.length}`;
      let statement = plan.sampleStatements.get(id);
      if (!statement) {
        const tuple = `(${Array(columns).fill("?").join(",")})`;
        const names = scope === "global"
          ? "at,kind,model,provider,bucket,seq,value"
          : "key,at,kind,model,provider,bucket,seq,value";
        statement = this.db.prepare(`INSERT OR REPLACE INTO ${table}(${names}) VALUES ${Array(chunk.length).fill(tuple).join(",")}`);
        plan.sampleStatements.set(id, statement);
      }
      statement.run(...(chunk.flat() as any[]));
    }
  }

  /** Full idempotent rebuild of one hour, used by the migration and by cost repricing. */
  private rebuildHourColumns(at: number) {
    const plan = this.columnPlan ??= TraceAnalyticsStore.columnPlan(this.db);
    const global = createEmptyBucket(at);
    const perKey = new Map<string, TraceBucketAggregate>();
    for (const row of this.db.prepare("SELECT payload FROM entries WHERE at>=? AND at<?").iterate(at, at + HOUR) as Iterable<{ payload: string }>) {
      const t = JSON.parse(row.payload) as TraceEntry;
      addTraceToBucket(global, t);
      const key = t.apiKeyId ?? "unattributed";
      let bucket = perKey.get(key);
      if (!bucket) { bucket = createEmptyBucket(at); perKey.set(key, bucket); }
      addTraceToBucket(bucket, t);
    }
    for (const statement of plan.clearGlobal) statement.run(at);
    for (const statement of plan.clearKeys) statement.run(at);
    this.writeColumnBucket({ at, key: "", scope: "global", bucket: global, baseRequests: 0, baseGroups: new Map(), modelOrds: new Map(), traceCount: 0 });
    for (const [key, bucket] of perKey) this.writeColumnBucket({ at, key, scope: "key", bucket, baseRequests: 0, baseGroups: new Map(), modelOrds: new Map(), traceCount: 0 });
  }

  /**
   * Rebuild one hour of per-user counters from entries. The user gate and the
   * repricing path both use it, so a late entry or a changed cost never leaves
   * the user rollup disagreeing with the raw rows.
   */
  private rebuildUserHourColumns(at: number) {
    const plan = this.columnPlan ??= TraceAnalyticsStore.columnPlan(this.db);
    const perUser = new Map<string, { bucket: TraceBucketAggregate; traces: number }>();
    for (const row of this.db.prepare("SELECT payload FROM entries WHERE at>=? AND at<?").iterate(at, at + HOUR) as Iterable<{ payload: string }>) {
      const t = JSON.parse(row.payload) as TraceEntry;
      if (!t.userId) continue;
      let entry = perUser.get(t.userId);
      if (!entry) { entry = { bucket: createEmptyBucket(at), traces: 0 }; perUser.set(t.userId, entry); }
      addTraceToBucket(entry.bucket, t);
      entry.traces += 1;
    }
    for (const statement of plan.clearUsers) statement.run(at);
    for (const [key, entry] of perUser) this.writeColumnBucket({ at, key, scope: "user", bucket: entry.bucket, baseRequests: 0, baseGroups: new Map(), modelOrds: new Map(), traceCount: entry.traces });
  }

  /** Hydrate one hour from the counter tables; undefined when it is not migrated yet. */
  private hydrateColumnBucket(at: number, scope: BucketScope = "global", key?: string): TraceBucketAggregate | undefined {
    const plan = this.columnPlan ??= TraceAnalyticsStore.columnPlan(this.db);
    const row = (scope === "global" ? plan.globalCounterRow.get(at)
      : scope === "key" ? plan.keyCounterRow.get(key, at)
        : plan.userCounterRow.get(key, at)) as any;
    if (!row) return undefined;
    const bucket = createEmptyBucket(Number(row.at));
    bucket.requests = Number(row.requests) || 0;
    bucket.upstreamAttempts = Number(row.upstream_attempts) || 0;
    bucket.retriedRequests = Number(row.retried_requests) || 0;
    bucket.recoveredRequests = Number(row.recovered_requests) || 0;
    bucket.requestsWithUsage = Number(row.requests_with_usage) || 0;
    bucket.requestsWithCost = Number(row.requests_with_cost) || 0;
    bucket.unpricedRequests = Number(row.unpriced_requests) || 0;
    bucket.errors = Number(row.errors) || 0;
    bucket.tokensInput = Number(row.tokens_input) || 0;
    bucket.tokensInputCached = Number(row.tokens_input_cached) || 0;
    bucket.tokensCacheWrite = Number(row.tokens_cache_write) || 0;
    bucket.tokensOutput = Number(row.tokens_output) || 0;
    bucket.tokensTotal = Number(row.tokens_total) || 0;
    bucket.costUsd = Number(row.cost_usd) || 0;
    bucket.costUsdWithoutCache = Number(row.cost_usd_without_cache) || 0;
    bucket.latencyMsTotal = Number(row.latency_ms_total) || 0;
    bucket.inferenceSpeedTotal = Number(row.inference_speed_total) || 0;
    bucket.inferenceSpeedCount = Number(row.inference_speed_count) || 0;
    bucket.accountSelection = {
      attempts: Number(row.account_attempts) || 0,
      rotations: Number(row.account_rotations) || 0,
      maxNearLimit: Number(row.account_max_near_limit) || 0,
      headroomTotal: Number(row.account_headroom_total) || 0,
      headroomSamples: Number(row.account_headroom_samples) || 0,
      reasonCounts: {
        sticky: Number(row.account_reason_sticky) || 0,
        "policy-preferred": Number(row.account_reason_policy_preferred) || 0,
        "quota-headroom": Number(row.account_reason_quota_headroom) || 0,
      },
    };
    for (const model of (scope === "global" ? plan.globalModelRows.all(at)
      : scope === "key" ? plan.keyModelRows.all(key, at)
        : plan.userModelRows.all(key, at)) as any[]) {
      bucket.models.set(model.model, {
        model: model.model, count: Number(model.requests) || 0, okCount: Number(model.ok_count) || 0,
        tokensInput: Number(model.tokens_input) || 0, tokensInputCached: Number(model.tokens_input_cached) || 0,
        tokensOutput: Number(model.tokens_output) || 0, tokensTotal: Number(model.tokens_total) || 0,
        costUsd: Number(model.cost_usd) || 0,
      });
    }
    for (const group of (scope === "global" ? plan.globalGroupRows.all(at)
      : scope === "key" ? plan.keyGroupRows.all(key, at)
        : plan.userGroupRows.all(key, at)) as any[]) {
      bucket.ttftGroups.set(JSON.stringify([group.provider, group.model, group.bucket]), {
        provider: group.provider as any, model: group.model, inputTokenBucket: group.bucket as any,
        samples: Number(group.samples) || 0, ttftSamples: [], inputTokenSamples: [],
        cachedInputTokens: Number(group.cached_input_tokens) || 0,
        totalInputTokens: Number(group.total_input_tokens) || 0,
      });
    }
    for (const sample of (scope === "global" ? plan.globalSampleRows.all(at)
      : scope === "key" ? plan.keySampleRows.all(key, at)
        : plan.userSampleRows.all(key, at)) as any[]) {
      const value = Number(sample.value);
      if (sample.kind === "latency") { bucket.latencies[Number(sample.seq)] = value; continue; }
      const group = bucket.ttftGroups.get(JSON.stringify([sample.provider, sample.model, sample.bucket]));
      if (!group) continue;
      if (sample.kind === "ttft") group.ttftSamples[Number(sample.seq)] = value;
      else if (sample.kind === "input-token") group.inputTokenSamples[Number(sample.seq)] = value;
    }
    return bucket;
  }

  /**
   * Full hours from the columnar tables in ascending order, falling back to the
   * legacy JSON blob for any hour the migration has not reached yet.
   */
  private *fullHourBuckets(firstFull: number, fullEnd: number, apiKeyId?: string): Generator<TraceBucketAggregate> {
    if (!(firstFull < fullEnd)) return;
    const plan = this.columnPlan ??= TraceAnalyticsStore.columnPlan(this.db);
    const keyed = typeof apiKeyId === "string";
    const hours = (keyed
      ? plan.keyHours.all(apiKeyId, firstFull, fullEnd, apiKeyId, firstFull, fullEnd)
      : plan.globalHours.all(firstFull, fullEnd, firstFull, fullEnd)) as Array<{ at: number }>;
    for (const { at } of hours) {
      const bucket = this.hydrateColumnBucket(at, keyed ? "key" : "global", keyed ? apiKeyId : undefined);
      if (bucket) { yield bucket; continue; }
      const legacy = (keyed ? plan.keyLegacyRow.get(apiKeyId, at) : plan.globalLegacyRow.get(at)) as { payload: string } | undefined;
      if (legacy) yield decode(legacy.payload);
    }
  }

  /** Entries, deduplication, aggregates and input cursor commit in one transaction. */
  append(entries: TraceEntry[], cursor?: { identity: string; offset: number }, journal = false) {
    if (!entries.length) return;
    const targets = new Map<string, BucketTarget>();
    const hourModes = new Map<number, "columns" | "legacy">();
    const rollups = new Map<string, { at: number; key: string; value: Rollup }>();
    const plan = this.appendPlan ??= TraceAnalyticsStore.appendPlan(this.db);
    const { insert, getEntry, deleteRecent, insertRecent, getBucket, putBucket, getKeyBucket, putKeyBucket,
      getRollup, putRollup, touchKey, markRevision, markSessionDirty, trimRecent, putCursor, putMeta, hasCounters } = plan;
    /**
     * An hour is columnar once the migration has rebuilt it (or the whole gate
     * completed); otherwise it keeps the legacy JSON blob so a report never
     * mixes a partial counters row with missing history.
     */
    const target = (hour: number, key: string | null, scope: BucketScope = "global"): BucketTarget => {
      let mode = hourModes.get(hour);
      if (!mode) { mode = this.bucketColumnsComplete || !!hasCounters.get(hour) ? "columns" : "legacy"; hourModes.set(hour, mode); }
      const id = `${hour}:${scope}:${key ?? ""}`;
      let entry = targets.get(id);
      if (!entry) {
        if (scope === "user") entry = { ...this.loadColumnBucket(hour, scope, key), mode: "columns" };
        else if (mode === "columns") entry = { ...this.loadColumnBucket(hour, scope, key), mode };
        else {
          const row = key === null ? getBucket.get(hour) : getKeyBucket.get(hour, key) as any;
          entry = { at: hour, key: key ?? "", scope, bucket: row ? decode(row.payload) : createEmptyBucket(hour), baseRequests: 0, baseGroups: new Map(), modelOrds: new Map(), traceCount: 0, mode };
        }
        targets.set(id, entry);
      }
      return entry;
    };
    // An acknowledged Rust segment may be deleted: its cursor and entries must
    // survive power loss together, not merely a process restart. Only the
    // journal transaction pays for FULL fsyncs; the connection returns to
    // WAL + NORMAL immediately afterwards instead of staying at FULL forever.
    if (journal) this.db.pragma("synchronous = FULL");
    let inserted = 0;
    try {
      this.db.transaction(() => {
        for (const raw of entries) {
          let normalized = normalizeTrace(raw);
          if (!normalized) continue;
          if (raw.costUsd == null) {
            const existing = getEntry.get(normalized.id) as { payload: string } | undefined;
            const recorded = existing ? JSON.parse(existing.payload) : undefined;
            if (typeof recorded?.costUsd === "number" || (recorded?.costStatus === "unpriced" && recorded.pricingVersion?.startsWith("models.dev:")))
              normalized = { ...normalized, costUsd: recorded.costUsd, pricingVersion: recorded.pricingVersion, costStatus: recorded.costStatus };
          }
          if (journal) {
            deleteRecent.run(normalized.id);
            insertRecent.run(normalized.id, JSON.stringify(normalized));
          }
          if (normalized.lifecycleState === "started" || !visible(normalized)) continue;
          const t = toStatsHistoryEntry(normalized);
          if (!insert.run(t.id, t.at, t.completedAt ?? t.at, sessionKeyOf(t) ?? null, t.application ?? null, t.projectId ?? null, t.clientRequestId ?? t.id, t.traceKind ?? null, JSON.stringify(t), t.apiKeyId ?? null, t.userId ?? null).changes) continue;
          inserted++;
          // One upsert per attempt keeps the API-key "last used" column an O(1)
          // read instead of a grouped scan over every entry.
          if (t.apiKeyId && attempt(t)) touchKey.run(t.apiKeyId, t.at);
          markRevision.run(t.id,this.status.indexed+inserted);
          const sessionKey = attempt(t) ? sessionKeyOf(t) : undefined;
          if (sessionKey) markSessionDirty.run(sessionKey, this.status.indexed + inserted);
          const hour = Math.floor(t.at / HOUR) * HOUR;
          // Counters and samples are updated in place; only unmigrated hours
          // still decode and re-encode the hourly JSON blob.
          addTraceToBucket(target(hour, null, "global").bucket, t);
          // Per-key hourly buckets keep key-filtered stats bounded to the key's own
          // hours instead of scanning raw entries for the whole range.
          const keyId = t.apiKeyId ?? "unattributed";
          addTraceToBucket(target(hour, keyId, "key").bucket, t);
          // Per-user rollups keep the member dashboard's stats bounded too; the
          // trace count reproduces the report's `matched`, which counts every
          // indexed row rather than only client requests.
          if (t.userId) {
            const userTarget = target(hour, t.userId, "user");
            addTraceToBucket(userTarget.bucket, t);
            userTarget.traceCount += 1;
          }
          if (!attempt(t)) continue;
          const key = JSON.stringify([t.accountId, t.route, t.application, t.apiKeyId, t.projectId, t.model]);
          const combined = `${hour}:${key}`;
          let rollup = rollups.get(combined);
          if (!rollup) {
            const row = getRollup.get(hour, key) as any;
            rollup = { at: hour, key, value: row ? JSON.parse(row.payload) : { meta: { accountId: t.accountId, route: t.route, application: t.application, apiKeyId: t.apiKeyId, apiKeyPreview: t.apiKeyPreview, userId: t.userId, projectId: t.projectId, projectName: t.projectName, projectRemote: t.projectRemote, model: t.model }, usage: createUsageAggregate(), project: emptyUsage(), sessionAttempts: 0 } };
            rollups.set(combined, rollup);
          }
          if (sessionKeyOf(t)) rollup.value.sessionAttempts++;
          addTraceToAggregate(rollup.value.usage, t);
          addTrace(rollup.value.project, t);
        }
        for (const entry of targets.values()) {
          if (entry.mode === "columns") this.writeColumnBucket(entry);
          else if (entry.key === "") putBucket.run(entry.at, encode(entry.bucket));
          else putKeyBucket.run(entry.at, entry.key, encode(entry.bucket));
        }
        for (const r of rollups.values()) putRollup.run(r.at, r.key, JSON.stringify(r.value));
        if (journal) trimRecent.run(Math.max(0, this.config.retentionMax - 1));
        if (cursor) putCursor.run(cursor.identity, cursor.offset);
        putMeta.run("count", String(this.status.indexed + inserted));
      })();
    } finally {
      if (journal) this.db.pragma("synchronous = NORMAL");
    }
    this.status.indexed += inserted;
  }

  /** Reporting horizon in days, or undefined when retention is disabled. */
  private retentionDays(): number | undefined {
    const raw = String(process.env.TRACE_ANALYTICS_RETENTION_DAYS ?? "").trim();
    if (!raw) return DEFAULT_RETENTION_DAYS;
    if (/^(0|off|none|no|false|disabled)$/i.test(raw)) return undefined;
    const days = Number(raw);
    return Number.isFinite(days) && days > 0 ? days : undefined;
  }

  /**
   * Bounds the index and the hourly aggregates to the reporting horizon. Rows
   * are deleted in small batches so a large backlog never holds one long write
   * transaction; the sweep runs at most once an hour on the sync cadence.
   * The horizon is anchored to the newest stored trace, not the wall clock, so
   * an import or a journal that stopped days ago is not emptied on first sync.
   */
  private pruneExpired() {
    if (this.stopped) return;
    const days = this.retentionDays();
    if (days === undefined) return;
    const now = Date.now();
    if (now - this.lastPruneAt < RETENTION_INTERVAL) return;
    this.lastPruneAt = now;
    const newest = Number((this.db.prepare("SELECT at FROM entries ORDER BY at DESC LIMIT 1").get() as { at: number } | undefined)?.at);
    if (!Number.isFinite(newest)) return;
    const horizon = newest - days * 24 * HOUR;
    const pick = this.db.prepare("SELECT rowid AS rowid, id FROM entries WHERE at < ? LIMIT ?");
    const dropEntry = this.db.prepare("DELETE FROM entries WHERE rowid=?");
    const dropRevision = this.db.prepare("DELETE FROM entry_revisions WHERE id=?");
    const dropUsage = this.db.prepare("DELETE FROM usage_buckets WHERE rowid IN (SELECT rowid FROM usage_buckets WHERE at < ? LIMIT ?)");
    const dropKeyBuckets = this.db.prepare("DELETE FROM buckets_by_key WHERE rowid IN (SELECT rowid FROM buckets_by_key WHERE at < ? LIMIT ?)");
    const dropBuckets = this.db.prepare("DELETE FROM buckets WHERE rowid IN (SELECT rowid FROM buckets WHERE at < ? LIMIT ?)");
    const dropColumnTables = [
      "bucket_counters", "bucket_model_counters", "bucket_ttft_counters", "bucket_samples",
      "bucket_key_counters", "bucket_key_model_counters", "bucket_key_ttft_counters", "bucket_key_samples",
      "bucket_user_counters", "bucket_user_model_counters", "bucket_user_ttft_counters", "bucket_user_samples",
    ].map(table => this.db.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE at < ? LIMIT ?)`));
    const dropBackfillHours = this.db.prepare("DELETE FROM bucket_backfill_hours WHERE at < ?");
    const dropUserBackfillHours = this.db.prepare("DELETE FROM bucket_user_backfill_hours WHERE at < ?");
    const hourHorizon = Math.floor(horizon / HOUR) * HOUR;
    let traces = 0;
    try {
      for (let batch = 0; batch < 100 && !this.stopped; batch += 1) {
        const rows = pick.all(horizon, RETENTION_BATCH) as Array<{ rowid: number; id: string }>;
        if (!rows.length) break;
        this.db.transaction(() => {
          for (const row of rows) {
            dropRevision.run(row.id);
            dropEntry.run(row.rowid);
          }
        })();
        traces += rows.length;
        if (rows.length < RETENTION_BATCH) break;
      }
      for (const statement of [dropUsage, dropKeyBuckets, dropBuckets, ...dropColumnTables]) {
        while (!this.stopped) { if (statement.run(hourHorizon, RETENTION_BATCH).changes < RETENTION_BATCH) break; }
      }
      dropBackfillHours.run(hourHorizon);
      dropUserBackfillHours.run(hourHorizon);
    } finally {
      // A partial sweep is safe: the next hourly run resumes from the same horizon.
      if (traces) console.info(`Trace analytics retention: pruned ${traces} trace row(s) older than ${days} day(s)`);
    }
  }

  private async consume(file: string, journal: boolean): Promise<boolean | "missing"> {
    let handle;
    try { handle = await open(file, "r"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return "missing"; throw e; }
    try {
      const info = await handle.stat();
      // Unraid shfs reports birthtime=0 and can reuse inode numbers after rotation.
      // Bind the cursor to the immutable journal prefix as well as the inode.
      let signature = String(info.birthtimeMs);
      if (!info.birthtimeMs) {
        const prefix = Buffer.alloc(Math.min(256, info.size));
        await handle.read(prefix, 0, prefix.length, 0);
        signature = createHash("sha256").update(prefix).digest("hex");
      }
      const identity = `${info.dev}:${info.ino}:${signature}`;
      let offset = Number((this.db.prepare("SELECT offset FROM cursors WHERE identity=?").get(identity) as any)?.offset ?? 0);
      if (offset > info.size) offset = 0;
      this.status.pendingBytes = Math.max(0, info.size - offset); this.emit();
      if (offset === info.size) return true;
      const input = handle.createReadStream({ start: offset, end: Math.max(0, info.size - 1), autoClose: false, highWaterMark: 256 * 1024 });
      let pending = Buffer.alloc(0);
      let batch: TraceEntry[] = [];
      let committed = offset;
      let lastEmit = Date.now();
      for await (const chunk of input) {
        if (this.stopped) break;
        pending = Buffer.concat([pending, chunk as Buffer]);
        let newline: number;
        while ((newline = pending.indexOf(10)) >= 0) {
          const line = pending.subarray(0, newline).toString("utf8");
          offset += newline + 1; pending = pending.subarray(newline + 1);
          if (line.trim()) { try { const t = normalizeTrace(JSON.parse(line)); if (t) batch.push(t); else this.status.invalidLines++; } catch { this.status.invalidLines++; } }
          if (batch.length >= BATCH || offset - committed >= 1024 * 1024) {
            this.append(batch, { identity, offset }, journal); batch = []; committed = offset;
            this.status.pendingBytes = Math.max(0, info.size - offset);
            this.status.lastIngestedAt = Date.now();
            if (Date.now() - lastEmit > 1000) { this.emit(); lastEmit = Date.now(); }
            await yieldToQueries();
            if (this.stopped) break;
          }
        }
        // Malformed/unbounded lines must not exhaust the worker. Fail without advancing the durable cursor.
        if (pending.length > 16 * 1024 * 1024) throw new Error("Analytics journal line exceeds 16 MiB");
      }
      if (batch.length || offset !== committed) this.append(batch, { identity, offset }, journal);
      this.status.pendingBytes = Math.max(0, info.size - offset);
      this.status.lastIngestedAt = Date.now(); this.emit();
      return offset === info.size && !this.stopped;
    } finally { await handle.close(); }
  }

  sync(): Promise<void> {
    return this.scanning ??= this.runSync().finally(() => { this.scanning = undefined; });
  }
  private async runSync() {
    try {
      if (!this.status.ready) {
        if (!await this.consume(this.config.historyFilePath, false)) return;
        this.saveMeta("history_imported", "1");
      }
      if (this.config.externalWriter) {
        const previous = `${this.config.filePath}.previous`;
        // Rust never overwrites .previous. Its deletion acknowledges a completely committed inode.
        if (await this.consume(previous, true) === true) await unlink(previous).catch((e) => { if (e.code !== "ENOENT") throw e; });
        await this.consume(this.config.filePath, true);
      }
      this.backfillApiKeyLastUsed();
      await this.backfillKeyBuckets();
      if (this.stopped) return;
      await this.backfillBucketColumns();
      if (this.stopped) return;
      await this.backfillUserBuckets();
      if (this.stopped) return;
      await this.backfillMissingCosts();
      if (this.stopped) return;
      this.pruneExpired();
      this.status.ready = true;
      this.status.error = undefined; this.emit();
    } catch (e) { this.status.error = (e as Error).message; this.emit(); throw e; }
  }

  private *range(args: Filter, extra = "", params: unknown[] = []): Generator<TraceEntry> {
    const [since, until] = bounds(args);
    const clauses = ["at >= ?", "at <= ?"];
    const bindings: any[] = [since, until];
    if (args.application) { clauses.push("application = ?"); bindings.push(args.application); }
    if (args.projectId) { clauses.push("project_id = ?"); bindings.push(args.projectId); }
    if (args.apiKeyId) { clauses.push("api_key = ?"); bindings.push(args.apiKeyId); }
    if (args.userId) { clauses.push("user_id = ?"); bindings.push(args.userId); }
    const sql = `SELECT payload FROM entries WHERE ${clauses.join(" AND ")} ${extra}`;
    for (const row of this.db.prepare(sql).iterate(...bindings, ...params) as Iterable<{ payload: string }>) {
      const t = JSON.parse(row.payload); if (matches(t, args)) yield t;
    }
  }

  /** Only the two partial edge hours touch raw entries; complete hours use durable rollups. */
  private edgeAndHours(args: Filter) {
    const [since, until] = bounds(args);
    const firstFull = since === MIN ? MIN : Math.ceil(since / HOUR) * HOUR;
    const fullEnd = until === MAX ? MAX : Math.floor((until + 1) / HOUR) * HOUR;
    const self = this;
    function* edge(): Generator<TraceEntry> {
      if (firstFull > fullEnd) { yield* self.range(args); return; }
      if (since !== MIN && since < firstFull) yield* self.range({ ...args, untilMs: Math.min(until, firstFull - 1) });
      if (until !== MAX && until >= fullEnd) yield* self.range({ ...args, sinceMs: Math.max(since, fullEnd) });
    }
    return { firstFull, fullEnd, edge: edge() };
  }

  stats(args: StatsFilter) {
    if (args.excludeCostAccountIds?.length && !args.userId) {
      // A global rollup has no account dimension; silently ignoring the
      // exclusion would report a cost the caller believes it filtered out.
      throw new Error("excludeCostAccountIds requires a userId");
    }
    if (args.userId) {
      // A user view is always exact. Once the per-user hourly gate completes,
      // hydrate that user's buckets; an extra narrowing filter (route,
      // project, application, key, account) is not in the rollup, so it keeps
      // the raw streaming path. Until the gate completes the same raw path is
      // the fallback, so a report never mixes a partially backfilled hour.
      if (this.userBucketsComplete && !args.accountId && !args.route && !args.application && !args.projectId && !args.apiKeyId && !args.excludeCostAccountIds?.length)
        return this.userBucketStats(args as Filter & { userId: string });
      // Stream the owner's rows into bounded hourly buckets instead of
      // materialising the whole window as one array of objects.
      const excludedAccounts = new Set(args.excludeCostAccountIds ?? []);
      const buckets = new Map<number, TraceBucketAggregate>();
      let matched = 0;
      for (const t of this.range(args)) {
        if (!visible(t) || t.lifecycleState === "started") continue;
        matched += 1;
        const hour = Math.floor(t.at / HOUR) * HOUR;
        const bucket = buckets.get(hour) ?? createEmptyBucket(hour);
        // The member's own provider account keeps its requests and tokens in
        // the report, but none of its money: that spend is not MultiVibe's.
        addTraceToBucket(bucket, t, {
          billCost: !excludedAccounts.has(t.accountId ?? ""),
        });
        buckets.set(hour, bucket);
      }
      const built = buildBucketTraceStats(buckets.values(), this.status.indexed, args.sinceMs, args.untilMs);
      return { totalStored: built.totalStored, matched, stats: built.stats };
    }
    const { firstFull, fullEnd, edge } = this.edgeAndHours(args);
    const edges = new Map<number, TraceBucketAggregate>();
    for (const t of edge) { const hour=Math.floor(t.at/HOUR)*HOUR; const bucket=edges.get(hour)??createEmptyBucket(hour);addTraceToBucket(bucket,t);edges.set(hour,bucket); }
    const keyFilter = args.apiKeyId;
    const self = this;
    // A key filter cannot use the global hourly rows; its own per-key counters
    // keep the query bounded to that key's hours.
    function* buckets(): Generator<TraceBucketAggregate> {
      const edgeHours = [...edges.values()].sort((a, b) => a.at - b.at);
      if (keyFilter) {
        for (const bucket of edgeHours) yield bucket;
        yield* self.fullHourBuckets(firstFull, fullEnd, keyFilter);
        return;
      }
      for (const bucket of edgeHours) if (bucket.at < firstFull) yield bucket;
      yield* self.fullHourBuckets(firstFull, fullEnd);
      for (const bucket of edgeHours) if (bucket.at >= firstFull) yield bucket;
    }
    return buildBucketTraceStats(buckets(),this.status.indexed,args.sinceMs,args.untilMs);
  }

  /**
   * User-scoped report from the per-user hourly rollups. Partial edge hours
   * still come from raw entries, exactly like the global path; full hours are
   * hydrated from counters and bounded samples. `matched` is the stored trace
   * count because the report counts every indexed row, not only requests.
   */
  private userBucketStats(args: Filter & { userId: string }) {
    const plan = this.columnPlan ??= TraceAnalyticsStore.columnPlan(this.db);
    const { firstFull, fullEnd, edge } = this.edgeAndHours(args);
    const buckets = new Map<number, TraceBucketAggregate>();
    let matched = 0;
    for (const t of edge) {
      if (!visible(t) || t.lifecycleState === "started") continue;
      matched += 1;
      const hour = Math.floor(t.at / HOUR) * HOUR;
      const bucket = buckets.get(hour) ?? createEmptyBucket(hour);
      addTraceToBucket(bucket, t);
      buckets.set(hour, bucket);
    }
    for (const row of plan.userHours.all(args.userId, firstFull, fullEnd) as Array<{ at: number; traces: number }>) {
      const bucket = this.hydrateColumnBucket(row.at, "user", args.userId);
      if (!bucket) continue;
      buckets.set(row.at, bucket);
      matched += Number(row.traces) || 0;
    }
    const built = buildBucketTraceStats(buckets.values(), this.status.indexed, args.sinceMs, args.untilMs);
    return { totalStored: built.totalStored, matched, stats: built.stats };
  }

  /**
   * Manifest-declared dashboard metrics. Raw entries are only touched for the
   * requested range and only when a declared trace field is present; the query
   * result is cached with the other analytics reads.
   */
  moduleAnalytics(args: Filter & { descriptors?: ModuleAnalyticsDescriptor[] }): ModuleAnalyticsResult {
    const descriptors: ModuleAnalyticsDescriptor[] = [];
    for (const item of (Array.isArray(args.descriptors) ? args.descriptors : []).slice(0, 64)) {
      if (!item || typeof item !== "object" || !/^[a-z0-9][a-z0-9.-]{2,127}$/.test(item.moduleId ?? "")) continue;
      try {
        for (const metric of validateModuleAnalytics([item.metric]) ?? []) descriptors.push({ moduleId: item.moduleId, metric });
      } catch { /* one invalid declaration cannot break the dashboard */ }
    }
    if (!descriptors.length) return {};
    const roots = analyticsTraceRoots(descriptors);
    const extra = roots.length ? ` AND (${roots.map((root) => `json_type(payload,'$.${root}') IS NOT NULL`).join(" OR ")})` : "";
    return aggregateModuleAnalytics(this.range(args, extra), descriptors);
  }

  /**
   * Distinct models served in a window, read from the hourly model rollups.
   * The carbon comparison form only needs the names and used to pay for a whole
   * 30-day report to get them (seconds on a large index).
   */
  models(args: Filter): string[] {
    const { firstFull, fullEnd, edge } = this.edgeAndHours(args);
    const found = new Set<string>();
    if (firstFull < fullEnd) {
      for (const row of this.db.prepare("SELECT DISTINCT model FROM bucket_model_counters WHERE at>=? AND at<?").all(firstFull, fullEnd) as Array<{ model: string }>) {
        if (row.model) found.add(String(row.model));
      }
      // Hours the column migration has not reached yet keep their models in the
      // legacy JSON blob; once it is complete the rows above cover every hour.
      if (!this.bucketColumnsComplete) {
        for (const row of this.db.prepare("SELECT payload FROM buckets WHERE at>=? AND at<?").all(firstFull, fullEnd) as Array<{ payload: string }>) {
          for (const model of decode(row.payload)?.models?.keys() ?? []) found.add(String(model));
        }
      }
    }
    // The two partial hours at the window edges live in the raw entries only.
    for (const trace of edge) if (visible(trace) && trace.model) found.add(trace.model);
    return [...found].sort((left, right) => left.localeCompare(right));
  }

  /**
   * Prompt and completion tokens per account, from the hourly usage rollups.
   * The carbon report needs one pair of numbers per runtime and day; reading the
   * raw entries for that day materialises every trace across the worker boundary
   * (~2 s on a production index) for the same eight numbers.
   */
  accountTokens(args: Filter): Array<{ accountId: string; promptTokens: number; completionTokens: number }> {
    const { firstFull, fullEnd, edge } = this.edgeAndHours(args);
    const totals = new Map<string, { promptTokens: number; completionTokens: number }>();
    const add = (accountId: unknown, prompt: unknown, completion: unknown) => {
      if (typeof accountId !== "string" || !accountId) return;
      const row = totals.get(accountId) ?? { promptTokens: 0, completionTokens: 0 };
      row.promptTokens += Math.max(0, Number(prompt) || 0);
      row.completionTokens += Math.max(0, Number(completion) || 0);
      totals.set(accountId, row);
    };
    if (firstFull < fullEnd) {
      for (const row of this.db.prepare("SELECT payload FROM usage_buckets WHERE at>=? AND at<? ORDER BY at,key").iterate(firstFull, fullEnd) as Iterable<{ payload: string }>) {
        const rollup = JSON.parse(row.payload);
        if (!matches(rollup.meta ?? {}, args)) continue;
        add(rollup.meta?.accountId, rollup.usage?.promptTokens, rollup.usage?.completionTokens);
      }
    }
    // The two partial hours at the window edges only exist as raw entries.
    for (const trace of edge) {
      if (!attempt(trace)) continue;
      add(trace.accountId, trace.tokensInput, trace.tokensOutput);
    }
    return [...totals.entries()]
      .map(([accountId, row]) => ({ accountId, ...row }))
      .sort((left, right) => left.accountId.localeCompare(right.accountId));
  }

  usage(args: Filter) {
    const { firstFull, fullEnd, edge } = this.edgeAndHours(args);
    const global = createUsageAggregate();
    const dimensions = [
      new Map<string, UsageAggregate>(),
      new Map<string, UsageAggregate>(),
      new Map<string, UsageAggregate>(),
      // Per-model totals feed the carbon recap, which compares every served
      // model with an administrator-chosen equivalent on another provider.
      new Map<string, UsageAggregate>(),
    ];
    const keyMeta = new Map<string, { application?: string; keyPreview?: string }>();
    const projects = new Map<string, { meta: TraceEntry; usage: MutableUsage; models: Map<string, MutableUsage>; firstAt?: number; lastAt?: number }>();
    // API keys need the same money/percentile dimensions as projects, which the
    // plain UsageAggregate does not carry.
    const apiKeys = new Map<string, { usage: MutableUsage; firstAt?: number; lastAt?: number }>();
    const merge = (r: Rollup) => {
      if (!matches(r.meta, args)) return;
      mergeUsage(global, r.usage);
      const keys = [
        r.meta.accountId ?? "unknown",
        r.meta.route ?? "unknown",
        r.meta.application ?? "unattributed",
        r.meta.model ?? "unknown",
      ];
      dimensions.forEach((map, i) => { const agg = map.get(keys[i]) ?? createUsageAggregate(); mergeUsage(agg, r.usage); map.set(keys[i], agg); });
      const keyId = r.meta.apiKeyId ?? "unattributed";
      const known = keyMeta.get(keyId);
      if (!known) keyMeta.set(keyId, { application: r.meta.application, keyPreview: r.meta.apiKeyPreview });
      else if (!known.keyPreview && r.meta.apiKeyPreview) known.keyPreview = r.meta.apiKeyPreview;
      const key = r.meta.projectId ?? "unattributed";
      const p = projects.get(key) ?? { meta: r.meta, usage: emptyUsage(), models: new Map<string, MutableUsage>() };
      mergeProject(p.usage, r.project);
      const model = r.meta.model || "unknown"; const m = p.models.get(model) ?? emptyUsage(); mergeProject(m, r.project); p.models.set(model, m);
      p.firstAt = Math.min(p.firstAt ?? MAX, r.usage.firstAt ?? MAX); p.lastAt = Math.max(p.lastAt ?? MIN, r.usage.lastAt ?? MIN);
      projects.set(key, p);
      const k = apiKeys.get(keyId) ?? { usage: emptyUsage() };
      mergeProject(k.usage, r.project);
      k.firstAt = Math.min(k.firstAt ?? MAX, r.usage.firstAt ?? MAX); k.lastAt = Math.max(k.lastAt ?? MIN, r.usage.lastAt ?? MIN);
      apiKeys.set(keyId, k);
    };
    if (args.userId) {
      // User-scoped views bypass global rollups and aggregate the owner's
      // traces directly, so a filter can never leak another user's bucket.
      for (const t of this.range(args)) if (visible(t) && attempt(t)) { const usage = createUsageAggregate(); addTraceToAggregate(usage, t); const project = emptyUsage(); addTrace(project, t); merge({ meta: t, usage, project, sessionAttempts: sessionKeyOf(t) ? 1 : 0 }); }
    } else {
      for (const row of this.db.prepare("SELECT payload FROM usage_buckets WHERE at>=? AND at<? ORDER BY at,key").iterate(firstFull, fullEnd) as Iterable<any>) merge(JSON.parse(row.payload));
      for (const t of edge) if (attempt(t)) { const usage = createUsageAggregate(); addTraceToAggregate(usage, t); const project = emptyUsage(); addTrace(project, t); merge({ meta: t, usage, project, sessionAttempts: sessionKeyOf(t) ? 1 : 0 }); }
    }
    const by = (i: number, label: string) => [...dimensions[i]].map(([key, agg]) => ({ [label]: key, ...finalizeAggregate(agg) })).sort((a, b) => b.requests - a.requests);
    const byProject = [...projects].map(([projectId, p]) => ({ projectId, projectName: p.meta.projectName, projectRemote: p.meta.projectRemote, firstAt: p.firstAt, lastAt: p.lastAt, ...finalizeUsage(p.usage), models: [...p.models].map(([model, value]) => ({ model, ...finalizeUsage(value) })).sort((a,b) => b.costUsd-a.costUsd || b.requests-a.requests) })).sort((a,b) => b.costUsd-a.costUsd || b.requests-a.requests);
    const [since, until] = bounds(args);
    const tracesEvaluated = (args.userId
      ? this.db.prepare("SELECT count(*) AS n FROM entries WHERE at>=? AND at<=? AND user_id=?").get(since, until, args.userId)
      : this.db.prepare("SELECT count(*) AS n FROM entries WHERE at>=? AND at<=?").get(since, until) as any).n;
    const byApiKey = [...apiKeys]
      .map(([apiKeyId, k]) => {
        const meta = apiKeyId === "unattributed" ? {} : (keyMeta.get(apiKeyId) ?? {});
        return { apiKeyId, ...meta, firstAt: k.firstAt, lastAt: k.lastAt, ...finalizeUsage(k.usage) };
      })
      .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests || a.apiKeyId.localeCompare(b.apiKeyId));
    return { totals: finalizeAggregate(global), byAccount: by(0, "accountId"), byRoute: by(1, "route"), byApplication: by(2, "application"), byModel: by(3, "model"), byProject, byApiKey, tracesEvaluated, tracesMatched: global.requests };
  }

  /** Oversized sessions spill turn state to SQLite instead of growing a JS map without limit. */
  private sessionReport(args: Filter, key: string, scope: string): any {
    const [since,until]=bounds(args);
    const n=(this.db.prepare("SELECT count(*) AS n FROM entries WHERE session_key=? AND at>=? AND at<=?").get(key,since,until) as any).n;
    if(n<=10000) return aggregateSessionUsage(this.range(args,"AND session_key=? ORDER BY at,id",[key])).sessions[0];
    const state=this.db.prepare("SELECT revision,until_ms,meta FROM session_turn_states WHERE scope=? AND session_key=?").get(scope,key) as any;
    const rebuild=!state || until<state.until_ms;
    const readTurn=this.db.prepare("SELECT payload FROM stored_session_turns WHERE scope=? AND session_key=? AND id=?");
    const writeTurn=this.db.prepare("INSERT OR REPLACE INTO stored_session_turns VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    let meta:TraceEntry|undefined=rebuild?undefined:JSON.parse(state.meta);
    this.db.transaction(()=>{
      if(rebuild)this.db.prepare("DELETE FROM stored_session_turns WHERE scope=? AND session_key=?").run(scope,key);
      let lastAt=MIN,lastId="";
      for(;;) {
        // New revisions include late arrivals; advancing time also admits events
        // previously indexed beyond this report's upper bound.
        const delta=rebuild?"":" AND (id IN (SELECT id FROM entry_revisions WHERE revision>?) OR at>?)";
        const params=rebuild?[key,lastAt,lastId]:[key,state.revision,state.until_ms,lastAt,lastId];
        const page=[...this.range({...args,sinceMs:Math.max(since,lastAt)},"AND session_key=?"+delta+" AND (at,id)>(?,?) ORDER BY at,id LIMIT 256",params)];
        if(!page.length)break;
        for(const t of page){
          lastAt=t.at;lastId=t.id;if(!attempt(t))continue;
          meta??=t;meta.application??=t.application;meta.projectId??=t.projectId;meta.projectName??=t.projectName;
          const turnId=t.clientRequestId??t.id;
          const row=readTurn.get(scope,key,turnId) as any;
          const turn=row?JSON.parse(row.payload):createTurn(t,turnId);
          addTraceToTurn(turn,t);
          writeTurn.run(scope,key,turnId,JSON.stringify(turn),turn.at,turn.lastAt,turn.inputTokens,turn.cachedInputTokens,turn.cacheWriteTokens,turn.outputTokens,turn.totalTokens,turn.costUsd,turn.costUsdWithoutCache,Number(turn.isError),turn.model??null,turn.provider??null);
        }
      }
      if(meta)this.db.prepare("INSERT OR REPLACE INTO session_turn_states VALUES (?,?,?,?,?)").run(scope,key,this.status.indexed,until,JSON.stringify(meta));
    })();
    // A scoped view lets exact medians/counters use SQLite without loading turns.
    // quote() is SQLite's own literal encoder, never interpolated user SQL.
    const quote=(value:string)=>(this.db.prepare("SELECT quote(?) AS value").get(value) as any).value;
    this.db.exec(`DROP VIEW IF EXISTS temp.large_session_turns; CREATE TEMP VIEW large_session_turns AS SELECT id,payload,at,last_at AS lastAt,input_tokens AS inputTokens,cached_input AS cachedInputTokens,cache_write AS cacheWriteTokens,output_tokens AS outputTokens,total_tokens AS totalTokens,cost AS costUsd,cost_without AS costUsdWithoutCache,is_error AS isError,model,provider FROM stored_session_turns WHERE scope=${quote(scope)} AND session_key=${quote(key)};`);
    if(!meta)return;
    const field=(name:string)=>`"${name}"`;
    const sums=["inputTokens","cachedInputTokens","cacheWriteTokens","outputTokens","totalTokens","costUsd","costUsdWithoutCache"];
    const totals=this.db.prepare(`SELECT count(*) AS turns,${sums.map(name=>`COALESCE(sum(${field(name)}),0) AS ${name}`).join(",")},sum(inputTokens>0) AS measured,sum(cachedInputTokens>0) AS hits,sum(inputTokens>0 AND cachedInputTokens=0) AS misses,sum(cacheWriteTokens>0) AS writes,sum(isError=1) AS errors,max(inputTokens) AS maxInput FROM large_session_turns`).get() as any;
    const knownCounts:Record<string,number>={"1":totals.turns,[`${field("inputTokens")}>0`]:totals.measured,[`${field("cachedInputTokens")}>0`]:totals.hits,[`${field("inputTokens")}>0 AND ${field("cachedInputTokens")}=0`]:totals.misses,[`${field("cacheWriteTokens")}>0`]:totals.writes,[`${field("isError")}=1`]:totals.errors};
    const count=(condition="1")=>knownCounts[condition]??(this.db.prepare(`SELECT count(*) AS n FROM large_session_turns WHERE ${condition}`).get() as any).n;
    const sum=(name:string)=>totals[name] as number;
    const median=(name:string,condition="1")=>{const n=count(condition);if(!n)return undefined;return (this.db.prepare(`SELECT avg(value) AS n FROM (SELECT ${field(name)} AS value FROM large_session_turns WHERE ${condition} ORDER BY value LIMIT ? OFFSET ?)`).get(n%2?1:2,Math.floor((n-1)/2)) as any).n;};
    const turn=(condition:string,order:string)=>{const r=this.db.prepare(`SELECT payload FROM large_session_turns WHERE ${condition} ORDER BY ${field("at")} ${order},id ${order} LIMIT 1`).get() as any;return r?JSON.parse(r.payload):undefined;};
    const first=turn("1","ASC"),last=turn("1","DESC"),initial=turn(`${field("inputTokens")}>0`,"ASC"),final=turn(`${field("inputTokens")}>0`,"DESC");
    const models=(this.db.prepare(`SELECT ${field("model")} AS model,count(*) AS n FROM large_session_turns WHERE ${field("model")} IS NOT NULL GROUP BY model ORDER BY n DESC,model`).all() as any[]).map(r=>r.model);
    const measured=`${field("inputTokens")}>0`;
    const growthN=Math.max(0,count(measured)-1);
    const medianGrowth=growthN?(this.db.prepare(`SELECT avg(value) AS n FROM (SELECT value FROM (SELECT ${field("inputTokens")}-lag(${field("inputTokens")}) OVER (ORDER BY ${field("at")},id) AS value FROM large_session_turns WHERE ${measured}) WHERE value IS NOT NULL ORDER BY value LIMIT ? OFFSET ?)`).get(growthN%2?1:2,Math.floor((growthN-1)/2)) as any).n:undefined;
    const inputTokens=sum("inputTokens"),cachedInputTokens=sum("cachedInputTokens"),costUsd=sum("costUsd"),costUsdWithoutCache=sum("costUsdWithoutCache");
    return {sessionKey:key,application:meta.application,projectId:meta.projectId,projectName:meta.projectName,provider:last.provider,models,turns:count(),firstAt:first.at,lastAt:last.lastAt,durationMs:Math.max(0,last.lastAt-first.at),initialInputTokens:initial?.inputTokens,initialInputTokenBucket:ttftInputTokenBucket(initial?.inputTokens),inputTokens,cachedInputTokens,cacheWriteTokens:sum("cacheWriteTokens"),outputTokens:sum("outputTokens"),totalTokens:sum("totalTokens"),medianInputTokens:median("inputTokens",measured),maxInputTokens:initial?totals.maxInput:undefined,medianOutputTokens:median("outputTokens",measured),cachedInputRatio:inputTokens?Math.max(0,Math.min(1,cachedInputTokens/inputTokens)):undefined,cacheHitTurns:count(`${field("cachedInputTokens")}>0`),cacheMissTurns:count(`${field("inputTokens")}>0 AND ${field("cachedInputTokens")}=0`),cacheWriteTurns:count(`${field("cacheWriteTokens")}>0`),contextGrowthTokens:initial&&final?final.inputTokens-initial.inputTokens:undefined,medianTurnGrowthTokens:medianGrowth,errorTurns:count(`${field("isError")}=1`),costUsd,costUsdWithoutCache,cacheSavingsUsd:Math.max(0,costUsdWithoutCache-costUsd)};
  }

  sessions(args: Filter & { limit?: number; offset?: number }) {
    // Recompute only sessions touched since the last durable report for this window.
    // A rolling live window reuses its scope until its lower bound changes.
    const [since, until] = bounds(args);
    const scope = JSON.stringify([since, args.application ?? "", args.projectId ?? "", args.apiKeyId ?? "", args.userId ?? ""]);
    const previous = this.db.prepare("SELECT revision,until_ms FROM session_scopes WHERE scope=?").get(scope) as any;
    const rebuild = !previous || until < previous.until_ms;
    this.db.exec("CREATE TEMP TABLE IF NOT EXISTS changed_sessions (key TEXT PRIMARY KEY); DELETE FROM changed_sessions;");
    if (rebuild) {
      this.db.prepare("DELETE FROM session_reports WHERE scope=?").run(scope);
      this.db.prepare("INSERT OR IGNORE INTO changed_sessions SELECT DISTINCT session_key FROM entries WHERE at>=? AND at<=? AND session_key IS NOT NULL" + (args.userId ? " AND user_id=?" : "")).run(since, until, ...(args.userId ? [args.userId] : []));
    } else {
      this.db.prepare("INSERT OR IGNORE INTO changed_sessions SELECT key FROM session_dirty WHERE revision>?").run(previous.revision);
      this.db.prepare("INSERT OR IGNORE INTO changed_sessions SELECT DISTINCT session_key FROM entries WHERE at>? AND at<=? AND session_key IS NOT NULL" + (args.userId ? " AND user_id=?" : "")).run(Math.max(since-1, previous.until_ms), until, ...(args.userId ? [args.userId] : []));
    }
    let lastKey = "";
    // The report payload and its aggregate columns are written together, so a
    // reader never falls back to json_extract() when this row is rewritten.
    const writeReport = this.db.prepare("INSERT OR REPLACE INTO session_reports(scope,key,payload,cost,turns,last_at,input_tokens,cached_input_tokens,output_tokens,cache_hit_turns,cache_write_tokens,cache_savings_usd,initial_input_tokens,initial_input_token_bucket) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    const deleteReport = this.db.prepare("DELETE FROM session_reports WHERE scope=? AND key=?");
    for (;;) {
      const keys = this.db.prepare("SELECT key FROM changed_sessions WHERE key>? ORDER BY key LIMIT 256").all(lastKey) as {key:string}[];
      if (!keys.length) break;
      for (const {key} of keys) {
        lastKey = key;
      const session=this.sessionReport(args,key,scope);
      if(session) writeReport.run(scope,session.sessionKey,JSON.stringify(session),session.costUsd,session.turns,session.lastAt,
        session.inputTokens ?? 0, session.cachedInputTokens ?? 0, session.outputTokens ?? 0,
        session.cacheHitTurns ?? 0, session.cacheWriteTokens ?? 0, session.cacheSavingsUsd ?? 0,
        session.initialInputTokens ?? null, session.initialInputTokenBucket ?? null);
      else deleteReport.run(scope,key);
    }
    }
    // Publish the revision only after all reports commit; interrupted refreshes are replayable.
    this.db.prepare("INSERT OR REPLACE INTO session_scopes VALUES (?,?,?,?)").run(scope,this.status.indexed,until,Date.now());
    for(const row of this.db.prepare("SELECT scope FROM session_scopes ORDER BY accessed DESC LIMIT -1 OFFSET 4").all() as any[]) {
      this.db.prepare("DELETE FROM session_reports WHERE scope=?").run(row.scope);
      this.db.prepare("DELETE FROM session_scopes WHERE scope=?").run(row.scope);
      this.db.prepare("DELETE FROM stored_session_turns WHERE scope=?").run(row.scope);
      this.db.prepare("DELETE FROM session_turn_states WHERE scope=?").run(row.scope);
    }
    // Coverage uses the same incremental hourly rollups; no COUNT/JSON scan of lifetime history.
    let totalAttempts=0,attempts=0;
    if (args.userId) {
      // Exact owner coverage without touching global hourly rollups.
      for (const t of this.range(args)) { if(!attempt(t))continue;totalAttempts++;if(sessionKeyOf(t))attempts++; }
    } else {
      const window=this.edgeAndHours(args);
      for(const row of this.db.prepare("SELECT payload FROM usage_buckets WHERE at>=? AND at<?").iterate(window.firstFull,window.fullEnd) as Iterable<any>) {
        const r:Rollup=JSON.parse(row.payload);if(!matches(r.meta,args))continue;
        totalAttempts+=r.usage.requests;attempts+=r.sessionAttempts;
      }
      for(const t of window.edge) {if(!attempt(t))continue;totalAttempts++;if(sessionKeyOf(t))attempts++;}
    }
    // Every aggregate reads a real column written with the payload above. The
    // only sorts left are over one scope's session rows (a few thousand at
    // most), never over extracted JSON, so the in-memory temp store suffices.
    const totals = this.db.prepare(`SELECT count(*) AS total,
      COALESCE(sum(turns),0) AS turns, COALESCE(sum(input_tokens),0) AS input_tokens,
      COALESCE(sum(cached_input_tokens),0) AS cached_input_tokens, COALESCE(sum(cache_hit_turns),0) AS cache_hit_turns,
      COALESCE(sum(cache_write_tokens),0) AS cache_write_tokens, COALESCE(sum(output_tokens),0) AS output_tokens,
      COALESCE(sum(cost),0) AS cost, COALESCE(sum(cache_savings_usd),0) AS cache_savings,
      count(initial_input_tokens) AS initial_count FROM session_reports WHERE scope=?`).get(scope) as any;
    const median = (column: string, n: number) => {
      if (!n) return undefined;
      return (this.db.prepare(`SELECT avg(value) AS n FROM (SELECT ${column} AS value FROM session_reports WHERE scope=? AND ${column} IS NOT NULL ORDER BY value LIMIT ? OFFSET ?)`).get(scope, n % 2 ? 1 : 2, Math.floor((n - 1)/2)) as any).n as number;
    };
    const total = totals.total as number;
    const buckets: Record<string, number> = { lt1k: 0, "1k-8k": 0, "8k-32k": 0, "32k-64k": 0, "64k-128k": 0, "128k-plus": 0, unknown: 0 };
    for (const r of this.db.prepare("SELECT initial_input_token_bucket AS key, count(*) AS n FROM session_reports WHERE scope=? GROUP BY 1").all(scope) as any[]) buckets[r.key] = r.n;
    const turns=totals.turns, inputTokens=totals.input_tokens, cachedInputTokens=totals.cached_input_tokens, cacheHitTurns=totals.cache_hit_turns;
    const summary = { sessions: total, turns, attempts, totalAttempts, coverage: totalAttempts ? attempts/totalAttempts : 0, initialInputTokensMedian: median("initial_input_tokens", totals.initial_count), initialInputTokenBuckets: buckets, turnsPerSessionMedian: median("turns", total) ?? 0, cachedInputRatio: inputTokens ? Math.max(0,Math.min(1,cachedInputTokens/inputTokens)) : undefined, cacheHitTurns, cacheHitRatio: turns ? cacheHitTurns/turns : 0, inputTokens, cachedInputTokens, cacheWriteTokens: totals.cache_write_tokens, outputTokens: totals.output_tokens, costUsd: totals.cost, cacheSavingsUsd: totals.cache_savings };
    const sessions = (this.db.prepare("SELECT payload FROM session_reports WHERE scope=? ORDER BY cost DESC, turns DESC, last_at DESC, key LIMIT ? OFFSET ?").all(scope, Math.max(1,Math.min(500,args.limit ?? 100)), Math.max(0,args.offset ?? 0)) as any[]).map(r=>JSON.parse(r.payload));
    return { summary, total, sessions };
  }

  private turns(args: Filter & {sessionKey:string;limit?:number;offset?:number}) {
    const [since,until]=bounds(args);
    const limit=Math.max(1,Math.min(500,Math.floor(args.limit??200)));
    const offset=Math.max(0,Math.floor(args.offset??0));
    // A key or user filter must constrain the turn count and the page, not only each turn body.
    const keyClause = args.apiKeyId ? " AND api_key=?" : "";
    const keyParams = args.apiKeyId ? [args.apiKeyId] : [];
    const userClause = args.userId ? " AND user_id=?" : "";
    const userParams = args.userId ? [args.userId] : [];
    const clause=`session_key=? AND at>=? AND at<=? AND (kind IS NULL OR kind='upstream-attempt')${keyClause}${userClause}`;
    const total=(this.db.prepare(`SELECT count(DISTINCT turn_id) AS n FROM entries WHERE ${clause}`).get(args.sessionKey,since,until,...keyParams,...userParams) as any).n;
    const keys=this.db.prepare(`SELECT turn_id FROM entries WHERE ${clause} GROUP BY turn_id ORDER BY min(at),turn_id LIMIT ? OFFSET ?`).all(args.sessionKey,since,until,...keyParams,...userParams,limit,offset) as {turn_id:string}[];
    if (!keys.length) return {turns:[],total,limit,offset};
    // One stream for the whole page: the per-turn loop read the same rows, and
    // sessionTurnsFor re-sorts turns by their first `at`, so ordering is equal.
    const placeholders=keys.map(()=>"?").join(",");
    const turns=sessionTurnsFor(this.range(args,`AND session_key=? AND turn_id IN (${placeholders}) ORDER BY at,id`,[args.sessionKey,...keys.map(key=>key.turn_id)]),args.sessionKey);
    return {turns,total,limit,offset};
  }

  /**
   * Completed, identity-attributed traces after an accounting cursor. The
   * revision ledger is append-only and committed with the entry, so a batch is
   * replayable without scanning the whole history.
   */
  private userUsage(args: { after?: number; limit?: number }) {
    const after = Math.max(0, Math.floor(Number(args.after) || 0));
    const limit = Math.min(Math.max(1, Math.floor(Number(args.limit) || 200)), 2000);
    const rows = this.db.prepare(
      `SELECT e.payload AS payload, r.revision AS revision
         FROM entry_revisions r
         JOIN entries e ON e.id = r.id
        WHERE r.revision > ? AND e.user_id IS NOT NULL
        ORDER BY r.revision
        LIMIT ?`,
    ).all(after, limit) as Array<{ payload: string; revision: number }>;
    const traces: TraceEntry[] = [];
    let next = after;
    // A short batch has read the ledger to its end, so the cursor also moves past
    // traces without a user. Otherwise a gateway without members rereads its whole
    // history on every pass.
    if (rows.length < limit) {
      const ledger = this.db.prepare("SELECT max(revision) AS newest FROM entry_revisions").get() as { newest: number | null };
      next = Math.max(next, ledger.newest ?? 0);
    }
    for (const row of rows) {
      next = Math.max(next, Number(row.revision) || 0);
      let trace: TraceEntry;
      try { trace = JSON.parse(row.payload); } catch { continue; }
      if (!trace || typeof trace.status !== "number" || trace.status < 200) continue;
      traces.push(trace);
    }
    return { next, traces, count: rows.length };
  }

  /** Last activity per API-key identity, without building any usage dimension. */
  /**
   * Last activity per API key. Only provider attempts count, exactly like the
   * legacy fallback: a key that only lists models must not look "used".
   * Hidden routes never reach the index (the tracing middleware drops them), so
   * no route filter is needed here.
   */
  private outputTotal(): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(tokens_output), 0) AS total FROM bucket_counters")
      .get() as { total: number } | undefined;
    return Number(row?.total ?? 0);
  }

  private keyLastUsed(): Record<string, number> {
    const result: Record<string, number> = {};
    const direct = this.db
      .prepare("SELECT api_key AS apiKey, at FROM api_key_last_used")
      .all() as Array<{ apiKey: string; at: number }>;
    if (direct.length) {
      for (const row of direct) result[row.apiKey] = Number(row.at);
      return result;
    }
    // A database that has not run the one-time backfill yet still answers, at
    // the cost of one grouped scan.
    const rows = this.db
      .prepare(
        "SELECT api_key AS apiKey, max(at) AS at FROM entries WHERE api_key IS NOT NULL AND (kind IS NULL OR kind = 'upstream-attempt') GROUP BY api_key",
      )
      .all() as Array<{ apiKey: string; at: number }>;
    for (const row of rows) result[row.apiKey] = Number(row.at);
    return result;
  }

  /**
   * Seed the per-key last-used rows once. Appends keep them current, so this
   * runs at most once per database even when the history is large.
   */
  private backfillApiKeyLastUsed() {
    if (this.db.prepare("SELECT 1 AS present FROM metadata WHERE key='api_key_last_used_v1'").get()) return;
    const rows = this.db
      .prepare(
        "SELECT api_key AS apiKey, max(at) AS at FROM entries WHERE api_key IS NOT NULL AND (kind IS NULL OR kind = 'upstream-attempt') GROUP BY api_key",
      )
      .all() as Array<{ apiKey: string; at: number }>;
    this.db.transaction(() => {
      const put = this.db.prepare(
        "INSERT INTO api_key_last_used(api_key, at) VALUES (?,?) ON CONFLICT(api_key) DO UPDATE SET at = max(at, excluded.at)",
      );
      for (const row of rows) put.run(row.apiKey, row.at);
      this.db.prepare("INSERT OR REPLACE INTO metadata VALUES ('api_key_last_used_v1','1')").run();
    })();
  }

  /**
   * One page of the live trace tail. Filters, ordering and counting happen in
   * SQLite; only the requested page is parsed, instead of the whole window.
   */
  private recentPage(args: { limit?: number; offset?: number; sinceMs?: number; untilMs?: number; projectId?: string; userId?: string }) {
    const limit = Math.max(1, Math.min(500, Math.floor(Number(args.limit) || 100)));
    const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
    const clauses = ["mv_hidden_route(json_extract(payload,'$.route')) = 0"];
    const params: unknown[] = [];
    if (typeof args.sinceMs === "number" && Number.isFinite(args.sinceMs)) { clauses.push("json_extract(payload,'$.at') >= ?"); params.push(args.sinceMs); }
    if (typeof args.untilMs === "number" && Number.isFinite(args.untilMs)) { clauses.push("json_extract(payload,'$.at') <= ?"); params.push(args.untilMs); }
    if (typeof args.projectId === "string" && args.projectId.trim()) { clauses.push("json_extract(payload,'$.projectId') = ?"); params.push(args.projectId.trim()); }
    if (typeof args.userId === "string" && args.userId.trim()) { clauses.push("json_extract(payload,'$.userId') = ?"); params.push(args.userId.trim()); }
    const where = clauses.join(" AND ");
    const total = Number((this.db.prepare(`SELECT count(*) AS n FROM recent WHERE ${where}`).get(...params) as any)?.n ?? 0);
    const rows = this.db.prepare(`SELECT payload FROM recent WHERE ${where} ORDER BY json_extract(payload,'$.at') DESC, seq ASC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Array<{ payload: string }>;
    return { items: rows.map(row => stripConversationBody(JSON.parse(row.payload) as TraceEntry)), total };
  }

  query(action: string, args: any): any {
    if (action === "append") { this.append(args.entries); return; }
    if (action === "status") return this.status;
    if (this.repricing) throw new Error("Analytics cost backfill is in progress");
    if (this.retyping) throw new Error("Analytics API-key backfill is in progress");
    if (action === "recent") return (this.db.prepare("SELECT payload FROM recent ORDER BY seq").all() as any[]).map(r=>JSON.parse(r.payload));
    if (action === "recent-page") return this.recentPage(args);
    if (action === "key-last-used") return this.keyLastUsed();
    // Lifetime generated output tokens. The menu-bar app needs this one number
    // and used to pay for a full unbounded report (1.7 s on the production
    // index) every minute; this is a single scan of the hourly counter rows.
    if (action === "output-total") return this.outputTotal();
    if (action === "trace") { const row=this.db.prepare("SELECT payload FROM recent WHERE id=?").get(args.id) as any; return row ? JSON.parse(row.payload) : null; }
    // Per-user quota accounting reads the index because the Rust edge owns the
    // journal: the in-process completion callback never sees those traces.
    if (action === "user-usage") return this.userUsage(args);
    if (action === "user-usage-cursor") return Number((this.db.prepare("SELECT value FROM metadata WHERE key='user_usage_cursor'").get() as any)?.value ?? 0);
    if (action === "set-user-usage-cursor") { this.saveMeta("user_usage_cursor", String(Math.max(0, Math.floor(Number(args.value) || 0)))); return true; }
    if (action === "range") return [...this.range(args)];
    const key = JSON.stringify([action,args]); const cached = this.cache.get(key);
    if (cached && cached.generation === this.generation && cached.expires > Date.now()) {
      // Map insertion order is the reuse order: move a hit to the tail.
      this.cache.delete(key); this.cache.set(key, cached);
      return cached.value;
    }
    let value: any;
    if (action === "stats") value=this.stats(args);
    else if (action === "models") value=this.models(args);
    else if (action === "account-tokens") value=this.accountTokens(args);
    else if (action === "module-analytics") value=this.moduleAnalytics(args);
    else if (action === "usage") value=this.usage(args);
    else if (action === "sessions") value=this.sessions(args);
    else if (action === "turns") value=this.turns(args);
    else if (action === "anonymous") {
      const totals=new Map<string,number>();
      for(const row of this.db.prepare("SELECT payload FROM entries WHERE completed_at>=? AND completed_at<?").iterate(args.sinceMs,args.untilMs) as Iterable<any>) { const t:TraceEntry=JSON.parse(row.payload); if(t.lifecycleState!=="completed" || t.isError) continue; const model=args.modelAllowlist[t.requestedModel ?? t.model ?? ""]; if(!model)continue; const n=Math.max(0,Math.floor(t.tokensOutput??0)); if(n)totals.set(model,Math.min(1_000_000_000,(totals.get(model)??0)+n)); }
      value=[...totals].map(([modelId,outputTokens])=>({modelId,outputTokens})).sort((a,b)=>b.outputTokens-a.outputTokens||a.modelId.localeCompare(b.modelId));
    } else if (action === "community") {
      value=[];for(const row of this.db.prepare("SELECT payload FROM entries WHERE completed_at>=? AND completed_at<? ORDER BY completed_at").iterate(args.sinceMs,args.untilMs) as Iterable<any>) { const t=JSON.parse(row.payload);if(t.lifecycleState!=="completed"|| !["local","personal-cluster"].includes(t.executionLocation))continue; const {lifecycleState,isError,provider,model,requestedModel,resolvedModel,executionLocation,latencyMs,ttftMs,tokensInput,tokensOutput,tokensInputCached,tokensReasoning}=t;value.push({lifecycleState,isError,provider,model,requestedModel,resolvedModel,executionLocation,latencyMs,ttftMs,tokensInput,tokensOutput,tokensInputCached,tokensReasoning});if(value.length>=args.limit)break; }
    } else throw new Error(`Unknown analytics query: ${action}`);
    // TTL-only invalidation: inserts no longer wipe reports, so dashboard polls
    // between writes are served from this small LRU. The generation guard only
    // moves when a one-off backfill rewrites history and clears the cache.
    const ttl = CACHE_TTL_MS[action] ?? 2000;
    while (this.cache.size >= CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    this.cache.set(key,{generation:this.generation,expires:Date.now()+ttl,value});return value;
  }

  async close() { if (this.closed) return; this.stopped=true; await this.scanning; if (this.closed) return; this.closed=true; this.db.pragma("wal_checkpoint(TRUNCATE)"); this.db.close(); }
}
