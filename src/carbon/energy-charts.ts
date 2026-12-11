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

  return {
    get intervalMs() {
      return interval;
    },
    async fetchDay(country: string, date: string): Promise<CarbonSnapshotResult> {
      for (let attempt = 0; ; attempt += 1) {
        await wait();
        try {
          const response = await fetchImpl(publicPowerUrl(country, date), {
            headers: { accept: "application/json", "user-agent": "MultiVibe carbon accounting" },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
          if (response.status === 404) {
            return { ok: false, reason: "no data for this country", status: 404 };
          }
          if (response.status === 429 || response.status >= 500) {
            widen();
            if (attempt < retries) continue;
            return { ok: false, reason: `upstream responded ${response.status}`, status: response.status };
          }
          if (!response.ok) return { ok: false, reason: `upstream responded ${response.status}`, status: response.status };
          narrow();
          let payload: unknown;
          try {
            payload = await response.json();
          } catch {
            return { ok: false, reason: "invalid JSON response" };
          }
          return parsePublicPowerPayload(country, date, payload, now());
        } catch (error) {
          widen();
          if (attempt < retries) continue;
          return { ok: false, reason: error instanceof Error ? error.message : String(error) };
        }
      }
    },
  };
}

export type CarbonFetchClient = ReturnType<typeof createCarbonFetchClient>;
