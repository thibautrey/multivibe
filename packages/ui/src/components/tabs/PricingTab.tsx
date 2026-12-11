import React, { useEffect, useMemo, useState } from "react";
import { useDashboardApi } from "../../adapter";
import { activeLocale, useT } from "../../i18n";
import type {
  DashboardModelBillingRate,
  DashboardPricing,
  DashboardSubscriptionPlan,
  DashboardSubscriptionPlanLimits,
} from "../../types";

type Props = {
  canManage: boolean;
  canConfigurePrices: boolean;
  /** Name of the plan assigned to the signed-in member, when there is one. */
  currentPlanName?: string;
  onManagePlans: () => void;
  onConfigurePrices: () => void;
  /** The Payment page renders the plan cards itself and only embeds prices. */
  showPlans?: boolean;
};

const money = (value: number) =>
  new Intl.NumberFormat(activeLocale(), {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 4,
  }).format(value);

const compact = (value: number) =>
  new Intl.NumberFormat(activeLocale(), {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value);

function CheckIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="m5 12.5 4.5 4.5L19 7" />
    </svg>
  );
}

function PlanWindow({
  label,
  limits,
}: {
  label: string;
  limits: DashboardSubscriptionPlanLimits | undefined;
}) {
  const t = useT();
  const items: string[] = [];
  if (limits?.creditUsd !== undefined) items.push(t("{amount} credit", { amount: money(limits.creditUsd) }));
  if (limits?.maxRequests !== undefined) items.push(t("{count} requests", { count: compact(limits.maxRequests) }));
  if (limits?.maxTokens !== undefined) items.push(t("{count} tokens", { count: compact(limits.maxTokens) }));
  if (!items.length) items.push(t("Unlimited"));

  return (
    <div className="plan-window">
      <span className="plan-window-label">{label}</span>
      <ul className="plan-limit-list">
        {items.map((item) => (
          <li key={item}>
            <CheckIcon />
            <span>{item}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function PlanCard({ plan, current }: { plan: DashboardSubscriptionPlan; current: boolean }) {
  const t = useT();
  return (
    <article className="plan-card">
      <header className="plan-card-head">
        <h3>{plan.name}</h3>
        {current && <span className="badge badge-live">{t("Your plan")}</span>}
      </header>
      <p className="plan-price">
        <strong>{plan.priceUsd === undefined ? t("Not set") : money(plan.priceUsd)}</strong>
        {plan.priceUsd !== undefined && <span>/{t("month")}</span>}
      </p>
      <div className="plan-windows">
        <PlanWindow label={t("Next 5 hours")} limits={plan.fiveHour} />
        <PlanWindow label={t("This week")} limits={plan.week} />
      </div>
    </article>
  );
}

export function PricingTab({
  canManage,
  canConfigurePrices,
  currentPlanName,
  onManagePlans,
  onConfigurePrices,
  showPlans = true,
}: Props) {
  const t = useT();
  const api = useDashboardApi();
  const [data, setData] = useState<DashboardPricing | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setError(false);
    void api("pricing", { signal: controller.signal })
      .then((result: DashboardPricing) => {
        if (!active) return;
        setData({
          plans: Array.isArray(result?.plans) ? result.plans : [],
          modelBilling: result?.modelBilling && typeof result.modelBilling === "object" ? result.modelBilling : {},
          offPeakActive: result?.offPeakActive === true,
        });
      })
      .catch(() => {
        if (!active || controller.signal.aborted) return;
        setError(true);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [api]);

  const rows = useMemo<Array<[string, DashboardModelBillingRate]>>(
    () => Object.entries(data?.modelBilling ?? {})
      .sort(([a], [b]) => a.toLocaleLowerCase().localeCompare(b.toLocaleLowerCase())),
    [data],
  );
  const plans = data?.plans ?? [];
  const showOffPeak = Boolean(data?.offPeakActive) && rows.some(([, rate]) => rate.offPeak);

  if (error) {
    return <div className="panel error" role="alert">{t("Could not load prices.")}</div>;
  }

  if (!data) {
    return <div className="panel pricing-loading" aria-busy="true"><p className="muted">{t("Loading prices…")}</p></div>;
  }

  if ((!showPlans || !plans.length) && !rows.length) {
    return (
      <section className="panel pricing-empty">
        <h2>{t("No prices configured yet")}</h2>
        <p className="muted">{t("Subscription plans and per-model prices appear here once an administrator configures them.")}</p>
        {canManage && (
          <div className="pricing-empty-actions">
            <button className="btn" onClick={onManagePlans}>{t("Manage plans")}</button>
            {canConfigurePrices && <button className="btn secondary" onClick={onConfigurePrices}>{t("Configure prices")}</button>}
          </div>
        )}
      </section>
    );
  }

  return (
    <div className="pricing-sections">
      {showPlans && plans.length > 0 && (
        <section className="pricing-plans" aria-labelledby="pricing-plans-title">
          <div className="section-split-header">
            <div>
              <h2 id="pricing-plans-title">{t("Subscriptions")}</h2>
              <small>{t("Plans offered by this workspace and what each one includes.")}</small>
            </div>
            {canManage && <button className="btn ghost" onClick={onManagePlans}>{t("Manage plans")}</button>}
          </div>
          <div className="plan-grid">
            {plans.map((plan) => (
              <PlanCard key={plan.id} plan={plan} current={Boolean(currentPlanName) && plan.name === currentPlanName} />
            ))}
          </div>
        </section>
      )}

      {rows.length > 0 && (
        <section className="panel pricing-models" aria-labelledby="pricing-models-title">
          <div className="section-split-header">
            <div>
              <h2 id="pricing-models-title">{t("Model pricing")}</h2>
              <small>{t("Amounts billed per million tokens for the models this workspace prices.")}</small>
            </div>
            {canConfigurePrices && <button className="btn ghost" onClick={onConfigurePrices}>{t("Configure prices")}</button>}
          </div>
          <div className="pricing-table-scroll">
            <table className="pricing-table">
              <caption className="sr-only">{t("Configured model prices")}</caption>
              <thead>
                <tr>
                  <th scope="col">{t("Model")}</th>
                  <th scope="col">{t("Input / 1M")}</th>
                  <th scope="col">{t("Cached input / 1M")}</th>
                  <th scope="col">{t("Output / 1M")}</th>
                  {showOffPeak && <th scope="col">{t("Off-peak hours")}</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map(([model, rate]) => (
                  <tr key={model}>
                    <th scope="row"><code>{model}</code></th>
                    <td>{money(rate.inputPer1M)}</td>
                    <td>{rate.cachedInputPer1M === undefined ? "—" : money(rate.cachedInputPer1M)}</td>
                    <td>{money(rate.outputPer1M)}</td>
                    {showOffPeak && (
                      <td>
                        {rate.offPeak
                          ? t("{input} input · {output} output", { input: money(rate.offPeak.inputPer1M), output: money(rate.offPeak.outputPer1M) })
                          : "—"}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted pricing-note">
            {t("Prices are per million tokens, in US dollars. Models without a configured rate keep the upstream estimate.")}
          </p>
        </section>
      )}

      {!canManage && <p className="muted pricing-footnote">{t("All prices are set by your workspace administrator.")}</p>}
    </div>
  );
}
