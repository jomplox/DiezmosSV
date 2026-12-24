import type Stripe from "stripe";
import type { Repository, StripeCheckoutRecord, StripeGiftRecord } from "../storage/repository";
import type { Env } from "../types";
import { newId } from "../utils/ids";
import { snapshotStripeAcknowledgmentEvidence } from "./stripeAcknowledgment";
import {
  assertEventMode,
  optionalRecord,
  optionalStripeId,
  positiveInteger,
  providerEventId,
  requiredCheckoutGiftType,
  stripeId,
  StripeWebhookEventError
} from "./stripeEventFields";
import { stripePaymentMethodEvidence } from "./stripePaymentMethod";

type StripeInvoiceSettlement = Awaited<ReturnType<Repository["stageStripeInvoicePaid"]>>;

/** What just arrived for a U.S. gift. The caller has already checked and stored the event itself. */
export type StripeGiftArrival =
  | { kind: "CHECKOUT_PAID"; checkout: StripeCheckoutRecord; paymentIntentId: string; settledAt: string }
  | { kind: "INVOICE_PAID"; settlement: StripeInvoiceSettlement; checkout: StripeCheckoutRecord }
  | { kind: "INVOICE_PAYMENT_PAID"; settlement: StripeInvoiceSettlement; paymentIntentId: string; livemode: boolean }
  | { kind: "CHARGE_SUCCEEDED"; event: Stripe.Event; charge: Record<string, unknown> }
  | { kind: "CHARGE_REFUNDED"; event: Stripe.Event; charge: Record<string, unknown>; gift: StripeGiftRecord };

/**
 * `lacks` is what the gift still waits for: SETTLEMENT until it can be recorded (a paid
 * checkout, or an invoice and its payment), then PAYMENT_METHOD until a charge names it.
 * With null the gift is complete, and its receipt is frozen unless it never gets one.
 */
export interface StripeGiftStanding {
  gift: StripeGiftRecord | null;
  lacks: "SETTLEMENT" | "PAYMENT_METHOD" | null;
}

interface SettlementContext {
  env: Env;
  repo: Repository;
  now: string;
}

/**
 * Applies the evidence that arrived, records the gift once it is settled and freezes its
 * receipt once it is complete. Events may come in any order, overlap or repeat. Throws
 * when they contradict each other or the receipt cannot be frozen, so Stripe sends the
 * event again.
 *
 * A gift can still be left without its method by a charge it overlaps. The receipt claim
 * repairs that with the same rule (`fillStripeGiftsFromCharges`).
 */
export async function settleStripeGift(
  context: SettlementContext,
  arrival: StripeGiftArrival
): Promise<StripeGiftStanding> {
  switch (arrival.kind) {
    case "CHECKOUT_PAID":
      return settleOneTimeGift(context, arrival);
    case "INVOICE_PAID":
      return settleMonthlyGift(context, arrival.settlement, arrival.checkout);
    case "INVOICE_PAYMENT_PAID":
      return settleInvoicePayment(context, arrival);
    case "CHARGE_SUCCEEDED":
      return settleCharge(context, arrival);
    case "CHARGE_REFUNDED":
      return settleRefund(context, arrival);
  }
}

async function settleOneTimeGift(
  context: SettlementContext,
  { checkout, paymentIntentId, settledAt }: Extract<StripeGiftArrival, { kind: "CHECKOUT_PAID" }>
): Promise<StripeGiftStanding> {
  const { repo, now } = context;
  const recorded = await repo.recordStripeGiftAndAcknowledgment({
    giftId: newId("stripe_gift"),
    acknowledgmentId: newId("stripe_ack"),
    sourceType: "PAYMENT_INTENT",
    sourceId: paymentIntentId,
    checkoutId: checkout.id,
    stripePaymentIntentId: paymentIntentId,
    stripeInvoiceId: null,
    stripeSubscriptionId: null,
    frequency: "ONCE",
    giftType: requiredCheckoutGiftType(checkout),
    amountCents: checkout.amount_cents,
    paymentMethodType: checkout.payment_method_type,
    paymentMethodWallet: checkout.payment_method_wallet,
    paymentMethodChargeId: checkout.payment_method_charge_id,
    paymentMethodEventId: checkout.payment_method_event_id,
    donorName: checkout.donor_name,
    donorEmail: checkout.donor_email,
    donorPhone: checkout.donor_phone,
    donorAddressJson: checkout.donor_address_json,
    settledAt,
    now
  });
  let gift = recorded.record;
  if (!gift.payment_method_type) {
    // The charge may have landed since the checkout was read, and found no gift to fill.
    await repo.fillStripeGiftFromCharge({ paymentIntentId, now });
    gift = await repo.getStripeGiftBySourceId(paymentIntentId) ?? gift;
  }
  return freezeWhenComplete(context, gift, async () => recorded.acknowledgmentId);
}

async function settleInvoicePayment(
  context: SettlementContext,
  { settlement: staged, paymentIntentId, livemode }: Extract<StripeGiftArrival, { kind: "INVOICE_PAYMENT_PAID" }>
): Promise<StripeGiftStanding> {
  const { repo, now } = context;
  let settlement = staged;
  // Until now nothing tied this payment's charge to the invoice.
  const evidence = await repo.getStripeChargeEvidence(paymentIntentId);
  if (evidence) {
    const attached = await repo.recordStripePaymentMethodForInvoiceByPaymentIntent({ ...evidence, now });
    if (!attached) throw new StripeWebhookEventError("invoice_payment_method_missing");
    settlement = attached.settlement;
  }
  if (!settlement.checkout_id) return standingOf(null);
  return settleMonthlyGift(context, settlement, await monthlyCheckout(repo, settlement.checkout_id, livemode));
}

async function settleMonthlyGift(
  context: SettlementContext,
  settlement: StripeInvoiceSettlement,
  checkout: StripeCheckoutRecord
): Promise<StripeGiftStanding> {
  const { repo, now } = context;
  if (
    settlement.status === "RECORDED"
    || !settlement.checkout_id
    || !settlement.subscription_id
    || settlement.amount_cents === null
    || !settlement.settled_at
    || settlement.invoice_livemode === null
    || !settlement.invoice_payment_id
    || !settlement.payment_intent_id
    || settlement.payment_amount_cents === null
    || settlement.payment_livemode === null
  ) {
    return standingOf(await repo.getStripeGiftBySourceId(settlement.invoice_id));
  }
  assertMonthlyProof(settlement, checkout);
  const recorded = await repo.recordStripeGiftAndAcknowledgment({
    giftId: settlement.gift_id ?? newId("stripe_gift"),
    acknowledgmentId: newId("stripe_ack"),
    sourceType: "INVOICE",
    sourceId: settlement.invoice_id,
    checkoutId: checkout.id,
    stripePaymentIntentId: settlement.payment_intent_id,
    stripeInvoiceId: settlement.invoice_id,
    stripeSubscriptionId: settlement.subscription_id,
    frequency: "MONTHLY",
    giftType: requiredCheckoutGiftType(checkout),
    amountCents: settlement.amount_cents,
    paymentMethodType: settlement.payment_method_type,
    paymentMethodWallet: settlement.payment_method_wallet,
    paymentMethodChargeId: settlement.payment_method_charge_id,
    paymentMethodEventId: settlement.payment_method_event_id,
    donorName: settlement.donor_name,
    donorEmail: settlement.donor_email,
    donorPhone: settlement.donor_phone,
    donorAddressJson: settlement.donor_address_json,
    settledAt: settlement.settled_at,
    now
  });
  await repo.markStripeInvoiceSettlementRecorded({
    invoiceId: settlement.invoice_id,
    giftId: recorded.record.id,
    now
  });
  return freezeWhenComplete(context, recorded.record, async () => recorded.acknowledgmentId);
}

/** The invoice, its payment and any charge evidence must describe the same gift. */
function assertMonthlyProof(settlement: StripeInvoiceSettlement, checkout: StripeCheckoutRecord): void {
  if (
    settlement.checkout_id !== checkout.id
    || settlement.amount_cents !== settlement.payment_amount_cents
    || settlement.currency !== settlement.payment_currency
    || settlement.invoice_livemode !== settlement.payment_livemode
    || settlement.invoice_livemode !== checkout.livemode
  ) {
    throw new StripeWebhookEventError("invoice_payment_amount_mismatch");
  }
  const requiredMethodEvidence = [
    settlement.payment_method_type,
    settlement.payment_method_event_id,
    settlement.payment_method_payment_intent_id,
    settlement.payment_method_amount_cents,
    settlement.payment_method_livemode
  ];
  const hasAnyMethodEvidence = [
    ...requiredMethodEvidence,
    settlement.payment_method_charge_id
  ].some((value) => value !== null);
  const hasCompleteMethodEvidence = requiredMethodEvidence.every((value) => value !== null);
  if (
    hasAnyMethodEvidence !== hasCompleteMethodEvidence
    || (hasCompleteMethodEvidence && (
      settlement.payment_intent_id !== settlement.payment_method_payment_intent_id
      || settlement.amount_cents !== settlement.payment_method_amount_cents
      || settlement.invoice_livemode !== settlement.payment_method_livemode
    ))
  ) {
    throw new StripeWebhookEventError("invoice_payment_method_mismatch");
  }
}

async function settleCharge(
  context: SettlementContext,
  { event, charge }: { event: Stripe.Event; charge: Record<string, unknown> }
): Promise<StripeGiftStanding> {
  const { repo, now } = context;
  const evidence = chargeEvidence(event, charge);
  try {
    // First on its own event, where whichever event records the gift later will find it.
    await repo.recordStripeWebhookPaymentMethodEvidence({ ...evidence, now });
  } catch {
    throw new StripeWebhookEventError("payment_method_identity_conflict");
  }
  const metadata = optionalRecord(charge.metadata);
  const gift = metadata?.lane === "eeuu_501c3" && metadata.frequency === "once"
    ? await fillOneTimeGift(context, evidence, metadata)
    : await fillMonthlyGift(context, evidence, metadata);
  return freezeWhenComplete(context, gift, receiptFor(repo, gift, "acknowledgment_missing"));
}

function chargeEvidence(event: Stripe.Event, charge: Record<string, unknown>) {
  if (Boolean(charge.livemode) !== event.livemode) {
    throw new StripeWebhookEventError("event_mode_mismatch");
  }
  if (charge.currency !== "usd") {
    throw new StripeWebhookEventError("charge_amount_mismatch");
  }
  const amountCents = positiveInteger(charge.amount, "charge_amount_invalid");
  const paymentIntentId = optionalStripeId(charge.payment_intent, "pi_");
  if (!paymentIntentId) throw new StripeWebhookEventError("payment_intent_missing");
  let method;
  try {
    method = stripePaymentMethodEvidence(charge, providerEventId(event));
  } catch (error) {
    const code = error instanceof Error ? error.message : "payment_method_invalid";
    throw new StripeWebhookEventError(code);
  }
  return {
    paymentIntentId,
    amountCents,
    livemode: event.livemode,
    methodType: method.type,
    methodWallet: method.wallet,
    chargeId: method.chargeId,
    eventId: method.eventId
  };
}

/** A one-time charge names its checkout, so it fills that and the gift if it is recorded. */
async function fillOneTimeGift(
  { repo, now }: SettlementContext,
  evidence: ReturnType<typeof chargeEvidence>,
  metadata: Record<string, unknown>
): Promise<StripeGiftRecord | null> {
  if (metadata.gift_type !== "tithe" && metadata.gift_type !== "offering") {
    throw new StripeWebhookEventError("charge_metadata_invalid");
  }
  const checkoutId = stripeId(metadata.checkout_id, "stripe_checkout_");
  const checkout = await repo.getStripeCheckoutById(checkoutId);
  if (!checkout || checkout.frequency !== "ONCE") {
    throw new StripeWebhookEventError("checkout_not_found");
  }
  assertEventMode(checkout, evidence.livemode);
  if (
    checkout.amount_cents !== evidence.amountCents
    || metadata.gift_type !== (requiredCheckoutGiftType(checkout) === "TITHE" ? "tithe" : "offering")
  ) {
    throw new StripeWebhookEventError("charge_amount_mismatch");
  }
  try {
    return (await repo.recordStripePaymentMethodForCheckout({ ...evidence, checkoutId, now })).gift;
  } catch {
    throw new StripeWebhookEventError("payment_method_identity_conflict");
  }
}

/** Any other charge is tied to a gift only by an invoice payment that has already arrived. */
async function fillMonthlyGift(
  context: SettlementContext,
  evidence: ReturnType<typeof chargeEvidence>,
  metadata: Record<string, unknown> | null
): Promise<StripeGiftRecord | null> {
  const { repo, now } = context;
  if (metadata?.lane === "eeuu_501c3" && metadata.frequency !== "monthly") {
    throw new StripeWebhookEventError("charge_metadata_invalid");
  }
  let filled: Awaited<ReturnType<Repository["recordStripePaymentMethodForInvoiceByPaymentIntent"]>>;
  try {
    filled = await repo.recordStripePaymentMethodForInvoiceByPaymentIntent({ ...evidence, now });
  } catch {
    throw new StripeWebhookEventError("payment_method_identity_conflict");
  }
  if (!filled) return null;
  if (filled.gift || !filled.settlement.checkout_id) return filled.gift;
  const checkout = await monthlyCheckout(repo, filled.settlement.checkout_id, evidence.livemode);
  await settleMonthlyGift(context, filled.settlement, checkout);
  return repo.getStripeGiftBySourceId(filled.settlement.invoice_id);
}

async function settleRefund(
  context: SettlementContext,
  { event, charge, gift: refunded }: Extract<StripeGiftArrival, { kind: "CHARGE_REFUNDED" }>
): Promise<StripeGiftStanding> {
  const { repo } = context;
  let gift = refunded;
  if (
    optionalRecord(charge.payment_method_details)
    && (!gift.payment_method_type || gift.payment_method_type === "legacy_stripe")
  ) {
    await settleCharge(context, { event, charge });
    gift = await repo.getStripeGiftBySourceId(gift.source_id) ?? gift;
  }
  // With nothing refunded there is no correction to freeze.
  if (gift.refunded_amount_cents === 0) return standingOf(gift);
  return freezeWhenComplete(context, gift, receiptFor(repo, gift, "refund_acknowledgment_missing"));
}

function standingOf(gift: StripeGiftRecord | null): StripeGiftStanding {
  if (!gift) return { gift, lacks: "SETTLEMENT" };
  return { gift, lacks: gift.payment_method_type ? null : "PAYMENT_METHOD" };
}

/**
 * Freezing fixes the receipt's branding, signer and wording for good, so it waits for the
 * method, and an adopted gift, which never gets a receipt, is passed over.
 */
async function freezeWhenComplete(
  { env, repo, now }: SettlementContext,
  gift: StripeGiftRecord | null,
  receiptId: () => Promise<string>
): Promise<StripeGiftStanding> {
  const standing = standingOf(gift);
  if (standing.lacks === null && !gift?.acknowledgment_suppressed) {
    await snapshotStripeAcknowledgmentEvidence(env, repo, await receiptId(), now);
  }
  return standing;
}

/** The receipt for what the gift is worth now: the original, or the latest refund's correction. */
function receiptFor(repo: Repository, gift: StripeGiftRecord | null, missingCode: string) {
  return async (): Promise<string> => {
    const receipt = gift && await repo.getStripeAcknowledgmentForGiftEvidence(gift.id, gift.refunded_amount_cents);
    if (!receipt) throw new StripeWebhookEventError(missingCode);
    return receipt.id;
  };
}

async function monthlyCheckout(repo: Repository, id: string, livemode: boolean): Promise<StripeCheckoutRecord> {
  const checkout = await repo.getStripeCheckoutById(id);
  if (!checkout || checkout.frequency !== "MONTHLY") {
    throw new StripeWebhookEventError("monthly_checkout_not_found");
  }
  assertEventMode(checkout, livemode);
  return checkout;
}
