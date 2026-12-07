import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_AUTO_RECHARGE_THRESHOLD_USD,
  autoRechargeDecision,
  autoRechargeSettings,
  normalizeAutoRechargeThreshold,
} from "./auto-recharge.js";

test("auto top-up is off until the member enables it", () => {
  assert.deepEqual(autoRechargeSettings({}), {
    enabled: false,
    thresholdUsd: DEFAULT_AUTO_RECHARGE_THRESHOLD_USD,
  });
  assert.equal(DEFAULT_AUTO_RECHARGE_THRESHOLD_USD, 5);
  assert.deepEqual(
    autoRechargeSettings({
      autoRecharge: { enabled: true, thresholdUsd: 20, packId: " pack_20 " },
    }),
    { enabled: true, thresholdUsd: 20, packId: "pack_20" },
  );
});

test("a charge needs an enabled policy, a pack and a fresh low period", () => {
  const base = {
    autoRecharge: { enabled: true, thresholdUsd: 5, packId: "pack_10" },
  };
  assert.deepEqual(autoRechargeDecision(base, 4), {
    action: "charge",
    remainingUsd: 4,
    thresholdUsd: 5,
    packId: "pack_10",
  });
  assert.deepEqual(autoRechargeDecision(base, 5), {
    action: "charge",
    remainingUsd: 5,
    thresholdUsd: 5,
    packId: "pack_10",
  });
  assert.deepEqual(
    autoRechargeDecision({ autoRecharge: { ...base.autoRecharge, enabled: false } }, 4),
    { action: "none" },
  );
  assert.deepEqual(
    autoRechargeDecision({ autoRecharge: { enabled: true, thresholdUsd: 5 } }, 4),
    { action: "none" },
  );
  assert.deepEqual(
    autoRechargeDecision(
      { autoRecharge: { ...base.autoRecharge, lastAttemptAt: 1 } },
      4,
    ),
    { action: "none" },
  );
});

test("climbing back above the threshold re-arms the next charge", () => {
  assert.deepEqual(
    autoRechargeDecision(
      { autoRecharge: { enabled: true, thresholdUsd: 5, packId: "p", lastAttemptAt: 1 } },
      6,
    ),
    { action: "rearm" },
  );
  assert.deepEqual(autoRechargeDecision({}, undefined), { action: "none" });
});

test("the threshold rejects malformed input instead of coercing it", () => {
  assert.equal(normalizeAutoRechargeThreshold(7.555), 7.56);
  assert.equal(normalizeAutoRechargeThreshold("12.5"), 12.5);
  assert.equal(normalizeAutoRechargeThreshold(null), undefined);
  assert.equal(normalizeAutoRechargeThreshold(true), undefined);
  assert.equal(normalizeAutoRechargeThreshold([7]), undefined);
  assert.equal(normalizeAutoRechargeThreshold(""), undefined);
  assert.equal(normalizeAutoRechargeThreshold("0x10"), undefined);
});
