import type { SessionsResponse, TracePagination, TraceStats } from "../types";
import { activeLocale, t } from "../i18n/core";

export const TRACE_PAGE_SIZE = 100;
export const CHART_COLORS = ["#147d72", "#45a99c", "#dda15e", "#8d79d6", "#d96270", "#55c7b8", "#efb26f", "#6b7d77"];

export const EMPTY_TRACE_STATS: TraceStats = {
  totals: {
    requests: 0,
    upstreamAttempts: 0,
    retriedRequests: 0,
    recoveredRequests: 0,
    requestsWithUsage: 0,
    requestsWithCost: 0,
    unpricedRequests: 0,
    errors: 0,
    errorRate: 0,
    tokensInput: 0,
    tokensInputCached: 0,
    tokensOutput: 0,
    tokensTotal: 0,
    inferenceTokensPerSecond: 0,
    inferenceRequests: 0,
    costUsd: 0,
    costUsdWithoutCache: 0,
    latencyAvgMs: 0,
  },
  models: [],
  timeseries: [],
  ttftByProviderModel: [],
  accountSelection: {
    attempts: 0,
    rotations: 0,
    maxNearLimit: 0,
    averageHeadroom: undefined,
    reasonCounts: {
      sticky: 0,
      "policy-preferred": 0,
      "quota-headroom": 0,
    },
  },
  moduleAnalytics: {},
};

export const EMPTY_SESSIONS_RESPONSE: SessionsResponse = {
  ok: true,
  coverage: { totalAttempts: 0, identifiedAttempts: 0, ratio: 0 },
  summary: {
    sessions: 0,
    turns: 0,
    attempts: 0,
    totalAttempts: 0,
    coverage: 0,
    initialInputTokensMedian: undefined,
    initialInputTokenBuckets: {
      lt1k: 0,
      "1k-8k": 0,
      "8k-32k": 0,
      "32k-64k": 0,
      "64k-128k": 0,
      "128k-plus": 0,
      unknown: 0,
    },
    turnsPerSessionMedian: 0,
    cachedInputRatio: undefined,
    cacheHitTurns: 0,
    cacheHitRatio: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    cacheSavingsUsd: 0,
  },
  total: 0,
  sessions: [],
};

export const TTFT_BUCKET_ORDER = ["lt1k", "1k-8k", "8k-32k", "32k-64k", "64k-128k", "128k-plus", "unknown"] as const;

export type TtftBucket = (typeof TTFT_BUCKET_ORDER)[number];

export const TTFT_CONTEXT_LABELS: Record<TtftBucket, string> = {
  lt1k: "<1K",
  "1k-8k": "1K–8K",
  "8k-32k": "8K–32K",
  "32k-64k": "32K–64K",
  "64k-128k": "64K–128K",
  "128k-plus": ">128K",
  unknown: "Unknown",
};

export const EMPTY_TRACE_PAGINATION: TracePagination = {
  page: 1,
  pageSize: TRACE_PAGE_SIZE,
  total: 0,
  totalPages: 1,
  hasPrev: false,
  hasNext: false,
};

export const fmt = (ts?: number) => (!ts ? "-" : new Date(ts).toLocaleString(activeLocale()));
export const clampPct = (v: number) => Math.max(0, Math.min(100, v));
export const compactNumber = (v: number) =>
  new Intl.NumberFormat(activeLocale(), { notation: "compact", maximumFractionDigits: 1 }).format(v);
export type DisplayMetric = number | null | undefined;
export const isMeasured = (value: DisplayMetric): value is number => typeof value === "number" && Number.isFinite(value);
export const metricCount = (value: DisplayMetric) => isMeasured(value) ? value.toLocaleString(activeLocale()) : t("Unavailable");
export const formatLatency = (value: DisplayMetric) => isMeasured(value) ? `${Math.round(value).toLocaleString(activeLocale())}ms` : t("Unavailable");
export const pct = (v: DisplayMetric) => isMeasured(v) ? `${(v * 100).toFixed(1)}%` : t("Unavailable");
export const sumMeasured = (values: DisplayMetric[]): number | null => values.every(isMeasured) ? values.reduce((sum, value) => sum + value, 0) : null;

const usdFormatter = () => new Intl.NumberFormat(activeLocale(), {
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});
const compactUsdFormatter = () => new Intl.NumberFormat(activeLocale(), {
  minimumFractionDigits: 0,
  maximumFractionDigits: 1,
});
const costUnits = [
  { value: 1_000_000_000, suffix: "B" },
  { value: 1_000_000, suffix: "M" },
  { value: 1_000, suffix: "K" },
];

export const usd = (v: DisplayMetric) => {
  if (!isMeasured(v)) return t("Unavailable");
  const absoluteValue = Math.abs(v);
  const unitIndex = costUnits.findIndex((unit) => absoluteValue >= unit.value);
  if (unitIndex === -1) return `${usdFormatter().format(v)} ${t("$US")}`;

  let unit = costUnits[unitIndex];
  let scaledValue = v / unit.value;
  if (Math.abs(Math.round(scaledValue * 10) / 10) >= 1_000 && unitIndex > 0) {
    unit = costUnits[unitIndex - 1];
    scaledValue = v / unit.value;
  }

  return `${compactUsdFormatter().format(scaledValue)}${unit.suffix} ${t("$US")}`;
};

export function formatTokenCount(v: DisplayMetric): string {
  if (!isMeasured(v)) return t("Unavailable");
  const n = Math.max(0, v);
  if (n < 1_000) return `${Math.round(n)}`;

  const units = [
    { value: 1_000_000_000, suffix: "B" },
    { value: 1_000_000, suffix: "M" },
    { value: 1_000, suffix: "K" },
  ];
  const unit = units.find((u) => n >= u.value) ?? units[units.length - 1];
  const scaled = n / unit.value;
  const rounded = scaled >= 100 ? Math.round(scaled) : Math.round(scaled * 10) / 10;
  const text = Number.isInteger(rounded) ? `${rounded}` : `${rounded.toFixed(1)}`;
  return `${text.replace(/\.0$/, "")}${unit.suffix}`;
}

export function formatTokenRate(v: DisplayMetric): string {
  if (!isMeasured(v)) return t("Unavailable");
  const n = Math.max(0, v);
  if (n > 0 && n < 10) return `${n.toFixed(1)} tok/s`;
  return `${formatTokenCount(n)} tok/s`;
}

export function routeLabel(v: string) {
  if (v.includes("chat/completions")) return "chat/completions";
  if (v.includes("responses")) return "responses";
  return v;
}

export function maskEmail(v?: string) {
  if (!v) return "hidden@email";
  return "*";
}

export function maskId(v?: string) {
  if (!v) return "acc-xxxx";
  return "*";
}

/**
 * Up to two letters for an account avatar. A display name wins over the email
 * local part so the initials match the name shown next to them.
 */
export function accountInitials(name?: string | null, email?: string | null): string {
  const source = (name ?? "").trim() || (email ?? "").split("@")[0] || "";
  const words = source.split(/[\s._-]+/).filter(Boolean);
  if (!words.length) return "?";
  const letters =
    words.length > 1
      ? words[0][0] + words[words.length - 1][0]
      : words[0].slice(0, 2);
  return letters.toLocaleUpperCase();
}
