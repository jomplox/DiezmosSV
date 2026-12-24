import type { DatabaseSync } from "node:sqlite";
import Stripe from "stripe";
import { expect } from "vitest";
import worker from "../../../src/worker/index";
import { STRIPE_API_VERSION } from "../../../src/worker/services/stripeDonations";
import type { Env } from "../../../src/worker/types";

// Signed Stripe events for tests that enter through `POST /webhooks/stripe`, and the
// checkout request that has to come before them.

export const stripeTestOrigin = "https://example.org";
let nextStripeEventCreated = Math.floor(Date.now() / 1000);

export async function createCheckout(
  workerEnv: Env,
  body: { requestId: string; amount: number; frequency: "once" | "monthly"; giftType?: "tithe" | "offering" }
): Promise<{ sessionId: string }> {
  const { response, body: responseBody } = await requestCheckout(workerEnv, body);
  expect(response.status).toBe(201);
  return responseBody as { sessionId: string };
}

export async function requestCheckout(
  workerEnv: Env,
  body: { requestId: string; amount: number; frequency: "once" | "monthly"; giftType?: "tithe" | "offering" }
): Promise<{ response: Response; body: Record<string, unknown> }> {
  const response = await worker.fetch(new Request(`${stripeTestOrigin}/api/donations/stripe/checkout`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: stripeTestOrigin,
      "CF-Connecting-IP": "203.0.113.50"
    },
    body: JSON.stringify({ giftType: "tithe", ...body })
  }), workerEnv);
  return { response, body: await response.json() as Record<string, unknown> };
}

export async function sendSignedWebhook(workerEnv: Env, body: string): Promise<Response> {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = Stripe.webhooks.generateTestHeaderString({
    payload: body,
    secret: workerEnv.STRIPE_MOCK_MODE === "1"
      ? "whsec_mock"
      : String(workerEnv.STRIPE_WEBHOOK_SECRET),
    timestamp
  });
  return worker.fetch(new Request(`${stripeTestOrigin}/webhooks/stripe`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Stripe-Signature": signature
    },
    body
  }), workerEnv);
}

export function stripeEvent(
  id: string,
  type: string,
  object: Record<string, unknown>,
  livemode = false,
  created = nextStripeEventCreated++
): string {
  return JSON.stringify({
    id,
    object: "event",
    api_version: STRIPE_API_VERSION,
    created,
    data: { object },
    livemode,
    pending_webhooks: 1,
    request: null,
    type
  });
}

export function checkoutSession(input: {
  id: string;
  checkoutId: string;
  amountCents: number;
  frequency: "once" | "monthly";
  paymentIntentId: string | null;
  giftType?: "tithe" | "offering";
  paid?: boolean;
  status?: "complete" | "expired";
}): Record<string, unknown> {
  const paid = input.paid ?? true;
  return {
    id: input.id,
    object: "checkout.session",
    livemode: false,
    status: input.status ?? "complete",
    payment_status: paid ? "paid" : "unpaid",
    mode: input.frequency === "monthly" ? "subscription" : "payment",
    amount_total: input.amountCents,
    currency: "usd",
    client_reference_id: input.checkoutId,
    customer: "cus_fixture",
    subscription: input.frequency === "monthly" ? "sub_fixture" : null,
    payment_intent: input.paymentIntentId,
    customer_details: {
      email: "donante@example.org",
      name: "Donante Ejemplo",
      phone: "+1 281 974 9002",
      address: {
        line1: "332 Tangle Birch Court",
        line2: null,
        city: "Montgomery",
        state: "TX",
        postal_code: "77316",
        country: "US"
      }
    },
    metadata: {
      checkout_id: input.checkoutId,
      frequency: input.frequency,
      gift_type: input.giftType ?? "tithe",
      lane: "eeuu_501c3"
    },
    expires_at: 1_786_370_400
  };
}

export function invoice(input: {
  id: string;
  checkoutId: string;
  subscriptionId: string;
  amountCents: number;
  paid?: boolean;
  paidAt?: number;
}): Record<string, unknown> {
  const paid = input.paid ?? true;
  return {
    id: input.id,
    object: "invoice",
    livemode: false,
    amount_paid: paid ? input.amountCents : 0,
    amount_due: input.amountCents,
    currency: "usd",
    customer: "cus_fixture",
    customer_email: "donante@example.org",
    customer_name: "Donante Ejemplo",
    parent: {
      type: "subscription_details",
      subscription_details: {
        subscription: input.subscriptionId,
        metadata: {
          checkout_id: input.checkoutId,
          frequency: "monthly",
          gift_type: "tithe",
          lane: "eeuu_501c3"
        }
      }
    },
    status_transitions: {
      paid_at: paid ? input.paidAt ?? Math.floor(Date.now() / 1000) : null
    }
  };
}

export function invoicePaymentProof(input: {
  id: string;
  invoiceId: string;
  amountCents: number;
  paymentIntentId: string;
}): Record<string, unknown> {
  return {
    id: input.id,
    object: "invoice_payment",
    invoice: input.invoiceId,
    livemode: false,
    amount_paid: input.amountCents,
    currency: "usd",
    payment: {
      type: "payment_intent",
      payment_intent: input.paymentIntentId
    },
    status: "paid"
  };
}

export function succeededCharge(input: {
  id: string;
  paymentIntentId: string;
  amountCents: number;
  checkoutId?: string;
  methodType: string;
  walletType?: string;
}): Record<string, unknown> {
  return {
    id: input.id,
    object: "charge",
    livemode: false,
    paid: true,
    status: "succeeded",
    amount: input.amountCents,
    currency: "usd",
    payment_intent: input.paymentIntentId,
    metadata: input.checkoutId
      ? {
          checkout_id: input.checkoutId,
          frequency: "once",
          gift_type: "tithe",
          lane: "eeuu_501c3"
        }
      : {},
    payment_method_details: {
      type: input.methodType,
      ...(input.methodType === "card"
        ? { card: { wallet: input.walletType ? { type: input.walletType } : null } }
        : {})
    }
  };
}

export function checkoutRow(
  database: DatabaseSync,
  sessionId: string
): Record<string, any> {
  const row = database.prepare(
    "SELECT * FROM stripe_checkout_sessions WHERE stripe_session_id = ?"
  ).get(sessionId);
  expect(row).toBeTruthy();
  return row as Record<string, any>;
}
