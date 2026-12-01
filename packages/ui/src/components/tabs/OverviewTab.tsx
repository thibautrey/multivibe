import React, { useEffect, useMemo, useState } from "react";
import { Area, AreaChart, ResponsiveContainer, Tooltip, XAxis } from "recharts";
import { ProgressStat } from "../ProgressStat";
import { HostHarnessCards } from "../../host/HostHarnessCarousel";
import { AvailableModels } from "../AvailableModels";
import { StatCell } from "../ui/StatCell";
import { Skeleton } from "../ui/Skeleton";
import { useDashboardApi } from "../../adapter";
import { hasBilledRate } from "../../lib/modelBilling";
import { TraceRangePicker } from "../TraceRangePicker";
import type { ActivityView, DashboardPricing, ExposedModel, TraceRange, TraceStats } from "../../types";

import { formatLatency, isMeasured } from "../../lib/ui";
import { activeLocale, useT } from "../../i18n";

type Props = {
  stats: { total: number; enabled: number; blocked: number };
  usageStats: { primaryAvg: number; secondaryAvg: number; primaryCount: number; secondaryCount: number };
  traceStats: TraceStats;
  traceStatsLoading: boolean;
  traceStatsLoaded: boolean;
  traceRange: TraceRange;
  onTraceRangeChange: (range: TraceRange) => void;
  models: ExposedModel[];
  openModelInDocs: (modelId: string) => void;
  navigate: (tab: "accounts" | "api-keys" | "billing" | "docs" | "tracing" | "models", activityView?: ActivityView) => void;
  hostApplication: boolean;
  onHarnessesChanged: () => Promise<void>;
  /** Whether this session can edit billed model rates. */
  canConfigurePricing: boolean;
  /** Opens the model price editor. */
  onConfigurePricing: () => void;
  /** Members manage their own accounts; host harnesses and team tools stay hidden. */
  member?: boolean;
  /** Member-scoped application keys, shown instead of the host provider count. */
  apiKeyCount?: number;
  /** Workspace accounts, models and aliases are still being read. */
  baseLoading?: boolean;
};

export function OverviewTab({
  stats,
  usageStats,
  traceStats,
  traceStatsLoading,
  traceStatsLoaded,
  traceRange,
  onTraceRangeChange,
  models,
  openModelInDocs,
  navigate,
  hostApplication,
  onHarnessesChanged,
  canConfigurePricing,
  onConfigurePricing,
  member = false,
  apiKeyCount = 0,
  baseLoading = false,
}: Props) {
  const t = useT();
  const api = useDashboardApi();
  const traceLoading = traceStatsLoading && !traceStatsLoaded;
  // Status, counters and the activity panel all come from these first two
  // requests, so hold the flattering "all good" copy until they answer.
  const initialLoading = baseLoading || traceLoading;
  const [billedModels, setBilledModels] = useState<string[] | null>(null);
  useEffect(() => {
    if (!canConfigurePricing) {
      setBilledModels(null);
      return;
    }
    let active = true;
    const controller = new AbortController();
    void api("pricing", { signal: controller.signal })
      .then((result: DashboardPricing) => {
        if (active) setBilledModels(Object.keys(result?.modelBilling ?? {}));
      })
      .catch(() => {
        if (active) setBilledModels(null);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [api, canConfigurePricing]);

  // Aliases are billed through their resolved target, so a missing alias key
  // is not a missing price. Compare with and without a provider prefix.
  const aliasIds = useMemo(() => {
    const ids = new Set<string>();
    for (const model of models) {
      if (!model.metadata?.is_alias) continue;
      ids.add(model.id);
      const slash = model.id.lastIndexOf("/");
      if (slash !== -1) ids.add(model.id.slice(slash + 1));
    }
    return ids;
  }, [models]);

  // Models the workspace actually served that still have no billed rate.
  const unpricedModels = useMemo(() => {
    if (!canConfigurePricing || billedModels === null) return [];
    const names: string[] = [];
    for (const entry of [...traceStats.models].sort((a, b) => b.count - a.count)) {
      if (entry.count <= 0 || hasBilledRate(entry.model, billedModels)) continue;
      const bare = entry.model.includes("/") ? entry.model.slice(entry.model.lastIndexOf("/") + 1) : entry.model;
      if (aliasIds.has(entry.model) || aliasIds.has(bare)) continue;
      if (!names.includes(entry.model)) names.push(entry.model);
    }
    return names;
  }, [aliasIds, billedModels, canConfigurePricing, traceStats.models]);

  const isReady = stats.enabled > 0 && models.length > 0;
  const hasTraffic = traceStats.totals.requests > 0;
  const isEverythingRunning = isReady && hasTraffic && stats.blocked === 0;
  const showHostHarnesses = hostApplication && !member && stats.total > 0 && models.length > 0;

  const statusLabel = (member ? models.length > 0 : isEverythingRunning)
    ? (hasTraffic ? t("Ready for your next idea") : t("Your workspace is ready"))
    : member
      ? t("Waiting for model access")
      : stats.blocked
        ? t("Some providers need attention")
        : isReady
          ? t("Your workspace is ready")
          : t("Let’s get you connected");
  const statusTone = (member ? models.length === 0 : stats.blocked > 0) ? "warning" : isReady ? "ok" : "idle";

  // Members do not own the provider pool: their path is a shared model, an API
  // key and their credit, so the host next-step ladder would send them to the
  // wrong page (and an empty "connect a provider" screen).
  const memberNextStep = !models.length
    ? {
        title: t("No models shared yet"),
        body: t("No model has been shared with this account yet. Ask the workspace administrator to grant access."),
        action: t("View models"),
        tab: "models" as const,
      }
    : !hasTraffic
      ? {
          title: t("Send your first request"),
          body: t("Create an API key or try a model from the playground to check your access."),
          action: t("Open playground"),
          tab: "docs" as const,
        }
      : {
          title: t("Everything is running"),
          body: t("{requests} requests processed. Follow your usage and credit whenever you need.", { requests: traceStats.totals.requests }),
          action: t("View credit"),
          tab: "billing" as const,
        };

  const nextStep = member
    ? memberNextStep
    : {
        title: !stats.total ? t("Connect your first provider") : !models.length ? t("Choose models to expose") : !hasTraffic ? t("Send your first request") : stats.blocked ? t("Review your providers") : t("Everything is running"),
        body: !stats.total
          ? t("Add OpenAI, Mistral, Grok Build, OpenCode, or any OpenAI-compatible endpoint.")
          : !models.length
            ? t("Your provider is connected. Finish its model configuration before routing traffic.")
            : !hasTraffic
              ? t("Test an exposed model from the API workspace to validate the complete route.")
              : t("{requests} requests processed with {providers} providers requiring attention.", { requests: traceStats.totals.requests, providers: stats.blocked }),
        action: !stats.total ? t("Add a provider") : !models.length ? t("Configure providers") : !hasTraffic ? t("Test the API") : stats.blocked ? t("Review providers") : t("View activity"),
        tab: (!stats.total || !models.length ? "accounts" : !hasTraffic ? "docs" : stats.blocked ? "accounts" : "tracing") as "accounts" | "docs" | "tracing",
      };

  const nextStepCard = !isEverythingRunning && !initialLoading ? (
    <section className="overview-next-step">
      <div className="overview-next-step-copy">
        <h2>{nextStep.title}</h2>
        <p>{nextStep.body}</p>
      </div>
      <button className="btn overview-primary-action" onClick={() => navigate(nextStep.tab)}>
        {nextStep.action}
      </button>
    </section>
  ) : null;
  const hostHarnessCard = <HostHarnessCards onApiKeysChanged={onHarnessesChanged} />;
  const shortcuts = member
    ? [
        { tab: "docs" as const, label: t("Playground & docs"), note: t("Send a test request"), icon: "play" },
        { tab: "api-keys" as const, label: t("API access"), note: t("Keys for your applications"), icon: "key" },
        { tab: "billing" as const, label: t("Credit"), note: t("Balance and usage limits"), icon: "card" },
      ]
    : [
        { tab: "docs" as const, label: t("Playground & docs"), note: t("Send a test request"), icon: "play" },
        { tab: "api-keys" as const, label: t("API access"), note: t("Keys for your applications"), icon: "key" },
        { tab: "accounts" as const, label: t("Providers"), note: t("Accounts, models and quotas"), icon: "server" },
      ];
  const quotaWindows = usageStats.primaryCount + usageStats.secondaryCount;
  const costValue = isMeasured(traceStats.totals.costUsd)
    ? new Intl.NumberFormat(activeLocale(), { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(traceStats.totals.costUsd)
    : t("Unavailable");

  // Wide ranges arrive with dozens of raw buckets. Reading a trend needs fewer
  // points than the ledger holds, so both the headline sparks and the chart are
  // reduced to an even number of buckets before drawing them.
  const { chartSeries, requestSeries, costSeries } = useMemo(() => {
    const raw = traceStats.timeseries;
    const buckets = (points: typeof raw, max: number) => {
      if (points.length <= max) return points.map((point) => ({ at: point.at, requests: point.requests, costUsd: point.costUsd ?? 0 }));
      const size = points.length / max;
      return Array.from({ length: max }, (_, index) => {
        const slice = points.slice(Math.floor(index * size), Math.max(Math.floor((index + 1) * size), Math.floor(index * size) + 1));
        return {
          at: slice[0]?.at ?? 0,
          requests: slice.reduce((sum, point) => sum + point.requests, 0),
          costUsd: slice.reduce((sum, point) => sum + (point.costUsd ?? 0), 0),
        };
      });
    };
    const spark = buckets(raw, 18);
    return {
      chartSeries: buckets(raw, 30),
      requestSeries: spark.map((point) => point.requests),
      costSeries: spark.map((point) => point.costUsd),
    };
  }, [traceStats.timeseries]);

  return (
    <>
      <h1 className="sr-only">{t("Overview")}</h1>
      <div className="overview-toolbar">
        <span className="page-status" data-tone={statusTone}>
          {initialLoading ? <Skeleton width="132px" height="0.85em" round /> : statusLabel}
        </span>
        <div className="page-head-actions">
          <TraceRangePicker range={traceRange} onChange={onTraceRangeChange} hideLabel />
          <button className="btn secondary" onClick={() => navigate("docs")}>{t("Playground")}</button>
          <button className="btn" onClick={() => navigate("models")}>{t("Explore models")} <span aria-hidden="true">→</span></button>
        </div>
      </div>

      {nextStepCard && !showHostHarnesses && nextStepCard}
      {showHostHarnesses && (
        <div className={nextStepCard ? "overview-host-next-step-layout" : "overview-host-next-step-layout overview-host-next-step-solo"}>
          {hostHarnessCard}
          {nextStepCard && <div className="overview-host-next-step-side">{nextStepCard}</div>}
        </div>
      )}

      <section className="stat-strip" aria-label={t("Workspace summary")}>
        {member ? (
          <StatCell label={t("Available models")} value={`${models.length}`} note={t("Ready to explore and use")} loading={baseLoading} onClick={() => navigate("models")} />
        ) : (
          <StatCell
            label={t("Connected providers")}
            value={`${stats.enabled}`}
            note={t("{total} total · {blocked} need attention", { total: stats.total, blocked: stats.blocked })}
            loading={baseLoading}
            onClick={() => navigate("accounts")}
          />
        )}
        {member ? (
          <StatCell label={t("API keys")} value={`${apiKeyCount}`} note={t("Applications calling this workspace")} loading={baseLoading} onClick={() => navigate("api-keys")} accent={2} />
        ) : (
          <StatCell label={t("Available models")} value={`${models.length}`} note={t("Ready to explore and use")} loading={baseLoading} onClick={() => navigate("models")} accent={2} />
        )}
        <StatCell
          label={t("Requests")}
          value={traceStats.totals.requests.toLocaleString(activeLocale())}
          note={t("In the activity date range")}
          spark={requestSeries}
          loading={initialLoading}
          onClick={() => navigate("tracing", "performance")}
          accent={3}
        />
        <StatCell
          label={t("Estimated cost")}
          value={costValue}
          note={t("{priced}/{attempts} attempts priced · missing costs excluded", { priced: traceStats.totals.requestsWithCost, attempts: traceStats.totals.upstreamAttempts })}
          spark={costSeries}
          loading={initialLoading}
          onClick={() => navigate("tracing", "usage")}
          accent={2}
        />
      </section>

      {unpricedModels.length > 0 && (
        <section className="pricing-gap" aria-labelledby="pricing-gap-title">
          <span className="pricing-gap-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M10.3 4.3 2.6 18a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0Z" /><path d="M12 9v5M12 17.5h.01" /></svg>
          </span>
          <div className="pricing-gap-copy">
            <h2 id="pricing-gap-title">{t("Some used models have no configured price")}</h2>
            <p>
              {t("No billed rate is set for {models}. Without one, the affected usage stays at the upstream estimate, or is served for free when no estimate exists.", {
                models: `${unpricedModels.slice(0, 3).join(", ")}${unpricedModels.length > 3 ? ` +${unpricedModels.length - 3}` : ""}`,
              })}
            </p>
          </div>
          <button className="btn secondary" onClick={onConfigurePricing}>
            {t("Configure prices")} <span aria-hidden="true">→</span>
          </button>
        </section>
      )}


      <div className="overview-grid">
        <section className="panel overview-activity-panel">
          <div className="section-split-header">
            <div>
              <h2>{t("Request activity")}</h2>
              <small>{t("Traffic in your selected activity date range")}</small>
            </div>
            <button className="btn ghost" onClick={() => navigate("tracing")}>{t("View activity")} <span aria-hidden="true">↗</span></button>
          </div>
          {traceLoading ? (
            <>
              <div className="overview-chart overview-chart-skeleton" aria-hidden="true">
                <Skeleton width="100%" height="100%" />
              </div>
              <div className="activity-footnote" aria-hidden="true">
                <Skeleton width="120px" height="1em" />
                <Skeleton width="164px" height="1em" />
              </div>
            </>
          ) : hasTraffic ? (
            <>
              <div className="overview-chart" role="img" aria-label={t("{requests} requests, {errors} errors in the selected period", { requests: traceStats.totals.requests, errors: traceStats.totals.errors })}>
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={chartSeries} margin={{ top: 12, right: 8, left: 8, bottom: 0 }}>
                    <defs>
                      <linearGradient id="overview-traffic" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="var(--primary)" stopOpacity={0.16} />
                        <stop offset="100%" stopColor="var(--primary)" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <XAxis
                      dataKey="at"
                      tickFormatter={(value) => new Date(value).toLocaleDateString(activeLocale(), { month: "short", day: "numeric" })}
                      minTickGap={64}
                      axisLine={false}
                      tickLine={false}
                      tick={{ fill: "var(--muted)", fontSize: 11 }}
                    />
                    <Tooltip
                      cursor={{ stroke: "var(--line-strong)", strokeDasharray: "2 3" }}
                      contentStyle={{ background: "var(--panel)", borderColor: "var(--line)", borderRadius: 12, fontSize: 12 }}
                      labelFormatter={(value) => new Date(Number(value)).toLocaleString(activeLocale())}
                    />
                    <Area type="monotone" dataKey="requests" stroke="var(--primary)" strokeWidth={1.75} fill="url(#overview-traffic)" isAnimationActive={false} />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
              <div className="activity-footnote">
                <span>{traceStats.totals.errors.toLocaleString(activeLocale())} {t("errors")}</span>
                <span>{t("{latency} avg. latency", { latency: formatLatency(traceStats.totals.latencyAvgMs) })}</span>
              </div>
            </>
          ) : (
            <div className="overview-no-activity">
              <h3>{t("Your first request starts here")}</h3>
              <p className="muted">{t("Once you use a connected model, you’ll see your traffic and performance here.")}</p>
              <button className="btn secondary" onClick={() => navigate("docs")}>{t("Try a request")} →</button>
            </div>
          )}
        </section>

        <aside className="overview-rail">
          {!(member && stats.total === 0) && (
            <section className="panel overview-capacity">
              <div className="section-split-header">
                <div>
                  <h2>{t("Provider capacity")}</h2>
                  <small>{t("Average quota remaining across connected accounts.")}</small>
                </div>
                <span className="badge">
                  {baseLoading ? <Skeleton width="52px" height="0.9em" round /> : quotaWindows === 1 ? t("1 window") : t("{count} windows", { count: quotaWindows })}
                </span>
              </div>
              {baseLoading ? (
                <div className="overview-capacity-skeleton" aria-hidden="true">
                  <Skeleton width="38%" height="1em" />
                  <Skeleton height="8px" round />
                  <Skeleton width="28%" height="1em" />
                  <Skeleton height="8px" round />
                </div>
              ) : (
                <>
                  {quotaWindows === 0 && <p className="muted">{t("Quota information isn’t available for your connected providers yet.")}</p>}
                  {usageStats.primaryCount > 0 && (
                    <ProgressStat label={t("Next 5 hours")} value={usageStats.primaryAvg} count={usageStats.primaryCount} />
                  )}
                  {usageStats.secondaryCount > 0 && (
                    <ProgressStat label={t("This week")} value={usageStats.secondaryAvg} count={usageStats.secondaryCount} />
                  )}
                </>
              )}
            </section>
          )}

          <section className="panel overview-shortcuts">
            <div className="section-split-header">
              <div>
                <h2>{t("Shortcuts")}</h2>
                <small>{t("Jump straight to the tools you use most.")}</small>
              </div>
            </div>
            <ul className="shortcut-list">
              {shortcuts.map((shortcut) => (
                <li key={shortcut.tab}>
                  <button type="button" className="shortcut-row" onClick={() => navigate(shortcut.tab)}>
                    <span className="shortcut-icon" aria-hidden="true">
                      {shortcut.icon === "play" && <svg viewBox="0 0 24 24"><path d="M4 5h16v14H4z" /><path d="m9 9 5 3-5 3z" /></svg>}
                      {shortcut.icon === "key" && <svg viewBox="0 0 24 24"><circle cx="8" cy="8" r="4" /><path d="m11 11 9 9M17 17l2-2M14 14l2-2" /></svg>}
                      {shortcut.icon === "card" && <svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="3" /><path d="M3 10h18M7 15h4" /></svg>}
                      {shortcut.icon === "server" && <svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="7" rx="2" /><rect x="3" y="13" width="18" height="7" rx="2" /><path d="M7 7.5h.01M7 16.5h.01" /></svg>}
                    </span>
                    <span className="shortcut-copy">
                      <strong>{shortcut.label}</strong>
                      <small>{shortcut.note}</small>
                    </span>
                    <span className="shortcut-arrow" aria-hidden="true">→</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        </aside>
      </div>

      <AvailableModels models={models} openModelInDocs={openModelInDocs} loading={baseLoading} />
    </>
  );
}
