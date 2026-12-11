import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n";
import {
  CARBON_COUNTRY_OPTIONS,
  carbonSourceLabel,
  formatCarbonGrams,
  formatEfficiency,
  formatEnergyKwh,
  formatIntensity,
  formatTokenCount,
  intensityBand,
  mixShares,
  profileFromBenchmark,
  suggestModelMappings,
  type CarbonBenchmarkScenario,
  type CarbonComparisonProfile,
  type CarbonComparisons,
  type CarbonCountryRow,
  type CarbonSummary,
} from "../../domain/carbon";
import type { DashboardRequest } from "../../lib/api";
import type { Tab } from "../../types";
import "./CarbonTab.css";

const RANGE_OPTIONS = [7, 30, 90] as const;
const REFRESH_POLL_MS = 4000;
const REFRESH_MAX_POLLS = 120;

type CarbonRange = (typeof RANGE_OPTIONS)[number];

/** Inline editor state of one runtime that has no energy configured yet. */
type RuntimeDraft = { country: string; basis: "daily" | "tokens"; value: string };

type CarbonTabProps = {
  api: DashboardRequest;
  onNavigate?: (tab: Tab) => void;
};

function runtimeLabel(entry: { accountId: string; provider: string | null; email?: string }): string {
  return entry.email || entry.accountId;
}

export function CarbonTab({ api, onNavigate }: CarbonTabProps) {
  const t = useT();
  const [range, setRange] = useState<CarbonRange>(30);
  const [summary, setSummary] = useState<CarbonSummary | null>(null);
  const [countries, setCountries] = useState<CarbonCountryRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNotice, setRefreshNotice] = useState("");
  const [comparisons, setComparisons] = useState<CarbonComparisons>({ profiles: [], models: {} });
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [benchmarkPick, setBenchmarkPick] = useState("");
  const [benchmarkScenario, setBenchmarkScenario] = useState<CarbonBenchmarkScenario>("central");
  const [benchmarkBasis, setBenchmarkBasis] = useState<"location" | "market">("location");
  const [comparisonModel, setComparisonModel] = useState("");
  const [comparisonProfile, setComparisonProfile] = useState("");
  const [comparisonSaving, setComparisonSaving] = useState(false);
  const [comparisonNotice, setComparisonNotice] = useState("");
  const [comparisonError, setComparisonError] = useState("");
  const [drafts, setDrafts] = useState<Record<string, RuntimeDraft>>({});
  const [savingId, setSavingId] = useState("");
  const [saveError, setSaveError] = useState("");
  const [saveNotice, setSaveNotice] = useState("");
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const pollTimer = useRef<number | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError("");
    try {
      const [summaryResponse, countriesResponse, comparisonsResponse] = await Promise.all([
        api(`carbon/summary?days=${range}`, { signal }),
        api("carbon/countries", { signal }),
        api("carbon/comparisons", { signal }),
      ]);
      setSummary(summaryResponse as CarbonSummary);
      setCountries((countriesResponse?.countries ?? []) as CarbonCountryRow[]);
      const loaded = (comparisonsResponse?.comparisons ?? { profiles: [], models: {} }) as CarbonComparisons;
      setComparisons(loaded);
      setAvailableModels((comparisonsResponse?.availableModels ?? []) as string[]);
    } catch (cause) {
      if ((cause as Error)?.name === "AbortError") return;
      setError(t("Carbon data could not be loaded. Try refreshing."));
    } finally {
      setLoading(false);
    }
  }, [api, range, t]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => () => {
    if (pollTimer.current) window.clearTimeout(pollTimer.current);
  }, []);

  const byRuntime = useMemo(() => {
    const totals = new Map<string, { co2Grams: number; tokens: number; generatedTokens: number }>();
    for (const day of summary?.days ?? []) {
      for (const entry of day.accounts) {
        const current = totals.get(entry.accountId) ?? { co2Grams: 0, tokens: 0, generatedTokens: 0 };
        current.co2Grams += entry.co2Grams ?? 0;
        current.tokens += entry.tokens ?? 0;
        current.generatedTokens += entry.generatedTokens ?? 0;
        totals.set(entry.accountId, current);
      }
    }
    return totals;
  }, [summary]);

  const configuredCountries = useMemo(
    () => new Set((summary?.runtimes ?? []).map((runtime) => runtime.country)),
    [summary],
  );

  const sortedCountries = useMemo(
    () => [...countries].sort((left, right) => (left.gramsPerKwh ?? Number.POSITIVE_INFINITY) - (right.gramsPerKwh ?? Number.POSITIVE_INFINITY)),
    [countries],
  );

  const pollStatus = useCallback((remaining: number) => {
    if (remaining <= 0) {
      setRefreshing(false);
      setRefreshNotice(t("The snapshot is still running. Reload this page in a few minutes."));
      return;
    }
    pollTimer.current = window.setTimeout(() => {
      api("carbon/status")
        .then((response) => {
          if (response?.status?.refreshing) {
            pollStatus(remaining - 1);
            return;
          }
          setRefreshing(false);
          setRefreshNotice(t("Snapshot updated."));
          void load();
        })
        .catch(() => {
          setRefreshing(false);
          void load();
        });
    }, REFRESH_POLL_MS);
  }, [api, load, t]);

  const refreshSnapshot = async () => {
    setRefreshing(true);
    setRefreshNotice("");
    setError("");
    try {
      await api("carbon/refresh", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ days: 2 }),
      });
      pollStatus(REFRESH_MAX_POLLS);
    } catch {
      setRefreshing(false);
      setError(t("The snapshot could not be started."));
    }
  };

  const updateProfile = (id: string, patch: Partial<CarbonComparisonProfile>) =>
    setComparisons((current) => ({
      ...current,
      profiles: current.profiles.map((profile) => (profile.id === id ? { ...profile, ...patch } : profile)),
    }));

  const addProfile = () =>
    setComparisons((current) => ({
      ...current,
      profiles: [
        ...current.profiles,
        { id: `profile-${Date.now().toString(36)}`, label: "", country: "fr", whPerThousandTokens: 1 },
      ],
    }));

  const addBenchmarkProfile = () => {
    const benchmark = (comparisons.benchmarks ?? []).find((entry) => entry.id === benchmarkPick);
    if (!benchmark) return;
    setComparisons((current) => ({
      ...current,
      profiles: [
        ...current.profiles,
        profileFromBenchmark(benchmark, benchmarkScenario, benchmarkBasis, `profile-${Date.now().toString(36)}`),
      ],
    }));
    setBenchmarkPick("");
  };

  const suggestMappings = () =>
    setComparisons((current) => ({
      ...current,
      models: { ...current.models, ...suggestModelMappings(current, availableModels) },
    }));

  const removeProfile = (id: string) =>
    setComparisons((current) => ({
      ...current,
      profiles: current.profiles.filter((profile) => profile.id !== id),
      models: Object.fromEntries(Object.entries(current.models).filter(([, target]) => target !== id)),
    }));

  const mapModel = () => {
    if (!comparisonModel || !comparisonProfile) return;
    setComparisons((current) => ({ ...current, models: { ...current.models, [comparisonModel]: comparisonProfile } }));
    setComparisonModel("");
  };

  const unmapModel = (model: string) =>
    setComparisons((current) => {
      const models = { ...current.models };
      delete models[model];
      return { ...current, models };
    });

  const updateDraft = useCallback((accountId: string, patch: Partial<RuntimeDraft>) => {
    setDrafts((current) => {
      const currentDraft = current[accountId];
      if (!currentDraft) return current;
      return { ...current, [accountId]: { ...currentDraft, ...patch } };
    });
    setSaveError("");
    setSaveNotice("");
  }, []);

  const saveRuntime = useCallback(
    async (accountId: string) => {
      const draft = drafts[accountId];
      if (!draft) return;
      const value = Number(draft.value.replace(",", "."));
      if (!draft.country || !Number.isFinite(value) || value <= 0) return;
      setSavingId(accountId);
      setSaveError("");
      setSaveNotice("");
      try {
        await api(`accounts/${encodeURIComponent(accountId)}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            carbon:
              draft.basis === "tokens"
                ? { country: draft.country, whPerThousandTokens: value }
                : { country: draft.country, energyKwhPerDay: value },
          }),
        });
        setDrafts((current) => {
          const next = { ...current };
          delete next[accountId];
          return next;
        });
        setSaveNotice(t("Runtime saved. The next snapshot prices it."));
        await load();
      } catch (caught) {
        setSaveError(caught instanceof Error ? caught.message : t("The runtime could not be saved."));
      } finally {
        setSavingId("");
      }
    },
    [api, drafts, load, t],
  );

  const saveComparisons = async () => {
    setComparisonSaving(true);
    setComparisonNotice("");
    setComparisonError("");
    try {
      const response = await api("carbon/comparisons", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          profiles: comparisons.profiles.map((profile) => ({
            id: profile.id,
            label: profile.label.trim(),
            ...(profile.country ? { country: profile.country } : {}),
            ...(profile.whPerThousandTokens !== undefined
              ? { whPerThousandTokens: Number(profile.whPerThousandTokens) }
              : {}),
            ...(profile.gramsPerThousandTokens !== undefined
              ? {
                  gramsPerThousandTokens: Number(profile.gramsPerThousandTokens),
                  gramsBasis: profile.gramsBasis ?? "location",
                }
              : {}),
            ...(profile.benchmarkId ? { benchmarkId: profile.benchmarkId } : {}),
            ...(profile.confidence ? { confidence: profile.confidence } : {}),
          })),
          models: comparisons.models,
        }),
      });
      setComparisons((response?.comparisons ?? { profiles: [], models: {} }) as CarbonComparisons);
      setComparisonNotice(t("Comparison saved. It applies to the next weekly recap."));
    } catch (cause) {
      setComparisonError((cause as Error)?.message || t("The comparison could not be saved."));
    } finally {
      setComparisonSaving(false);
    }
  };

  const latestDate = summary?.snapshots?.latestDate ?? summary?.status?.latestDate;
  const totals = summary?.totals;
  const runtimes = summary?.runtimes ?? [];
  // Every local runtime belongs in the table, priced or not: the empty state used
  // to send the administrator to another page to discover them one by one.
  const localUnpriced = useMemo(
    () => (summary?.unconfigured ?? []).filter((entry) => entry.reason !== "cloud-provider"),
    [summary],
  );
  const cloudUnpriced = useMemo(
    () => (summary?.unconfigured ?? []).filter((entry) => entry.reason === "cloud-provider"),
    [summary],
  );
  const localRuntimeCount = runtimes.length + localUnpriced.length;
  const unpricedByMachine = useMemo(() => {
    const byMachine = new Map<string, Array<{ accountId: string; provider: string | null; email?: string }>>();
    for (const entry of localUnpriced) {
      if (!entry.machineAccountId) continue;
      const list = byMachine.get(entry.machineAccountId) ?? [];
      list.push({ accountId: entry.accountId, provider: entry.provider, email: entry.email });
      byMachine.set(entry.machineAccountId, list);
    }
    return byMachine;
  }, [localUnpriced]);
  // A runtime joins the table with its grid already chosen when it has one, and
  // with the grid of the fleet otherwise: an instance usually sits in one country.
  const dominantCountry = runtimes[0]?.country ?? "";
  useEffect(() => {
    if (!summary) return;
    setDrafts((current) => {
      let changed = false;
      const next = { ...current };
      for (const entry of localUnpriced) {
        if (next[entry.accountId]) continue;
        next[entry.accountId] = {
          country: entry.country ?? dominantCountry,
          basis: "daily",
          value: "",
        };
        changed = true;
      }
      return changed ? next : current;
    });
  }, [summary, localUnpriced, dominantCountry]);

  return (
    <section className="carbon-page" aria-labelledby="carbon-eyebrow" aria-busy={loading}>
      <header className="carbon-hero panel">
        <div>
          {/* The Activity tab already names this view, so the pane opens on the
              number itself instead of repeating a page title. */}
          <span className="carbon-eyebrow" id="carbon-eyebrow">{t("Estimated footprint")}</span>
          <p>
            {t("Every day MultiVibe saves the production mix and the CO₂e intensity of each European grid. A self-hosted runtime then turns its daily energy estimate into grams of CO₂e per million tokens it serves.")}
          </p>
        </div>
        <div className="carbon-hero-actions">
          <label className="carbon-range">
            <span>{t("Range")}</span>
            <select value={range} onChange={(event) => setRange(Number(event.target.value) as CarbonRange)}>
              {RANGE_OPTIONS.map((option) => (
                <option key={option} value={option}>
                  {t("Last {count} days", { count: option })}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="btn secondary" disabled={refreshing} onClick={() => void refreshSnapshot()}>
            {refreshing ? t("Refreshing snapshot…") : t("Refresh snapshot")}
          </button>
        </div>
      </header>

      {error && <p className="carbon-notice error" role="alert">{error}</p>}
      {refreshNotice && <p className="carbon-notice" role="status">{refreshNotice}</p>}
      {!error && !loading && !latestDate && (
        <p className="carbon-notice" role="status">
          {t("No snapshot has been saved yet. Refresh the snapshot to collect the European grids.")}
        </p>
      )}

      <div className="carbon-metrics">
        <article className="panel carbon-metric">
          <span>{t("CO₂e emitted")}</span>
          <strong>{formatCarbonGrams(totals?.co2Grams)}</strong>
          <small>{t("Over the selected range, from the runtimes below.")}</small>
        </article>
        <article className="panel carbon-metric">
          <span>{t("Energy consumed")}</span>
          <strong>{formatEnergyKwh(totals?.energyKwh)}</strong>
          <small>{t("Daily estimate × number of days.")}</small>
        </article>
        <article className="panel carbon-metric">
          <span>{t("CO₂e per million generated tokens")}</span>
          <strong>{formatCarbonGrams(totals?.gramsPerMillionTokens)}</strong>
          <small>
            {t("Tokens served by these runtimes: {tokens}.", { tokens: formatTokenCount(totals?.tokens) })}
          </small>
        </article>
        <article className="panel carbon-metric">
          <span>{t("Tokens across MultiVibe")}</span>
          <strong>{formatTokenCount(totals?.allTokens)}</strong>
          <small>{t("Includes cloud providers, which have no grid estimate.")}</small>
        </article>
      </div>

      <article className="panel carbon-section">
        <header className="carbon-section-heading">
          <div>
            <h3>{t("Self-hosted runtimes")}</h3>
            <p>
              {t("Every local runtime is listed here. Set its grid and one energy value to price it; cloud providers stay out because their grid is not ours.")}
            </p>
          </div>
          {onNavigate && (
            <button type="button" className="btn secondary" onClick={() => onNavigate("accounts")}>
              {t("Open Providers")}
            </button>
          )}
        </header>
        {localRuntimeCount === 0 ? (
          <p className="carbon-empty">
            {t("No local runtime yet. Add an OpenAI-compatible runtime under Providers and its grid appears here.")}
          </p>
        ) : (
          <div className="carbon-table-wrap">
            <table className="carbon-table">
              <thead>
                <tr>
                  <th scope="col">{t("Runtime name")}</th>
                  <th scope="col">{t("Grid")}</th>
                  <th scope="col">{t("Energy basis")}</th>
                  <th scope="col">{t("Intensity")}</th>
                  <th scope="col">{t("CO₂e per day")}</th>
                  <th scope="col">{t("CO₂e per million generated tokens")}</th>
                  <th scope="col">{t("Tokens")}</th>
                </tr>
              </thead>
              <tbody>
                {runtimes.map((runtime) => {
                  const total = byRuntime.get(runtime.accountId);
                  const dayCount = Math.max(1, summary?.days.length ?? 1);
                  const gramsPerMillion =
                    total && total.generatedTokens > 0 ? (total.co2Grams / total.generatedTokens) * 1_000_000 : null;
                  const averageCo2Grams = total ? total.co2Grams / dayCount : null;
                  const day = summary?.days.at(-1)?.accounts.find((entry) => entry.accountId === runtime.accountId);
                  const siblings = unpricedByMachine.get(runtime.accountId) ?? [];
                  return (
                    <tr key={runtime.accountId}>
                      <td>
                        <strong>{runtimeLabel(runtime)}</strong>
                        <small>{runtime.host ?? runtime.provider ?? t("Custom runtime")}</small>
                        {siblings.length > 0 && (
                          <small className="carbon-shared-host">
                            {siblings.length === 1
                              ? t("Also counts {runtime} on this machine", { runtime: runtimeLabel(siblings[0]) })
                              : t("Also counts {count} runtimes on this machine", { count: siblings.length })}
                          </small>
                        )}
                      </td>
                      <td>{t(runtime.countryName)}</td>
                      <td>
                        {runtime.basis === "tokens" ? formatEfficiency(runtime.whPerThousandTokens) : formatEnergyKwh(runtime.energyKwhPerDay)}
                        <small>{runtime.basis === "tokens" ? t("Measured") : t("Estimate")}</small>
                      </td>
                      <td>
                        {formatIntensity(day?.gramsPerKwh)}
                        {day?.intensityEstimated && day.intensityDate && (
                          <small>{t("From {date}", { date: day.intensityDate })}</small>
                        )}
                      </td>
                      <td>{formatCarbonGrams(averageCo2Grams)}</td>
                      <td>{formatCarbonGrams(gramsPerMillion)}</td>
                      <td>{formatTokenCount(total?.tokens)}</td>
                    </tr>
                  );
                })}
                {localUnpriced.map((entry) => {
                  const draft = drafts[entry.accountId];
                  const saving = savingId === entry.accountId;
                  const value = Number((draft?.value ?? "").replace(",", "."));
                  const canSave = Boolean(draft?.country) && Number.isFinite(value) && value > 0;
                  return (
                    <tr key={entry.accountId} className="carbon-runtime-pending">
                      <td>
                        <strong>{runtimeLabel(entry)}</strong>
                        <small>{entry.host ?? entry.provider ?? t("Custom runtime")}</small>
                        {entry.machineAccountId && entry.machineLabel && (
                          <small className="carbon-shared-host">
                            {t("Already counted with {runtime}", { runtime: entry.machineLabel })}
                          </small>
                        )}
                      </td>
                      <td>
                        {draft ? (
                          <select
                            aria-label={t("Grid")}
                            value={draft.country}
                            disabled={saving}
                            onChange={(event) => updateDraft(entry.accountId, { country: event.target.value })}
                          >
                            <option value="">{t("Select a grid")}</option>
                            {CARBON_COUNTRY_OPTIONS.map((country) => (
                              <option key={country.code} value={country.code}>
                                {t(country.name)}
                              </option>
                            ))}
                          </select>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td>
                        {entry.machineAccountId && !revealed[entry.accountId] ? (
                          <button
                            type="button"
                            className="btn secondary carbon-reveal"
                            onClick={() => setRevealed((current) => ({ ...current, [entry.accountId]: true }))}
                          >
                            {t("Set its own value")}
                          </button>
                        ) : draft ? (
                          <div className="carbon-runtime-editor">
                            <select
                              aria-label={t("Energy basis")}
                              value={draft.basis}
                              disabled={saving}
                              onChange={(event) =>
                                updateDraft(entry.accountId, { basis: event.target.value === "tokens" ? "tokens" : "daily" })
                              }
                            >
                              <option value="daily">{t("Daily energy (kWh/day)")}</option>
                              <option value="tokens">{t("Wh per 1k tokens")}</option>
                            </select>
                            <input
                              type="number"
                              min="0"
                              step={draft.basis === "daily" ? "0.001" : "0.01"}
                              inputMode="decimal"
                              aria-label={draft.basis === "daily" ? t("Daily energy (kWh/day)") : t("Wh per 1k tokens")}
                              placeholder={draft.basis === "daily" ? "2.3" : "1.03"}
                              value={draft.value}
                              disabled={saving}
                              onChange={(event) => updateDraft(entry.accountId, { value: event.target.value })}
                            />
                            <button
                              type="button"
                              className="btn secondary"
                              disabled={!canSave || saving}
                              onClick={() => void saveRuntime(entry.accountId)}
                            >
                              {saving ? t("Saving…") : t("Save")}
                            </button>
                            {!entry.machineAccountId && (
                              <small className="carbon-shared-host">
                                {t("One runtime per machine carries its draw: leave this empty if another row already does.")}
                              </small>
                            )}
                          </div>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td>—</td>
                      <td>—</td>
                      <td>—</td>
                      <td>{formatTokenCount(entry.tokens ?? 0)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {saveError && <p className="carbon-error" role="alert">{saveError}</p>}
        {saveNotice && <p className="carbon-notice" role="status">{saveNotice}</p>}
        {cloudUnpriced.length > 0 && (
          <details className="carbon-unconfigured">
            <summary>{t("{count} cloud providers stay out of the estimate", { count: cloudUnpriced.length })}</summary>
            <ul>
              {cloudUnpriced.map((entry) => (
                <li key={entry.accountId}>
                  <strong>{runtimeLabel(entry)}</strong>
                  <span>{t("No grid data is available for a cloud provider.")}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </article>

      <article className="panel carbon-section">
        <header className="carbon-section-heading">
          <div>
            <h3>{t("European grid snapshot")}</h3>
            <p>
              {latestDate
                ? t("Latest saved day: {date}. Production mix, weighted by lifecycle emission factors.", { date: latestDate })
                : t("Production mix, weighted by lifecycle emission factors.")}
            </p>
          </div>
        </header>
        <div className="carbon-grid-list">
          {sortedCountries.map((country) => {
            const band = intensityBand(country.gramsPerKwh);
            const shares = mixShares(country.mixMwh);
            return (
              <div key={country.code} className={`carbon-grid-row${configuredCountries.has(country.code) ? " in-use" : ""}`}>
                <span className="carbon-grid-country">
                  <strong>{t(country.name)}</strong>
                  {configuredCountries.has(country.code) && <em>{t("in use")}</em>}
                </span>
                <span className={`carbon-intensity badge carbon-band-${band}`}>
                  {country.gramsPerKwh === undefined ? t("No data") : formatIntensity(country.gramsPerKwh)}
                </span>
                <span className="carbon-mix">
                  {shares.length === 0
                    ? t("No saved mix")
                    : shares.map((entry) => `${carbonSourceLabel(entry.source)} ${Math.round(entry.share * 100)} %`).join(" · ")}
                </span>
                <span className="carbon-grid-date mono muted">{country.date ?? "—"}</span>
              </div>
            );
          })}
        </div>
        <p className="carbon-footnote">
          {t("Source: Energy-Charts production data. Intensity is a production-mix estimate: imports, exports and storage are excluded, and the factors are indicative lifecycle medians.")}
        </p>
      </article>

      <article className="panel carbon-section">
        <header className="carbon-section-heading">
          <div>
            <h3>{t("Provider comparison")}</h3>
            <p>
              {t("Optional. Describe the provider each model could have run on instead; the weekly recap then shows what your members' tokens would have emitted there.")}
            </p>
          </div>
          <button
            type="button"
            className="btn secondary"
            disabled={
              comparisonSaving ||
              comparisons.profiles.some(
                (profile) =>
                  !profile.label.trim() ||
                  (profile.gramsPerThousandTokens !== undefined
                    ? !(Number(profile.gramsPerThousandTokens) > 0)
                    : !(Number(profile.whPerThousandTokens) > 0)),
              )
            }
            onClick={() => void saveComparisons()}
          >
            {comparisonSaving ? t("Saving…") : t("Save comparison")}
          </button>
        </header>
        {comparisonNotice && <p className="carbon-notice" role="status">{comparisonNotice}</p>}
        {comparisonError && <p className="carbon-notice error" role="alert">{comparisonError}</p>}
        <div className="carbon-comparison-profiles">
          {comparisons.profiles.map((profile) => (
            <div key={profile.id} className="carbon-comparison-profile">
              <label className="carbon-comparison-field">
                <span>{t("Reference provider")}</span>
                <input
                  type="text"
                  value={profile.label}
                  placeholder={t("OpenAI GPT-5.5 (US grid)")}
                  onChange={(event) => updateProfile(profile.id, { label: event.target.value })}
                />
              </label>
              {profile.gramsPerThousandTokens !== undefined ? (
                <>
                  <label className="carbon-comparison-field">
                    <span>{t("gCO₂e per 1k tokens")}</span>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={profile.gramsPerThousandTokens}
                      onChange={(event) => updateProfile(profile.id, { gramsPerThousandTokens: Number(event.target.value) })}
                    />
                  </label>
                  <span className="badge">
                    {profile.gramsBasis === "market" ? t("Market-based") : t("Location-based")}
                  </span>
                  {profile.confidence && <span className="muted carbon-confidence">{profile.confidence}</span>}
                </>
              ) : (
                <>
                  <label className="carbon-comparison-field">
                    <span>{t("Its grid")}</span>
                    <select value={profile.country ?? ""} onChange={(event) => updateProfile(profile.id, { country: event.target.value })}>
                      {CARBON_COUNTRY_OPTIONS.map((country) => (
                        <option key={country.code} value={country.code}>{t(country.name)}</option>
                      ))}
                    </select>
                  </label>
                  <label className="carbon-comparison-field">
                    <span>{t("Wh per 1k tokens")}</span>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={profile.whPerThousandTokens ?? ""}
                      onChange={(event) => updateProfile(profile.id, { whPerThousandTokens: Number(event.target.value) })}
                    />
                  </label>
                </>
              )}
              <button type="button" className="btn secondary carbon-comparison-remove" onClick={() => removeProfile(profile.id)}>
                {t("Remove")}
              </button>
            </div>
          ))}
        </div>
        <div className="carbon-comparison-actions">
          <select
            aria-label={t("Known provider")}
            value={benchmarkPick}
            onChange={(event) => setBenchmarkPick(event.target.value)}
          >
            <option value="">{t("Known provider")}</option>
            {(comparisons.benchmarks ?? []).map((benchmark) => (
              <option key={benchmark.id} value={benchmark.id}>
                {benchmark.label}
              </option>
            ))}
          </select>
          <select
            aria-label={t("Scenario")}
            value={benchmarkScenario}
            onChange={(event) => setBenchmarkScenario(event.target.value as CarbonBenchmarkScenario)}
          >
            <option value="low">{t("Low estimate")}</option>
            <option value="central">{t("Central estimate")}</option>
            <option value="high">{t("High estimate")}</option>
          </select>
          <select
            aria-label={t("Carbon basis")}
            value={benchmarkBasis}
            onChange={(event) => setBenchmarkBasis(event.target.value === "market" ? "market" : "location")}
          >
            <option value="location">{t("Location-based")}</option>
            <option value="market">{t("Market-based")}</option>
          </select>
          <button type="button" className="btn secondary" disabled={!benchmarkPick} onClick={addBenchmarkProfile}>
            {t("Add known provider")}
          </button>
          <button type="button" className="btn secondary" onClick={addProfile}>{t("Add custom reference")}</button>
          {comparisons.profiles.length > 0 && (
            <button type="button" className="btn secondary" onClick={suggestMappings}>
              {t("Suggest model mappings")}
            </button>
          )}
        </div>
        <p className="carbon-benchmark-note muted">
          {t("Known-provider figures are estimates: inference only, per 1,000 visible output tokens, and the scenarios are not confidence intervals.")}
        </p>
        {comparisons.profiles.length > 0 && (
          <div className="carbon-comparison-models">
            <h4>{t("Model equivalents")}</h4>
            <p>{t("Each served model points at a reference provider; tokens of unmapped models are not compared.")}</p>
            {Object.entries(comparisons.models).map(([model, profileId]) => (
              <div key={model} className="carbon-comparison-mapping">
                <span className="mono">{model}</span>
                <select
                  value={profileId}
                  onChange={(event) => setComparisons((current) => ({ ...current, models: { ...current.models, [model]: event.target.value } }))}
                >
                  {comparisons.profiles.map((profile) => (
                    <option key={profile.id} value={profile.id}>{profile.label || profile.id}</option>
                  ))}
                </select>
                <button type="button" className="btn secondary" onClick={() => unmapModel(model)}>{t("Remove")}</button>
              </div>
            ))}
            <div className="carbon-comparison-mapping">
              <select value={comparisonModel} onChange={(event) => setComparisonModel(event.target.value)}>
                <option value="">{t("Choose a model")}</option>
                {availableModels
                  .filter((model) => !comparisons.models[model])
                  .map((model) => (
                    <option key={model} value={model}>{model}</option>
                  ))}
              </select>
              <select value={comparisonProfile} onChange={(event) => setComparisonProfile(event.target.value)}>
                <option value="">{t("Choose a provider")}</option>
                {comparisons.profiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>{profile.label || profile.id}</option>
                ))}
              </select>
              <button type="button" className="btn secondary" disabled={!comparisonModel || !comparisonProfile} onClick={mapModel}>
                {t("Map model")}
              </button>
            </div>
          </div>
        )}
      </article>
    </section>
  );
}
