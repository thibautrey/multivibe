import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function seconds(value: string, suffix: string): number {
  return Number(value) * (suffix === "m" ? 60 : 1);
}

function file(relativePath: string): string {
  return readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8");
}

test("the blue-green proxy never resolves the colour through Docker DNS while serving", () => {
  for (const path of [
    "deploy/bluegreen/nginx/http.conf",
    "deploy/bluegreen/nginx/stream.conf",
  ]) {
    const config = file(path);
    assert.doesNotMatch(
      config,
      /^\s*resolver\s/m,
      `${path} must not install Docker's embedded DNS as a runtime resolver`,
    );
    assert.doesNotMatch(
      config,
      /\$mv_app:\d+/,
      `${path} must not proxy to the colour hostname`,
    );
    assert.match(
      config,
      /\$mv_backend:\d+/,
      `${path} must proxy to the backend address cached in active.conf`,
    );
  }
});

test("every proxy backend written by the blue-green scripts is the inspected colour address", () => {
  const deploy = file("deploy/bluegreen/deploy.sh");
  const migrate = file("deploy/bluegreen/migrate-once.sh");

  // The seed and the switch both write the address inspected from the actual
  // running colour. A bare `set $mv_app …` would leave $mv_backend undefined.
  assert.match(deploy, /inspect_colour_ip\(\)/);
  assert.match(deploy, /set \$mv_backend %s/);
  assert.match(deploy, /seed_ip="\$\(inspect_colour_ip "\$seed_colour"/);
  assert.match(deploy, /write_active_conf "\$next" "\$colour_ip"/);
  assert.match(migrate, /set \$mv_backend %s/);
  assert.match(migrate, /"\$colour_ip" > "\$RUNTIME_DIR\/active\.conf"/);
});

test("the blue-green compose pins addresses so the cached backend survives restarts", () => {
  const compose = file("docker-compose.bluegreen.yml");
  const blue = compose.match(/multivibe-blue:\s*\n([\s\S]*?)\n\n/);
  const green = compose.match(/multivibe-green:\s*\n([\s\S]*?)\n\n/);
  const proxy = compose.match(/  multivibe-proxy:\n([\s\S]*?)\n    restart:/);
  assert.match(blue?.[1] ?? "", /ipv4_address:\s*172\.31\.0\.2/);
  assert.match(green?.[1] ?? "", /ipv4_address:\s*172\.31\.0\.4/);
  assert.match(proxy?.[1] ?? "", /ipv4_address:\s*172\.31\.0\.3/);
  assert.match(compose, /subnet:\s*172\.31\.0\.0\/16/);
  const active = file("deploy/bluegreen/nginx/active.conf");
  assert.match(active, /set \$mv_app multivibe-blue;/);
  assert.match(active, /set \$mv_backend 172\.31\.0\.2;/);
});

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
