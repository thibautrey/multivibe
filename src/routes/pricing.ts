import express from "express";
import type { AccountStore } from "../store.js";

export type PricingOptions = {
  store: Pick<AccountStore, "getSettings">;
};

/**
 * Prices a workspace chooses to publish to its own members: the enabled
 * subscription plans and the per-model billed rates. Both are display data, so
 * any authenticated session may read them; the off-peak schedule, disabled
 * plans and every other operator setting stay behind the admin routes.
 */
export function createPricingRouter({ store }: PricingOptions): express.Router {
  const router = express.Router();

  router.get("/", async (_req, res) => {
    const settings = await store.getSettings();
    const plans = (settings.subscriptionPlans ?? []).filter(
      (plan) => plan.enabled !== false,
    );
    // Off-peak rates are only published while their schedule can actually
    // select them; otherwise the page would advertise a price that never applies.
    const offPeakActive = Boolean(
      settings.offPeak?.enabled &&
        Object.values(settings.offPeak.days ?? {}).some(
          (windows) => windows.length > 0,
        ),
    );
    // Display data: enabled plans and billed rates. Admin-only today, and a
    // settings save refetches it, so a short private window is safe.
    res.setHeader("cache-control", "private, max-age=30");
    res.json({
      plans,
      modelBilling: settings.modelBilling ?? {},
      offPeakActive,
    });
  });

  return router;
}
