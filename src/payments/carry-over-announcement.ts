import type { NotificationService } from "../notifications/service.js";
import type { AccountStore } from "../store.js";
import type { User } from "../types.js";

/**
 * One-time campaign sent when the administrator turns the credit rollover on:
 * members learn that the credit they do not spend now follows them into the
 * next month. It is not a recurring digest, so it has no per-member schedule:
 * the settings transition is the trigger, and the announcement timestamp on the
 * payment settings keeps a second PATCH from sending it twice.
 */
export type CarryOverAnnouncementStore = Pick<AccountStore, "listUsers" | "findUser">;

export type CarryOverAnnouncementResult = {
  sent: string[];
  skipped: number;
  failed: string[];
};

export type CarryOverAnnouncementOptions = {
  store: CarryOverAnnouncementStore;
  notifications: NotificationService;
  /** Absolute instance URL used for the CTA, when the mail config has none. */
  appUrl?: string;
  logger?: { warn(message: string): void };
};

/**
 * Members are the audience: an administrator runs the instance, and a suspended
 * account cannot spend the credit the email describes.
 */
export function isCarryOverAnnouncementRecipient(user: User): boolean {
  return (
    user.role === "member" &&
    user.status === "active" &&
    typeof user.email === "string" &&
    user.email.trim().length > 0
  );
}

export async function announceCarryOver(
  options: CarryOverAnnouncementOptions,
): Promise<CarryOverAnnouncementResult> {
  const users = await options.store.listUsers();
  const recipients = users.filter(isCarryOverAnnouncementRecipient);
  const result: CarryOverAnnouncementResult = { sent: [], skipped: 0, failed: [] };

  for (const user of recipients) {
    const subscribed = user.plan?.mode === "subscription";
    const planName = subscribed ? user.plan?.name?.trim() : undefined;
    const monthlyCredit =
      typeof user.quota.creditUsd === "number" && user.quota.creditUsd > 0
        ? user.quota.creditUsd
        : undefined;
    try {
      const outcome = await options.notifications.notifyUserEvent(options.store, user.id, {
        type: "billing_carry_over_enabled",
        data: {
          ...(options.appUrl ? { ctaUrl: `${options.appUrl.replace(/\/+$/, "")}/billing` } : {}),
          ...(planName ? { planName } : {}),
          ...(monthlyCredit !== undefined ? { monthlyCreditUsd: monthlyCredit } : {}),
        },
      });
      if (outcome.status === "sent") result.sent.push(user.id);
      else if (outcome.status === "failed") result.failed.push(user.id);
      else result.skipped += 1;
    } catch (error) {
      options.logger?.warn(
        `carry-over announcement: ${user.id} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      result.failed.push(user.id);
    }
  }
  return result;
}
