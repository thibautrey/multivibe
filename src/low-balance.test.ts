import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_LOW_BALANCE_THRESHOLD_USD,
  MAX_LOW_BALANCE_THRESHOLD_USD,
  lowBalanceDecision,
  lowBalanceSettings,
  normalizeLowBalanceThreshold,
} from "./low-balance.js";

test("an untouched member reads as enabled at the $5 default", () => {
  assert.deepEqual(lowBalanceSettings({}), {
    enabled: true,
    thresholdUsd: DEFAULT_LOW_BALANCE_THRESHOLD_USD,
  });
  assert.equal(DEFAULT_LOW_BALANCE_THRESHOLD_USD, 5);
});

test("stored thresholds and opt-outs win over the default", () => {
  assert.deepEqual(
    lowBalanceSettings({ lowBalanceEmails: { thresholdUsd: 12.5 } }),
    { enabled: true, thresholdUsd: 12.5 },
  );
  assert.deepEqual(
    lowBalanceSettings({ lowBalanceEmails: { optedOutAt: 1, thresholdUsd: 3 } }),
    { enabled: false, thresholdUsd: 3 },
  );
  // A corrupt value falls back instead of muting the alert silently.
  assert.deepEqual(
    lowBalanceSettings({ lowBalanceEmails: { thresholdUsd: Number.NaN } }),
    { enabled: true, thresholdUsd: DEFAULT_LOW_BALANCE_THRESHOLD_USD },
  );
});

test("a threshold is a non-negative USD amount rounded to cents", () => {
  assert.equal(normalizeLowBalanceThreshold(5), 5);
  assert.equal(normalizeLowBalanceThreshold("7.555"), 7.56);
  assert.equal(normalizeLowBalanceThreshold(0), 0);
  assert.equal(normalizeLowBalanceThreshold(-1), undefined);
  assert.equal(normalizeLowBalanceThreshold("abc"), undefined);
  assert.equal(normalizeLowBalanceThreshold(MAX_LOW_BALANCE_THRESHOLD_USD + 1), undefined);
});

test("the first balance at or below the threshold alerts once", () => {
  const user = { lowBalanceEmails: { thresholdUsd: 5 } };
  assert.deepEqual(lowBalanceDecision(user, 5), {
    action: "notify",
    remainingUsd: 5,
    thresholdUsd: 5,
  });
  assert.deepEqual(lowBalanceDecision(user, 4.2), {
    action: "notify",
    remainingUsd: 4.2,
    thresholdUsd: 5,
  });
  assert.deepEqual(
    lowBalanceDecision({ lowBalanceEmails: { thresholdUsd: 5, lastNotifiedAt: 1 } }, 4.2),
    { action: "none" },
  );
});

test("climbing back above the threshold re-arms the next drop", () => {
  assert.deepEqual(
    lowBalanceDecision({ lowBalanceEmails: { thresholdUsd: 5, lastNotifiedAt: 1 } }, 6),
    { action: "rearm" },
  );
  assert.deepEqual(lowBalanceDecision({ lowBalanceEmails: { thresholdUsd: 5 } }, 6), {
    action: "none",
  });
});

test("opt-out and unlimited credit never alert", () => {
  assert.deepEqual(
    lowBalanceDecision({ lowBalanceEmails: { optedOutAt: 1, thresholdUsd: 5 } }, 1),
    { action: "none" },
  );
  assert.deepEqual(lowBalanceDecision({}, undefined), { action: "none" });
});
