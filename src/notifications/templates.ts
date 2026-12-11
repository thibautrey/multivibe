import { MULTIVIBE_CLOUD_API_BASE_URL } from "../config.js";
import {
  emailCompact,
  emailCount,
  emailCounted,
  emailDate,
  emailGrams,
  emailGreeting,
  emailLatency,
  emailPercent,
  emailText,
  emailYear,
  type EmailLocale,
} from "./i18n.js";
import type {
  NotificationEvent,
  NotificationPayloads,
  RenderedEmail,
  TokenRankSummary,
} from "./types.js";
import { isOptionalEmail } from "./optional-emails.js";

const USD_FORMATTER = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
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

function greeting(locale: EmailLocale, recipientName: string | undefined): string {
  return emailGreeting(locale, plainText(recipientName));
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
 * CTA and, when the journey provides it, a one-click unsubscribe link. The copy
 * stays in English and is translated at render time, so one template serves
 * every instance language.
 */
function onboardingTemplate(
  data: { ctaUrl?: string; unsubscribeUrl?: string },
  context: TemplateContext,
  copy: OnboardingCopy,
): TemplateOutput {
  const unsubscribeUrl = safeHttpUrl(data.unsubscribeUrl);
  const t = (source: string) => emailText(context.locale, source);
  return {
    subject: t(copy.subject),
    preheader: t(copy.preheader),
    heading: t(copy.heading),
    intro: `${greeting(context.locale, context.recipientName)} ${t(copy.intro)}`,
    details: [],
    ctaLabel: t(copy.ctaLabel),
    ctaUrl: safeHttpUrl(data.ctaUrl) ?? `${appBaseUrl(context.appUrl)}${copy.fallbackPath}`,
    ...(unsubscribeUrl
      ? { footerLink: { label: t("Unsubscribe from product tips"), url: unsubscribeUrl } }
      : {}),
  };
}

type TemplateContext = {
  recipientName?: string;
  appUrl: string;
  /** Instance language: the administrator sets it, every email follows it. */
  locale: EmailLocale;
  /**
   * One-click opt-out of every optional email. The service supplies it for
   * optional events only; billing and security emails never carry it.
   */
  unsubscribeAllUrl?: string;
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
  locale: EmailLocale,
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
    label: emailText(locale, label),
    value: emailText(locale, "#{rank} of {total}", {
      rank: emailCount(locale, position),
      total: emailCount(locale, participants),
    }),
    hint: emailText(locale, "ahead of {percent}% of members", {
      percent: emailCount(locale, ahead),
    }),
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
  /** Footer link that mutes every optional email at once. */
  unsubscribeAllUrl?: string;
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
    const { locale } = context;
    const t = (source: string, vars?: Record<string, string | number>) =>
      emailText(locale, source, vars);
    const balance = formatUsd(data.remainingCreditUsd);
    const details: DetailRow[] = [{ label: t("Available credit"), value: balance }];
    if (Number.isFinite(data.thresholdUsd)) {
      details.push({
        label: t("Low-balance threshold"),
        value: formatUsd(data.thresholdUsd ?? 0),
      });
    }
    return {
      subject: t("Your MultiVibe credit is low"),
      preheader: t("Your available credit is {balance}. Add credit to keep requests running.", {
        balance,
      }),
      heading: t("Your credit is running low"),
      intro: t(
        "{greeting} your available MultiVibe credit is {balance}. Add credit to keep your requests running without interruption.",
        { greeting: greeting(locale, context.recipientName), balance },
      ),
      details,
      ctaLabel: t("Add credit"),
      ctaUrl: billingUrl(context, data.ctaUrl),
    };
  },
  billing_carry_over_enabled: (data, context) => {
    const { locale } = context;
    const t = (source: string, vars?: Record<string, string | number>) =>
      emailText(locale, source, vars);
    const details: DetailRow[] = [];
    if (data.planName) details.push({ label: t("Your plan"), value: plainText(data.planName) });
    if (Number.isFinite(data.monthlyCreditUsd)) {
      details.push({
        label: t("Monthly credit"),
        value: formatUsd(data.monthlyCreditUsd ?? 0),
      });
    }
    return {
      subject: t("Your unused subscription credit now carries over"),
      preheader: t(
        "Credit you do not spend this month is added to the next one, at no extra cost.",
      ),
      heading: t("Keep what you do not spend"),
      intro: t(
        "{greeting} your subscription now carries over the credit you leave unused. Whatever remains of this month's credit is added to the next month, and the price of your subscription does not change. While you spend that carried balance, your usual 5-hour and weekly limits do not apply; they resume once it is gone.",
        { greeting: greeting(locale, context.recipientName) },
      ),
      details,
      ctaLabel: t("See my credit"),
      ctaUrl: billingUrl(context, data.ctaUrl),
    };
  },
  topup_succeeded: (data, context) => {
    const { locale } = context;
    const t = (source: string, vars?: Record<string, string | number>) =>
      emailText(locale, source, vars);
    const amount = formatUsd(data.amountUsd);
    const details: DetailRow[] = [{ label: t("Amount added"), value: amount }];
    if (Number.isFinite(data.balanceUsd)) {
      details.push({
        label: t("New balance"),
        value: formatUsd(data.balanceUsd ?? 0),
      });
    }
    return {
      subject: t("Your MultiVibe top-up succeeded"),
      preheader: t("{amount} was added to your MultiVibe balance.", { amount }),
      heading: t("Top-up confirmed"),
      intro: t(
        "{greeting} {amount} was added to your MultiVibe balance. You can keep using MultiVibe right away.",
        { greeting: greeting(locale, context.recipientName), amount },
      ),
      details,
      ctaLabel: t("View billing"),
      ctaUrl: billingUrl(context, data.ctaUrl),
    };
  },
  credit_added: (data, context) => {
    const { locale } = context;
    const t = (source: string, vars?: Record<string, string | number>) =>
      emailText(locale, source, vars);
    const amount = formatUsd(data.amountUsd);
    const details: DetailRow[] = [{ label: t("Amount added"), value: amount }];
    if (Number.isFinite(data.balanceUsd)) {
      details.push({
        label: t("New prepaid balance"),
        value: formatUsd(data.balanceUsd ?? 0),
      });
    }
    const note = plainText(data.note);
    if (note) details.push({ label: t("Note"), value: note });
    return {
      subject: t("Credit added to your MultiVibe account"),
      preheader: t("{amount} was added to your MultiVibe account by an administrator.", {
        amount,
      }),
      heading: t("Credit added"),
      intro: t(
        "{greeting} an administrator added {amount} to your MultiVibe account. You can keep using MultiVibe right away.",
        { greeting: greeting(locale, context.recipientName), amount },
      ),
      details,
      ctaLabel: t("View credit"),
      ctaUrl: billingUrl(context, data.ctaUrl),
    };
  },
  test_email: (data, context) => {
    const { locale } = context;
    const t = (source: string) => emailText(locale, source);
    return {
      subject: t("Your MultiVibe email notifications are working"),
      preheader: t("This is a delivery check from your MultiVibe dashboard."),
      heading: t("Email delivery works"),
      intro: emailText(
        locale,
        "{greeting} this message was sent by your MultiVibe dashboard to confirm that account emails reach this inbox. No action is needed.",
        { greeting: greeting(locale, context.recipientName) },
      ),
      details: [],
      ctaLabel: t("Open MultiVibe"),
      ctaUrl: billingUrl(context, data.ctaUrl),
    };
  },
  spend_limit_reached: (data, context) => {
    const { locale } = context;
    const t = (source: string, vars?: Record<string, string | number>) =>
      emailText(locale, source, vars);
    const limit = formatUsd(data.limitUsd);
    const period = plainText(data.periodLabel);
    const details: DetailRow[] = [{ label: t("Spend limit"), value: limit }];
    if (Number.isFinite(data.spentUsd)) {
      details.push({
        label: t("Amount spent"),
        value: formatUsd(data.spentUsd ?? 0),
      });
    }
    if (period) details.push({ label: t("Period"), value: period });
    const vars = { greeting: greeting(locale, context.recipientName), limit, period };
    return {
      subject: t("You reached your MultiVibe spend limit"),
      preheader: period
        ? t("Your MultiVibe spending reached the {limit} limit for {period}.", vars)
        : t("Your MultiVibe spending reached the {limit} limit.", vars),
      heading: t("Spend limit reached"),
      intro: period
        ? t(
            "{greeting} your MultiVibe spending reached the {limit} limit for {period}. Add credit or review your billing settings to keep using MultiVibe.",
            vars,
          )
        : t(
            "{greeting} your MultiVibe spending reached the {limit} limit. Add credit or review your billing settings to keep using MultiVibe.",
            vars,
          ),
      details,
      ctaLabel: t("Review billing"),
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
    const { locale } = context;
    const t = (source: string, vars?: Record<string, string | number>) =>
      emailText(locale, source, vars);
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
      { label: t("Requests"), value: emailCount(locale, requests) },
      { label: t("Success rate"), value: emailPercent(locale, successRate) },
      {
        label: t("Active days"),
        value: t("{count} of 7", { count: emailCount(locale, activeDays) }),
      },
      {
        label: t("Tokens"),
        value: emailCompact(locale, tokensTotal),
        hint: t("{in} in · {out} out", {
          in: emailCompact(locale, tokensInput),
          out: emailCompact(locale, tokensOutput),
        }),
      },
      { label: t("Estimated cost"), value: formatUsd(data.costUsd) },
      { label: t("Average response"), value: emailLatency(locale, data.avgLatencyMs) },
    ];
    const weekRank = rankTile(data.tokensRankWeek, "Rank this week", locale);
    if (weekRank) metrics.push(weekRank);
    const monthRank = rankTile(data.tokensRankMonth, "Rank this month", locale);
    if (monthRank) metrics.push(monthRank);
    const details: DetailRow[] = [
      {
        label: t("Period"),
        value: plainText(data.periodLabel) || t("Last 7 days"),
      },
    ];
    const topModel = typeof data.topModel === "string" ? shortLabel(data.topModel) : "";
    if (topModel) {
      const modelRequests = Math.max(0, Math.round(Number(data.topModelRequests ?? 0)));
      details.push({
        label: t("Top model"),
        value: modelRequests
          ? t("{model} · {requests}", {
              model: topModel,
              requests: emailCounted(locale, modelRequests, "request", "requests"),
            })
          : topModel,
      });
    }
    const busiestDay = typeof data.busiestDay === "string" ? shortLabel(data.busiestDay, 20) : "";
    if (busiestDay) {
      const dayRequests = Math.max(0, Math.round(Number(data.busiestDayRequests ?? 0)));
      details.push({
        label: t("Busiest day"),
        value: dayRequests
          ? t("{day} · {requests}", {
              day: busiestDay,
              requests: emailCounted(locale, dayRequests, "request", "requests"),
            })
          : busiestDay,
      });
    }
    const carbon = data.carbon;
    if (carbon && Number.isFinite(carbon.co2Grams) && carbon.co2Grams >= 0) {
      const coverage = carbon.coverageRatio;
      metrics.push({
        label: t("Carbon footprint"),
        value: emailGrams(locale, carbon.co2Grams),
        ...(typeof coverage === "number" && coverage > 0 && coverage < 0.999
          ? {
              hint: t("{rate} of your tokens ran on a hosted runtime", {
                rate: emailPercent(locale, coverage * 100),
              }),
            }
          : {}),
      });
      const comparison = carbon.comparison;
      if (comparison && Number.isFinite(comparison.co2Grams)) {
        const delta = carbon.co2Grams > 0
          ? ((comparison.co2Grams - carbon.co2Grams) / carbon.co2Grams) * 100
          : 0;
        const deltaLabel = Math.abs(delta) < 0.5
          ? ""
          : `${delta > 0 ? "+" : "−"}${emailPercent(locale, Math.abs(delta))}`;
        details.push({
          label: t("Same tokens on {provider}", {
            provider: shortLabel(comparison.label, 40) || t("another provider"),
          }),
          value: [
            emailGrams(locale, comparison.co2Grams),
            deltaLabel,
            comparison.extraProfiles > 0
              ? comparison.extraProfiles === 1
                ? t("+{count} other provider", { count: 1 })
                : t("+{count} other providers", { count: comparison.extraProfiles })
              : "",
          ]
            .filter(Boolean)
            .join(" · "),
        });
      }
    }
    const unsubscribeUrl = safeHttpUrl(data.unsubscribeUrl);
    return {
      subject: t("Your MultiVibe week in numbers"),
      preheader: t("{requests} requests, {tokens} tokens and {days} active days.", {
        requests: emailCount(locale, requests),
        tokens: emailCompact(locale, tokensTotal),
        days: emailCount(locale, activeDays),
      }),
      heading: t("Your week on MultiVibe"),
      intro: t(
        "{greeting} here is your week in numbers: {requests} across {days}, with a {rate} success rate.",
        {
          greeting: greeting(locale, context.recipientName),
          requests: emailCounted(locale, requests, "request", "requests"),
          days: emailCounted(locale, activeDays, "day", "days"),
          rate: emailPercent(locale, successRate),
        },
      ),
      details,
      metrics,
      ctaLabel: t("Open Activity"),
      ctaUrl: safeHttpUrl(data.ctaUrl) ?? `${appBaseUrl(context.appUrl)}/?tab=tracing`,
      ...(unsubscribeUrl
        ? {
            footerLink: {
              label: t("Unsubscribe from usage recaps"),
              url: unsubscribeUrl,
            },
            // Native unsubscribe affordance in clients that honor RFC 2369.
            headers: { "List-Unsubscribe": `<${unsubscribeUrl}>` },
          }
        : {}),
    };
  },
  subscription_offer: (data, context) => {
    const { locale } = context;
    const t = (source: string, vars?: Record<string, string | number>) =>
      emailText(locale, source, vars);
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
    const planName = shortLabel(data.planName, 48) || t("the subscription plan");
    const periodLabel =
      plainText(data.periodLabel) ||
      t("Last {days} days", { days: emailCount(locale, windowDays) });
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
        label: t("Prepaid usage ({days} days)", { days: emailCount(locale, windowDays) }),
        value: formatUsd(costUsd),
        hint: t("{requests} · {tokens} tokens", {
          requests: emailCounted(locale, requests, "request", "requests"),
          tokens: emailCompact(locale, tokensTotal),
        }),
      },
    ];
    if (offPeak) {
      metrics.push(
        {
          label: t("Off-peak plan"),
          value: t("{plan} · {price}/month", {
            plan: planName,
            price: formatUsd(planPriceUsd),
          }),
          hint: t("about {percent} of your peak work moved", {
            percent: emailPercent(locale, shiftPercent),
          }),
        },
        { label: t("Estimated saving"), value: formatUsd(savingsUsd) },
      );
    } else {
      metrics.push(
        {
          label: planName,
          value: t("{price}/month", { price: formatUsd(planPriceUsd) }),
        },
        { label: t("Estimated saving"), value: formatUsd(savingsUsd) },
      );
    }
    if (peakPlanName && peakPlanPriceUsd > 0) {
      metrics.push({
        label: t("Run anything on-peak"),
        value: t("{plan} · {price}/month", {
          plan: peakPlanName,
          price: formatUsd(peakPlanPriceUsd),
        }),
        ...(peakCostUsd > 0
          ? {
              hint: t("{cost} of usage in {days} days", {
                cost: formatUsd(peakCostUsd),
                days: emailCount(locale, windowDays),
              }),
            }
          : {}),
      });
    }
    const details: DetailRow[] = [
      { label: t("Period"), value: periodLabel },
      { label: t("Plan"), value: planName },
      {
        label: t("Plan price"),
        value: t("{price} per month", { price: formatUsd(planPriceUsd) }),
      },
    ];
    if (offPeak) {
      if (windowLabel) {
        details.push({ label: t("Off-peak hours"), value: windowLabel });
      }
      details.push({
        label: t("Projected usage ({days} days)", { days: emailCount(locale, windowDays) }),
        value: t("{cost} off-peak", { cost: formatUsd(projectedCostUsd) }),
      });
    }
    if (peakPlanName && peakPlanPriceUsd > 0) {
      details.push({
        label: t("No timing rules"),
        value: t("{plan} · {price} per month", {
          plan: peakPlanName,
          price: formatUsd(peakPlanPriceUsd),
        }),
      });
    }
    const unsubscribeUrl = safeHttpUrl(data.unsubscribeUrl);
    const days = emailCount(locale, windowDays);
    const cost = formatUsd(costUsd);
    const price = formatUsd(planPriceUsd);
    const savings = formatUsd(savingsUsd);
    const peakIntro =
      peakPlanName && peakPlanPriceUsd > 0
        ? t(
            " If you would rather keep every request on-peak, the {peakPlan} plan at {peakPrice}/month is sized for that with no timing rules.",
            { peakPlan: peakPlanName, peakPrice: formatUsd(peakPlanPriceUsd) },
          )
        : "";
    return {
      subject: offPeak
        ? t("Save {amount} a month by moving some work off-peak", { amount: savings })
        : t("Start your week saving {amount} on MultiVibe", { amount: savings }),
      preheader: offPeak
        ? t(
            "Your last {days} days cost {cost}; moving about {percent} of your peak work off-peak fits the {plan} plan at {price}/month.",
            {
              days,
              cost,
              percent: emailPercent(locale, shiftPercent),
              plan: planName,
              price,
            },
          )
        : t(
            "Your last {days} days cost {cost}; the {plan} plan is {price}/month.",
            { days, cost, plan: planName, price },
          ),
      heading: offPeak
        ? t("Two ways to lower your usage costs")
        : t("Start your week with lower usage costs"),
      intro: offPeak
        ? t(
            "{greeting} over the last {days} days your pay-as-you-go usage used {cost} of prepaid credit. Moving about {percent} of your on-peak work into the off-peak hours{window} brings that usage to about {projected}, and the {plan} plan at {price}/month then covers it — about {savings} less over the period.{peak} Start the week with your usage costs under control.",
            {
              greeting: greeting(locale, context.recipientName),
              days,
              cost,
              percent: emailPercent(locale, shiftPercent),
              window: windowLabel ? ` — ${windowLabel} —` : "",
              projected: formatUsd(projectedCostUsd),
              plan: planName,
              price,
              savings,
              peak: peakIntro,
            },
          )
        : t(
            "{greeting} over the last {days} days your pay-as-you-go usage used {cost} of prepaid credit. Switching to the {plan} plan at {price}/month would have cost {price} for the same period — about {savings} less. Start the week with your usage costs under control.",
            {
              greeting: greeting(locale, context.recipientName),
              days,
              cost,
              plan: planName,
              price,
              savings,
            },
          ),
      details,
      metrics,
      ctaLabel: offPeak ? t("Compare the plans") : t("See the plans"),
      ctaUrl: safeHttpUrl(data.ctaUrl) ?? `${appBaseUrl(context.appUrl)}/?tab=billing`,
      footerNote: offPeak
        ? t(
            "Estimates use your recorded prepaid usage, the operator's off-peak rate card and the plan's published monthly price; the lower rate only applies while your work actually runs inside the off-peak window, and plan usage limits may apply. Ask your workspace administrator to switch you to a plan.",
          )
        : t(
            "Estimate based on your recorded prepaid pay-as-you-go usage and the plan's published monthly price; plan usage limits may apply. Ask your workspace administrator to switch you to a plan.",
          ),
      ...(unsubscribeUrl
        ? {
            footerLink: {
              label: t("Unsubscribe from subscription offers"),
              url: unsubscribeUrl,
            },
            headers: { "List-Unsubscribe": `<${unsubscribeUrl}>` },
          }
        : {}),
    };
  },
  yearly_recap: (data, context) => {
    const { locale } = context;
    const t = (source: string, vars?: Record<string, string | number>) =>
      emailText(locale, source, vars);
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
      { label: t("Requests"), value: emailCount(locale, requests) },
      {
        label: t("Tokens"),
        value: emailCompact(locale, tokensTotal),
        hint: t("{in} in · {out} out", {
          in: emailCompact(locale, tokensInput),
          out: emailCompact(locale, tokensOutput),
        }),
      },
      { label: t("Estimated cost"), value: formatUsd(data.costUsd) },
      { label: t("Active days"), value: emailCount(locale, activeDays) },
      { label: t("Average response"), value: emailLatency(locale, data.avgLatencyMs) },
    ];
    if (streak > 0) {
      metrics.push({
        label: t("Longest streak"),
        value: emailCounted(locale, streak, "day", "days"),
      });
    }
    const yearRank = rankTile(data.tokensRank, "Rank this year", locale);
    if (yearRank) metrics.push(yearRank);

    const details: DetailRow[] = [
      {
        label: t("Period"),
        value:
          plainText(data.periodLabel) ||
          t("Jan 1 – Dec 24, {year}", { year: emailYear(locale, year) }),
      },
    ];
    const topModel = typeof data.topModel === "string" ? shortLabel(data.topModel) : "";
    if (topModel) {
      const modelRequests = Math.max(0, Math.round(Number(data.topModelRequests ?? 0)));
      details.push({
        label: t("Top model"),
        value: modelRequests
          ? t("{model} · {requests}", {
              model: topModel,
              requests: emailCounted(locale, modelRequests, "request", "requests"),
            })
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
        label: t("Busiest month"),
        value: monthRequests
          ? t("{day} · {requests}", {
              day: busiestMonth,
              requests: emailCounted(locale, monthRequests, "request", "requests"),
            })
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
        label: t("Favorite day"),
        value: weekdayRequests
          ? t("{day} · {requests}", {
              day: favoriteWeekday,
              requests: emailCounted(locale, weekdayRequests, "request", "requests"),
            })
          : favoriteWeekday,
      });
    }
    const modelsUsed = Math.max(0, Math.round(Number(data.modelsUsed ?? 0)));
    if (modelsUsed > 0) {
      details.push({
        label: t("Models explored"),
        value: emailCounted(locale, modelsUsed, "model", "models"),
      });
    }

    const unsubscribeUrl = safeHttpUrl(data.unsubscribeUrl);
    const introVars = {
      greeting: greeting(locale, context.recipientName),
      year: emailYear(locale, year),
      requests: emailCounted(locale, requests, "request", "requests"),
      tokens: emailCompact(locale, tokensTotal),
      days: emailCounted(locale, activeDays, "day", "days"),
      rate: emailPercent(locale, successRate),
    };
    return {
      subject: t("Your MultiVibe year in review"),
      preheader: t("{requests} requests, {tokens} tokens and {days} active days in {year}.", {
        requests: emailCount(locale, requests),
        tokens: emailCompact(locale, tokensTotal),
        days: emailCount(locale, activeDays),
        year: emailYear(locale, year),
      }),
      heading: t("Your {year} on MultiVibe", { year: emailYear(locale, year) }),
      intro:
        streak > 0
          ? t(
              "{greeting} here is your {year} on MultiVibe: {requests}, {tokens} tokens across {days}, a {rate} success rate{suffix}.",
              {
                ...introVars,
                suffix: t(", and a {count}-day streak", {
                  count: emailCount(locale, streak),
                }),
              },
            )
          : t(
              "{greeting} here is your {year} on MultiVibe: {requests}, {tokens} tokens across {days}, a {rate} success rate.",
              introVars,
            ),
      details,
      metrics,
      ctaLabel: t("Open Activity"),
      ctaUrl: safeHttpUrl(data.ctaUrl) ?? `${appBaseUrl(context.appUrl)}/?tab=tracing`,
      ...(unsubscribeUrl
        ? {
            footerLink: {
              label: t("Unsubscribe from usage recaps"),
              url: unsubscribeUrl,
            },
            headers: { "List-Unsubscribe": `<${unsubscribeUrl}>` },
          }
        : {}),
    };
  },
  member_invite: (data, context) => {
    const { locale } = context;
    const t = (source: string, vars?: Record<string, string | number>) =>
      emailText(locale, source, vars);
    const inviteUrl =
      safeHttpUrl(data.inviteUrl) ?? `${appBaseUrl(context.appUrl)}/`;
    const details: DetailRow[] = [];
    if (Number.isFinite(data.expiresAt)) {
      details.push({
        label: t("Invitation expires"),
        value: emailDate(locale, data.expiresAt ?? 0),
      });
    }
    const instance = plainText(data.instanceName);
    if (!instance) {
      try {
        details.push({ label: t("Instance"), value: new URL(inviteUrl).host });
      } catch {
        // The invite URL was validated above; this only guards odd host forms.
      }
    } else {
      details.push({ label: t("Instance"), value: instance });
    }
    return {
      subject: t("You're invited to MultiVibe"),
      preheader: t("Set a password to activate your MultiVibe account."),
      heading: t("Your MultiVibe account is ready"),
      intro: t(
        "{greeting} an administrator invited you to this MultiVibe instance. Set a password to activate your account, then connect a provider or create an API key to get started.",
        { greeting: greeting(locale, context.recipientName) },
      ),
      details,
      ctaLabel: t("Accept invitation"),
      ctaUrl: inviteUrl,
    };
  },
  password_reset: (data, context) => {
    const { locale } = context;
    const t = (source: string, vars?: Record<string, string | number>) =>
      emailText(locale, source, vars);
    const resetUrl = safeHttpUrl(data.resetUrl) ?? `${appBaseUrl(context.appUrl)}/`;
    const details: DetailRow[] = [];
    if (Number.isFinite(data.expiresAt)) {
      details.push({
        label: t("Reset link expires"),
        value: emailDate(locale, data.expiresAt ?? 0),
      });
    }
    const instance = plainText(data.instanceName);
    if (!instance) {
      try {
        details.push({ label: t("Instance"), value: new URL(resetUrl).host });
      } catch {
        // The reset URL was validated above; this only guards odd host forms.
      }
    } else {
      details.push({ label: t("Instance"), value: instance });
    }
    return {
      subject: t("Reset your MultiVibe password"),
      preheader: t("Choose a new password for your MultiVibe account."),
      heading: t("Reset your password"),
      intro: t(
        "{greeting} a password reset was requested for your MultiVibe account. Choose a new password with the button below. If you did not ask for this, you can ignore this email: your password has not changed.",
        { greeting: greeting(locale, context.recipientName) },
      ),
      details,
      ctaLabel: t("Choose a new password"),
      ctaUrl: resetUrl,
      footerNote: t("This link is single-use and expires after one hour."),
    };
  },
};

function buildTemplate(
  event: NotificationEvent,
  context: TemplateContext,
): TemplateOutput {
  const output = buildEventTemplate(event, context);
  // Every optional email carries a master opt-out link next to its own list
  // link, so one click can stop all of it even after a per-list preference was
  // left on. Billing and security emails stay free of it.
  const unsubscribeAllUrl = isOptionalEmail(event.type)
    ? safeHttpUrl(context.unsubscribeAllUrl)
    : undefined;
  return unsubscribeAllUrl ? { ...output, unsubscribeAllUrl } : output;
}

function buildEventTemplate(
  event: NotificationEvent,
  context: TemplateContext,
): TemplateOutput {
  switch (event.type) {
    case "balance_low":
      return TEMPLATES.balance_low(event.data, context);
    case "topup_succeeded":
      return TEMPLATES.topup_succeeded(event.data, context);
    case "billing_carry_over_enabled":
      return TEMPLATES.billing_carry_over_enabled(event.data, context);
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

function renderHtml(output: TemplateOutput, locale: EmailLocale): string {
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
  const unsubscribeAll = output.unsubscribeAllUrl
    ? `<p style="margin:0 0 14px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:16px;"><a href="${escapeHtml(output.unsubscribeAllUrl)}" style="display:inline-block;border:1px solid #2c3930;border-radius:8px;padding:8px 14px;color:#91a59f;text-decoration:none;">${escapeHtml(emailText(locale, "Unsubscribe from all MultiVibe emails"))}</a></p>`
    : "";

  return `<!doctype html>
<html lang="${locale}">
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
${unsubscribeAll}
<p style="margin:0 0 8px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:18px;color:#91a59f;">${escapeHtml(emailText(locale, "You are receiving this email because you have a MultiVibe account."))}</p>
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

function renderText(output: TemplateOutput, locale: EmailLocale): string {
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
  if (output.unsubscribeAllUrl) {
    lines.push(
      "",
      `${emailText(locale, "Unsubscribe from all MultiVibe emails")}: ${output.unsubscribeAllUrl}`,
    );
  }
  lines.push(
    "",
    emailText(locale, "You are receiving this email because you have a MultiVibe account."),
    "MultiVibe",
  );
  return lines.join("\n");
}

export type RenderNotificationOptions = {
  recipientName?: string;
  /** Dashboard base URL used for the CTA; defaults to MULTIVIBE_CLOUD_API_BASE_URL. */
  appUrl?: string;
  /**
   * Instance language. The administrator sets it once for the whole instance,
   * so a French instance sends French email to every member; absent means
   * English.
   */
  locale?: EmailLocale;
  /**
   * One-click opt-out of every optional email; the service supplies it for
   * optional events only. Billing and security emails never render it.
   */
  unsubscribeAllUrl?: string;
};

/** Render both alternatives for an event. Pure, synchronous and testable. */
export function renderNotification(
  event: NotificationEvent,
  options: RenderNotificationOptions = {},
): RenderedEmail {
  const locale = options.locale ?? "en";
  const output = buildTemplate(event, {
    recipientName: options.recipientName,
    appUrl: options.appUrl ?? MULTIVIBE_CLOUD_API_BASE_URL,
    locale,
    ...(options.unsubscribeAllUrl
      ? { unsubscribeAllUrl: options.unsubscribeAllUrl }
      : {}),
  });
  const headers = { ...(output.headers ?? {}) };
  if (output.unsubscribeAllUrl) {
    // RFC 8058: a client that honors these can opt the member out from its own
    // toolbar, without opening the message. The per-list header, when a template
    // already set one, stays authoritative for the link in the body.
    headers["List-Unsubscribe"] ??= `<${output.unsubscribeAllUrl}>`;
    headers["List-Unsubscribe-Post"] ??= "List-Unsubscribe=One-Click";
  }
  return {
    subject: output.subject,
    html: renderHtml(output, locale),
    text: renderText(output, locale),
    ...(Object.keys(headers).length ? { headers } : {}),
  };
}
