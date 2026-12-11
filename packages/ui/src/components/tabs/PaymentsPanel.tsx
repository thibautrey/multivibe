import React, { useEffect, useState } from "react";
import { Metric } from "../Metric";
import { ApiError } from "../../lib/api";
import { activeLocale, useT } from "../../i18n";
import type {
  DashboardEarnings,
  DashboardPayment,
  DashboardPaymentPack,
  DashboardPaymentsOverview,
  DashboardSubscriptionPlan,
} from "../../types";

type Api = (path: string, init?: RequestInit) => Promise<any>;
type Props = { api: Api };

type PackDraft = {
  id: string;
  label: string;
  price: string;
  credit: string;
  bonus: string;
  enabled: boolean;
};

type WindowCapsDraft = { credit: string; tokens: string; requests: string };

type SubscriptionPlanDraft = {
  id: string;
  name: string;
  /** Optional illustration URL, empty for none. */
  image: string;
  price: string;
  /** Charged amount in the sale currency; empty means "use the USD price". */
  amount: string;
  enabled: boolean;
  fiveHour: WindowCapsDraft;
  week: WindowCapsDraft;
};

const EMPTY_WINDOW_CAPS: WindowCapsDraft = { credit: "", tokens: "", requests: "" };

/** Timestamp of the last automatic onboarding retry, to stop redirect loops. */
const STRIPE_REFRESH_GUARD = "multivibe.connect.refresh-at";

function errorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.message) {
      try {
        const parsed = JSON.parse(error.message) as { message?: string; error?: string };
        if (parsed.message) return parsed.message;
        if (parsed.error) return parsed.error;
      } catch {
        return error.message;
      }
    }
    return `${error.status}`;
  }
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Stripe lists what it still needs as dotted API paths. Admins should not have
 * to read `representative.address.postal_code`, so known prefixes collapse to
 * one actionable label grouped by the part of the account it belongs to, and
 * anything new degrades to a readable phrase.
 */
type StripeRequirementGroup = "business" | "people" | "payouts" | "terms" | "other";

const STRIPE_REQUIREMENT_GROUP_ORDER: StripeRequirementGroup[] = [
  "business",
  "people",
  "payouts",
  "terms",
  "other",
];

const STRIPE_REQUIREMENT_GROUP_LABELS: Record<StripeRequirementGroup, string> = {
  business: "Business details",
  people: "Representative and owners",
  payouts: "Payouts",
  terms: "Terms",
  other: "Other details",
};

const STRIPE_REQUIREMENT_RULES: Array<{
  prefix: string;
  label: string;
  group: StripeRequirementGroup;
}> = [
  { prefix: "business_type", label: "Business type", group: "business" },
  { prefix: "business_profile.mcc", label: "Industry category (MCC)", group: "business" },
  { prefix: "business_profile.name", label: "Business display name", group: "business" },
  {
    prefix: "business_profile.product_description",
    label: "Product description",
    group: "business",
  },
  { prefix: "business_profile.url", label: "Business website", group: "business" },
  { prefix: "business_profile.support_address", label: "Support address", group: "business" },
  { prefix: "business_profile.support_email", label: "Support email", group: "business" },
  { prefix: "business_profile.support_phone", label: "Support phone", group: "business" },
  { prefix: "business_profile.support_url", label: "Support website", group: "business" },
  { prefix: "company.address", label: "Business address", group: "business" },
  { prefix: "company.name", label: "Legal business name", group: "business" },
  { prefix: "company.phone", label: "Business phone", group: "business" },
  { prefix: "company.tax_id_registrar", label: "Tax ID registrar", group: "business" },
  { prefix: "company.tax_id", label: "Business tax ID", group: "business" },
  { prefix: "company.structure", label: "Business structure", group: "business" },
  { prefix: "company.vat_id", label: "VAT number", group: "business" },
  {
    prefix: "company.verification.document",
    label: "Business verification document",
    group: "business",
  },
  { prefix: "individual.address", label: "Home address", group: "people" },
  { prefix: "individual.dob", label: "Date of birth", group: "people" },
  { prefix: "individual.email", label: "Email address", group: "people" },
  { prefix: "individual.first_name", label: "First name", group: "people" },
  { prefix: "individual.id_number", label: "Identity number", group: "people" },
  { prefix: "individual.last_name", label: "Last name", group: "people" },
  { prefix: "individual.phone", label: "Phone number", group: "people" },
  {
    prefix: "individual.verification.document",
    label: "Identity document",
    group: "people",
  },
  { prefix: "representative.address", label: "Representative address", group: "people" },
  { prefix: "representative.dob", label: "Representative date of birth", group: "people" },
  { prefix: "representative.email", label: "Representative email", group: "people" },
  { prefix: "representative.first_name", label: "Representative first name", group: "people" },
  { prefix: "representative.id_number", label: "Representative ID number", group: "people" },
  { prefix: "representative.last_name", label: "Representative last name", group: "people" },
  { prefix: "representative.phone", label: "Representative phone", group: "people" },
  { prefix: "representative.relationship", label: "Representative role", group: "people" },
  {
    prefix: "representative.verification.document",
    label: "Representative ID document",
    group: "people",
  },
  { prefix: "owners.provided", label: "Company owners", group: "people" },
  { prefix: "company.owners_provided", label: "Company owners", group: "people" },
  { prefix: "owners.address", label: "Owner address", group: "people" },
  { prefix: "owners.dob", label: "Owner date of birth", group: "people" },
  { prefix: "owners.email", label: "Owner email", group: "people" },
  { prefix: "owners.first_name", label: "Owner first name", group: "people" },
  { prefix: "owners.id_number", label: "Owner ID number", group: "people" },
  { prefix: "owners.last_name", label: "Owner last name", group: "people" },
  { prefix: "owners.phone", label: "Owner phone", group: "people" },
  { prefix: "owners.relationship", label: "Owner role", group: "people" },
  {
    prefix: "owners.verification.document",
    label: "Owner ID document",
    group: "people",
  },
  { prefix: "directors.provided", label: "Company directors", group: "people" },
  { prefix: "company.directors_provided", label: "Company directors", group: "people" },
  { prefix: "directors.address", label: "Director address", group: "people" },
  { prefix: "directors.dob", label: "Director date of birth", group: "people" },
  { prefix: "directors.email", label: "Director email", group: "people" },
  { prefix: "directors.first_name", label: "Director first name", group: "people" },
  { prefix: "directors.id_number", label: "Director ID number", group: "people" },
  { prefix: "directors.last_name", label: "Director last name", group: "people" },
  { prefix: "directors.phone", label: "Director phone", group: "people" },
  { prefix: "directors.relationship", label: "Director role", group: "people" },
  {
    prefix: "directors.verification.document",
    label: "Director ID document",
    group: "people",
  },
  { prefix: "executives.provided", label: "Company executives", group: "people" },
  { prefix: "company.executives_provided", label: "Company executives", group: "people" },
  { prefix: "external_account", label: "Bank account for payouts", group: "payouts" },
  { prefix: "payout_schedule", label: "Payout schedule", group: "payouts" },
  { prefix: "tos_acceptance", label: "Stripe terms acceptance", group: "terms" },
];

function stripeRequirementLabel(key: string): {
  label: string;
  group: StripeRequirementGroup;
  rank: number;
} {
  for (let index = 0; index < STRIPE_REQUIREMENT_RULES.length; index += 1) {
    const rule = STRIPE_REQUIREMENT_RULES[index];
    if (key === rule.prefix || key.startsWith(`${rule.prefix}.`)) {
      return { label: rule.label, group: rule.group, rank: index };
    }
  }
  const words = key.split(".").filter(Boolean).slice(-2).join(" ").replace(/[_-]+/g, " ");
  return {
    label: words ? words.charAt(0).toUpperCase() + words.slice(1) : key,
    group: "other",
    rank: Number.MAX_SAFE_INTEGER,
  };
}

function stripeRequirementGroups(
  keys: readonly string[],
): Array<{ group: StripeRequirementGroup; labels: string[] }> {
  const buckets = new Map<StripeRequirementGroup, Array<{ label: string; rank: number }>>();
  for (const key of keys) {
    const { label, group, rank } = stripeRequirementLabel(key);
    const entries = buckets.get(group) ?? [];
    if (!entries.some((entry) => entry.label === label)) entries.push({ label, rank });
    buckets.set(group, entries);
  }
  return STRIPE_REQUIREMENT_GROUP_ORDER.map((group) => ({
    group,
    // Follow the rule order so a section reads business → representative →
    // owners instead of whatever order Stripe happened to list.
    labels: (buckets.get(group) ?? [])
      .sort((left, right) => left.rank - right.rank)
      .map((entry) => entry.label),
  })).filter((entry) => entry.labels.length > 0);
}

function priceInput(cents: number): string {
  return (cents / 100).toFixed(2);
}

function money(cents: number | undefined, currency: string): string {
  if (typeof cents !== "number" || !Number.isFinite(cents)) return "—";
  const fraction = currency === "JPY" ? 0 : 2;
  return new Intl.NumberFormat(activeLocale(), {
    style: "currency",
    currency,
    minimumFractionDigits: fraction,
    maximumFractionDigits: fraction,
  }).format(cents / 100);
}

function usd(value: number | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return new Intl.NumberFormat(activeLocale(), {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(value);
}

function packDraft(pack: DashboardPaymentPack): PackDraft {
  return {
    id: pack.id,
    label: pack.label ?? "",
    price: priceInput(pack.amountCents),
    credit: String(pack.creditUsd),
    bonus: pack.bonusUsd ? String(pack.bonusUsd) : "",
    enabled: pack.enabled !== false,
  };
}

function packPayload(draft: PackDraft, currency: string): DashboardPaymentPack | null {
  const price = Number(draft.price.replace(",", "."));
  const credit = Number(draft.credit.replace(",", "."));
  const bonus = draft.bonus.trim() ? Number(draft.bonus.replace(",", ".")) : 0;
  if (!draft.id.trim() || !Number.isFinite(price) || !Number.isFinite(credit)) return null;
  if (!draft.bonus.trim() || Number.isFinite(bonus)) {
    return {
      id: draft.id.trim(),
      currency,
      amountCents: Math.round(price * 100),
      creditUsd: credit,
      ...(draft.label.trim() ? { label: draft.label.trim() } : {}),
      ...(bonus > 0 ? { bonusUsd: bonus } : {}),
      ...(draft.enabled ? {} : { enabled: false }),
    };
  }
  return null;
}

const STATUS_LABEL: Record<string, string> = {
  open: "Awaiting payment",
  paid: "Paid",
  expired: "Expired",
  refunded: "Refunded",
  disputed: "Disputed",
};

function windowCapsDraft(limits: DashboardSubscriptionPlan["fiveHour"]): WindowCapsDraft {
  if (!limits) return { ...EMPTY_WINDOW_CAPS };
  return {
    credit: limits.creditUsd === undefined ? "" : String(limits.creditUsd),
    tokens: limits.maxTokens === undefined ? "" : String(limits.maxTokens),
    requests: limits.maxRequests === undefined ? "" : String(limits.maxRequests),
  };
}

function subscriptionPlanDraft(plan: DashboardSubscriptionPlan): SubscriptionPlanDraft {
  return {
    id: plan.id,
    name: plan.name,
    price: plan.priceUsd === undefined ? "" : String(plan.priceUsd),
    amount: plan.amountCents === undefined ? "" : priceInput(plan.amountCents),
    image: plan.imageUrl ?? "",
    enabled: plan.enabled !== false,
    fiveHour: windowCapsDraft(plan.fiveHour),
    week: windowCapsDraft(plan.week),
  };
}

/** Blank caps are omitted so the server drops that window entirely. */
function planPayload(draft: SubscriptionPlanDraft): Record<string, unknown> {
  return {
    id: draft.id.trim(),
    name: draft.name.trim(),
    enabled: draft.enabled,
    ...(draft.price.trim() ? { priceUsd: Number(draft.price.replace(",", ".")) } : {}),
    ...(draft.image.trim() ? { imageUrl: draft.image.trim() } : {}),
    ...(draft.amount.trim()
      ? { amountCents: Math.round(Number(draft.amount.replace(",", ".")) * 100) }
      : {}),
    fiveHour: {
      creditUsd: draft.fiveHour.credit,
      maxTokens: draft.fiveHour.tokens,
      maxRequests: draft.fiveHour.requests,
    },
    week: {
      creditUsd: draft.week.credit,
      maxTokens: draft.week.tokens,
      maxRequests: draft.week.requests,
    },
  };
}

/** Mirrors the server rule: http(s) URL or a path on this instance. */
function validPlanImage(value: string): boolean {
  const url = value.trim();
  if (!url) return true;
  if (url.length > 500) return false;
  if (url.startsWith("/")) return !url.startsWith("//");
  try {
    const parsed = new URL(url);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function validWindowCaps(caps: WindowCapsDraft): boolean {
  const valid = (value: string, allowZero: boolean) => {
    if (!value.trim()) return true;
    const number = Number(value.replace(",", "."));
    return Number.isFinite(number) && (allowZero ? number >= 0 : number > 0);
  };
  return (
    valid(caps.credit, true) &&
    valid(caps.tokens, false) &&
    valid(caps.requests, false)
  );
}

/** Public docs: where the broker operator token lives (fragment is stable). */
const OPERATOR_TOKEN_DOC_URL =
  "https://github.com/thibautrey/multivibe/blob/main/docs/payments/stripe-marketplace.md#operator-token";

/**
 * Admin marketplace panel: enroll this instance with the MultiVibe broker,
 * connect the admin's own Stripe account once, then sell credit packs.
 */
export function PaymentsPanel({ api }: Props) {
  const tr = useT();
  const [overview, setOverview] = useState<DashboardPaymentsOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [enabled, setEnabled] = useState(false);
  const [carryOver, setCarryOver] = useState(false);
  const [currency, setCurrency] = useState("EUR");
  const [packs, setPacks] = useState<PackDraft[]>([]);
  const [plans, setPlans] = useState<SubscriptionPlanDraft[]>([]);
  const [enrollment, setEnrollment] = useState<{
    code: string;
    verificationUrl: string;
    expiresAt: number;
  } | null>(null);

  const load = async (): Promise<DashboardPaymentsOverview | null> => {
    setLoading(true);
    try {
      const [paymentResult, planResult] = await Promise.allSettled([
        api("payments") as Promise<DashboardPaymentsOverview>,
        api("subscription-plans") as Promise<{ plans?: DashboardSubscriptionPlan[] }>,
      ]);
      if (planResult.status === "fulfilled") {
        setPlans((planResult.value.plans ?? []).map(subscriptionPlanDraft));
      } else {
        setPlans([]);
      }
      if (paymentResult.status === "rejected") throw paymentResult.reason;
      const data = paymentResult.value;
      setOverview(data);
      setEnabled(data.settings.enabled === true);
      setCarryOver(data.settings.carryOverUnusedCredits === true);
      setCurrency(data.settings.currency || "EUR");
      setPacks((data.settings.packs ?? []).map(packDraft));
      // A reload must not lose a ticket that is still waiting for approval.
      setEnrollment(data.settings.pendingEnrollment ?? null);
      setError("");
      return data;
    } catch (err) {
      setError(errorText(err, tr("The marketplace settings could not be loaded.")));
      return null;
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const returned = params.get("connect");
    if (returned) {
      const url = new URL(window.location.href);
      url.searchParams.delete("connect");
      window.history.replaceState({}, "", url.toString());
    }
    void (async () => {
      const data = await load();
      if (returned === "return") {
        setNotice(tr("Stripe onboarding finished. Payout capabilities are updating."));
        try {
          window.sessionStorage.removeItem(STRIPE_REFRESH_GUARD);
        } catch {
          // Private modes can refuse storage; the guard is only an optimisation.
        }
        // Coming back from Stripe: pull the fresh capabilities so the admin does
        // not have to press "refresh" right after finishing the hosted flow.
        try {
          await api("payments/connect?refresh=1");
        } catch {
          // The manual refresh button stays available if Stripe is unreachable.
        }
        await load();
        return;
      }
      if (returned === "refresh") {
        // Stripe redirects here when a single-use link expired. Mint a new one
        // and go straight back, once per minute so a broken account cannot
        // bounce the browser between Stripe and the dashboard.
        let lastAttempt = 0;
        try {
          lastAttempt = Number(window.sessionStorage.getItem(STRIPE_REFRESH_GUARD) ?? 0);
        } catch {
          lastAttempt = 0;
        }
        if (Date.now() - lastAttempt < 60_000) {
          setNotice(
            tr("The Stripe onboarding link expired. Start a new one with the Stripe button below."),
          );
        } else {
          try {
            window.sessionStorage.setItem(STRIPE_REFRESH_GUARD, String(Date.now()));
          } catch {
            // Ignore storage failures.
          }
          setNotice(tr("The Stripe onboarding link expired. Opening a new one…"));
          try {
            const result = (await api("payments/connect/onboarding", {
              method: "POST",
            })) as { url?: string };
            if (result?.url) {
              window.location.assign(result.url);
              return;
            }
          } catch {
            // Fall through to the manual button.
          }
          try {
            window.sessionStorage.removeItem(STRIPE_REFRESH_GUARD);
          } catch {
            // Ignore storage failures.
          }
          setNotice(
            tr("The Stripe onboarding link expired. Start a new one with the Stripe button below."),
          );
        }
        return;
      }
      // Stripe verifies accounts asynchronously, often without another browser
      // redirect. Refresh a non-active account on open so a completed account
      // stops offering "Continue onboarding" (which only replays Stripe's
      // "Review and confirm" page).
      const connect = data?.settings?.connect;
      if (connect?.accountId && connect.chargesEnabled !== true) {
        try {
          await api("payments/connect?refresh=1");
          await load();
        } catch {
          // Keep the stored snapshot; the manual button stays available.
        }
      }
    })();
    // `load` only depends on the stable api function.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const settings = overview?.settings;
  const connect = settings?.connect;
  const requirements = stripeRequirementGroups(connect?.requirementsDue ?? []);
  const earnings: DashboardEarnings | undefined = overview?.earnings;
  const connected = connect?.chargesEnabled === true;
  const enrolled = settings?.secretConfigured === true;

  const run = async (label: string, action: () => Promise<void>) => {
    setBusy(label);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (err) {
      setError(errorText(err, tr("The marketplace request failed.")));
    } finally {
      setBusy("");
    }
  };

  const saveSettings = async (patch: Record<string, unknown>) => {
    const response = await api("payments/settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
    setOverview((current) =>
      current ? { ...current, settings: { ...current.settings, ...response.settings } } : current,
    );
  };

  /**
   * One click: once the broker accepted the instance, go straight to Stripe's
   * hosted onboarding instead of asking for a second button press.
   */
  const finishEnrollment = async (message: string) => {
    setEnrollment(null);
    setNotice(message);
    await load();
    try {
      const result = (await api("payments/connect/onboarding", { method: "POST" })) as {
        url?: string;
      };
      if (result?.url) {
        window.location.assign(result.url);
        return;
      }
    } catch {
      // Stripe may still be unconfigured on the broker: keep the instance
      // connected and let the admin retry from the Connect button.
    }
    setNotice(tr("This instance is now connected. Connect Stripe to start charging members."));
  };

  const startEnrollment = () =>
    run("enroll", async () => {
      const result = (await api("payments/enrollment", {
        method: "POST",
        body: JSON.stringify({ name: window.location.hostname, currency }),
      })) as
        | { status: "enrolled"; instanceId: string; name?: string }
        | { status: "pending"; code: string; verificationUrl: string; expiresAt: number };
      if (result.status === "enrolled") {
        await finishEnrollment(tr("This instance is now connected to the marketplace."));
        return;
      }
      setEnrollment({
        code: result.code,
        verificationUrl: result.verificationUrl,
        expiresAt: result.expiresAt,
      });
      setNotice(tr("Approve this instance in the marketplace, then check the enrollment."));
    });

  const pollEnrollment = () =>
    run("poll", async () => {
      const result = (await api("payments/enrollment")) as { status: string };
      if (result.status === "enrolled") {
        await finishEnrollment(tr("This instance is now connected to the marketplace."));
      } else {
        setNotice(tr("The marketplace has not approved this instance yet."));
        await load();
      }
    });

  const connectStripe = () =>
    run("connect", async () => {
      const result = (await api("payments/connect/onboarding", { method: "POST" })) as {
        url: string;
      };
      if (result.url) window.location.assign(result.url);
    });

  const refreshConnect = () =>
    run("refresh", async () => {
      await api("payments/connect?refresh=1");
      await load();
      setNotice(tr("Stripe status refreshed."));
    });

  const openDashboard = () =>
    run("dashboard", async () => {
      const result = (await api("payments/connect?loginLink=1")) as {
        connect?: { dashboardUrl?: string };
      };
      if (result.connect?.dashboardUrl) window.open(result.connect.dashboardUrl, "_blank", "noopener");
      else setNotice(tr("Stripe does not expose a dashboard link yet."));
      await load();
    });

  const sync = () =>
    run("sync", async () => {
      const result = (await api("payments/sync", { method: "POST" })) as {
        applied?: number;
        reconciled?: { credited?: number; refunded?: number };
      };
      await load();
      setNotice(
        tr("Synchronized {applied} events.", { applied: String(result.applied ?? 0) }),
      );
    });

  const disconnect = () => {
    if (!window.confirm(tr("Disconnect this instance from the marketplace? Existing wallets stay untouched."))) {
      return;
    }
    void run("disconnect", async () => {
      await api("payments/disconnect", { method: "POST" });
      await load();
      setNotice(tr("This instance is disconnected. Members can no longer buy credit."));
    });
  };

  const savePacks = () =>
    run("packs", async () => {
      const payload = packs.map((draft) => packPayload(draft, currency));
      if (payload.some((pack) => !pack)) {
        setError(tr("Every pack needs an id, a price and a credit amount."));
        return;
      }
      await saveSettings({ packs: payload, currency });
      setNotice(tr("Credit packs saved."));
    });

  const refund = (payment: DashboardPayment) => {
    const remaining = payment.amountCents - (payment.refundedCents ?? 0);
    const answer = window.prompt(
      tr("Refund amount in {currency} (blank for the full {amount}).", {
        currency: payment.currency,
        amount: money(remaining, payment.currency),
      }),
      "",
    );
    if (answer === null) return;
    const parsed = answer.trim() ? Number(answer.replace(",", ".")) : undefined;
    if (parsed !== undefined && (!Number.isFinite(parsed) || parsed <= 0)) {
      setError(tr("Enter a positive refund amount."));
      return;
    }
    void run("refund", async () => {
      await api("payments/refund", {
        method: "POST",
        body: JSON.stringify({
          paymentId: payment.paymentId,
          ...(parsed !== undefined ? { amountCents: Math.round(parsed * 100) } : {}),
        }),
      });
      await load();
      setNotice(tr("Refund registered. The member's wallet follows on the next sync."));
    });
  };

  const toggleEnabled = (next: boolean) => {
    setEnabled(next);
    void run("enabled", async () => {
      await saveSettings({ enabled: next });
      setNotice(next ? tr("Marketplace billing is on.") : tr("Marketplace billing is off."));
    });
  };

  const toggleCarryOver = (next: boolean) => {
    setCarryOver(next);
    void run("carry", async () => {
      await saveSettings({ carryOverUnusedCredits: next });
      setNotice(
        next
          ? tr("Unused subscription credit now carries over.")
          : tr("Unused subscription credit expires at the end of the month again."),
      );
    });
  };

  const addPack = () => {
    setPacks((current) => [
      ...current,
      { id: `pack_${current.length + 1}`, label: "", price: "5.00", credit: "5", bonus: "", enabled: true },
    ]);
  };

  const removePack = (index: number) => {
    setPacks((current) => current.filter((_, position) => position !== index));
  };

  const updatePack = (index: number, patch: Partial<PackDraft>) => {
    setPacks((current) =>
      current.map((draft, position) => (position === index ? { ...draft, ...patch } : draft)),
    );
  };

  const savePlans = () =>
    run("plans", async () => {
      const invalid = plans.some((draft) => {
        const price = draft.price.trim()
          ? Number(draft.price.replace(",", "."))
          : 0;
        const amount = draft.amount.trim()
          ? Number(draft.amount.replace(",", "."))
          : 0;
        return (
          !draft.id.trim() ||
          !draft.name.trim() ||
          !Number.isFinite(price) ||
          price < 0 ||
          !Number.isFinite(amount) ||
          amount < 0 ||
          !validPlanImage(draft.image) ||
          !validWindowCaps(draft.fiveHour) ||
          !validWindowCaps(draft.week)
        );
      });
      if (invalid) {
        setError(
          tr("Every plan needs an id and a name; caps must be positive numbers."),
        );
        return;
      }
      const result = (await api("subscription-plans", {
        method: "PUT",
        body: JSON.stringify({ plans: plans.map(planPayload) }),
      })) as { plans?: DashboardSubscriptionPlan[] };
      setPlans((result.plans ?? []).map(subscriptionPlanDraft));
      setNotice(tr("Subscription plans saved."));
    });

  const addPlan = () => {
    setPlans((current) => [
      ...current,
      {
        id: `plan_${current.length + 1}`,
        name: "",
        image: "",
        price: "",
        amount: "",
        enabled: true,
        fiveHour: { ...EMPTY_WINDOW_CAPS },
        week: { ...EMPTY_WINDOW_CAPS },
      },
    ]);
  };

  const removePlan = (index: number) => {
    setPlans((current) => current.filter((_, position) => position !== index));
  };

  const updatePlan = (index: number, patch: Partial<SubscriptionPlanDraft>) => {
    setPlans((current) =>
      current.map((draft, position) => (position === index ? { ...draft, ...patch } : draft)),
    );
  };

  const updatePlanCaps = (
    index: number,
    window: "fiveHour" | "week",
    patch: Partial<WindowCapsDraft>,
  ) => {
    setPlans((current) =>
      current.map((draft, position) =>
        position === index
          ? { ...draft, [window]: { ...draft[window], ...patch } }
          : draft,
      ),
    );
  };

  const connectionTone = connected
    ? "success"
    : connect?.status === "restricted"
      ? "danger"
      : "warning";
  const verificationPending = connect?.verificationPending === true && !connected;
  const connectionLabel = connected
    ? tr("Active")
    : connect?.status === "restricted"
      ? tr("Restricted")
      : verificationPending
        ? tr("Pending review")
        : tr("Stripe not connected");

  return (
    <div className="tab-stack">
      <section className="panel payments-panel">
        <div className="section-split-header">
          <div>
            <h2>{tr("Marketplace billing")}</h2>
            <p className="muted">
              {tr("Sell prepaid credit and subscriptions with your own Stripe account. The marketplace keeps {rate} commission per payment.", {
                rate: `${((settings?.commissionBps ?? 500) / 100).toFixed(2)}%`,
              })}
            </p>
          </div>
          <button className="btn secondary" type="button" disabled={loading} onClick={() => void load()}>
            {loading ? tr("Refreshing…") : tr("Refresh")}
          </button>
        </div>
        {error && <div className="error">{error}</div>}
        {notice && <div className="notice">{notice}</div>}

        {!enrolled ? (
          <div className="compact-empty-state">
            <strong>{tr("Activate the marketplace")}</strong>
            <span>
              {tr("One click joins this instance to the MultiVibe marketplace. You then connect your own Stripe account to get paid.")}
            </span>
            <p className="field-help">
              {tr("Billing stays off until Stripe is connected. The marketplace keeps {rate} commission per payment.", {
                rate: `${((settings?.commissionBps ?? 500) / 100).toFixed(2)}%`,
              })}
            </p>
            {enrollment ? (
              <div className="tab-stack">
                <p>
                  {tr("Enrollment code")}: <code>{enrollment.code}</code>
                </p>
                <p>
                  <a href={enrollment.verificationUrl} target="_blank" rel="noreferrer">
                    {tr("Open the marketplace to approve this instance")}
                  </a>
                </p>
                <p className="field-help">
                  {tr("This marketplace requires operator approval. The page asks for its operator token: the MARKETPLACE_OPERATOR_TOKEN value in services/marketplace/.env on the host that runs the marketplace. It is not an instance admin token.")}
                </p>
                <p className="field-help">
                  <a href={OPERATOR_TOKEN_DOC_URL} target="_blank" rel="noreferrer">
                    {tr("Where do I find it? ↗")}
                  </a>
                </p>
                <button className="btn" type="button" disabled={Boolean(busy)} onClick={() => void pollEnrollment()}>
                  {busy === "poll" ? tr("Checking…") : tr("Check enrollment")}
                </button>
              </div>
            ) : (
              <button className="btn" type="button" disabled={Boolean(busy)} onClick={() => void startEnrollment()}>
                {busy === "enroll" ? tr("Connecting…") : tr("Activate the marketplace")}
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="overview-metrics">
              <Metric
                title={tr("Connection")}
                value={connectionLabel}
                detail={connect?.accountId ?? tr("No Stripe account yet")}
                tone={connectionTone}
              />
              <Metric
                title={tr("Instance")}
                value={settings?.instanceId ?? "—"}
                detail={settings?.brokerUrl ?? "—"}
              />
              <Metric
                title={tr("Commission")}
                value={`${((settings?.commissionBps ?? 0) / 100).toFixed(2)}%`}
                detail={tr("Snapshotted on every payment")}
              />
              <Metric
                title={tr("Charges & payouts")}
                value={connect?.chargesEnabled ? tr("Enabled") : tr("Disabled")}
                detail={connect?.payoutsEnabled ? tr("Payouts enabled") : tr("Payouts not enabled yet")}
                tone={connect?.chargesEnabled ? "success" : "warning"}
              />
            </div>

            {requirements.length ? (
              <div className="stripe-requirements">
                <div className="stripe-requirements-head">
                  <strong>{tr("Finish the Stripe setup")}</strong>
                  <span className="muted">
                    {tr("Stripe collects these details during the hosted onboarding.")}
                  </span>
                </div>
                <div className="stripe-requirements-groups">
                  {requirements.map((entry) => (
                    <div className="stripe-requirements-group" key={entry.group}>
                      <span className="stripe-requirements-title">
                        {tr(STRIPE_REQUIREMENT_GROUP_LABELS[entry.group])}
                      </span>
                      <ul className="stripe-requirements-list">
                        {entry.labels.map((label) => (
                          <li key={label}>{tr(label)}</li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="inline wrap">
              {connected ? null : verificationPending ? (
                <p className="field-help">
                  {tr("Stripe has received the information and is reviewing it. Charges turn on automatically once the account is approved; no further action is needed right now.")}
                </p>
              ) : (
                <button className="btn" type="button" disabled={Boolean(busy)} onClick={() => void connectStripe()}>
                  {connect?.accountId ? tr("Continue Stripe onboarding") : tr("Connect Stripe")}
                </button>
              )}
              <button className="btn secondary" type="button" disabled={Boolean(busy)} onClick={() => void refreshConnect()}>
                {tr("Refresh Stripe status")}
              </button>
              <button className="btn secondary" type="button" disabled={Boolean(busy) || !connected} onClick={() => void openDashboard()}>
                {tr("Open Stripe dashboard")}
              </button>
              <button className="btn secondary" type="button" disabled={Boolean(busy)} onClick={() => void sync()}>
                {busy === "sync" ? tr("Synchronizing…") : tr("Sync payments now")}
              </button>
              <button className="btn danger" type="button" disabled={Boolean(busy)} onClick={disconnect}>
                {tr("Disconnect")}
              </button>
            </div>
          </>
        )}
      </section>

      {enrolled ? (
        <section className="panel payment-settings">
          <div className="section-split-header">
            <div>
              <h2>{tr("Marketplace settings")}</h2>
              <p className="muted">
                {tr("Members see these packs on their Credit page once Stripe accepts charges.")}
              </p>
            </div>
            <label className="inline payment-settings-switch">
              <input
                type="checkbox"
                checked={enabled}
                disabled={Boolean(busy)}
                onChange={(event) => toggleEnabled(event.target.checked)}
              />
              <span>
                <strong>{tr("Billing enabled")}</strong>
                <small className="muted">
                  {tr("Turn new checkouts on or off without deleting the packs.")}
                </small>
              </span>
            </label>
          </div>

          <div className="payment-settings-section">
            <h3>{tr("Currency")}</h3>
            <div className="form-grid">
              <label className="control-field payment-settings-currency">
                <input
                  value={currency}
                  maxLength={3}
                  aria-label={tr("Currency")}
                  disabled={Boolean(busy)}
                  onChange={(event) => setCurrency(event.target.value.toUpperCase())}
                  onBlur={() => {
                    const next = currency.trim().toUpperCase();
                    if (/^[A-Z]{3}$/.test(next)) setCurrency(next);
                  }}
                />
                <span className="field-help">
                  {tr("Prices are charged in this currency by your Stripe account.")}
                </span>
              </label>
            </div>
          </div>

          <div className="payment-settings-section">
            <div className="section-split-header">
              <div>
                <h3>{tr("Credit packs")}</h3>
                <p className="muted">
                  {tr("One-time top-ups members can buy for their prepaid balance.")}
                </p>
              </div>
            </div>
            {packs.length === 0 ? (
              <div className="compact-empty-state">
                <strong>{tr("No packs yet")}</strong>
                <span>{tr("Add a pack so members have something to buy.")}</span>
              </div>
            ) : (
              <div className="payment-settings-list">
                {packs.map((draft, index) => (
                  <article className="payment-settings-card" key={index}>
                    <div className="payment-settings-card-head">
                      <div className="payment-settings-card-title">
                        <strong>{draft.label || draft.id || tr("New pack")}</strong>
                        <small className="muted">
                          {currency} · {draft.credit ? `${draft.credit} USD` : tr("No credit yet")}
                        </small>
                      </div>
                      <label className="inline">
                        <input
                          type="checkbox"
                          checked={draft.enabled}
                          disabled={Boolean(busy)}
                          onChange={(event) => updatePack(index, { enabled: event.target.checked })}
                        />
                        <span>{tr("Enabled")}</span>
                      </label>
                      <button className="btn ghost" type="button" disabled={Boolean(busy)} onClick={() => removePack(index)}>
                        {tr("Remove")}
                      </button>
                    </div>
                    <div className="form-grid payment-settings-card-fields">
                      <label className="control-field">
                        <span className="control-label">{tr("Pack id")}</span>
                        <input
                          value={draft.id}
                          disabled={Boolean(busy)}
                          onChange={(event) => updatePack(index, { id: event.target.value })}
                        />
                      </label>
                      <label className="control-field">
                        <span className="control-label">{tr("Label")}</span>
                        <input
                          value={draft.label}
                          placeholder={tr("Optional")}
                          disabled={Boolean(busy)}
                          onChange={(event) => updatePack(index, { label: event.target.value })}
                        />
                      </label>
                      <label className="control-field">
                        <span className="control-label">{tr("Price ({currency})", { currency })}</span>
                        <input
                          inputMode="decimal"
                          value={draft.price}
                          disabled={Boolean(busy)}
                          onChange={(event) => updatePack(index, { price: event.target.value })}
                        />
                      </label>
                      <label className="control-field">
                        <span className="control-label">{tr("Credit (USD)")}</span>
                        <input
                          inputMode="decimal"
                          value={draft.credit}
                          disabled={Boolean(busy)}
                          onChange={(event) => updatePack(index, { credit: event.target.value })}
                        />
                      </label>
                      <label className="control-field">
                        <span className="control-label">{tr("Bonus (USD)")}</span>
                        <input
                          inputMode="decimal"
                          value={draft.bonus}
                          placeholder="0"
                          disabled={Boolean(busy)}
                          onChange={(event) => updatePack(index, { bonus: event.target.value })}
                        />
                      </label>
                    </div>
                  </article>
                ))}
              </div>
            )}
            <div className="inline wrap payment-settings-actions">
              <button className="btn secondary" type="button" disabled={Boolean(busy)} onClick={addPack}>
                {tr("Add pack")}
              </button>
              <button className="btn" type="button" disabled={Boolean(busy)} onClick={() => void savePacks()}>
                {busy === "packs" ? tr("Saving…") : tr("Save packs")}
              </button>
            </div>
          </div>
        </section>
      ) : null}

      <section className="panel payment-settings">
        <div className="section-split-header">
          <div>
            <h2>{tr("Subscription plans")}</h2>
            <p className="muted">
              {tr("Reusable quota presets. Assign one to a member in Users; the 5-hour and weekly windows reset automatically.")}
            </p>
          </div>
        </div>
        <label className="inline payment-settings-switch">
          <input
            type="checkbox"
            checked={carryOver}
            disabled={Boolean(busy)}
            onChange={(event) => toggleCarryOver(event.target.checked)}
          />
          <span>
            <strong>{tr("Carry over unused credit")}</strong>
            <small className="muted">
              {tr(
                "A subscriber keeps the monthly credit they did not spend: it is added to the next month's quota, and while it lasts the 5-hour and weekly limits do not apply. It is lost if the subscription ends.",
              )}
            </small>
          </span>
        </label>
        {plans.length === 0 ? (
          <div className="compact-empty-state">
            <strong>{tr("No plans yet")}</strong>
            <span>{tr("Add a plan to reuse the same quotas across members.")}</span>
          </div>
        ) : (
          <div className="payment-settings-list">
            {plans.map((draft, index) => (
              <article className="payment-settings-card" key={index}>
                <div className="payment-settings-card-head">
                  <div className="payment-settings-card-title">
                    <strong>{draft.name || tr("New plan")}</strong>
                    <small className="muted">
                      {draft.price
                        ? tr("{price} USD / month", { price: draft.price })
                        : tr("No monthly price")}
                      {draft.amount
                        ? tr(" · {amount} {currency} charged", {
                            amount: draft.amount,
                            currency: settings?.currency ?? "EUR",
                          })
                        : null}
                    </small>
                  </div>
                  <label className="inline">
                    <input
                      type="checkbox"
                      checked={draft.enabled}
                      disabled={Boolean(busy)}
                      onChange={(event) => updatePlan(index, { enabled: event.target.checked })}
                    />
                    <span>{tr("Enabled")}</span>
                  </label>
                  <button className="btn ghost" type="button" disabled={Boolean(busy)} onClick={() => removePlan(index)}>
                    {tr("Remove")}
                  </button>
                </div>
                <div className="form-grid payment-settings-card-fields">
                  <label className="control-field">
                    <span className="control-label">{tr("Plan id")}</span>
                    <input
                      value={draft.id}
                      disabled={Boolean(busy)}
                      onChange={(event) => updatePlan(index, { id: event.target.value })}
                    />
                  </label>
                  <label className="control-field">
                    <span className="control-label">{tr("Name")}</span>
                    <input
                      value={draft.name}
                      placeholder={tr("Pro")}
                      disabled={Boolean(busy)}
                      onChange={(event) => updatePlan(index, { name: event.target.value })}
                    />
                  </label>
                  <label className="control-field">
                    <span className="control-label">{tr("Illustration URL (optional)")}</span>
                    <input
                      value={draft.image}
                      placeholder="https://…"
                      disabled={Boolean(busy)}
                      onChange={(event) => updatePlan(index, { image: event.target.value })}
                    />
                  </label>
                  <label className="control-field">
                    <span className="control-label">{tr("Monthly price (USD)")}</span>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={draft.price}
                      placeholder={tr("Optional")}
                      disabled={Boolean(busy)}
                      onChange={(event) => updatePlan(index, { price: event.target.value })}
                    />
                  </label>
                  <label className="control-field">
                    <span className="control-label">
                      {tr("Charged per month ({currency})", {
                        currency: settings?.currency ?? "EUR",
                      })}
                    </span>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={draft.amount}
                      placeholder={tr("Defaults to the USD price")}
                      disabled={Boolean(busy)}
                      onChange={(event) => updatePlan(index, { amount: event.target.value })}
                    />
                  </label>
                </div>
                <div className="payment-settings-windows">
                  {(["fiveHour", "week"] as const).map((window) => (
                    <fieldset className="payment-settings-window" key={window}>
                      <legend>
                        {window === "fiveHour" ? tr("5-hour window") : tr("Weekly window")}
                      </legend>
                      <div className="form-grid payment-settings-card-fields">
                        <label className="control-field">
                          <span className="control-label">{tr("Credit cap (USD)")}</span>
                          <input
                            inputMode="decimal"
                            value={draft[window].credit}
                            placeholder={tr("Unlimited")}
                            disabled={Boolean(busy)}
                            onChange={(event) =>
                              updatePlanCaps(index, window, { credit: event.target.value })
                            }
                          />
                        </label>
                        <label className="control-field">
                          <span className="control-label">{tr("Token cap")}</span>
                          <input
                            inputMode="numeric"
                            value={draft[window].tokens}
                            placeholder={tr("Unlimited")}
                            disabled={Boolean(busy)}
                            onChange={(event) =>
                              updatePlanCaps(index, window, { tokens: event.target.value })
                            }
                          />
                        </label>
                        <label className="control-field">
                          <span className="control-label">{tr("Request cap")}</span>
                          <input
                            inputMode="numeric"
                            value={draft[window].requests}
                            placeholder={tr("Unlimited")}
                            disabled={Boolean(busy)}
                            onChange={(event) =>
                              updatePlanCaps(index, window, { requests: event.target.value })
                            }
                          />
                        </label>
                      </div>
                      <small className="muted">
                        {tr("Leave every cap blank to skip this window.")}
                      </small>
                    </fieldset>
                  ))}
                </div>
              </article>
            ))}
          </div>
        )}
        <div className="inline wrap payment-settings-actions">
          <button className="btn secondary" type="button" disabled={Boolean(busy)} onClick={addPlan}>
            {tr("Add plan")}
          </button>
          <button className="btn" type="button" disabled={Boolean(busy)} onClick={() => void savePlans()}>
            {busy === "plans" ? tr("Saving…") : tr("Save plans")}
          </button>
        </div>
      </section>

      {enrolled && connected ? (
        <section className="panel">
          <div className="section-split-header">
            <div>
              <h2>{tr("Earnings")}</h2>
              <p className="muted">
                {tr("What your Stripe account keeps after the marketplace commission and refunds.")}
              </p>
            </div>
          </div>
          <div className="overview-metrics">
            <Metric
              title={tr("Gross")}
              value={money(earnings?.grossCents, earnings?.currency ?? currency)}
              detail={tr("{count} paid checkouts", { count: String(earnings?.paidCount ?? 0) })}
            />
            <Metric
              title={tr("Commission")}
              value={money(earnings?.feeCents, earnings?.currency ?? currency)}
              detail={tr("Paid to the marketplace")}
            />
            <Metric
              title={tr("Refunded")}
              value={money(earnings?.refundedCents, earnings?.currency ?? currency)}
              detail={tr("Returned to members")}
            />
            <Metric
              title={tr("Net")}
              value={money(earnings?.netCents, earnings?.currency ?? currency)}
              detail={tr("Before Stripe fees")}
            />
          </div>

          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{tr("Date")}</th>
                  <th>{tr("Member")}</th>
                  <th>{tr("Amount")}</th>
                  <th>{tr("Credit")}</th>
                  <th>{tr("Status")}</th>
                  <th aria-label={tr("Actions")} />
                </tr>
              </thead>
              <tbody>
                {(overview?.payments ?? []).map((payment) => (
                  <tr key={payment.paymentId}>
                    <td>{new Date(payment.createdAt).toLocaleString(activeLocale())}</td>
                    <td>{payment.userRef}</td>
                    <td>{money(payment.amountCents, payment.currency)}</td>
                    <td>{usd(payment.creditUsd)}</td>
                    <td>{tr(STATUS_LABEL[payment.status] ?? payment.status)}</td>
                    <td>
                      {payment.status === "paid" ? (
                        <button className="btn ghost" type="button" disabled={Boolean(busy)} onClick={() => refund(payment)}>
                          {tr("Refund")}
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
                {(overview?.payments ?? []).length === 0 ? (
                  <tr>
                    <td colSpan={6} className="muted">
                      {tr("No payments yet.")}
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </div>
  );
}
