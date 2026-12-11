import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AccountStore } from "../store.js";
import type { User } from "../types.js";
import type { SmtpConfig } from "./config.js";
import { NotificationDeliveryLog } from "./deliveries.js";
import { NotificationService } from "./service.js";
import { renderNotification } from "./templates.js";
import type {
  EmailMessage,
  EmailTransport,
  NotificationEvent,
} from "./types.js";

const NOW = 1_760_000_000_000;
const PASSWORD = "smtp-super-secret-value";
const USERNAME = "multivibe-mailer";

const BASE_CONFIG: SmtpConfig = {
  enabled: true,
  host: "smtp.example.test",
  port: 587,
  secure: false,
  user: USERNAME,
  password: PASSWORD,
  from: "MultiVibe <no-reply@multivibe.cloud>",
  replyTo: "support@multivibe.cloud",
  appUrl: "https://app.example.test",
};

function smtpConfig(overrides: Partial<SmtpConfig> = {}): SmtpConfig {
  return { ...BASE_CONFIG, ...overrides };
}

function makeUser(
  id: string,
  email: string,
  overrides: Partial<User> = {},
): User {
  return {
    id,
    email,
    name: id,
    role: "member",
    status: "active",
    quota: { period: "month", creditUsd: 20 },
    usage: {
      periodStart: undefined,
      requests: 0,
      tokens: 0,
      costUsd: 0,
      grantedCostUsd: 0,
    },
    walletUsd: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function storeWith(users: User[]): {
  store: Pick<AccountStore, "findUser" | "patchUser">;
  lookups: string[];
} {
  const lookups: string[] = [];
  return {
    lookups,
    store: {
      async findUser(id: string) {
        lookups.push(id);
        return users.find((user) => user.id === id);
      },
      // Master-unsubscribe tokens are minted through the same store, so a test
      // double has to accept the write the service performs before a send.
      async patchUser(id: string, patch: Partial<User>) {
        const index = users.findIndex((user) => user.id === id);
        if (index === -1) return null;
        users[index] = { ...users[index], ...patch };
        return users[index];
      },
    },
  };
}

function recordingTransport(): {
  messages: EmailMessage[];
  transport: EmailTransport;
} {
  const messages: EmailMessage[] = [];
  return {
    messages,
    transport: {
      async send(message) {
        messages.push(message);
        return { messageId: "test-message-id" };
      },
    },
  };
}

test("disabled SMTP is a no-op that never looks up the user", async () => {
  const { messages, transport } = recordingTransport();
  const { store, lookups } = storeWith([makeUser("usr_1", "sam@example.com")]);
  const service = new NotificationService({
    config: smtpConfig({ enabled: false }),
    transport,
    logger: null,
  });

  const result = await service.notifyUserEvent(store, "usr_1", {
    type: "balance_low",
    data: { remainingCreditUsd: 1.25 },
  });

  assert.deepEqual(result, {
    status: "skipped",
    type: "balance_low",
    reason: "disabled",
  });
  assert.equal(lookups.length, 0);
  assert.equal(messages.length, 0);
});

test("incomplete SMTP settings are a no-op instead of throwing", async () => {
  for (const overrides of [
    { host: undefined },
    { from: "" },
    { password: undefined },
  ]) {
    const { messages, transport } = recordingTransport();
    const { store } = storeWith([makeUser("usr_1", "sam@example.com")]);
    const service = new NotificationService({
      config: smtpConfig(overrides),
      transport,
      logger: null,
    });

    const result = await service.notifyUserEvent(store, "usr_1", {
      type: "topup_succeeded",
      data: { amountUsd: 10 },
    });

    assert.deepEqual(result, {
      status: "skipped",
      type: "topup_succeeded",
      reason: "incomplete_config",
    });
    assert.equal(messages.length, 0);
  }
});

test("every event renders its subject, USD amounts and escaped HTML", () => {
  const recipientName = `<img src=x onerror="alert(1)">`;
  const cases: Array<{
    event: NotificationEvent;
    subject: string;
    expected: string[];
  }> = [
    {
      event: {
        type: "balance_low",
        data: { remainingCreditUsd: 2.5, thresholdUsd: 5 },
      },
      subject: "Your MultiVibe credit is low",
      expected: ["$2.50", "$5.00", "Available credit", "Low-balance threshold"],
    },
    {
      event: {
        type: "topup_succeeded",
        data: { amountUsd: 25, balanceUsd: 30 },
      },
      subject: "Your MultiVibe top-up succeeded",
      expected: ["Top-up confirmed", "$25.00", "$30.00", "New balance"],
    },
    {
      event: {
        type: "credit_added",
        data: { amountUsd: 15, balanceUsd: 40, note: "Goodwill" },
      },
      subject: "Credit added to your MultiVibe account",
      expected: [
        "Credit added",
        "$15.00",
        "$40.00",
        "New prepaid balance",
        "Note",
        "Goodwill",
      ],
    },
    {
      event: {
        type: "billing_carry_over_enabled",
        data: { planName: "Pro", monthlyCreditUsd: 10 },
      },
      subject: "Your unused subscription credit now carries over",
      expected: [
        "Keep what you do not spend",
        "Pro",
        "$10.00",
        "Monthly credit",
        "does not change",
      ],
    },
    {
      event: {
        type: "spend_limit_reached",
        data: { limitUsd: 50, spentUsd: 50.75, periodLabel: "November 2026" },
      },
      subject: "You reached your MultiVibe spend limit",
      expected: [
        "Spend limit reached",
        "$50.00",
        "$50.75",
        "November 2026",
      ],
    },
  ];

  for (const { event, subject, expected } of cases) {
    const rendered = renderNotification(event, {
      recipientName,
      appUrl: "https://app.example.test",
    });

    assert.equal(rendered.subject, subject);
    for (const value of expected) {
      assert.ok(
        rendered.html.includes(value),
        `${event.type} HTML should include ${value}`,
      );
      assert.ok(
        rendered.text.includes(value),
        `${event.type} text should include ${value}`,
      );
    }

    // The only angle brackets in the HTML are the layout's own tags.
    assert.ok(rendered.html.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
    assert.ok(!rendered.html.includes(recipientName));
    assert.ok(!rendered.html.includes('onerror="alert(1)"'));
    assert.ok(
      rendered.html.includes('href="https://app.example.test/billing"'),
    );
    assert.match(rendered.text, /https:\/\/app\.example\.test\/billing/);
  }
});

test("the weekly digest renders stat tiles, details and an unsubscribe footer", () => {
  const rendered = renderNotification(
    {
      type: "weekly_digest",
      data: {
        periodLabel: "Nov 22 – Nov 29",
        requests: 142,
        successRate: 98.6,
        activeDays: 5,
        tokensInput: 900_000,
        tokensOutput: 300_000,
        tokensTotal: 1_200_000,
        costUsd: 3.456,
        avgLatencyMs: 1_234,
        topModel: "claude-sonnet-4-5",
        topModelRequests: 90,
        busiestDay: "Wednesday",
        busiestDayRequests: 40,
        ctaUrl: "https://dash.example.test/?tab=tracing",
        unsubscribeUrl:
          "https://dash.example.test/unsubscribe/weekly?token=abc123",
      },
    },
    { recipientName: "Sam", appUrl: "https://dash.example.test" },
  );

  assert.equal(rendered.subject, "Your MultiVibe week in numbers");
  for (const value of [
    "Your week on MultiVibe",
    "142",
    "98.6%",
    "5 of 7",
    "1.2M",
    "900K in · 300K out",
    "$3.46",
    "1.2 s",
    "Period",
    "Nov 22 – Nov 29",
    "Top model",
    "claude-sonnet-4-5 · 90 requests",
    "Busiest day",
    "Wednesday · 40 requests",
  ]) {
    assert.ok(rendered.html.includes(value), `HTML should include ${value}`);
    assert.ok(rendered.text.includes(value), `text should include ${value}`);
  }

  assert.ok(rendered.html.includes('href="https://dash.example.test/?tab=tracing"'));
  assert.ok(rendered.html.includes("Unsubscribe from usage recaps"));
  assert.deepEqual(rendered.headers, {
    "List-Unsubscribe":
      "<https://dash.example.test/unsubscribe/weekly?token=abc123>",
  });

  const escaped = renderNotification({
    type: "weekly_digest",
    data: {
      periodLabel: "<b>week</b>",
      requests: 1,
      successRate: 100,
      activeDays: 1,
      tokensInput: 0,
      tokensOutput: 0,
      tokensTotal: 0,
      costUsd: 0,
      avgLatencyMs: 0,
      topModel: "<script>alert(1)</script>",
      unsubscribeUrl: "javascript:alert(1)",
    },
  }, { appUrl: "https://app.example.test" });
  assert.ok(!escaped.html.includes("<b>week</b>"));
  assert.ok(escaped.html.includes("&lt;b&gt;week&lt;/b&gt;"));
  assert.ok(!escaped.html.includes("<script>alert(1)</script>"));
  assert.ok(!escaped.html.includes("javascript:"));
  assert.equal(escaped.headers, undefined);
  // With no analytics link the CTA opens the member's own Activity page.
  assert.match(escaped.html, /https:\/\/app\.example\.test\/\?tab=tracing/);
});

test("the weekly digest shows anonymous token ranks", () => {
  const rendered = renderNotification(
    {
      type: "weekly_digest",
      data: {
        periodLabel: "Nov 22 – Nov 29",
        requests: 142,
        successRate: 98.6,
        activeDays: 5,
        tokensInput: 900_000,
        tokensOutput: 300_000,
        tokensTotal: 1_200_000,
        costUsd: 3.46,
        avgLatencyMs: 1_234,
        tokensRankWeek: { rank: 3, participants: 12, aheadPercent: 75 },
        tokensRankMonth: { rank: 5, participants: 12, aheadPercent: 58 },
      },
    },
    { recipientName: "Sam", appUrl: "https://dash.example.test" },
  );

  for (const value of [
    "Rank this week",
    "#3 of 12",
    "ahead of 75% of members",
    "Rank this month",
    "#5 of 12",
    "ahead of 58% of members",
  ]) {
    assert.ok(rendered.html.includes(value), `HTML should include ${value}`);
    assert.ok(rendered.text.includes(value), `text should include ${value}`);
  }

  // An inconsistent rank is omitted rather than clamped into a false claim.
  const inconsistent = renderNotification({
    type: "weekly_digest",
    data: {
      periodLabel: "Nov 22 – Nov 29",
      requests: 1,
      successRate: 100,
      activeDays: 1,
      tokensInput: 0,
      tokensOutput: 0,
      tokensTotal: 0,
      costUsd: 0,
      avgLatencyMs: 0,
      tokensRankWeek: { rank: 0, participants: 0, aheadPercent: 100 },
    },
  });
  assert.ok(!inconsistent.text.includes("Rank this week"));
});

test("the subscription offer renders the saving, plan and an unsubscribe footer", () => {
  const rendered = renderNotification(
    {
      type: "subscription_offer",
      data: {
        periodLabel: "Nov 9 – Dec 7",
        windowDays: 28,
        requests: 142,
        tokensTotal: 1_200_000,
        costUsd: 30,
        planName: "Starter",
        planPriceUsd: 5,
        savingsUsd: 25,
        ctaUrl: "https://dash.example.test/?tab=billing",
        unsubscribeUrl:
          "https://dash.example.test/unsubscribe/subscription-offers?token=abc123",
      },
    },
    { recipientName: "Sam", appUrl: "https://dash.example.test" },
  );

  assert.equal(
    rendered.subject,
    "Start your week saving $25.00 on MultiVibe",
  );
  for (const value of [
    "Start your week with lower usage costs",
    "Prepaid usage (28 days)",
    "$30.00",
    "$5.00/month",
    "Estimated saving",
    "$25.00",
    "Nov 9 – Dec 7",
    "Starter",
    "Ask your workspace administrator to switch you to a plan",
  ]) {
    assert.ok(rendered.html.includes(value), `HTML should include ${value}`);
    assert.ok(rendered.text.includes(value), `text should include ${value}`);
  }
  assert.ok(
    rendered.html.includes('href="https://dash.example.test/?tab=billing"'),
  );
  assert.ok(rendered.html.includes("Unsubscribe from subscription offers"));
  assert.deepEqual(rendered.headers, {
    "List-Unsubscribe":
      "<https://dash.example.test/unsubscribe/subscription-offers?token=abc123>",
  });

  const escaped = renderNotification({
    type: "subscription_offer",
    data: {
      periodLabel: "<b>period</b>",
      windowDays: 28,
      requests: 1,
      tokensTotal: 0,
      costUsd: 12,
      planName: "<script>alert(1)</script>",
      planPriceUsd: 4,
      savingsUsd: 8,
      ctaUrl: "javascript:alert(1)",
      unsubscribeUrl: "javascript:alert(1)",
    },
  }, { appUrl: "https://app.example.test" });
  assert.ok(!escaped.html.includes("<script>alert(1)</script>"));
  assert.ok(escaped.html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!escaped.html.includes("javascript:"));
  assert.equal(escaped.headers, undefined);
  // With no valid link the CTA opens the member's own pricing page.
  assert.match(escaped.html, /https:\/\/app\.example\.test\/\?tab=billing/);
});

test("the subscription offer renders the off-peak plan beside the all-on-peak one", () => {
  const rendered = renderNotification(
    {
      type: "subscription_offer",
      data: {
        periodLabel: "Nov 9 – Dec 7",
        windowDays: 28,
        requests: 142,
        tokensTotal: 1_200_000,
        costUsd: 28,
        planName: "Starter",
        planPriceUsd: 5,
        savingsUsd: 23,
        offPeak: {
          sharePercent: 35,
          windowLabel: "every day 22:00–06:00 (UTC)",
          projectedCostUsd: 23.1,
          planName: "Starter",
          planPriceUsd: 5,
          savingsUsd: 23,
        },
        allOnPeak: { costUsd: 28, planName: "Pro", planPriceUsd: 20 },
      },
    },
    { recipientName: "Sam", appUrl: "https://dash.example.test" },
  );

  assert.equal(
    rendered.subject,
    "Save $23.00 a month by moving some work off-peak",
  );
  for (const value of [
    "Two ways to lower your usage costs",
    "Off-peak plan",
    "Starter · $5.00/month",
    "about 35% of your peak work moved",
    "every day 22:00–06:00 (UTC)",
    "$23.10 off-peak",
    "Run anything on-peak",
    "Pro · $20.00/month",
    "No timing rules",
    "the lower rate only applies while your work actually runs inside the off-peak window",
  ]) {
    assert.ok(rendered.html.includes(value), `HTML should include ${value}`);
    assert.ok(rendered.text.includes(value), `text should include ${value}`);
  }
  assert.ok(rendered.text.includes("Moving about 35% of your on-peak work"));
  assert.ok(rendered.text.includes("keep every request on-peak"));
  assert.ok(rendered.html.includes("Compare the plans"));
});

test("the subscription offer renders only the peak alternative when there is no shift", () => {
  const rendered = renderNotification(
    {
      type: "subscription_offer",
      data: {
        periodLabel: "Nov 9 – Dec 7",
        windowDays: 28,
        requests: 10,
        tokensTotal: 1_000,
        costUsd: 28,
        planName: "Starter",
        planPriceUsd: 5,
        savingsUsd: 23,
        allOnPeak: { costUsd: 34, planName: "Pro", planPriceUsd: 20 },
      },
    },
    { appUrl: "https://dash.example.test" },
  );

  assert.equal(rendered.subject, "Start your week saving $23.00 on MultiVibe");
  assert.ok(rendered.text.includes("Run anything on-peak"));
  assert.ok(!rendered.text.includes("Off-peak plan"));
  assert.ok(!rendered.html.includes("moving some work off-peak"));
});

test("the yearly recap renders the year in review, its ranks and an unsubscribe footer", () => {
  const rendered = renderNotification(
    {
      type: "yearly_recap",
      data: {
        year: 2026,
        periodLabel: "Jan 1 – Dec 24, 2026",
        requests: 1_420,
        successRate: 97.4,
        activeDays: 96,
        tokensInput: 90_000_000,
        tokensOutput: 30_000_000,
        tokensTotal: 120_000_000,
        costUsd: 240.5,
        avgLatencyMs: 1_100,
        topModel: "claude-sonnet-4-5",
        topModelRequests: 900,
        modelsUsed: 7,
        busiestMonth: "March",
        busiestMonthRequests: 210,
        favoriteWeekday: "Tuesday",
        favoriteWeekdayRequests: 260,
        longestStreakDays: 21,
        tokensRank: { rank: 3, participants: 12, aheadPercent: 75 },
        ctaUrl: "https://dash.example.test/?tab=tracing",
        unsubscribeUrl:
          "https://dash.example.test/unsubscribe/weekly?token=abc123",
      },
    },
    { recipientName: "Sam", appUrl: "https://dash.example.test" },
  );

  assert.equal(rendered.subject, "Your MultiVibe year in review");
  for (const value of [
    "Your 2026 on MultiVibe",
    "120M",
    "90M in · 30M out",
    "96",
    "21 days",
    "Average response",
    "1.1 s",
    "Rank this year",
    "#3 of 12",
    "ahead of 75% of members",
    "Period",
    "Jan 1 – Dec 24, 2026",
    "Top model",
    "claude-sonnet-4-5 · 900 requests",
    "Busiest month",
    "March · 210 requests",
    "Favorite day",
    "Tuesday · 260 requests",
    "Models explored",
    "7 models",
  ]) {
    assert.ok(rendered.html.includes(value), `HTML should include ${value}`);
    assert.ok(rendered.text.includes(value), `text should include ${value}`);
  }

  assert.ok(rendered.html.includes('href="https://dash.example.test/?tab=tracing"'));
  assert.ok(rendered.html.includes("Unsubscribe from usage recaps"));
  assert.deepEqual(rendered.headers, {
    "List-Unsubscribe":
      "<https://dash.example.test/unsubscribe/weekly?token=abc123>",
  });

  const escaped = renderNotification({
    type: "yearly_recap",
    data: {
      year: 2026,
      periodLabel: "<b>year</b>",
      requests: 1,
      successRate: 100,
      activeDays: 1,
      tokensInput: 0,
      tokensOutput: 0,
      tokensTotal: 0,
      costUsd: 0,
      avgLatencyMs: 0,
      topModel: "<script>alert(1)</script>",
      unsubscribeUrl: "javascript:alert(1)",
    },
  });
  assert.ok(!escaped.html.includes("<b>year</b>"));
  assert.ok(!escaped.html.includes("<script>alert(1)</script>"));
  assert.ok(!escaped.html.includes("javascript:"));
  assert.equal(escaped.headers, undefined);

  // A rank that cannot describe a real position is omitted, not clamped.
  const invalidRank = renderNotification({
    type: "yearly_recap",
    data: {
      year: 2026,
      periodLabel: "Jan 1 – Dec 24, 2026",
      requests: 10,
      successRate: 100,
      activeDays: 2,
      tokensInput: 8,
      tokensOutput: 2,
      tokensTotal: 10,
      costUsd: 0,
      avgLatencyMs: 0,
      tokensRank: { rank: 9, participants: 3, aheadPercent: 50 },
    },
  });
  assert.ok(!invalidRank.text.includes("Rank this year"));
});

test("event string fields are escaped in HTML", () => {
  const rendered = renderNotification({
    type: "spend_limit_reached",
    data: {
      limitUsd: 10,
      periodLabel: `<b>November</b> & "Q4"`,
    },
  });

  assert.ok(
    rendered.html.includes(
      "&lt;b&gt;November&lt;/b&gt; &amp; &quot;Q4&quot;",
    ),
  );
  assert.ok(!rendered.html.includes("<b>November</b>"));
});

test("unsafe CTA schemes fall back to the app billing URL", () => {
  const rendered = renderNotification(
    {
      type: "balance_low",
      data: { remainingCreditUsd: 1, ctaUrl: "javascript:alert(1)" },
    },
    { appUrl: "https://app.example.test" },
  );

  assert.ok(!rendered.html.includes("javascript:"));
  assert.match(rendered.html, /https:\/\/app\.example\.test\/billing/);
});

test("missing users and missing/invalid emails are skipped", async () => {
  const { messages, transport } = recordingTransport();
  const service = new NotificationService({
    config: smtpConfig(),
    transport,
    logger: null,
  });

  const missingUser = storeWith([]);
  const missingUserResult = await service.notifyUserEvent(
    missingUser.store,
    "usr_missing",
    { type: "balance_low", data: { remainingCreditUsd: 0 } },
  );
  assert.deepEqual(missingUserResult, {
    status: "skipped",
    type: "balance_low",
    reason: "user_not_found",
  });

  for (const email of ["", "not-an-email"]) {
    const { store } = storeWith([makeUser("usr_1", email)]);
    const result = await service.notifyUserEvent(store, "usr_1", {
      type: "balance_low",
      data: { remainingCreditUsd: 0 },
    });
    assert.deepEqual(result, {
      status: "skipped",
      type: "balance_low",
      reason: "missing_email",
    });
  }

  assert.equal(messages.length, 0);
});

test("delivers to a suspended member and normalizes the address", async () => {
  const { messages, transport } = recordingTransport();
  const { store } = storeWith([
    makeUser("usr_1", "Sam@Example.com", {
      name: "Sam",
      status: "suspended",
    }),
  ]);
  const service = new NotificationService({
    config: smtpConfig(),
    transport,
    logger: null,
  });

  const result = await service.notifyUserEvent(store, "usr_1", {
    type: "topup_succeeded",
    data: { amountUsd: 10, balanceUsd: 12.5 },
  });

  assert.deepEqual(result, {
    status: "sent",
    type: "topup_succeeded",
    to: "sam@example.com",
    messageId: "test-message-id",
  });
  assert.equal(messages.length, 1);
  const [message] = messages;
  assert.equal(message.to, "sam@example.com");
  assert.equal(message.from, BASE_CONFIG.from);
  assert.equal(message.replyTo, BASE_CONFIG.replyTo);
  assert.equal(message.subject, "Your MultiVibe top-up succeeded");
  assert.ok(message.html.includes("$10.00"));
  assert.ok(message.text.includes("$10.00"));
});

test("explicit-recipient API normalizes and validates its address", async () => {
  const { messages, transport } = recordingTransport();
  const service = new NotificationService({
    config: smtpConfig(),
    transport,
    logger: null,
  });

  const sent = await service.sendNotification({
    to: "Member@Example.com",
    type: "spend_limit_reached",
    data: { limitUsd: 20 },
  });
  assert.equal(sent.status, "sent");
  assert.equal(messages[0]?.to, "member@example.com");

  const skipped = await service.sendNotification({
    to: "",
    type: "spend_limit_reached",
    data: { limitUsd: 20 },
  });
  assert.deepEqual(skipped, {
    status: "skipped",
    type: "spend_limit_reached",
    reason: "missing_email",
  });
});

test("credentials never appear in rendered messages", async () => {
  const { messages, transport } = recordingTransport();
  const { store } = storeWith([makeUser("usr_1", "sam@example.com")]);
  const service = new NotificationService({
    config: smtpConfig(),
    transport,
    logger: null,
  });

  await service.notifyUserEvent(store, "usr_1", {
    type: "balance_low",
    data: { remainingCreditUsd: 3.5 },
  });

  const rendered = renderNotification(
    { type: "balance_low", data: { remainingCreditUsd: 3.5 } },
    { appUrl: BASE_CONFIG.appUrl },
  );
  const surfaces = [
    rendered.subject,
    rendered.html,
    rendered.text,
    ...messages.flatMap((message) => [
      message.subject,
      message.html,
      message.text,
      message.from,
      message.replyTo ?? "",
    ]),
  ];

  for (const surface of surfaces) {
    assert.ok(!surface.includes(PASSWORD));
    assert.ok(!surface.includes(USERNAME));
  }
});

test("transport failures return failed and redact credentials from logs", async () => {
  const { store } = storeWith([makeUser("usr_1", "sam@example.com")]);
  const logged: string[] = [];
  const service = new NotificationService({
    config: smtpConfig(),
    transport: {
      async send() {
        throw new Error(`535 authentication failed for ${USERNAME}/${PASSWORD}`);
      },
    },
    logger: { warn: (message) => logged.push(message) },
  });

  const result = await service.notifyUserEvent(store, "usr_1", {
    type: "balance_low",
    data: { remainingCreditUsd: 1 },
  });

  assert.equal(result.status, "failed");
  if (result.status !== "failed") return;
  assert.ok(result.error.includes("[redacted]"));
  assert.ok(!result.error.includes(PASSWORD));
  assert.ok(!result.error.includes(USERNAME));

  assert.equal(logged.length, 1);
  assert.ok(logged[0].includes("balance_low"));
  assert.ok(logged[0].includes("[redacted]"));
  assert.ok(!logged[0].includes(PASSWORD));
  assert.ok(!logged[0].includes(USERNAME));
});

test("delivery outcomes are recorded without the message body", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "multivibe-email-log-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const log = new NotificationDeliveryLog(path.join(directory, "notification-deliveries.jsonl"));
  const { store } = storeWith([makeUser("usr_1", "sam@example.com")]);

  const sent = new NotificationService({
    config: smtpConfig(),
    transport: recordingTransport().transport,
    logger: null,
    deliveryLog: log,
  });
  await sent.notifyUserEvent(store, "usr_1", {
    type: "credit_added",
    data: { amountUsd: 5, note: "Private note" },
  });

  const failing = new NotificationService({
    config: smtpConfig(),
    transport: { async send() { throw new Error("mailbox full"); } },
    logger: null,
    deliveryLog: log,
  });
  await failing.notifyUserEvent(store, "usr_1", {
    type: "balance_low",
    data: { remainingCreditUsd: 1 },
  });

  const disabled = new NotificationService({
    config: smtpConfig({ enabled: false }),
    transport: recordingTransport().transport,
    logger: null,
    deliveryLog: log,
  });
  await disabled.notifyUserEvent(store, "usr_1", {
    type: "topup_succeeded",
    data: { amountUsd: 10 },
  });

  const entries = await log.list();
  assert.deepEqual(
    entries.map((entry) => [entry.type, entry.status]),
    [
      ["topup_succeeded", "skipped"],
      ["balance_low", "failed"],
      ["credit_added", "sent"],
    ],
  );
  assert.equal(entries[0].reason, "disabled");
  assert.equal(entries[0].userId, "usr_1");
  assert.equal(entries[1].error, "mailbox full");
  assert.equal(entries[2].to, "sam@example.com");
  assert.equal(entries[2].provider, "smtp");
  assert.equal(entries[2].messageId, "test-message-id");

  // Routing metadata only: the rendered subject and body never reach disk.
  const raw = await fs.readFile(log.path, "utf8");
  assert.ok(!raw.includes("Private note"));
  assert.ok(!raw.includes("amountUsd"));
  assert.ok(!raw.includes("<html"));
});

test("an invalid recipient is recorded as a skip, not a send", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "multivibe-email-log-"));
  const log = new NotificationDeliveryLog(path.join(directory, "notification-deliveries.jsonl"));
  const service = new NotificationService({
    config: smtpConfig(),
    transport: recordingTransport().transport,
    logger: null,
    deliveryLog: log,
  });

  const result = await service.sendNotification({
    to: "not-an-address",
    type: "test_email",
    data: {},
  });
  assert.equal(result.status, "skipped");
  const entries = await log.list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, "skipped");
  assert.equal(entries[0].reason, "missing_email");
  await fs.rm(directory, { recursive: true, force: true });
});

test("the weekly digest shows the carbon footprint and the provider comparison", () => {
  const base = {
    periodLabel: "Nov 22 – Nov 29",
    requests: 20,
    successRate: 100,
    activeDays: 3,
    tokensInput: 800_000,
    tokensOutput: 200_000,
    tokensTotal: 1_000_000,
    costUsd: 1,
    avgLatencyMs: 800,
  };
  const carbon = {
    co2Grams: 942,
    tokens: 3_000_000,
    coverageRatio: 0.5,
    comparison: { label: "OpenAI GPT-5.5 (US grid)", co2Grams: 1884, extraProfiles: 1 },
  };
  const english = renderNotification(
    { type: "weekly_digest", data: { ...base, carbon } },
    { recipientName: "Sam", appUrl: "https://dash.example.test" },
  );
  for (const value of ["Carbon footprint", "942 g CO₂e", "50% of your tokens ran on a hosted runtime", "Same tokens on OpenAI GPT-5.5 (US grid)", "1.88 kg CO₂e", "+100%", "+1 other provider"]) {
    assert.ok(english.html.includes(value), `HTML should include ${value}`);
    assert.ok(english.text.includes(value), `text should include ${value}`);
  }

  const french = renderNotification(
    { type: "weekly_digest", data: { ...base, carbon } },
    { recipientName: "Sam", appUrl: "https://dash.example.test", locale: "fr" },
  );
  for (const value of ["Empreinte carbone", "50 % de vos jetons ont tourné sur un runtime hébergé", "Les mêmes jetons chez OpenAI GPT-5.5 (US grid)", "+1 autre fournisseur"]) {
    assert.ok(french.text.includes(value), `FR text should include ${value}`);
  }

  const without = renderNotification(
    { type: "weekly_digest", data: base },
    { recipientName: "Sam", appUrl: "https://dash.example.test" },
  );
  assert.equal(without.text.includes("Carbon footprint"), false);
});
