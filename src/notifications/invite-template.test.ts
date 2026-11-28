import assert from "node:assert/strict";
import test from "node:test";
import { renderNotification } from "./templates.js";

const APP = "https://dash.example.test";
const INVITE =
  "https://dash.example.test/?invite=abc123token";

test("an invitation email carries the token link, expiry and instance", () => {
  const rendered = renderNotification(
    {
      type: "member_invite",
      data: {
        inviteUrl: INVITE,
        expiresAt: Date.UTC(2026, 10, 5, 12, 0, 0),
        instanceName: "Acme gateway",
      },
    },
    { recipientName: "Sam", appUrl: APP },
  );

  assert.equal(rendered.subject, "You're invited to MultiVibe");
  assert.ok(rendered.html.includes("Hi Sam,"));
  assert.ok(rendered.html.includes("Accept invitation"));
  assert.ok(
    rendered.html.includes(
      "https://dash.example.test/?invite=abc123token",
    ),
  );
  assert.ok(rendered.html.includes("Nov 5, 2026"));
  assert.ok(rendered.html.includes("Acme gateway"));
  assert.ok(rendered.text.includes(`Accept invitation: ${INVITE}`));
});

test("without a display name the invite URL host identifies the instance", () => {
  const rendered = renderNotification(
    {
      type: "member_invite",
      data: { inviteUrl: INVITE },
    },
    { appUrl: APP },
  );
  assert.ok(rendered.html.includes("dash.example.test"));
  assert.ok(!rendered.html.includes("Invitation expires"));
});

test("an unsafe invitation link falls back to the dashboard origin", () => {
  const rendered = renderNotification(
    {
      type: "member_invite",
      data: { inviteUrl: "javascript:alert(1)" },
    },
    { appUrl: APP },
  );
  assert.ok(!rendered.html.includes("javascript:"));
  assert.ok(rendered.html.includes(APP));
});
