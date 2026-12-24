import Stripe from "stripe";
import {
  STRIPE_API_VERSION,
  type StripeRuntimeConfiguration
} from "./stripeDonations";
import { sha256Hex, utf8Bytes } from "../utils/encoding";

const REQUEST_TIMEOUT_MS = 80_000;
const REQUEST_REPETITIONS = 2;
/** How long one create can keep sending requests to Stripe, but for the second or two of pauses between them. */
export const STRIPE_CREATE_DURATION_LIMIT_MS = REQUEST_TIMEOUT_MS * (1 + REQUEST_REPETITIONS);
const LISTED_SESSIONS_LIMIT = 500;
const MOCK_EXPIRES_AT = 1_786_370_400;

export interface StripeCheckoutSnapshot {
  id: string;
  clientReferenceId: string | null;
  url: string | null;
  clientSecret: string | null;
  livemode: boolean;
  status: "complete" | "expired" | "open" | null;
  paymentStatus: "no_payment_required" | "paid" | "unpaid";
  mode: "payment" | "setup" | "subscription";
  amountTotal: number | null;
  currency: string | null;
  customerId: string | null;
  subscriptionId: string | null;
  paymentIntentId: string | null;
  donorName: string | null;
  donorEmail: string | null;
  metadata: Record<string, string>;
  expiresAt: number;
}

export interface StripeLegacySubscriptionSnapshot {
  id: string;
  livemode: boolean;
  status: string;
  customerId: string | null;
  donorName: string | null;
  donorEmail: string | null;
  metadata: Record<string, string>;
  items: Array<{
    amountCents: number | null;
    currency: string | null;
    interval: string | null;
    intervalCount: number | null;
    productName: string | null;
  }>;
}

export interface StripeLegacyInvoiceSnapshot {
  id: string;
  livemode: boolean;
  amountPaid: number;
  currency: string;
  paidAt: number | null;
  payments: Array<{
    type: string | null;
    paymentIntentId: string | null;
    status: string | null;
    amountPaid: number | null;
  }>;
}

export interface StripeGateway {
  retrieveLegacySubscription(subscriptionId: string): Promise<StripeLegacySubscriptionSnapshot>;
  listPaidSubscriptionInvoices(
    subscriptionId: string,
    paidFromSeconds: number
  ): Promise<StripeLegacyInvoiceSnapshot[]>;
  updateSubscriptionMetadata(subscriptionId: string, metadata: Record<string, string>): Promise<void>;
  createCheckoutSession(
    params: Stripe.Checkout.SessionCreateParams,
    idempotencyKey: string
  ): Promise<StripeCheckoutSnapshot>;
  retrieveCheckoutSession(sessionId: string): Promise<StripeCheckoutSnapshot>;
  /** Every Checkout Session of the account created since then, or an error when there are too many to read. */
  listCheckoutSessionsSince(createdFromSeconds: number): Promise<StripeCheckoutSnapshot[]>;
  createBillingPortalSession(input: {
    customerId: string;
    configurationId: string;
    returnUrl: string;
  }): Promise<{ url: string }>;
  constructWebhookEvent(
    rawBody: string,
    signature: string,
    receivedAtSeconds?: number
  ): Promise<StripeWebhookVerificationResult>;
}

export interface StripeWebhookVerificationResult {
  event: Stripe.Event;
  verification: {
    slot: "ACTIVE" | "NEXT";
    generation: string;
  };
}

interface StripeWebhookSecretCandidate {
  slot: "ACTIVE" | "NEXT";
  secret: string;
}

export function stripeWebhookSecretGeneration(secret: string): Promise<string> {
  return sha256Hex(utf8Bytes(secret));
}

export class StripeWebhookSignatureError extends Error {
  constructor() {
    super("Stripe webhook signature rejected");
    this.name = "StripeWebhookSignatureError";
  }
}

export function createStripeGateway(configuration: StripeRuntimeConfiguration): StripeGateway {
  const proxy = configuration.apiProxyUrl ? new URL(configuration.apiProxyUrl) : null;
  const stripe = new Stripe(configuration.apiKey, {
    apiVersion: STRIPE_API_VERSION,
    httpClient: Stripe.createFetchHttpClient(),
    timeout: REQUEST_TIMEOUT_MS,
    maxNetworkRetries: REQUEST_REPETITIONS,
    telemetry: false,
    ...(proxy ? {
      host: proxy.hostname,
      port: proxy.port,
      protocol: "http" as const
    } : {})
  });
  return configuration.mock
    ? new MockStripeGateway(stripe, webhookSecrets(configuration), configuration.mockAccount)
    : new ApiStripeGateway(stripe, webhookSecrets(configuration));
}

function webhookSecrets(configuration: StripeRuntimeConfiguration): StripeWebhookSecretCandidate[] {
  return configuration.webhookSecretNext
    ? [
        { slot: "ACTIVE", secret: configuration.webhookSecret },
        { slot: "NEXT", secret: configuration.webhookSecretNext }
      ]
    : [{ slot: "ACTIVE", secret: configuration.webhookSecret }];
}

class ApiStripeGateway implements StripeGateway {
  constructor(
    private readonly stripe: Stripe,
    private readonly webhookSecrets: StripeWebhookSecretCandidate[]
  ) {}

  async createCheckoutSession(
    params: Stripe.Checkout.SessionCreateParams,
    idempotencyKey: string
  ): Promise<StripeCheckoutSnapshot> {
    let requests = 0;
    const countRequest = () => { requests += 1; };
    this.stripe.on("request", countRequest);
    try {
      return checkoutSnapshot(await this.stripe.checkout.sessions.create(params, { idempotencyKey }));
    } catch (error) {
      // The SDK repeats a request that got no clear answer and throws only the last error.
      // That error may be a rejection although an earlier request opened the session.
      if (requests <= 1) throw error;
      throw new Stripe.errors.StripeConnectionError({
        type: "api_error",
        message: "Stripe Checkout creation was repeated without a clear answer",
        detail: error instanceof Error ? error : undefined
      });
    } finally {
      this.stripe.off("request", countRequest);
    }
  }

  async retrieveCheckoutSession(sessionId: string): Promise<StripeCheckoutSnapshot> {
    return checkoutSnapshot(await this.stripe.checkout.sessions.retrieve(sessionId));
  }

  async listCheckoutSessionsSince(createdFromSeconds: number): Promise<StripeCheckoutSnapshot[]> {
    const sessions: StripeCheckoutSnapshot[] = [];
    for await (const session of this.stripe.checkout.sessions.list({
      created: { gte: createdFromSeconds },
      limit: 100
    })) {
      if (sessions.length === LISTED_SESSIONS_LIMIT) throw new Error("Too many Stripe Checkout Sessions to list");
      sessions.push(checkoutSnapshot(session));
    }
    return sessions;
  }

  async retrieveLegacySubscription(subscriptionId: string): Promise<StripeLegacySubscriptionSnapshot> {
    const subscription = await this.stripe.subscriptions.retrieve(subscriptionId, {
      expand: ["customer", "items.data.price.product"]
    });
    const customer = typeof subscription.customer === "object" && !subscription.customer.deleted
      ? subscription.customer
      : null;
    return {
      id: subscription.id,
      livemode: subscription.livemode,
      status: subscription.status,
      customerId: externalId(subscription.customer),
      donorName: customer?.name ?? null,
      donorEmail: customer?.email ?? null,
      metadata: stringMetadata(subscription.metadata),
      items: subscription.items.data.map((item) => {
        const product = item.price.product;
        return {
          amountCents: item.price.unit_amount === null ? null : item.price.unit_amount * (item.quantity ?? 1),
          currency: item.price.currency,
          interval: item.price.recurring?.interval ?? null,
          intervalCount: item.price.recurring?.interval_count ?? null,
          productName: typeof product === "object" && !product.deleted ? product.name : null
        };
      })
    };
  }

  async listPaidSubscriptionInvoices(
    subscriptionId: string,
    paidFromSeconds: number
  ): Promise<StripeLegacyInvoiceSnapshot[]> {
    const invoices: StripeLegacyInvoiceSnapshot[] = [];
    // An invoice is created shortly before it is paid; the creation window is a
    // coarse pre-filter and paid_at decides membership.
    for await (const invoice of this.stripe.invoices.list({
      subscription: subscriptionId,
      status: "paid",
      created: { gte: paidFromSeconds - 7 * 24 * 60 * 60 },
      expand: ["data.payments"],
      limit: 100
    })) {
      const paidAt = invoice.status_transitions?.paid_at ?? null;
      if (paidAt === null || paidAt < paidFromSeconds) continue;
      invoices.push({
        id: invoice.id ?? "",
        livemode: invoice.livemode,
        amountPaid: invoice.amount_paid,
        currency: invoice.currency,
        paidAt,
        payments: (invoice.payments?.data ?? []).map((payment) => ({
          type: payment.payment.type ?? null,
          paymentIntentId: externalId(payment.payment.payment_intent ?? null),
          status: payment.status ?? null,
          amountPaid: payment.amount_paid ?? null
        }))
      });
    }
    return invoices;
  }

  async updateSubscriptionMetadata(subscriptionId: string, metadata: Record<string, string>): Promise<void> {
    await this.stripe.subscriptions.update(subscriptionId, { metadata });
  }

  async createBillingPortalSession(input: {
    customerId: string;
    configurationId: string;
    returnUrl: string;
  }): Promise<{ url: string }> {
    const session = await this.stripe.billingPortal.sessions.create({
      customer: input.customerId,
      configuration: input.configurationId,
      locale: "es",
      return_url: input.returnUrl
    });
    return { url: session.url };
  }

  async constructWebhookEvent(
    rawBody: string,
    signature: string,
    receivedAtSeconds?: number
  ): Promise<StripeWebhookVerificationResult> {
    for (const candidate of this.webhookSecrets) {
      try {
        const event = await this.stripe.webhooks.constructEventAsync(
          rawBody,
          signature,
          candidate.secret,
          Stripe.webhooks.DEFAULT_TOLERANCE,
          Stripe.createSubtleCryptoProvider(),
          receivedAtSeconds
        );
        return {
          event,
          verification: {
            slot: candidate.slot,
            generation: await stripeWebhookSecretGeneration(candidate.secret)
          }
        };
      } catch {
        // The caller receives one generic rejection after all configured rotation
        // candidates fail. Never log or expose which secret matched.
      }
    }
    throw new StripeWebhookSignatureError();
  }
}

export type MockStripeFailure = "rejected" | "unavailable" | "timeout" | "rate_limited";

/**
 * The Stripe account behind a mock gateway. The Worker makes a gateway per request, so
 * tests that need Stripe to remember a session, or to fail, pass one account to every
 * request as `STRIPE_MOCK_ACCOUNT`. Without it each mock gateway starts empty and never fails.
 */
export class MockStripeAccount {
  /** Every session opened. An idempotency key opens one at most. */
  readonly sessions: StripeCheckoutSnapshot[] = [];
  /** The idempotency key of every create that reached Stripe, failed ones included. */
  readonly createKeys: string[] = [];

  private readonly openedByKey = new Map<string, { request: string; session: StripeCheckoutSnapshot }>();
  private readonly createFailures: Array<{ failure: MockStripeFailure; afterOpening: boolean }> = [];
  private readonly retrieveFailures: MockStripeFailure[] = [];
  private readonly listFailures: MockStripeFailure[] = [];
  private readonly createdAt = new Map<string, number>();

  /** Fails the next create not already planned for. `afterOpening` loses only the answer: the session exists. */
  failNextCreate(failure: MockStripeFailure, { afterOpening = false } = {}): void {
    this.createFailures.push({ failure, afterOpening });
  }

  failNextRetrieve(failure: MockStripeFailure): void {
    this.retrieveFailures.push(failure);
  }

  failNextList(failure: MockStripeFailure): void {
    this.listFailures.push(failure);
  }

  create(params: Stripe.Checkout.SessionCreateParams, idempotencyKey: string): StripeCheckoutSnapshot {
    this.createKeys.push(idempotencyKey);
    const planned = this.createFailures.shift();
    if (planned && !planned.afterOpening) throw mockStripeError(planned.failure);
    const request = JSON.stringify(params);
    let opened = this.openedByKey.get(idempotencyKey);
    if (opened && opened.request !== request) {
      throw new Stripe.errors.StripeIdempotencyError({
        type: "idempotency_error",
        message: "Mock Stripe idempotency key was used with other parameters",
        statusCode: 400
      });
    }
    if (!opened) {
      opened = { request, session: this.open(params) };
      this.openedByKey.set(idempotencyKey, opened);
    }
    if (planned) throw mockStripeError(planned.failure);
    return opened.session;
  }

  retrieve(sessionId: string): StripeCheckoutSnapshot | null {
    const planned = this.retrieveFailures.shift();
    if (planned) throw mockStripeError(planned);
    return this.sessions.find((session) => session.id === sessionId) ?? null;
  }

  listSince(createdFromSeconds: number): StripeCheckoutSnapshot[] {
    const planned = this.listFailures.shift();
    if (planned) throw mockStripeError(planned);
    return this.sessions.filter(({ id }) => (this.createdAt.get(id) ?? Infinity) >= createdFromSeconds);
  }

  private open(params: Stripe.Checkout.SessionCreateParams): StripeCheckoutSnapshot {
    const checkoutId = params.client_reference_id;
    if (!checkoutId) {
      throw new Error("Mock Stripe Checkout requires a client reference");
    }
    const earlier = this.sessions.filter((session) => session.clientReferenceId === checkoutId).length;
    const id = `cs_test_${checkoutId}${earlier === 0 ? "" : `_${earlier + 1}`}`;
    const firstLineItem = params.line_items?.[0];
    const session: StripeCheckoutSnapshot = {
      id,
      clientReferenceId: checkoutId,
      url: null,
      clientSecret: `${id}_secret_mock`,
      livemode: false,
      status: "open",
      paymentStatus: "unpaid",
      mode: checkoutMode(params.mode),
      amountTotal: firstLineItem?.price_data?.unit_amount ?? null,
      currency: firstLineItem?.price_data?.currency ?? null,
      customerId: null,
      subscriptionId: null,
      paymentIntentId: null,
      donorName: null,
      donorEmail: null,
      metadata: stringMetadata(params.metadata),
      expiresAt: MOCK_EXPIRES_AT
    };
    this.sessions.push(session);
    this.createdAt.set(id, Math.floor(Date.now() / 1000));
    return session;
  }
}

function mockStripeError(failure: MockStripeFailure): Error {
  const message = `Mock Stripe failure: ${failure}`;
  switch (failure) {
    case "rejected":
      return new Stripe.errors.StripeInvalidRequestError({ type: "invalid_request_error", message, statusCode: 400 });
    case "unavailable":
      return new Stripe.errors.StripeAPIError({ type: "api_error", message, statusCode: 500 });
    case "rate_limited":
      return new Stripe.errors.StripeRateLimitError({ type: "rate_limit_error", message, statusCode: 429 });
    case "timeout":
      return new Stripe.errors.StripeConnectionError({ type: "api_error", message });
  }
}

class MockStripeGateway extends ApiStripeGateway {
  private readonly account: MockStripeAccount;

  constructor(
    stripe: Stripe,
    webhookSecrets: StripeWebhookSecretCandidate[],
    private readonly sharedAccount: MockStripeAccount | undefined
  ) {
    super(stripe, webhookSecrets);
    this.account = sharedAccount ?? new MockStripeAccount();
  }

  async createCheckoutSession(
    params: Stripe.Checkout.SessionCreateParams,
    idempotencyKey: string
  ): Promise<StripeCheckoutSnapshot> {
    return this.account.create(params, idempotencyKey);
  }

  async retrieveCheckoutSession(sessionId: string): Promise<StripeCheckoutSnapshot> {
    const existing = this.account.retrieve(sessionId);
    if (existing) {
      return existing;
    }
    if (this.sharedAccount || !/^cs_test_stripe_checkout_[A-Za-z0-9_-]+$/.test(sessionId)) {
      throw new Error("Mock Stripe Checkout Session was not found");
    }
    return {
      id: sessionId,
      clientReferenceId: sessionId.slice("cs_test_".length),
      url: null,
      clientSecret: `${sessionId}_secret_mock`,
      livemode: false,
      status: "open",
      paymentStatus: "unpaid",
      mode: "payment",
      amountTotal: null,
      currency: "usd",
      customerId: null,
      subscriptionId: null,
      paymentIntentId: null,
      donorName: null,
      donorEmail: null,
      metadata: {},
      expiresAt: MOCK_EXPIRES_AT
    };
  }

  async listCheckoutSessionsSince(createdFromSeconds: number): Promise<StripeCheckoutSnapshot[]> {
    return this.account.listSince(createdFromSeconds);
  }

  async createBillingPortalSession(input: {
    customerId: string;
    configurationId: string;
    returnUrl: string;
  }): Promise<{ url: string }> {
    if (!input.configurationId.startsWith("bpc_") || !input.returnUrl) {
      throw new Error("Mock Stripe Portal configuration rejected");
    }
    return { url: `https://billing.stripe.test/session/${encodeURIComponent(input.customerId)}` };
  }
}

function checkoutSnapshot(session: Stripe.Checkout.Session): StripeCheckoutSnapshot {
  return {
    id: session.id,
    clientReferenceId: session.client_reference_id,
    url: session.url,
    clientSecret: session.client_secret,
    livemode: session.livemode,
    status: session.status,
    paymentStatus: checkoutPaymentStatus(session.payment_status),
    mode: checkoutMode(session.mode),
    amountTotal: session.amount_total,
    currency: session.currency,
    customerId: externalId(session.customer),
    subscriptionId: externalId(session.subscription),
    paymentIntentId: externalId(session.payment_intent),
    donorName: session.customer_details?.name ?? null,
    donorEmail: session.customer_details?.email ?? session.customer_email ?? null,
    metadata: stringMetadata(session.metadata),
    expiresAt: session.expires_at
  };
}

function externalId(value: string | { id: string } | null): string | null {
  return typeof value === "string" ? value : value?.id ?? null;
}

function checkoutMode(value: string | null | undefined): StripeCheckoutSnapshot["mode"] {
  if (value === "setup" || value === "subscription") {
    return value;
  }
  return "payment";
}

function checkoutPaymentStatus(value: string): StripeCheckoutSnapshot["paymentStatus"] {
  if (value === "paid" || value === "no_payment_required") {
    return value;
  }
  return "unpaid";
}

function stringMetadata(
  metadata: Stripe.Metadata | Stripe.MetadataParam | null | undefined
): Record<string, string> {
  if (!metadata) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (typeof value === "string") {
      result[key] = value;
    } else if (typeof value === "number") {
      result[key] = String(value);
    }
  }
  return result;
}
