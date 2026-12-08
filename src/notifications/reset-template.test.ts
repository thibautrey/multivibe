import assert from "node:assert/strict";
import test from "node:test";
import { renderNotification } from "./templates.js";

const APP = "https://dash.example.test";
const RESET = "https://dash.example.test/?reset=abc123token";

test("a recovery email carries the token link, expiry and instance", () => {
  const rendered = renderNotification(
    {
      type: "password_reset",
      data: {
        resetUrl: RESET,
        expiresAt: Date.UTC(2026, 10, 5, 12, 0, 0),
        instanceName: "Acme gateway",
      },
    },
    { recipientName: "Sam", appUrl: APP },
  );

  assert.equal(rendered.subject, "Reset your MultiVibe password");
  assert.ok(rendered.html.includes("Hi Sam,"));
  assert.ok(rendered.html.includes("Choose a new password"));
  assert.ok(rendered.html.includes(RESET));
  assert.ok(rendered.html.includes("Nov 5, 2026"));
  assert.ok(rendered.html.includes("Acme gateway"));
  assert.ok(rendered.html.includes("single-use and expires after one hour"));
  assert.ok(rendered.text.includes(`Choose a new password: ${RESET}`));
});

test("without a display name the reset URL host identifies the instance", () => {
  const rendered = renderNotification(
    {
      type: "password_reset",
      data: { resetUrl: RESET },
    },
    { appUrl: APP },
  );
  assert.ok(rendered.html.includes("dash.example.test"));
  assert.ok(!rendered.html.includes("Reset link expires"));
});

test("an unsafe recovery link falls back to the dashboard origin", () => {
  const rendered = renderNotification(
    {
      type: "password_reset",
      data: { resetUrl: "javascript:alert(1)" },
    },
    { appUrl: APP },
  );
  assert.ok(!rendered.html.includes("javascript:"));
  assert.ok(rendered.html.includes(APP));
});
