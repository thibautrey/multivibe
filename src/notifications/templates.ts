import { MULTIVIBE_CLOUD_API_BASE_URL } from "../config.js";
import type {
  NotificationEvent,
  NotificationPayloads,
  RenderedEmail,
  TokenRankSummary,
} from "./types.js";

const USD_FORMATTER = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

const DATE_FORMATTER = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeZone: "UTC",
});

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escape every interpolated value before it enters an HTML or attribute context. */
export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (character) => HTML_ESCAPES[character]);
}

/** Amounts are always USD, formatted the same way in every locale. */
export function formatUsd(value: number): string {
  return USD_FORMATTER.format(Number.isFinite(value) ? value : 0);
}

const INTEGER_FORMATTER = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 0,
});

const COMPACT_FORMATTER = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

const PERCENT_FORMATTER = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 1,
});

function formatCount(value: number): string {
  return INTEGER_FORMATTER.format(Number.isFinite(value) ? Math.round(value) : 0);
}

/** Token volumes read better as `2.4M` than as a long exact number. */
function formatCompact(value: number): string {
  return COMPACT_FORMATTER.format(Number.isFinite(value) ? value : 0);
}

function formatPercent(value: number): string {
  const bounded = Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
  return `${PERCENT_FORMATTER.format(bounded)}%`;
}

function formatLatency(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "—";
  return value >= 1_000
    ? `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)} s`
    : `${Math.round(value)} ms`;
}

/** Keep a provider model id readable inside a narrow email column. */
function shortLabel(value: string, max = 44): string {
  const clean = plainText(value);
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** Collapse control characters/newlines so a value cannot forge a header or line. */
function plainText(value: unknown): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
}

/** Only absolute http(s) links are allowed in CTA buttons. */
function safeHttpUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.username || url.password) return undefined;
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function appBaseUrl(value: string): string {
  const safe = safeHttpUrl(value) ?? MULTIVIBE_CLOUD_API_BASE_URL;
  return safe.replace(/\/+$/, "");
}

function greeting(recipientName: string | undefined): string {
  const name = plainText(recipientName);
  return name ? `Hi ${name},` : "Hi,";
}

function billingUrl(context: TemplateContext, override: unknown): string {
  return safeHttpUrl(override) ?? `${appBaseUrl(context.appUrl)}/billing`;
}

type OnboardingCopy = {
  subject: string;
  preheader: string;
  heading: string;
  /** Completes "Hi <name>,"; keep it a full sentence. */
  intro: string;
  ctaLabel: string;
  /** Dashboard path used when the event carries no absolute link. */
  fallbackPath: string;
};

/**
 * Product-tip emails share one shell: no amounts or account data, a dashboard
 * CTA and, when the journey provides it, a one-click unsubscribe link.
 */
function onboardingTemplate(
  data: { ctaUrl?: string; unsubscribeUrl?: string },
  context: TemplateContext,
  copy: OnboardingCopy,
): TemplateOutput {
  const unsubscribeUrl = safeHttpUrl(data.unsubscribeUrl);
  return {
    subject: copy.subject,
    preheader: copy.preheader,
    heading: copy.heading,
    intro: `${greeting(context.recipientName)} ${copy.intro}`,
    details: [],
    ctaLabel: copy.ctaLabel,
    ctaUrl: safeHttpUrl(data.ctaUrl) ?? `${appBaseUrl(context.appUrl)}${copy.fallbackPath}`,
    ...(unsubscribeUrl
      ? { footerLink: { label: "Unsubscribe from product tips", url: unsubscribeUrl } }
      : {}),
  };
}

type TemplateContext = {
  recipientName?: string;
  appUrl: string;
};

type DetailRow = { label: string; value: string };

/** A rounded tile in the two-column metrics grid used by data-heavy emails. */
type MetricTile = { label: string; value: string; hint?: string };

/**
 * Render an anonymous position as a metric tile.
 *
 * Only the recipient's rank, the cohort size and the share of members behind
 * them are read; no other member's name, amount or identifier is available.
 * A missing or inconsistent rank is simply omitted.
 */
function rankTile(
  rank: TokenRankSummary | undefined,
  label: string,
): MetricTile | undefined {
  if (!rank) return undefined;
  const participants = Math.round(Number(rank.participants));
  const position = Math.round(Number(rank.rank));
  if (
    !Number.isFinite(participants) ||
    participants < 1 ||
    !Number.isFinite(position) ||
    position < 1 ||
    position > participants
  ) {
    return undefined;
  }
  const ahead = Math.max(
    0,
    Math.min(100, Math.round(Number(rank.aheadPercent) || 0)),
  );
  return {
    label,
    value: `#${formatCount(position)} of ${formatCount(participants)}`,
    hint: `ahead of ${formatCount(ahead)}% of members`,
  };
}

type TemplateOutput = {
  subject: string;
  preheader: string;
  heading: string;
  intro: string;
  details: DetailRow[];
  /** Optional stat grid rendered above the CTA. */
  metrics?: MetricTile[];
  ctaLabel: string;
  ctaUrl: string;
  footerNote?: string;
  /** Optional footer link, for example a one-click unsubscribe. */
  footerLink?: { label: string; url: string };
  /** Optional transport headers, for example `List-Unsubscribe`. */
  headers?: Record<string, string>;
};

const TEMPLATES: {
  [K in keyof NotificationPayloads]: (
    data: NotificationPayloads[K],
    context: TemplateContext,
  ) => TemplateOutput;
} = {
  balance_low: (data, context) => {
    const balance = formatUsd(data.remainingCreditUsd);
    const details: DetailRow[] = [{ label: "Available credit", value: balance }];
    if (Number.isFinite(data.thresholdUsd)) {
      details.push({
        label: "Low-balance threshold",
        value: formatUsd(data.thresholdUsd ?? 0),
      });
    }
    return {
      subject: "Your MultiVibe credit is low",
      preheader: `Your available credit is ${balance}. Add credit to keep requests running.`,
      heading: "Your credit is running low",
      intro: `${greeting(context.recipientName)} your available MultiVibe credit is ${balance}. Add credit to keep your requests running without interruption.`,
      details,
      ctaLabel: "Add credit",
      ctaUrl: billingUrl(context, data.ctaUrl),
    };
  },
  topup_succeeded: (data, context) => {
    const amount = formatUsd(data.amountUsd);
    const details: DetailRow[] = [{ label: "Amount added", value: amount }];
    if (Number.isFinite(data.balanceUsd)) {
      details.push({
        label: "New balance",
        value: formatUsd(data.balanceUsd ?? 0),
      });
    }
    return {
      subject: "Your MultiVibe top-up succeeded",
      preheader: `${amount} was added to your MultiVibe balance.`,
      heading: "Top-up confirmed",
      intro: `${greeting(context.recipientName)} ${amount} was added to your MultiVibe balance. You can keep using MultiVibe right away.`,
      details,
      ctaLabel: "View billing",
      ctaUrl: billingUrl(context, data.ctaUrl),
    };
  },
  credit_added: (data, context) => {
    const amount = formatUsd(data.amountUsd);
    const details: DetailRow[] = [{ label: "Amount added", value: amount }];
    if (Number.isFinite(data.balanceUsd)) {
      details.push({
        label: "New prepaid balance",
        value: formatUsd(data.balanceUsd ?? 0),
      });
    }
    const note = plainText(data.note);
    if (note) details.push({ label: "Note", value: note });
    return {
      subject: "Credit added to your MultiVibe account",
      preheader: `${amount} was added to your MultiVibe account by an administrator.`,
      heading: "Credit added",
      intro: `${greeting(context.recipientName)} an administrator added ${amount} to your MultiVibe account. You can keep using MultiVibe right away.`,
      details,
      ctaLabel: "View credit",
      ctaUrl: billingUrl(context, data.ctaUrl),
    };
  },
  test_email: (data, context) => ({
    subject: "Your MultiVibe email notifications are working",
    preheader: "This is a delivery check from your MultiVibe dashboard.",
    heading: "Email delivery works",
    intro: `${greeting(context.recipientName)} this message was sent by your MultiVibe dashboard to confirm that account emails reach this inbox. No action is needed.`,
    details: [],
    ctaLabel: "Open MultiVibe",
    ctaUrl: billingUrl(context, data.ctaUrl),
  }),
  spend_limit_reached: (data, context) => {
    const limit = formatUsd(data.limitUsd);
    const period = plainText(data.periodLabel);
    const details: DetailRow[] = [{ label: "Spend limit", value: limit }];
    if (Number.isFinite(data.spentUsd)) {
      details.push({
        label: "Amount spent",
        value: formatUsd(data.spentUsd ?? 0),
      });
    }
    if (period) details.push({ label: "Period", value: period });
    return {
      subject: "You reached your MultiVibe spend limit",
      preheader: `Your MultiVibe spending reached the ${limit} limit${period ? ` for ${period}` : ""}.`,
      heading: "Spend limit reached",
      intro: `${greeting(context.recipientName)} your MultiVibe spending reached the ${limit} limit${period ? ` for ${period}` : ""}. Add credit or review your billing settings to keep using MultiVibe.`,
      details,
      ctaLabel: "Review billing",
      ctaUrl: billingUrl(context, data.ctaUrl),
    };
  },
  onboarding_connect_provider: (data, context) =>
    onboardingTemplate(data, context, {
      subject: "One place for all your AI accounts",
      preheader: "Add your own provider accounts once, then use them from every tool.",
      heading: "All your AI accounts in one place",
      intro:
        "Did you know you can add your own provider accounts to MultiVibe? OpenAI (a ChatGPT subscription or an API key), Anthropic, GitHub Copilot, Grok Build, Mistral, Z.AI, and any OpenAI-compatible endpoint. Add them once and every tool that talks to MultiVibe can use them, so you no longer reconfigure the same accounts each time you try something new.",
      ctaLabel: "Add your provider accounts",
      fallbackPath: "/?tab=accounts&setup=provider",
    }),
  onboarding_create_api_key: (data, context) =>
    onboardingTemplate(data, context, {
      subject: "Create your first MultiVibe API key",
      preheader: "One key connects every OpenAI-compatible client.",
      heading: "One key, every client",
      intro:
        "Create an API key for each app you connect. A key is shown once, works with any OpenAI-compatible client, and can be revoked at any time from the API keys page.",
      ctaLabel: "Create an API key",
      fallbackPath: "/?tab=api-keys",
    }),
  onboarding_first_request: (data, context) =>
    onboardingTemplate(data, context, {
      subject: "Make your first request through MultiVibe",
      preheader: "Point your client at MultiVibe and send a first request.",
      heading: "Your first request is one line away",
      intro:
        "Point your client at this instance's API endpoint and use the key you created. The documentation has ready-to-copy examples for the Responses and Chat Completions APIs, so the first request only takes a minute.",
      ctaLabel: "Open the quickstart",
      fallbackPath: "/?tab=docs",
    }),
  onboarding_explore_features: (data, context) =>
    onboardingTemplate(data, context, {
      subject: "Get more out of MultiVibe",
      preheader: "Activity, model aliases and separate keys for every app.",
      heading: "What else MultiVibe can do",
      intro:
        "Now that requests are flowing, the Activity view shows latency, tokens and cost per request. Model aliases route a task to the right model, and separate API keys keep each application's usage distinct.",
      ctaLabel: "Open Activity",
      fallbackPath: "/?tab=tracing",
    }),
  weekly_digest: (data, context) => {
    const requests = Math.max(
      0,
      Math.round(Number.isFinite(data.requests) ? data.requests : 0),
    );
    const activeDays = Math.max(
      0,
      Math.min(7, Math.round(Number.isFinite(data.activeDays) ? data.activeDays : 0)),
    );
    const tokensTotal = Number.isFinite(data.tokensTotal) ? data.tokensTotal : 0;
    const tokensInput = Number.isFinite(data.tokensInput) ? data.tokensInput : 0;
    const tokensOutput = Number.isFinite(data.tokensOutput) ? data.tokensOutput : 0;
    const successRate = Number.isFinite(data.successRate) ? data.successRate : 100;
    const metrics: MetricTile[] = [
      { label: "Requests", value: formatCount(requests) },
      { label: "Success rate", value: formatPercent(successRate) },
      { label: "Active days", value: `${activeDays} of 7` },
      {
        label: "Tokens",
        value: formatCompact(tokensTotal),
        hint: `${formatCompact(tokensInput)} in · ${formatCompact(tokensOutput)} out`,
      },
      { label: "Estimated cost", value: formatUsd(data.costUsd) },
      { label: "Average response", value: formatLatency(data.avgLatencyMs) },
    ];
    const weekRank = rankTile(data.tokensRankWeek, "Rank this week");
    if (weekRank) metrics.push(weekRank);
    const monthRank = rankTile(data.tokensRankMonth, "Rank this month");
    if (monthRank) metrics.push(monthRank);
    const details: DetailRow[] = [
      {
        label: "Period",
        value: plainText(data.periodLabel) || "Last 7 days",
      },
    ];
    const topModel = typeof data.topModel === "string" ? shortLabel(data.topModel) : "";
    if (topModel) {
      const modelRequests = Math.max(0, Math.round(Number(data.topModelRequests ?? 0)));
      details.push({
        label: "Top model",
        value: modelRequests
          ? `${topModel} · ${formatCount(modelRequests)} requests`
          : topModel,
      });
    }
    const busiestDay = typeof data.busiestDay === "string" ? shortLabel(data.busiestDay, 20) : "";
    if (busiestDay) {
      const dayRequests = Math.max(0, Math.round(Number(data.busiestDayRequests ?? 0)));
      details.push({
        label: "Busiest day",
        value: dayRequests ? `${busiestDay} · ${formatCount(dayRequests)} requests` : busiestDay,
      });
    }
    const unsubscribeUrl = safeHttpUrl(data.unsubscribeUrl);
    return {
      subject: "Your MultiVibe week in numbers",
      preheader: `${formatCount(requests)} requests, ${formatCompact(tokensTotal)} tokens and ${activeDays} active days.`,
      heading: "Your week on MultiVibe",
      intro: `${greeting(context.recipientName)} here is your week in numbers: ${formatCount(requests)} ${requests === 1 ? "request" : "requests"} across ${activeDays} ${activeDays === 1 ? "day" : "days"}, with a ${formatPercent(successRate)} success rate.`,
      details,
      metrics,
      ctaLabel: "Open Activity",
      ctaUrl: safeHttpUrl(data.ctaUrl) ?? `${appBaseUrl(context.appUrl)}/?tab=tracing`,
      ...(unsubscribeUrl
        ? {
            footerLink: {
              label: "Unsubscribe from usage recaps",
              url: unsubscribeUrl,
            },
            // Native unsubscribe affordance in clients that honor RFC 2369.
            headers: { "List-Unsubscribe": `<${unsubscribeUrl}>` },
          }
        : {}),
    };
  },
  subscription_offer: (data, context) => {
    const windowDays = Math.max(
      1,
      Math.round(Number(data.windowDays) || 28),
    );
    const requests = Math.max(
      0,
      Math.round(Number.isFinite(data.requests) ? data.requests : 0),
    );
    const tokensTotal = Number.isFinite(data.tokensTotal) ? data.tokensTotal : 0;
    const costUsd = Math.max(0, Number.isFinite(data.costUsd) ? data.costUsd : 0);
    const planPriceUsd = Math.max(
      0,
      Number.isFinite(data.planPriceUsd) ? data.planPriceUsd : 0,
    );
    const savingsUsd = Math.max(
      0,
      Number.isFinite(data.savingsUsd) ? data.savingsUsd : 0,
    );
    const planName = shortLabel(data.planName, 48) || "the subscription plan";
    const periodLabel = plainText(data.periodLabel) || `Last ${windowDays} days`;
    const offPeak = data.offPeak;
    const allOnPeak = data.allOnPeak;
    const shiftPercent = Math.max(
      1,
      Math.min(100, Math.round(Number(offPeak?.sharePercent) || 0)),
    );
    const windowLabel = plainText(offPeak?.windowLabel).slice(0, 80);
    const projectedCostUsd = Math.max(
      0,
      Number.isFinite(offPeak?.projectedCostUsd) ? (offPeak?.projectedCostUsd ?? 0) : 0,
    );
    const peakPlanName = shortLabel(allOnPeak?.planName ?? "", 48);
    const peakPlanPriceUsd = Math.max(
      0,
      Number.isFinite(allOnPeak?.planPriceUsd) ? (allOnPeak?.planPriceUsd ?? 0) : 0,
    );
    const peakCostUsd = Math.max(
      0,
      Number.isFinite(allOnPeak?.costUsd) ? (allOnPeak?.costUsd ?? 0) : 0,
    );
    const metrics: MetricTile[] = [
      {
        label: `Prepaid usage (${windowDays} days)`,
        value: formatUsd(costUsd),
        hint: `${formatCount(requests)} ${requests === 1 ? "request" : "requests"} · ${formatCompact(tokensTotal)} tokens`,
      },
    ];
    const details: DetailRow[] = [
      { label: "Period", value: periodLabel },
      { label: "Plan", value: planName },
      { label: "Plan price", value: `${formatUsd(planPriceUsd)} per month` },
    ];
    if (offPeak) {
      metrics.push(
        {
          label: "Off-peak plan",
          value: `${planName} · ${formatUsd(planPriceUsd)}/month`,
          hint: `about ${formatPercent(shiftPercent)} of your peak work moved`,
        },
        { label: "Estimated saving", value: formatUsd(savingsUsd) },
      );
      if (windowLabel) {
        details.push({ label: "Off-peak hours", value: windowLabel });
      }
      details.push({
        label: `Projected usage (${windowDays} days)`,
        value: `${formatUsd(projectedCostUsd)} off-peak`,
      });
    } else {
      metrics.push(
        { label: planName, value: `${formatUsd(planPriceUsd)}/month` },
        { label: "Estimated saving", value: formatUsd(savingsUsd) },
      );
    }
    if (peakPlanName && peakPlanPriceUsd > 0) {
      metrics.push({
        label: "Run anything on-peak",
        value: `${peakPlanName} · ${formatUsd(peakPlanPriceUsd)}/month`,
        ...(peakCostUsd > 0
          ? { hint: `${formatUsd(peakCostUsd)} of usage in ${windowDays} days` }
          : {}),
      });
      details.push({
        label: "No timing rules",
        value: `${peakPlanName} · ${formatUsd(peakPlanPriceUsd)} per month`,
      });
    }
    const offPeakIntro = offPeak
      ? ` Moving about ${formatPercent(shiftPercent)} of your on-peak work into${windowLabel ? ` the off-peak hours — ${windowLabel} —` : " the off-peak hours"} brings that usage to about ${formatUsd(projectedCostUsd)}, and the ${planName} plan at ${formatUsd(planPriceUsd)}/month then covers it — about ${formatUsd(savingsUsd)} less over the period.`
      : "";
    const peakIntro =
      peakPlanName && peakPlanPriceUsd > 0
        ? ` If you would rather keep every request on-peak, the ${peakPlanName} plan at ${formatUsd(peakPlanPriceUsd)}/month is sized for that with no timing rules.`
        : "";
    const unsubscribeUrl = safeHttpUrl(data.unsubscribeUrl);
    return {
      subject: offPeak
        ? `Save ${formatUsd(savingsUsd)} a month by moving some work off-peak`
        : `Start your week saving ${formatUsd(savingsUsd)} on MultiVibe`,
      preheader: offPeak
        ? `Your last ${windowDays} days cost ${formatUsd(costUsd)}; moving about ${formatPercent(shiftPercent)} of your peak work off-peak fits the ${planName} plan at ${formatUsd(planPriceUsd)}/month.`
        : `Your last ${windowDays} days cost ${formatUsd(costUsd)}; the ${planName} plan is ${formatUsd(planPriceUsd)}/month.`,
      heading: offPeak
        ? "Two ways to lower your usage costs"
        : "Start your week with lower usage costs",
      intro: `${greeting(context.recipientName)} over the last ${windowDays} days your pay-as-you-go usage used ${formatUsd(costUsd)} of prepaid credit.${offPeakIntro || ` Switching to the ${planName} plan at ${formatUsd(planPriceUsd)}/month would have cost ${formatUsd(planPriceUsd)} for the same period — about ${formatUsd(savingsUsd)} less.`}${peakIntro} Start the week with your usage costs under control.`,
      details,
      metrics,
      ctaLabel: offPeak ? "Compare the plans" : "See the plans",
      ctaUrl: safeHttpUrl(data.ctaUrl) ?? `${appBaseUrl(context.appUrl)}/?tab=pricing`,
      footerNote: offPeak
        ? "Estimates use your recorded prepaid usage, the operator's off-peak rate card and the plan's published monthly price; the lower rate only applies while your work actually runs inside the off-peak window, and plan usage limits may apply. Ask your workspace administrator to switch you to a plan."
        : "Estimate based on your recorded prepaid pay-as-you-go usage and the plan's published monthly price; plan usage limits may apply. Ask your workspace administrator to switch you to a plan.",
      ...(unsubscribeUrl
        ? {
            footerLink: {
              label: "Unsubscribe from subscription offers",
              url: unsubscribeUrl,
            },
            headers: { "List-Unsubscribe": `<${unsubscribeUrl}>` },
          }
        : {}),
    };
  },
  yearly_recap: (data, context) => {
    const year =
      Math.round(Number(data.year)) || new Date().getFullYear();
    const requests = Math.max(
      0,
      Math.round(Number.isFinite(data.requests) ? data.requests : 0),
    );
    const activeDays = Math.max(
      0,
      Math.round(Number.isFinite(data.activeDays) ? data.activeDays : 0),
    );
    const tokensTotal = Number.isFinite(data.tokensTotal) ? data.tokensTotal : 0;
    const tokensInput = Number.isFinite(data.tokensInput) ? data.tokensInput : 0;
    const tokensOutput = Number.isFinite(data.tokensOutput) ? data.tokensOutput : 0;
    const successRate = Number.isFinite(data.successRate) ? data.successRate : 100;
    const streak = Math.max(
      0,
      Math.round(Number(data.longestStreakDays ?? 0)),
    );

    const metrics: MetricTile[] = [
      { label: "Requests", value: formatCount(requests) },
      {
        label: "Tokens",
        value: formatCompact(tokensTotal),
        hint: `${formatCompact(tokensInput)} in · ${formatCompact(tokensOutput)} out`,
      },
      { label: "Estimated cost", value: formatUsd(data.costUsd) },
      { label: "Active days", value: formatCount(activeDays) },
      { label: "Average response", value: formatLatency(data.avgLatencyMs) },
    ];
    if (streak > 0) {
      metrics.push({
        label: "Longest streak",
        value: `${formatCount(streak)} ${streak === 1 ? "day" : "days"}`,
      });
    }
    const yearRank = rankTile(data.tokensRank, "Rank this year");
    if (yearRank) metrics.push(yearRank);

    const details: DetailRow[] = [
      {
        label: "Period",
        value: plainText(data.periodLabel) || `Jan 1 – Dec 24, ${year}`,
      },
    ];
    const topModel = typeof data.topModel === "string" ? shortLabel(data.topModel) : "";
    if (topModel) {
      const modelRequests = Math.max(0, Math.round(Number(data.topModelRequests ?? 0)));
      details.push({
        label: "Top model",
        value: modelRequests
          ? `${topModel} · ${formatCount(modelRequests)} requests`
          : topModel,
      });
    }
    const busiestMonth =
      typeof data.busiestMonth === "string" ? shortLabel(data.busiestMonth, 20) : "";
    if (busiestMonth) {
      const monthRequests = Math.max(
        0,
        Math.round(Number(data.busiestMonthRequests ?? 0)),
      );
      details.push({
        label: "Busiest month",
        value: monthRequests
          ? `${busiestMonth} · ${formatCount(monthRequests)} requests`
          : busiestMonth,
      });
    }
    const favoriteWeekday =
      typeof data.favoriteWeekday === "string"
        ? shortLabel(data.favoriteWeekday, 20)
        : "";
    if (favoriteWeekday) {
      const weekdayRequests = Math.max(
        0,
        Math.round(Number(data.favoriteWeekdayRequests ?? 0)),
      );
      details.push({
        label: "Favorite day",
        value: weekdayRequests
          ? `${favoriteWeekday} · ${formatCount(weekdayRequests)} requests`
          : favoriteWeekday,
      });
    }
    const modelsUsed = Math.max(0, Math.round(Number(data.modelsUsed ?? 0)));
    if (modelsUsed > 0) {
      details.push({
        label: "Models explored",
        value: `${formatCount(modelsUsed)} ${modelsUsed === 1 ? "model" : "models"}`,
      });
    }

    const unsubscribeUrl = safeHttpUrl(data.unsubscribeUrl);
    return {
      subject: "Your MultiVibe year in review",
      preheader: `${formatCount(requests)} requests, ${formatCompact(tokensTotal)} tokens and ${activeDays} active days in ${year}.`,
      heading: `Your ${year} on MultiVibe`,
      intro: `${greeting(context.recipientName)} here is your ${year} on MultiVibe: ${formatCount(requests)} ${requests === 1 ? "request" : "requests"}, ${formatCompact(tokensTotal)} tokens across ${formatCount(activeDays)} ${activeDays === 1 ? "day" : "days"}, a ${formatPercent(successRate)} success rate${streak > 0 ? `, and a ${formatCount(streak)}-day streak` : ""}.`,
      details,
      metrics,
      ctaLabel: "Open Activity",
      ctaUrl: safeHttpUrl(data.ctaUrl) ?? `${appBaseUrl(context.appUrl)}/?tab=tracing`,
      ...(unsubscribeUrl
        ? {
            footerLink: {
              label: "Unsubscribe from usage recaps",
              url: unsubscribeUrl,
            },
            headers: { "List-Unsubscribe": `<${unsubscribeUrl}>` },
          }
        : {}),
    };
  },
  member_invite: (data, context) => {
    const inviteUrl =
      safeHttpUrl(data.inviteUrl) ?? `${appBaseUrl(context.appUrl)}/`;
    const details: DetailRow[] = [];
    if (Number.isFinite(data.expiresAt)) {
      details.push({
        label: "Invitation expires",
        value: DATE_FORMATTER.format(new Date(data.expiresAt ?? 0)),
      });
    }
    const instance = plainText(data.instanceName);
    if (!instance) {
      try {
        details.push({ label: "Instance", value: new URL(inviteUrl).host });
      } catch {
        // The invite URL was validated above; this only guards odd host forms.
      }
    } else {
      details.push({ label: "Instance", value: instance });
    }
    return {
      subject: "You're invited to MultiVibe",
      preheader: "Set a password to activate your MultiVibe account.",
      heading: "Your MultiVibe account is ready",
      intro: `${greeting(context.recipientName)} an administrator invited you to this MultiVibe instance. Set a password to activate your account, then connect a provider or create an API key to get started.`,
      details,
      ctaLabel: "Accept invitation",
      ctaUrl: inviteUrl,
    };
  },
  password_reset: (data, context) => {
    const resetUrl = safeHttpUrl(data.resetUrl) ?? `${appBaseUrl(context.appUrl)}/`;
    const details: DetailRow[] = [];
    if (Number.isFinite(data.expiresAt)) {
      details.push({
        label: "Reset link expires",
        value: DATE_FORMATTER.format(new Date(data.expiresAt ?? 0)),
      });
    }
    const instance = plainText(data.instanceName);
    if (!instance) {
      try {
        details.push({ label: "Instance", value: new URL(resetUrl).host });
      } catch {
        // The reset URL was validated above; this only guards odd host forms.
      }
    } else {
      details.push({ label: "Instance", value: instance });
    }
    return {
      subject: "Reset your MultiVibe password",
      preheader: "Choose a new password for your MultiVibe account.",
      heading: "Reset your password",
      intro: `${greeting(context.recipientName)} a password reset was requested for your MultiVibe account. Choose a new password with the button below. If you did not ask for this, you can ignore this email: your password has not changed.`,
      details,
      ctaLabel: "Choose a new password",
      ctaUrl: resetUrl,
      footerNote: "This link is single-use and expires after one hour.",
    };
  },
};

function buildTemplate(
  event: NotificationEvent,
  context: TemplateContext,
): TemplateOutput {
  switch (event.type) {
    case "balance_low":
      return TEMPLATES.balance_low(event.data, context);
    case "topup_succeeded":
      return TEMPLATES.topup_succeeded(event.data, context);
    case "credit_added":
      return TEMPLATES.credit_added(event.data, context);
    case "spend_limit_reached":
      return TEMPLATES.spend_limit_reached(event.data, context);
    case "weekly_digest":
      return TEMPLATES.weekly_digest(event.data, context);
    case "subscription_offer":
      return TEMPLATES.subscription_offer(event.data, context);
    case "yearly_recap":
      return TEMPLATES.yearly_recap(event.data, context);
    case "test_email":
      return TEMPLATES.test_email(event.data, context);
    case "onboarding_connect_provider":
      return TEMPLATES.onboarding_connect_provider(event.data, context);
    case "onboarding_create_api_key":
      return TEMPLATES.onboarding_create_api_key(event.data, context);
    case "onboarding_first_request":
      return TEMPLATES.onboarding_first_request(event.data, context);
    case "onboarding_explore_features":
      return TEMPLATES.onboarding_explore_features(event.data, context);
    case "member_invite":
      return TEMPLATES.member_invite(event.data, context);
    case "password_reset":
      return TEMPLATES.password_reset(event.data, context);
    default: {
      // Compile-time exhaustiveness gate for newly added event types.
      const exhaustive: never = event;
      void exhaustive;
      const unsupported = event as { type?: string };
      throw new Error(
        `unsupported notification event: ${unsupported.type ?? "unknown"}`,
      );
    }
  }
}

/** Two-column stat cards; a table keeps the grid intact in email clients. */
function renderMetrics(metrics: MetricTile[]): string {
  if (!metrics.length) return "";
  const card = (metric: MetricTile) => `<div style="background-color:#0f1714;border:1px solid #2c3930;border-radius:12px;padding:14px 16px;">
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:16px;color:#91a59f;text-transform:uppercase;letter-spacing:0.04em;">${escapeHtml(metric.label)}</div>
    <div style="margin-top:6px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:22px;line-height:28px;font-weight:800;letter-spacing:-0.01em;color:#edf5f2;">${escapeHtml(metric.value)}</div>
    ${metric.hint ? `<div style="margin-top:4px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:16px;color:#91a59f;">${escapeHtml(metric.hint)}</div>` : ""}
  </div>`;
  const rows: string[] = [];
  for (let index = 0; index < metrics.length; index += 2) {
    const left = `<td width="50%" valign="top" style="padding:0 5px 10px 0;">${card(metrics[index])}</td>`;
    const right = metrics[index + 1]
      ? `<td width="50%" valign="top" style="padding:0 0 10px 5px;">${card(metrics[index + 1])}</td>`
      : '<td width="50%"></td>';
    rows.push(`<tr>${left}${right}</tr>`);
  }
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:22px 0 0;">${rows.join("")}</table>`;
}

function renderHtml(output: TemplateOutput): string {
  const metricsBlock = renderMetrics(output.metrics ?? []);
  const details = output.details
    .map(
      (detail) => `<tr>
  <td style="padding:10px 0;border-bottom:1px solid #2c3930;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:20px;color:#91a59f;">${escapeHtml(detail.label)}</td>
  <td align="right" style="padding:10px 0;border-bottom:1px solid #2c3930;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:20px;color:#edf5f2;font-weight:700;">${escapeHtml(detail.value)}</td>
</tr>`,
    )
    .join("");
  const detailsBlock = details
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:22px 0 0;">${details}</table>`
    : "";
  const footerNote = output.footerNote
    ? `<p style="margin:0 0 8px;">${escapeHtml(output.footerNote)}</p>`
    : "";
  const footerLink = output.footerLink
    ? `<p style="margin:0 0 14px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:16px;"><a href="${escapeHtml(output.footerLink.url)}" style="display:inline-block;border:1px solid #2c3930;border-radius:8px;padding:8px 14px;color:#91a59f;text-decoration:none;">${escapeHtml(output.footerLink.label)}</a></p>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(output.subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#0b1210;">
<span style="display:none!important;visibility:hidden;mso-hide:all;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;">${escapeHtml(output.preheader)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#0b1210;">
<tr>
<td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background-color:#141d19;border:1px solid #2c3930;border-radius:16px;">
<tr>
<td style="padding:28px 32px 0;">
<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:22px;line-height:28px;font-weight:800;letter-spacing:-0.02em;color:#edf5f2;">Multi<span style="color:#72f7b9;">Vibe</span></div>
</td>
</tr>
<tr>
<td style="padding:24px 32px 0;">
<h1 style="margin:0 0 14px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:24px;line-height:32px;font-weight:800;letter-spacing:-0.02em;color:#edf5f2;">${escapeHtml(output.heading)}</h1>
<p style="margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:24px;color:#c2d1cc;">${escapeHtml(output.intro)}</p>
${metricsBlock}
${detailsBlock}
</td>
</tr>
<tr>
<td style="padding:28px 32px 8px;">
<a href="${escapeHtml(output.ctaUrl)}" style="display:inline-block;background-color:#72f7b9;color:#091411;text-decoration:none;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:20px;font-weight:700;padding:13px 22px;border-radius:10px;">${escapeHtml(output.ctaLabel)}</a>
</td>
</tr>
<tr>
<td style="padding:24px 32px 28px;border-top:1px solid #2c3930;">
${footerNote}
${footerLink}
<p style="margin:0 0 8px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:18px;color:#91a59f;">You are receiving this email because you have a MultiVibe account.</p>
<p style="margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:18px;color:#91a59f;">MultiVibe</p>
</td>
</tr>
</table>
</td>
</tr>
</table>
</body>
</html>`;
}

function renderText(output: TemplateOutput): string {
  const lines = ["MultiVibe", "", output.heading, "", output.intro];
  if (output.metrics?.length) {
    lines.push("");
    for (const metric of output.metrics) {
      const hint = metric.hint ? ` (${plainText(metric.hint)})` : "";
      lines.push(`${plainText(metric.label)}: ${plainText(metric.value)}${hint}`);
    }
  }
  if (output.details.length) {
    lines.push("");
    for (const detail of output.details) {
      lines.push(`${plainText(detail.label)}: ${plainText(detail.value)}`);
    }
  }
  lines.push("", `${plainText(output.ctaLabel)}: ${output.ctaUrl}`);
  if (output.footerNote) lines.push("", plainText(output.footerNote));
  if (output.footerLink) {
    lines.push(
      "",
      `${plainText(output.footerLink.label)}: ${output.footerLink.url}`,
    );
  }
  lines.push(
    "",
    "You are receiving this email because you have a MultiVibe account.",
    "MultiVibe",
  );
  return lines.join("\n");
}

export type RenderNotificationOptions = {
  recipientName?: string;
  /** Dashboard base URL used for the CTA; defaults to MULTIVIBE_CLOUD_API_BASE_URL. */
  appUrl?: string;
};

/** Render both alternatives for an event. Pure, synchronous and testable. */
export function renderNotification(
  event: NotificationEvent,
  options: RenderNotificationOptions = {},
): RenderedEmail {
  const output = buildTemplate(event, {
    recipientName: options.recipientName,
    appUrl: options.appUrl ?? MULTIVIBE_CLOUD_API_BASE_URL,
  });
  return {
    subject: output.subject,
    html: renderHtml(output),
    text: renderText(output),
    ...(output.headers ? { headers: output.headers } : {}),
  };
}
