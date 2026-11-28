import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_SUBSCRIPTION_PLANS,
  parseSubscriptionPlans,
  subscriptionPlanToUserPlan,
  subscriptionPlanWindows,
} from "./subscription-plans.js";
import { quotaState, rollUserWindows } from "./users.js";
import type { User } from "./types.js";

const NOW = 1_760_000_000_000;

test("plans keep the caps of each window and drop empty windows", () => {
  const plans = parseSubscriptionPlans([
    {
      id: "pro",
      name: "Pro",
      priceUsd: 19.999,
      fiveHour: { creditUsd: 2.5, maxRequests: 40 },
      week: { maxTokens: 500_000, maxRequests: "" },
    },
    {
      id: "basic",
      name: "Basic",
      fiveHour: {},
      week: { creditUsd: 0 },
      enabled: false,
    },
  ]);
  assert.ok(plans);
  assert.equal(plans.length, 2);
  assert.equal(plans[0].priceUsd, 20);
  assert.deepEqual(plans[0].fiveHour, { creditUsd: 2.5, maxRequests: 40 });
  assert.deepEqual(plans[0].week, { maxTokens: 500_000 });
  assert.equal(plans[1].fiveHour, undefined);
  assert.deepEqual(plans[1].week, { creditUsd: 0 });
  assert.equal(plans[1].enabled, false);
});

test("malformed plans reject the whole list", () => {
  const invalid = [
    "not an array",
    [{ name: "No id" }],
    [{ id: "bad id", name: "Spaces" }],
    [{ id: "dup", name: "One" }, { id: "dup", name: "Two" }],
    [{ id: "no-name", name: "  " }],
    [{ id: "bad-price", name: "Bad", priceUsd: -1 }],
    [{ id: "bad-cap", name: "Bad", fiveHour: { maxRequests: 0 } }],
    [{ id: "bad-credit", name: "Bad", week: { creditUsd: -2 } }],
    Array.from({ length: MAX_SUBSCRIPTION_PLANS + 1 }, (_, index) => ({
      id: `plan_${index}`,
      name: `Plan ${index}`,
    })),
  ];
  for (const value of invalid) {
    assert.equal(parseSubscriptionPlans(value), null);
  }
});

test("a plan becomes rolling 5h and weekly windows on the member", () => {
  const plan = parseSubscriptionPlans([
    {
      id: "pro",
      name: "Pro",
      priceUsd: 19,
      fiveHour: { maxRequests: 10, creditUsd: 1 },
      week: { maxRequests: 100 },
    },
  ])?.[0];
  assert.ok(plan);

  const windows = subscriptionPlanWindows(plan);
  assert.deepEqual(
    windows.map((window) => [window.id, window.period]),
    [
      ["5h", "5h"],
      ["week", "week"],
    ],
  );
  assert.equal(windows[0].maxRequests, 10);

  const userPlan = subscriptionPlanToUserPlan(plan);
  assert.equal(userPlan.mode, "subscription");
  assert.equal(userPlan.name, "Pro");
  assert.equal(userPlan.priceUsd, 19);
});

test("the existing quota engine resets the plan windows automatically", () => {
  const plan = parseSubscriptionPlans([
    {
      id: "pro",
      name: "Pro",
      fiveHour: { maxRequests: 2 },
      week: { maxRequests: 5 },
    },
  ])?.[0];
  assert.ok(plan);

  const user: User = {
    id: "usr_plan",
    email: "member@example.com",
    role: "member",
    status: "active",
    quota: { period: "month" },
    usage: { requests: 0, tokens: 0, costUsd: 0 },
    plan: subscriptionPlanToUserPlan(plan),
    windowUsage: {
      "5h": { startedAt: NOW - 60_000, requests: 2, tokens: 0, costUsd: 0 },
      week: { startedAt: NOW - 60_000, requests: 2, tokens: 0, costUsd: 0 },
    },
    createdAt: NOW,
    updatedAt: NOW,
  };

  const blocked = quotaState(user, new Date(NOW));
  assert.equal(blocked.blocked, true);
  assert.deepEqual(blocked.blockedWindows, ["5h"]);

  // Six hours later the short window has reopened; the week counter survives.
  const sixHoursLater = new Date(NOW + 6 * 60 * 60 * 1000);
  const reopened = quotaState(user, sixHoursLater);
  assert.equal(reopened.blocked, false);
  assert.equal(reopened.windows[0]?.usage.requests, 0);
  assert.equal(reopened.windows[1]?.usage.requests, 2);

  rollUserWindows(user, sixHoursLater);
  assert.equal(user.windowUsage?.["5h"]?.requests, 0);

  // A full week after the weekly window started, it also reopens.
  const weekLater = new Date(NOW + 7 * 24 * 60 * 60 * 1000 + 60_000);
  assert.equal(rollUserWindows(user, weekLater), true);
  assert.equal(user.windowUsage?.week?.requests, 0);
});
