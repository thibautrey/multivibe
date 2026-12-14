import { useEffect, useMemo, useState } from "react";
import { activeLocale, useT } from "../../i18n";
import type { DashboardRequest } from "../../lib/api";
import type { DashboardUser, ProxyApiKey } from "../../types";

/**
 * Poll cadence of the live queue. The admission waiters exist only for the
 * duration of a blocked request, so a slow poll would show an empty queue while
 * requests are visibly hanging.
 */
export const QUEUE_POLL_MS = 2_000;
/** A hidden tab keeps a slow heartbeat; the queue is only useful on screen. */
export const QUEUE_BACKGROUND_POLL_MS = 10_000;

export type QueueAdmissionEntry = {
  id: number;
  position: number;
  application?: string | null;
  apiKeyId?: string | null;
  apiKeyPreview?: string | null;
  userId?: string | null;
  model?: string | null;
  route?: string | null;
  session?: string | null;
  waitedMs?: number;
  maxWaitMs?: number;
};

export type QueueJobEntry = {
  id: string;
  application?: string | null;
  apiKeyId?: string | null;
  apiKeyPreview?: string | null;
  userId?: string | null;
  model?: string | null;
  status?: string | null;
  priority?: string | null;
  attempts?: number;
  maxAttempts?: number;
  createdAt?: number;
  notBefore?: number;
  queuedMs?: number;
};

type AdmissionState = {
  generatedAt?: number;
  queue?: {
    generatedAt?: number;
    admission?: QueueAdmissionEntry[];
    jobs?: QueueJobEntry[];
  };
};

type Props = {
  request: DashboardRequest;
  users: DashboardUser[];
  apiKeys: ProxyApiKey[];
};

function formatWait(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) {
    const seconds = ms / 1_000;
    return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s`;
  }
  return `${(ms / 60_000).toFixed(1)} min`;
}

export function TracingQueue({ request, users, apiKeys }: Props) {
  const t = useT();
  const [state, setState] = useState<AdmissionState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);

  useEffect(() => {
    let stopped = false;
    let busy = false;
    let timer: number | undefined;
    const controller = new AbortController();

    const schedule = (delay: number) => {
      if (stopped) return;
      timer = window.setTimeout(() => void tick(), delay);
    };

    const tick = async () => {
      if (busy || stopped) return;
      busy = true;
      try {
        const next = (await request("admission/state", {
          signal: controller.signal,
          cache: "no-store",
        })) as AdmissionState;
        if (stopped) return;
        setState(next);
        setError(null);
        setUpdatedAt(Date.now());
      } catch (cause) {
        if (stopped || controller.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        busy = false;
        schedule(document.hidden ? QUEUE_BACKGROUND_POLL_MS : QUEUE_POLL_MS);
      }
    };

    // Returning to the tab shows the queue immediately instead of waiting for
    // the slow background heartbeat. A tick already in flight is not doubled:
    // `busy` makes this a no-op and the running tick reschedules itself.
    const onVisibility = () => {
      if (stopped || document.hidden) return;
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
      void tick();
    };

    void tick();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      controller.abort();
    };
  }, [request]);

  const usersById = useMemo(
    () => new Map(users.map((user) => [user.id, user])),
    [users],
  );
  const keysById = useMemo(
    () => new Map(apiKeys.map((key) => [key.id, key])),
    [apiKeys],
  );
  const waiting = state?.queue?.admission ?? [];
  const jobs = state?.queue?.jobs ?? [];
  const longestWait = waiting.reduce(
    (longest, entry) => Math.max(longest, entry.waitedMs ?? 0),
    0,
  );
  const attributes = (entry: QueueAdmissionEntry | QueueJobEntry) => {
    const user = entry.userId ? usersById.get(entry.userId) : undefined;
    const member = user?.name || user?.email || entry.userId;
    const key = entry.apiKeyId ? keysById.get(entry.apiKeyId) : undefined;
    const keyLabel = entry.apiKeyPreview || key?.keyPreview;
    return { member, keyLabel };
  };

  return (
    <div className="trace-queue">
      <section className="panel trace-queue-summary">
        <div className="section-split-header">
          <div>
            <h2>
              <span className="trace-queue-dot" aria-hidden="true" />
              {t("Live queue")}
            </h2>
            <p className="muted">
              {error
                ? t("The live queue is unavailable.")
                : `${t("Refreshes every {seconds} s", { seconds: QUEUE_POLL_MS / 1_000 })}${
                    updatedAt
                      ? ` · ${t("Last update")} ${new Date(updatedAt).toLocaleTimeString(activeLocale())}`
                      : ""
                  }`}
            </p>
          </div>
          <div className="trace-queue-summary-values">
            <span>
              <strong>{waiting.length}</strong> {t("Waiting for a slot")}
            </span>
            <span>
              <strong>{waiting.length ? formatWait(longestWait) : "—"}</strong> {t("Longest wait")}
            </span>
            <span>
              <strong>{jobs.length}</strong> {t("Deferred jobs")}
            </span>
          </div>
        </div>
        {error && <div className="trace-queue-error mono">{error}</div>}
      </section>

      <section className="panel trace-queue-panel">
        <div className="section-split-header">
          <div>
            <h2>{t("Waiting for a slot")}</h2>
            <p className="muted">{t("Requests blocked by the runtime admission policy, oldest first.")}</p>
          </div>
        </div>
        <div className="table-wrap">
          <table className="data-table trace-queue-table">
            <thead>
              <tr>
                <th>{t("Position")}</th>
                <th>{t("Waiting")}</th>
                <th>{t("Application")}</th>
                <th>{t("API key")}</th>
                <th>{t("Member")}</th>
                <th>{t("Model")}</th>
              </tr>
            </thead>
            <tbody>
              {waiting.map((entry) => {
                const { member, keyLabel } = attributes(entry);
                return (
                  <tr key={`admission-${entry.id}`}>
                    <td><strong>{entry.position}</strong></td>
                    <td>
                      <div className="trace-cell-stack">
                        <strong>{formatWait(entry.waitedMs)}</strong>
                        <span className="muted">
                          {typeof entry.maxWaitMs === "number" && entry.maxWaitMs > 0
                            ? `${t("up to")} ${formatWait(entry.maxWaitMs)}`
                            : t("no deadline")}
                        </span>
                      </div>
                    </td>
                    <td className="mono">{entry.application || t("Unspecified app")}</td>
                    <td className="mono">{keyLabel || t("Admin or shared key")}</td>
                    <td>{member || t("Admin or shared key")}</td>
                    <td>
                      <div className="trace-cell-stack">
                        <strong className="mono">{entry.model || "—"}</strong>
                        {entry.route && <span className="muted mono">{entry.route}</span>}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {!waiting.length && (
                <tr>
                  <td colSpan={6} className="trace-empty-state">
                    {t("No request is waiting for a slot right now.")}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel trace-queue-panel">
        <div className="section-split-header">
          <div>
            <h2>{t("Deferred jobs")}</h2>
            <p className="muted">{t("Accepted requests the runtime has not answered yet.")}</p>
          </div>
        </div>
        <div className="table-wrap">
          <table className="data-table trace-queue-table">
            <thead>
              <tr>
                <th>{t("Status")}</th>
                <th>{t("Waiting")}</th>
                <th>{t("Application")}</th>
                <th>{t("API key")}</th>
                <th>{t("Member")}</th>
                <th>{t("Model")}</th>
                <th>{t("Attempts")}</th>
                <th>{t("Priority")}</th>
              </tr>
            </thead>
            <tbody>
              {jobs.map((job) => {
                const { member, keyLabel } = attributes(job);
                return (
                  <tr key={`job-${job.id}`}>
                    <td><span className={`badge ${job.status === "running" ? "badge-live" : ""}`}>{job.status || "—"}</span></td>
                    <td>{formatWait(job.queuedMs)}</td>
                    <td className="mono">{job.application || t("Unspecified app")}</td>
                    <td className="mono">{keyLabel || t("Admin or shared key")}</td>
                    <td>{member || t("Admin or shared key")}</td>
                    <td className="mono">{job.model || "—"}</td>
                    <td>
                      {typeof job.attempts === "number" && typeof job.maxAttempts === "number"
                        ? `${job.attempts}/${job.maxAttempts}`
                        : "—"}
                    </td>
                    <td className="mono">{job.priority || "—"}</td>
                  </tr>
                );
              })}
              {!jobs.length && (
                <tr>
                  <td colSpan={8} className="trace-empty-state">
                    {t("No deferred job is queued right now.")}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
