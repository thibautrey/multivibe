import crypto from "node:crypto";

/**
 * In-process notifications a connected client can stream.
 *
 * The store is a bounded per-channel ring, not a queue: a notification is a
 * short-lived hint ("your balance is low"), and a client that was offline only
 * needs the current state. Nothing here is persisted, so a restart drops the
 * history while every derived fact (balance, quota) stays authoritative on the
 * server and is re-readable through the quota surface.
 */

export type InAppSeverity = "info" | "success" | "warning" | "error";

export type InAppNotification = {
  id: string;
  type: string;
  severity: InAppSeverity;
  title: string;
  message: string;
  createdAt: number;
  /** Absolute expiry, when the notification stops being relevant. */
  expiresAt?: number;
  /** Free-form client data; never credentials. */
  data?: Record<string, unknown>;
};

export type PublishNotificationInput = Omit<
  InAppNotification,
  "id" | "createdAt"
> & {
  /** Member id, or `pool` for a key that reads the shared administrator pool. */
  channel: string;
  createdAt?: number;
};

export type NotificationListener = (notification: InAppNotification) => void;

const DEFAULT_MAX_PER_CHANNEL = 50;

/**
 * Service announcements (maintenance, new models, renewals) live in one shared
 * channel and are merged into every other channel's view, so a member receives
 * them once instead of copying them per member.
 */
export const BROADCAST_CHANNEL = "broadcast";

export class NotificationCenter {
  private readonly channels = new Map<string, InAppNotification[]>();
  private readonly listeners = new Map<string, Set<NotificationListener>>();
  private readonly now: () => number;
  private readonly maxPerChannel: number;
  private readonly idFactory: () => string;
  private publishes = 0;

  constructor(
    options: {
      now?: () => number;
      maxPerChannel?: number;
      idFactory?: () => string;
    } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.maxPerChannel = Math.max(1, options.maxPerChannel ?? DEFAULT_MAX_PER_CHANNEL);
    this.idFactory = options.idFactory ?? (() => crypto.randomUUID());
  }

  publish(input: PublishNotificationInput): InAppNotification {
    const notification: InAppNotification = {
      id: this.idFactory(),
      type: input.type,
      severity: input.severity,
      title: input.title,
      message: input.message,
      createdAt: input.createdAt ?? this.now(),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      ...(input.data ? { data: input.data } : {}),
    };
    const current = this.channels.get(input.channel) ?? [];
    current.push(notification);
    if (current.length > this.maxPerChannel) {
      current.splice(0, current.length - this.maxPerChannel);
    }
    this.channels.set(input.channel, current);
    this.publishes += 1;
    if (this.publishes % 100 === 0) this.sweep();
    const targets =
      input.channel === BROADCAST_CHANNEL
        ? [...this.listeners.values()]
        : [this.listeners.get(input.channel) ?? new Set<NotificationListener>()];
    for (const listeners of targets) {
      for (const listener of listeners) {
        try {
          listener(notification);
        } catch {
          // A broken subscriber must not fail the notification.
        }
      }
    }
    return notification;
  }

  /** Newest first, expired entries excluded, service announcements merged in. */
  list(channel: string, limit = this.maxPerChannel): InAppNotification[] {
    const now = this.now();
    const shared = channel === BROADCAST_CHANNEL ? [] : (this.channels.get(BROADCAST_CHANNEL) ?? []);
    const entries = [...shared, ...(this.channels.get(channel) ?? [])]
      .filter((entry) => entry.expiresAt === undefined || entry.expiresAt > now)
      .sort((left, right) => left.createdAt - right.createdAt);
    const max = Math.max(1, Math.min(Math.floor(limit) || this.maxPerChannel, this.maxPerChannel));
    return entries.slice(-max).reverse().map((entry) => ({ ...entry }));
  }

  subscribe(channel: string, listener: NotificationListener): () => void {
    const current = this.listeners.get(channel) ?? new Set<NotificationListener>();
    current.add(listener);
    this.listeners.set(channel, current);
    return () => {
      const listeners = this.listeners.get(channel);
      if (!listeners) return;
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(channel);
    };
  }

  /** Drops one channel's history; used when a member is deleted. */
  clear(channel: string): void {
    this.channels.delete(channel);
  }

  /**
   * Drops channels whose newest entry is older than `maxAgeMs`. Called
   * opportunistically while publishing, so the per-member rings of members who
   * were notified once do not accumulate forever.
   */
  sweep(maxAgeMs = 30 * 24 * 60 * 60 * 1000): number {
    const cutoff = this.now() - maxAgeMs;
    let removed = 0;
    for (const [channel, entries] of this.channels) {
      const newest = entries[entries.length - 1];
      if (newest && newest.createdAt >= cutoff) continue;
      this.channels.delete(channel);
      removed += 1;
    }
    return removed;
  }

  get channelCount(): number {
    return this.channels.size;
  }
}

/**
 * Process-wide center. The control plane is one Node process, so every client
 * and every producer share the same instance without a broker.
 */
export const notificationCenter = new NotificationCenter();

/** Channel key for a resolved key identity. */
export function notificationChannel(userId: string | undefined): string {
  return userId ?? "pool";
}
