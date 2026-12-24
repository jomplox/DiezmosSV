import type Stripe from "stripe";
import { isValidEmail } from "../../shared/email";
import type { Repository, StripeCheckoutRecord } from "../storage/repository";
import type { Env } from "../types";
import {
  assertEventMode,
  nonNegativeInteger,
  optionalRecord,
  optionalStripeId,
  positiveInteger,
  providerEventId,
  record,
  requiredCheckoutGiftType,
  requireObjectType,
  stripeId,
  StripeWebhookEventError
} from "./stripeEventFields";
import { settleStripeGift } from "./stripeGiftSettlement";

export async function processStripeWebhookEvent(
  repo: Repository,
  event: Stripe.Event,
  now: string,
  env: Env
): Promise<void> {
  // The Stripe account is shared with other integrations (Payment Links, retired
  // donation sites). Their events carry none of this lane's markers; acknowledge
  // them without recording anything. Anything carrying a marker is still validated.
  if (isForeignEvent(event)) return;
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.async_payment_failed":
    case "checkout.session.expired":
      await processCheckoutSessionEvent(repo, event, now, env);
      return;
    case "invoice.paid":
      await processInvoicePaidEvent(repo, event, now, env);
      return;
    case "invoice.payment_failed":
      await processInvoiceFailedEvent(repo, event, now);
      return;
    case "invoice_payment.paid":
      await processInvoicePaymentPaidEvent(repo, event, now, env);
      return;
    case "customer.subscription.deleted":
      await processSubscriptionDeletedEvent(repo, event, now);
      return;
    case "charge.succeeded":
      await processChargeSucceededEvent(repo, event, now, env);
      return;
    case "charge.refunded":
      await processChargeRefundedEvent(repo, event, now, env);
      return;
    default:
      return;
  }
}

async function processCheckoutSessionEvent(
  repo: Repository,
  event: Stripe.Event,
  now: string,
  env: Env
): Promise<void> {
  const session = record(event.data.object);
  requireObjectType(session, "checkout.session");
  const sessionId = stripeId(session.id, "cs_");
  let checkout = await repo.getStripeCheckoutBySessionId(sessionId);
  if (!checkout) {
    const reservationId = reconciledCheckoutId(session);
    const reservation = await repo.getStripeCheckoutById(reservationId);
    if (!reservation) throw new StripeWebhookEventError("checkout_not_found");
    assertEventMode(reservation, event.livemode);
    assertCheckoutIdentity(session, reservation);
    const expiresAt = epochIso(session.expires_at);
    if (!expiresAt) throw new StripeWebhookEventError("checkout_identity_mismatch");
    checkout = await repo.attachStripeCheckoutSession({
      id: reservation.id,
      stripeSessionId: sessionId,
      expiresAt,
      now
    });
    if (!checkout) throw new StripeWebhookEventError("checkout_identity_mismatch");
  }
  assertEventMode(checkout, event.livemode);
  assertCheckoutIdentity(session, checkout);

  const customerId = optionalStripeId(session.customer, "cus_");
  const subscriptionId = optionalStripeId(session.subscription, "sub_");
  const paymentIntentId = optionalStripeId(session.payment_intent, "pi_");
  const customerDetails = optionalRecord(session.customer_details);
  const donorName = donorText(customerDetails?.name, 200);
  const donorEmail = donorEmailValue(customerDetails?.email ?? session.customer_email);
  const donorPhone = donorPhoneValue(customerDetails?.phone);
  const donorAddressJson = donorAddressValue(customerDetails?.address);
  const paymentStatus = event.type === "checkout.session.async_payment_succeeded"
    ? "PAID"
    : session.payment_status === "paid"
      ? "PAID"
      : session.payment_status === "no_payment_required"
        ? "NO_PAYMENT_REQUIRED"
        : "UNPAID";
  const status = event.type === "checkout.session.expired"
    ? "EXPIRED"
    : event.type === "checkout.session.async_payment_failed"
      ? "FAILED"
      : "COMPLETE";
  const completedAt = status === "COMPLETE" ? eventTime(event) : null;
  const eventCreated = providerEventCreated(event);
  const eventId = providerEventId(event);
  const updated = await repo.updateStripeCheckoutFromEvent({
    stripeSessionId: sessionId,
    status,
    paymentStatus,
    stripeCustomerId: customerId,
    stripeSubscriptionId: subscriptionId,
    subscriptionStatus: checkout.frequency === "MONTHLY" && paymentStatus === "PAID" ? "ACTIVE" : null,
    stripePaymentIntentId: paymentIntentId,
    donorName,
    donorEmail,
    donorPhone,
    donorAddressJson,
    completedAt,
    eventCreated,
    eventRank: paymentStatus === "PAID"
      ? 4
      : event.type === "checkout.session.async_payment_failed"
        ? 3
        : event.type === "checkout.session.expired"
          ? 2
          : 1,
    eventId,
    subscriptionEventRank: checkout.frequency === "MONTHLY" && paymentStatus === "PAID" ? 2 : undefined,
    now
  });
  if (!updated) throw new StripeWebhookEventError("checkout_update_failed");

  if (
    updated.frequency === "ONCE"
    && status === "COMPLETE"
    && paymentStatus === "PAID"
  ) {
    if (!paymentIntentId) throw new StripeWebhookEventError("payment_intent_missing");
    await settleStripeGift({ env, repo, now }, {
      kind: "CHECKOUT_PAID",
      checkout: updated,
      paymentIntentId,
      settledAt: completedAt ?? eventTime(event)
    });
  }
}

async function processInvoicePaidEvent(
  repo: Repository,
  event: Stripe.Event,
  now: string,
  env: Env
): Promise<void> {
  const invoice = record(event.data.object);
  requireObjectType(invoice, "invoice");
  const invoiceId = stripeId(invoice.id, "in_");
  const context = invoiceSubscriptionContext(invoice);
  const checkout = await repo.getStripeCheckoutById(context.checkoutId);
  if (!checkout || checkout.frequency !== "MONTHLY") {
    throw new StripeWebhookEventError("monthly_checkout_not_found");
  }
  assertEventMode(checkout, event.livemode);
  assertMonthlyMetadata(context, checkout);
  const amountPaid = positiveInteger(invoice.amount_paid, "invoice_amount_invalid");
  if (amountPaid !== checkout.amount_cents || invoice.currency !== "usd") {
    throw new StripeWebhookEventError("invoice_amount_mismatch");
  }
  const settledAt = epochIso(optionalRecord(invoice.status_transitions)?.paid_at) ?? eventTime(event);
  const donorPhone = donorPhoneValue(invoice.customer_phone);
  const donorAddressJson = donorAddressValue(invoice.customer_address);
  const updated = await repo.updateStripeCheckoutFromInvoice({
    id: checkout.id,
    stripeCustomerId: optionalStripeId(invoice.customer, "cus_"),
    stripeSubscriptionId: context.subscriptionId,
    subscriptionStatus: "ACTIVE",
    donorName: donorText(invoice.customer_name, 200),
    donorEmail: donorEmailValue(invoice.customer_email),
    donorPhone,
    donorAddressJson,
    settled: true,
    completedAt: settledAt,
    eventCreated: providerEventCreated(event),
    eventRank: 2,
    eventId: providerEventId(event),
    now
  });
  if (!updated) throw new StripeWebhookEventError("invoice_checkout_conflict");
  const settlement = await repo.stageStripeInvoicePaid({
    invoiceId,
    checkoutId: updated.id,
    subscriptionId: context.subscriptionId,
    amountCents: amountPaid,
    donorName: updated.donor_name,
    donorEmail: updated.donor_email,
    donorPhone: updated.donor_phone,
    donorAddressJson: updated.donor_address_json,
    settledAt,
    livemode: event.livemode,
    eventId: providerEventId(event),
    now
  });
  await settleStripeGift({ env, repo, now }, { kind: "INVOICE_PAID", settlement, checkout: updated });
}

async function processInvoiceFailedEvent(
  repo: Repository,
  event: Stripe.Event,
  now: string
): Promise<void> {
  const invoice = record(event.data.object);
  requireObjectType(invoice, "invoice");
  const context = invoiceSubscriptionContext(invoice);
  const checkout = await repo.getStripeCheckoutById(context.checkoutId);
  if (!checkout || checkout.frequency !== "MONTHLY") {
    throw new StripeWebhookEventError("monthly_checkout_not_found");
  }
  assertEventMode(checkout, event.livemode);
  assertMonthlyMetadata(context, checkout);
  const updated = await repo.updateStripeCheckoutFromInvoice({
    id: checkout.id,
    stripeCustomerId: optionalStripeId(invoice.customer, "cus_"),
    stripeSubscriptionId: context.subscriptionId,
    subscriptionStatus: "PAST_DUE",
    donorName: donorText(invoice.customer_name, 200),
    donorEmail: donorEmailValue(invoice.customer_email),
    donorPhone: donorPhoneValue(invoice.customer_phone),
    donorAddressJson: donorAddressValue(invoice.customer_address),
    settled: false,
    completedAt: null,
    eventCreated: providerEventCreated(event),
    eventRank: 1,
    eventId: providerEventId(event),
    now
  });
  if (!updated) throw new StripeWebhookEventError("invoice_checkout_conflict");
}

async function processInvoicePaymentPaidEvent(
  repo: Repository,
  event: Stripe.Event,
  now: string,
  env: Env
): Promise<void> {
  const invoicePayment = record(event.data.object);
  requireObjectType(invoicePayment, "invoice_payment");
  const invoiceId = stripeId(invoicePayment.invoice, "in_");
  const payment = optionalRecord(invoicePayment.payment);
  if (payment?.type !== "payment_intent") {
    return;
  }
  if (invoicePayment.status !== "paid") return;
  const invoicePaymentId = stripeId(invoicePayment.id, "inpay_");
  const paymentIntentId = stripeId(payment.payment_intent, "pi_");
  const amountPaid = positiveInteger(invoicePayment.amount_paid, "invoice_payment_amount_invalid");
  if (invoicePayment.currency !== "usd") {
    throw new StripeWebhookEventError("invoice_payment_amount_mismatch");
  }
  const settlement = await repo.stageStripeInvoicePayment({
    invoiceId,
    invoicePaymentId,
    paymentIntentId,
    amountCents: amountPaid,
    livemode: event.livemode,
    eventId: providerEventId(event),
    now
  });
  await settleStripeGift({ env, repo, now }, {
    kind: "INVOICE_PAYMENT_PAID",
    settlement,
    paymentIntentId,
    livemode: event.livemode
  });
}

async function processSubscriptionDeletedEvent(
  repo: Repository,
  event: Stripe.Event,
  now: string
): Promise<void> {
  const subscription = record(event.data.object);
  requireObjectType(subscription, "subscription");
  const subscriptionId = stripeId(subscription.id, "sub_");
  const metadata = optionalRecord(subscription.metadata);
  if (
    metadata?.lane !== "eeuu_501c3"
    || metadata.frequency !== "monthly"
    || (metadata.gift_type !== "tithe" && metadata.gift_type !== "offering")
  ) {
    throw new StripeWebhookEventError("subscription_metadata_invalid");
  }
  const checkoutId = stripeId(metadata.checkout_id, "stripe_checkout_");
  const checkout = await repo.getStripeCheckoutById(checkoutId);
  if (!checkout || checkout.stripe_subscription_id !== subscriptionId) {
    throw new StripeWebhookEventError("subscription_checkout_conflict");
  }
  assertEventMode(checkout, event.livemode);
  if (metadata.gift_type !== (requiredCheckoutGiftType(checkout) === "TITHE" ? "tithe" : "offering")) {
    throw new StripeWebhookEventError("subscription_metadata_gift_type_mismatch");
  }
  if (!await repo.updateStripeSubscriptionStatus({
    stripeSubscriptionId: subscriptionId,
    status: "CANCELED",
    eventCreated: providerEventCreated(event),
    eventRank: 3,
    eventId: providerEventId(event),
    now
  })) {
    throw new StripeWebhookEventError("subscription_update_failed");
  }
}

async function processChargeRefundedEvent(
  repo: Repository,
  event: Stripe.Event,
  now: string,
  env: Env
): Promise<void> {
  const charge = record(event.data.object);
  requireObjectType(charge, "charge");
  const paymentIntentId = optionalStripeId(charge.payment_intent, "pi_");
  if (!paymentIntentId) throw new StripeWebhookEventError("refund_payment_intent_missing");
  const amountRefunded = nonNegativeInteger(charge.amount_refunded, "refund_amount_invalid");
  const gift = await repo.applyStripeRefund({
    stripePaymentIntentId: paymentIntentId,
    refundedAmountCents: amountRefunded,
    now
  });
  if (!gift) throw new StripeWebhookEventError("refund_gift_not_found");
  await settleStripeGift({ env, repo, now }, { kind: "CHARGE_REFUNDED", event, charge, gift });
}

async function processChargeSucceededEvent(
  repo: Repository,
  event: Stripe.Event,
  now: string,
  env: Env
): Promise<void> {
  const charge = record(event.data.object);
  requireObjectType(charge, "charge");
  if (charge.paid !== true || charge.status !== "succeeded") {
    throw new StripeWebhookEventError("charge_not_succeeded");
  }
  await settleStripeGift({ env, repo, now }, { kind: "CHARGE_SUCCEEDED", event, charge });
}

function assertCheckoutIdentity(
  session: Record<string, unknown>,
  checkout: StripeCheckoutRecord
): void {
  const metadata = optionalRecord(session.metadata);
  const expectedFrequency = checkout.frequency === "MONTHLY" ? "monthly" : "once";
  const expectedGiftType = checkout.gift_type === "TITHE" ? "tithe" : "offering";
  const expectedMode = checkout.frequency === "MONTHLY" ? "subscription" : "payment";
  if (
    session.client_reference_id !== checkout.id
    || metadata?.checkout_id !== checkout.id
    || metadata.frequency !== expectedFrequency
    || metadata.gift_type !== expectedGiftType
    || metadata.lane !== "eeuu_501c3"
    || session.mode !== expectedMode
    || session.currency !== "usd"
    || session.amount_total !== checkout.amount_cents
  ) {
    throw new StripeWebhookEventError("checkout_identity_mismatch");
  }
}

function isForeignEvent(event: Stripe.Event): boolean {
  const object = optionalRecord(event.data.object);
  if (!object) return false;
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.async_payment_failed":
    case "checkout.session.expired":
      return object.client_reference_id == null && !carriesLaneMetadata(object.metadata);
    case "invoice.paid":
    case "invoice.payment_failed":
      return !carriesLaneMetadata(
        optionalRecord(optionalRecord(object.parent)?.subscription_details)?.metadata
      );
    case "customer.subscription.deleted":
      return !carriesLaneMetadata(object.metadata);
    default:
      return false;
  }
}

function carriesLaneMetadata(value: unknown): boolean {
  const metadata = optionalRecord(value);
  return metadata?.lane !== undefined || metadata?.checkout_id !== undefined;
}

function reconciledCheckoutId(session: Record<string, unknown>): string {
  const clientReferenceId = typeof session.client_reference_id === "string"
    ? session.client_reference_id
    : "";
  const metadataCheckoutId = optionalRecord(session.metadata)?.checkout_id;
  if (
    !/^stripe_checkout_[A-Za-z0-9_-]{4,200}$/.test(clientReferenceId)
    || metadataCheckoutId !== clientReferenceId
  ) {
    throw new StripeWebhookEventError("checkout_identity_mismatch");
  }
  return clientReferenceId;
}

function invoiceSubscriptionContext(invoice: Record<string, unknown>): {
  checkoutId: string;
  subscriptionId: string;
  giftType: "tithe" | "offering";
} {
  const parent = optionalRecord(invoice.parent);
  const details = optionalRecord(parent?.subscription_details);
  const metadata = optionalRecord(details?.metadata);
  if (!details
    || parent?.type !== "subscription_details"
    || metadata?.lane !== "eeuu_501c3"
    || metadata.frequency !== "monthly"
    || (metadata.gift_type !== "tithe" && metadata.gift_type !== "offering")) {
    throw new StripeWebhookEventError("invoice_metadata_invalid");
  }
  return {
    checkoutId: stripeId(metadata.checkout_id, "stripe_checkout_"),
    subscriptionId: stripeId(details.subscription, "sub_"),
    giftType: metadata.gift_type
  };
}

function assertMonthlyMetadata(
  context: { giftType: "tithe" | "offering" },
  checkout: StripeCheckoutRecord
): void {
  const expectedGiftType = requiredCheckoutGiftType(checkout) === "TITHE" ? "tithe" : "offering";
  if (context.giftType !== expectedGiftType) {
    throw new StripeWebhookEventError("invoice_metadata_gift_type_mismatch");
  }
}

function eventTime(event: Stripe.Event): string {
  return epochIso(event.created) ?? new Date(0).toISOString();
}

function providerEventCreated(event: Stripe.Event): number {
  if (!Number.isInteger(event.created) || event.created <= 0) {
    throw new StripeWebhookEventError("event_created_invalid");
  }
  return event.created;
}

function epochIso(value: unknown): string | null {
  if (!Number.isInteger(value) || Number(value) <= 0) return null;
  const date = new Date(Number(value) * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function donorText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(/\s+/g, " ");
  return normalized && normalized.length <= maxLength ? normalized : null;
}

function donorEmailValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized.length <= 254 && isValidEmail(normalized) ? normalized : null;
}

function donorPhoneValue(value: unknown): string | null {
  const phone = donorText(value, 40);
  return phone && phone.length >= 7 ? phone : null;
}

function donorAddressValue(value: unknown): string | null {
  const address = optionalRecord(value);
  if (!address) return null;
  const normalized = {
    line1: donorText(address.line1, 200),
    line2: donorText(address.line2, 200),
    city: donorText(address.city, 100),
    state: donorText(address.state, 100),
    postalCode: donorText(address.postal_code, 32),
    country: donorText(address.country, 2)?.toUpperCase() ?? null
  };
  return Object.values(normalized).some(Boolean) ? JSON.stringify(normalized) : null;
}
