import type {
  StripeCheckoutRecord,
  StripeGiftRecord,
  StripeInvoiceSettlementRecord
} from "./stripeDonations";

// How a U.S. gift was given. Only a charge says so, and it can arrive before, after or in
// the middle of the event that records the gift. Its evidence is kept on the charge's own
// event first, and from there reaches the gift and its parent: the checkout of a one-time
// gift, the invoice settlement of a monthly one. Every rule for what that evidence may
// overwrite is in this file. `services/stripeGiftSettlement.ts` decides when.

export interface StripeChargeEvidence {
  paymentIntentId: string;
  amountCents: number;
  livemode: boolean;
  methodType: string;
  methodWallet: string | null;
  chargeId: string | null;
  eventId: string;
}

export async function recordStripeWebhookPaymentMethodEvidence(
  db: D1Database,
  input: StripeChargeEvidence & { now: string }
): Promise<void> {
  const stored = await db.prepare(
    `UPDATE stripe_webhook_events
        SET stripe_payment_intent_id = ?, payment_method_type = ?,
            payment_method_wallet = ?, payment_method_charge_id = ?,
            payment_method_amount_cents = ?, updated_at = ?
      WHERE id = ? AND event_type IN ('charge.succeeded', 'charge.refunded')
        AND livemode = ? AND status = 'PROCESSING'
        AND (payment_method_type IS NULL OR (
          stripe_payment_intent_id = ? AND payment_method_type = ?
          AND payment_method_wallet IS ? AND payment_method_charge_id IS ?
          AND payment_method_amount_cents = ?
        ))
      RETURNING id`
  ).bind(
    input.paymentIntentId,
    input.methodType,
    input.methodWallet,
    input.chargeId,
    input.amountCents,
    input.now,
    input.eventId,
    input.livemode ? 1 : 0,
    input.paymentIntentId,
    input.methodType,
    input.methodWallet,
    input.chargeId,
    input.amountCents
  ).first<{ id: string }>();
  if (!stored) throw new Error("Stripe webhook payment method identity conflicts");
}

/** What the stored `charge.succeeded` said. A `charge.refunded` is not looked at. */
export async function getStripeChargeEvidence(
  db: D1Database,
  paymentIntentId: string
): Promise<StripeChargeEvidence | null> {
  const charge = await db.prepare(
    `SELECT id, payment_method_type, payment_method_wallet,
            payment_method_charge_id, payment_method_amount_cents, livemode
       FROM stripe_webhook_events
      WHERE event_type = 'charge.succeeded'
        AND status IN ('PROCESSING', 'PROCESSED')
        AND stripe_payment_intent_id = ?
        AND payment_method_type IS NOT NULL
      LIMIT 1`
  ).bind(paymentIntentId).first<{
    id: string;
    payment_method_type: string;
    payment_method_wallet: string | null;
    payment_method_charge_id: string | null;
    payment_method_amount_cents: number;
    livemode: 0 | 1;
  }>();
  return charge && {
    paymentIntentId,
    amountCents: charge.payment_method_amount_cents,
    livemode: charge.livemode === 1,
    methodType: charge.payment_method_type,
    methodWallet: charge.payment_method_wallet,
    chargeId: charge.payment_method_charge_id,
    eventId: charge.id
  };
}

/** One-time: the evidence must match in full, down to the event that brought it. */
export async function recordStripePaymentMethodForCheckout(
  db: D1Database,
  input: StripeChargeEvidence & { checkoutId: string; now: string }
): Promise<{ checkout: StripeCheckoutRecord; gift: StripeGiftRecord | null }> {
  const checkout = await db.prepare(
    `UPDATE stripe_checkout_sessions
        SET stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ?),
            payment_method_type = ?, payment_method_wallet = ?,
            payment_method_charge_id = ?, payment_method_event_id = ?, updated_at = ?
      WHERE id = ? AND frequency = 'ONCE' AND amount_cents = ? AND livemode = ?
        AND (stripe_payment_intent_id IS NULL OR stripe_payment_intent_id = ?)
        AND (payment_method_type IS NULL OR payment_method_type = 'legacy_stripe'
          OR (payment_method_type = ?
            AND payment_method_wallet IS ?
            AND payment_method_charge_id IS ?
            AND payment_method_event_id = ?))
      RETURNING *`
  ).bind(
    input.paymentIntentId,
    input.methodType,
    input.methodWallet,
    input.chargeId,
    input.eventId,
    input.now,
    input.checkoutId,
    input.amountCents,
    input.livemode ? 1 : 0,
    input.paymentIntentId,
    input.methodType,
    input.methodWallet,
    input.chargeId,
    input.eventId
  ).first<StripeCheckoutRecord>();
  if (!checkout) throw new Error("Stripe one-time payment method identity conflicts");
  const gift = await db.prepare(
    `UPDATE stripe_gifts
        SET payment_method_type = ?, payment_method_wallet = ?,
            payment_method_charge_id = ?, payment_method_event_id = ?, updated_at = ?
      WHERE stripe_payment_intent_id = ?
        AND (payment_method_type IS NULL OR payment_method_type = 'legacy_stripe'
          OR (payment_method_type = ?
            AND payment_method_wallet IS ?
            AND payment_method_charge_id IS ?
            AND payment_method_event_id = ?))
      RETURNING *`
  ).bind(
    input.methodType,
    input.methodWallet,
    input.chargeId,
    input.eventId,
    input.now,
    input.paymentIntentId,
    input.methodType,
    input.methodWallet,
    input.chargeId,
    input.eventId
  ).first<StripeGiftRecord>();
  return { checkout, gift: gift ?? null };
}

/** Monthly: the first event to bring the evidence is kept, and a later one may differ. */
export async function recordStripePaymentMethodForInvoiceByPaymentIntent(
  db: D1Database,
  input: StripeChargeEvidence & { now: string }
): Promise<{ settlement: StripeInvoiceSettlementRecord; gift: StripeGiftRecord | null } | null> {
  const settlement = await db.prepare(
    `UPDATE stripe_invoice_settlements
        SET payment_method_type = ?, payment_method_wallet = ?,
            payment_method_charge_id = ?,
            payment_method_event_id = COALESCE(payment_method_event_id, ?),
            payment_method_payment_intent_id = ?,
            payment_method_amount_cents = ?, payment_method_livemode = ?,
            updated_at = ?
      WHERE payment_intent_id = ? AND status <> 'REVIEW'
        AND (amount_cents IS NULL OR amount_cents = ?)
        AND (payment_amount_cents IS NULL OR payment_amount_cents = ?)
        AND (invoice_livemode IS NULL OR invoice_livemode = ?)
        AND (payment_livemode IS NULL OR payment_livemode = ?)
        AND (payment_method_type IS NULL OR payment_method_type = 'legacy_stripe'
          OR (payment_method_type = ?
            AND payment_method_wallet IS ?
            AND payment_method_charge_id IS ?
            AND payment_method_payment_intent_id = ?
            AND payment_method_amount_cents = ?
            AND payment_method_livemode = ?))
      RETURNING *`
  ).bind(
    input.methodType,
    input.methodWallet,
    input.chargeId,
    input.eventId,
    input.paymentIntentId,
    input.amountCents,
    input.livemode ? 1 : 0,
    input.now,
    input.paymentIntentId,
    input.amountCents,
    input.amountCents,
    input.livemode ? 1 : 0,
    input.livemode ? 1 : 0,
    input.methodType,
    input.methodWallet,
    input.chargeId,
    input.paymentIntentId,
    input.amountCents,
    input.livemode ? 1 : 0
  ).first<StripeInvoiceSettlementRecord>();
  if (!settlement) {
    const existing = await db.prepare(
      "SELECT 1 AS found FROM stripe_invoice_settlements WHERE payment_intent_id = ?"
    ).bind(input.paymentIntentId).first<{ found: number }>();
    if (existing) throw new Error("Stripe invoice payment method identity conflicts");
    return null;
  }
  const gift = await db.prepare(
    `UPDATE stripe_gifts
        SET payment_method_type = ?, payment_method_wallet = ?,
            payment_method_charge_id = ?,
            payment_method_event_id = COALESCE(payment_method_event_id, ?), updated_at = ?
      WHERE stripe_payment_intent_id = ?
        AND (payment_method_type IS NULL OR payment_method_type = 'legacy_stripe'
          OR (payment_method_type = ?
            AND payment_method_wallet IS ?
            AND payment_method_charge_id IS ?))
      RETURNING *`
  ).bind(
    input.methodType,
    input.methodWallet,
    input.chargeId,
    input.eventId,
    input.now,
    input.paymentIntentId,
    input.methodType,
    input.methodWallet,
    input.chargeId
  ).first<StripeGiftRecord>();
  return { settlement, gift: gift ?? null };
}

/**
 * Gives a gift that has no method the one a stored charge names; with no `paymentIntentId`,
 * every such gift. It never replaces a method, `legacy_stripe` included, and passes over a
 * charge for another amount.
 */
export async function fillStripeGiftsFromCharges(
  db: D1Database,
  input: { paymentIntentId?: string; now: string }
): Promise<void> {
  const only = input.paymentIntentId === undefined ? [] : [input.paymentIntentId];
  await db.prepare(
    `UPDATE stripe_gifts
        SET payment_method_type = charge.payment_method_type,
            payment_method_wallet = charge.payment_method_wallet,
            payment_method_charge_id = charge.payment_method_charge_id,
            payment_method_event_id = charge.id, updated_at = ?
       FROM stripe_webhook_events AS charge
      WHERE stripe_gifts.payment_method_type IS NULL
        AND charge.event_type = 'charge.succeeded'
        AND charge.status IN ('PROCESSING', 'PROCESSED')
        AND charge.stripe_payment_intent_id = stripe_gifts.stripe_payment_intent_id
        AND charge.payment_method_type IS NOT NULL
        AND charge.payment_method_amount_cents = stripe_gifts.amount_cents
        ${only.length > 0 ? "AND stripe_gifts.stripe_payment_intent_id = ?" : ""}`
  ).bind(input.now, ...only).run();
}

/** An adopted gift takes the evidence its settlement holds, or `legacy_stripe` if that is not its own. */
export function adoptedStripePaymentMethod(
  settlement: StripeInvoiceSettlementRecord | null,
  gift: { paymentIntentId: string; amountCents: number }
): { type: string; wallet: string | null; chargeId: string | null; eventId: string | null } {
  if (
    !settlement?.payment_method_type
    || !settlement.payment_method_event_id
    || settlement.payment_method_payment_intent_id !== gift.paymentIntentId
    || settlement.payment_method_amount_cents !== gift.amountCents
  ) {
    return { type: "legacy_stripe", wallet: null, chargeId: null, eventId: null };
  }
  return {
    type: settlement.payment_method_type,
    wallet: settlement.payment_method_wallet,
    chargeId: settlement.payment_method_charge_id,
    eventId: settlement.payment_method_event_id
  };
}
