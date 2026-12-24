import type Stripe from "stripe";
import type { StripeCheckoutRecord } from "../storage/repository";

// Reading a signed Stripe event: each reader returns the field in the form the Worker
// stores, or rejects the event with the code kept on its row.

export class StripeWebhookEventError extends Error {
  constructor(readonly code: string) {
    super(`Stripe webhook event rejected: ${code}`);
    this.name = "StripeWebhookEventError";
  }
}

export function assertEventMode(checkout: StripeCheckoutRecord, eventLivemode: boolean): void {
  if (Boolean(checkout.livemode) !== eventLivemode) {
    throw new StripeWebhookEventError("event_mode_mismatch");
  }
}

export function requiredCheckoutGiftType(checkout: StripeCheckoutRecord): "TITHE" | "OFFERING" {
  if (checkout.gift_type === "TITHE" || checkout.gift_type === "OFFERING") {
    return checkout.gift_type;
  }
  throw new StripeWebhookEventError("checkout_gift_type_invalid");
}

export function providerEventId(event: Stripe.Event): string {
  return stripeId(event.id, "evt_");
}

export function positiveInteger(value: unknown, code: string): number {
  if (!Number.isInteger(value) || Number(value) <= 0) throw new StripeWebhookEventError(code);
  return Number(value);
}

export function nonNegativeInteger(value: unknown, code: string): number {
  if (!Number.isInteger(value) || Number(value) < 0) throw new StripeWebhookEventError(code);
  return Number(value);
}

export function stripeId(value: unknown, prefix: string): string {
  const id = externalId(value);
  if (!id || !id.startsWith(prefix) || id.length > 255 || !/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new StripeWebhookEventError("stripe_identifier_invalid");
  }
  return id;
}

export function optionalStripeId(value: unknown, prefix: string): string | null {
  if (value == null) return null;
  return stripeId(value, prefix);
}

function externalId(value: unknown): string | null {
  if (typeof value === "string") return value;
  const object = optionalRecord(value);
  return typeof object?.id === "string" ? object.id : null;
}

export function requireObjectType(value: Record<string, unknown>, expected: string): void {
  if (value.object !== expected) throw new StripeWebhookEventError("event_object_invalid");
}

export function epochIso(value: unknown): string | null {
  if (!Number.isInteger(value) || Number(value) <= 0) return null;
  const date = new Date(Number(value) * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function record(value: unknown): Record<string, unknown> {
  const result = optionalRecord(value);
  if (!result) throw new StripeWebhookEventError("event_object_invalid");
  return result;
}

export function optionalRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}
