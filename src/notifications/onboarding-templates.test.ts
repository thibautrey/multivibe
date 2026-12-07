import assert from "node:assert/strict";
import test from "node:test";
import { renderNotification } from "./templates.js";
import type { NotificationEvent } from "./types.js";

const APP = "https://dash.example.test";
const UNSUBSCRIBE =
  "https://dash.example.test/unsubscribe/onboarding?token=abc123";

test("an onboarding email carries its dashboard CTA and an unsubscribe link", () => {
  const rendered = renderNotification(
    {
      type: "onboarding_connect_provider",
      data: {
        ctaUrl: "https://dash.example.test/?tab=accounts&setup=provider",
        unsubscribeUrl: UNSUBSCRIBE,
      },
    },
    { recipientName: "Sam", appUrl: APP },
  );

  assert.equal(rendered.subject, "One place for all your AI accounts");
  assert.ok(rendered.html.includes("Hi Sam,"));
  assert.ok(rendered.html.includes("OpenAI"));
  assert.ok(rendered.html.includes("Anthropic"));
  assert.ok(rendered.html.includes("GitHub Copilot"));
  assert.ok(rendered.html.includes("https://dash.example.test/?tab=accounts&amp;setup=provider"));
  assert.ok(rendered.html.includes(UNSUBSCRIBE));
  assert.ok(rendered.html.includes("Unsubscribe from product tips"));
  assert.ok(rendered.text.includes("Add your provider accounts: https://dash.example.test/?tab=accounts&setup=provider"));
  assert.ok(rendered.text.includes(`Unsubscribe from product tips: ${UNSUBSCRIBE}`));
});

test("unsafe links fall back to the dashboard path and drop the footer link", () => {
  const rendered = renderNotification(
    {
      type: "onboarding_create_api_key",
      data: {
        ctaUrl: "javascript:alert(1)",
        unsubscribeUrl: "javascript:alert(2)",
      },
    },
    { appUrl: APP },
  );
  assert.ok(rendered.html.includes("https://dash.example.test/?tab=api-keys"));
  assert.ok(!rendered.html.includes("javascript:"));
  assert.ok(!rendered.html.includes("Unsubscribe from product tips"));
  assert.ok(rendered.text.includes("Create an API key: https://dash.example.test/?tab=api-keys"));
});

test("every onboarding step renders a distinct subject and a dashboard link", () => {
  const cases: Array<{
    event: NotificationEvent;
    subject: string;
    path: string;
  }> = [
    {
      event: { type: "onboarding_connect_provider", data: {} },
      subject: "One place for all your AI accounts",
      path: "/?tab=accounts&setup=provider",
    },
    {
      event: { type: "onboarding_create_api_key", data: {} },
      subject: "Create your first MultiVibe API key",
      path: "/?tab=api-keys",
    },
    {
      event: { type: "onboarding_first_request", data: {} },
      subject: "Make your first request through MultiVibe",
      path: "/?tab=docs",
    },
    {
      event: { type: "onboarding_explore_features", data: {} },
      subject: "Get more out of MultiVibe",
      path: "/?tab=tracing",
    },
  ];

  for (const { event, subject, path } of cases) {
    const rendered = renderNotification(event, { appUrl: APP });
    assert.equal(rendered.subject, subject);
    assert.ok(
      rendered.html.includes(`${APP}${path.replaceAll("&", "&amp;")}`),
      event.type,
    );
    assert.ok(rendered.text.includes(`${APP}${path}`), event.type);
  }
});
