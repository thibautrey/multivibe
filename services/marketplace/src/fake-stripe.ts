import crypto from "node:crypto";
import type {
  CreateAccountInput,
  CreateCheckoutInput,
  CreateCustomerInput,
  CreatePaymentIntentInput,
  CreateRefundInput,
  StripeAccount,
  StripeAccountLink,
  StripeCheckoutSession,
  StripeCustomer,
  StripeGateway,
  StripeInvoice,
  StripePaymentIntent,
  StripeRefund,
  StripeSubscription,
} from "./stripe.js";

export function signature(secret: string, method: string, path: string, body = ""): {
  timestamp: string;
  signature: string;
} {
  const timestamp = String(Date.now());
  const digest = crypto.createHash("sha256").update(body).digest("hex");
  const value = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${method.toUpperCase()}.${path}.${digest}`)
    .digest("hex");
  return { timestamp, signature: value };
}

/** In-memory Stripe used by the broker tests; no network, no real keys. */
export class FakeStripe implements StripeGateway {
  accounts = new Map<string, StripeAccount>();
  customers = new Map<string, StripeCustomer>();
  sessions = new Map<string, StripeCheckoutSession>();
  paymentIntents = new Map<string, StripePaymentIntent>();
  invoices = new Map<string, StripeInvoice>();
  refunds = new Map<string, StripeRefund>();
  subscriptions = new Map<string, StripeSubscription>();
  subscriptionUpdates: { subscriptionId: string; cancelAtPeriodEnd: boolean }[] = [];
  checkoutCalls: { input: CreateCheckoutInput; account?: string }[] = [];
  customerCalls: { input: CreateCustomerInput; account?: string }[] = [];
  paymentIntentCalls: { input: CreatePaymentIntentInput; account?: string }[] = [];
  refundCalls: { input: CreateRefundInput; account?: string }[] = [];
  /** Test knob: what the next off-session charge returns. */
  paymentIntentStatus = "succeeded";
  paymentIntentErrorCode = "card_declined";
  accountLinks = 0;
  private counter = 0;

  async createAccount(input: CreateAccountInput): Promise<StripeAccount> {
    const id = `acct_test_${++this.counter}`;
    const account: StripeAccount = {
      id,
      charges_enabled: false,
      payouts_enabled: false,
      requirements: { currently_due: ["business_profile.url"] },
      country: input.country,
      livemode: input.livemode,
    };
    this.accounts.set(id, account);
    return structuredClone(account);
  }

  async createAccountLink(accountId: string): Promise<StripeAccountLink> {
    this.accountLinks += 1;
    // Real Stripe account links are single-use, so every call must look
    // different: a replayed URL would bounce the admin to refresh_url.
    return {
      url: `https://connect.stripe.test/${accountId}/${this.accountLinks}`,
      expires_at: Date.now() + 300_000,
    };
  }

  async createLoginLink(accountId: string): Promise<{ url: string }> {
    return { url: `https://dashboard.stripe.test/${accountId}` };
  }

  async retrieveAccount(accountId: string): Promise<StripeAccount> {
    const account = this.accounts.get(accountId);
    if (!account) throw new Error("no such account");
    return structuredClone(account);
  }

  async createCustomer(
    input: CreateCustomerInput,
    stripeAccountId?: string,
  ): Promise<StripeCustomer> {
    this.customerCalls.push({ input, ...(stripeAccountId ? { account: stripeAccountId } : {}) });
    const id = `cus_test_${++this.counter}`;
    const customer = { id };
    this.customers.set(id, customer);
    return structuredClone(customer);
  }

  async createPaymentIntent(
    input: CreatePaymentIntentInput,
    stripeAccountId?: string,
  ): Promise<StripePaymentIntent> {
    this.paymentIntentCalls.push({ input, ...(stripeAccountId ? { account: stripeAccountId } : {}) });
    const id = `pi_auto_${++this.counter}`;
    const status = this.paymentIntentStatus;
    const intent: StripePaymentIntent = {
      id,
      status,
      customer: input.customerId,
      payment_method: input.paymentMethodId ?? "pm_test_saved",
      ...(status === "requires_payment_method"
        ? { last_payment_error: { code: this.paymentIntentErrorCode } }
        : {}),
    };
    this.paymentIntents.set(id, intent);
    return structuredClone(intent);
  }

  async retrievePaymentIntent(paymentIntentId: string): Promise<StripePaymentIntent> {
    const intent = this.paymentIntents.get(paymentIntentId);
    if (!intent) throw new Error("no such payment intent");
    return structuredClone(intent);
  }

  async createCheckoutSession(
    input: CreateCheckoutInput,
    stripeAccountId: string | undefined,
  ): Promise<StripeCheckoutSession> {
    this.checkoutCalls.push({ input, account: stripeAccountId });
    const id = `cs_test_${++this.counter}`;
    const invoiceId = `in_test_${++this.counter}`;
    this.invoices.set(invoiceId, {
      id: invoiceId,
      hosted_invoice_url: `https://invoice.stripe.test/${invoiceId}`,
      invoice_pdf: `https://invoice.stripe.test/${invoiceId}.pdf`,
      status: "draft",
    });
    const customerId = input.customerId ?? `cus_test_${++this.counter}`;
    if (!this.customers.has(customerId)) {
      this.customers.set(customerId, { id: customerId });
    }
    const intentId = `pi_test_${++this.counter}`;
    this.paymentIntents.set(intentId, {
      id: intentId,
      status: "requires_payment_method",
      customer: customerId,
      ...(input.kind === "topup"
        ? { payment_method: "pm_test_saved", cardBrand: "visa", cardLast4: "4242" }
        : {}),
    });
    const session: StripeCheckoutSession = {
      id,
      url: `https://checkout.stripe.test/${id}`,
      expires_at: Date.now() + 3600_000,
      amount_total: input.amountCents,
      payment_status: "unpaid",
      status: "open",
      payment_intent: intentId,
      customer: customerId,
      invoice: invoiceId,
      ...(input.kind === "subscription" ? { subscription: this.openSubscription(input).id } : {}),
      livemode: false,
    };
    this.sessions.set(id, session);
    return structuredClone(session);
  }

  /** Create the recurring side of a subscription Checkout, as Stripe does. */
  private openSubscription(input: CreateCheckoutInput): StripeSubscription {
    const id = `sub_test_${++this.counter}`;
    const subscription: StripeSubscription = {
      id,
      status: "active",
      customer: input.customerId,
      current_period_end: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
      cancel_at_period_end: false,
    };
    this.subscriptions.set(id, subscription);
    return subscription;
  }

  async retrieveSubscription(subscriptionId: string): Promise<StripeSubscription> {
    const subscription = this.subscriptions.get(subscriptionId);
    if (!subscription) throw new Error("no such subscription");
    return structuredClone(subscription);
  }

  async updateSubscription(
    subscriptionId: string,
    input: { cancelAtPeriodEnd: boolean },
  ): Promise<StripeSubscription> {
    const subscription = this.subscriptions.get(subscriptionId);
    if (!subscription) throw new Error("no such subscription");
    subscription.cancel_at_period_end = input.cancelAtPeriodEnd;
    this.subscriptionUpdates.push({ subscriptionId, ...input });
    return structuredClone(subscription);
  }

  /** Simulate a renewal: Stripe advances the paid period and invoices. */
  renewSubscription(subscriptionId: string): StripeSubscription {
    const subscription = this.subscriptions.get(subscriptionId);
    if (!subscription) throw new Error("no such subscription");
    subscription.current_period_end = (subscription.current_period_end ?? 0) + 30 * 24 * 60 * 60;
    subscription.status = "active";
    return structuredClone(subscription);
  }

  async retrieveCheckoutSession(sessionId: string): Promise<StripeCheckoutSession> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("no such session");
    return structuredClone(session);
  }

  async retrieveInvoice(invoiceId: string): Promise<StripeInvoice> {
    const invoice = this.invoices.get(invoiceId);
    if (!invoice) throw new Error("no such invoice");
    return structuredClone(invoice);
  }

  async createRefund(
    input: CreateRefundInput,
    stripeAccountId: string | undefined,
  ): Promise<StripeRefund> {
    this.refundCalls.push({ input, account: stripeAccountId });
    const id = `re_test_${++this.counter}`;
    const refund: StripeRefund = {
      id,
      amount: input.amountCents ?? 1000,
      status: "succeeded",
      payment_intent: input.paymentIntentId,
    };
    this.refunds.set(id, refund);
    return structuredClone(refund);
  }

  /** Simulate a completed card payment before the webhook arrives. */
  markPaid(sessionId: string): StripeCheckoutSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("no such session");
    session.payment_status = "paid";
    session.status = "complete";
    if (session.payment_intent) {
      const intent = this.paymentIntents.get(session.payment_intent);
      if (intent) intent.status = "succeeded";
    }
    return structuredClone(session);
  }

  enableCharges(accountId: string): void {
    const account = this.accounts.get(accountId);
    if (!account) throw new Error("no such account");
    account.charges_enabled = true;
    account.payouts_enabled = true;
    account.requirements = { currently_due: [] };
  }
}
