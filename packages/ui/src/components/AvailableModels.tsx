import React, { useMemo, useState } from "react";
import type { ExposedModel, ProviderId } from "../types";
import { ProviderMark, SETUP_PROVIDERS } from "./ProviderPicker";
import { Skeleton } from "./ui/Skeleton";
import { useT } from "../i18n";

const PAGE_SIZE = 6;
const providerName = (id: ProviderId) => SETUP_PROVIDERS.find((provider) => provider.id === id)?.name ?? "AI SDK";
const modelProviders = (model: ExposedModel): ProviderId[] =>
  model.metadata?.provider_candidates?.length
    ? model.metadata.provider_candidates
    : model.metadata?.provider ? [model.metadata.provider] : [];

export function AvailableModels({ models, openModelInDocs, loading = false }: {
  models: ExposedModel[];
  openModelInDocs: (modelId: string) => void;
  /** The model catalog is still being read; show placeholder tiles. */
  loading?: boolean;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState("all");
  const [page, setPage] = useState(0);
  const providers = useMemo(() => [...new Set(models.flatMap(modelProviders))]
    .sort((a, b) => providerName(a).localeCompare(providerName(b))), [models]);
  const filtered = useMemo(() => {
    const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return models.filter((model) => {
      const candidates = modelProviders(model);
      const searchable = [model.id, model.owned_by, ...candidates, ...candidates.map(providerName)].join(" ").toLocaleLowerCase();
      return (provider === "all" || candidates.some((id) => id === provider)) && terms.every((term) => searchable.includes(term));
    }).sort((a, b) => a.id.localeCompare(b.id));
  }, [models, query, provider]);
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, pages - 1);
  const offset = currentPage * PAGE_SIZE;
  const visible = filtered.slice(offset, offset + PAGE_SIZE);

  return (
    <section className="panel overview-models-panel" aria-labelledby="available-models-title">
      <div className="section-split-header">
        <div>
          <h2 id="available-models-title">{t("Available models")}</h2>
          <small>{t("Choose a model to open a ready-to-run request.")}</small>
        </div>
        <div className="model-toolbar">
          <label className="sr-only" htmlFor="overview-model-search">{t("Search models")}</label>
          <input
            id="overview-model-search"
            type="search"
            value={query}
            placeholder={t("Search models…")}
            onChange={(event) => { setQuery(event.target.value); setPage(0); }}
          />
          <label className="sr-only" htmlFor="overview-model-provider">{t("Provider")}</label>
          <select id="overview-model-provider" value={provider} onChange={(event) => { setProvider(event.target.value); setPage(0); }}>
            <option value="all">{t("All providers")}</option>
            {providers.map((id) => <option key={id} value={id}>{providerName(id)}</option>)}
          </select>
        </div>
      </div>

      {loading ? (
        <ul className="model-tiles" aria-hidden="true">
          {Array.from({ length: PAGE_SIZE }, (_, index) => (
            <li key={index}>
              <div className="model-tile model-tile-skeleton">
                <Skeleton width="22px" height="22px" round />
                <Skeleton width="72%" height="1em" />
                <Skeleton width="46%" height="0.85em" />
                <Skeleton width="38%" height="0.85em" />
              </div>
            </li>
          ))}
        </ul>
      ) : visible.length > 0 && (
        <ul className="model-tiles">
          {visible.map((model) => {
            const candidates = modelProviders(model);
            return (
              <li key={model.id}>
                <button
                  type="button"
                  className="model-tile"
                  onClick={() => openModelInDocs(model.id)}
                >
                  <span className="model-tile-top">
                    <ProviderMark provider={candidates[0] ?? "openai-compatible"} />
                    {model.metadata?.is_alias && <span className="badge">{t("Alias")}</span>}
                  </span>
                  <span className="model-tile-name">{model.id}</span>
                  <span className="model-tile-provider">
                    {candidates.map(providerName).join(" · ") || model.owned_by || t("Custom model")}
                  </span>
                  <span className="model-tile-action">{t("Open in playground")} <span aria-hidden="true">→</span></span>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {!loading && !filtered.length && (
        <div className="overview-model-empty">
          <p className="muted">{models.length ? t("No models match your search or provider filter.") : t("No models available yet. Connect a provider to get started.")}</p>
          {(query || provider !== "all") && <button type="button" className="btn ghost" onClick={() => { setQuery(""); setProvider("all"); setPage(0); }}>{t("Clear filters")}</button>}
        </div>
      )}

      {!loading && (
        <div className="list-footer">
          <span role="status">
            {filtered.length
              ? t("{from}–{to} of {total} models", { from: offset + 1, to: Math.min(offset + PAGE_SIZE, filtered.length), total: filtered.length })
              : t("0 models")}
          </span>
          {pages > 1 && (
            <span className="list-footer-actions">
              <button
                type="button"
                className="icon-button"
                disabled={currentPage === 0}
                aria-label={t("Previous")}
                onClick={() => setPage(currentPage - 1)}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 6-6 6 6 6" /></svg>
              </button>
              <button
                type="button"
                className="icon-button"
                disabled={currentPage === pages - 1}
                aria-label={t("Next")}
                onClick={() => setPage(currentPage + 1)}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m10 6 6 6-6 6" /></svg>
              </button>
            </span>
          )}
        </div>
      )}
    </section>
  );
}
