import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function seconds(value: string, suffix: string): number {
  return Number(value) * (suffix === "m" ? 60 : 1);
}

test("the blue-green proxy advertises its keep-alive timeout before closing the socket", () => {
  const config = readFileSync(
    new URL("../deploy/bluegreen/nginx/nginx.conf", import.meta.url),
    "utf8",
  );
  const match = config.match(
    /^\s*keepalive_timeout\s+(\d+)([sm]?)\s+(\d+)([sm]?)\s*;/m,
  );
  assert.ok(
    match,
    "nginx must set both the idle socket timeout and the Keep-Alive header timeout",
  );
  const serverTimeout = seconds(match[1], match[2]);
  const advertisedTimeout = seconds(match[3], match[4]);

  // Bun pools idle HTTP/1.1 sockets for five minutes (300 s) unless it
  // receives Keep-Alive: timeout=N. The server must outlive the longest client
  // pool, and the advertised lifetime must stay below the server timeout.
  assert.ok(
    serverTimeout > 300,
    `server timeout ${serverTimeout}s must exceed Bun's 300s idle pool`,
  );
  assert.ok(advertisedTimeout > 0, "the Keep-Alive header timeout must be enabled");
  assert.ok(
    advertisedTimeout < serverTimeout,
    `advertised timeout ${advertisedTimeout}s must be below the server timeout ${serverTimeout}s`,
  );
});
