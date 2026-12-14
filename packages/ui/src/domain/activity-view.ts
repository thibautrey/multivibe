import type { ActivityView } from "../types";

/**
 * The datasets one Activity view actually renders.
 *
 * The tracing tab used to load the whole trace analytics report — two analytics
 * queries and the request list — whichever view was open. That report costs
 * seconds on a large index, so a view that reads its own endpoints (Carbon,
 * Sessions) paid for it without showing any of it. Every loader is gated on this
 * table instead of on `tab === "tracing"`.
 */
export type ActivityDataNeed = {
  /** `stats/traces`: totals, models, timeseries, TTFT. */
  traceStats: boolean;
  /** `traces`: the recorded-request page (one page of full trace rows). */
  traceList: boolean;
  /** `stats/usage`: per-project and per-API-key usage. */
  usageReport: boolean;
};

const NO_TRACE_DATA: ActivityDataNeed = { traceStats: false, traceList: false, usageReport: false };
const FULL_TRACE_DATA: ActivityDataNeed = { traceStats: true, traceList: true, usageReport: true };

export function activityDataNeed(view: ActivityView): ActivityDataNeed {
  switch (view) {
    // Live queue: reads `admission/state` on its own fast cadence.
    case "queue":
    // Hosted in the tab but fed by `carbon/*` alone.
    case "carbon":
    // Sessions read `stats/sessions` and `stats/sessions/:key/turns` only.
    case "sessions":
      return NO_TRACE_DATA;
    // The usage view renders the cost/token charts, which come from the stats
    // report; it has no request table.
    case "usage":
      return { traceStats: true, traceList: false, usageReport: true };
    default:
      return FULL_TRACE_DATA;
  }
}

/** Whether switching to this view needs a network load at all. */
export function activityViewLoadsOnOpen(view: ActivityView): boolean {
  const need = activityDataNeed(view);
  return need.traceStats || need.traceList;
}

/**
 * Refresh cadence of the request list: cheap (one page), but it must not keep
 * an analytics report warm behind a view that does not display it.
 */
export const TRACE_LIST_POLL_MS = 10_000;
/** A full trace report costs seconds on a large index; poll it once a minute. */
export const TRACE_STATS_POLL_MS = 60_000;
