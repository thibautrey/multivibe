import type { NotificationEvent } from "./types.js";
import {
  notificationCenter,
  notificationChannel,
  type InAppSeverity,
  type NotificationCenter,
} from "./center.js";

export type InAppCopy = {
  type: string;
  severity: InAppSeverity;
  title: string;
  message: string;
  /** Relative lifetime in milliseconds; absent means it stays until rotated. */
  ttlMs?: number;
};

function usd(value: number | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "your credit";
  return `$${value.toFixed(2)}`;
}

/**
 * Client-facing copy for the account events MultiVibe already emails.
 *
 * The same intent drives both channels, so a member who disabled email still
 * sees the warning in a connected client, and the wording never diverges.
 * Events that only make sense in an inbox (invites, onboarding tips, recaps,
 * delivery tests) return `null`.
 */
export function inAppCopy(event: NotificationEvent): InAppCopy | null {
  switch (event.type) {
    case "balance_low":
      return {
        type: "balance.low",
        severity: "warning",
        title: "Low balance",
        message: `Only ${usd(event.data.remainingCreditUsd)} left before requests stop.`,
        ttlMs: 7 * 24 * 60 * 60 * 1000,
      };
    case "topup_succeeded":
      return {
        type: "billing.topup",
        severity: "success",
        title: "Top-up received",
        message: `${usd(event.data.amountUsd)} was added to your wallet.`,
        ttlMs: 24 * 60 * 60 * 1000,
      };
    case "credit_added":
      return {
        type: "billing.credit",
        severity: "success",
        title: "Credit added",
        message: `${usd(event.data.amountUsd)} was added to your account.`,
        ttlMs: 24 * 60 * 60 * 1000,
      };
    case "spend_limit_reached":
      return {
        type: "billing.spend_limit",
        severity: "warning",
        title: "Spend limit reached",
        message: `You reached the ${usd(event.data.limitUsd)} limit.`,
        ttlMs: 7 * 24 * 60 * 60 * 1000,
      };
    default:
      return null;
  }
}

/**
 * A retried email clears the low-balance marker, which makes the store emit the
 * same crossing again; the identical in-app entry must not stack. This window
 * collapses those repeats while keeping two genuinely different warnings.
 *
 * The state belongs to the center it publishes to, so tests and separate
 * servers never share a suppression window.
 */
const DEDUPE_WINDOW_MS = 2 * 60 * 1000;
const recentByCenter = new WeakMap<NotificationCenter, Map<string, number>>();

/**
 * Publishes the client-facing twin of an account event.
 *
 * Called before email delivery so a member without a configured mailbox still
 * receives the warning in a connected client. Never throws.
 */
export function publishInApp(
  userId: string,
  event: NotificationEvent,
  options: { center?: NotificationCenter; now?: () => number } = {},
): void {
  const copy = inAppCopy(event);
  if (!copy) return;
  const center = options.center ?? notificationCenter;
  const now = options.now ?? Date.now;
  const time = now();
  const stamp = `${userId}:${copy.type}:${copy.message}`;
  const recent = recentByCenter.get(center) ?? new Map<string, number>();
  recentByCenter.set(center, recent);
  const last = recent.get(stamp);
  // A clock that went backwards must not suppress a warning indefinitely.
  if (last !== undefined && time >= last && time - last < DEDUPE_WINDOW_MS) return;
  if (recent.size > 1_000) {
    for (const [key, at] of recent) {
      if (time - at >= DEDUPE_WINDOW_MS) recent.delete(key);
    }
  }
  try {
    center.publish({
      channel: notificationChannel(userId),
      type: copy.type,
      severity: copy.severity,
      title: copy.title,
      message: copy.message,
      ...(copy.ttlMs ? { expiresAt: time + copy.ttlMs } : {}),
    });
    // Stamp only once the entry is actually in the center.
    recent.set(stamp, time);
  } catch {
    // A notification is a hint; it never fails the caller.
  }
}
