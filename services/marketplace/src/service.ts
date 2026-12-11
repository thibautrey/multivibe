import crypto from "node:crypto";
import {
  bodySignature,
  enrollmentCode,
  openSecret,
  randomToken,
  sealSecret,
  sha256,
} from "./crypto.js";
import { MarketplaceStore, newId } from "./store.js";
import type {
  StripeGateway,
  StripeCheckoutSession,
  StripePaymentIntent,
} from "./stripe.js";
import type {
  ConnectAccount,
  Enrollment,
  Instance,
  InstanceView,
  Mandate,
  Payment,
  PaymentKind,
  StripeEventRecord,
  Subscription,
  SubscriptionStatus,
  SubscriptionView,
} from "./types.js";

export const DEFAULT_COMMISSION_BPS = 500;
export const MIN_TOPUP_CENTS = 50;
export const MAX_TOPUP_CENTS = 1_000_000;
export const MAX_CREDIT_USD = 100_000;
const ENROLLMENT_TTL_MS = 10 * 60 * 1000;
const ROTATION_WINDOW_MS = 24 * 60 * 60 * 1000;

export class BrokerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BrokerError";
  }
}

export type BrokerOptions = {
  store: MarketplaceStore;
  stripe: StripeGateway;
  publicUrl: string;
  livemode: boolean;
  encryptionKey?: string;
  commissionBps?: number;
  /**
   * Self-serve enrollment: claim the ticket as soon as it is created so the
   * instance can finish in a single click. The operator token still guards
   * every other operator route.
   */
  autoApproveEnrollment?: boolean;
  now?: () => number;
};

export type EnrollmentTicket = {
  code: string;
  deviceCode: string;
  verificationUrl: string;
  expiresAt: number;
  /** True when the broker already claimed the ticket on creation. */
  autoApproved?: boolean;
};

/** Optional instance profile supplied with a self-serve enrollment. */
export type EnrollmentProfile = {
  name?: string;
  email?: string;
  country?: string;
  currency?: string;
};

export type ConnectStatus = {
  status: "not_connected" | "pending" | "restricted" | "active";
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  requirementsDue: string[];
  verificationPending?: boolean;
  accountId?: string;
  dashboardUrl?: string;
  updatedAt?: number;
};

export type PaymentView = {
  paymentId: string;
  sessionId?: string;
  kind: PaymentKind;
  status: Payment["status"];
  amountCents: number;
  feeCents: number;
  netCents: number;
  currency: string;
  creditUsd?: number;
  userRef: string;
  planRef?: string;
  interval?: "month" | "year";
  packId?: string;
  livemode: boolean;
  createdAt: number;
  paidAt?: number;
  refundedCents?: number;
  /** Stripe-hosted invoice and PDF for the member's purchase. */
  invoiceUrl?: string;
  invoicePdf?: string;
};

export function subscriptionView(subscription: Subscription): SubscriptionView {
  return {
    id: subscription.id,
    userRef: subscription.userRef,
    planRef: subscription.planRef,
    status: subscription.status,
    cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
    ...(subscription.currentPeriodEnd
      ? { currentPeriodEnd: subscription.currentPeriodEnd }
      : {}),
    interval: subscription.interval,
    amountCents: subscription.amountCents,
    currency: subscription.currency,
    paidPeriods: subscription.paidPeriods,
    createdAt: subscription.createdAt,
    updatedAt: subscription.updatedAt,
    ...(subscription.canceledAt ? { canceledAt: subscription.canceledAt } : {}),
  };
}

/** Stripe statuses mapped onto the small set the broker stores. */
function subscriptionStatus(value: unknown): SubscriptionStatus {
  switch (value) {
    case "active":
    case "trialing":
      return "active";
    case "past_due":
      return "past_due";
    case "unpaid":
      return "unpaid";
    case "canceled":
      return "canceled";
    default:
      return "incomplete";
  }
}

/**
 * `current_period_end` unchanged here as epoch seconds: it lives on the
 * subscription or, in recent API versions, on its first item.
 */
function stripePeriodEnd(object: Record<string, unknown>): number | undefined {
  if (typeof object.current_period_end === "number") {
    return object.current_period_end * 1000;
  }
  const items = (object.items ?? {}) as Record<string, unknown>;
  const first = Array.isArray(items.data)
    ? ((items.data as Record<string, unknown>[])[0] ?? {})
    : {};
  return typeof first.current_period_end === "number"
    ? first.current_period_end * 1000
    : undefined;
}

const round = (value: number) => Math.round(value);

function clampText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

export function instanceView(instance: Instance): InstanceView {
  return {
    id: instance.id,
    name: instance.name,
    status: instance.status,
    commissionBps: instance.commissionBps,
    currency: instance.currency,
    country: instance.country,
    chargeMode: instance.chargeMode,
    livemode: instance.livemode,
    createdAt: instance.createdAt,
  };
}

export function paymentView(payment: Payment): PaymentView {
  return {
    paymentId: payment.id,
    ...(payment.sessionId ? { sessionId: payment.sessionId } : {}),
    kind: payment.kind,
    status: payment.status,
    amountCents: payment.amountCents,
    feeCents: payment.feeCents,
    netCents: payment.amountCents - payment.feeCents,
    currency: payment.currency,
    ...(payment.creditUsd !== undefined ? { creditUsd: payment.creditUsd } : {}),
    userRef: payment.userRef,
    ...(payment.planRef ? { planRef: payment.planRef } : {}),
    ...(payment.interval ? { interval: payment.interval } : {}),
    ...(payment.packId ? { packId: payment.packId } : {}),
    livemode: payment.livemode,
    createdAt: payment.createdAt,
    ...(payment.paidAt ? { paidAt: payment.paidAt } : {}),
    ...(payment.refundedCents ? { refundedCents: payment.refundedCents } : {}),
    ...(payment.invoiceUrl ? { invoiceUrl: payment.invoiceUrl } : {}),
    ...(payment.invoicePdf ? { invoicePdf: payment.invoicePdf } : {}),
  };
}

export class MarketplaceBroker {
  private readonly store: MarketplaceStore;
  private readonly stripe: StripeGateway;
  private readonly publicUrl: string;
  private readonly livemode: boolean;
  private readonly encryptionKey?: string;
  private readonly defaultCommissionBps: number;
  private readonly autoApproveEnrollment: boolean;
  private readonly now: () => number;

  constructor(options: BrokerOptions) {
    this.store = options.store;
    this.stripe = options.stripe;
    this.publicUrl = options.publicUrl.replace(/\/+$/, "");
    this.livemode = options.livemode;
    this.encryptionKey = options.encryptionKey;
    this.defaultCommissionBps = options.commissionBps ?? DEFAULT_COMMISSION_BPS;
    this.autoApproveEnrollment = options.autoApproveEnrollment === true;
    this.now = options.now ?? Date.now;
  }

  // --- Enrollment ----------------------------------------------------------

  async startEnrollment(profile: EnrollmentProfile = {}): Promise<EnrollmentTicket> {
    const now = this.now();
    const code = enrollmentCode();
    const deviceCode = randomToken(32);
    const enrollment: Enrollment = {
      id: newId("enr"),
      code,
      deviceCodeHash: sha256(deviceCode),
      status: "pending",
      expiresAt: now + ENROLLMENT_TTL_MS,
      createdAt: now,
    };
    await this.store.createEnrollment(enrollment);
    const ticket: EnrollmentTicket = {
      code,
      deviceCode,
      verificationUrl: `${this.publicUrl}/enroll?code=${encodeURIComponent(code)}`,
      expiresAt: enrollment.expiresAt,
    };
    if (this.autoApproveEnrollment) {
      // The instance is the merchant of record and Stripe KYC gates payouts,
      // so joining is self-serve. Operators that need a manual gate set
      // MARKETPLACE_AUTO_APPROVE=false and keep the /enroll page.
      await this.claimEnrollment(code, profile);
      ticket.autoApproved = true;
    }
    return ticket;
  }

  /** Operator action from the browser page. */
  async claimEnrollment(
    code: string,
    input: EnrollmentProfile,
  ): Promise<{ instanceId: string; name: string; status: string }> {
    const now = this.now();
    const enrollment = this.store.findEnrollmentByCode(code.trim().toUpperCase());
    if (!enrollment) throw new BrokerError(404, "enrollment_not_found", "Unknown code.");
    if (enrollment.status !== "pending") {
      throw new BrokerError(409, "enrollment_already_claimed", "This code was already used.");
    }
    if (enrollment.expiresAt < now) {
      throw new BrokerError(410, "enrollment_expired", "This code has expired.");
    }
    const name = clampText(input.name, 120) ?? "MultiVibe";
    const country = (clampText(input.country, 2) ?? "FR").toUpperCase();
    const currency = (clampText(input.currency, 3) ?? "EUR").toUpperCase();
    const secret = randomToken(32);
    const instance: Instance = {
      id: newId("ins"),
      name,
      ...(clampText(input.email, 200) ? { ownerEmail: clampText(input.email, 200) } : {}),
      secretHash: sha256(secret),
      secretSealed: sealSecret(secret, this.encryptionKey),
      status: "active",
      chargeMode: "direct",
      commissionBps: this.defaultCommissionBps,
      currency,
      country,
      livemode: this.livemode,
      createdAt: now,
    };
    await this.store.createInstance(instance);
    await this.store.updateEnrollment(enrollment.id, {
      status: "approved",
      instanceId: instance.id,
      secretSealed: sealSecret(secret, this.encryptionKey),
      requestedName: name,
      approvedAt: now,
    });
    return { instanceId: instance.id, name, status: "approved" };
  }

  /**
   * The instance polls with its long device code. The secret is handed out
   * exactly once; afterwards polling only reports the identity.
   */
  async pollEnrollment(
    code: string,
    deviceCode: string,
  ): Promise<
    | { status: "pending"; expiresAt: number }
    | { status: "approved"; consumed: boolean; instanceId: string; instanceSecret?: string }
  > {
    const enrollment = this.store.findEnrollmentByCode(code.trim().toUpperCase());
    if (!enrollment) throw new BrokerError(404, "enrollment_not_found", "Unknown code.");
    if (enrollment.deviceCodeHash !== sha256(deviceCode)) {
      throw new BrokerError(403, "invalid_device_code", "Invalid device code.");
    }
    if (enrollment.status === "pending") {
      if (enrollment.expiresAt < this.now()) {
        throw new BrokerError(410, "enrollment_expired", "This code has expired.");
      }
      return { status: "pending", expiresAt: enrollment.expiresAt };
    }
    if (!enrollment.instanceId) {
      throw new BrokerError(409, "enrollment_incomplete", "Enrollment is incomplete.");
    }
    if (enrollment.status === "consumed" || enrollment.consumedAt) {
      return { status: "approved", consumed: true, instanceId: enrollment.instanceId };
    }
    const secret = enrollment.secretSealed
      ? openSecret(enrollment.secretSealed, this.encryptionKey)
      : "";
    await this.store.updateEnrollment(enrollment.id, {
      status: "consumed",
      secretSealed: undefined,
      consumedAt: this.now(),
    });
    return {
      status: "approved",
      consumed: false,
      instanceId: enrollment.instanceId,
      instanceSecret: secret,
    };
  }

  // --- Instance authentication --------------------------------------------

  authenticate(secret: string): Instance | undefined {
    const hash = sha256(secret);
    const direct = this.store.findInstanceBySecretHash(hash);
    if (direct) return direct;
    const rotated = this.store
      .listInstances()
      .find(
        (instance) =>
          instance.prevSecretHash === hash &&
          (instance.prevSecretUntil ?? 0) > this.now(),
      );
    return rotated;
  }

  requireInstance(secret: string): Instance {
    const instance = this.authenticate(secret);
    if (!instance) throw new BrokerError(401, "unauthorized", "Unknown instance secret.");
    if (instance.livemode !== this.livemode) {
      throw new BrokerError(403, "wrong_mode", "This secret belongs to the other Stripe mode.");
    }
    return instance;
  }

  requireActiveInstance(secret: string): Instance {
    const instance = this.requireInstance(secret);
    if (instance.status !== "active") {
      throw new BrokerError(403, "instance_suspended", "This instance is suspended.");
    }
    return instance;
  }

  async rotateSecret(instance: Instance): Promise<{ instanceSecret: string; previousValidUntil: number }> {
    const secret = randomToken(32);
    const previousValidUntil = this.now() + ROTATION_WINDOW_MS;
    await this.store.updateInstance(instance.id, {
      secretHash: sha256(secret),
      secretSealed: sealSecret(secret, this.encryptionKey),
      prevSecretHash: instance.secretHash,
      prevSecretSealed: instance.secretSealed,
      prevSecretUntil: previousValidUntil,
    });
    return { instanceSecret: secret, previousValidUntil };
  }

  // --- Connect -------------------------------------------------------------

  async connectOnboarding(
    instance: Instance,
    input: { returnUrl?: string; refreshUrl?: string; email?: string },
  ): Promise<{ url: string; accountId: string; expiresAt?: number }> {
    let account = this.store.findAccountByInstance(instance.id);
    if (!account) {
      const created = await this.stripe.createAccount(
        {
          displayName: instance.name,
          country: instance.country,
          currency: instance.currency,
          instanceId: instance.id,
          livemode: instance.livemode,
          ...(clampText(input.email, 200) ?? instance.ownerEmail
            ? { email: clampText(input.email, 200) ?? instance.ownerEmail }
            : {}),
        },
        `connect-account-${instance.id}`,
      );
      account = {
        instanceId: instance.id,
        stripeAccountId: created.id,
        chargesEnabled: created.charges_enabled,
        payoutsEnabled: created.payouts_enabled,
        requirementsDue: created.requirements.currently_due,
        verificationPending: created.verification_pending === true,
        ...(created.country ? { country: created.country } : {}),
        livemode: instance.livemode,
        updatedAt: this.now(),
      };
      await this.store.upsertAccount(account);
    }
    const link = await this.stripe.createAccountLink(account.stripeAccountId, {
      returnUrl:
        clampText(input.returnUrl, 500) ??
        `${this.publicUrl}/connect/return?instance=${encodeURIComponent(instance.id)}`,
      refreshUrl:
        clampText(input.refreshUrl, 500) ??
        `${this.publicUrl}/connect/refresh?instance=${encodeURIComponent(instance.id)}`,
    });
    return {
      url: link.url,
      accountId: account.stripeAccountId,
      ...(link.expires_at ? { expiresAt: link.expires_at } : {}),
    };
  }

  async connectStatus(
    instance: Instance,
    options: { loginLink?: boolean; refresh?: boolean } = {},
  ): Promise<ConnectStatus> {
    let account = this.store.findAccountByInstance(instance.id);
    if (account && options.refresh) {
      try {
        const remote = await this.stripe.retrieveAccount(account.stripeAccountId);
        account = {
          ...account,
          chargesEnabled: remote.charges_enabled,
          payoutsEnabled: remote.payouts_enabled,
          requirementsDue: remote.requirements.currently_due,
          verificationPending: remote.verification_pending === true,
          ...(remote.country ? { country: remote.country } : {}),
          livemode: instance.livemode,
          updatedAt: this.now(),
        };
        await this.store.upsertAccount(account);
      } catch (error) {
        // Keep the last known state: a network blip must not revoke billing.
        // Log it, though: a silently failing refresh used to freeze a fully
        // onboarded account in "pending" forever.
        console.warn(
          "[marketplace] connect refresh failed:",
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    if (!account) {
      return {
        status: "not_connected",
        chargesEnabled: false,
        payoutsEnabled: false,
        requirementsDue: [],
        verificationPending: false,
      };
    }
    let dashboardUrl: string | undefined;
    if (options.loginLink && account.chargesEnabled) {
      try {
        dashboardUrl = (await this.stripe.createLoginLink(account.stripeAccountId)).url;
      } catch {
        dashboardUrl = undefined;
      }
    }
    return {
      status: account.chargesEnabled
        ? "active"
        : account.requirementsDue.length
          ? "restricted"
          : "pending",
      chargesEnabled: account.chargesEnabled,
      payoutsEnabled: account.payoutsEnabled,
      requirementsDue: account.requirementsDue,
      verificationPending: account.verificationPending === true,
      accountId: account.stripeAccountId,
      ...(dashboardUrl ? { dashboardUrl } : {}),
      updatedAt: account.updatedAt,
    };
  }

  /** Resolve the connected account from our database, never from the caller. */
  private requireChargesEnabled(instance: Instance): ConnectAccount {
    const account = this.store.findAccountByInstance(instance.id);
    if (!account) {
      throw new BrokerError(409, "connect_required", "Connect Stripe before selling credit.");
    }
    if (!account.chargesEnabled) {
      throw new BrokerError(
        409,
        "connect_restricted",
        "Stripe onboarding is incomplete: card payments are not enabled yet.",
      );
    }
    return account;
  }

  // --- Checkout ------------------------------------------------------------

  async createCheckout(
    instance: Instance,
    input: unknown,
  ): Promise<{
    url: string;
    sessionId: string;
    paymentId: string;
    amountCents: number;
    feeCents: number;
    netCents: number;
    currency: string;
    expiresAt?: number;
  }> {
    const body = (input ?? {}) as Record<string, unknown>;
    const account = this.requireChargesEnabled(instance);
    const amountCents = Number(body.amountCents);
    if (
      !Number.isInteger(amountCents) ||
      amountCents < MIN_TOPUP_CENTS ||
      amountCents > MAX_TOPUP_CENTS
    ) {
      throw new BrokerError(
        400,
        "invalid_amount",
        `Amount must be an integer between ${MIN_TOPUP_CENTS} and ${MAX_TOPUP_CENTS} cents.`,
      );
    }
    const currency = String(body.currency ?? instance.currency).toUpperCase();
    if (currency !== instance.currency.toUpperCase()) {
      throw new BrokerError(400, "invalid_currency", "This instance sells in another currency.");
    }
    const kind: PaymentKind = body.kind === "subscription" ? "subscription" : "topup";
    const interval = body.interval === "year" ? "year" : "month";
    const userRef = clampText(body.userRef, 120);
    if (!userRef) throw new BrokerError(400, "invalid_user", "A member reference is required.");
    const creditUsd = body.creditUsd === undefined ? undefined : Number(body.creditUsd);
    if (
      creditUsd !== undefined &&
      (!Number.isFinite(creditUsd) || creditUsd <= 0 || creditUsd > MAX_CREDIT_USD)
    ) {
      throw new BrokerError(400, "invalid_credit", "Credit must be a positive amount.");
    }
    const planRef = clampText(body.planRef, 120);
    if (kind === "subscription" && !planRef) {
      throw new BrokerError(400, "invalid_plan", "A plan reference is required.");
    }
    if (kind === "topup" && creditUsd === undefined) {
      throw new BrokerError(400, "invalid_credit", "A top-up must grant credit.");
    }
    const successUrl = clampText(body.successUrl, 500);
    if (!successUrl) throw new BrokerError(400, "invalid_url", "A success URL is required.");
    const cancelUrl = clampText(body.cancelUrl, 500) ?? successUrl;
    const paymentId = newId("pay");
    const feeCents = round((amountCents * instance.commissionBps) / 10_000);
    const accountId =
      instance.chargeMode === "direct" ? account.stripeAccountId : undefined;
    // One Stripe customer per member, so Checkout can keep the card for the
    // auto top-up. The deterministic idempotency key makes a retried checkout
    // reuse the customer Stripe already created for this member.
    const customerId =
      this.store.findMandate(instance.id, userRef, instance.livemode)?.stripeCustomerId ??
      (
        await this.stripe.createCustomer(
          {
            ...(clampText(body.customerEmail, 200)
              ? { email: clampText(body.customerEmail, 200) }
              : {}),
            metadata: { instance_id: instance.id, user_ref: userRef },
          },
          accountId,
          `customer-${instance.id}-${userRef}`,
        )
      ).id;
    const payment: Payment = {
      id: paymentId,
      instanceId: instance.id,
      kind,
      status: "open",
      amountCents,
      feeCents,
      currency,
      ...(creditUsd !== undefined ? { creditUsd } : {}),
      userRef,
      customerId,
      ...(planRef ? { planRef } : {}),
      ...(kind === "subscription" ? { interval } : {}),
      ...(clampText(body.packId, 120) ? { packId: clampText(body.packId, 120) } : {}),
      successUrl,
      cancelUrl,
      idempotencyKey: `checkout-${paymentId}`,
      livemode: instance.livemode,
      createdAt: this.now(),
    };
    await this.store.createCheckoutIntent(payment);
    let session: StripeCheckoutSession;
    try {
      session = await this.stripe.createCheckoutSession(
        {
          instanceId: instance.id,
          paymentId,
          amountCents,
          feeCents,
          commissionBps: instance.commissionBps,
          currency,
          productName: clampText(body.productName, 120) ?? "MultiVibe credit",
          ...(clampText(body.productDescription, 300)
            ? { productDescription: clampText(body.productDescription, 300) }
            : {}),
          kind,
          ...(kind === "subscription" ? { interval } : {}),
          userRef,
          customerId,
          savePaymentMethod: kind === "topup",
          successUrl: `${this.publicUrl}/checkout/return?session_id={CHECKOUT_SESSION_ID}`,
          cancelUrl: `${this.publicUrl}/checkout/cancel?session_id={CHECKOUT_SESSION_ID}`,
          ...(kind === "subscription"
            ? { applicationFeePercent: Math.round((instance.commissionBps / 100) * 100) / 100 }
            : {}),
          metadata: {
            instance_id: instance.id,
            payment_id: paymentId,
            user_ref: userRef,
            kind,
            ...(creditUsd !== undefined ? { credit_usd: String(creditUsd) } : {}),
            ...(planRef ? { plan_ref: planRef } : {}),
          },
        },
        accountId,
        `checkout-${paymentId}`,
      );
    } catch (error) {
      await this.store.updatePayment(paymentId, { status: "expired" });
      throw error;
    }
    await this.store.updatePayment(paymentId, { sessionId: session.id });
    return {
      url: session.url,
      sessionId: session.id,
      paymentId,
      amountCents,
      feeCents,
      netCents: amountCents - feeCents,
      currency,
      ...(session.expires_at ? { expiresAt: session.expires_at } : {}),
    };
  }

  findPayment(instance: Instance, paymentId: string): Payment {
    const payment = this.store.findPayment(paymentId);
    if (!payment || payment.instanceId !== instance.id) {
      throw new BrokerError(404, "payment_not_found", "Unknown payment.");
    }
    return payment;
  }

  /** Saved card summary for one member; never exposes Stripe ids. */
  paymentMethod(
    instance: Instance,
    userRef: string,
  ): { saved: boolean; brand?: string; last4?: string } {
    const mandate = this.store.findMandate(instance.id, userRef, instance.livemode);
    if (!mandate) return { saved: false };
    return {
      saved: true,
      ...(mandate.brand ? { brand: mandate.brand } : {}),
      ...(mandate.last4 ? { last4: mandate.last4 } : {}),
    };
  }

  /**
   * Charge the member's saved card when their credit runs low.
   *
   * The instance decides when and how much; the broker only executes the
   * off-session payment. A card that needs 3-D Secure comes back as
   * `requires_action` instead of opening a browser challenge: the instance asks
   * the member to pay manually. The same `payment.succeeded` event as a
   * Checkout purchase credits the wallet.
   */
  async autoRecharge(
    instance: Instance,
    input: unknown,
  ): Promise<{
    paymentId: string;
    paymentIntentId?: string;
    status: "succeeded" | "processing" | "requires_action" | "failed";
    amountCents: number;
    creditUsd: number;
    currency: string;
  }> {
    const body = (input ?? {}) as Record<string, unknown>;
    const account = this.requireChargesEnabled(instance);
    const userRef = clampText(body.userRef, 120);
    if (!userRef) throw new BrokerError(400, "invalid_user", "A member reference is required.");
    const amountCents = Number(body.amountCents);
    if (
      !Number.isInteger(amountCents) ||
      amountCents < MIN_TOPUP_CENTS ||
      amountCents > MAX_TOPUP_CENTS
    ) {
      throw new BrokerError(
        400,
        "invalid_amount",
        `Amount must be an integer between ${MIN_TOPUP_CENTS} and ${MAX_TOPUP_CENTS} cents.`,
      );
    }
    const currency = String(body.currency ?? instance.currency).toUpperCase();
    if (currency !== instance.currency.toUpperCase()) {
      throw new BrokerError(400, "invalid_currency", "This instance sells in another currency.");
    }
    const creditUsd = Number(body.creditUsd);
    if (
      !Number.isFinite(creditUsd) ||
      creditUsd <= 0 ||
      creditUsd > MAX_CREDIT_USD
    ) {
      throw new BrokerError(400, "invalid_credit", "Credit must be a positive amount.");
    }
    const mandate = this.store.findMandate(instance.id, userRef, instance.livemode);
    if (!mandate) {
      throw new BrokerError(
        409,
        "no_payment_method",
        "This member has no saved payment method yet.",
      );
    }
    const accountId =
      instance.chargeMode === "direct" ? account.stripeAccountId : undefined;
    const paymentId = newId("pay");
    const feeCents = round((amountCents * instance.commissionBps) / 10_000);
    const payment: Payment = {
      id: paymentId,
      instanceId: instance.id,
      kind: "topup",
      status: "open",
      amountCents,
      feeCents,
      currency,
      creditUsd,
      userRef,
      customerId: mandate.stripeCustomerId,
      ...(clampText(body.packId, 120) ? { packId: clampText(body.packId, 120) } : {}),
      idempotencyKey: `auto-${paymentId}`,
      livemode: instance.livemode,
      createdAt: this.now(),
    };
    await this.store.createPayment(payment);
    let intent: StripePaymentIntent;
    try {
      intent = await this.stripe.createPaymentIntent(
        {
          amountCents,
          currency,
          customerId: mandate.stripeCustomerId,
          paymentMethodId: mandate.paymentMethodId,
          feeCents,
          metadata: {
            instance_id: instance.id,
            payment_id: paymentId,
            user_ref: userRef,
            kind: "topup",
            credit_usd: String(creditUsd),
            auto_recharge: "1",
          },
          description: clampText(body.productName, 200) ?? "MultiVibe credit",
          ...(clampText(body.customerEmail, 200)
            ? { receiptEmail: clampText(body.customerEmail, 200) }
            : {}),
        },
        accountId,
        `auto-${paymentId}`,
      );
    } catch (error) {
      const failed = await this.store.updatePayment(paymentId, { status: "failed" });
      await this.emitPaymentFailed(payment, failed, "stripe_error");
      throw error;
    }
    await this.store.updatePayment(paymentId, { paymentIntentId: intent.id });
    if (intent.status === "succeeded") {
      await this.markPaidFromIntent(payment, intent);
      return {
        paymentId,
        paymentIntentId: intent.id,
        status: "succeeded",
        amountCents,
        creditUsd,
        currency,
      };
    }
    if (intent.status === "processing") {
      return {
        paymentId,
        paymentIntentId: intent.id,
        status: "processing",
        amountCents,
        creditUsd,
        currency,
      };
    }
    if (intent.status === "requires_action") {
      // Keep the payment open: the member can still authenticate, and the
      // webhook will settle it. No failure event, only the synchronous answer.
      return {
        paymentId,
        paymentIntentId: intent.id,
        status: "requires_action",
        amountCents,
        creditUsd,
        currency,
      };
    }
    const failed = await this.store.updatePayment(paymentId, { status: "failed" });
    await this.emitPaymentFailed(
      payment,
      failed,
      intent.last_payment_error?.code ?? "declined",
    );
    return {
      paymentId,
      paymentIntentId: intent.id,
      status: "failed",
      amountCents,
      creditUsd,
      currency,
    };
  }

  private async markPaidFromIntent(
    payment: Payment,
    intent: StripePaymentIntent,
  ): Promise<Payment | undefined> {
    // A timeout can make the synchronous call look failed while Stripe actually
    // captured the card. The authoritative succeeded event must still credit it.
    if (payment.status !== "open" && payment.status !== "failed") return payment;
    const now = this.now();
    const updated = await this.store.updatePayment(payment.id, {
      status: "paid",
      paidAt: now,
      paymentIntentId: intent.id,
    });
    if (!updated) return undefined;
    await this.store.appendEvent(
      payment.instanceId,
      "payment.succeeded",
      { ...paymentView(updated), paymentIntentId: intent.id },
      undefined,
      now,
    );
    return updated;
  }

  private async emitPaymentFailed(
    payment: Payment,
    updated: Payment | undefined,
    reason: string,
  ): Promise<void> {
    const current = updated ?? payment;
    await this.store.appendEvent(
      payment.instanceId,
      "payment.failed",
      {
        ...paymentView(current),
        ...(current.paymentIntentId ? { paymentIntentId: current.paymentIntentId } : {}),
        reason,
      },
      undefined,
      this.now(),
    );
  }

  /**
   * Verified status for one session. When the webhook never arrived (outage,
   * local Stripe CLI not running) the broker asks Stripe directly, as the
   * connected account for a direct charge.
   */
  async paymentStatus(instance: Instance, sessionId: string): Promise<PaymentView> {
    let payment = this.store.findPaymentBySession(sessionId);
    if (!payment || payment.instanceId !== instance.id) {
      throw new BrokerError(404, "payment_not_found", "Unknown checkout session.");
    }
    if (payment.status === "open") {
      const account = this.store.findAccountByInstance(instance.id);
      try {
        const session = await this.stripe.retrieveCheckoutSession(
          sessionId,
          instance.chargeMode === "direct" ? account?.stripeAccountId : undefined,
        );
        if (session.payment_status === "paid") {
          payment = (await this.markPaid(payment, session)) ?? payment;
        } else if (session.status === "expired") {
          payment = (await this.markExpired(payment)) ?? payment;
        }
      } catch {
        // Stripe unreachable: return the last known state, the poller retries.
      }
    }
    return paymentView(payment);
  }

  listPayments(instance: Instance, since: number, limit: number): PaymentView[] {
    return this.store.listPayments(instance.id, since, limit).map(paymentView);
  }

  // --- State transitions ---------------------------------------------------

  private async markPaid(payment: Payment, session: StripeCheckoutSession): Promise<Payment | undefined> {
    if (payment.status !== "open") return payment;
    const now = this.now();
    // Checkout creates the invoice with the purchase. Resolve its hosted URL
    // once so instances can link members to Stripe without extra Stripe calls.
    let invoice: Awaited<ReturnType<StripeGateway["retrieveInvoice"]>> | undefined;
    if (session.invoice) {
      const account = this.store.findAccountByInstance(payment.instanceId);
      invoice = await this.stripe
        .retrieveInvoice(
          session.invoice,
          this.store.findInstance(payment.instanceId)?.chargeMode === "direct"
            ? account?.stripeAccountId
            : undefined,
        )
        .catch(() => undefined);
    }
    const updated = await this.store.updatePayment(payment.id, {
      status: "paid",
      paidAt: now,
      ...(session.payment_intent ? { paymentIntentId: session.payment_intent } : {}),
      ...(session.subscription ? { subscriptionId: session.subscription } : {}),
      ...(invoice?.hosted_invoice_url ? { invoiceUrl: invoice.hosted_invoice_url } : {}),
      ...(invoice?.invoice_pdf ? { invoicePdf: invoice.invoice_pdf } : {}),
    });
    if (!updated) return undefined;
    await this.store.appendEvent(
      payment.instanceId,
      "payment.succeeded",
      {
        ...paymentView(updated),
        ...(updated.paymentIntentId ? { paymentIntentId: updated.paymentIntentId } : {}),
        ...(updated.subscriptionId ? { subscriptionId: updated.subscriptionId } : {}),
      },
      session.id,
      now,
    );
    // Checkout asked Stripe to keep the card; record the mandate so a low
    // balance can be topped up without another browser round-trip.
    await this.rememberMandate(updated).catch(() => undefined);
    if (updated.kind === "subscription") {
      await this.activateSubscription(updated);
    }
    return updated;
  }

  private async rememberMandate(payment: Payment): Promise<void> {
    if (!payment.customerId || !payment.paymentIntentId) return;
    const account = this.store.findAccountByInstance(payment.instanceId);
    const accountId =
      this.store.findInstance(payment.instanceId)?.chargeMode === "direct"
        ? account?.stripeAccountId
        : undefined;
    const intent = await this.stripe.retrievePaymentIntent(
      payment.paymentIntentId,
      accountId,
    );
    if (intent.status !== "succeeded" || !intent.payment_method) return;
    const now = this.now();
    await this.store.upsertMandate({
      instanceId: payment.instanceId,
      userRef: payment.userRef,
      stripeCustomerId: intent.customer ?? payment.customerId,
      paymentMethodId: intent.payment_method,
      ...(intent.cardBrand ? { brand: intent.cardBrand } : {}),
      ...(intent.cardLast4 ? { last4: intent.cardLast4 } : {}),
      livemode: payment.livemode,
      createdAt: now,
      updatedAt: now,
    });
  }

  private async markExpired(payment: Payment): Promise<Payment | undefined> {
    if (payment.status !== "open") return payment;
    const now = this.now();
    const updated = await this.store.updatePayment(payment.id, { status: "expired" });
    if (!updated) return undefined;
    await this.store.appendEvent(
      payment.instanceId,
      "checkout.expired",
      { paymentId: updated.id, sessionId: updated.sessionId, userRef: updated.userRef },
      updated.sessionId,
      now,
    );
    return updated;
  }

  private async emitRefund(payment: Payment): Promise<Payment> {
    const total = payment.refundedCents ?? 0;
    const emitted = payment.refundEventCents ?? 0;
    if (total <= emitted) return payment;
    const updated = await this.store.updatePayment(payment.id, { refundEventCents: total });
    if (!updated) return payment;
    await this.store.appendEvent(
      payment.instanceId,
      "payment.refunded",
      {
        ...paymentView(updated),
        refundedCents: total,
      },
      undefined,
      this.now(),
    );
    return updated;
  }

  // --- Subscriptions -------------------------------------------------------

  /**
   * Record the Stripe subscription behind a paid subscription Checkout, so the
   * member can see it and cancel it without a Stripe round-trip on every read.
   */
  private async activateSubscription(payment: Payment): Promise<Subscription | undefined> {
    const stripeSubscriptionId = payment.subscriptionId;
    if (!stripeSubscriptionId) return undefined;
    const instance = this.store.findInstance(payment.instanceId);
    const accountId =
      instance?.chargeMode === "direct"
        ? this.store.findAccountByInstance(payment.instanceId)?.stripeAccountId
        : undefined;
    const remote = await this.stripe
      .retrieveSubscription(stripeSubscriptionId, accountId)
      .catch(() => undefined);
    const now = this.now();
    const existing = this.store.findSubscriptionByStripeId(stripeSubscriptionId);
    const periodEnd = remote?.current_period_end
      ? remote.current_period_end * 1000
      : undefined;
    const fields = {
      instanceId: payment.instanceId,
      userRef: payment.userRef,
      planRef: payment.planRef ?? "",
      stripeSubscriptionId,
      ...(payment.customerId ? { stripeCustomerId: payment.customerId } : {}),
      amountCents: payment.amountCents,
      currency: payment.currency,
      interval: payment.interval ?? ("month" as const),
      status: subscriptionStatus(remote?.status),
      cancelAtPeriodEnd: remote?.cancel_at_period_end === true,
      ...(periodEnd ? { currentPeriodEnd: periodEnd } : {}),
      paidPeriods: Math.max(1, existing?.paidPeriods ?? 0),
      livemode: payment.livemode,
      updatedAt: now,
    };
    const saved = existing
      ? await this.store.updateSubscription(existing.id, fields)
      : await this.store.createSubscription({
          id: newId("sub"),
          ...fields,
          createdAt: now,
        });
    if (!saved) return undefined;
    await this.store.appendEvent(
      payment.instanceId,
      "subscription.activated",
      subscriptionView(saved),
      payment.sessionId,
      now,
    );
    return saved;
  }

  /** One paid renewal invoice: record the payment and extend the period. */
  private async handleInvoicePaid(object: Record<string, unknown>): Promise<boolean> {
    const stripeSubscriptionId =
      typeof object.subscription === "string" ? object.subscription : "";
    const reason = typeof object.billing_reason === "string" ? object.billing_reason : "";
    if (!stripeSubscriptionId) return false;
    // The Checkout event already recorded the first invoice; counting it again
    // would double the period and the revenue.
    if (reason === "subscription_create") return false;
    const subscription = this.store.findSubscriptionByStripeId(stripeSubscriptionId);
    if (!subscription) return false;
    const instance = this.store.findInstance(subscription.instanceId);
    if (!instance) return false;
    const accountId =
      instance.chargeMode === "direct"
        ? this.store.findAccountByInstance(instance.id)?.stripeAccountId
        : undefined;
    const remote = await this.stripe
      .retrieveSubscription(stripeSubscriptionId, accountId)
      .catch(() => undefined);
    const now = this.now();
    const amountCents =
      typeof object.amount_paid === "number" && object.amount_paid > 0
        ? object.amount_paid
        : subscription.amountCents;
    const currency =
      typeof object.currency === "string"
        ? object.currency.toUpperCase()
        : subscription.currency;
    const invoiceUrl =
      typeof object.hosted_invoice_url === "string" ? object.hosted_invoice_url : undefined;
    const invoicePdf =
      typeof object.invoice_pdf === "string" ? object.invoice_pdf : undefined;
    const invoiceId = typeof object.id === "string" ? object.id : stripeSubscriptionId;
    await this.store.createPayment({
      id: newId("pay"),
      instanceId: instance.id,
      kind: "subscription",
      status: "paid",
      amountCents,
      feeCents: round((amountCents * instance.commissionBps) / 10_000),
      currency,
      userRef: subscription.userRef,
      planRef: subscription.planRef,
      interval: subscription.interval,
      subscriptionId: stripeSubscriptionId,
      ...(invoiceUrl ? { invoiceUrl } : {}),
      ...(invoicePdf ? { invoicePdf } : {}),
      idempotencyKey: `renewal-${invoiceId}`,
      livemode: subscription.livemode,
      createdAt: now,
      paidAt: now,
    });
    const updated = await this.store.updateSubscription(subscription.id, {
      status: subscriptionStatus(remote?.status),
      paidPeriods: subscription.paidPeriods + 1,
      ...(remote?.current_period_end
        ? { currentPeriodEnd: remote.current_period_end * 1000 }
        : {}),
      updatedAt: now,
    });
    if (!updated) return true;
    await this.store.appendEvent(
      instance.id,
      "subscription.renewed",
      {
        ...subscriptionView(updated),
        ...(invoiceUrl ? { invoiceUrl } : {}),
        ...(invoicePdf ? { invoicePdf } : {}),
      },
      invoiceId,
      now,
    );
    return true;
  }

  /** Stripe changed the subscription: plan, status or scheduled cancellation. */
  private async handleSubscriptionChanged(object: Record<string, unknown>): Promise<boolean> {
    const stripeSubscriptionId = typeof object.id === "string" ? object.id : "";
    if (!stripeSubscriptionId) return false;
    const subscription = this.store.findSubscriptionByStripeId(stripeSubscriptionId);
    if (!subscription) return false;
    const now = this.now();
    const periodEnd = stripePeriodEnd(object);
    const updated = await this.store.updateSubscription(subscription.id, {
      status: subscriptionStatus(object.status),
      cancelAtPeriodEnd: object.cancel_at_period_end === true,
      ...(periodEnd ? { currentPeriodEnd: periodEnd } : {}),
      updatedAt: now,
    });
    if (!updated) return false;
    await this.store.appendEvent(
      subscription.instanceId,
      "subscription.updated",
      subscriptionView(updated),
      stripeSubscriptionId,
      now,
    );
    return true;
  }

  /** Stripe ended the subscription: the paid period is over. */
  private async handleSubscriptionDeleted(object: Record<string, unknown>): Promise<boolean> {
    const stripeSubscriptionId = typeof object.id === "string" ? object.id : "";
    if (!stripeSubscriptionId) return false;
    const subscription = this.store.findSubscriptionByStripeId(stripeSubscriptionId);
    if (!subscription) return false;
    if (subscription.status === "canceled") return true;
    const now = this.now();
    const canceledAt =
      typeof object.canceled_at === "number" ? object.canceled_at * 1000 : now;
    const updated = await this.store.updateSubscription(subscription.id, {
      status: "canceled",
      cancelAtPeriodEnd: false,
      canceledAt,
      ...(stripePeriodEnd(object) ? { currentPeriodEnd: stripePeriodEnd(object) } : {}),
      updatedAt: now,
    });
    if (!updated) return false;
    await this.store.appendEvent(
      subscription.instanceId,
      "subscription.canceled",
      subscriptionView(updated),
      stripeSubscriptionId,
      now,
    );
    return true;
  }

  /**
   * Stop a subscription at the end of the period it has already paid for.
   * Cancelling immediately would take away time the member paid for.
   */
  async cancelSubscription(
    instance: Instance,
    subscriptionId: string,
  ): Promise<SubscriptionView> {
    const subscription = this.store.findSubscription(subscriptionId);
    if (!subscription || subscription.instanceId !== instance.id) {
      throw new BrokerError(404, "subscription_not_found", "Unknown subscription.");
    }
    if (subscription.status === "canceled") {
      throw new BrokerError(
        409,
        "subscription_canceled",
        "This subscription is already canceled.",
      );
    }
    const account = this.store.findAccountByInstance(instance.id);
    const remote = await this.stripe.updateSubscription(
      subscription.stripeSubscriptionId,
      { cancelAtPeriodEnd: true },
      instance.chargeMode === "direct" ? account?.stripeAccountId : undefined,
    );
    const now = this.now();
    const updated = await this.store.updateSubscription(subscription.id, {
      cancelAtPeriodEnd: remote.cancel_at_period_end === true,
      ...(remote.current_period_end
        ? { currentPeriodEnd: remote.current_period_end * 1000 }
        : {}),
      updatedAt: now,
    });
    if (!updated) {
      throw new BrokerError(404, "subscription_not_found", "Unknown subscription.");
    }
    await this.store.appendEvent(
      instance.id,
      "subscription.updated",
      subscriptionView(updated),
      undefined,
      now,
    );
    return subscriptionView(updated);
  }

  subscriptionFor(instance: Instance, userRef: string): SubscriptionView | undefined {
    const subscription = this.store.findMemberSubscription(instance.id, userRef, instance.livemode);
    return subscription ? subscriptionView(subscription) : undefined;
  }

  listSubscriptions(instance: Instance): SubscriptionView[] {
    return this.store
      .listSubscriptions(instance.id)
      .filter((subscription) => subscription.livemode === instance.livemode)
      .map(subscriptionView);
  }

  // --- Refunds -------------------------------------------------------------

  async refund(
    instance: Instance,
    input: unknown,
  ): Promise<{ payment: PaymentView; refundId: string; amountCents: number }> {
    const body = (input ?? {}) as Record<string, unknown>;
    const paymentId = clampText(body.paymentId, 120);
    const sessionId = clampText(body.sessionId, 200);
    let payment = paymentId
      ? this.store.findPayment(paymentId)
      : sessionId
        ? this.store.findPaymentBySession(sessionId)
        : undefined;
    if (!payment || payment.instanceId !== instance.id) {
      throw new BrokerError(404, "payment_not_found", "Unknown payment.");
    }
    if (payment.status !== "paid" && payment.status !== "refunded") {
      throw new BrokerError(409, "not_refundable", "Only a paid payment can be refunded.");
    }
    if (!payment.paymentIntentId) {
      throw new BrokerError(409, "not_refundable", "This payment has no payment intent.");
    }
    const already = payment.refundedCents ?? 0;
    const remaining = payment.amountCents - already;
    if (remaining <= 0) {
      throw new BrokerError(409, "already_refunded", "This payment is fully refunded.");
    }
    const requested = body.amountCents === undefined ? remaining : Number(body.amountCents);
    if (!Number.isInteger(requested) || requested <= 0 || requested > remaining) {
      throw new BrokerError(400, "invalid_amount", "Refund amount exceeds the payment.");
    }
    const account = this.store.findAccountByInstance(instance.id);
    const refund = await this.stripe.createRefund(
      {
        paymentIntentId: payment.paymentIntentId,
        amountCents: requested,
        refundApplicationFee: body.refundApplicationFee === true,
        ...(body.reason === "duplicate" || body.reason === "fraudulent" || body.reason === "requested_by_customer"
          ? { reason: body.reason }
          : {}),
        metadata: { payment_id: payment.id, instance_id: instance.id },
      },
      instance.chargeMode === "direct" ? account?.stripeAccountId : undefined,
      `refund-${payment.id}-${already + requested}`,
    );
    await this.store.addRefund({
      id: newId("ref"),
      instanceId: instance.id,
      paymentId: payment.id,
      stripeRefundId: refund.id,
      amountCents: refund.amount,
      createdAt: this.now(),
    });
    const total = already + refund.amount;
    payment = (await this.store.updatePayment(payment.id, {
      refundedCents: total,
      status: total >= payment.amountCents ? "refunded" : "paid",
    })) ?? payment;
    payment = await this.emitRefund(payment);
    return { payment: paymentView(payment), refundId: refund.id, amountCents: refund.amount };
  }

  // --- Earnings ------------------------------------------------------------

  earnings(instance: Instance): {
    currency: string;
    grossCents: number;
    feeCents: number;
    netCents: number;
    refundedCents: number;
    paidCount: number;
    payments: PaymentView[];
    refunds: { refundId: string; paymentId: string; amountCents: number; createdAt: number }[];
  } {
    const payments = this.store.listPayments(instance.id, 0, 500);
    const paid = payments.filter(
      (payment) => payment.status === "paid" || payment.status === "refunded",
    );
    const grossCents = paid.reduce((total, payment) => total + payment.amountCents, 0);
    const feeCents = paid.reduce((total, payment) => total + payment.feeCents, 0);
    const refundedCents = paid.reduce(
      (total, payment) => total + (payment.refundedCents ?? 0),
      0,
    );
    return {
      currency: instance.currency,
      grossCents,
      feeCents,
      netCents: grossCents - feeCents - refundedCents,
      refundedCents,
      paidCount: paid.length,
      payments: paid.slice(0, 50).map(paymentView),
      refunds: this.store
        .listRefunds(instance.id)
        .slice(-50)
        .map((refund) => ({
          refundId: refund.stripeRefundId,
          paymentId: refund.paymentId,
          amountCents: refund.amountCents,
          createdAt: refund.createdAt,
        })),
    };
  }

  // --- Events outbox -------------------------------------------------------

  listEvents(instanceId: string, after: number, limit: number): {
    events: { seq: number; type: string; payload: Record<string, unknown>; createdAt: number }[];
    cursor: number;
    hasMore: boolean;
  } {
    const upTo = Math.min(200, Math.max(1, limit));
    const events = this.store.listEvents(instanceId, after, upTo + 1);
    const page = events.slice(0, upTo);
    return {
      events: page.map((event) => ({
        seq: event.seq,
        type: event.type,
        payload: event.payload,
        createdAt: event.createdAt,
      })),
      cursor: page.at(-1)?.seq ?? after,
      hasMore: events.length > upTo,
    };
  }

  signPayload(secret: string, body: string): string {
    return bodySignature(secret, body);
  }

  /** Raw secret is needed for response signing; only the broker can open it. */
  secretFor(instance: Instance): string {
    return openSecret(instance.secretSealed, this.encryptionKey);
  }

  // --- Stripe webhooks -----------------------------------------------------

  async handleStripeEvent(
    event: { id: string; type: string; account?: string; livemode?: boolean; data: { object: Record<string, unknown> } },
    scope: "platform" | "connect",
  ): Promise<{ handled: boolean; duplicate: boolean; reason?: string }> {
    const id = String(event.id ?? "");
    const type = String(event.type ?? "");
    if (!id || !type) throw new BrokerError(400, "invalid_event", "Malformed Stripe event.");
    const livemode = Boolean(event.livemode);
    if (livemode !== this.livemode) {
      const record: StripeEventRecord = {
        id,
        type,
        ...(event.account ? { account: event.account } : {}),
        livemode,
        receivedAt: this.now(),
      };
      await this.store.recordStripeEvent(record);
      return { handled: false, duplicate: false, reason: "wrong_mode" };
    }
    const inserted = await this.store.recordStripeEvent({
      id,
      type,
      ...(event.account ? { account: event.account } : {}),
      livemode,
      receivedAt: this.now(),
    });
    if (!inserted) return { handled: false, duplicate: true };
    const object = event.data?.object ?? {};
    if (scope === "connect" && !event.account) {
      return { handled: false, duplicate: false, reason: "missing_account" };
    }
    switch (type) {
      case "checkout.session.completed": {
        const payment = this.store.findPaymentBySession(String(object.id ?? ""));
        if (!payment) return { handled: false, duplicate: false, reason: "unknown_session" };
        if (object.payment_status && object.payment_status !== "paid") {
          return { handled: false, duplicate: false, reason: "not_paid" };
        }
        const session: StripeCheckoutSession = {
          id: String(object.id ?? ""),
          url: "",
          ...(typeof object.payment_intent === "string"
            ? { payment_intent: object.payment_intent }
            : {}),
          ...(typeof object.subscription === "string"
            ? { subscription: object.subscription }
            : {}),
          ...(typeof object.invoice === "string" ? { invoice: object.invoice } : {}),
        };
        await this.markPaid(payment, session);
        return { handled: true, duplicate: false };
      }
      case "checkout.session.expired": {
        const payment = this.store.findPaymentBySession(String(object.id ?? ""));
        if (!payment) return { handled: false, duplicate: false, reason: "unknown_session" };
        await this.markExpired(payment);
        return { handled: true, duplicate: false };
      }
      case "payment_intent.succeeded": {
        // The synchronous auto-recharge call settles most payments; this event
        // also covers a delayed confirmation or a requires_action that the
        // member completed later.
        const intent = String(object.id ?? "");
        const payment = intent ? this.store.findPaymentByIntent(intent) : undefined;
        if (!payment) return { handled: false, duplicate: false, reason: "unknown_payment" };
        await this.markPaidFromIntent(payment, {
          id: intent,
          status: "succeeded",
          ...(typeof object.customer === "string" ? { customer: object.customer } : {}),
          ...(typeof object.payment_method === "string"
            ? { payment_method: object.payment_method }
            : {}),
        });
        return { handled: true, duplicate: false };
      }
      case "payment_intent.payment_failed": {
        const intent = String(object.id ?? "");
        const payment = intent ? this.store.findPaymentByIntent(intent) : undefined;
        if (!payment) return { handled: false, duplicate: false, reason: "unknown_payment" };
        if (payment.status !== "open") return { handled: true, duplicate: false };
        const error = (object.last_payment_error ?? {}) as Record<string, unknown>;
        const updated = await this.store.updatePayment(payment.id, { status: "failed" });
        await this.emitPaymentFailed(
          payment,
          updated,
          typeof error.code === "string" ? error.code : "declined",
        );
        return { handled: true, duplicate: false };
      }
      case "charge.refunded":
      case "charge.refund.updated": {
        const intent = String(object.payment_intent ?? "");
        const payment = intent ? this.store.findPaymentByIntent(intent) : undefined;
        if (!payment) return { handled: false, duplicate: false, reason: "unknown_payment" };
        const refunded = Number(object.amount_refunded ?? 0);
        const updated =
          (await this.store.updatePayment(payment.id, {
            refundedCents: refunded,
            status: refunded >= payment.amountCents ? "refunded" : "paid",
          })) ?? payment;
        await this.emitRefund(updated);
        return { handled: true, duplicate: false };
      }
      case "charge.dispute.created":
      case "charge.dispute.funds_withdrawn": {
        const intent = String(object.payment_intent ?? "");
        const payment = intent ? this.store.findPaymentByIntent(intent) : undefined;
        if (!payment) return { handled: false, duplicate: false, reason: "unknown_payment" };
        const updated =
          (await this.store.updatePayment(payment.id, { status: "disputed" })) ?? payment;
        await this.store.appendEvent(
          payment.instanceId,
          "payment.disputed",
          {
            ...paymentView(updated),
            reason: String(object.reason ?? "dispute"),
            amountCents: Number(object.amount ?? payment.amountCents),
          },
          id,
          this.now(),
        );
        return { handled: true, duplicate: false };
      }
      case "invoice.paid": {
        const handled = await this.handleInvoicePaid(object);
        return { handled, duplicate: false };
      }
      case "customer.subscription.created":
      case "customer.subscription.updated": {
        const handled = await this.handleSubscriptionChanged(object);
        return { handled, duplicate: false };
      }
      case "customer.subscription.deleted": {
        const handled = await this.handleSubscriptionDeleted(object);
        return { handled, duplicate: false };
      }
      case "account.updated":
      case "capability.updated": {
        const accountId = event.account ?? String(object.account ?? object.id ?? "");
        const account = this.store.findAccountByStripeId(accountId);
        if (!account) return { handled: false, duplicate: false, reason: "unknown_account" };
        const capabilities = (object.capabilities ?? {}) as Record<string, unknown>;
        const card = (capabilities.card_payments ?? {}) as Record<string, unknown>;
        const chargesEnabled =
          object.charges_enabled === true || card.status === "active";
        const requirements = (object.requirements ?? {}) as Record<string, unknown>;
        const due = Array.isArray(requirements.currently_due)
          ? (requirements.currently_due as unknown[]).map(String)
          : account.requirementsDue;
        const updated: ConnectAccount = {
          ...account,
          chargesEnabled,
          payoutsEnabled: Boolean(object.payouts_enabled ?? account.payoutsEnabled),
          requirementsDue: due,
          updatedAt: this.now(),
        };
        await this.store.upsertAccount(updated);
        await this.store.appendEvent(
          account.instanceId,
          "connect.updated",
          {
            status: due.length ? "restricted" : chargesEnabled ? "active" : "pending",
            chargesEnabled,
            payoutsEnabled: updated.payoutsEnabled,
            requirementsDue: due,
            verificationPending: updated.verificationPending === true,
          },
          id,
          this.now(),
        );
        return { handled: true, duplicate: false };
      }
      default:
        return { handled: false, duplicate: false, reason: "ignored" };
    }
  }

  // --- Operator ------------------------------------------------------------

  listInstances(): (InstanceView & { connected: boolean; chargesEnabled: boolean })[] {
    return this.store.listInstances().map((instance) => {
      const account = this.store.findAccountByInstance(instance.id);
      return {
        ...instanceView(instance),
        connected: Boolean(account),
        chargesEnabled: account?.chargesEnabled ?? false,
      };
    });
  }

  async setCommission(instanceId: string, commissionBps: number): Promise<InstanceView> {
    if (!Number.isInteger(commissionBps) || commissionBps < 0 || commissionBps > 3000) {
      throw new BrokerError(400, "invalid_commission", "Commission must be 0–3000 bps.");
    }
    const instance = await this.store.updateInstance(instanceId, { commissionBps });
    if (!instance) throw new BrokerError(404, "instance_not_found", "Unknown instance.");
    return instanceView(instance);
  }

  async setSuspended(instanceId: string, suspended: boolean): Promise<InstanceView> {
    const instance = suspended
      ? await this.store.suspendInstance(instanceId)
      : await this.store.resumeInstance(instanceId);
    if (!instance) throw new BrokerError(404, "instance_not_found", "Unknown instance.");
    return instanceView(instance);
  }

  operatorPayments(limit = 500): PaymentView[] {
    return this.store.listAllPayments(limit).map(paymentView);
  }

  /** Deep link the instance can display after the Stripe flow. */
  instanceReturnUrl(payment: Payment, outcome: "success" | "cancel"): string | undefined {
    if (outcome === "success") return payment.successUrl;
    return payment.cancelUrl;
  }

  findPaymentById(paymentId: string): Payment | undefined {
    return this.store.findPayment(paymentId);
  }

  /** Stable hash helper used by the app to build signatures in tests. */
  static requestHash(body: string): string {
    return crypto.createHash("sha256").update(body).digest("hex");
  }
}
