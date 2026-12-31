import assert from "node:assert/strict";
import test from "node:test";
import {
  EMAIL_FR_CATALOG,
  emailText,
  normalizeEmailLocale,
  type EmailLocale,
} from "./i18n.js";
import { NotificationService } from "./service.js";
import { resolveEmailLocale, resolveMailConfig } from "./settings.js";
import { renderNotification } from "./templates.js";
import type { EmailMessage, EmailTransport, NotificationEvent } from "./types.js";

/**
 * One representative event per template. Every payload carries the optional
 * fields too, so the French render covers the branches English already does.
 */
const EVENTS: NotificationEvent[] = [
  { type: "balance_low", data: { remainingCreditUsd: 1.25, thresholdUsd: 2 } },
  { type: "topup_succeeded", data: { amountUsd: 20, balanceUsd: 21.25 } },
  {
    type: "credit_added",
    data: { amountUsd: 15, balanceUsd: 16.25, note: "Support gesture" },
  },
  { type: "test_email", data: {} },
  {
    type: "billing_carry_over_enabled",
    data: { planName: "Pro", monthlyCreditUsd: 10 },
  },
  {
    type: "spend_limit_reached",
    data: { limitUsd: 50, spentUsd: 50.4, periodLabel: "November 2026" },
  },
  {
    type: "onboarding_connect_provider",
    data: {
      ctaUrl: "https://app.example.test/?tab=accounts",
      unsubscribeUrl: "https://app.example.test/unsubscribe/onboarding/tok",
    },
  },
  {
    type: "onboarding_create_api_key",
    data: { unsubscribeUrl: "https://app.example.test/unsubscribe/onboarding/tok" },
  },
  {
    type: "onboarding_first_request",
    data: { unsubscribeUrl: "https://app.example.test/unsubscribe/onboarding/tok" },
  },
  {
    type: "onboarding_explore_features",
    data: { unsubscribeUrl: "https://app.example.test/unsubscribe/onboarding/tok" },
  },
  {
    type: "weekly_digest",
    data: {
      periodLabel: "Nov 30 – Dec 6",
      requests: 1,
      successRate: 98.4,
      activeDays: 1,
      tokensInput: 1_200_000,
      tokensOutput: 2_400_000,
      tokensTotal: 3_600_000,
      costUsd: 4.2,
      avgLatencyMs: 1_240,
      topModel: "gpt-5.4",
      topModelRequests: 1,
      busiestDay: "Tuesday",
      busiestDayRequests: 1,
      tokensRankWeek: { rank: 3, participants: 20, aheadPercent: 85 },
      tokensRankMonth: { rank: 3, participants: 20, aheadPercent: 85 },
      unsubscribeUrl: "https://app.example.test/unsubscribe/weekly/tok",
    },
  },
  {
    type: "subscription_offer",
    data: {
      periodLabel: "Nov 8 – Dec 6",
      windowDays: 28,
      requests: 420,
      tokensTotal: 12_400_000,
      costUsd: 42,
      planName: "Studio",
      planPriceUsd: 29,
      savingsUsd: 13,
      unsubscribeUrl: "https://app.example.test/unsubscribe/offers/tok",
    },
  },
  {
    type: "yearly_recap",
    data: {
      year: 2026,
      periodLabel: "Jan 1 – Dec 24, 2026",
      requests: 12_345,
      successRate: 99.9,
      activeDays: 301,
      tokensInput: 120_000_000,
      tokensOutput: 40_000_000,
      tokensTotal: 160_000_000,
      costUsd: 812.5,
      avgLatencyMs: 980,
      topModel: "deepseek-v4.1-flash",
      topModelRequests: 9_000,
      modelsUsed: 3,
      busiestMonth: "March",
      busiestMonthRequests: 2_000,
      favoriteWeekday: "Monday",
      favoriteWeekdayRequests: 1_500,
      longestStreakDays: 12,
      tokensRank: { rank: 2, participants: 8, aheadPercent: 75 },
      unsubscribeUrl: "https://app.example.test/unsubscribe/recap/tok",
    },
  },
  {
    type: "member_invite",
    data: {
      inviteUrl: "https://app.example.test/invite/tok",
      expiresAt: 1_800_000_000_000,
      instanceName: "Example Shop",
    },
  },
  {
    type: "password_reset",
    data: {
      resetUrl: "https://app.example.test/reset/tok",
      expiresAt: 1_800_000_000_000,
      instanceName: "Example Shop",
    },
  },
];

function placeholders(value: string): string[] {
  return [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
}

test("the instance language accepts regional tags and ignores anything else", () => {
  assert.equal(normalizeEmailLocale("fr"), "fr");
  assert.equal(normalizeEmailLocale("FR_ca"), "fr");
  assert.equal(normalizeEmailLocale("fr-FR"), "fr");
  assert.equal(normalizeEmailLocale("en-GB"), "en");
  assert.equal(normalizeEmailLocale("de-DE"), undefined);
  assert.equal(normalizeEmailLocale(undefined), undefined);
  assert.equal(normalizeEmailLocale({}), undefined);
});

test("an unreadable or unknown instance language falls back to English", async () => {
  assert.equal(await resolveEmailLocale(undefined), "en");
  assert.equal(await resolveEmailLocale(async () => undefined), "en");
  assert.equal(await resolveEmailLocale(async () => "de" as never), "en");
  assert.equal(
    await resolveEmailLocale(async () => {
      throw new Error("store unavailable");
    }),
    "en",
  );
  assert.equal(await resolveEmailLocale(async () => "fr"), "fr");
});

test("the mail config carries the instance language", async () => {
  const french = await resolveMailConfig({
    credentialsPath: "/nonexistent/notification-credentials.json",
    env: {
      enabled: true,
      host: "smtp.example.test",
      port: 587,
      secure: false,
      from: "MultiVibe <no-reply@example.test>",
      appUrl: "https://app.example.test",
    },
    loadLocale: async () => "fr",
  });
  assert.equal(french.locale, "fr");

  const fallback = await resolveMailConfig({
    credentialsPath: "/nonexistent/notification-credentials.json",
    env: {
      enabled: true,
      host: "smtp.example.test",
      port: 587,
      secure: false,
      from: "MultiVibe <no-reply@example.test>",
      appUrl: "https://app.example.test",
    },
  });
  assert.equal(fallback.locale, "en");
});

test("every French entry keeps the placeholders of its English source", () => {
  for (const [source, value] of Object.entries(EMAIL_FR_CATALOG)) {
    assert.ok(value.trim().length > 0, `empty translation for ${JSON.stringify(source)}`);
    assert.deepEqual(
      placeholders(value),
      placeholders(source),
      `placeholder mismatch for ${JSON.stringify(source)}`,
    );
  }
});

test("every template has a French translation: no English sentence survives", () => {
  for (const event of EVENTS) {
    const rendered = renderNotification(event, {
      recipientName: "Alice",
      appUrl: "https://app.example.test",
      locale: "fr",
    });
    const body = `${rendered.subject}\n${rendered.text}`;
    assert.match(body, /Bonjour Alice,/, `${event.type} keeps a French greeting`);
    assert.doesNotMatch(body, /\bHi Alice,/, `${event.type} leaked the English greeting`);
    assert.match(rendered.html, /<html lang="fr">/, `${event.type} declares its language`);
  }
});

test("French subjects and calls to action are translated for every event", () => {
  const expected: Record<string, [string, string]> = {
    balance_low: ["Votre crédit MultiVibe est faible", "Ajouter du crédit"],
    topup_succeeded: ["Votre recharge MultiVibe a réussi", "Voir la facturation"],
    credit_added: ["Du crédit a été ajouté à votre compte MultiVibe", "Voir le crédit"],
    test_email: ["Vos notifications e-mail MultiVibe fonctionnent", "Ouvrir MultiVibe"],
    billing_carry_over_enabled: [
      "Votre crédit d'abonnement non consommé est désormais reporté",
      "Voir mon crédit",
    ],
    spend_limit_reached: [
      "Vous avez atteint votre plafond de dépenses MultiVibe",
      "Vérifier la facturation",
    ],
    onboarding_connect_provider: [
      "Tous vos comptes IA au même endroit",
      "Ajouter vos comptes de fournisseurs",
    ],
    onboarding_create_api_key: [
      "Créez votre première clé API MultiVibe",
      "Créer une clé API",
    ],
    onboarding_first_request: [
      "Envoyez votre première requête via MultiVibe",
      "Ouvrir le démarrage rapide",
    ],
    onboarding_explore_features: ["Tirez plus de MultiVibe", "Ouvrir l'activité"],
    weekly_digest: ["Votre semaine MultiVibe en chiffres", "Ouvrir l'activité"],
    subscription_offer: [
      "Commencez la semaine en économisant $13.00 sur MultiVibe",
      "Voir les offres",
    ],
    yearly_recap: ["Votre année MultiVibe en revue", "Ouvrir l'activité"],
    member_invite: ["Vous êtes invité sur MultiVibe", "Accepter l'invitation"],
    password_reset: [
      "Réinitialisez votre mot de passe MultiVibe",
      "Choisir un nouveau mot de passe",
    ],
  };
  for (const event of EVENTS) {
    const rendered = renderNotification(event, {
      recipientName: "Alice",
      appUrl: "https://app.example.test",
      locale: "fr",
    });
    const [subject, cta] = expected[event.type];
    assert.equal(rendered.subject, subject);
    assert.match(rendered.text, new RegExp(`^${cta.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: `, "m"));
  }
});

test("French numbers, plurals and dates follow French typography", () => {
  const weekly = renderNotification(
    {
      type: "weekly_digest",
      data: {
        periodLabel: "30 nov. – 6 déc.",
        requests: 1,
        successRate: 98.4,
        activeDays: 1,
        tokensInput: 1_200_000,
        tokensOutput: 2_400_000,
        tokensTotal: 3_600_000,
        costUsd: 4.2,
        avgLatencyMs: 1_240,
        topModel: "gpt-5.4",
        topModelRequests: 1,
      },
    },
    { recipientName: "Alice", appUrl: "https://app.example.test", locale: "fr" },
  );
  assert.match(weekly.text, /1 requête sur 1 jour, avec un taux de réussite de 98,4 %/);
  assert.match(weekly.text, /Modèle principal: gpt-5\.4 · 1 requête/);
  // French compact notation separates the mantissa and the unit with a narrow
  // no-break space, so match any space class instead of a literal space.
  assert.match(weekly.text, /3,6[\s\u00a0\u202f]M/);
  assert.match(weekly.text, /1,2 s/);
  assert.match(weekly.text, /Jetons/);

  const invite = renderNotification(
    {
      type: "member_invite",
      data: { inviteUrl: "https://app.example.test/invite/tok", expiresAt: 1_800_000_000_000 },
    },
    { appUrl: "https://app.example.test", locale: "fr" },
  );
  assert.match(invite.text, /Expiration de l'invitation: 1[45] janv\. 2027/);
  assert.match(invite.text, /Vous recevez cet e-mail car vous avez un compte MultiVibe\./);
});

test("the English render is untouched when no instance language is set", () => {
  for (const event of EVENTS) {
    const withDefault = renderNotification(event, {
      recipientName: "Alice",
      appUrl: "https://app.example.test",
    });
    const withEnglish = renderNotification(event, {
      recipientName: "Alice",
      appUrl: "https://app.example.test",
      locale: "en",
    });
    assert.deepEqual(withDefault, withEnglish);
    assert.match(withDefault.html, /<html lang="en">/);
    assert.match(withDefault.text, /^Hi Alice,/m);
  }
});

test("the delivery service renders in the language carried by its config", async () => {
  const messages: EmailMessage[] = [];
  const transport: EmailTransport = {
    async send(message) {
      messages.push(message);
      return { messageId: "id" };
    },
  };
  const service = new NotificationService({
    config: {
      kind: "smtp",
      enabled: true,
      host: "smtp.example.test",
      port: 587,
      secure: false,
      from: "MultiVibe <no-reply@example.test>",
      appUrl: "https://app.example.test",
      locale: "fr",
    },
    transport,
    logger: null,
  });

  const result = await service.sendNotification(
    { to: "alice@example.test", type: "test_email", data: {} },
    "Alice",
  );

  assert.equal(result.status, "sent");
  assert.equal(messages.length, 1);
  assert.match(messages[0].subject, /Vos notifications e-mail MultiVibe fonctionnent/);
  assert.match(messages[0].text, /Bonjour Alice,/);
  assert.match(messages[0].html, /<html lang="fr">/);
});

test("the delivery service follows a language change between two sends", async () => {
  const messages: EmailMessage[] = [];
  const transport: EmailTransport = {
    async send(message) {
      messages.push(message);
      return {};
    },
  };
  let locale: EmailLocale = "en";
  const service = new NotificationService({
    credentialsPath: "/nonexistent/notification-credentials.json",
    loadConfig: async () => ({
      kind: "smtp",
      enabled: true,
      host: "smtp.example.test",
      port: 587,
      secure: false,
      from: "MultiVibe <no-reply@example.test>",
      appUrl: "https://app.example.test",
      locale: await resolveEmailLocale(async () => locale),
    }),
    transport,
    logger: null,
  });

  await service.sendNotification({ to: "alice@example.test", type: "test_email", data: {} }, "Alice");
  locale = "fr";
  await service.sendNotification({ to: "alice@example.test", type: "test_email", data: {} }, "Alice");

  assert.match(messages[0].subject, /^Your MultiVibe email notifications are working$/);
  assert.match(messages[1].subject, /^Vos notifications e-mail MultiVibe fonctionnent$/);
});

test("a template string unknown to the French catalog stays readable English", () => {
  assert.equal(emailText("fr", "Not translated yet"), "Not translated yet");
  assert.equal(
    emailText("fr", "{greeting} your available MultiVibe credit is {balance}. Add credit to keep your requests running without interruption.", {
      greeting: "Bonjour Alice,",
      balance: "$1.25",
    }),
    "Bonjour Alice, votre crédit MultiVibe disponible est de $1.25. Ajoutez du crédit pour que vos requêtes continuent sans interruption.",
  );
});
