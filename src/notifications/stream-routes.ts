import express from "express";
import crypto from "node:crypto";
import type { AccountStore } from "../store.js";
import {
  resolveQuotaIdentity,
  type ConfiguredQuotaKey,
} from "../quota-surface-routes.js";
import {
  notificationCenter as defaultCenter,
  notificationChannel,
  type InAppNotification,
  type NotificationCenter,
} from "./center.js";

export type NotificationStreamOptions = {
  store: Pick<AccountStore, "getCachedAccounts" | "getCachedProxyApiKeys" | "getCachedUsers">;
  configuredKeys?: ConfiguredQuotaKey[];
  adminToken?: string;
  center?: NotificationCenter;
  /** Keep-alive comment interval; 0 disables heartbeats (tests). */
  heartbeatMs?: number;
  /**
   * Longest lifetime of one stream. The client reconnects and re-authenticates,
   * which bounds how long a revoked or expired key keeps receiving events.
   */
  maxConnectionMs?: number;
  /** Concurrent streams one channel may hold open; 0 disables the cap. */
  maxStreamsPerChannel?: number;
  now?: () => number;
};

function tokenFromRequest(req: express.Request): string | undefined {
  const direct = req.header("x-api-key");
  if (direct) return direct;
  const authorization = req.header("authorization");
  if (!authorization) return undefined;
  return authorization.match(/^Bearer\s+(.+)$/i)?.[1];
}

function unauthorized(res: express.Response): void {
  res
    .status(401)
    .set("www-authenticate", 'Bearer realm="multivibe"')
    .json({ error: { message: "A MultiVibe proxy API key is required.", type: "authentication_error" } });
}

function frame(event: string, data: unknown, id?: string): string {
  return `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Notifications for connected clients.
 *
 * This surface is deliberately independent of the inference protocol: a
 * provider cannot push a message through a chat completion, and a client that
 * only speaks OpenAI has no place to display one. A client that wants them
 * opens this stream with the same API key it already uses.
 */
export function createNotificationStreamRouter(
  options: NotificationStreamOptions,
): express.Router {
  const router = express.Router();
  const center = options.center ?? defaultCenter;
  const heartbeatMs = Math.max(0, options.heartbeatMs ?? 25_000);
  const maxConnectionMs = Math.max(0, options.maxConnectionMs ?? 30 * 60 * 1000);
  const maxStreamsPerChannel = Math.max(0, options.maxStreamsPerChannel ?? 8);
  const active = new Map<string, number>();

  const channelFor = (req: express.Request): string | null => {
    const identity = resolveQuotaIdentity(options.store, options, tokenFromRequest(req));
    if (!identity) return null;
    return notificationChannel(identity.kind === "member" ? identity.userId : undefined);
  };

  router.get("/v1/notifications", (req, res) => {
    const channel = channelFor(req);
    if (!channel) return unauthorized(res);
    res.setHeader("cache-control", "no-store");
    res.json({ object: "list", data: center.list(channel) });
  });

  router.get("/v1/notifications/stream", (req, res) => {
    const channel = channelFor(req);
    if (!channel) return unauthorized(res);
    const open = active.get(channel) ?? 0;
    if (maxStreamsPerChannel > 0 && open >= maxStreamsPerChannel) {
      res.setHeader("cache-control", "no-store");
      return res.status(429).json({
        error: { message: "Too many open notification streams for this account.", type: "rate_limit_error" },
      });
    }
    active.set(channel, open + 1);

    res.status(200);
    res.setHeader("content-type", "text/event-stream; charset=utf-8");
    res.setHeader("cache-control", "no-store, no-transform");
    res.setHeader("connection", "keep-alive");
    res.setHeader("x-accel-buffering", "no");
    res.flushHeaders();
    res.socket?.setNoDelay(true);

    // `retry` asks the client to reconnect after five seconds; the snapshot is
    // what makes reconnection lossless without persisting per-client cursors.
    res.write(`retry: 5000\n\n`);
    res.write(
      frame("snapshot", {
        channel,
        notifications: center.list(channel),
        observedAt: new Date((options.now ?? Date.now)()).toISOString(),
      }),
    );

    const unsubscribe = center.subscribe(channel, (notification: InAppNotification) => {
      if (res.writableEnded) return;
      res.write(frame("notification", notification, notification.id));
    });

    let lifetime: NodeJS.Timeout | undefined;
    if (maxConnectionMs > 0) {
      lifetime = setTimeout(() => {
        // A clean end makes the client reconnect with `retry`, re-reading its
        // credential and the current notification snapshot.
        if (!res.writableEnded) res.end();
      }, maxConnectionMs);
      lifetime.unref?.();
    }

    let heartbeat: NodeJS.Timeout | undefined;
    if (heartbeatMs > 0) {
      heartbeat = setInterval(() => {
        if (res.writableEnded) return;
        // A failed write means the peer is gone; `close` handles cleanup, but
        // clearing here also avoids a timer on a half-closed socket.
        if (!res.write(`: ping ${crypto.randomUUID()}\n\n`)) res.end();
      }, heartbeatMs);
      heartbeat.unref?.();
    }

    let cleaned = false;
    const cleanup = () => {
      // `close` fires on both the request and the response; the counter must be
      // released exactly once.
      if (cleaned) return;
      cleaned = true;
      unsubscribe();
      const remaining = (active.get(channel) ?? 1) - 1;
      if (remaining > 0) active.set(channel, remaining);
      else active.delete(channel);
      if (heartbeat) clearInterval(heartbeat);
      if (lifetime) clearTimeout(lifetime);
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
  });

  return router;
}
