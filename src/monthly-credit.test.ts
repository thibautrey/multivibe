import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_MONTHLY_CREDIT_USD,
  monthlyCreditDue,
  monthlyCreditPeriod,
  monthlyCreditSettings,
  normalizeMonthlyCreditAmount,
  parseMonthlyCreditUpdate,
} from "./monthly-credit.js";

const JANUARY = new Date(Date.UTC(2026, 0, 15, 10, 0));
const FEBRUARY = new Date(Date.UTC(2026, 1, 1, 0, 0));

test("monthly auto-recharge is opt-in and validates its amount", () => {
  assert.deepEqual(monthlyCreditSettings({}), { enabled: false });
  assert.deepEqual(
    monthlyCreditSettings({
      monthlyCredit: {
        enabled: true,
        amountUsd: 12.345,
        lastGrantedPeriod: "2026-01",
        lastGrantedAt: 123,
      },
    }),
    {
      enabled: true,
      amountUsd: 12.35,
      lastGrantedPeriod: "2026-01",
      lastGrantedAt: 123,
    },
  );
  // A stored enabled flag without a usable amount must not grant anything.
  assert.equal(
    monthlyCreditSettings({ monthlyCredit: { enabled: true, amountUsd: 0 } }).enabled,
    false,
  );
  assert.equal(normalizeMonthlyCreditAmount("10.5"), 10.5);
  assert.equal(normalizeMonthlyCreditAmount(MAX_MONTHLY_CREDIT_USD), MAX_MONTHLY_CREDIT_USD);
  for (const invalid of [0, -1, 1_000_001, Number.NaN, true, "0x10", [10], ""]) {
    assert.equal(normalizeMonthlyCreditAmount(invalid), undefined);
  }
});

test("a due grant fires once per UTC month for active members only", () => {
  const user = {
    status: "active" as const,
    monthlyCredit: { enabled: true, amountUsd: 10 },
  };
  assert.equal(monthlyCreditPeriod(JANUARY), "2026-01");
  assert.deepEqual(monthlyCreditDue(user, JANUARY), {
    amountUsd: 10,
    period: "2026-01",
  });
  assert.equal(
    monthlyCreditDue(
      { ...user, monthlyCredit: { ...user.monthlyCredit, lastGrantedPeriod: "2026-01" } },
      JANUARY,
    ),
    undefined,
  );
  // Same marker in the next month is due again.
  assert.deepEqual(
    monthlyCreditDue(
      { ...user, monthlyCredit: { ...user.monthlyCredit, lastGrantedPeriod: "2026-01" } },
      FEBRUARY,
    ),
    { amountUsd: 10, period: "2026-02" },
  );
  assert.equal(monthlyCreditDue({ ...user, status: "suspended" }, JANUARY), undefined);
  assert.equal(
    monthlyCreditDue({ status: "active", monthlyCredit: { enabled: false, amountUsd: 10 } }, JANUARY),
    undefined,
  );
});

test("admin patches validate amounts and keep the idempotency marker", () => {
  const existing = {
    enabled: true,
    amountUsd: 10,
    lastGrantedPeriod: "2026-01",
    lastGrantedAt: 123,
  };
  assert.deepEqual(parseMonthlyCreditUpdate({ enabled: true, amountUsd: 15 }, existing), {
    ok: true,
    value: {
      enabled: true,
      amountUsd: 15,
      lastGrantedPeriod: "2026-01",
      lastGrantedAt: 123,
    },
  });
  assert.deepEqual(parseMonthlyCreditUpdate({ enabled: false }, existing), {
    ok: true,
    value: {
      enabled: false,
      amountUsd: 10,
      lastGrantedPeriod: "2026-01",
      lastGrantedAt: 123,
    },
  });
  assert.deepEqual(parseMonthlyCreditUpdate(null, existing), {
    ok: true,
    value: {
      ...existing,
      enabled: false,
    },
  });
  // The unspent free-credit tracking survives a config edit so it can still
  // expire at the month boundary.
  const withRemaining = { ...existing, remainingUsd: 4, remainingPeriod: "2026-01" };
  assert.deepEqual(
    parseMonthlyCreditUpdate({ enabled: true, amountUsd: 15 }, withRemaining),
    {
      ok: true,
      value: {
        enabled: true,
        amountUsd: 15,
        lastGrantedPeriod: "2026-01",
        lastGrantedAt: 123,
        remainingUsd: 4,
        remainingPeriod: "2026-01",
      },
    },
  );
  assert.deepEqual(parseMonthlyCreditUpdate({ enabled: true, amountUsd: "12.5" }), {
    ok: true,
    value: { enabled: true, amountUsd: 12.5 },
  });
  assert.deepEqual(parseMonthlyCreditUpdate({ enabled: false, amountUsd: null }), {
    ok: true,
    value: undefined,
  });
  for (const invalid of [
    { enabled: true },
    { enabled: true, amountUsd: 0 },
    { enabled: "yes", amountUsd: 10 },
    { enabled: true, amountUsd: -5 },
    "10",
    [],
  ]) {
    assert.deepEqual(parseMonthlyCreditUpdate(invalid), { ok: false });
  }
});
