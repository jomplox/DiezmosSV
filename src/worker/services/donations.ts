import {
  MIN_GIFT_CENTS,
  readDonorData,
  readGiftAmount,
  type DonorData,
  type DonorDataProblem
} from "../../shared/donorIntake";
import { formatCents } from "../../shared/money";
import { requireSecret } from "../config";
import type { DonationGiftType, DonationIntentDocumentType, DonationPaymentProvider, DonationIntentRecord, Env } from "../types";
import { addHours, nowIso } from "../utils/dates";
import { base64UrlFromBytes, sha256Hex, utf8Bytes } from "../utils/encoding";
import { newId } from "../utils/ids";
import { Repository } from "../storage/repository";
import { BRANDING_DONOR_LOGO_SETTING_KEY, parseBrandingLogoMeta } from "./branding";
import { N1coApiError, N1coApiService, type N1coCheckoutLink } from "./n1coApi";
import { WompiApiError, WompiApiService } from "./wompiApi";

// Wompi's merchant tope (account config, not an API limit). A larger SV gift goes
// straight to n1co; without n1co it is refused at intake, never left to fail on Wompi.
export const WOMPI_MAX_AMOUNT_CENTS = 100_000; // $1,000.00
const INTENT_VALIDITY_HOURS = 1; // matches the Wompi link vigencia (Task 1).

const GIFT_TYPES: readonly DonationGiftType[] = ["DIEZMO", "OFRENDA"];

function isGiftType(value: unknown): value is DonationGiftType {
  return typeof value === "string" && (GIFT_TYPES as readonly string[]).includes(value);
}

// Public provider-object creation is bounded in one rolling D1 ledger. The
// client ceiling spans both providers; provider and global ceilings bound
// distributed callers before they can create durable or third-party state.
export const PROVIDER_CREATION_WINDOW_MINUTES = 15;
export const PROVIDER_CREATION_CLIENT_LIMIT = 5;
// Capacity ceilings are emergency brakes, not ordinary donor throttles. Keep
// enough headroom for concentrated giving while retaining a bounded distributed
// abuse path before durable/provider work.
export const PROVIDER_CREATION_PROVIDER_LIMIT = 600;
export const PROVIDER_CREATION_GLOBAL_LIMIT = 1000;

// The datos endpoint keeps its existing D1-only per-IP throttle. These aliases
// also preserve the established 15-minute donor-facing retry guidance.
export const INTENT_THROTTLE_WINDOW_MINUTES = PROVIDER_CREATION_WINDOW_MINUTES;
export const INTENT_THROTTLE_LIMIT = PROVIDER_CREATION_CLIENT_LIMIT;

// A validation failure carries a distinct machine code plus a Spanish usted-form
// message; the route serializes it to a 400 body.
export class IntentValidationError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "IntentValidationError";
  }
}

// The full donor-checkout body: amount + gift type + the donor's fiscal data.
export interface ValidatedIntentInput extends DonorData {
  amountCents: number;
  // Diezmo vs Ofrenda. The /donar SV form client-validates this as required and
  // always sends it; the server ACCEPTS absent (null) so legacy callers and the US
  // (Stripe) path — which never sends it — keeps working. Present-but-invalid is
  // rejected (invalid_gift_type).
  giftType: DonationGiftType | null;
  // Receipt label of a campaign gift, resolved by the route (see giftPurpose.ts).
  giftPurpose?: string | null;
}

// A draft intent carries only the amount and (optionally) the gift type — the values
// known when the SV donor ENTERS Paso 2, so the Wompi link can be minted in the
// background before the fiscal data exists. The donor data is attached later via the
// /datos completion endpoint.
export interface ValidatedDraftIntentInput {
  amountCents: number;
  giftType: DonationGiftType | null;
  giftPurpose?: string | null;
}

// Reads the gift amount through the shared intake rules (src/shared/donorIntake.ts).
function parseAmountCents(value: unknown): number {
  const read = readGiftAmount(value);
  if (read.ok) {
    return read.amountCents;
  }
  if (read.problem.reason === "not_a_number" || read.problem.reason === "not_positive") {
    throw new IntentValidationError("invalid_amount", "Ingrese un monto válido en dólares.");
  }
  throw amountRangeError(read.problem.maxCents);
}

function amountRangeError(maxCents: number): IntentValidationError {
  return new IntentValidationError(
    "invalid_amount",
    `El monto debe estar entre ${formatCents(MIN_GIFT_CENTS)} y ${formatCents(maxCents)}.`
  );
}

// Which provider receives a full create: Wompi up to its tope, n1co above it.
export function intentProviderFor(amountCents: number, n1coAvailable: boolean): DonationPaymentProvider {
  if (amountCents <= WOMPI_MAX_AMOUNT_CENTS) {
    return "WOMPI";
  }
  if (!n1coAvailable) {
    throw amountRangeError(WOMPI_MAX_AMOUNT_CENTS);
  }
  return "N1CO";
}

// Diezmo/Ofrenda: absent (null/undefined/"") is allowed and stays null — legacy and
// US paths never send it. Present-but-invalid is rejected so a malformed client cannot
// slip an arbitrary tipo into the payment sheet or the CDE apéndice.
function parseGiftType(value: unknown): DonationGiftType | null {
  if (value == null || value === "") {
    return null;
  }
  if (!isGiftType(value)) {
    throw new IntentValidationError("invalid_gift_type", "Seleccione el tipo de aportación: diezmo u ofrenda.");
  }
  return value;
}

// A draft body (background link mint on Paso 1→2): only amount + optional gift type.
// The donor data is attached later by /datos, so it is neither present nor validated
// here. Amount validation and the gift-type rule are IDENTICAL to the full create.
// A draft always mints a Wompi link, so it stays within Wompi's tope.
export function validateDraftIntentInput(body: Record<string, unknown>): ValidatedDraftIntentInput {
  const amountCents = parseAmountCents(body.amount);
  if (amountCents > WOMPI_MAX_AMOUNT_CENTS) {
    throw amountRangeError(WOMPI_MAX_AMOUNT_CENTS);
  }
  return {
    amountCents,
    giftType: parseGiftType(body.giftType)
  };
}

// Reads just the donor's fiscal data through the shared intake rules. Used verbatim by
// the full create and the /datos completion, so both raise the same codes and messages.
// The wizard has already run the same rules; this is the authority, and it answers with
// the first wrong field.
export function validateDonorData(body: Record<string, unknown>): DonorData {
  const read = readDonorData(body);
  if (!read.ok) {
    const problem = read.problems[0];
    throw new IntentValidationError(problem.code, donorDataProblemMessage(problem));
  }
  return read.data;
}

function donorDataProblemMessage(problem: DonorDataProblem): string {
  switch (problem.code) {
    case "invalid_document_type":
      return "Seleccione un tipo de documento válido: DUI, Empresa, Otro, Pasaporte o Carnet de Residente.";
    case "invalid_dui":
      return "DUI inválido: revise el número y el dígito verificador.";
    case "invalid_nit":
      // Framed for empresas: the /donar select labels this type "Empresa".
      return "Ingrese el NIT de la empresa (14 dígitos).";
    case "invalid_identity_document":
      return `Ingrese su documento (entre ${problem.min} y ${problem.max} caracteres).`;
    case "invalid_document":
      return `Ingrese el documento del donante (máximo ${problem.max} caracteres).`;
    case "invalid_razon_social":
      return `Ingrese la razón social (máximo ${problem.max} caracteres).`;
    case "invalid_phone":
      return `Ingrese un teléfono de ${problem.min} a ${problem.max} caracteres.`;
    case "invalid_departamento":
      return "Seleccione un departamento válido.";
    case "invalid_municipio":
      return "Seleccione un municipio válido para el departamento.";
    case "invalid_distrito":
      return "Seleccione un distrito válido para el departamento.";
    case "invalid_complemento":
      return `La dirección no debe exceder ${problem.max} caracteres.`;
    case "invalid_pais":
      return "Seleccione un país válido.";
    case "invalid_pais_sv":
      return "Si reside en El Salvador, seleccione su departamento, municipio y distrito.";
  }
}

// Full server-side validation of a donor-checkout body: amount + gift type + the
// donor's fiscal data. Every branch throws an IntentValidationError with its own
// code so the route can map it to a 400.
export function validateIntentInput(body: Record<string, unknown>): ValidatedIntentInput {
  return {
    amountCents: parseAmountCents(body.amount),
    giftType: parseGiftType(body.giftType),
    ...validateDonorData(body)
  };
}

// The /datos completion runs the exact same donor-data validation as the full create;
// this alias names it at the route without duplicating the rules.
export const validateDatosInput = validateDonorData;

// The donor-data field names a create body carries. A body with NONE of them (only
// amount + optional gift type) is a DRAFT create (background link mint on Paso 1→2);
// a body with ANY of them is a full create. Absence — not emptiness — is the signal, so
// a client that (wrongly) sends an empty donorDocument still takes the full-create path
// and gets the proper validation error rather than a silent draft.
const DONOR_DATA_KEYS = [
  "donorDocumentType",
  "donorDocument",
  "donorName",
  "donorPhone",
  "departamento",
  "municipio",
  "distrito",
  "complemento",
  "pais"
] as const;

export function isDraftIntentBody(body: Record<string, unknown>): boolean {
  return DONOR_DATA_KEYS.every((key) => body[key] === undefined);
}

export function intentThrottleSinceIso(): string {
  return new Date(Date.now() - INTENT_THROTTLE_WINDOW_MINUTES * 60_000).toISOString();
}

export function intentThrottleExpiresIso(): string {
  return new Date(Date.now() + INTENT_THROTTLE_WINDOW_MINUTES * 60_000).toISOString();
}

/** Asks the shared budget for one more object at a provider, before anything is stored or sent. */
export async function claimProviderCreation(
  repo: Repository,
  creation: {
    provider: "WOMPI" | "STRIPE";
    stripeRequestId: string | null;
    clientIp: string;
    now: string;
  }
): ReturnType<Repository["claimProviderCreationBudget"]> {
  const { provider, stripeRequestId, clientIp, now } = creation;
  const [clientKeyHash, legacyClientKeyHash] = await Promise.all([
    sha256Hex(utf8Bytes(providerCreationRateIdentity(clientIp))),
    sha256Hex(utf8Bytes(clientIp.trim()))
  ]);
  return repo.claimProviderCreationBudget({
    provider,
    clientKeyHash,
    legacyClientKeyHash,
    stripeRequestId,
    now,
    cutoff: intentThrottleSinceIso(),
    expiresAt: intentThrottleExpiresIso(),
    clientLimit: PROVIDER_CREATION_CLIENT_LIMIT,
    providerLimit: PROVIDER_CREATION_PROVIDER_LIMIT,
    globalLimit: PROVIDER_CREATION_GLOBAL_LIMIT
  });
}

// Provider budgets never hash raw header text directly. Canonical IPv4 remains
// host-specific; valid IPv6 is collapsed to a lower-case, zero-padded /64.
// Ambiguous forwarding syntax and malformed values share one unknown bucket.
export function providerCreationRateIdentity(value: string | null): string {
  if (!value) return "unknown";
  const ipv4 = parseCanonicalIpv4(value);
  if (ipv4) return ipv4.join(".");
  const ipv6 = parseIpv6Groups(value);
  if (!ipv6) return "unknown";
  return `${ipv6.slice(0, 4).map((group) => group.toString(16).padStart(4, "0")).join(":")}::/64`;
}

function parseCanonicalIpv4(value: string): number[] | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/u.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    octets.push(octet);
  }
  return octets;
}

function parseIpv6Groups(value: string): number[] | null {
  if (/[\[\],%\s]/u.test(value)) return null;
  let candidate = value.toLowerCase();
  if (!candidate.includes(":")) return null;

  if (candidate.includes(".")) {
    const lastColon = candidate.lastIndexOf(":");
    if (lastColon < 0) return null;
    const ipv4 = parseCanonicalIpv4(candidate.slice(lastColon + 1));
    if (!ipv4) return null;
    candidate = `${candidate.slice(0, lastColon)}:${((ipv4[0] << 8) | ipv4[1]).toString(16)}:${((ipv4[2] << 8) | ipv4[3]).toString(16)}`;
  }

  const compression = candidate.indexOf("::");
  if (compression !== candidate.lastIndexOf("::")) return null;
  const parseSide = (side: string): string[] | null => {
    if (!side) return [];
    const groups = side.split(":");
    return groups.every((group) => /^[0-9a-f]{1,4}$/u.test(group)) ? groups : null;
  };

  let groups: string[];
  if (compression >= 0) {
    const left = parseSide(candidate.slice(0, compression));
    const right = parseSide(candidate.slice(compression + 2));
    if (!left || !right || left.length + right.length >= 8) return null;
    groups = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  } else {
    const exact = parseSide(candidate);
    if (!exact || exact.length !== 8) return null;
    groups = exact;
  }
  return groups.map((group) => Number.parseInt(group, 16));
}

// Header may be absent behind some proxies / in direct tests; collapse that to a
// single shared "unknown" bucket rather than skipping the throttle, so an omitted
// header cannot be used to bypass the per-IP limit.
export function clientIpFrom(request: Request): string {
  const value = request.headers.get("cf-connecting-ip");
  return value === null || value.trim() === "" ? "unknown" : value;
}

export interface CreatedIntent {
  intentId: string;
  // Null for an n1co intent: no Wompi link is minted above Wompi's tope.
  urlEnlace: string | null;
  urlEnlaceLargo: string | null;
  paymentProvider: DonationPaymentProvider;
}

export interface CreatedDraftIntent {
  intentId: string;
  datosToken: string;
}

// Signals that the provider rejected link creation; the route maps this to a 502
// and leaves the intent PENDING (it expires harmlessly on the cron sweep).
export class IntentLinkError extends Error {
  constructor(message: string, options?: ErrorOptions & { provider?: DonationPaymentProvider }) {
    super(message, options);
    this.name = "IntentLinkError";
    this.provider = options?.provider ?? "WOMPI";
  }

  readonly provider: DonationPaymentProvider;
}

// The default document type for a DRAFT intent. donor_document_type stays NOT NULL
// (its CHECK cannot be widened without another table rebuild), so a draft — which has
// no document type yet — stores a placeholder that the /datos completion overwrites
// with the donor's real type. It is never surfaced while donor_document is NULL: the
// correlation guard skips such rows, and the admin panel shows document data from the
// completed CDE, not the draft.
const DRAFT_DOCUMENT_TYPE: DonationIntentDocumentType = "13";

// Mints the single-use Wompi link for a freshly persisted PENDING intent, attaches it
// (→ LINK_CREATED), and audits — recording amount + document TYPE only, never the
// document number. Throws IntentLinkError if Wompi fails, after the PENDING row is
// already persisted so it can expire on the cron sweep. Shared by the full create and
// the background draft create so both mint links identically.
async function mintLinkForIntent(env: Env, repo: Repository, intent: DonationIntentRecord): Promise<CreatedIntent> {
  let link;
  try {
    link = await new WompiApiService(env).createPaymentLink(intent);
  } catch (error) {
    if (error instanceof WompiApiError) {
      throw new IntentLinkError(error.message, { cause: error });
    }
    throw error;
  }

  await repo.attachIntentLink(intent.id, link);
  await repo.createAudit({
    action: "DONATION_INTENT_CREATED",
    entityType: "donation_intent",
    entityId: intent.id,
    summary: `Intención de donación por ${formatCents(intent.amount_cents)} USD`,
    metadata: { amountCents: intent.amount_cents, donorDocumentType: intent.donor_document_type }
  });

  return {
    intentId: intent.id,
    urlEnlace: link.urlEnlace,
    urlEnlaceLargo: link.urlEnlaceLargo,
    paymentProvider: "WOMPI"
  };
}

// Mints an n1co order for the intent. The church's donor logo, when one is uploaded,
// replaces n1co's generic product icon on the hosted page.
export async function createN1coCheckoutLink(env: Env, repo: Repository, intent: DonationIntentRecord): Promise<N1coCheckoutLink> {
  const origin = requireSecret(env, "APP_ORIGIN");
  const logo = parseBrandingLogoMeta(await repo.getSetting(BRANDING_DONOR_LOGO_SETTING_KEY));
  const imageUrl = logo ? new URL(`/api/branding/donor-logo?v=${encodeURIComponent(logo.version)}`, origin).toString() : null;
  return new N1coApiService(env).createCheckoutLink(intent, origin, imageUrl);
}

// Prepares the n1co order behind a fresh Wompi intent, so a donor who chooses n1co
// is not kept waiting on the mint. The order is stored only: the webhook, the
// payment binding and reconciliation all ignore it until the switch makes n1co the
// intent's provider, and it expires with the intent. Throws on failure; the caller
// treats it as best effort and the switch mints on demand instead.
export async function prepareN1coLink(env: Env, repo: Repository, intentId: string): Promise<void> {
  const intent = await repo.getDonationIntent(intentId);
  if (!intent || intent.payment_provider !== "WOMPI" || intent.paid_at != null || intent.n1co_order_id != null) {
    return;
  }
  await repo.prepareIntentN1coLink(intent.id, await createN1coCheckoutLink(env, repo, intent), nowIso());
}

// Above Wompi's tope the intent is born on n1co: its checkout link is minted and
// attached directly, and no Wompi link ever exists for a late payment to reach.
async function mintN1coLinkForIntent(env: Env, repo: Repository, intent: DonationIntentRecord): Promise<CreatedIntent> {
  let link;
  try {
    link = await createN1coCheckoutLink(env, repo, intent);
  } catch (error) {
    if (error instanceof N1coApiError) {
      throw new IntentLinkError(error.message, { cause: error, provider: "N1CO" });
    }
    throw error;
  }

  if (!(await repo.attachIntentN1coLink(intent.id, link, nowIso()))) {
    throw new Error(`Donation intent ${intent.id} could not take its n1co link`);
  }
  await repo.createAudit({
    action: "DONATION_INTENT_CREATED",
    entityType: "donation_intent",
    entityId: intent.id,
    summary: `Intención de donación por ${formatCents(intent.amount_cents)} USD`,
    metadata: {
      amountCents: intent.amount_cents,
      donorDocumentType: intent.donor_document_type,
      paymentProvider: "N1CO",
      n1coOrderId: link.orderId
    }
  });

  return { intentId: intent.id, urlEnlace: null, urlEnlaceLargo: null, paymentProvider: "N1CO" };
}

// Orchestrates one full intent: persist PENDING with the donor's fiscal data, mint the
// link, and return the three link fields (response shape unchanged). This is the
// fallback path for a client without a usable premint draft.
export async function createDonationIntent(
  env: Env,
  repo: Repository,
  input: ValidatedIntentInput,
  clientIp: string,
  providerCreationClaimId: string
): Promise<CreatedIntent> {
  const start = nowIso();
  const intent = await repo.createDonationIntent({
    id: newId("di"),
    amountCents: input.amountCents,
    // Name and email are collected on Wompi's sheet, not the form — except the
    // razón social validated for NIT (36) intents, which rides in donor_name.
    donorName: input.donorName,
    donorDocumentType: input.donorDocumentType,
    donorDocument: input.donorDocument,
    donorEmail: null,
    donorPhone: input.donorPhone,
    direccionDepartamento: input.direccionDepartamento,
    direccionMunicipio: input.direccionMunicipio,
    direccionDistrito: input.direccionDistrito,
    direccionComplemento: input.direccionComplemento,
    donorPais: input.donorPais,
    giftType: input.giftType,
    giftPurpose: input.giftPurpose,
    clientIp,
    expiresAt: addHours(start, INTENT_VALIDITY_HOURS),
    datosTokenHash: null,
    providerCreationClaimId
  });

  return input.amountCents > WOMPI_MAX_AMOUNT_CENTS
    ? mintN1coLinkForIntent(env, repo, intent)
    : mintLinkForIntent(env, repo, intent);
}

// Orchestrates a DRAFT intent: persist PENDING with amount + gift type only (donor
// document + address NULL), then mint the link exactly as the full create does
// (identificadorEnlaceComercio = intent id). The donor's fiscal data is attached later
// via applyIntentDatos with a fast D1-only call, keeping the ~6 s Wompi mint off the
// donor's Paso 2 submit.
export async function createDraftDonationIntent(
  env: Env,
  repo: Repository,
  input: ValidatedDraftIntentInput,
  clientIp: string,
  providerCreationClaimId: string
): Promise<CreatedDraftIntent> {
  const start = nowIso();
  const datosToken = base64UrlFromBytes(crypto.getRandomValues(new Uint8Array(32)));
  const datosTokenHash = await sha256Hex(utf8Bytes(datosToken));
  const intent = await repo.createDonationIntent({
    id: newId("di"),
    amountCents: input.amountCents,
    donorName: null,
    // Placeholder type (see DRAFT_DOCUMENT_TYPE): never surfaced while the document is NULL.
    donorDocumentType: DRAFT_DOCUMENT_TYPE,
    donorDocument: null,
    donorEmail: null,
    donorPhone: null,
    direccionDepartamento: null,
    direccionMunicipio: null,
    direccionDistrito: null,
    direccionComplemento: null,
    donorPais: null,
    giftType: input.giftType,
    giftPurpose: input.giftPurpose,
    clientIp,
    expiresAt: addHours(start, INTENT_VALIDITY_HOURS),
    datosTokenHash,
    providerCreationClaimId
  });

  const created = await mintLinkForIntent(env, repo, intent);
  return { intentId: created.intentId, datosToken };
}

// Signals that /datos either targets an unknown id (404) or failed the generic
// capability/state CAS (409). The generic result avoids distinguishing wrong,
// consumed, paid, expired, completed, and already-populated intents.
export class IntentDatosError extends Error {
  constructor(
    readonly code: "intent_not_found" | "intent_datos_unavailable",
    readonly httpStatus: 404 | 409,
    message: string
  ) {
    super(message);
    this.name = "IntentDatosError";
  }
}

// Attaches the donor's fiscal data to a minted draft (fast D1-only, no Wompi call). It
// NEVER changes amount or gift type — those were locked when the link was minted.
// Only an unpaid, unpopulated LINK_CREATED row with the one-time capability can change.
export async function applyIntentDatos(
  repo: Repository,
  intentId: string,
  datosToken: string,
  data: DonorData
): Promise<CreatedIntent> {
  const datosTokenHash = await sha256Hex(utf8Bytes(datosToken.trim()));
  const completed = await repo.applyIntentDatosWithCapability(intentId, datosTokenHash, data);
  if (!completed) {
    const intent = await repo.getDonationIntent(intentId);
    if (!intent) {
      throw new IntentDatosError("intent_not_found", 404, "No se encontró la intención de donación.");
    }
    throw new IntentDatosError("intent_datos_unavailable", 409, "La intención ya no puede aceptar datos fiscales.");
  }
  await repo.createAudit({
    action: "DONATION_INTENT_DATOS_ATTACHED",
    entityType: "donation_intent",
    entityId: intentId,
    summary: `Datos fiscales adjuntados a la intención ${intentId}`,
    metadata: { donorDocumentType: data.donorDocumentType }
  });
  return {
    intentId: completed.id,
    urlEnlace: completed.urlEnlace,
    urlEnlaceLargo: completed.urlEnlaceLargo,
    paymentProvider: "WOMPI"
  };
}
