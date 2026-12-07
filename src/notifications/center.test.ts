import assert from "node:assert/strict";
import test from "node:test";
import { notificationCenter, NotificationCenter, notificationChannel } from "./center.js";
import { inAppCopy, publishInApp } from "./in-app.js";
import type { NotificationEvent } from "./types.js";

const NOW = new Date("2026-12-07T10:00:00.000Z").getTime();

test("center keeps a bounded newest-first history per channel", () => {
  let clock = NOW;
  let counter = 0;
  const center = new NotificationCenter({
    now: () => clock,
    maxPerChannel: 3,
    idFactory: () => `id-${++counter}`,
  });
  for (const value of ["one", "two", "three", "four"]) {
    clock += 1;
    center.publish({ channel: "usr_member", type: "test", severity: "info", title: "T", message: value });
  }
  assert.deepEqual(center.list("usr_member").map((entry) => entry.message), ["four", "three", "two"]);
  assert.deepEqual(center.list("usr_member", 1).map((entry) => entry.message), ["four"]);
  assert.deepEqual(center.list("usr_other"), []);
  assert.equal(center.channelCount, 1);
});

test("expired notifications are neither listed nor delivered", () => {
  let clock = NOW;
  const center = new NotificationCenter({ now: () => clock });
  center.publish({
    channel: "pool",
    type: "test",
    severity: "warning",
    title: "T",
    message: "short lived",
    expiresAt: NOW + 1000,
  });
  assert.equal(center.list("pool").length, 1);
  clock += 2000;
  assert.equal(center.list("pool").length, 0);
});

test("subscribers receive live notifications and stop after unsubscribe", () => {
  const center = new NotificationCenter({ now: () => NOW });
  const seen: string[] = [];
  const unsubscribe = center.subscribe("usr_member", (notification) => {
    seen.push(notification.message);
  });
  center.publish({ channel: "usr_member", type: "t", severity: "info", title: "T", message: "one" });
  center.publish({ channel: "usr_other", type: "t", severity: "info", title: "T", message: "ignored" });
  unsubscribe();
  center.publish({ channel: "usr_member", type: "t", severity: "info", title: "T", message: "two" });
  assert.deepEqual(seen, ["one"]);
});

test("account events map to client copy only when they make sense in a client", () => {
  const low = inAppCopy({
    type: "balance_low",
    data: { remainingCreditUsd: 1.5, thresholdUsd: 5 },
  });
  assert.equal(low?.severity, "warning");
  assert.equal(low?.message, "Only $1.50 left before requests stop.");

  const credit = inAppCopy({
    type: "credit_added",
    data: { amountUsd: 20 },
  });
  assert.equal(credit?.type, "billing.credit");
  assert.equal(credit?.message, "$20.00 was added to your account.");

  assert.equal(
    inAppCopy({
      type: "test_email",
      data: {},
    } as NotificationEvent),
    null,
  );
});

test("publishInApp mirrors an event into the member channel and never throws", () => {
  const center = new NotificationCenter({ now: () => NOW, idFactory: () => "id" });
  const event: NotificationEvent = {
    type: "spend_limit_reached",
    data: { limitUsd: 50 },
  };
  publishInApp("usr_member", event, { center, now: () => NOW });
  const [notification] = center.list("usr_member");
  assert.equal(notification?.type, "billing.spend_limit");
  assert.equal(notification?.createdAt, NOW);
  assert.equal(notificationChannel(undefined), "pool");
  // The shared center is untouched by the injected one.
  assert.equal(notificationCenter.list("usr_member").length, 0);
});

test("service announcements reach every subscriber and every channel view", () => {
  const center = new NotificationCenter({ now: () => NOW, idFactory: () => "announcement" });
  const member: string[] = [];
  const pool: string[] = [];
  const stopMember = center.subscribe("usr_member", (notification) => member.push(notification.title));
  const stopPool = center.subscribe("pool", (notification) => pool.push(notification.title));
  center.publish({
    channel: "broadcast",
    type: "service.announcement",
    severity: "info",
    title: "New model",
    message: "A new model is available on your plan.",
  });
  center.publish({ channel: "usr_member", type: "test", severity: "info", title: "Own", message: "own" });
  stopMember();
  stopPool();
  assert.deepEqual(member, ["New model", "Own"]);
  assert.deepEqual(pool, ["New model"]);
  assert.deepEqual(center.list("usr_other").map((entry) => entry.title), ["New model"]);
  // The announcement is stored once, not per member.
  assert.equal(center.channelCount, 2);
});

test("a sweep drops channels that have been silent for a month", () => {
  let clock = NOW;
  const center = new NotificationCenter({ now: () => clock });
  center.publish({ channel: "usr_old", type: "t", severity: "info", title: "T", message: "old" });
  center.publish({ channel: "usr_new", type: "t", severity: "info", title: "T", message: "new" });
  clock += 31 * 24 * 60 * 60 * 1000;
  center.publish({ channel: "usr_new", type: "t", severity: "info", title: "T", message: "fresh" });
  assert.equal(center.sweep(30 * 24 * 60 * 60 * 1000), 1);
  assert.equal(center.channelCount, 1);
  assert.deepEqual(center.list("usr_old"), []);
});

test("a repeated in-app entry from a retried email does not stack", () => {
  const center = new NotificationCenter({ now: () => NOW, idFactory: (() => {
    let index = 0;
    return () => `retry-${++index}`;
  })() });
  const event: NotificationEvent = {
    type: "balance_low",
    data: { remainingCreditUsd: 2, thresholdUsd: 5 },
  };
  publishInApp("usr_retry", event, { center, now: () => NOW });
  publishInApp("usr_retry", event, { center, now: () => NOW + 60_000 });
  assert.equal(center.list("usr_retry").length, 1);

  // A different amount is a different warning and is kept.
  publishInApp(
    "usr_retry",
    { type: "balance_low", data: { remainingCreditUsd: 1, thresholdUsd: 5 } },
    { center, now: () => NOW + 90_000 },
  );
  assert.equal(center.list("usr_retry").length, 2);

  // Outside the window the same message is delivered again.
  publishInApp("usr_retry", event, { center, now: () => NOW + 3 * 60_000 });
  assert.equal(center.list("usr_retry").length, 3);
});

test("the duplicate window belongs to one center, not to the process", () => {
  const event: NotificationEvent = {
    type: "balance_low",
    data: { remainingCreditUsd: 3, thresholdUsd: 5 },
  };
  const first = new NotificationCenter({ now: () => NOW });
  const second = new NotificationCenter({ now: () => NOW });
  publishInApp("usr_shared", event, { center: first, now: () => NOW });
  publishInApp("usr_shared", event, { center: second, now: () => NOW });
  assert.equal(first.list("usr_shared").length, 1);
  assert.equal(second.list("usr_shared").length, 1);
});
