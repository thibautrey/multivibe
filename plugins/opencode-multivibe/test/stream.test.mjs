import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createSseParser,
  loadClientConfig,
  startNotificationStream,
} from "../client.js";

test("configuration prefers options, then environment, then the auth file", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "multivibe-config-"));
  const env = { XDG_CONFIG_HOME: directory };
  assert.equal(loadClientConfig({ env }), undefined);

  fs.mkdirSync(path.join(directory, "multivibe"));
  fs.writeFileSync(
    path.join(directory, "multivibe", "opencode.json"),
    JSON.stringify({ baseUrl: "https://stored.example.com", apiKey: "stored-key" }),
  );
  assert.deepEqual(
    { ...loadClientConfig({ env }), configPath: undefined },
    { apiKey: "stored-key", baseUrl: "https://stored.example.com", configPath: undefined },
  );
  assert.equal(
    loadClientConfig({ env: { ...env, MULTIVIBE_API_KEY: "env-key" } }).apiKey,
    "env-key",
  );
  assert.equal(
    loadClientConfig({
      env: { ...env, MULTIVIBE_API_KEY: "env-key" },
      options: { apiKey: "option-key", baseUrl: "https://options.example.com/v1" },
    }).baseUrl,
    "https://options.example.com",
  );
  assert.equal(
    loadClientConfig({ env: { XDG_CONFIG_HOME: directory } }).baseUrl,
    "https://stored.example.com",
  );
});

test("the SSE parser keeps partial frames between chunks", () => {
  const parser = createSseParser();
  assert.deepEqual(parser.feed("retry: 5000\n\nevent: snap"), []);
  const frames = parser.feed("shot\ndata: {\"a\":1}\n\n: ping\n\nevent: notification\nid: 7\ndata: one\ndata: two\n\n");
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0], { event: "snapshot", data: '{"a":1}', id: undefined });
  assert.deepEqual(frames[1], { event: "notification", data: "one\ntwo", id: "7" });
  assert.equal(parser.pending, "");
});

test("the stream announces only new notifications and reconnects silently", async (t) => {
  let connections = 0;
  const server = http.createServer((request, response) => {
    assert.equal(request.url, "/v1/notifications/stream");
    assert.equal(request.headers.authorization, "Bearer test-key");
    connections += 1;
    response.writeHead(200, { "content-type": "text/event-stream" });
    const snapshot = {
      notifications: connections === 1 ? [] : [{ id: "old", message: "already seen" }],
    };
    response.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
    if (connections === 1) {
      response.write(
        `event: notification\nid: fresh\ndata: ${JSON.stringify({ id: "fresh", title: "Low balance", message: "Only $1.00 left.", severity: "warning" })}\n\n`,
      );
      // Close right away: the client must retry and may not repeat `fresh`.
      response.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const received = [];
  const stop = startNotificationStream({
    baseUrl,
    apiKey: "test-key",
    onNotification: (notification) => received.push(notification),
  });
  const deadline = Date.now() + 8_000;
  while (connections < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  stop();
  assert.equal(connections >= 2, true, "the client reconnected after the stream closed");
  assert.deepEqual(received.map((notification) => notification.id), ["fresh"]);
});

test("a rejected key stops the stream instead of retrying forever", async (t) => {
  let connections = 0;
  const server = http.createServer((_request, response) => {
    connections += 1;
    response.writeHead(401, { "content-type": "application/json" });
    response.end('{"error":"invalid key"}');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const errors = [];
  const stop = startNotificationStream({
    baseUrl,
    apiKey: "revoked",
    onNotification: () => assert.fail("a rejected key must not deliver"),
    onError: (error) => errors.push(error?.status),
  });
  // The ordinary backoff would retry after four seconds; waiting longer proves
  // the client stopped, rather than merely being slow.
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  stop();
  assert.equal(connections, 1);
  assert.deepEqual(errors, [401]);
});
