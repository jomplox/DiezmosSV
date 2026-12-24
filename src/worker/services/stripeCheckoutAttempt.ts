import { resolveAppOrigin } from "../config";
import type { Repository, StripeCheckoutRecord } from "../storage/repository";
import type { Env } from "../types";
import { nowIso } from "../utils/dates";
import { sha256Hex, utf8Bytes } from "../utils/encoding";
import { newId } from "../utils/ids";
import { BRANDING_DISPLAY_NAME_SETTING_KEY, parseBrandingSettings } from "./branding";
import { claimProviderCreation } from "./donations";
import { logWorkerError } from "./observability";
import {
  createStripeGateway,
  STRIPE_CREATE_DURATION_LIMIT_MS,
  type StripeCheckoutSnapshot
} from "./stripeClient";
import {
  buildStripeCheckoutSessionParams,
  integrationIdentifierForRequest,
  isSameStripeAccount,
  resolveStripeConfiguration,
  StripeConfigurationError,
  stripeCheckoutRequestFingerprint,
  type StripeRuntimeConfiguration,
  type ValidatedStripeCheckoutInput
} from "./stripeDonations";
import { assertEventMode, epochIso, optionalRecord, StripeWebhookEventError } from "./stripeEventFields";

const CREATION_ATTEMPT_LIMIT = 3;
/**
 * How long after the last attempt "Stripe has no session" is believed: ten minutes. Until
 * then a create may still be under way there, or have finished without showing yet. It is
 * twice the longest one attempt can keep asking (four minutes), and two minutes more.
 */
const ABSENCE_WAIT_MS = 2 * STRIPE_CREATE_DURATION_LIMIT_MS + 2 * 60 * 1000;
/** Our clock and Stripe's may differ. */
const CLOCK_MARGIN_MS = 5 * 60 * 1000;
const RECOVERY_WINDOW_MS = 15 * 60 * 1000;
const RECOVERY_LEASE_MS = 60 * 1000;
const RECOVERY_IDENTITY_LIMIT = 5;
const RECOVERY_IP_LIMIT = 20;
const RESERVATION_ID = /^stripe_checkout_[A-Za-z0-9_-]{4,200}$/;

export interface StripeCheckoutContext {
  env: Env;
  repo: Repository;
  url: URL;
  clientIp: string;
}

export interface StripeCheckoutGift extends ValidatedStripeCheckoutInput {
  giftPurpose: string | null;
}

export type StripeEmbeddedSession = StripeCheckoutSnapshot & { clientSecret: string };

/** Another read of the same Checkout is running, or too many have run. */
export type StripeRecoveryRefusal = "RECOVERY_IN_PROGRESS" | "RECOVERY_LIMITED";

/**
 * After UNAVAILABLE, NOT_OPENED and CONFLICT only a new request can open a session. After
 * the others the donor repeats this one, and must: INDETERMINATE and CREATION_FAILED may
 * both leave a session at Stripe that we cannot name yet. NOT_OPENED says that Stripe has none.
 */
export type StripeCheckoutRefusal =
  | "IN_PROGRESS"
  | "INDETERMINATE"
  | "UNAVAILABLE"
  | "NOT_OPENED"
  | "CONFLICT"
  | "CREATION_FAILED"
  | "RETRIEVAL_FAILED"
  | StripeRecoveryRefusal;

export type StripeCheckoutOpening =
  | { kind: "READY"; checkout: StripeCheckoutRecord; session: StripeEmbeddedSession; opened: boolean }
  | { kind: "LIMITED"; scope: "CLIENT" | "PROVIDER" | "GLOBAL"; now: string }
  | { kind: StripeCheckoutRefusal };

interface CreationClaim {
  kind: "CLAIMED";
  checkout: StripeCheckoutRecord;
  params: ReturnType<typeof buildStripeCheckoutSessionParams>;
}

/**
 * Opens the Checkout Session for one gift, or returns the one it already has. The request
 * id names the gift, so the donor may repeat it at any time.
 *
 * The reservation is stored before Stripe is asked. A create without a clear answer keeps
 * its idempotency key, so asking again finds the same session; only when every create under
 * a key was clearly rejected, or Stripe has shown that it holds no session, does the next one
 * move to a new key. When the session cannot be stored it is still returned: its event, or a
 * read, attaches it later.
 */
export async function openStripeCheckout(
  context: StripeCheckoutContext,
  configuration: StripeRuntimeConfiguration,
  gift: StripeCheckoutGift
): Promise<StripeCheckoutOpening> {
  const claim = await claimCreation(context, configuration, gift);
  return claim.kind === "CLAIMED" ? createSession(context, configuration, claim) : claim;
}

/** The Checkout a session belongs to. One Stripe confirms is attached to its reservation first. */
export async function findStripeCheckout(
  context: StripeCheckoutContext,
  sessionId: string
): Promise<{ kind: "FOUND"; checkout: StripeCheckoutRecord } | { kind: "NOT_FOUND" | StripeRecoveryRefusal }> {
  const { repo } = context;
  const known = await repo.getStripeCheckoutBySessionId(sessionId);
  if (known) return { kind: "FOUND", checkout: known };

  let configuration: StripeRuntimeConfiguration;
  try {
    configuration = resolveStripeConfiguration(context.env);
  } catch (error) {
    if (error instanceof StripeConfigurationError) return { kind: "NOT_FOUND" };
    throw error;
  }
  const read = await claimRecoveryRead(context, "STATUS_RECOVERY", sessionId);
  if (read.kind !== "CLAIMED") return read;
  let session: StripeCheckoutSnapshot;
  try {
    session = await createStripeGateway(configuration).retrieveCheckoutSession(sessionId);
    await repo.finalizeStripeProviderRecoveryRead({ id: read.id, outcome: "COMPLETE", now: nowIso() });
  } catch {
    await repo.finalizeStripeProviderRecoveryRead({ id: read.id, outcome: "FAILED", now: nowIso() });
    return { kind: "NOT_FOUND" };
  }
  const reservationId = namedReservation(session);
  if (session.id !== sessionId || !reservationId) return { kind: "NOT_FOUND" };
  const reservation = await repo.getStripeCheckoutById(reservationId);
  if (!reservation) return { kind: "NOT_FOUND" };
  try {
    assertCreatedSession(session, reservation);
    const checkout = await attachSession(repo, reservation, session);
    return checkout ? { kind: "FOUND", checkout } : { kind: "NOT_FOUND" };
  } catch {
    return { kind: "NOT_FOUND" };
  }
}

/**
 * The Checkout a signed event's session belongs to, attached if it was not yet. Rejects a
 * session that is not the reserved gift's. A finished session carries no client secret and
 * may carry a url, so neither is looked at.
 */
export async function reconcileStripeCheckout(
  repo: Repository,
  event: { sessionId: string; session: Record<string, unknown>; livemode: boolean; now: string }
): Promise<StripeCheckoutRecord> {
  const session = {
    clientReferenceId: event.session.client_reference_id,
    metadata: optionalRecord(event.session.metadata),
    mode: event.session.mode,
    amountTotal: event.session.amount_total,
    currency: event.session.currency
  };
  const attached = await repo.getStripeCheckoutBySessionId(event.sessionId);
  const reservationId = attached?.id ?? namedReservation(session);
  if (!reservationId) throw new StripeWebhookEventError("checkout_identity_mismatch");
  const checkout = attached ?? await repo.getStripeCheckoutById(reservationId);
  if (!checkout) throw new StripeWebhookEventError("checkout_not_found");
  assertEventMode(checkout, event.livemode);
  if (!isReservedGift(session, checkout)) throw new StripeWebhookEventError("checkout_identity_mismatch");
  if (attached) return attached;

  const expiresAt = epochIso(event.session.expires_at);
  const reconciled = expiresAt && await repo.attachStripeCheckoutSession({
    id: checkout.id,
    stripeSessionId: event.sessionId,
    expiresAt,
    now: event.now
  });
  if (!reconciled) throw new StripeWebhookEventError("checkout_identity_mismatch");
  return reconciled;
}

async function claimCreation(
  context: StripeCheckoutContext,
  configuration: StripeRuntimeConfiguration,
  gift: StripeCheckoutGift
): Promise<CreationClaim | StripeCheckoutOpening> {
  const { repo } = context;
  const existing = await repo.getStripeCheckoutByRequestId(gift.requestId);
  if (existing) return resumeCheckout(context, configuration, gift, existing);

  const now = nowIso();
  const budget = await claimBudget(context, gift.requestId, now);
  if (budget.kind === "LIMITED") return { kind: "LIMITED", scope: budget.scope, now };
  if (budget.kind === "DUPLICATE") {
    const concurrent = await repo.getStripeCheckoutByRequestId(gift.requestId);
    return concurrent
      ? resumeCheckout(context, configuration, gift, concurrent)
      : { kind: "IN_PROGRESS" };
  }

  const checkoutId = newId("stripe_checkout");
  let request: Awaited<ReturnType<typeof creationRequest>>;
  let reserved: StripeCheckoutRecord;
  try {
    request = await creationRequest(context, configuration, checkoutId, gift);
    reserved = await repo.reserveStripeCheckout({
      id: checkoutId,
      requestId: gift.requestId,
      requestFingerprint: request.fingerprint,
      frequency: gift.frequency,
      giftType: gift.giftType,
      giftPurpose: gift.giftPurpose,
      amountCents: gift.amountCents,
      livemode: configuration.livemode,
      providerCreationClaimId: budget.id,
      now
    });
  } catch (error) {
    await repo.releaseUnusedProviderCreationClaim(budget.id);
    throw error;
  }
  if (reserved.id === checkoutId) return { kind: "CLAIMED", checkout: reserved, params: request.params };
  await repo.releaseUnusedProviderCreationClaim(budget.id);
  return resumeCheckout(context, configuration, gift, reserved);
}

async function resumeCheckout(
  context: StripeCheckoutContext,
  configuration: StripeRuntimeConfiguration,
  gift: StripeCheckoutGift,
  existing: StripeCheckoutRecord
): Promise<CreationClaim | StripeCheckoutOpening> {
  if (!isSameGift(existing, gift, configuration.livemode)) return { kind: "CONFLICT" };
  if (
    (existing.status !== "FAILED" && existing.status !== "CREATING")
    || (existing.status === "FAILED" && hasTerminalEvent(existing))
  ) {
    return standingCheckout(context, configuration, existing);
  }

  const request = await creationRequest(context, configuration, existing.id, gift);
  // "None" is not final until a new attempt begins: Stripe is asked again first.
  if (existing.error_code !== "stripe_checkout_not_opened") {
    const reclaimed = await reclaimCreation(context, configuration, existing, request);
    if (reclaimed.kind !== "INDETERMINATE") return reclaimed;
  }

  const lookup = await lookUpSession(context, configuration, existing.id, request.fingerprint);
  if (lookup.kind === "UNKNOWN") return { kind: "INDETERMINATE" };
  if (lookup.kind === "FOUND") return standingCheckout(context, configuration, lookup.checkout);
  return lookup.checkout.creation_attempt_count >= CREATION_ATTEMPT_LIMIT
    ? { kind: "NOT_OPENED" }
    : reclaimCreation(context, configuration, lookup.checkout, request);
}

async function reclaimCreation(
  context: StripeCheckoutContext,
  configuration: StripeRuntimeConfiguration,
  existing: StripeCheckoutRecord,
  request: Awaited<ReturnType<typeof creationRequest>>
): Promise<CreationClaim | StripeCheckoutOpening> {
  const rejected = existing.creation_outcome_class === "DEFINITE_FAILURE";
  // Stripe refuses a key it has seen with other parameters. After a clear rejection the
  // next attempt has a key of its own.
  if (existing.request_fingerprint !== request.fingerprint && !rejected) return { kind: "INDETERMINATE" };

  let budget: Awaited<ReturnType<typeof claimBudget>> | null = null;
  if (existing.status === "FAILED" && rejected) {
    const now = nowIso();
    budget = await claimBudget(context, existing.request_id, now);
    if (budget.kind === "LIMITED") return { kind: "LIMITED", scope: budget.scope, now };
    if (budget.kind === "DUPLICATE" && budget.id !== existing.provider_creation_claim_id) {
      return { kind: "IN_PROGRESS" };
    }
  }
  const reclaimed = await context.repo.reclaimStripeCheckoutCreation({
    id: existing.id,
    requestFingerprint: request.fingerprint,
    now: nowIso(),
    definiteFailureAdmission: budget ? {
      admittedProviderCreationClaimId: budget.id,
      expectedProviderCreationClaimId: existing.provider_creation_claim_id,
      expectedIdempotencyGeneration: existing.idempotency_generation
    } : undefined
  });
  if (reclaimed) return { kind: "CLAIMED", checkout: reclaimed, params: request.params };

  if (budget?.kind === "CLAIMED") await releaseLostClaim(context, budget.id);
  const current = await context.repo.getStripeCheckoutById(existing.id);
  return current
    ? standingCheckout(context, configuration, current)
    : { kind: "INDETERMINATE" };
}

/**
 * Asks Stripe for the session of a reservation whose creates were unclear. One that names
 * the reservation and is its gift's is attached at once. None is recorded only when it can
 * be believed: from the account that was asked to create, and ABSENCE_WAIT_MS after the last
 * attempt. Anything else, two sessions included, leaves the reservation as it was.
 *
 * Lookups that could not believe "none" have limits of their own, so that however many there
 * were, one that can is still allowed. Neither kind counts against the reads that give other
 * donors on the same address their open Checkout back.
 */
async function lookUpSession(
  context: StripeCheckoutContext,
  configuration: StripeRuntimeConfiguration,
  checkoutId: string,
  fingerprint: string
): Promise<{ kind: "FOUND" | "ABSENT"; checkout: StripeCheckoutRecord } | { kind: "UNKNOWN" }> {
  const { env, repo } = context;
  const checkout = await repo.getStripeCheckoutById(checkoutId);
  if (!checkout) return { kind: "UNKNOWN" };
  if (checkout.stripe_session_id) return { kind: "FOUND", checkout };

  // The wait must be over before Stripe is asked, not when it answers.
  const absenceIsClear = isSameStripeAccount(checkout.request_fingerprint, fingerprint)
    && Date.now() - Date.parse(checkout.updated_at) >= ABSENCE_WAIT_MS;
  const budget = absenceIsClear ? "stripe-lookup" : "stripe-early-lookup";
  const read = await claimRecoveryRead(context, "STATUS_RECOVERY", `${budget}:${checkout.id}`, budget);
  if (read.kind !== "CLAIMED") return { kind: "UNKNOWN" };
  let session: StripeCheckoutSnapshot | undefined;
  let attached: StripeCheckoutRecord | null = null;
  try {
    const since = Math.floor((Date.parse(checkout.created_at) - CLOCK_MARGIN_MS) / 1000);
    const named = (await createStripeGateway(configuration).listCheckoutSessionsSince(since))
      .filter(({ clientReferenceId, metadata }) => (
        clientReferenceId === checkout.id || metadata.checkout_id === checkout.id
      ));
    if (named.length > 1) throw new Error("Stripe has several Checkout Sessions for one reservation");
    session = named[0];
    if (session) {
      assertReservedSession(session, checkout);
      attached = await attachSession(repo, checkout, session);
    }
    await repo.finalizeStripeProviderRecoveryRead({ id: read.id, outcome: "COMPLETE", now: nowIso() });
  } catch (error) {
    logWorkerError(env, "stripe_checkout_lookup_failed", error);
    await repo.finalizeStripeProviderRecoveryRead({ id: read.id, outcome: "FAILED", now: nowIso() });
    return { kind: "UNKNOWN" };
  }

  if (attached) return { kind: "FOUND", checkout: attached };
  if (session || !absenceIsClear) return { kind: "UNKNOWN" };
  const ruledOut = await repo.ruleOutStripeCheckoutSession(checkout);
  if (ruledOut) return { kind: "ABSENT", checkout: ruledOut };
  const current = await repo.getStripeCheckoutById(checkout.id);
  return current?.stripe_session_id ? { kind: "FOUND", checkout: current } : { kind: "UNKNOWN" };
}

async function createSession(
  { env, repo }: StripeCheckoutContext,
  configuration: StripeRuntimeConfiguration,
  { checkout, params }: CreationClaim
): Promise<StripeCheckoutOpening> {
  const gateway = createStripeGateway(configuration);
  let session: StripeCheckoutSnapshot;
  try {
    session = await gateway.createCheckoutSession(
      params,
      idempotencyKey(checkout.request_id, checkout.idempotency_generation)
    );
    assertCreatedSession(session, checkout);
  } catch (error) {
    await repo.failStripeCheckoutCreation({
      id: checkout.id,
      errorCode: "stripe_checkout_create_failed",
      outcomeClass: isClearRejection(error) ? "DEFINITE_FAILURE" : "AMBIGUOUS",
      now: nowIso()
    });
    logWorkerError(env, "stripe_checkout_create_failed", error);
    return { kind: "CREATION_FAILED" };
  }
  try {
    if (!await attachSession(repo, checkout, session)) return { kind: "CREATION_FAILED" };
  } catch (error) {
    logWorkerError(env, "stripe_checkout_finalize_deferred", error);
  }
  return { kind: "READY", checkout, session, opened: true };
}

/** What a Checkout nobody is creating now allows: its open session, or a refusal. */
async function standingCheckout(
  context: StripeCheckoutContext,
  configuration: StripeRuntimeConfiguration,
  checkout: StripeCheckoutRecord
): Promise<StripeCheckoutOpening> {
  if (checkout.status === "CREATING") {
    return { kind: checkout.creation_attempt_count >= CREATION_ATTEMPT_LIMIT ? "INDETERMINATE" : "IN_PROGRESS" };
  }
  if (
    checkout.status === "FAILED"
    && checkout.creation_outcome_class !== "DEFINITE_FAILURE"
    && !hasTerminalEvent(checkout)
  ) {
    return { kind: "INDETERMINATE" };
  }
  if (checkout.status !== "OPEN" || !checkout.stripe_session_id) return { kind: "UNAVAILABLE" };

  const read = await claimRecoveryRead(context, "OPEN_REPLAY", checkout.request_id);
  if (read.kind !== "CLAIMED") return read;
  try {
    const session = await createStripeGateway(configuration).retrieveCheckoutSession(checkout.stripe_session_id);
    assertEmbeddedSession(session);
    await context.repo.finalizeStripeProviderRecoveryRead({ id: read.id, outcome: "COMPLETE", now: nowIso() });
    return { kind: "READY", checkout, session, opened: false };
  } catch {
    await context.repo.finalizeStripeProviderRecoveryRead({ id: read.id, outcome: "FAILED", now: nowIso() });
    return { kind: "RETRIEVAL_FAILED" };
  }
}

function claimBudget({ repo, clientIp }: StripeCheckoutContext, requestId: string, now: string) {
  return claimProviderCreation(repo, { provider: "STRIPE", stripeRequestId: requestId, clientIp, now });
}

async function releaseLostClaim({ env, repo }: StripeCheckoutContext, claimId: string): Promise<void> {
  try {
    await repo.releaseUnusedProviderCreationClaim(claimId);
    return;
  } catch (error) {
    logWorkerError(env, "stripe_checkout_claim_cleanup_retry", error);
  }

  try {
    await repo.releaseUnusedProviderCreationClaim(claimId);
  } catch (error) {
    // The claim is unattached and expires after the fixed admission window. A
    // later cleanup sweep removes it; never retry in a loop or reach Stripe.
    logWorkerError(env, "stripe_checkout_claim_cleanup_deferred", error);
  }
}

async function claimRecoveryRead(
  { repo, clientIp }: StripeCheckoutContext,
  kind: "OPEN_REPLAY" | "STATUS_RECOVERY",
  identity: string,
  addressBudget = "stripe-recovery"
): Promise<{ kind: "CLAIMED"; id: string } | { kind: StripeRecoveryRefusal }> {
  const now = Date.now();
  const claim = await repo.claimStripeProviderRecoveryRead({
    kind,
    identityHash: await sha256Hex(utf8Bytes(`stripe-recovery:${kind}:${identity}`)),
    ipHash: await sha256Hex(utf8Bytes(`${addressBudget}-ip:${clientIp}`)),
    now: new Date(now).toISOString(),
    cutoff: new Date(now - RECOVERY_WINDOW_MS).toISOString(),
    leaseExpiresAt: new Date(now + RECOVERY_LEASE_MS).toISOString(),
    expiresAt: new Date(now + RECOVERY_WINDOW_MS).toISOString(),
    identityLimit: RECOVERY_IDENTITY_LIMIT,
    ipLimit: RECOVERY_IP_LIMIT
  });
  if (claim.kind === "CLAIMED") return claim;
  return { kind: claim.kind === "IN_PROGRESS" ? "RECOVERY_IN_PROGRESS" : "RECOVERY_LIMITED" };
}

async function creationRequest(
  { env, repo, url }: StripeCheckoutContext,
  configuration: StripeRuntimeConfiguration,
  checkoutId: string,
  gift: StripeCheckoutGift
): Promise<{ fingerprint: string; params: CreationClaim["params"] }> {
  const organizationName = parseBrandingSettings(
    await repo.getSetting(BRANDING_DISPLAY_NAME_SETTING_KEY),
    null,
    null
  ).displayName;
  const params = buildStripeCheckoutSessionParams({
    ...gift,
    checkoutId,
    organizationName,
    appOrigin: resolveAppOrigin(env, url),
    paymentMethodConfigurationId: configuration.paymentMethodConfigurationId,
    integrationIdentifier: await integrationIdentifierForRequest(gift.requestId)
  });
  return { fingerprint: await stripeCheckoutRequestFingerprint(params, configuration), params };
}

function idempotencyKey(requestId: string, generation: number): string {
  return generation === 1
    ? `stripe-checkout:${requestId}`
    : `stripe-checkout:${requestId}:generation:${generation}`;
}

function isClearRejection(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const statusCode = "statusCode" in error ? Number(error.statusCode) : NaN;
  const type = "type" in error ? String(error.type) : "";
  return statusCode >= 400 && statusCode < 500 && statusCode !== 409 && statusCode !== 429
    && new Set(["StripeInvalidRequestError", "StripeAuthenticationError", "StripePermissionError"]).has(type);
}

function hasTerminalEvent(checkout: StripeCheckoutRecord): boolean {
  return checkout.stripe_session_id !== null && checkout.checkout_event_created > 0;
}

/**
 * Whether a repeated request asks for the gift already reserved. The stored fingerprint
 * cannot tell: it also covers the account, the organization's name and other settings, so
 * the same gift gets another one when any of them changes.
 */
function isSameGift(checkout: StripeCheckoutRecord, gift: StripeCheckoutGift, livemode: boolean): boolean {
  return checkout.frequency === gift.frequency
    && checkout.gift_type === gift.giftType
    && checkout.gift_purpose === gift.giftPurpose
    && checkout.amount_cents === gift.amountCents
    && checkout.livemode === (livemode ? 1 : 0);
}

/** The parts of a session that say whose it is, as a snapshot has them or as an event sent them. */
interface SessionIdentity {
  clientReferenceId: unknown;
  metadata: Record<string, unknown> | null;
  mode: unknown;
  amountTotal: unknown;
  currency: unknown;
}

function namedReservation({ clientReferenceId, metadata }: SessionIdentity): string | null {
  return typeof clientReferenceId === "string"
    && RESERVATION_ID.test(clientReferenceId)
    && metadata?.checkout_id === clientReferenceId
    ? clientReferenceId
    : null;
}

/** An unspecified gift type counts as an offering here. Only the callers that create or attach by read refuse it. */
function isReservedGift(session: SessionIdentity, checkout: StripeCheckoutRecord): boolean {
  const monthly = checkout.frequency === "MONTHLY";
  return session.clientReferenceId === checkout.id
    && session.metadata?.checkout_id === checkout.id
    && session.metadata.lane === "eeuu_501c3"
    && session.metadata.frequency === (monthly ? "monthly" : "once")
    && session.metadata.gift_type === (checkout.gift_type === "TITHE" ? "tithe" : "offering")
    && session.mode === (monthly ? "subscription" : "payment")
    && session.amountTotal === checkout.amount_cents
    && session.currency === "usd";
}

function assertCreatedSession(
  session: StripeCheckoutSnapshot,
  checkout: StripeCheckoutRecord
): asserts session is StripeEmbeddedSession {
  assertReservedSession(session, checkout);
  assertEmbeddedSession(session);
}

function assertReservedSession(session: StripeCheckoutSnapshot, checkout: StripeCheckoutRecord): void {
  if (
    checkout.gift_type === "UNSPECIFIED"
    || !isReservedGift(session, checkout)
    || session.livemode !== Boolean(checkout.livemode)
    || !Number.isInteger(session.expiresAt)
    || session.expiresAt <= 0
  ) {
    throw new Error("Stripe Checkout response did not match the reserved donation");
  }
}

function assertEmbeddedSession(session: StripeCheckoutSnapshot): asserts session is StripeEmbeddedSession {
  if (session.url !== null || !session.clientSecret || !session.clientSecret.startsWith(`${session.id}_secret_`)) {
    throw new Error("Stripe Embedded Checkout Session client secret was rejected");
  }
}

function attachSession(
  repo: Repository,
  checkout: StripeCheckoutRecord,
  session: StripeCheckoutSnapshot
): Promise<StripeCheckoutRecord | null> {
  return repo.attachStripeCheckoutSession({
    id: checkout.id,
    stripeSessionId: session.id,
    expiresAt: new Date(session.expiresAt * 1000).toISOString(),
    now: nowIso()
  });
}
