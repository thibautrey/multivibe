import type { AccountStore } from "../store.js";
import type {
  PaymentPack,
  PaymentsSettings,
  PublicUser,
  StoreSettings,
  SubscriptionPlan,
  User,
  UserPlan,
  UserSubscriptionState,
} from "../types.js";
import { publicUser } from "../users.js";
import {
  BrokerClient,
  BrokerClientError,
  pollEnrollment as pollBrokerEnrollment,
  startEnrollment as startBrokerEnrollment,
  type BrokerConnectStatus,
  type BrokerEvent,
  type BrokerPayment,
  type BrokerSubscription,
  type CheckoutRequest,
  type EnrollmentProfile,
} from "./broker-client.js";
import {
  deleteCredentials,
  readCredentials,
  writeCredentials,
  type PendingEnrollment,
  type PaymentsCredentials,
} from "./credentials.js";
import { MARKETPLACE_POLL_INTERVAL_MS, MARKETPLACE_REQUEST_TIMEOUT_MS } from "../config.js";
import { trimTrailingSlashes } from "../string-utils.js";
import { autoRechargeSettings } from "../auto-recharge.js";
import { subscriptionPlanToUserPlan } from "../subscription-plans.js";

export class PaymentsError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PaymentsError";
  }
}

export type PaymentsServiceOptions = {
  store: AccountStore;
  credentialsPath: string;
  brokerUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
};

/** Dashboard reads share one Connect snapshot; only an explicit refresh writes. */
const CONNECT_STATUS_CACHE_MS = 30_000;

export type PublicPayment = {
  paymentId: string;
  sessionId?: string;
  userRef: string;
  kind: "topup" | "subscription";
  status: BrokerPayment["status"];
  amountCents: number;
  feeCents: number;
  netCents: number;
  currency: string;
  creditUsd?: number;
  planRef?: string;
  createdAt: number;
  paidAt?: number;
  refundedCents?: number;
  invoiceUrl?: string;
  invoicePdf?: string;
};

/** A plan a member may buy, with the amount the broker will charge. */
export type MemberPlanView = {
  id: string;
  name: string;
  /** Optional illustration shown on the plan card. */
  imageUrl?: string;
  /** Display price in USD, matching the offer email. */
  priceUsd?: number;
  /** Amount actually charged, in the instance sale currency. */
  amountCents?: number;
  fiveHour?: SubscriptionPlan["fiveHour"];
  week?: SubscriptionPlan["week"];
};

export type MemberBilling = {
  enabled: boolean;
  connected: boolean;
  currency: string;
  walletUsd: number;
  remainingCreditUsd?: number;
  /** Unspent allowance carried into this period, when the setting granted one. */
  carryUsd?: number;
  packs: PaymentPack[];
  plans: MemberPlanView[];
  subscription: BrokerSubscription | null;
  payments: PublicPayment[];
  connect: BrokerConnectStatus;
  /** Card the broker keeps for an off-session auto top-up, when known. */
  paymentMethod: { saved: boolean; brand?: string; last4?: string };
};

const DEFAULT_PACKS: PaymentPack[] = [];

/**
 * Amount the broker charges for a plan, in the instance sale currency.
 * `priceUsd` stays the display price; `amountCents` lets an instance that sells
 * in another currency charge the right amount instead of reusing the USD label.
 */
export function subscriptionChargeCents(plan: SubscriptionPlan): number | undefined {
  if (Number.isInteger(plan.amountCents) && (plan.amountCents ?? 0) >= 50) {
    return plan.amountCents;
  }
  if (typeof plan.priceUsd === "number" && plan.priceUsd > 0) {
    return Math.round(plan.priceUsd * 100);
  }
  return undefined;
}

function memberPlanView(plan: SubscriptionPlan): MemberPlanView {
  return {
    id: plan.id,
    name: plan.name,
    ...(plan.imageUrl ? { imageUrl: plan.imageUrl } : {}),
    ...(plan.priceUsd !== undefined ? { priceUsd: plan.priceUsd } : {}),
    ...(subscriptionChargeCents(plan) !== undefined
      ? { amountCents: subscriptionChargeCents(plan) }
      : {}),
    ...(plan.fiveHour ? { fiveHour: plan.fiveHour } : {}),
    ...(plan.week ? { week: plan.week } : {}),
  };
}

function moneyNote(payment: { amountCents: number; currency: string }): string {
  const amount = (payment.amountCents / 100).toFixed(2);
  return `Stripe ${payment.currency} ${amount}`;
}

/**
 * Stripe rejects a non-HTTPS return URL in live mode, which used to fail the
 * whole onboarding when the dashboard sat behind a reverse proxy that hid the
 * public scheme. Return the origin only when Stripe will accept it: HTTPS
 * anywhere, plain HTTP for loopback (test mode). Otherwise onboarding still
 * runs and Stripe shows its own completion page.
 */
function stripeRedirectOrigin(origin: string | undefined): string | undefined {
  const base = origin ? trimTrailingSlashes(origin) : undefined;
  if (!base) return undefined;
  try {
    const url = new URL(base);
    if (url.protocol === "https:") return base;
    const loopback =
      url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" ||
      url.hostname === "::1" ||
      url.hostname === "[::1]";
    return url.protocol === "http:" && loopback ? base : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Instance-side marketplace orchestration.
 *
 * The broker is the source of truth for payments; this service only pulls
 * signed events and writes the local wallet. A browser redirect never credits
 * anything: the same `creditWalletFromPayment` idempotency guard covers a
 * duplicated webhook, a replayed event and a manual reconciliation.
 */
export class PaymentsService {
  private readonly store: AccountStore;
  private readonly credentialsPath: string;
  private readonly configuredBrokerUrl?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private credentials: PaymentsCredentials | null | undefined;
  private syncing: Promise<{ applied: number; cursor: number }> | null = null;
  private connectSnapshot?: { value: BrokerConnectStatus; expiresAt: number };
  private connectInFlight?: Promise<BrokerConnectStatus>;

  constructor(options: PaymentsServiceOptions) {
    this.store = options.store;
    this.credentialsPath = options.credentialsPath;
    this.configuredBrokerUrl = options.brokerUrl ? trimTrailingSlashes(options.brokerUrl) || undefined : undefined;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? MARKETPLACE_REQUEST_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
  }

  async load(): Promise<void> {
    if (this.credentials !== undefined) return;
    this.credentials = await readCredentials(this.credentialsPath);
  }

  private async credentialsValue(): Promise<PaymentsCredentials | null> {
    await this.load();
    return this.credentials ?? null;
  }

  async settings(): Promise<PaymentsSettings> {
    const settings = await this.store.getSettings();
    return (
      settings.payments ?? {
        enabled: false,
        currency: "EUR",
        packs: DEFAULT_PACKS,
      }
    );
  }

  private async patchSettings(patch: Partial<PaymentsSettings>): Promise<PaymentsSettings> {
    const current = await this.settings();
    const next: PaymentsSettings = {
      ...current,
      ...patch,
      currency: (patch.currency ?? current.currency ?? "EUR").toUpperCase(),
      packs: patch.packs ?? current.packs ?? [],
    };
    const settings = await this.store.patchSettings({ payments: next } as Partial<StoreSettings>);
    return settings.payments ?? next;
  }

  async brokerUrl(): Promise<string | undefined> {
    const credentials = await this.credentialsValue();
    return (
      credentials?.brokerUrl ||
      this.configuredBrokerUrl ||
      (await this.settings()).brokerUrl ||
      undefined
    );
  }

  private async client(): Promise<BrokerClient> {
    const credentials = await this.credentialsValue();
    if (!credentials?.secret || !credentials.instanceId) {
      throw new PaymentsError(409, "not_enrolled", "Connect this instance to the marketplace first.");
    }
    return new BrokerClient({
      baseUrl: credentials.brokerUrl,
      secret: credentials.secret,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    });
  }

  /** Settings plus live-only metadata, safe for the admin dashboard. */
  async adminStatus() {
    const [settings, credentials] = await Promise.all([
      this.settings(),
      this.credentialsValue(),
    ]);
    return {
      ...settings,
      // Resolved from the values already in hand instead of re-reading settings.
      brokerConfigured: Boolean(
        credentials?.brokerUrl || this.configuredBrokerUrl || settings.brokerUrl,
      ),
      secretConfigured: Boolean(credentials?.instanceId && credentials.secret),
      pendingEnrollment: credentials?.pending
        ? {
            code: credentials.pending.code,
            verificationUrl: credentials.pending.verificationUrl,
            expiresAt: credentials.pending.expiresAt,
          }
        : undefined,
      // A read must never write settings: the live status is cached in memory
      // and the persisted value stays the last explicit refresh.
      connect: credentials?.secret
        ? await this.connectStatus().catch(() => settings.connect ?? emptyConnect())
        : settings.connect ?? emptyConnect(),
    };
  }

  /**
   * Live Connect status without persisting anything. Dashboard reads share one
   * short-lived snapshot so a poll does not become a broker round-trip; an
   * explicit `refreshConnect()` is what updates the stored status.
   */
  async connectStatus(maxAgeMs = CONNECT_STATUS_CACHE_MS): Promise<BrokerConnectStatus> {
    const now = this.now();
    if (this.connectSnapshot && now < this.connectSnapshot.expiresAt) {
      return this.connectSnapshot.value;
    }
    if (this.connectInFlight) return this.connectInFlight;
    const credentials = await this.credentialsValue();
    if (!credentials?.secret) return emptyConnect();
    this.connectInFlight = this.client()
      .then((client) => client.connectStatus({ refresh: false }))
      .then((status) => {
        this.connectSnapshot = { value: status, expiresAt: this.now() + maxAgeMs };
        return status;
      })
      .finally(() => {
        this.connectInFlight = undefined;
      });
    return this.connectInFlight;
  }

  // --- Enrollment ----------------------------------------------------------

  async startEnrollment(profile: EnrollmentProfile = {}): Promise<
    | { status: "pending"; code: string; verificationUrl: string; expiresAt: number }
    | { status: "enrolled"; instanceId: string; name?: string }
  > {
    const brokerUrl = await this.brokerUrl();
    if (!brokerUrl) {
      throw new PaymentsError(
        400,
        "broker_url_required",
        "Set MULTIVIBE_MARKETPLACE_URL or the broker URL in the payments settings.",
      );
    }
    const ticket = await startBrokerEnrollment(brokerUrl, {
      profile,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    });
    const pending: PendingEnrollment = {
      code: ticket.code,
      deviceCode: ticket.deviceCode,
      expiresAt: ticket.expiresAt,
      verificationUrl: ticket.verificationUrl,
    };
    this.credentials = {
      version: 1,
      brokerUrl,
      ...(this.credentials?.instanceId ? { instanceId: this.credentials.instanceId } : {}),
      ...(this.credentials?.secret ? { secret: this.credentials.secret } : {}),
      pending,
    };
    await writeCredentials(this.credentialsPath, this.credentials);
    // A self-serve broker approves on creation: finish immediately instead of
    // asking the admin to open a second page and poll by hand.
    if (ticket.autoApproved) {
      const done = await this.pollEnrollment();
      if (done.status !== "enrolled" || !done.instanceId) {
        throw new PaymentsError(
          409,
          "enrollment_incomplete",
          "The marketplace did not approve this instance. Try again.",
        );
      }
      return {
        status: "enrolled",
        instanceId: done.instanceId,
        ...(done.name ? { name: done.name } : {}),
      };
    }
    return {
      status: "pending",
      code: ticket.code,
      // The device code stays server-side: the browser only needs the short code.
      verificationUrl: ticket.verificationUrl,
      expiresAt: ticket.expiresAt,
    };
  }

  async pollEnrollment(): Promise<{
    status: "pending" | "enrolled";
    instanceId?: string;
    name?: string;
    expiresAt?: number;
  }> {
    const credentials = await this.credentialsValue();
    if (!credentials?.pending) {
      throw new PaymentsError(409, "no_pending_enrollment", "Start an enrollment first.");
    }
    const pending = credentials.pending;
    let result: Awaited<ReturnType<typeof pollBrokerEnrollment>>;
    try {
      result = await pollBrokerEnrollment(credentials.brokerUrl, pending.code, pending.deviceCode, {
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs,
      });
    } catch (error) {
      if (error instanceof BrokerClientError && error.code === "enrollment_expired") {
        await this.clearEnrollment();
      }
      throw error;
    }
    if (result.status === "pending") {
      return { status: "pending", expiresAt: result.expiresAt };
    }
    if (result.consumed || !result.instanceSecret) {
      throw new PaymentsError(
        409,
        "enrollment_consumed",
        "The broker already handed out this secret. Restart the enrollment if it was lost.",
      );
    }
    this.credentials = {
      version: 1,
      brokerUrl: credentials.brokerUrl,
      instanceId: result.instanceId,
      secret: result.instanceSecret,
    };
    await writeCredentials(this.credentialsPath, this.credentials);
    const client = new BrokerClient({
      baseUrl: credentials.brokerUrl,
      secret: result.instanceSecret,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    });
    const instance = await client.getInstance().catch(() => undefined);
    await this.patchSettings({
      enabled: true,
      brokerUrl: credentials.brokerUrl,
      instanceId: result.instanceId,
      ...(instance ? { commissionBps: instance.instance.commissionBps, currency: instance.instance.currency } : {}),
    });
    return {
      status: "enrolled",
      instanceId: result.instanceId,
      ...(instance ? { name: instance.instance.name } : {}),
    };
  }

  async clearEnrollment(): Promise<void> {
    const credentials = await this.credentialsValue();
    if (!credentials) return;
    if (credentials.secret && credentials.instanceId) {
      const { pending: _pending, ...rest } = credentials;
      this.credentials = rest;
      await writeCredentials(this.credentialsPath, rest);
      return;
    }
    // Only a pending enrollment exists: remove the file instead of leaving a
    // record that `readCredentials` would reject on the next start.
    this.credentials = null;
    await deleteCredentials(this.credentialsPath);
  }

  /** Forget the instance credentials (disconnect). */
  async disconnect(): Promise<void> {
    this.credentials = null;
    this.connectSnapshot = undefined;
    await deleteCredentials(this.credentialsPath);
    await this.patchSettings({
      enabled: false,
      instanceId: undefined,
      connect: undefined,
    });
  }

  // --- Connect -------------------------------------------------------------

  async connectOnboarding(
    options: { email?: string; origin?: string } = {},
  ): Promise<{ url: string }> {
    const client = await this.client();
    const base = stripeRedirectOrigin(options.origin);
    const result = await client.connectOnboarding({
      ...(base
        ? {
            returnUrl: `${base}/?tab=payments&connect=return`,
            refreshUrl: `${base}/?tab=payments&connect=refresh`,
          }
        : {}),
      ...(options.email ? { email: options.email } : {}),
    });
    await this.patchSettings({
      enabled: true,
      connect: {
        status: "pending",
        chargesEnabled: false,
        payoutsEnabled: false,
        requirementsDue: [],
        verificationPending: false,
        accountId: result.accountId,
        updatedAt: this.now(),
      },
    });
    this.connectSnapshot = undefined;
    return { url: result.url };
  }

  async refreshConnect(options: { loginLink?: boolean } = {}): Promise<BrokerConnectStatus> {
    const credentials = await this.credentialsValue();
    if (!credentials?.secret) return emptyConnect();
    const client = await this.client();
    const status = await client.connectStatus({
      refresh: true,
      loginLink: options.loginLink === true,
    });
    await this.patchSettings({
      connect: {
        status: status.status,
        chargesEnabled: status.chargesEnabled,
        payoutsEnabled: status.payoutsEnabled,
        requirementsDue: status.requirementsDue,
        verificationPending: status.verificationPending === true,
        ...(status.accountId ? { accountId: status.accountId } : {}),
        updatedAt: status.updatedAt ?? this.now(),
      },
      ...(status.chargesEnabled ? { enabled: true } : {}),
    });
    // A fresh value from the broker supersedes the dashboard snapshot.
    this.connectSnapshot = { value: status, expiresAt: this.now() + CONNECT_STATUS_CACHE_MS };
    return status;
  }

  // --- Packs ---------------------------------------------------------------

  async listPacks(): Promise<PaymentPack[]> {
    const settings = await this.settings();
    return (settings.packs ?? []).filter((pack) => pack.enabled !== false);
  }

  async setPacks(packs: PaymentPack[]): Promise<PaymentPack[]> {
    const settings = await this.patchSettings({ packs });
    return settings.packs;
  }

  /** Admin-editable settings (packs, currency, broker URL, master switch). */
  async updateSettings(patch: Partial<PaymentsSettings>): Promise<PaymentsSettings> {
    return this.patchSettings(patch);
  }

  // --- Checkout ------------------------------------------------------------

  async checkout(
    userId: string,
    packId: string,
    origin: string,
  ): Promise<{
    url: string;
    sessionId: string;
    paymentId: string;
    amountCents: number;
    feeCents: number;
    netCents: number;
    currency: string;
  }> {
    const settings = await this.settings();
    if (!settings.enabled) {
      throw new PaymentsError(409, "payments_disabled", "Marketplace billing is disabled.");
    }
    const user = await this.store.findUser(userId);
    if (!user || user.status !== "active") {
      throw new PaymentsError(403, "inactive_user", "This account cannot buy credit.");
    }
    const pack = (settings.packs ?? []).find(
      (candidate) => candidate.id === packId && candidate.enabled !== false,
    );
    if (!pack) throw new PaymentsError(404, "pack_not_found", "Unknown credit pack.");
    if (
      !Number.isInteger(pack.amountCents) ||
      pack.amountCents < 50 ||
      pack.amountCents > 1_000_000 ||
      !Number.isFinite(pack.creditUsd) ||
      pack.creditUsd <= 0
    ) {
      throw new PaymentsError(400, "invalid_pack", "This pack is misconfigured.");
    }
    const client = await this.client();
    const base = trimTrailingSlashes(origin);
    const request: CheckoutRequest = {
      packId: pack.id,
      amountCents: pack.amountCents,
      currency: (pack.currency || settings.currency || "EUR").toUpperCase(),
      creditUsd: pack.creditUsd + (pack.bonusUsd ?? 0),
      userRef: user.id,
      ...(user.email ? { customerEmail: user.email } : {}),
      successUrl: `${base}/?tab=billing&checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${base}/?tab=billing&checkout=cancelled`,
      kind: "topup",
      productName: pack.label || `${pack.creditUsd.toFixed(2)} USD credit`,
    };
    return client.createCheckout(request);
  }

  // --- Subscriptions -------------------------------------------------------

  /** The member's live subscription, read from the broker. */
  async subscription(user: User): Promise<BrokerSubscription | null> {
    const settings = await this.settings();
    if (!settings.enabled) return null;
    const client = await this.client();
    const result = await client.subscription(user.id);
    return result.subscription ?? null;
  }

  /**
   * Start a recurring Stripe Checkout for one published plan. The broker owns
   * the Stripe side; the plan only becomes active from the webhook, never from
   * the browser redirect.
   */
  async subscribe(
    user: User,
    planId: string,
    origin: string,
  ): Promise<{ url: string; sessionId: string }> {
    const settings = await this.settings();
    if (!settings.enabled) {
      throw new PaymentsError(409, "payments_disabled", "Marketplace billing is disabled.");
    }
    if (!settings.connect?.chargesEnabled) {
      throw new PaymentsError(409, "not_connected", "This instance cannot charge cards yet.");
    }
    const plan = ((await this.store.getSettings()).subscriptionPlans ?? []).find(
      (candidate) => candidate.id === planId && candidate.enabled !== false,
    );
    if (!plan) throw new PaymentsError(404, "plan_not_found", "Unknown subscription plan.");
    const amountCents = subscriptionChargeCents(plan);
    if (!amountCents) {
      throw new PaymentsError(400, "plan_not_priced", "This plan has no price yet.");
    }
    const existing = await this.subscription(user).catch(() => null);
    if (existing) {
      throw new PaymentsError(
        409,
        "already_subscribed",
        "This member already has a subscription.",
      );
    }
    const base = trimTrailingSlashes(origin);
    const client = await this.client();
    const checkout: CheckoutRequest = {
      amountCents,
      currency: (settings.currency || "EUR").toUpperCase(),
      userRef: user.id,
      ...(user.email ? { customerEmail: user.email } : {}),
      successUrl: `${base}/?tab=billing&checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${base}/?tab=billing&checkout=cancelled`,
      kind: "subscription",
      planRef: plan.id,
      interval: "month",
      productName: plan.name,
    };
    const session = await client.createCheckout(checkout);
    return { url: session.url, sessionId: session.sessionId };
  }

  /** Stop future renewals; the period already paid for stays usable. */
  async cancelSubscription(user: User): Promise<BrokerSubscription> {
    const current = await this.subscription(user);
    if (!current) {
      throw new PaymentsError(404, "subscription_not_found", "There is no active subscription.");
    }
    if (current.status === "canceled") {
      throw new PaymentsError(409, "subscription_canceled", "This subscription is already canceled.");
    }
    const client = await this.client();
    const result = await client.cancelSubscription(current.id);
    return result.subscription;
  }

  /**
   * Apply one broker subscription event to the member plan. Replaying the same
   * event rewrites the same plan, so the outbox stays at-least-once safe.
   */
  private async applySubscriptionEvent(
    type: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const userId = String(payload.userRef ?? "");
    const planId = String(payload.planRef ?? "");
    const subscriptionId = String(payload.id ?? "");
    if (!userId || !subscriptionId) return;
    const user = await this.store.findUser(userId);
    if (!user) return;
    const now = this.now();
    const currentPeriodEnd = Number(payload.currentPeriodEnd ?? 0) || undefined;
    const rawStatus = String(payload.status ?? "active");
    const status: UserSubscriptionState["status"] = (
      ["active", "past_due", "unpaid", "incomplete", "canceled"] as const
    ).includes(rawStatus as UserSubscriptionState["status"])
      ? (rawStatus as UserSubscriptionState["status"])
      : "active";
    const state: UserSubscriptionState = {
      id: subscriptionId,
      planId,
      status,
      cancelAtPeriodEnd: payload.cancelAtPeriodEnd === true,
      ...(currentPeriodEnd ? { currentPeriodEnd } : {}),
      ...(payload.interval === "year" || payload.interval === "month"
        ? { interval: payload.interval }
        : {}),
      ...(typeof payload.amountCents === "number" ? { amountCents: payload.amountCents } : {}),
      ...(typeof payload.currency === "string" ? { currency: payload.currency } : {}),
    };
    const paidPeriodRunning = currentPeriodEnd !== undefined && currentPeriodEnd > now;
    if (type === "subscription.canceled" && !paidPeriodRunning) {
      // The subscription ended: the carried remainder is forfeited with it.
      await this.store.patchUser(userId, { plan: { mode: "usage" }, carryUsd: undefined });
      return;
    }
    const plan = ((await this.store.getSettings()).subscriptionPlans ?? []).find(
      (candidate) => candidate.id === planId,
    );
    if (!plan) {
      // The plan was removed while the subscription runs: keep the windows the
      // member still pays for and only track the billing state.
      if (user.plan?.mode === "subscription") {
        await this.store.patchUser(userId, { plan: { ...user.plan, subscription: state } });
      }
      return;
    }
    const next: UserPlan = { ...subscriptionPlanToUserPlan(plan), subscription: state };
    await this.store.patchUser(userId, { plan: next });
  }

  // --- Events and credit ---------------------------------------------------

  async syncEvents(): Promise<{ applied: number; cursor: number }> {
    if (this.syncing) return this.syncing;
    this.syncing = this.syncEventsOnce().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  private async syncEventsOnce(): Promise<{ applied: number; cursor: number }> {
    const settings = await this.settings();
    if (!settings.enabled) return { applied: 0, cursor: settings.lastEventCursor ?? 0 };
    const credentials = await this.credentialsValue();
    if (!credentials?.secret) return { applied: 0, cursor: settings.lastEventCursor ?? 0 };
    const client = await this.client();
    let cursor = settings.lastEventCursor ?? 0;
    let applied = 0;
    let failure: unknown;
    for (let page = 0; page < 20; page += 1) {
      let batch: Awaited<ReturnType<BrokerClient["listEvents"]>>;
      try {
        batch = await client.listEvents(cursor, 100);
      } catch (error) {
        failure = error;
        break;
      }
      for (const event of batch.events) {
        if (event.seq <= cursor) continue;
        try {
          await this.applyEvent(event);
        } catch (error) {
          failure = error;
          break;
        }
        cursor = event.seq;
        applied += 1;
      }
      if (failure || !batch.hasMore) break;
    }
    await this.patchSettings({ lastEventCursor: cursor, lastSyncAt: this.now() });
    if (failure) throw failure;
    return { applied, cursor };
  }

  private async applyEvent(event: BrokerEvent): Promise<void> {
    const payload = event.payload;
    switch (event.type) {
      case "payment.succeeded": {
        const userId = String(payload.userRef ?? "");
        const paymentId = String(payload.paymentId ?? "");
        const creditUsd = Number(payload.creditUsd ?? 0);
        if (!userId || !paymentId || !Number.isFinite(creditUsd) || creditUsd <= 0) return;
        const user = await this.store.findUser(userId);
        if (!user) return;
        const applied = await this.store.creditWalletFromPayment(userId, {
          paymentId,
          creditUsd,
          actor: "stripe",
          note: moneyNote({
            amountCents: Number(payload.amountCents ?? 0),
            currency: String(payload.currency ?? "EUR"),
          }),
        });
        // Settle the dashboard state of the auto top-up this payment funded.
        if (applied?.applied) {
          this.store.markAutoRechargePayment(userId, paymentId, "succeeded");
        }
        return;
      }
      case "payment.failed": {
        const userId = String(payload.userRef ?? "");
        const paymentId = String(payload.paymentId ?? "");
        if (userId && paymentId) {
          this.store.markAutoRechargePayment(userId, paymentId, "failed");
        }
        return;
      }
      case "payment.refunded":
      case "payment.disputed": {
        const userId = String(payload.userRef ?? "");
        const paymentId = String(payload.paymentId ?? "");
        const amountCents = Number(payload.amountCents ?? 0);
        const refundedCents = Number(payload.refundedCents ?? 0);
        if (!userId || !paymentId || !Number.isFinite(amountCents) || amountCents <= 0) return;
        const user = await this.store.findUser(userId);
        if (!user) return;
        await this.store.refundWalletFromPayment(userId, {
          paymentId,
          amountCents,
          refundedCents,
          disputed: event.type === "payment.disputed",
          actor: "stripe",
          note: event.type === "payment.disputed" ? "Stripe dispute" : "Stripe refund",
        });
        return;
      }
      case "subscription.activated":
      case "subscription.updated":
      case "subscription.renewed":
      case "subscription.canceled": {
        await this.applySubscriptionEvent(event.type, payload);
        return;
      }
      case "connect.updated": {
        const chargesEnabled = payload.chargesEnabled === true;
        await this.patchSettings({
          connect: {
            status:
              payload.status === "active" || payload.status === "restricted" || payload.status === "pending"
                ? payload.status
                : chargesEnabled
                  ? "active"
                  : "pending",
            chargesEnabled,
            payoutsEnabled: payload.payoutsEnabled === true,
            requirementsDue: Array.isArray(payload.requirementsDue)
              ? payload.requirementsDue.map(String)
              : [],
            verificationPending: payload.verificationPending === true,
            updatedAt: this.now(),
          },
          ...(chargesEnabled ? { enabled: true } : {}),
        });
        return;
      }
      default:
        // checkout.expired and unknown future events need no local write.
        return;
    }
  }

  /**
   * Verified status of one checkout. The browser return calls this instead of
   * trusting the redirect: any paid-but-uncredited state is applied through
   * the same idempotent path.
   */
  async paymentStatus(sessionId: string, expectedUserId?: string): Promise<{
    payment: PublicPayment;
    walletUsd: number;
  }> {
    const client = await this.client();
    let result: { payment: BrokerPayment };
    try {
      result = await client.getPayment(sessionId);
    } catch (error) {
      if (error instanceof BrokerClientError && error.status === 404) {
        throw new PaymentsError(404, "not_found", "Unknown checkout session.");
      }
      throw error;
    }
    if (expectedUserId && result.payment.userRef !== expectedUserId) {
      throw new PaymentsError(404, "not_found", "Unknown checkout session.");
    }
    if (result.payment.status === "paid" && result.payment.creditUsd) {
      const user = await this.store.findUser(result.payment.userRef);
      if (user) {
        await this.store.creditWalletFromPayment(result.payment.userRef, {
          paymentId: result.payment.paymentId,
          creditUsd: result.payment.creditUsd,
          actor: "stripe",
          note: moneyNote(result.payment),
        });
      }
    }
    await this.syncEvents();
    const user = await this.store.findUser(result.payment.userRef);
    return {
      payment: publicPayment(result.payment),
      walletUsd: user?.walletUsd ?? 0,
    };
  }

  async history(userId: string, limit = 25): Promise<PublicPayment[]> {
    const credentials = await this.credentialsValue();
    if (!credentials?.secret) return [];
    const client = await this.client();
    const { payments } = await client.listPayments(0, 200);
    return payments
      .filter((payment) => payment.userRef === userId)
      .slice(0, limit)
      .map(publicPayment);
  }

  async memberBilling(user: User): Promise<MemberBilling> {
    const settings = await this.settings();
    const view: PublicUser = publicUser(user);
    return {
      enabled: settings.enabled,
      connected: Boolean(settings.connect?.chargesEnabled),
      currency: settings.currency,
      walletUsd: view.walletUsd ?? 0,
      ...(view.usage.remainingCreditUsd !== undefined
        ? { remainingCreditUsd: view.usage.remainingCreditUsd }
        : {}),
      ...(view.carryUsd !== undefined ? { carryUsd: view.carryUsd } : {}),
      packs: settings.enabled ? await this.listPacks() : [],
      plans: settings.enabled
        ? ((await this.store.getSettings()).subscriptionPlans ?? [])
            .filter((plan) => plan.enabled !== false)
            .map(memberPlanView)
        : [],
      subscription: settings.enabled
        ? await this.subscription(user).catch(() => null)
        : null,
      payments: await this.history(user.id).catch(() => []),
      connect: settings.connect ?? emptyConnect(),
      paymentMethod: await this.savedPaymentMethod(user.id),
    };
  }

  /** Dashboard hint only: a Stripe hiccup must not break the credit page. */
  async savedPaymentMethod(
    userId: string,
  ): Promise<{ saved: boolean; brand?: string; last4?: string }> {
    try {
      const client = await this.client();
      return await client.paymentMethod(userId);
    } catch {
      return { saved: false };
    }
  }

  /**
   * Charge the member's saved card for the pack their policy selected.
   *
   * Called by the account store when credit crosses the member's threshold.
   * Every failure is reported as a value, never thrown: a declined card must
   * not break quota accounting or retry on every request.
   */
  async autoRecharge(
    userId: string,
    attemptId: string,
  ): Promise<{ status: "pending" | "succeeded" | "failed"; paymentId?: string; reason?: string }> {
    const settings = await this.settings();
    if (!settings.enabled) return { status: "failed", reason: "payments_disabled" };
    const user = await this.store.findUser(userId);
    if (!user || user.status !== "active") {
      return { status: "failed", reason: "inactive_user" };
    }
    const policy = autoRechargeSettings(user);
    if (!policy.enabled || !policy.packId) {
      return { status: "failed", reason: "not_configured" };
    }
    const pack = (settings.packs ?? []).find(
      (candidate) => candidate.id === policy.packId && candidate.enabled !== false,
    );
    if (!pack) return { status: "failed", reason: "pack_not_found" };
    if (
      !Number.isInteger(pack.amountCents) ||
      pack.amountCents < 50 ||
      pack.amountCents > 1_000_000 ||
      !Number.isFinite(pack.creditUsd) ||
      pack.creditUsd <= 0
    ) {
      return { status: "failed", reason: "invalid_pack" };
    }
    try {
      const client = await this.client();
      const result = await client.autoRecharge({
        attemptId,
        packId: pack.id,
        amountCents: pack.amountCents,
        currency: (pack.currency || settings.currency || "EUR").toUpperCase(),
        creditUsd: pack.creditUsd + (pack.bonusUsd ?? 0),
        userRef: user.id,
        ...(user.email ? { customerEmail: user.email } : {}),
        productName: pack.label || `${pack.creditUsd.toFixed(2)} USD credit`,
      });
      if (result.status === "succeeded") {
        return { status: "succeeded", paymentId: result.paymentId };
      }
      if (result.status === "processing") {
        return { status: "pending", paymentId: result.paymentId };
      }
      return {
        status: "failed",
        paymentId: result.paymentId,
        reason:
          result.status === "requires_action" ? "authentication_required" : "declined",
      };
    } catch (error) {
      if (error instanceof BrokerClientError) {
        return { status: "failed", reason: error.code };
      }
      return { status: "failed", reason: "broker_unavailable" };
    }
  }

  // --- Admin operations ----------------------------------------------------

  async refund(
    paymentId: string,
    options: { amountCents?: number; refundApplicationFee?: boolean } = {},
  ): Promise<{ payment: PublicPayment; refundId: string; amountCents: number }> {
    const client = await this.client();
    const result = await client.refund({
      paymentId,
      ...(options.amountCents ? { amountCents: options.amountCents } : {}),
      refundApplicationFee: options.refundApplicationFee === true,
    });
    await this.syncEvents().catch(() => undefined);
    return {
      payment: publicPayment(result.payment),
      refundId: result.refundId,
      amountCents: result.amountCents,
    };
  }

  async earnings(): Promise<Awaited<ReturnType<BrokerClient["earnings"]>>> {
    const client = await this.client();
    return client.earnings();
  }

  async listPayments(limit = 50): Promise<PublicPayment[]> {
    const client = await this.client();
    const { payments } = await client.listPayments(0, limit);
    return payments.map(publicPayment);
  }

  /**
   * Daily safety net: re-read recent sessions so a missed event or a lost
   * cursor cannot leave a paid member uncredited. Every write is idempotent.
   */
  async reconcile(): Promise<{ checked: number; credited: number; refunded: number }> {
    const credentials = await this.credentialsValue();
    if (!credentials?.secret) return { checked: 0, credited: 0, refunded: 0 };
    const client = await this.client();
    const since = this.now() - 7 * 24 * 60 * 60 * 1000;
    const { payments } = await client.listPayments(since, 500);
    let credited = 0;
    let refunded = 0;
    for (const payment of payments) {
      const user = await this.store.findUser(payment.userRef);
      if (!user) continue;
      if (payment.status === "paid" && payment.creditUsd) {
        const result = await this.store.creditWalletFromPayment(payment.userRef, {
          paymentId: payment.paymentId,
          creditUsd: payment.creditUsd,
          actor: "stripe-reconcile",
          note: moneyNote(payment),
        });
        if (result?.applied) credited += 1;
      }
      if (
        (payment.status === "refunded" || payment.status === "disputed") &&
        (payment.refundedCents ?? 0) > 0
      ) {
        const result = await this.store.refundWalletFromPayment(payment.userRef, {
          paymentId: payment.paymentId,
          amountCents: payment.amountCents,
          refundedCents: payment.refundedCents ?? payment.amountCents,
          disputed: payment.status === "disputed",
          actor: "stripe-reconcile",
          note: payment.status === "disputed" ? "Stripe dispute" : "Stripe refund",
        });
        if (result?.applied) refunded += 1;
      }
    }
    await this.syncEvents().catch(() => undefined);
    await this.patchSettings({ lastSyncAt: this.now() });
    return { checked: payments.length, credited, refunded };
  }

  /** `true` when the poller has work to do. */
  async shouldPoll(): Promise<boolean> {
    const settings = await this.settings();
    if (!settings.enabled) return false;
    const credentials = await this.credentialsValue();
    return Boolean(credentials?.secret);
  }
}

export function publicPayment(payment: BrokerPayment): PublicPayment {
  // Receipt links are opened in the member's browser; only keep HTTPS URLs.
  const receiptUrl = (value: string | undefined) =>
    value && /^https:\/\//i.test(value) ? value : undefined;
  const invoiceUrl = receiptUrl(payment.invoiceUrl);
  const invoicePdf = receiptUrl(payment.invoicePdf);
  return {
    paymentId: payment.paymentId,
    ...(payment.sessionId ? { sessionId: payment.sessionId } : {}),
    userRef: payment.userRef,
    kind: payment.kind,
    status: payment.status,
    amountCents: payment.amountCents,
    feeCents: payment.feeCents,
    netCents: payment.netCents,
    currency: payment.currency,
    ...(payment.creditUsd !== undefined ? { creditUsd: payment.creditUsd } : {}),
    ...(payment.planRef ? { planRef: payment.planRef } : {}),
    createdAt: payment.createdAt,
    ...(payment.paidAt ? { paidAt: payment.paidAt } : {}),
    ...(payment.refundedCents ? { refundedCents: payment.refundedCents } : {}),
    ...(invoiceUrl ? { invoiceUrl } : {}),
    ...(invoicePdf ? { invoicePdf } : {}),
  };
}

export function emptyConnect(): BrokerConnectStatus {
  return {
    status: "not_connected",
    chargesEnabled: false,
    payoutsEnabled: false,
    requirementsDue: [],
    verificationPending: false,
  };
}

/** Background outbox poller. Timers are unref'd so tests and CLIs can exit. */
export function startPaymentsPoller(
  service: PaymentsService,
  options: { intervalMs?: number; now?: () => number } = {},
): { stop: () => void; tick: () => Promise<void> } {
  const intervalMs = options.intervalMs ?? MARKETPLACE_POLL_INTERVAL_MS;
  const now = options.now ?? Date.now;
  let lastReconcile = 0;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (!(await service.shouldPoll())) return;
      await service.syncEvents();
      if (now() - lastReconcile > 24 * 60 * 60 * 1000) {
        lastReconcile = now();
        await service.reconcile();
      }
    } catch (error) {
      console.warn(
        `[payments] sync failed: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref?.();
  return {
    stop: () => clearInterval(timer),
    tick,
  };
}
