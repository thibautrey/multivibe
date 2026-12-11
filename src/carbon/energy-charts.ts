import { CARBON_METHODOLOGY, computeCarbonMix, type CarbonMixComputation } from "./emission-factors.js";

export const ENERGY_CHARTS_BASE_URL = "https://api.energy-charts.info";
const DEFAULT_INTERVAL_MINUTES = 15;
const REQUEST_TIMEOUT_MS = 30_000;

export type CarbonSnapshotPayload = CarbonMixComputation & {
  country: string;
  /** Calendar day requested, YYYY-MM-DD (in the bidding zone's local time). */
  date: string;
  /** Resolved grid interval the samples were measured at. */
  intervalMinutes: number;
  timezone?: string;
  resolution?: string;
  source: "energy-charts";
  methodology: string;
  fetchedAt: number;
};

export type CarbonSnapshotResult =
  | { ok: true; snapshot: CarbonSnapshotPayload }
  | { ok: false; reason: string; status?: number };

type PublicPowerPayload = {
  country?: string;
  timezone?: string;
  resolution?: string;
  interval_minutes?: number;
  data?: Array<{ timestamp?: string; values?: Record<string, unknown> }>;
};

function finiteIntervalMinutes(value: unknown): number {
  const minutes = Number(value);
  return Number.isFinite(minutes) && minutes > 0 && minutes <= 24 * 60
    ? minutes
    : DEFAULT_INTERVAL_MINUTES;
}

/** Turn one `v2/public_power` response body into a storeable snapshot. */
export function parsePublicPowerPayload(
  country: string,
  date: string,
  payload: unknown,
  fetchedAt = Date.now(),
): CarbonSnapshotResult {
  if (!payload || typeof payload !== "object") {
    return { ok: false, reason: "malformed response" };
  }
  const body = payload as PublicPowerPayload;
  if (typeof body === "object" && "error" in body) {
    return { ok: false, reason: String((body as { error?: unknown }).error ?? "api error") };
  }
  const rows = Array.isArray(body.data) ? body.data : [];
  if (rows.length === 0) return { ok: false, reason: "no production data for this day" };
  const intervalMinutes = finiteIntervalMinutes(body.interval_minutes);
  const samples: Array<Record<string, number | null | undefined>> = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const values = row.values;
    if (!values || typeof values !== "object") continue;
    const numeric: Record<string, number | null | undefined> = {};
    for (const [series, value] of Object.entries(values)) {
      numeric[series] = typeof value === "number" ? value : null;
    }
    samples.push(numeric);
  }
  if (samples.length === 0) return { ok: false, reason: "no production series in response" };
  const mix = computeCarbonMix(samples, intervalMinutes);
  if (mix.gramsPerKwh === null) {
    return { ok: false, reason: "no generation reported for this day" };
  }
  return {
    ok: true,
    snapshot: {
      ...mix,
      country,
      date,
      intervalMinutes,
      timezone: typeof body.timezone === "string" ? body.timezone : undefined,
      resolution: typeof body.resolution === "string" ? body.resolution : undefined,
      source: "energy-charts",
      methodology: CARBON_METHODOLOGY,
      fetchedAt,
    },
  };
}

export function publicPowerUrl(country: string, date: string): string {
  const url = new URL(`${ENERGY_CHARTS_BASE_URL}/v2/public_power`);
  url.searchParams.set("country", country);
  url.searchParams.set("start", date);
  url.searchParams.set("end", date);
  return url.toString();
}

export function publicPowerRangeUrl(country: string, from: string, to: string): string {
  const url = new URL(`${ENERGY_CHARTS_BASE_URL}/v2/public_power`);
  url.searchParams.set("country", country);
  url.searchParams.set("start", from);
  url.searchParams.set("end", to);
  return url.toString();
}

/**
 * Split a multi-day `v2/public_power` response into one snapshot per calendar
 * day. One request covers a whole backfill window, which keeps a month of
 * history inside the public rate limit instead of thousands of requests.
 */
export function parsePublicPowerRange(
  country: string,
  payload: unknown,
  fetchedAt = Date.now(),
): Map<string, CarbonSnapshotResult> {
  const byDay = new Map<string, Record<string, number | null | undefined>[]>();
  const results = new Map<string, CarbonSnapshotResult>();
  if (!payload || typeof payload !== "object" || "error" in (payload as object)) {
    return results;
  }
  const body = payload as PublicPowerPayload;
  const intervalMinutes = finiteIntervalMinutes(body.interval_minutes);
  for (const row of Array.isArray(body.data) ? body.data : []) {
    if (!row || typeof row !== "object") continue;
    const timestamp = typeof row.timestamp === "string" ? row.timestamp : "";
    const date = timestamp.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const values = row.values;
    if (!values || typeof values !== "object") continue;
    const numeric: Record<string, number | null | undefined> = {};
    for (const [series, value] of Object.entries(values)) {
      numeric[series] = typeof value === "number" ? value : null;
    }
    const bucket = byDay.get(date) ?? [];
    bucket.push(numeric);
    byDay.set(date, bucket);
  }
  for (const [date, samples] of byDay) {
    const mix = computeCarbonMix(samples, intervalMinutes);
    if (mix.gramsPerKwh === null) {
      results.set(date, { ok: false, reason: "no generation reported for this day" });
      continue;
    }
    results.set(date, {
      ok: true,
      snapshot: {
        ...mix,
        country,
        date,
        intervalMinutes,
        timezone: typeof body.timezone === "string" ? body.timezone : undefined,
        resolution: typeof body.resolution === "string" ? body.resolution : undefined,
        source: "energy-charts",
        methodology: CARBON_METHODOLOGY,
        fetchedAt,
      },
    });
  }
  return results;
}

/** The public API documents roughly two requests per minute per IP and endpoint. */
export const DEFAULT_REQUEST_INTERVAL_MS = 31_000;
const MAX_REQUEST_INTERVAL_MS = 120_000;
const DEFAULT_THROTTLE_RETRIES = 2;

export type CarbonFetchClientOptions = {
  fetchImpl?: typeof fetch;
  /** Spacing between two requests; the public API throttles per IP. */
  minRequestIntervalMs?: number;
  /** Upper bound of the adaptive spacing, so one sweep still finishes. */
  maxRequestIntervalMs?: number;
  /** Multiplier applied to a throttled or failed spacing. */
  backoffMultiplier?: number;
  /** How many times one day is retried after a 429, a 5xx or a network error. */
  retries?: number;
  now?: () => number;
  /** Injected timer, so tests never wait for the real throttle window. */
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Sequential, self-throttling client for the public Energy-Charts API.
 *
 * Requests are serialized through `wait()`. A 429 or a transient failure widens
 * the spacing (capped) and retries the same day instead of dropping it, and a
 * 404 is a normal "this grid has no data" answer, not an error.
 */
export function createCarbonFetchClient(options: CarbonFetchClientOptions = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseInterval = Math.max(0, options.minRequestIntervalMs ?? DEFAULT_REQUEST_INTERVAL_MS);
  const maxInterval = Math.max(baseInterval, options.maxRequestIntervalMs ?? Math.max(baseInterval, MAX_REQUEST_INTERVAL_MS));
  const backoffMultiplier = Math.max(1, options.backoffMultiplier ?? 2);
  const retries = Math.max(0, Math.trunc(options.retries ?? DEFAULT_THROTTLE_RETRIES));
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms))));
  let nextAllowedAt = 0;
  let interval = baseInterval;

  async function wait() {
    const delay = nextAllowedAt - now();
    if (delay > 0) await sleep(delay);
    nextAllowedAt = now() + interval;
  }

  function widen() {
    interval = Math.min(maxInterval, Math.max(baseInterval, interval) * backoffMultiplier);
  }

  function narrow() {
    interval = Math.max(baseInterval, Math.floor(interval / 2));
  }

  /** One throttled request that retries a 429, a 5xx and a network error. */
  async function request(url: string): Promise<{ payload: unknown } | { error: string; status?: number }> {
    for (let attempt = 0; ; attempt += 1) {
      await wait();
      try {
        const response = await fetchImpl(url, {
          headers: { accept: "application/json", "user-agent": "MultiVibe carbon accounting" },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (response.status === 404) {
          return { error: "no data for this country", status: 404 };
        }
        if (response.status === 429 || response.status >= 500) {
          widen();
          if (attempt < retries) continue;
          return { error: `upstream responded ${response.status}`, status: response.status };
        }
        if (!response.ok) return { error: `upstream responded ${response.status}`, status: response.status };
        narrow();
        try {
          return { payload: await response.json() };
        } catch {
          return { error: "invalid JSON response" };
        }
      } catch (error) {
        widen();
        if (attempt < retries) continue;
        return { error: error instanceof Error ? error.message : String(error) };
      }
    }
  }

  return {
    get intervalMs() {
      return interval;
    },
    async fetchDay(country: string, date: string): Promise<CarbonSnapshotResult> {
      const answer = await request(publicPowerUrl(country, date));
      if ("error" in answer) {
        return { ok: false, reason: answer.error, status: answer.status };
      }
      return parsePublicPowerPayload(country, date, answer.payload, now());
    },
    /** Every day of [from, to] in a single request: the backfill path. */
    async fetchRange(
      country: string,
      from: string,
      to: string,
    ): Promise<Map<string, CarbonSnapshotResult>> {
      const answer = await request(publicPowerRangeUrl(country, from, to));
      if ("error" in answer) {
        const failure: CarbonSnapshotResult = { ok: false, reason: answer.error, status: answer.status };
        return new Map([[from, failure]]);
      }
      return parsePublicPowerRange(country, answer.payload, now());
    },
  };
}
export type CarbonFetchClient = ReturnType<typeof createCarbonFetchClient>;
