import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { settleStripeGift, type StripeGiftArrival } from "../../src/worker/services/stripeGiftSettlement";
import { adoptLegacyStripeSubscription } from "../../src/worker/services/stripeLegacyAdoption";
import { Repository } from "../../src/worker/storage/repository";
import type { Env } from "../../src/worker/types";
import { env } from "./support/env";
import { migratedDatabase } from "./support/migratedDatabase";
import { SqliteD1 } from "./support/sqliteD1";
import {
  checkoutRow,
  checkoutSession,
  createCheckout,
  invoice,
  invoicePaymentProof,
  sendSignedWebhook,
  stripeEvent,
  stripeTestOrigin,
  succeededCharge
} from "./support/stripeEvents";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";

installWorkerFetchGlobals();

// What a U.S. gift and its receipt end up as, whatever order Stripe's events arrive in.
// Everything enters through the signed webhook. Before each event the organization is
// renamed after it, so a receipt says which event froze it.

type Label = "checkout" | "charge" | "refund" | "invoice" | "payment";

const settledAt = 1_790_000_000;
let database: ReturnType<typeof migratedDatabase>;
let d1: SqliteD1;
let workerEnv: Env;
let events: Partial<Record<Label, string>>;

beforeEach(openDatabase);
afterEach(() => database.close());

describe("a one-time gift", () => {
  it.each<[deliveries: string, evidence: string, receipts: string[]]>([
    ["checkout charge", "evt_charge", ["ORIGINAL SENT by charge"]],
    ["charge checkout", "evt_charge", ["ORIGINAL SENT by checkout"]],
    ["checkout charge refund", "evt_charge", ["ORIGINAL SENT by charge", "FULL_REFUND SENT by refund"]],
    ["checkout refund charge!payment_method_identity_conflict charge!payment_method_identity_conflict", "evt_refund", ["ORIGINAL FAILED superseded_by_refund not frozen", "FULL_REFUND SENT by refund"]],
    ["charge checkout refund", "evt_charge", ["ORIGINAL SENT by checkout", "FULL_REFUND SENT by refund"]],
    ["charge refund!refund_gift_not_found checkout refund", "evt_charge", ["ORIGINAL SENT by checkout", "FULL_REFUND SENT by refund"]],
    ["refund!refund_gift_not_found checkout charge refund", "evt_charge", ["ORIGINAL SENT by charge", "FULL_REFUND SENT by refund"]],
    ["refund!refund_gift_not_found charge checkout refund", "evt_charge", ["ORIGINAL SENT by checkout", "FULL_REFUND SENT by refund"]],
    ["checkout refund", "evt_refund", ["ORIGINAL FAILED superseded_by_refund not frozen", "FULL_REFUND SENT by refund"]]
  ])("settles through %s", async (deliveries, evidence, receipts) => {
    await oneTimeGift();
    expect(await deliverInOrder(deliveries)).toBe(deliveries);
    expect(evidenceRows()).toEqual({ ...oneTimeEvidence(evidence), charges: chargesIn(deliveries, oneTimeCharge) });
    expect(giftRow()).toMatchObject(deliveries.includes("refund") ? { ...oneTimeRow, ...refundedInFull } : oneTimeRow);
    expect(receiptRows()).toEqual(receipts);
    expect(receiptBytes()).toEqual(expectedBytes(receipts, "one-time"));
  });

  it.each<[deliveries: string, evidence: string, receipts: string[]]>([
    ["checkout charge", "evt_charge", ["ORIGINAL SENT by charge"]],
    ["charge checkout", "evt_charge", ["ORIGINAL SENT by checkout"]],
    ["checkout charge refund", "evt_charge", ["ORIGINAL SENT by charge", "FULL_REFUND SENT by refund"]],
    ["checkout refund charge", "evt_charge", ["ORIGINAL FAILED superseded_by_refund not frozen", "FULL_REFUND SENT by charge"]],
    ["charge checkout refund", "evt_charge", ["ORIGINAL SENT by checkout", "FULL_REFUND SENT by refund"]],
    ["charge refund!refund_gift_not_found checkout refund", "evt_charge", ["ORIGINAL SENT by checkout", "FULL_REFUND SENT by refund"]],
    ["refund!refund_gift_not_found checkout charge refund", "evt_charge", ["ORIGINAL SENT by charge", "FULL_REFUND SENT by refund"]],
    ["refund!refund_gift_not_found charge checkout refund", "evt_charge", ["ORIGINAL SENT by checkout", "FULL_REFUND SENT by refund"]]
  ])("settles through %s when the charge names no checkout", async (deliveries, evidence, receipts) => {
    await oneTimeGift({ laneMetadata: false });
    expect(await deliverInOrder(deliveries)).toBe(deliveries);
    // Only the gift learns the method: nothing ties such a charge to its checkout.
    expect(evidenceRows()).toMatchObject({ parent: noMethod, gift: { ...applePay, payment_method_event_id: evidence } });
    expect(receiptRows()).toEqual(receipts);
    expect(receiptBytes()).toEqual(expectedBytes(receipts, "one-time"));
  });

  it.each<[outer: Label, inner: Label, before: Label[], endings: string[]]>([
    ["checkout", "charge", [], [
      "checkout charge => evt_charge, ORIGINAL SENT by charge",
      "checkout!stripe_event_processing_failed charge checkout => evt_charge, ORIGINAL SENT by charge",
      "checkout charge => evt_charge, ORIGINAL SENT by charge"
    ]],
    ["charge", "checkout", [], [
      "charge checkout => evt_charge, ORIGINAL SENT by checkout"
    ]],
    ["charge", "refund", ["checkout"], [
      "charge!payment_method_identity_conflict refund charge!payment_method_identity_conflict => evt_refund, ORIGINAL FAILED superseded_by_refund not frozen, FULL_REFUND SENT by refund",
      "charge refund!payment_method_identity_conflict refund => evt_charge, ORIGINAL FAILED superseded_by_refund not frozen, FULL_REFUND SENT by refund",
      "charge refund => evt_charge, ORIGINAL FAILED superseded_by_refund by refund, FULL_REFUND SENT by refund",
      "charge refund => evt_charge, ORIGINAL FAILED superseded_by_refund by charge, FULL_REFUND SENT by refund",
      "charge refund => evt_charge, ORIGINAL REVIEW provider_outcome_unknown_after_refund by charge, FULL_REFUND SENT by refund",
      "charge refund => evt_charge, ORIGINAL SENT by charge, FULL_REFUND SENT by refund"
    ]],
    ["refund", "charge", ["checkout"], [
      "refund charge => evt_charge, ORIGINAL SENT by charge, FULL_REFUND SENT by charge",
      "refund charge => evt_charge, ORIGINAL FAILED superseded_by_refund not frozen, FULL_REFUND SENT by charge",
      "refund!payment_method_identity_conflict charge refund => evt_charge, ORIGINAL FAILED superseded_by_refund not frozen, FULL_REFUND SENT by charge",
      "refund charge!payment_method_identity_conflict charge!payment_method_identity_conflict => evt_refund, ORIGINAL FAILED superseded_by_refund not frozen, FULL_REFUND SENT by charge",
      "refund charge!payment_method_identity_conflict charge!payment_method_identity_conflict => evt_refund, ORIGINAL FAILED superseded_by_refund not frozen, FULL_REFUND SENT by refund"
    ]]
  ])("settles when %s is overtaken by %s at any point", async (outer, inner, before, endings) => {
    expect(await overlapEndings(oneTimeGift, before, outer, inner, "one-time")).toEqual(endings);
  });

  it("is complete when the checkout event ends, though the charge landed while it was recorded", async () => {
    await oneTimeGift();
    d1.pauseBefore("INSERT OR IGNORE INTO stripe_gifts", async () => {
      expect(await deliver("charge")).toBe("charge");
      expect(giftRow()).toBeUndefined();
    });
    // The receipt claim, whose repair is the backstop, starts only after this statement.
    let atTheEnd: unknown;
    d1.pauseBefore(({ sql, args }) => sql.includes("UPDATE stripe_webhook_events") && args[0] === "PROCESSED", () => {
      atTheEnd = { evidence: evidenceRows(), receipts: receiptRows() };
    });
    expect(await deliver("checkout")).toBe("checkout");
    expect(atTheEnd).toMatchObject({
      evidence: oneTimeEvidence("evt_charge"),
      receipts: ["ORIGINAL PENDING by charge"]
    });
  });

  it.each(["checkout charge", "charge checkout"])(
    "waits when the charge was for another amount: %s",
    async (order) => {
      await oneTimeGift({ laneMetadata: false, chargedCents: 4000 });
      expect(await deliverInOrder(order)).toBe(order);
      expect(evidenceRows()).toMatchObject({ parent: noMethod, gift: noMethod });
      expect(receiptRows()).toEqual(["ORIGINAL PENDING not frozen"]);
    }
  );

  it("replaces legacy_stripe with a charge that names its checkout, and only then", async () => {
    await oneTimeGift({ laneMetadata: false });
    await deliver("checkout");
    database.exec("UPDATE stripe_gifts SET payment_method_type = 'legacy_stripe'");
    expect(await deliver("charge")).toBe("charge");
    expect(giftRow()).toMatchObject({ payment_method_type: "legacy_stripe", payment_method_event_id: null });

    database.close();
    openDatabase();
    await oneTimeGift();
    await deliver("checkout");
    database.exec(`UPDATE stripe_gifts SET payment_method_type = 'legacy_stripe';
      UPDATE stripe_checkout_sessions SET payment_method_type = 'legacy_stripe'`);
    expect(await deliver("charge")).toBe("charge");
    expect(evidenceRows()).toMatchObject(oneTimeEvidence("evt_charge"));
  });

  it("fails the event when its receipt cannot be frozen, and freezes it on redelivery", async () => {
    await oneTimeGift();
    await deliver("checkout");
    d1.failOn(/SET snapshot_hash/);
    expect(await deliverInOrder("charge")).toBe("charge!stripe_event_processing_failed charge");
    expect(receiptRows()).toEqual(["ORIGINAL SENT by charge"]);
  });

  it("fails the checkout event too when the receipt of an overlapped gift cannot be frozen", async () => {
    await oneTimeGift();
    d1.pauseBefore("INSERT OR IGNORE INTO stripe_gifts", async () => {
      expect(await deliver("charge")).toBe("charge");
    });
    d1.failOn(/SET snapshot_hash/);
    expect(await deliverInOrder("checkout")).toBe("checkout!stripe_event_processing_failed checkout");
    expect(evidenceRows()).toMatchObject(oneTimeEvidence("evt_charge"));
    expect(receiptRows()).toEqual(["ORIGINAL SENT by checkout"]);
  });

  it("leaves the receipt for review when it cannot be frozen at delivery", async () => {
    await oneTimeGift({ laneMetadata: false });
    await deliver("checkout");
    d1.failOn(/SET snapshot_hash/);
    expect(await deliver("charge")).toBe("charge");
    expect(receiptRows()).toEqual(["ORIGINAL REVIEW evidence_snapshot_invalid not frozen"]);
  });
});

describe("a monthly gift", () => {
  it.each<[deliveries: string, evidence: string, receipts: string[]]>([
    ["invoice payment charge", "evt_charge", ["ORIGINAL SENT by charge"]],
    ["invoice charge payment", "evt_charge", ["ORIGINAL SENT by payment"]],
    ["payment invoice charge", "evt_charge", ["ORIGINAL SENT by charge"]],
    ["payment charge invoice", "evt_charge", ["ORIGINAL SENT by invoice"]],
    ["charge invoice payment", "evt_charge", ["ORIGINAL SENT by payment"]],
    ["charge payment invoice", "evt_charge", ["ORIGINAL SENT by invoice"]],
    ["invoice payment charge refund", "evt_charge", ["ORIGINAL SENT by charge", "PARTIAL_REFUND SENT by refund"]],
    ["invoice payment refund charge", "evt_refund", ["ORIGINAL FAILED superseded_by_refund not frozen", "PARTIAL_REFUND SENT by refund"]],
    ["invoice charge payment refund", "evt_charge", ["ORIGINAL SENT by payment", "PARTIAL_REFUND SENT by refund"]],
    ["invoice charge refund!refund_gift_not_found payment refund", "evt_charge", ["ORIGINAL SENT by payment", "PARTIAL_REFUND SENT by refund"]],
    ["invoice refund!refund_gift_not_found payment charge refund", "evt_charge", ["ORIGINAL SENT by charge", "PARTIAL_REFUND SENT by refund"]],
    ["invoice refund!refund_gift_not_found charge payment refund", "evt_charge", ["ORIGINAL SENT by payment", "PARTIAL_REFUND SENT by refund"]],
    ["payment invoice charge refund", "evt_charge", ["ORIGINAL SENT by charge", "PARTIAL_REFUND SENT by refund"]],
    ["payment invoice refund charge", "evt_refund", ["ORIGINAL FAILED superseded_by_refund not frozen", "PARTIAL_REFUND SENT by refund"]],
    ["payment charge invoice refund", "evt_charge", ["ORIGINAL SENT by invoice", "PARTIAL_REFUND SENT by refund"]],
    ["payment charge refund!refund_gift_not_found invoice refund", "evt_charge", ["ORIGINAL SENT by invoice", "PARTIAL_REFUND SENT by refund"]],
    ["payment refund!refund_gift_not_found invoice charge refund", "evt_charge", ["ORIGINAL SENT by charge", "PARTIAL_REFUND SENT by refund"]],
    ["payment refund!refund_gift_not_found charge invoice refund", "evt_charge", ["ORIGINAL SENT by invoice", "PARTIAL_REFUND SENT by refund"]],
    ["charge invoice payment refund", "evt_charge", ["ORIGINAL SENT by payment", "PARTIAL_REFUND SENT by refund"]],
    ["charge invoice refund!refund_gift_not_found payment refund", "evt_charge", ["ORIGINAL SENT by payment", "PARTIAL_REFUND SENT by refund"]],
    ["charge payment invoice refund", "evt_charge", ["ORIGINAL SENT by invoice", "PARTIAL_REFUND SENT by refund"]],
    ["charge payment refund!refund_gift_not_found invoice refund", "evt_charge", ["ORIGINAL SENT by invoice", "PARTIAL_REFUND SENT by refund"]],
    ["charge refund!refund_gift_not_found invoice payment refund", "evt_charge", ["ORIGINAL SENT by payment", "PARTIAL_REFUND SENT by refund"]],
    ["charge refund!refund_gift_not_found payment invoice refund", "evt_charge", ["ORIGINAL SENT by invoice", "PARTIAL_REFUND SENT by refund"]],
    ["refund!refund_gift_not_found invoice payment charge refund", "evt_charge", ["ORIGINAL SENT by charge", "PARTIAL_REFUND SENT by refund"]],
    ["refund!refund_gift_not_found invoice charge payment refund", "evt_charge", ["ORIGINAL SENT by payment", "PARTIAL_REFUND SENT by refund"]],
    ["refund!refund_gift_not_found payment invoice charge refund", "evt_charge", ["ORIGINAL SENT by charge", "PARTIAL_REFUND SENT by refund"]],
    ["refund!refund_gift_not_found payment charge invoice refund", "evt_charge", ["ORIGINAL SENT by invoice", "PARTIAL_REFUND SENT by refund"]],
    ["refund!refund_gift_not_found charge invoice payment refund", "evt_charge", ["ORIGINAL SENT by payment", "PARTIAL_REFUND SENT by refund"]],
    ["refund!refund_gift_not_found charge payment invoice refund", "evt_charge", ["ORIGINAL SENT by invoice", "PARTIAL_REFUND SENT by refund"]],
    ["invoice payment refund", "evt_refund", ["ORIGINAL FAILED superseded_by_refund not frozen", "PARTIAL_REFUND SENT by refund"]]
  ])("settles through %s", async (deliveries, evidence, receipts) => {
    await monthlyGift();
    expect(await deliverInOrder(deliveries)).toBe(deliveries);
    expect(evidenceRows()).toEqual({ ...monthlyEvidence(evidence), charges: chargesIn(deliveries, monthlyCharge) });
    expect(giftRow()).toMatchObject(deliveries.includes("refund") ? { ...monthlyRow, ...refundedInPart } : monthlyRow);
    expect(receiptRows()).toEqual(receipts);
    expect(receiptBytes()).toEqual(expectedBytes(receipts, "monthly"));
  });

  it.each<[outer: Label, inner: Label, before: Label[], endings: string[]]>([
    ["payment", "charge", ["invoice"], [
      "payment charge => evt_charge, ORIGINAL SENT by charge",
      "payment!stripe_event_processing_failed charge payment => evt_charge, ORIGINAL SENT by charge",
      "payment charge => evt_charge, ORIGINAL SENT by charge"
    ]],
    ["invoice", "charge", ["payment"], [
      "invoice charge => evt_charge, ORIGINAL SENT by charge",
      "invoice!stripe_event_processing_failed charge invoice => evt_charge, ORIGINAL SENT by charge",
      "invoice charge => evt_charge, ORIGINAL SENT by charge"
    ]],
    ["payment", "invoice", ["charge"], [
      "payment invoice => evt_charge, ORIGINAL SENT by invoice"
    ]],
    ["invoice", "payment", ["charge"], [
      "invoice payment => evt_charge, ORIGINAL SENT by payment"
    ]],
    ["charge", "payment", ["invoice"], [
      "charge payment => evt_charge, ORIGINAL SENT by payment",
      "charge!payment_method_identity_conflict payment charge => evt_charge, ORIGINAL SENT by payment",
      "charge payment => evt_charge, ORIGINAL SENT by payment"
    ]],
    ["charge", "invoice", ["payment"], [
      "charge invoice => evt_charge, ORIGINAL SENT by invoice"
    ]]
  ])("settles when %s is overtaken by %s at any point", async (outer, inner, before, endings) => {
    expect(await overlapEndings(monthlyGift, before, outer, inner, "monthly")).toEqual(endings);
  });

  it.each(["charge", "invoice", "payment", "charge invoice", "charge payment"])(
    "is not recorded on %s alone",
    async (order) => {
      await monthlyGift();
      expect(await deliverInOrder(order)).toBe(order);
      expect(giftRow()).toBeUndefined();
    }
  );
});

describe("an adopted gift, which never gets a receipt", () => {
  it.each<[before: string, after: string, method: Record<string, unknown>]>([
    ["payment charge", "refund", link("evt_charge")],
    ["", "refund", { ...noMethod, payment_method_type: "legacy_stripe" }],
    ["", "payment charge refund", link("evt_charge")],
    ["payment", "charge refund", link("evt_charge")],
    ["charge", "payment refund", link("evt_charge")]
  ])("settles through %s, adoption, %s", async (before, after, method) => {
    await monthlyGift();
    if (before) expect(await deliverInOrder(before)).toBe(before);
    await adoptGift();
    expect(await deliverInOrder(after)).toBe(after);
    expect(giftRow()).toMatchObject({ ...monthlyRow, ...refundedInPart, acknowledgment_suppressed: 1, ...method });
    expect(receiptRows()).toEqual([]);
  });

  it("does not take a method whose charge was for another amount", async () => {
    await monthlyGift({ paidCents: 2000 });
    await deliverInOrder("payment charge");
    await adoptGift();
    expect(giftRow()).toMatchObject({ ...noMethod, payment_method_type: "legacy_stripe" });
  });
});

describe("settleStripeGift", () => {
  it("says what a one-time gift still lacks", async () => {
    await oneTimeGift();
    await deliver("checkout");
    expect(await settleCharge()).toMatchObject({ gift: giftRow(), lacks: null });

    database.close();
    openDatabase();
    await oneTimeGift();
    expect(await settleCharge()).toEqual({ gift: null, lacks: "SETTLEMENT" });

    database.close();
    openDatabase();
    await oneTimeGift();
    const checkout = database.prepare("SELECT * FROM stripe_checkout_sessions").get() as never;
    expect(await settle({
      kind: "CHECKOUT_PAID", checkout, paymentIntentId: "pi_gift", settledAt: new Date(settledAt * 1000).toISOString()
    })).toMatchObject({ gift: giftRow(), lacks: "PAYMENT_METHOD" });
  });

  it("says what a monthly gift still lacks", async () => {
    await monthlyGift();
    const arrival = (): StripeGiftArrival => ({
      kind: "INVOICE_PAID",
      settlement: database.prepare("SELECT * FROM stripe_invoice_settlements").get() as never,
      checkout: database.prepare("SELECT * FROM stripe_checkout_sessions").get() as never
    });
    await deliver("invoice");
    expect(await settle(arrival())).toEqual({ gift: null, lacks: "SETTLEMENT" });
    await deliver("payment");
    expect(await settle(arrival())).toMatchObject({ gift: giftRow(), lacks: "PAYMENT_METHOD" });
    await deliver("charge");
    expect(await settle(arrival())).toMatchObject({ gift: giftRow(), lacks: null });
  });
});

const noMethod = {
  payment_method_type: null, payment_method_wallet: null, payment_method_charge_id: null, payment_method_event_id: null
};
const applePay = { payment_method_type: "card", payment_method_wallet: "apple_pay", payment_method_charge_id: "ch_gift" };
const oneTimeCharge = { ...applePay, stripe_payment_intent_id: "pi_gift", payment_method_amount_cents: 5000 };
const monthlyCharge = {
  payment_method_type: "link", payment_method_wallet: null, payment_method_charge_id: "ch_gift",
  stripe_payment_intent_id: "pi_gift", payment_method_amount_cents: 2500
};
const oneTimeRow = {
  source_type: "PAYMENT_INTENT", source_id: "pi_gift", stripe_payment_intent_id: "pi_gift", stripe_invoice_id: null,
  stripe_subscription_id: null, frequency: "ONCE", gift_type: "TITHE", amount_cents: 5000, currency: "usd",
  donor_name: "Donante Ejemplo", donor_email: "donante@example.org", settled_at: "2026-09-21T14:13:20.000Z",
  status: "PAID", refunded_amount_cents: 0, acknowledgment_suppressed: 0
};
const monthlyRow = {
  source_type: "INVOICE", source_id: "in_gift", stripe_payment_intent_id: "pi_gift", stripe_invoice_id: "in_gift",
  stripe_subscription_id: "sub_gift", frequency: "MONTHLY", gift_type: "TITHE", amount_cents: 2500, currency: "usd",
  donor_name: "Donante Ejemplo", donor_email: "donante@example.org", settled_at: "2026-09-21T14:13:20.000Z",
  status: "PAID", refunded_amount_cents: 0, acknowledgment_suppressed: 0
};
const refundedInFull = { status: "REFUNDED", refunded_amount_cents: 5000 };
const refundedInPart = { status: "PARTIALLY_REFUNDED", refunded_amount_cents: 1000 };

// SHA-256 of each frozen receipt, with its random ids and the organization's name taken out.
// A deliberate change to the receipt's wording or renderer version changes them.
const frozenBytes: Record<string, string> = {
  "one-time ORIGINAL": "e6d7a7f7e530970b21852870766c6c79865eabf6cbd946d4cc19c0786701d475",
  "one-time FULL_REFUND": "66635fc2bb417e2dcdbd9a252ba974a7514d6837b4354bfe18a6813c6781b294",
  "monthly ORIGINAL": "349e4ee7f22407ee4e83da974d21114e7acceac0fa57addc49e4fc0a17baf3ee",
  "monthly PARTIAL_REFUND": "b0492085d7baf2055c71997f4e2414b65adeade4af15640e1b597310c0fb1c3a"
};

function link(eventId: string) {
  return { ...noMethod, payment_method_type: "link", payment_method_charge_id: "ch_gift", payment_method_event_id: eventId };
}

function oneTimeEvidence(eventId: string) {
  const method = { ...applePay, payment_method_event_id: eventId };
  return { parent: method, gift: method };
}

function monthlyEvidence(eventId: string) {
  return {
    parent: {
      ...link(eventId), payment_method_payment_intent_id: "pi_gift", payment_method_amount_cents: 2500,
      payment_method_livemode: 0, status: "RECORDED"
    },
    gift: link(eventId)
  };
}

function openDatabase(): void {
  database = migratedDatabase();
  d1 = new SqliteD1(database);
  workerEnv = env(d1.database, { APP_ENV: "local", APP_ORIGIN: stripeTestOrigin, STRIPE_MOCK_MODE: "1" });
}

async function oneTimeGift({ laneMetadata = true, chargedCents = 5000 } = {}): Promise<void> {
  const { sessionId } = await createCheckout(workerEnv, {
    requestId: "2a3f7c1e-51f4-4c55-9a53-0e3c8f8f1a01", amount: 50, frequency: "once"
  });
  const checkoutId = String(checkoutRow(database, sessionId).id);
  const charge = succeededCharge({
    id: "ch_gift",
    paymentIntentId: "pi_gift",
    amountCents: chargedCents,
    checkoutId: laneMetadata ? checkoutId : undefined,
    methodType: "card",
    walletType: "apple_pay"
  });
  events = {
    checkout: event("checkout", "checkout.session.completed", checkoutSession({
      id: sessionId, checkoutId, amountCents: 5000, frequency: "once", paymentIntentId: "pi_gift"
    })),
    charge: event("charge", "charge.succeeded", charge),
    refund: event("refund", "charge.refunded", { ...charge, amount_refunded: 5000, refunded: true })
  };
}

async function monthlyGift({ paidCents = 2500 } = {}): Promise<void> {
  const { sessionId } = await createCheckout(workerEnv, {
    requestId: "2a3f7c1e-51f4-4c55-9a53-0e3c8f8f1a02", amount: 25, frequency: "monthly"
  });
  const checkoutId = String(checkoutRow(database, sessionId).id);
  const charge = succeededCharge({
    id: "ch_gift", paymentIntentId: "pi_gift", amountCents: paidCents, methodType: "link"
  });
  events = {
    invoice: event("invoice", "invoice.paid", invoice({
      id: "in_gift", checkoutId, subscriptionId: "sub_gift", amountCents: 2500, paidAt: settledAt
    })),
    payment: event("payment", "invoice_payment.paid", invoicePaymentProof({
      id: "inpay_gift", invoiceId: "in_gift", amountCents: paidCents, paymentIntentId: "pi_gift"
    })),
    charge: event("charge", "charge.succeeded", charge),
    refund: event("refund", "charge.refunded", { ...charge, amount_refunded: 1000, refunded: false })
  };
}

function event(label: Label, type: string, object: Record<string, unknown>): string {
  return stripeEvent(`evt_${label}`, type, object, false, settledAt);
}

function organizationAt(label: string): string {
  return `Organization at ${label}`;
}

/** Sends one event and says how it went: "charge", or "charge!<failure code>". */
async function deliver(label: Label): Promise<string> {
  await new Repository(d1.database).setSetting("branding_display_name", organizationAt(label));
  return send(label);
}

async function send(label: Label): Promise<string> {
  const { status } = await sendSignedWebhook(workerEnv, events[label]!);
  if (status === 200) return label;
  const row = database.prepare("SELECT failure_code FROM stripe_webhook_events WHERE id = ?")
    .get(`evt_${label}`) as { failure_code: string };
  return `${label}!${row.failure_code}`;
}

/** Sends the events in the order given, then what failed once more, as Stripe does. */
async function deliverInOrder(order: string): Promise<string> {
  const labels = new Set(order.split(" ").map((step) => step.split("!")[0] as Label));
  const outcomes: string[] = [];
  for (const label of labels) outcomes.push(await deliver(label));
  return [...outcomes, ...await redeliverFailed(outcomes)].join(" ");
}

async function redeliverFailed(outcomes: string[]): Promise<string[]> {
  const again: string[] = [];
  for (const outcome of outcomes) {
    if (outcome.includes("!")) again.push(await deliver(outcome.split("!")[0] as Label));
  }
  return again;
}

/**
 * Sends `outer` with the whole of `inner` just before one of its statements, once for each
 * statement, and returns the different endings in the order they come up.
 */
async function overlapEndings(
  prepare: () => Promise<void>,
  before: Label[],
  outer: Label,
  inner: Label,
  frequency: string
): Promise<string[]> {
  const startOver = async (): Promise<number> => {
    database.close();
    openDatabase();
    await prepare();
    for (const label of before) expect(await deliver(label)).toBe(label);
    await new Repository(d1.database).setSetting("branding_display_name", organizationAt(outer));
    return d1.statements.length;
  };
  const alreadySent = await startOver();
  await send(outer);
  const points = d1.statements.length - alreadySent;
  const endings: string[] = [];
  for (let point = 0; point < points; point += 1) {
    await startOver();
    let position = 0;
    let innerOutcome = "";
    d1.pauseBefore(() => position++ === point, async () => {
      innerOutcome = await deliver(inner);
    });
    const outcomes = [await send(outer), innerOutcome];
    outcomes.push(...await redeliverFailed(outcomes));
    const seen = receiptRows();
    expect(receiptBytes()).toEqual(expectedBytes(seen, frequency));
    const ending = `${outcomes.join(" ")} => ${giftRow().payment_method_event_id}, ${seen.join(", ")}`;
    if (endings.at(-1) !== ending) endings.push(ending);
  }
  return endings;
}

function settle(arrival: StripeGiftArrival) {
  return settleStripeGift({ env: workerEnv, repo: new Repository(d1.database), now: new Date().toISOString() }, arrival);
}

/** Settles a charge whose event the webhook has claimed but not finished. */
async function settleCharge() {
  const event = JSON.parse(events.charge!);
  await new Repository(d1.database).claimStripeWebhookEvent({
    eventId: event.id, eventType: event.type, livemode: false, verifiedSecretSlot: "ACTIVE",
    verifiedSecretGeneration: "a".repeat(64), claimId: "claim", now: new Date().toISOString()
  });
  return settle({ kind: "CHARGE_SUCCEEDED", event, charge: event.data.object });
}

/** Records the monthly gift as an owner adopting a subscription from a retired site does. */
async function adoptGift(): Promise<void> {
  const result = await adoptLegacyStripeSubscription({
    repo: new Repository(d1.database),
    gateway: {
      retrieveLegacySubscription: async (id) => ({
        id, livemode: false, status: "active", customerId: "cus_fixture", donorName: "Donante Ejemplo",
        donorEmail: "donante@example.org", metadata: {},
        items: [{ amountCents: 2500, currency: "usd", interval: "month", intervalCount: 1, productName: "Diezmo" }]
      }),
      listPaidSubscriptionInvoices: async () => [{
        id: "in_gift", livemode: false, amountPaid: 2500, currency: "usd", paidAt: settledAt,
        payments: [{ type: "payment_intent", paymentIntentId: "pi_gift", status: "paid", amountPaid: 2500 }]
      }],
      updateSubscriptionMetadata: async () => undefined
    },
    subscriptionId: "sub_gift",
    livemode: false,
    backfillFromIso: "2026-01-01T05:00:00.000Z",
    dryRun: false,
    now: new Date().toISOString()
  });
  expect(result.invoices.recorded).toBe(1);
}

function giftRow(): Record<string, unknown> {
  const rows = database.prepare("SELECT * FROM stripe_gifts").all() as Array<Record<string, unknown>>;
  expect(rows.length).toBeLessThanOrEqual(1);
  return rows[0];
}

/** The payment method as each table holds it. `parent` is the checkout or the invoice settlement. */
function evidenceRows(): Record<string, unknown> {
  const method = "payment_method_type, payment_method_wallet, payment_method_charge_id";
  const { frequency } = giftRow();
  return {
    parent: database.prepare(frequency === "ONCE"
      ? `SELECT ${method}, payment_method_event_id FROM stripe_checkout_sessions`
      : `SELECT ${method}, payment_method_event_id, payment_method_payment_intent_id,
                payment_method_amount_cents, payment_method_livemode, status
           FROM stripe_invoice_settlements`).get(),
    gift: database.prepare(`SELECT ${method}, payment_method_event_id FROM stripe_gifts`).get(),
    charges: Object.fromEntries(database.prepare(
      `SELECT id, ${method}, stripe_payment_intent_id, payment_method_amount_cents
         FROM stripe_webhook_events WHERE payment_method_type IS NOT NULL`
    ).all().map(({ id, ...charge }) => [id, charge]))
  };
}

/** A charge is kept on its own event; a refund's only when the gift still lacked a method. */
function chargesIn(deliveries: string, charge: Record<string, unknown>): Record<string, unknown> {
  const steps = deliveries.split(" ");
  const kept = deliveries.includes("charge") ? { evt_charge: charge } : {};
  const refund = steps.indexOf("refund");
  const chargeBefore = steps.slice(0, refund).includes("charge");
  return refund >= 0 && !chargeBefore ? { ...kept, evt_refund: charge } : kept;
}

function receiptRows(): string[] {
  return receipts().map((row) => [
    row.kind,
    row.status,
    row.failure_code,
    row.snapshot_json ? `by ${frozenAt(row)}` : "not frozen"
  ].filter(Boolean).join(" "));
}

function receiptBytes(): string[] {
  return receipts().filter((row) => row.snapshot_json).map((row) => {
    expect(row.snapshot_hash).toBe(sha256(row.snapshot_json!));
    return sha256(row.snapshot_json!
      .replaceAll(row.id!, "DELIVERY")
      .replaceAll(row.gift_id!, "GIFT")
      .replaceAll(organizationAt(frozenAt(row)), "ORGANIZATION"));
  });
}

function expectedBytes(receiptsSeen: string[], frequency: string): string[] {
  return receiptsSeen
    .filter((receipt) => !receipt.endsWith("not frozen"))
    .map((receipt) => frozenBytes[`${frequency} ${receipt.split(" ")[0]}`]);
}

function receipts(): Array<Record<string, string | null>> {
  return database.prepare(
    "SELECT * FROM stripe_acknowledgment_deliveries ORDER BY revision"
  ).all() as Array<Record<string, string | null>>;
}

function frozenAt(row: Record<string, string | null>): string {
  return JSON.parse(row.snapshot_json!).branding.organizationName.replace(organizationAt(""), "");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
