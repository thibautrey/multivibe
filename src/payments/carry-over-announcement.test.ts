import assert from "node:assert/strict";
import test from "node:test";
import type { NotificationService } from "../notifications/service.js";
import type { User } from "../types.js";
import { announceCarryOver, isCarryOverAnnouncementRecipient } from "./carry-over-announcement.js";

const NOW = 1_760_000_000_000;

function member(id: string, overrides: Partial<User> = {}): User {
  return {
    id,
    email: `${id}@example.test`,
    role: "member",
    status: "active",
    quota: { period: "month", creditUsd: 10 },
    usage: { periodStart: new Date(NOW).toISOString().slice(0, 8) + "01T00:00:00.000Z", requests: 0, tokens: 0, costUsd: 0 },
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

test("the rollover announcement targets active members with an address", () => {
  assert.equal(isCarryOverAnnouncementRecipient(member("usr_1")), true);
  assert.equal(
    isCarryOverAnnouncementRecipient(member("usr_2", { status: "suspended" })),
    false,
  );
  assert.equal(isCarryOverAnnouncementRecipient(member("usr_3", { role: "admin" })), false);
  assert.equal(isCarryOverAnnouncementRecipient(member("usr_4", { email: "  " })), false);
});

test("the announcement sends one personalised email per member", async () => {
  const users = [
    member("usr_1", {
      plan: { mode: "subscription", name: "Pro", windows: [] },
    }),
    member("usr_2", { status: "suspended" }),
    member("usr_3", { role: "admin" }),
    member("usr_4", { quota: { period: "month" } }),
  ];
  const sent: Array<{ userId: string; data: Record<string, unknown> }> = [];
  const notifications = {
    notifyUserEvent: async (_store: unknown, userId: string, event: { data: Record<string, unknown> }) => {
      sent.push({ userId, data: event.data });
      return { status: "sent", type: "billing_carry_over_enabled", to: `${userId}@example.test` };
    },
  } as unknown as NotificationService;

  const result = await announceCarryOver({
    store: {
      listUsers: async () => users,
      findUser: async (id: string) => users.find((user) => user.id === id) ?? null,
    } as never,
    notifications,
    appUrl: "https://app.example.test/",
  });

  assert.deepEqual(result.sent.sort(), ["usr_1", "usr_4"]);
  assert.equal(result.failed.length, 0);
  assert.equal(result.skipped, 0);
  const subscriber = sent.find((entry) => entry.userId === "usr_1")?.data;
  assert.equal(subscriber?.planName, "Pro");
  assert.equal(subscriber?.monthlyCreditUsd, 10);
  assert.equal(subscriber?.ctaUrl, "https://app.example.test/billing");
  // A member without an allowance gets no zero-valued detail row.
  const plain = sent.find((entry) => entry.userId === "usr_4")?.data;
  assert.equal(plain?.monthlyCreditUsd, undefined);
  assert.equal(plain?.planName, undefined);
});

test("a skipped mailbox is counted, not treated as a failure", async () => {
  const users = [member("usr_1"), member("usr_2")];
  let call = 0;
  const notifications = {
    notifyUserEvent: async () => {
      call += 1;
      return call === 1
        ? { status: "skipped", type: "billing_carry_over_enabled", reason: "disabled" }
        : { status: "failed", type: "billing_carry_over_enabled", error: "smtp down" };
    },
  } as unknown as NotificationService;

  const result = await announceCarryOver({
    store: {
      listUsers: async () => users,
      findUser: async () => null,
    } as never,
    notifications,
  });

  assert.equal(result.skipped, 1);
  assert.deepEqual(result.failed, ["usr_2"]);
});
