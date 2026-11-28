import express from "express";
import type { AccountStore } from "../../store.js";
import { parseSubscriptionPlans } from "../../subscription-plans.js";

export type AdminSubscriptionPlansOptions = {
  store: Pick<AccountStore, "getSettings" | "patchSettings">;
};

/**
 * Administrator-defined subscription plan templates.
 *
 * Plans are quota presets, not payment objects: assigning one to a member
 * writes a `UserPlan` with rolling 5-hour and weekly windows, which the existing
 * quota enforcement and reset logic already handle.
 */
export function createAdminSubscriptionPlansRouter({
  store,
}: AdminSubscriptionPlansOptions): express.Router {
  const router = express.Router();

  router.get("/", async (_req, res) => {
    const settings = await store.getSettings();
    res.setHeader("cache-control", "no-store");
    res.json({ plans: settings.subscriptionPlans ?? [] });
  });

  router.put("/", async (req, res) => {
    const plans = parseSubscriptionPlans((req.body ?? {}).plans);
    if (!plans) return res.status(400).json({ error: "invalid_plans" });
    const settings = await store.patchSettings({ subscriptionPlans: plans });
    res.setHeader("cache-control", "no-store");
    res.json({ plans: settings.subscriptionPlans ?? [] });
  });

  return router;
}
