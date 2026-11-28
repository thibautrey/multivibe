import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NotificationDeliveryLog } from "./deliveries.js";

async function temporaryLog(
  t: { after: (fn: () => Promise<void>) => void },
  options: { maxEntries?: number; maxBytes?: number } = {},
): Promise<NotificationDeliveryLog> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "multivibe-deliveries-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return new NotificationDeliveryLog(path.join(directory, "notification-deliveries.jsonl"), options);
}

test("deliveries list newest first and clamp the requested window", async (t) => {
  const log = await temporaryLog(t);
  for (let index = 0; index < 4; index += 1) {
    await log.record({
      type: "credit_added",
      status: "sent",
      to: `member${index}@example.com`,
      at: 1_790_000_000_000 + index,
    });
  }

  const newest = await log.list(2);
  assert.deepEqual(
    newest.map((entry) => entry.to),
    ["member3@example.com", "member2@example.com"],
  );
  assert.ok(newest[0].id);
  assert.equal((await log.list()).length, 4);
});

test("compaction keeps only the newest records", async (t) => {
  const log = await temporaryLog(t, { maxEntries: 3, maxBytes: 1_024 });
  for (let index = 0; index < 12; index += 1) {
    await log.record({
      type: "topup_succeeded",
      status: "failed",
      to: `member${index}@example.com`,
      // Long, bounded errors push the file past its byte budget quickly.
      error: `relay rejected the message ${"x".repeat(200)}`,
      at: 1_790_000_000_000 + index,
    });
  }

  const entries = await log.list(50);
  assert.equal(entries.length, 3);
  assert.deepEqual(
    entries.map((entry) => entry.to),
    ["member11@example.com", "member10@example.com", "member9@example.com"],
  );
  const info = await fs.stat(log.path);
  assert.ok(info.size < 4_096, `history stays bounded, got ${info.size} bytes`);
});

test("a truncated trailing line is ignored", async (t) => {
  const log = await temporaryLog(t);
  await log.record({ type: "test_email", status: "sent", to: "admin@example.com" });
  await fs.appendFile(log.path, '{"id":"broken","at":1,"ty');

  const entries = await log.list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, "sent");
});

test("a missing history file is an empty list, not an error", async (t) => {
  const log = await temporaryLog(t);
  assert.deepEqual(await log.list(), []);
});
