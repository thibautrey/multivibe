import assert from "node:assert/strict";
import test from "node:test";
import { activityDataNeed, activityViewLoadsOnOpen } from "../../packages/ui/src/domain/activity-view";

test("the carbon view reads none of the trace analytics", () => {
  assert.deepEqual(activityDataNeed("carbon"), { traceStats: false, traceList: false, usageReport: false });
  assert.equal(activityViewLoadsOnOpen("carbon"), false);
});

test("sessions keep their own endpoints and load nothing else", () => {
  assert.equal(activityViewLoadsOnOpen("sessions"), false);
  assert.equal(activityDataNeed("sessions").usageReport, false);
});

test("the live queue polls admission state and skips the trace report", () => {
  assert.deepEqual(activityDataNeed("queue"), { traceStats: false, traceList: false, usageReport: false });
  assert.equal(activityViewLoadsOnOpen("queue"), false);
});

test("the usage view keeps the report but not the request page", () => {
  const need = activityDataNeed("usage");
  assert.equal(need.traceStats, true);
  assert.equal(need.usageReport, true);
  assert.equal(need.traceList, false);
});

test("overview, performance and requests still load the trace report", () => {
  for (const view of ["overview", "performance", "requests"] as const) {
    assert.deepEqual(activityDataNeed(view), { traceStats: true, traceList: true, usageReport: true }, view);
    assert.equal(activityViewLoadsOnOpen(view), true);
  }
});
