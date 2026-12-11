/**
 * Minimal Stripe client.
 *
 * The broker only needs a handful of calls, so it uses the REST API directly
 * instead of shipping the SDK: fewer dependencies in a service that must run
 * next to self-hosted instances. The interface is also what the tests fake.
 */

export type StripeAccount = {
  id: string;
  charges_enabled: boolean;
  payouts_enabled: boolean;
  requirements: { currently_due: string[] };
  /** Stripe already holds the information and is reviewing it. */
  verification_pending?: boolean;
  country?: string;
  livemode: boolean;
};

export type StripeAccountLink = {
  url: string;
  expires_at?: number;
};

export type StripeCheckoutSession = {
  id: string;
  url: string;
  expires_at?: number;
  amount_total?: number;
  payment_status?: "paid" | "unpaid" | "no_payment_required";
  status?: "open" | "complete" | "expired";
  payment_intent?: string;
  subscription?: string;
  /** Customer Checkout created or reused, needed to save the card. */
  customer?: string;
  /** Invoice created by Checkout for this payment or the first subscription invoice. */
  invoice?: string;
  live_mode?: boolean;
  livemode?: boolean;
};

export type StripePaymentIntent = {
  id: string;
  status: string;
  customer?: string;
  payment_method?: string;
  amount?: number;
  currency?: string;
  /** Present when the retrieve call expands `payment_method`. */
  cardBrand?: string;
  cardLast4?: string;
  last_payment_error?: { code?: string; message?: string };
};

export type StripeCustomer = { id: string };

export type CreateCustomerInput = {
  email?: string;
  name?: string;
  metadata: Record<string, string>;
};

export type CreatePaymentIntentInput = {
  amountCents: number;
  currency: string;
  customerId: string;
  paymentMethodId?: string;
  feeCents: number;
  metadata: Record<string, string>;
  description?: string;
  receiptEmail?: string;
};

export type StripeInvoice = {
  id: string;
  hosted_invoice_url?: string;
  invoice_pdf?: string;
  status?: string;
  subscription?: string;
  amount_paid?: number;
  currency?: string;
  /** "subscription_create", "subscription_cycle", "subscription_update"… */
  billing_reason?: string;
};

/** The fields of a Stripe subscription the broker actually needs. */
export type StripeSubscription = {
  id: string;
  status: string;
  customer?: string;
  /** Stripe moved this to the subscription item in recent API versions. */
  current_period_end?: number;
  cancel_at_period_end?: boolean;
  canceled_at?: number;
};

export type StripeRefund = {
  id: string;
  amount: number;
  status: string;
  charge?: string;
  payment_intent?: string;
};

export type CreateAccountInput = {
  email?: string;
  displayName: string;
  country: string;
  currency: string;
  instanceId: string;
  livemode: boolean;
};

export type CreateCheckoutInput = {
  instanceId: string;
  paymentId: string;
  amountCents: number;
  feeCents: number;
  commissionBps: number;
  currency: string;
  productName: string;
  productDescription?: string;
  kind: "topup" | "subscription";
  interval?: "month" | "year";
  userRef: string;
  customerEmail?: string;
  /** Existing Stripe customer; Checkout creates one when absent and asked. */
  customerId?: string;
  /** Ask Stripe to keep the card for an off-session auto top-up. */
  savePaymentMethod?: boolean;
  successUrl: string;
  cancelUrl: string;
  applicationFeePercent?: number;
  metadata: Record<string, string>;
};

export type CreateRefundInput = {
  paymentIntentId: string;
  amountCents?: number;
  refundApplicationFee: boolean;
  reason?: string;
  metadata?: Record<string, string>;
};

export interface StripeGateway {
  createAccount(input: CreateAccountInput, idempotencyKey: string): Promise<StripeAccount>;
  createAccountLink(
    accountId: string,
    input: { returnUrl: string; refreshUrl: string },
  ): Promise<StripeAccountLink>;
  createLoginLink(accountId: string): Promise<{ url: string }>;
  retrieveAccount(accountId: string): Promise<StripeAccount>;
  createCustomer(
    input: CreateCustomerInput,
    stripeAccountId: string | undefined,
    idempotencyKey: string,
  ): Promise<StripeCustomer>;
  createCheckoutSession(
    input: CreateCheckoutInput,
    stripeAccountId: string | undefined,
    idempotencyKey: string,
  ): Promise<StripeCheckoutSession>;
  createPaymentIntent(
    input: CreatePaymentIntentInput,
    stripeAccountId: string | undefined,
    idempotencyKey: string,
  ): Promise<StripePaymentIntent>;
  retrievePaymentIntent(
    paymentIntentId: string,
    stripeAccountId?: string,
  ): Promise<StripePaymentIntent>;
  retrieveCheckoutSession(
    sessionId: string,
    stripeAccountId?: string,
  ): Promise<StripeCheckoutSession>;
  retrieveInvoice(
    invoiceId: string,
    stripeAccountId?: string,
  ): Promise<StripeInvoice>;
  retrieveSubscription(
    subscriptionId: string,
    stripeAccountId?: string,
  ): Promise<StripeSubscription>;
  updateSubscription(
    subscriptionId: string,
    input: { cancelAtPeriodEnd: boolean },
    stripeAccountId?: string,
  ): Promise<StripeSubscription>;
  createRefund(
    input: CreateRefundInput,
    stripeAccountId: string | undefined,
    idempotencyKey: string,
  ): Promise<StripeRefund>;
}

export class StripeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "StripeError";
  }
}

function flatten(
  value: unknown,
  prefix: string,
  output: URLSearchParams,
): void {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => flatten(entry, `${prefix}[${index}]`, output));
    return;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      flatten(entry, prefix ? `${prefix}[${key}]` : key, output);
    }
    return;
  }
  output.append(prefix, String(value));
}

function formBody(value: Record<string, unknown>): string {
  const output = new URLSearchParams();
  flatten(value, "", output);
  return output.toString();
}

/**
 * Stripe v2 reads `include` as an indexed array in the query string. The
 * `include[]=` shorthand is rejected with `invalid_fields`, which silently
 * froze every account refresh and left completed accounts "pending".
 */
function includeQuery(fields: readonly string[]): string {
  return fields
    .map(
      (field, index) =>
        `${encodeURIComponent(`include[${index}]`)}=${encodeURIComponent(field)}`,
    )
    .join("&");
}

export type StripeClientOptions = {
  secretKey: string;
  apiVersion?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
};

export class StripeRestClient implements StripeGateway {
  private readonly secretKey: string;
  private readonly apiVersion: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: StripeClientOptions) {
    this.secretKey = options.secretKey;
    this.apiVersion = options.apiVersion ?? "2026-11-18.preview";
    this.baseUrl = (options.baseUrl ?? "https://api.stripe.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    options: {
      body?: Record<string, unknown>;
      stripeAccount?: string;
      idempotencyKey?: string;
    } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.secretKey}`,
      "stripe-version": this.apiVersion,
    };
    if (options.stripeAccount) headers["stripe-account"] = options.stripeAccount;
    if (options.idempotencyKey) headers["idempotency-key"] = options.idempotencyKey;
    let body: string | undefined;
    if (options.body) {
      // Stripe v2 only accepts JSON; v1 keeps the classic form encoding.
      if (path.startsWith("/v2/")) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(options.body);
      } else {
        headers["content-type"] = "application/x-www-form-urlencoded";
        body = formBody(options.body);
      }
    }
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body,
    });
    const text = await response.text();
    const payload = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!response.ok) {
      const error = (payload.error ?? {}) as { message?: string; code?: string };
      throw new StripeError(
        response.status,
        error.code,
        error.message ?? `Stripe request failed (${response.status})`,
      );
    }
    return payload as T;
  }

  async createAccount(
    input: CreateAccountInput,
    idempotencyKey: string,
  ): Promise<StripeAccount> {
    // French platforms must send identity details, display_name and
    // contact_email through an account token. The broker cannot mint one
    // server-side in live mode, so it creates the account with the country only
    // and lets Stripe's hosted onboarding collect the legal entity. The instance
    // keeps the display name and email on its side.
    const query = includeQuery(["configuration.merchant", "requirements"]);
    const payload = await this.request<Record<string, unknown>>(
      "POST",
      `/v2/core/accounts?${query}`,
      {
        idempotencyKey,
        body: {
          dashboard: "express",
          identity: { country: input.country },
          configuration: {
            merchant: { capabilities: { card_payments: { requested: true } } },
          },
          defaults: {
            currency: input.currency.toLowerCase(),
            responsibilities: {
              fees_collector: "stripe",
              losses_collector: "stripe",
            },
            locales: ["fr-FR", "en-US"],
          },
          metadata: { instance_id: input.instanceId, platform: "multivibe" },
        },
      },
    );
    return normalizeAccount(payload, input.livemode);
  }

  async createAccountLink(
    accountId: string,
    input: { returnUrl: string; refreshUrl: string },
  ): Promise<StripeAccountLink> {
    const payload = await this.request<Record<string, unknown>>(
      "POST",
      "/v2/core/account_links",
      {
        body: {
          account: accountId,
          use_case: {
            type: "account_onboarding",
            account_onboarding: {
              // From API version 2026-09-30 the v2 account link infers the
              // configurations from the account itself; sending `configurations`
              // is now an error. Ask for everything eventually due so the admin
              // does not come back twice.
              collection_options: { fields: "eventually_due" },
              return_url: input.returnUrl,
              refresh_url: input.refreshUrl,
            },
          },
        },
      },
    );
    return {
      url: String(payload.url ?? ""),
      ...(typeof payload.expires_at === "number" ? { expires_at: payload.expires_at } : {}),
    };
  }

  async createLoginLink(accountId: string): Promise<{ url: string }> {
    const payload = await this.request<Record<string, unknown>>(
      "POST",
      `/v1/accounts/${encodeURIComponent(accountId)}/login_links`,
    );
    return { url: String(payload.url ?? "") };
  }

  async retrieveAccount(accountId: string): Promise<StripeAccount> {
    const query = includeQuery(["configuration.merchant", "requirements", "identity"]);
    const payload = await this.request<Record<string, unknown>>(
      "GET",
      `/v2/core/accounts/${encodeURIComponent(accountId)}?${query}`,
    );
    return normalizeAccount(payload, Boolean(payload.livemode));
  }

  async createCustomer(
    input: CreateCustomerInput,
    stripeAccountId: string | undefined,
    idempotencyKey: string,
  ): Promise<StripeCustomer> {
    const payload = await this.request<Record<string, unknown>>("POST", "/v1/customers", {
      stripeAccount: stripeAccountId,
      idempotencyKey,
      body: {
        metadata: input.metadata,
        ...(input.email ? { email: input.email } : {}),
        ...(input.name ? { name: input.name.slice(0, 200) } : {}),
      },
    });
    return { id: String(payload.id ?? "") };
  }

  async createCheckoutSession(
    input: CreateCheckoutInput,
    stripeAccountId: string | undefined,
    idempotencyKey: string,
  ): Promise<StripeCheckoutSession> {
    const metadata: Record<string, string> = { ...input.metadata };
    const lineItem = {
      quantity: 1,
      price_data: {
        currency: input.currency.toLowerCase(),
        unit_amount: input.amountCents,
        product_data: {
          name: input.productName.slice(0, 250),
          ...(input.productDescription
            ? { description: input.productDescription.slice(0, 500) }
            : {}),
        },
        ...(input.kind === "subscription"
          ? { recurring: { interval: input.interval ?? "month" } }
          : {}),
      },
    };
    const body: Record<string, unknown> = {
      mode: input.kind === "subscription" ? "subscription" : "payment",
      line_items: [lineItem],
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      client_reference_id: input.userRef,
      metadata,
      ...(input.customerId
        ? { customer: input.customerId }
        : input.customerEmail
          ? { customer_email: input.customerEmail }
          : {}),
      ...(!input.customerId && input.savePaymentMethod ? { customer_creation: "always" } : {}),
    };
    if (input.kind === "subscription") {
      body.subscription_data = {
        metadata,
        ...(input.applicationFeePercent !== undefined
          ? { application_fee_percent: input.applicationFeePercent }
          : {}),
      };
    } else {
      body.payment_intent_data = {
        metadata,
        ...(input.feeCents > 0 ? { application_fee_amount: input.feeCents } : {}),
        // Keep the card on file so a low balance can be topped up later
        // without sending the member back through Checkout.
        ...(input.savePaymentMethod ? { setup_future_usage: "off_session" } : {}),
      };
      // Ask Stripe for a customer-facing invoice so members can download
      // their receipt without an instance-side document store.
      body.invoice_creation = { enabled: true };
    }
    const payload = await this.request<Record<string, unknown>>(
      "POST",
      "/v1/checkout/sessions",
      { body, stripeAccount: stripeAccountId, idempotencyKey },
    );
    return normalizeSession(payload);
  }

  async createPaymentIntent(
    input: CreatePaymentIntentInput,
    stripeAccountId: string | undefined,
    idempotencyKey: string,
  ): Promise<StripePaymentIntent> {
    const payload = await this.request<Record<string, unknown>>(
      "POST",
      "/v1/payment_intents",
      {
        stripeAccount: stripeAccountId,
        idempotencyKey,
        body: {
          amount: input.amountCents,
          currency: input.currency.toLowerCase(),
          customer: input.customerId,
          ...(input.paymentMethodId ? { payment_method: input.paymentMethodId } : {}),
          // Off-session means the member is not in the browser: a card that
          // needs 3-D Secure comes back as `requires_action` instead of opening
          // a challenge, and the instance asks the member to pay manually.
          confirm: true,
          off_session: true,
          metadata: input.metadata,
          ...(input.feeCents > 0 ? { application_fee_amount: input.feeCents } : {}),
          ...(input.description ? { description: input.description.slice(0, 500) } : {}),
          ...(input.receiptEmail ? { receipt_email: input.receiptEmail } : {}),
        },
      },
    );
    return normalizePaymentIntent(payload);
  }

  async retrievePaymentIntent(
    paymentIntentId: string,
    stripeAccountId?: string,
  ): Promise<StripePaymentIntent> {
    const payload = await this.request<Record<string, unknown>>(
      "GET",
      `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=payment_method`,
      { stripeAccount: stripeAccountId },
    );
    return normalizePaymentIntent(payload);
  }

  async retrieveCheckoutSession(
    sessionId: string,
    stripeAccountId?: string,
  ): Promise<StripeCheckoutSession> {
    const payload = await this.request<Record<string, unknown>>(
      "GET",
      `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
      { stripeAccount: stripeAccountId },
    );
    return normalizeSession(payload);
  }

  async retrieveInvoice(
    invoiceId: string,
    stripeAccountId?: string,
  ): Promise<StripeInvoice> {
    const payload = await this.request<Record<string, unknown>>(
      "GET",
      `/v1/invoices/${encodeURIComponent(invoiceId)}`,
      { stripeAccount: stripeAccountId },
    );
    return {
      id: String(payload.id ?? invoiceId),
      ...(typeof payload.hosted_invoice_url === "string"
        ? { hosted_invoice_url: payload.hosted_invoice_url }
        : {}),
      ...(typeof payload.invoice_pdf === "string"
        ? { invoice_pdf: payload.invoice_pdf }
        : {}),
      ...(typeof payload.status === "string" ? { status: payload.status } : {}),
      ...(typeof payload.subscription === "string" ? { subscription: payload.subscription } : {}),
      ...(typeof payload.amount_paid === "number" ? { amount_paid: payload.amount_paid } : {}),
      ...(typeof payload.currency === "string" ? { currency: payload.currency } : {}),
      ...(typeof payload.billing_reason === "string"
        ? { billing_reason: payload.billing_reason }
        : {}),
    };
  }

  async retrieveSubscription(
    subscriptionId: string,
    stripeAccountId?: string,
  ): Promise<StripeSubscription> {
    const payload = await this.request<Record<string, unknown>>(
      "GET",
      `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
      { stripeAccount: stripeAccountId },
    );
    return normalizeSubscription(payload, subscriptionId);
  }

  async updateSubscription(
    subscriptionId: string,
    input: { cancelAtPeriodEnd: boolean },
    stripeAccountId?: string,
  ): Promise<StripeSubscription> {
    const payload = await this.request<Record<string, unknown>>(
      "POST",
      `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
      {
        stripeAccount: stripeAccountId,
        body: { cancel_at_period_end: input.cancelAtPeriodEnd },
      },
    );
    return normalizeSubscription(payload, subscriptionId);
  }

  async createRefund(
    input: CreateRefundInput,
    stripeAccountId: string | undefined,
    idempotencyKey: string,
  ): Promise<StripeRefund> {
    const payload = await this.request<Record<string, unknown>>("POST", "/v1/refunds", {
      stripeAccount: stripeAccountId,
      idempotencyKey,
      body: {
        payment_intent: input.paymentIntentId,
        ...(input.amountCents ? { amount: input.amountCents } : {}),
        ...(input.refundApplicationFee ? { refund_application_fee: true } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      },
    });
    return {
      id: String(payload.id ?? ""),
      amount: Number(payload.amount ?? 0),
      status: String(payload.status ?? "pending"),
      ...(typeof payload.charge === "string" ? { charge: payload.charge } : {}),
      ...(typeof payload.payment_intent === "string"
        ? { payment_intent: payload.payment_intent }
        : {}),
    };
  }
}

function normalizePaymentIntent(payload: Record<string, unknown>): StripePaymentIntent {
  // The retrieve call expands `payment_method`; a plain id arrives otherwise.
  const method = payload.payment_method;
  const card =
    method && typeof method === "object"
      ? ((method as Record<string, unknown>).card as Record<string, unknown> | undefined)
      : undefined;
  const error = payload.last_payment_error as Record<string, unknown> | undefined;
  return {
    id: String(payload.id ?? ""),
    status: String(payload.status ?? "unknown"),
    ...(typeof payload.customer === "string" ? { customer: payload.customer } : {}),
    ...(typeof method === "string"
      ? { payment_method: method }
      : method && typeof method === "object" && typeof (method as Record<string, unknown>).id === "string"
        ? { payment_method: String((method as Record<string, unknown>).id) }
        : {}),
    ...(typeof payload.amount === "number" ? { amount: payload.amount } : {}),
    ...(typeof payload.currency === "string" ? { currency: payload.currency } : {}),
    ...(typeof card?.brand === "string" ? { cardBrand: card.brand } : {}),
    ...(typeof card?.last4 === "string" ? { cardLast4: card.last4 } : {}),
    ...(error
      ? {
          last_payment_error: {
            ...(typeof error.code === "string" ? { code: error.code } : {}),
            ...(typeof error.message === "string" ? { message: error.message } : {}),
          },
        }
      : {}),
  };
}

function normalizeSubscription(
  payload: Record<string, unknown>,
  fallbackId: string,
): StripeSubscription {
  // Stripe has moved `current_period_end` onto the subscription item in recent
  // API versions, so read both shapes.
  const items = (payload.items ?? {}) as Record<string, unknown>;
  const firstItem = Array.isArray(items.data)
    ? ((items.data as Record<string, unknown>[])[0] ?? {})
    : {};
  const periodEnd =
    typeof payload.current_period_end === "number"
      ? payload.current_period_end
      : typeof firstItem.current_period_end === "number"
        ? firstItem.current_period_end
        : undefined;
  return {
    id: String(payload.id ?? fallbackId),
    status: String(payload.status ?? "unknown"),
    ...(typeof payload.customer === "string" ? { customer: payload.customer } : {}),
    ...(periodEnd !== undefined ? { current_period_end: periodEnd } : {}),
    cancel_at_period_end: payload.cancel_at_period_end === true,
    ...(typeof payload.canceled_at === "number" ? { canceled_at: payload.canceled_at } : {}),
  };
}

function normalizeSession(payload: Record<string, unknown>): StripeCheckoutSession {
  return {
    id: String(payload.id ?? ""),
    url: String(payload.url ?? ""),
    ...(typeof payload.expires_at === "number" ? { expires_at: payload.expires_at } : {}),
    ...(typeof payload.amount_total === "number" ? { amount_total: payload.amount_total } : {}),
    ...(payload.payment_status
      ? { payment_status: payload.payment_status as StripeCheckoutSession["payment_status"] }
      : {}),
    ...(payload.status ? { status: payload.status as StripeCheckoutSession["status"] } : {}),
    ...(typeof payload.payment_intent === "string"
      ? { payment_intent: payload.payment_intent }
      : {}),
    ...(typeof payload.subscription === "string" ? { subscription: payload.subscription } : {}),
    ...(typeof payload.customer === "string" ? { customer: payload.customer } : {}),
    ...(typeof payload.invoice === "string" ? { invoice: payload.invoice } : {}),
    livemode: Boolean(payload.livemode),
  };
}

function normalizeAccount(payload: Record<string, unknown>, fallbackLivemode: boolean): StripeAccount {
  const configuration = (payload.configuration ?? {}) as Record<string, unknown>;
  const merchant = (configuration.merchant ?? {}) as Record<string, unknown>;
  const capabilities = (merchant.capabilities ?? {}) as Record<string, unknown>;
  const card = (capabilities.card_payments ?? {}) as Record<string, unknown>;
  const balance = (capabilities.stripe_balance ?? {}) as Record<string, unknown>;
  const payouts = (balance.payouts ?? {}) as Record<string, unknown>;
  const identity = (payload.identity ?? {}) as Record<string, unknown>;
  const requirements = (payload.requirements ?? {}) as Record<string, unknown>;
  const entries = Array.isArray(requirements.entries)
    ? (requirements.entries as Record<string, unknown>[])
    : [];
  const due = new Set<string>();
  let verificationPending = false;
  for (const entry of entries) {
    if (!requirementBlocksCardPayments(entry)) continue;
    const status = requirementDeadlineStatus(entry);
    // Stripe is still collecting the requirement: the admin has nothing to
    // fill, and the account is awaiting verification.
    if (status === "eventually_due") continue;
    const awaitedByStripe =
      entry.awaiting_action_from === "stripe" ||
      entry.awaiting_action === false;
    if (awaitedByStripe) {
      verificationPending = true;
      continue;
    }
    if (status === "pending_verification") {
      verificationPending = true;
      continue;
    }
    if (status === undefined || status === "currently_due" || status === "past_due") {
      due.add(String(entry.description ?? entry.code ?? "requirement"));
    }
  }
  // Accounts v1 payloads list requirements as flat arrays.
  if (Array.isArray(requirements.currently_due)) {
    for (const key of requirements.currently_due as unknown[]) due.add(String(key));
  }
  if (
    Array.isArray(requirements.pending_verification) &&
    (requirements.pending_verification as unknown[]).length > 0
  ) {
    verificationPending = true;
  }
  const chargesEnabled =
    card.status === "active" ||
    (payload.charges_enabled === true);
  // The identity block stays empty until the admin completes the hosted flow.
  // Once Stripe holds a legal entity but card payments are not active yet and
  // nothing is due, the account is under review rather than waiting for input.
  const submitted =
    typeof identity.entity_type === "string" && identity.entity_type.length > 0;
  return {
    id: String(payload.id ?? ""),
    charges_enabled: chargesEnabled,
    payouts_enabled:
      payload.payouts_enabled === true ||
      payouts.status === "active" ||
      meridianPayouts(card),
    requirements: { currently_due: [...due] },
    verification_pending:
      verificationPending || (submitted && !chargesEnabled && due.size === 0),
    ...(typeof payload.country === "string"
      ? { country: payload.country }
      : typeof identity.country === "string"
        ? { country: identity.country }
        : {}),
    livemode: Boolean(payload.livemode ?? fallbackLivemode),
  };
}

function requirementDeadlineStatus(entry: Record<string, unknown>): string | undefined {
  const minimum = entry.minimum_deadline as Record<string, unknown> | undefined;
  if (typeof minimum?.status === "string") return minimum.status;
  const impact = entry.impact as Record<string, unknown> | undefined;
  const restricts = impact?.restricts_capabilities;
  if (Array.isArray(restricts)) {
    for (const capability of restricts as Record<string, unknown>[]) {
      const deadline = capability?.deadline as Record<string, unknown> | undefined;
      if (typeof deadline?.status === "string") return deadline.status;
    }
  }
  return undefined;
}

/**
 * A requirement blocks card payments when Stripe lists `card_payments` among
 * the capabilities it restricts. Accounts v1 used a flat
 * `impacted_capabilities` array; entries without impact metadata are kept
 * because they still block the account.
 */
function requirementBlocksCardPayments(entry: Record<string, unknown>): boolean {
  const impact = entry.impact as Record<string, unknown> | undefined;
  const restricts = impact?.restricts_capabilities;
  if (Array.isArray(restricts) && restricts.length > 0) {
    return (restricts as Record<string, unknown>[]).some(
      (capability) => String(capability?.capability ?? "") === "card_payments",
    );
  }
  const legacy = entry.impacted_capabilities;
  if (Array.isArray(legacy) && legacy.length > 0) {
    return legacy.map(String).includes("card_payments");
  }
  return true;
}

/** v2 exposes payouts through the merchant configuration's status. */
function meridianPayouts(card: Record<string, unknown>): boolean {
  const statusDetails = (card.status_details ?? {}) as Record<string, unknown>;
  return statusDetails.payouts_enabled === true;
}
