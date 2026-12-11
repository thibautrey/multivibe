import assert from "node:assert/strict";
import test from "node:test";
import { sortPlansByPrice } from "../../packages/ui/src/lib/planOrder.js";
import type { DashboardMemberPlan } from "../../packages/ui/src/types.js";

const plan = (input: Partial<DashboardMemberPlan> & { id: string }): DashboardMemberPlan =>
  ({ name: input.id, ...input }) as DashboardMemberPlan;

test("plans are listed from the cheapest dollar value", () => {
  const sorted = sortPlansByPrice([
    plan({ id: "max", name: "Max", priceUsd: 39 }),
    plan({ id: "plus", name: "Plus", priceUsd: 9 }),
    plan({ id: "pro", name: "Pro", priceUsd: 19 }),
  ]);
  assert.deepEqual(sorted.map((entry) => entry.id), ["plus", "pro", "max"]);
});

test("a plan priced only in the sale currency keeps its place", () => {
  const sorted = sortPlansByPrice([
    plan({ id: "euro", name: "Euro", amountCents: 1_500 }),
    plan({ id: "cheap", name: "Cheap", priceUsd: 9 }),
    plan({ id: "dear", name: "Dear", priceUsd: 25 }),
  ]);
  assert.deepEqual(sorted.map((entry) => entry.id), ["cheap", "euro", "dear"]);
});

test("an unpriced plan sorts last and ties stay stable by name", () => {
  const sorted = sortPlansByPrice([
    plan({ id: "draft", name: "Draft" }),
    plan({ id: "b", name: "Beta", priceUsd: 19 }),
    plan({ id: "a", name: "Alpha", priceUsd: 19 }),
    plan({ id: "free", name: "Free", priceUsd: 0 }),
  ]);
  assert.deepEqual(sorted.map((entry) => entry.id), ["free", "a", "b", "draft"]);
});

test("sorting does not mutate the list it is given", () => {
  const source = [plan({ id: "max", name: "Max", priceUsd: 39 }), plan({ id: "plus", name: "Plus", priceUsd: 9 })];
  const sorted = sortPlansByPrice(source);
  assert.deepEqual(source.map((entry) => entry.id), ["max", "plus"]);
  assert.deepEqual(sorted.map((entry) => entry.id), ["plus", "max"]);
});
