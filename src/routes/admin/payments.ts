import express from "express";
import type { AccountStore } from "../../store.js";
import { getAuth, requireAdmin } from "../../auth-context.js";
import { trimTrailingSlashes } from "../../string-utils.js";
import type { PaymentsService } from "../../payments/service.js";
import { PaymentsError } from "../../payments/service.js";
import type { PaymentPack } from "../../types.js";

type Options = {
  store: AccountStore;
  payments: PaymentsService;
  publicBaseUrl?: string;
  /**
   * Announce the credit rollover to members. Called once when the
   * administrator turns the option on; failures are logged by the caller.
   */
  announceCarryOver?: () => Promise<unknown>;
};

/**
 * Public origin used for Stripe redirects. The edge terminates TLS and proxies
 * over loopback, so the request alone reports `http`. Prefer the configured
 * public URL, then the scheme the proxy forwarded, then the request.
 */
function requestOrigin(req: express.Request, publicBaseUrl?: string): string {
  const configured = publicBaseUrl ? trimTrailingSlashes(publicBaseUrl) : undefined;
  if (configured) return configured;
  const forwarded = req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  const protocol = forwarded === "https" || forwarded === "http" ? forwarded : req.protocol;
  return `${protocol}://${req.get("host") ?? "localhost"}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function cleanPacks(value: unknown): PaymentPack[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (value.length > 50) return undefined;
  const packs: PaymentPack[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const raw = asRecord(entry);
    const id = typeof raw.id === "string" ? raw.id.trim().slice(0, 64) : "";
    const amountCents = Number(raw.amountCents);
    const creditUsd = Number(raw.creditUsd);
    const currency = typeof raw.currency === "string" ? raw.currency.trim().toUpperCase() : "";
    if (!id || seen.has(id)) return undefined;
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return undefined;
    if (!Number.isInteger(amountCents) || amountCents < 50 || amountCents > 1_000_000) {
      return undefined;
    }
    if (!Number.isFinite(creditUsd) || creditUsd <= 0 || creditUsd > 100_000) return undefined;
    if (!/^[A-Z]{3}$/.test(currency)) return undefined;
    const bonusUsd = Number(raw.bonusUsd ?? 0);
    if (!Number.isFinite(bonusUsd) || bonusUsd < 0 || bonusUsd > 100_000) return undefined;
    seen.add(id);
    packs.push({
      id,
      amountCents,
      creditUsd: Math.round(creditUsd * 100) / 100,
      currency,
      ...(typeof raw.label === "string" && raw.label.trim()
        ? { label: raw.label.trim().slice(0, 120) }
        : {}),
      ...(bonusUsd > 0 ? { bonusUsd: Math.round(bonusUsd * 100) / 100 } : {}),
      ...(raw.enabled === false ? { enabled: false } : {}),
    });
  }
  return packs;
}

export function createAdminPaymentsRouter({
  store,
  payments,
  publicBaseUrl,
  announceCarryOver,
}: Options) {
  const router = express.Router();
  router.use(requireAdmin);

  type Overview = {
    settings: Awaited<ReturnType<PaymentsService["adminStatus"]>>;
    earnings: unknown;
    payments: unknown[];
  };
  const OVERVIEW_CACHE_MS = 30_000;
  let overviewCache: { expiresAt: number; value: Overview } | undefined;
  let overviewInFlight: Promise<Overview> | undefined;
  /** A broker-mutating call makes the dashboard snapshot stale. */
  const invalidateOverview = () => {
    overviewCache = undefined;
  };

  const loadOverview = async (): Promise<Overview> => {
    const settings = await payments.adminStatus();
    if (!settings.enabled) return { settings, earnings: undefined, payments: [] };
    const [earnings, history] = await Promise.all([
      payments.earnings().catch(() => undefined),
      payments.listPayments(50).catch(() => []),
    ]);
    return { settings, earnings, payments: history };
  };

  router.get("/", async (req, res) => {
    res.setHeader("cache-control", "no-store");
    // Only an explicit refresh asks the broker for a new Connect status; a
    // plain read is answered from the stored settings plus a short snapshot.
    const refresh = req.query.refresh === "1";
    if (refresh) {
      await payments
        .refreshConnect({ loginLink: req.query.loginLink === "1" })
        .catch(() => undefined);
      invalidateOverview();
    } else if (overviewCache && Date.now() < overviewCache.expiresAt) {
      return res.json(overviewCache.value);
    } else if (overviewInFlight) {
      return res.json(await overviewInFlight);
    }
    let run: Promise<Overview> | undefined;
    run = loadOverview()
      .then((value) => {
        overviewCache = { value, expiresAt: Date.now() + OVERVIEW_CACHE_MS };
        return value;
      })
      .finally(() => {
        if (overviewInFlight === run) overviewInFlight = undefined;
      });
    overviewInFlight = run;
    return res.json(await run);
  });

  router.patch("/settings", async (req, res) => {
    const body = asRecord(req.body);
    const current = await payments.settings();
    const patch: Record<string, unknown> = {};
    if ("enabled" in body) {
      if (typeof body.enabled !== "boolean") {
        return res.status(400).json({ error: "invalid_enabled" });
      }
      patch.enabled = body.enabled;
    }
    if ("carryOverUnusedCredits" in body) {
      if (typeof body.carryOverUnusedCredits !== "boolean") {
        return res.status(400).json({ error: "invalid_carry_over" });
      }
      patch.carryOverUnusedCredits = body.carryOverUnusedCredits;
    }
    if ("currency" in body) {
      const currency = String(body.currency ?? "").trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) {
        return res.status(400).json({ error: "invalid_currency" });
      }
      patch.currency = currency;
    }
    if ("packs" in body) {
      const packs = cleanPacks(body.packs);
      if (!packs) return res.status(400).json({ error: "invalid_packs" });
      if (packs.some((pack) => pack.currency !== (patch.currency ?? current.currency))) {
        return res.status(400).json({ error: "pack_currency_mismatch" });
      }
      patch.packs = packs;
    }
    if ("brokerUrl" in body) {
      const brokerUrl = trimTrailingSlashes(String(body.brokerUrl ?? "").trim());
      if (brokerUrl && !/^https?:\/\//.test(brokerUrl)) {
        return res.status(400).json({ error: "invalid_broker_url" });
      }
      patch.brokerUrl = brokerUrl || undefined;
      if (brokerUrl && brokerUrl !== (await payments.brokerUrl())) {
        // A different broker cannot verify the existing secret: force a fresh
        // enrollment instead of signing calls the new broker will reject.
        await payments.disconnect();
      }
    }
    const enabling =
      patch.carryOverUnusedCredits === true && current.carryOverUnusedCredits !== true;
    const settings = await payments.updateSettings(patch);
    if (enabling) {
      // Claim the announcement before sending so two quick clicks cannot mail
      // the whole instance twice; the campaign follows without blocking the
      // dashboard response.
      await payments.updateSettings({ carryOverAnnouncedAt: Date.now() });
      void announceCarryOver?.().catch((error: unknown) => {
        console.warn(
          `carry-over announcement failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
    invalidateOverview();
    res.json({ settings });
  });

  router.post("/enrollment", async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const profile: {
        name?: string;
        email?: string;
        country?: string;
        currency?: string;
      } = {
        ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}),
        ...(typeof body.email === "string" && body.email.trim() ? { email: body.email.trim() } : {}),
        ...(typeof body.country === "string" && body.country.trim()
          ? { country: body.country.trim() }
          : {}),
        ...(typeof body.currency === "string" && body.currency.trim()
          ? { currency: body.currency.trim() }
          : {}),
      };
      const result = await payments.startEnrollment(profile);
      invalidateOverview();
      res.status(result.status === "enrolled" ? 200 : 201).json(result);
    } catch (error) {
      return sendPaymentsError(res, error);
    }
  });

  router.get("/enrollment", async (_req, res) => {
    try {
      res.json(await payments.pollEnrollment());
    } catch (error) {
      return sendPaymentsError(res, error);
    }
  });

  router.delete("/enrollment", async (_req, res) => {
    await payments.clearEnrollment();
    invalidateOverview();
    res.json({ ok: true });
  });

  router.post("/connect/onboarding", async (req, res) => {
    try {
      const auth = getAuth(req);
      const user = auth?.userId ? await store.findUser(auth.userId) : undefined;
      const origin = requestOrigin(req, publicBaseUrl);
      res.json(await payments.connectOnboarding({ email: user?.email, origin }));
      invalidateOverview();
    } catch (error) {
      return sendPaymentsError(res, error);
    }
  });

  router.get("/connect", async (req, res) => {
    try {
      const status = await payments.refreshConnect({
        loginLink: req.query.loginLink === "1",
      });
      res.setHeader("cache-control", "no-store");
      invalidateOverview();
      res.json({ connect: status });
    } catch (error) {
      return sendPaymentsError(res, error);
    }
  });

  router.post("/refund", async (req, res) => {
    const body = asRecord(req.body);
    const paymentId = typeof body.paymentId === "string" ? body.paymentId.trim() : "";
    if (!paymentId) return res.status(400).json({ error: "invalid_payment" });
    const amountCents = body.amountCents === undefined ? undefined : Number(body.amountCents);
    if (amountCents !== undefined && (!Number.isInteger(amountCents) || amountCents <= 0)) {
      return res.status(400).json({ error: "invalid_amount" });
    }
    try {
      const result = await payments.refund(paymentId, {
        ...(amountCents !== undefined ? { amountCents } : {}),
        refundApplicationFee: body.refundApplicationFee === true,
      });
      invalidateOverview();
      res.json(result);
    } catch (error) {
      return sendPaymentsError(res, error);
    }
  });

  router.post("/sync", async (_req, res) => {
    try {
      const synced = await payments.syncEvents();
      const reconciled = await payments.reconcile().catch(() => undefined);
      invalidateOverview();
      res.json({ ...synced, reconciled });
    } catch (error) {
      return sendPaymentsError(res, error);
    }
  });

  router.post("/disconnect", async (_req, res) => {
    await payments.disconnect();
    invalidateOverview();
    res.json({ ok: true });
  });

  return router;
}

export function sendPaymentsError(res: express.Response, error: unknown) {
  if (error instanceof PaymentsError) {
    return res.status(error.status).json({ error: error.code, message: error.message });
  }
  const status = Number((error as { status?: number })?.status);
  const code = String((error as { code?: string })?.code ?? "broker_error");
  if (status >= 400 && status < 600) {
    return res.status(502).json({
      error: code,
      message: error instanceof Error ? error.message : "Broker request failed.",
    });
  }
  return res.status(500).json({ error: "payments_failed" });
}
