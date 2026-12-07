import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import type { StoredProxyApiKey, User } from "../types.js";
import { NotificationCenter } from "./center.js";
import { createNotificationStreamRouter } from "./stream-routes.js";

const NOW = new Date("2026-12-07T10:00:00.000Z").getTime();

function user(id: string): User {
  return {
    id,
    email: `${id}@example.com`,
    role: "member",
    status: "active",
    createdAt: NOW,
    updatedAt: NOW,
  } as User;
}

function key(id: string, value: string, ownerId?: string): StoredProxyApiKey {
  return {
    id,
    application: id,
    key: value,
    createdAt: NOW,
    ...(ownerId ? { ownerId } : {}),
  };
}

function store() {
  const keys = [key("member", "member-key", "usr_member"), key("pocessor", "pool-key")];
  return {
    getCachedAccounts: () => [],
    getCachedUsers: () => [user("usr_member")],
    getCachedProxyApiKeys: () => keys,
  };
}

async function withServer<T>(
  center: NotificationCenter,
  run: (base: string) => Promise<T>,
  extra: { maxConnectionMs?: number; maxStreamsPerChannel?: number } = {},
): Promise<T> {
  const app = express();
  app.use(
    createNotificationStreamRouter({ store: store(), center, heartbeatMs: 0, ...extra }),
  );
  const server = app.listen(0);
  await once(server, "listening");
  try {
    return await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.close();
  }
}

test("notification routes require a known key", async () => {
  const center = new NotificationCenter();
  await withServer(center, async (base) => {
    const missing = await fetch(`${base}/v1/notifications`);
    assert.equal(missing.status, 401);
    assert.match(missing.headers.get("www-authenticate") ?? "", /Bearer/u);
    const unknown = await fetch(`${base}/v1/notifications`, {
      headers: { authorization: "Bearer nope" },
    });
    assert.equal(unknown.status, 401);
  });
});

test("member keys only read their own notifications", async () => {
  const center = new NotificationCenter({ now: () => NOW, idFactory: () => "id" });
  center.publish({ channel: "usr_member", type: "a", severity: "info", title: "Mine", message: "mine" });
  center.publish({ channel: "pool", type: "b", severity: "info", title: "Pool", message: "pool" });
  await withServer(center, async (base) => {
    const member = await fetch(`${base}/v1/notifications`, {
      headers: { authorization: "Bearer member-key" },
    });
    assert.equal(member.status, 200);
    const body = (await member.json()) as any;
    assert.equal(body.object, "list");
    assert.deepEqual(body.data.map((entry: any) => entry.message), ["mine"]);

    const pool = await fetch(`${base}/v1/notifications`, {
      headers: { "x-api-key": "pool-key" },
    });
    assert.deepEqual(((await pool.json()) as any).data.map((entry: any) => entry.message), ["pool"]);
  });
});

test("the stream sends a snapshot then live notifications", async () => {
  const center = new NotificationCenter({ now: () => NOW, idFactory: (() => {
    let index = 0;
    return () => `id-${++index}`;
  })() });
  center.publish({ channel: "usr_member", type: "a", severity: "info", title: "Old", message: "old" });
  await withServer(center, async (base) => {
    const controller = new AbortController();
    const response = await fetch(`${base}/v1/notifications/stream`, {
      headers: { authorization: "Bearer member-key", accept: "text/event-stream" },
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/u);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const read = async (needle: string) => {
      const deadline = Date.now() + 3_000;
      while (!text.includes(needle) && Date.now() < deadline) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
      assert.ok(text.includes(needle), `expected ${needle} in ${text}`);
    };
    await read("event: snapshot");
    assert.match(text, /"message":"old"/u);

    center.publish({ channel: "usr_member", type: "b", severity: "warning", title: "New", message: "new" });
    await read("event: notification");
    assert.match(text, /"message":"new"/u);
    assert.match(text, /id: id-2/u);

    controller.abort();
    await reader.cancel().catch(() => undefined);
  });
});

test("a stream ends after its lifetime so a revoked key stops receiving", async () => {
  const center = new NotificationCenter();
  await withServer(
    center,
    async (base) => {
      const response = await fetch(`${base}/v1/notifications/stream`, {
        headers: { authorization: "Bearer member-key" },
      });
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      const started = Date.now();
      let ended = false;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) {
          ended = true;
          break;
        }
        if (Date.now() - started > 3_000) break;
      }
      assert.equal(ended, true, "the server closed the stream at its lifetime");
      assert.ok(Date.now() - started < 3_000);
      await reader.cancel().catch(() => undefined);
    },
    { maxConnectionMs: 200 },
  );
});

test("one account cannot open unbounded streams", async () => {
  const center = new NotificationCenter();
  await withServer(
    center,
    async (base) => {
      const controller = new AbortController();
      const first = await fetch(`${base}/v1/notifications/stream`, {
        headers: { authorization: "Bearer member-key" },
        signal: controller.signal,
      });
      assert.equal(first.status, 200);
      const second = await fetch(`${base}/v1/notifications/stream`, {
        headers: { authorization: "Bearer member-key" },
      });
      assert.equal(second.status, 429);
      // Another account keeps its own budget.
      const other = await fetch(`${base}/v1/notifications/stream`, {
        headers: { authorization: "Bearer pool-key" },
      });
      assert.equal(other.status, 200);
      controller.abort();
      await first.body?.cancel().catch(() => undefined);
      await other.body?.cancel().catch(() => undefined);
      // The aborted stream must release its slot right away.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const afterAbort = await fetch(`${base}/v1/notifications/stream`, {
        headers: { authorization: "Bearer member-key" },
      });
      assert.equal(afterAbort.status, 200);
      await afterAbort.body?.cancel().catch(() => undefined);
    },
    { maxStreamsPerChannel: 1 },
  );
});
