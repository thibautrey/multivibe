import type { DashboardMemberPlan } from "../types.js";

/** The dollar value a member reads on the card: the USD label, else the charge. */
function planValue(plan: DashboardMemberPlan): number {
  if (typeof plan.priceUsd === "number" && Number.isFinite(plan.priceUsd)) {
    return plan.priceUsd;
  }
  if (typeof plan.amountCents === "number" && Number.isFinite(plan.amountCents)) {
    return plan.amountCents / 100;
  }
  // An unpriced plan sorts last: it is not the cheapest offer, it is unknown.
  return Number.POSITIVE_INFINITY;
}

/**
 * Plans from cheapest to most expensive, the order members read them in.
 * Ties, and plans without a price, fall back to the name so the list stays
 * stable between renders.
 */
export function sortPlansByPrice(
  plans: readonly DashboardMemberPlan[],
): DashboardMemberPlan[] {
  return [...plans].sort((left, right) => {
    const leftValue = planValue(left);
    const rightValue = planValue(right);
    if (leftValue !== rightValue) return leftValue - rightValue;
    return left.name.localeCompare(right.name) || left.id.localeCompare(right.id);
  });
}
