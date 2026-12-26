import { CHECKOUT_WINDOW_MS } from "../shared/checkout";
import { CAT012_DEPARTMENTS, CAT020_COUNTRIES } from "../shared/catalogs";
import {
  readDonorData,
  readGiftAmount,
  type DonorDataProblem,
  type DonorDocumentType,
  type GiftLimits
} from "../shared/donorIntake";
import { formatCents } from "../shared/money";

// Public donor-checkout view logic, extracted so the source-contract tests can
// import the pure helpers. The two routes render WITHOUT a session and never
// touch the auth bootstrap flow (see App.tsx path branching).

export const DONAR_INTENT_PATH = "/api/donations/intent";

// While Paso 3 is open, ask for its intent's status every ~5s. Every other gift opened since
// the page loaded and not yet confirmed is asked about too, one of them each time: at most 24
// requests a minute, however many there are. Paso 3 closes with a neutral message after
// DONAR_POLL_TIMEOUT_MS (covers slow MH, deferred transmission while MH is down, and
// abandoned checkouts — never implies failure).
export const DONAR_POLL_INTERVAL_MS = 5_000;
// Matches the window the Worker sets on the Wompi link, so the page never gives up
// while Wompi still has the donor mid-challenge. See src/shared/checkout.ts.
export const DONAR_POLL_TIMEOUT_MS = CHECKOUT_WINDOW_MS;
// Once the donor has left Paso 3 or it has closed, a tab of Wompi's or n1co's may still be
// open. Their links last an hour, so the page asks for that long, once more, and then stops.
export const DONAR_LATE_POLL_TIMEOUT_MS = 60 * 60_000;
// Wompi posts { message: "close" } at the 3DS HAND-OFF, not at payment, so that signal
// alone must never put "Verificando su entrega…" on screen: the donor is still inside
// the bank challenge, and a spinner claiming to verify an entrega they have not made
// reads as a hung page. Wompi's own iframe narrates the challenge and then its success
// screen; hold our notice back for four poll cycles, by which point a donor who
// finished is already on thanks and only a genuinely stuck entrega is still waiting.
export const DONAR_VERIFYING_NOTICE_DELAY_MS = 20_000;

export const DONAR_AMOUNT_CHIPS = [50, 150, 250, 500] as const;
// The US door keeps $50 accessible while offering round anchors suitable for a
// one-time or monthly Stripe Embedded Checkout form.
export const DONAR_AMOUNT_CHIPS_US = [50, 100, 250, 500] as const;
const DONAR_MIN_AMOUNT = 1;

// ── Step wizard (one concern per screen, monochrome Gotham skin) ─────────────
//
// The single long form became one concern per screen. SV door: Paso 1 monto,
// Paso 2 datos, Paso 3 entrega (Wompi handoff). US door: Paso 1 monto (Única |
// Mensual), Paso 2 Stripe's hosted Checkout embedded inside the page.
export const DONAR_STEP_COUNT_SV = 3;
export const DONAR_STEP_COUNT_US = 2;
// Wizard chrome. The step indicator is plain "Paso n de m" (Gotham Book, gray).
export const DONAR_CONTINUE_LABEL = "Continuar";
export const DONAR_BACK_LABEL = "← Atrás";
export const DONAR_EDIT_LABEL = "Editar";
// The hero amount input: "$" prefix + giant centered numerals. This IS the
// amount control — the old small "Otro monto" afterthought field is gone.
export const DONAR_HERO_PLACEHOLDER = "0.00";

export function donarStepIndicator(step: number, total: number): string {
  return `Paso ${step} de ${total}`;
}

// Working-step labels (steps ≥2): a small caps-tracked line under the brand
// title that orients the donor without competing with the ceremonial header.
// "Su entrega" — never "pago" — per the donor-facing wording rule.
export const DONAR_STEP_TITLE_DATOS = "Sus datos";
export const DONAR_STEP_TITLE_ENTREGA = "Su entrega";

// The Paso 3 summary figure ("Diezmo · $125.00"). Only rendered after Paso 1
// validated the amount, but degrades to $0.00 rather than NaN just in case.
export function donarAmountDisplay(amount: string): string {
  const parsed = Number.parseFloat(amount.trim());
  return formatCents(Math.round((Number.isFinite(parsed) ? parsed : 0) * 100));
}

// ── US donors → Stripe / connected US nonprofit ────────────────────────────
//
// A US-resident donor gets no Salvadoran CDE. Their one-time or monthly gift is
// recorded on the connected US 501(c)(3) account and completed in our Spanish
// Stripe Embedded Checkout. Dynamic method eligibility remains server/account
// configuration: browser code intentionally sends no method list.
export const STRIPE_CHECKOUT_PATH = "/api/donations/stripe/checkout";
export const STRIPE_PORTAL_PATH = "/api/donations/stripe/portal";
export const STRIPE_PORTAL_LINK_PATH = "/api/donations/stripe/portal/link";
export const STRIPE_RESULT_PATH = "/donar/stripe/resultado";
// Opened from the personal link in each monthly acknowledgment email.
export const STRIPE_MANAGE_PATH = "/donar/stripe/administrar";
export const STRIPE_US_COUNTRY_CODE = "US";
export type StripeGiftType = "TITHE" | "OFFERING";
export const STRIPE_GIFT_TYPE_LABEL = "Tipo de entrega";
export const STRIPE_GIFT_TYPE_TITHE_LABEL = "Diezmo";
export const STRIPE_GIFT_TYPE_OFFERING_LABEL = "Ofrenda";
export const STRIPE_MONTHLY_LABEL = "Frecuencia de la entrega";
export const STRIPE_FREQ_ONCE_LABEL = "Única";
export const STRIPE_FREQ_MONTHLY_LABEL = "Mensual";
export const STRIPE_CANCELED_MESSAGE =
  "Su entrega no se completó. Puede revisar los datos e intentarlo de nuevo cuando desee.";
// The line under Única | Mensual on the U.S. Paso 1, always visible. With Única it
// invites the donor to Mensual; with Mensual it says when the gift is delivered and
// that the donor ends it, so the terms are read before the Stripe form opens.
export function stripeFrequencyNote(input: { monthly: boolean; giftType: StripeGiftType }): string {
  const tithe = input.giftType === "TITHE";
  if (input.monthly) {
    return tithe
      ? "Su diezmo se entregará hoy y cada mes en esta fecha, hasta que usted lo cancele."
      : "Su ofrenda se entregará hoy y cada mes en esta fecha, hasta que usted la cancele.";
  }
  return tithe
    ? `¿Diezma cada mes? Elija ${STRIPE_FREQ_MONTHLY_LABEL} y su diezmo se entregará cada mes, hasta que usted lo cancele.`
    : `¿Desea ofrendar cada mes? Elija ${STRIPE_FREQ_MONTHLY_LABEL} y su ofrenda se entregará cada mes, hasta que usted la cancele.`;
}
export const STRIPE_RESULT_POLL_INTERVAL_MS = 5_000;
export const STRIPE_RESULT_POLL_TIMEOUT_MS = 3 * 60 * 1_000;

// Givebutter is an explicit donor-selected alternative only when the target build
// supplies a complete fund pair. Its campaign slug and fund identifiers are public
// build configuration, never reusable-source deployment literals. Public/local builds
// keep the neutral campaign placeholder but omit the alternative without the pair.
const GIVEBUTTER_CAMPAIGN_FALLBACK = "example-campaign";
const GIVEBUTTER_FUND_ID_PATTERN = /^[1-9][0-9]{0,19}$/;
const GIVEBUTTER_PLACEHOLDER_FUND_IDS = new Set([
  "1",
  "123",
  "1234",
  "12345",
  "123456",
  "1234567",
  "12345678",
  "123456789"
]);
const buildEnv: Record<string, string | undefined> =
  typeof import.meta === "object" && import.meta !== null
    ? ((import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {})
    : {};
export const GIVEBUTTER_CAMPAIGN =
  buildEnv.VITE_GIVEBUTTER_CAMPAIGN?.trim() || GIVEBUTTER_CAMPAIGN_FALLBACK;
export const GIVEBUTTER_EMBED_BASE_URL =
  `https://givebutter.com/embed/c/${GIVEBUTTER_CAMPAIGN}`;
// The campaign page the U.S. organization's name links to. The build supplies it;
// anything but an https address leaves the name as plain text.
export const GIVEBUTTER_ABOUT_URL = (() => {
  const value = buildEnv.VITE_GIVEBUTTER_ABOUT_URL?.trim() ?? "";
  try {
    // The parsed address, because a browser reads "https:host/about" as a page of this site.
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
})();
export const GIVEBUTTER_RENDER_TIMEOUT_MS = 4_000;
export const GIVEBUTTER_LOADING_MESSAGE = "Preparando su formulario seguro con Givebutter…";
// Shown on the U.S. Paso 2 when the amount is above Stripe's maximum.
export const GIVEBUTTER_ONLY_MESSAGE = "Para este monto, complete su entrega con Givebutter, en inglés.";
export const US_PROVIDER_PRECONNECT_ORIGINS = [
  "https://js.stripe.com",
  "https://checkout.stripe.com",
  "https://givebutter.com"
] as const;
export type GivebutterFundIds = Readonly<{ tithe: string; offering: string }>;

function validGivebutterFundId(value: string): boolean {
  return GIVEBUTTER_FUND_ID_PATTERN.test(value) && !GIVEBUTTER_PLACEHOLDER_FUND_IDS.has(value);
}

function validGivebutterFundIds(fundIds: GivebutterFundIds | null): fundIds is GivebutterFundIds {
  return fundIds !== null
    && validGivebutterFundId(fundIds.tithe)
    && validGivebutterFundId(fundIds.offering)
    && fundIds.tithe !== fundIds.offering;
}

const configuredGivebutterFundIds = (() => {
  const tithe = buildEnv.VITE_GIVEBUTTER_TITHE_FUND_ID?.trim() ?? "";
  const offering = buildEnv.VITE_GIVEBUTTER_OFFERING_FUND_ID?.trim() ?? "";
  const fundIds = tithe && offering ? { tithe, offering } : null;
  return validGivebutterFundIds(fundIds) ? fundIds : null;
})();

function givebutterPrefillParams(input: {
  amount: string;
  monthly: boolean;
  giftType: StripeGiftType;
}, fundIds: GivebutterFundIds | null): URLSearchParams | null {
  if (
    !validGivebutterFundIds(fundIds)
    || (input.giftType !== "TITHE" && input.giftType !== "OFFERING")
  ) {
    return null;
  }
  const params = new URLSearchParams();
  const amount = Number.parseFloat(input.amount.trim());
  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }
  params.set("amount", String(amount));
  params.set("frequency", input.monthly ? "monthly" : "once");
  params.set("fund", input.giftType === "TITHE" ? fundIds.tithe : fundIds.offering);
  return params;
}

export function givebutterEmbedUrl(
  input: { amount: string; monthly: boolean; giftType: StripeGiftType },
  fundIds: GivebutterFundIds | null = configuredGivebutterFundIds
): string | null {
  const params = givebutterPrefillParams(input, fundIds);
  if (!params) return null;
  params.set("goalBar", "false");
  return `${GIVEBUTTER_EMBED_BASE_URL}?${params.toString()}`;
}

export function givebutterHostedUrl(
  input: { amount: string; monthly: boolean; giftType: StripeGiftType },
  fundIds: GivebutterFundIds | null = configuredGivebutterFundIds
): string | null {
  const params = givebutterPrefillParams(input, fundIds);
  return params ? `https://givebutter.com/${GIVEBUTTER_CAMPAIGN}?${params.toString()}` : null;
}

export function stripeIntroSegments(organizationName: string | null): {
  processing: string;
  legalOrganizationName: string | null;
  legalOrganizationQualifier: string;
} {
  const name = organizationName?.trim();
  if (!name) {
    return {
      processing: "Procesado en EE. UU. por una organización estadounidense 501c3.",
      legalOrganizationName: null,
      legalOrganizationQualifier: ""
    };
  }
  return {
    processing: "Procesado en EE. UU. por",
    legalOrganizationName: `Friends of ${name}`,
    legalOrganizationQualifier: "(501c3)."
  };
}

export function stripeIntro(organizationName: string | null): string {
  const { processing, legalOrganizationName, legalOrganizationQualifier } =
    stripeIntroSegments(organizationName);
  return [processing, legalOrganizationName, legalOrganizationQualifier]
    .filter(Boolean)
    .join(" ");
}

export function stripeCheckoutBody(input: {
  requestId: string;
  amount: string;
  monthly: boolean;
  giftType: StripeGiftType;
}): { requestId: string; amount: string; frequency: "once" | "monthly"; giftType: "tithe" | "offering" } {
  return {
    requestId: input.requestId,
    amount: input.amount.trim(),
    frequency: input.monthly ? "monthly" : "once",
    giftType: input.giftType === "TITHE" ? "tithe" : "offering"
  };
}

export function stripeSessionPath(sessionId: string): string {
  return `/api/donations/stripe/session/${encodeURIComponent(sessionId)}`;
}

export function isStripeResultPath(pathname: string): boolean {
  return pathname === STRIPE_RESULT_PATH || pathname === `${STRIPE_RESULT_PATH}/`;
}

export function isStripeManagePath(pathname: string): boolean {
  return pathname === STRIPE_MANAGE_PATH || pathname === `${STRIPE_MANAGE_PATH}/`;
}

// The token rides in the fragment, which browsers never send to a server.
export function stripeManageTokenFromHash(hash: string): string | null {
  const value = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash).get("acceso") ?? "";
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}

export function stripeSessionIdFromSearch(search: string): string | null {
  const value = new URLSearchParams(search).get("session_id")?.trim() ?? "";
  return /^cs_(?:test|live)_[A-Za-z0-9_-]{8,200}$/.test(value) ? value : null;
}

export function isStripeHostedUrl(
  raw: string,
  kind: "checkout" | "billing",
  allowTestHost = false
): boolean {
  try {
    const parsed = new URL(raw);
    const productionHost = kind === "checkout" ? "checkout.stripe.com" : "billing.stripe.com";
    const testHost = kind === "checkout" ? "checkout.stripe.test" : "billing.stripe.test";
    return parsed.protocol === "https:"
      && !parsed.username
      && !parsed.password
      && !parsed.port
      && (parsed.hostname === productionHost || (allowTestHost && parsed.hostname === testHost));
  } catch {
    return false;
  }
}

// ── Two-door donation landing ───────────────────────────────────────────────
//
// /donar opens on a chooser: the donor picks where their gift goes before any
// form appears. Card 1 (El Salvador y el mundo) opens the existing SV fiscal
// (Wompi + CDE) form; Card 2 (EE. UU.) opens Stripe Embedded Checkout directly,
// skipping the extranjero mechanics. A "Cambiar opción" link returns here.
export type DonarDoor = "sv" | "eeuu";

export const DONAR_LANDING_HEADING = "Diezmos y Ofrendas";
// Official support contact for both lanes (SV fiscal + EE. UU./Stripe). Rendered
// as a discreet mailto line at the bottom of every donor screen and in email footers.
export const DONAR_SUPPORT_EMAIL = "legacy-contact-1@example.com";
// Residence-based framing: the doors differ by the donor's residence / payment rail /
// tax receipt, NEVER by beneficiary. Both fund the configured church in El Salvador.
export const DONAR_LANDING_SUBTITLE = "Elija según su lugar de residencia.";
// The SV flag is rendered as an inline SVG badge after the church name (flag EMOJI
// are unreliable: Windows renders them as bare letters, other platforms as a blank
// box — the landing showed "El Salvador  ." with an orphaned period).
export const DONAR_LANDING_UNIFIER_LEAD = "Todos los diezmos y ofrendas apoyan la obra de";
export function donarLandingUnifierChurch(organizationName: string | null): string {
  return `${organizationName?.trim() || "esta iglesia"} en El Salvador`;
}
export const DONAR_DOOR_SV_LABEL = "El Salvador y el mundo";
// Per-door descriptor: the real differentiator is the tax receipt, not the destination.
export const DONAR_DOOR_SV_DESC = "Comprobante de donación DTE salvadoreño";
export const DONAR_DOOR_EEUU_LABEL = "EE. UU.";
export const DONAR_DOOR_EEUU_DESC = "Recibo oficial deducible de impuestos (IRS 501c3)";
export const DONAR_CHANGE_DOOR_LABEL = "← Cambiar opción";

// Optional deep-link: /donar?ruta=sv or ?ruta=eeuu preselects a door. Read once
// on mount; the chooser writes it back via history.replaceState so a refresh
// keeps the door. Any other value (or absence) leaves the donor on the chooser.
export const DONAR_ROUTE_PARAM = "ruta";
const DONAR_ROUTE_SV = "sv";
const DONAR_ROUTE_EEUU = "eeuu";

export function doorFromSearch(search: string): DonarDoor | null {
  const value = new URLSearchParams(search).get(DONAR_ROUTE_PARAM);
  if (value === DONAR_ROUTE_SV) {
    return "sv";
  }
  if (value === DONAR_ROUTE_EEUU) {
    return "eeuu";
  }
  return null;
}

// The ?ruta value for a chosen door (null clears it). Used to compose the query
// via history.replaceState without clobbering other donor query parameters.
export function routeParamForDoor(door: DonarDoor | null): string | null {
  if (door === "sv") {
    return DONAR_ROUTE_SV;
  }
  if (door === "eeuu") {
    return DONAR_ROUTE_EEUU;
  }
  return null;
}

// True when the donor is a US resident, i.e. the Stripe path should replace the
// SV fiscal form. Amount is orthogonal (checked separately before mounting).
export function isUsDonation(form: Pick<DonationFormInput, "foreignResident" | "pais">): boolean {
  return form.foreignResident && form.pais === STRIPE_US_COUNTRY_CODE;
}

export const DONAR_THANK_YOU_TITLE = "Dios le bendiga. Su aportación fue recibida.";
// Beside the thanks for the gifts received when the form of another is open below it.
export const donarSeparateEntregaMessage = (received: number): string =>
  `El formulario de abajo es para otra entrega, aparte de ${received === 1 ? "la" : "las"} que ya recibimos.`;
export const DONAR_THANK_YOU_BODY =
  "Recibirá su comprobante de donación por correo electrónico cuando el Ministerio de Hacienda lo confirme.";
export const DONAR_FALLBACK_MESSAGE =
  "Si completó su entrega, recibirá su comprobante de donación por correo electrónico. Puede cerrar esta página.";

// Paso 3 handoff states: spinner copy while the embedded checkout prepares. The quiet
// hosted-page escape hatch remains donor-initiated — never an automatic redirect. Wording rule for every
// donor-facing string: these are diezmos y ofrendas — an ENTREGA, never a "pago"
// (Wompi is still named where it builds trust in the secure card step).
export const DONAR_WIDGET_LOADING_MESSAGE = "Preparando su entrega segura…";
export const DONAR_WIDGET_VERIFYING_MESSAGE = "Verificando su entrega…";

// Preconnect target for the Paso 3 embed: DNS + TLS are warmed only after the donor
// chooses the SV/Wompi path, so chooser-only visits do not contact Wompi.
export const DONAR_WOMPI_CHECKOUT_ORIGIN = "https://pagos.wompi.sv";

// postMessage payload the thank-you page sends to its opener (the /donar view)
// when it detects it is running inside the widget iframe modal.
export const DONAR_COMPLETED_MESSAGE = "diezmos:donation-completed";

// All five CAT-022 receptor document types the /donar form accepts.
export type { DonorDocumentType };

// Diezmo vs Ofrenda, the REQUIRED first field on the SV (Wompi/CDE) form. "" is the
// unselected state (the form client-validates it as required before submitting).
export type DonarGiftType = "DIEZMO" | "OFRENDA";
// Chip labels (monochrome chips, like the monto chips; active inverts to black).
export const DONAR_GIFT_TYPE_LABEL: Record<DonarGiftType, string> = {
  DIEZMO: "Diezmo",
  OFRENDA: "Ofrenda"
};
export const DONAR_GIFT_TYPE_FIELD_LABEL = "Tipo";

// The 00 codes across CAT-008/012/013 are "Otro (Para extranjeros)": a foreign
// donor stores 00/00/00 geography plus their CAT-020 country (donor_pais).
export const DONAR_FOREIGN_GEOGRAPHY_CODE = "00";

// Countries offered on the foreign-residence select. "SV" is excluded: a donor who
// resides in El Salvador must pick their real departamento/municipio/distrito.
export const DONAR_FOREIGN_COUNTRIES = CAT020_COUNTRIES.filter((option) => option.code !== "SV");

// The país select is the full CAT-020 catalog (~240 entries). A "Frecuentes"
// optgroup surfaces the countries where the Salvadoran diaspora actually lives so
// nobody scrolls a government list to find Estados Unidos or Guatemala. The codes
// stay in the full list too — duplicate options are standard in country selects.
const DONAR_FREQUENT_COUNTRY_CODES = ["US", "CA", "ES", "GT", "MX", "HN", "IT", "AU"] as const;
export const DONAR_FREQUENT_COUNTRIES = DONAR_FREQUENT_COUNTRY_CODES.map((code) =>
  DONAR_FOREIGN_COUNTRIES.find((option) => option.code === code)
).filter((option): option is (typeof DONAR_FOREIGN_COUNTRIES)[number] => option !== undefined);
export const DONAR_FREQUENT_COUNTRIES_GROUP_LABEL = "Frecuentes";
export const DONAR_ALL_COUNTRIES_GROUP_LABEL = "Todos los países";

// Domestic departamento choices: the "00 — Otro (Para extranjeros)" pseudo-code is
// reachable only through the extranjero toggle, never as a domestic selection (it
// would trip the server's foreign-path validation without a país).
export const DONAR_DOMESTIC_DEPARTMENTS = CAT012_DEPARTMENTS.filter((option) => option.code !== DONAR_FOREIGN_GEOGRAPHY_CODE);

// Name and email are collected on Wompi's hosted sheet, not on the /donar form, so
// the form input carries documento, teléfono, dirección, and monto — plus the
// razón social (NIT donors only: the comprobante must name the empresa, not the
// cardholder) and the foreign-residence fields.
export interface DonationFormInput {
  amount: string;
  // Diezmo vs Ofrenda: "" until the donor picks a chip. Required on the SV path.
  giftType: DonarGiftType | "";
  donorDocumentType: DonorDocumentType;
  donorDocument: string;
  donorName: string;
  foreignResident: boolean;
  pais: string;
  departamento: string;
  municipio: string;
  distrito: string;
}

export function isDonarPath(pathname: string): boolean {
  return pathname === "/" || pathname === "/donar" || pathname === "/donar/";
}

export function isDonarGraciasPath(pathname: string): boolean {
  return pathname === "/donar/gracias" || pathname === "/donar/gracias/";
}

// The U.S. door's Paso 1 amount rule. It stays apart from the El Salvador rule in
// src/shared/donorIntake.ts: the Stripe lane has its own bounds and its own parsing.
// `maxCents` is Stripe's maximum. The caller leaves it out where Givebutter takes the rest.
export function donationAmountValidationMessage(amount: string, maxCents?: number): string {
  const parsed = Number.parseFloat(amount.trim());
  if (!amount.trim() || !Number.isFinite(parsed) || amount.trim().endsWith(".")) {
    return "Ingrese un monto válido en dólares.";
  }
  if (parsed < DONAR_MIN_AMOUNT) {
    return "El monto mínimo de donación es $1.00.";
  }
  if (maxCents !== undefined && Math.round(parsed * 100) > maxCents) {
    return donationAmountRangeMessage(DONAR_MIN_AMOUNT * 100, maxCents);
  }
  return "";
}

function donationAmountRangeMessage(minCents: number, maxCents: number): string {
  return `El monto debe estar entre ${formatCents(minCents)} y ${formatCents(maxCents)}.`;
}

// The gift limits inside the /api/branding payload. Null when they are absent or
// malformed: Paso 1 then skips the active maximum and the Worker refuses on submit.
export function giftLimitsFrom(data: unknown): GiftLimits | null {
  const limits = (data as { giftLimits?: Partial<GiftLimits> | null } | null)?.giftLimits;
  const svMaxCents = limits?.svMaxCents;
  const stripeMaxCents = limits?.stripeMaxCents;
  return isCents(svMaxCents) && isCents(stripeMaxCents) ? { svMaxCents, stripeMaxCents } : null;
}

function isCents(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) > 0;
}

// ── Per-field validation ────────────────────────────────────────────────────
//
// The wizard shows EVERY invalid field at once, each message under its own
// control (aria-describedby), and clears a field's error the moment the donor
// edits it — no one-error-at-a-time whack-a-mole, no stale messages. The
// single-message validators below reduce these maps in field order, so the
// pre-wizard message contract stays byte-identical.

// Every donor-form control that can carry its own inline error.
export type DonationField =
  | "giftType"
  | "amount"
  | "donorDocument"
  | "donorName"
  | "pais"
  | "departamento"
  | "municipio"
  | "distrito";

export type DonationFieldErrors = Partial<Record<DonationField, string>>;

// Focus-first-invalid order — identical to the legacy first-error-wins order.
export const DONATION_STEP1_FIELD_ORDER: readonly DonationField[] = ["giftType", "amount"];
export const DONATION_STEP2_FIELD_ORDER: readonly DonationField[] = [
  "donorDocument",
  "donorName",
  "pais",
  "departamento",
  "municipio",
  "distrito"
];

export function firstDonationFieldError(
  errors: DonationFieldErrors,
  order: readonly DonationField[]
): DonationField | null {
  for (const field of order) {
    if (errors[field]) {
      return field;
    }
  }
  return null;
}

// Paso 1 (SV door): diezmo/ofrenda choice + amount. The U.S. door uses its own
// Stripe gift type state and donationAmountValidationMessage for its amount.
export function donationStep1FieldErrors(
  input: Pick<DonationFormInput, "giftType" | "amount">,
  maxCents?: number
): DonationFieldErrors {
  const errors: DonationFieldErrors = {};
  // The SV form requires the donor to state whether the gift is a diezmo or an
  // ofrenda before anything else. (The US/Stripe path renders no fiscal form and
  // never reaches this validator.)
  if (input.giftType !== "DIEZMO" && input.giftType !== "OFRENDA") {
    errors.giftType = "Seleccione si es diezmo u ofrenda.";
  }
  const amount = readGiftAmount(input.amount, maxCents);
  if (!amount.ok) {
    const { reason, minCents } = amount.problem;
    errors.amount =
      reason === "not_a_number"
        ? "Ingrese un monto válido en dólares."
        : reason === "above_maximum"
          ? donationAmountRangeMessage(minCents, amount.problem.maxCents)
          : `El monto mínimo de donación es ${formatCents(minCents)}.`;
  }
  return errors;
}

// Paso 2 (SV door): identity + address. Runs the intake rules the Worker runs
// (src/shared/donorIntake.ts) on the very body Paso 2 submits, and words each problem
// for the donor. Ignores the Paso-1 fields entirely. Name and email are NOT validated
// here — the donor enters them on Wompi's hosted sheet (razón social is the one
// exception, for NIT donors).
export function donationStep2FieldErrors(input: DonationFormInput): DonationFieldErrors {
  const errors: DonationFieldErrors = {};
  const read = readDonorData(donationIntentBody(input));
  if (read.ok) {
    return errors;
  }
  for (const problem of read.problems) {
    if (isPaso2Problem(problem)) {
      errors[problem.field] = donorDataProblemMessage(problem);
    }
  }
  return errors;
}

// Paso 2 has no control for these three: the type is a closed select, and Wompi
// collects phone and address.
type Paso2Problem = Exclude<DonorDataProblem, { field: "donorDocumentType" | "donorPhone" | "complemento" }>;

function isPaso2Problem(problem: DonorDataProblem): problem is Paso2Problem {
  return (DONATION_STEP2_FIELD_ORDER as readonly string[]).includes(problem.field);
}

function donorDataProblemMessage(problem: Paso2Problem): string {
  switch (problem.code) {
    case "invalid_dui":
      return "Revise el número de DUI.";
    case "invalid_nit":
      // Donor-facing framing: the select labels 36 as "Empresa", so the copy asks for
      // the empresa's NIT (a natural person's document is the DUI post-reform).
      return "Ingrese el NIT de la empresa (14 dígitos).";
    case "invalid_identity_document":
      return `Ingrese su documento (entre ${problem.min} y ${problem.max} caracteres).`;
    case "invalid_document":
      return problem.empty ? "Ingrese su documento." : `El documento no debe exceder ${problem.max} caracteres.`;
    case "invalid_razon_social":
      return problem.empty ? "Ingrese la razón social." : `La razón social no debe exceder ${problem.max} caracteres.`;
    case "invalid_pais":
      return "Seleccione su país de residencia.";
    case "invalid_pais_sv":
      return "Si reside en El Salvador, seleccione su departamento, municipio y distrito.";
    case "invalid_departamento":
      return "Seleccione un departamento.";
    case "invalid_municipio":
      return "Seleccione un municipio.";
    case "invalid_distrito":
      return "Seleccione un distrito.";
  }
}

// Editing a field must clear its own error — and only errors its edit can affect.
// Changing the document TYPE re-scopes the document/razón rules; toggling the
// extranjero checkbox swaps which geography fields exist. A new departamento
// clears only ITS error even though it resets the dependent municipio/distrito
// values: "Seleccione un municipio." is still true of the reset (empty) child, and
// keeping it visible walks the donor down the cascade instead of resurfacing it on
// the next submit.
const DONATION_FIELD_ERROR_CLEARERS: Record<keyof DonationFormInput, readonly DonationField[]> = {
  amount: ["amount"],
  giftType: ["giftType"],
  donorDocumentType: ["donorDocument", "donorName"],
  donorDocument: ["donorDocument"],
  donorName: ["donorName"],
  foreignResident: ["pais", "departamento", "municipio", "distrito"],
  pais: ["pais"],
  departamento: ["departamento"],
  municipio: ["municipio"],
  distrito: ["distrito"]
};

export function clearDonationFieldErrors(
  errors: DonationFieldErrors,
  changed: readonly (keyof DonationFormInput)[]
): DonationFieldErrors {
  const cleared = changed.flatMap((key) => DONATION_FIELD_ERROR_CLEARERS[key] ?? []);
  if (!cleared.some((field) => errors[field])) {
    return errors;
  }
  const next = { ...errors };
  for (const field of cleared) {
    delete next[field];
  }
  return next;
}

// Legacy single-message validators: first field error in order. Kept because the
// whole-form contract (and its tests) pin the exact message sequence.
export function donationStep1ValidationMessage(input: Pick<DonationFormInput, "giftType" | "amount">): string {
  const errors = donationStep1FieldErrors(input);
  const first = firstDonationFieldError(errors, DONATION_STEP1_FIELD_ORDER);
  return first ? errors[first]! : "";
}

export function donationStep2ValidationMessage(input: DonationFormInput): string {
  const errors = donationStep2FieldErrors(input);
  const first = firstDonationFieldError(errors, DONATION_STEP2_FIELD_ORDER);
  return first ? errors[first]! : "";
}

// The whole-form validator is exactly Paso 1 then Paso 2 — same messages, same
// order as the pre-wizard single-form validator.
export function donationFormValidationMessage(input: DonationFormInput): string {
  return donationStep1ValidationMessage(input) || donationStep2ValidationMessage(input);
}

// Maps the validated form to the POST /api/donations/intent body. The razón
// social travels only for NIT (36) donors; the foreign path replaces the three
// geography codes with 00/00/00 and carries the CAT-020 país.
export function donationIntentBody(form: DonationFormInput): Record<string, unknown> {
  return {
    amount: form.amount.trim(),
    // Diezmo/Ofrenda: sent only when chosen (the SV form always sends it after
    // client validation); omitted otherwise so the server keeps its null default.
    giftType: form.giftType || undefined,
    donorDocumentType: form.donorDocumentType,
    donorDocument: form.donorDocument.trim(),
    donorName: form.donorDocumentType === "36" ? form.donorName.trim() : undefined,
    departamento: form.foreignResident ? DONAR_FOREIGN_GEOGRAPHY_CODE : form.departamento,
    municipio: form.foreignResident ? DONAR_FOREIGN_GEOGRAPHY_CODE : form.municipio,
    distrito: form.foreignResident ? DONAR_FOREIGN_GEOGRAPHY_CODE : form.distrito,
    pais: form.foreignResident ? form.pais : undefined
  };
}

// The gift the form would send, as the Worker reads it: "150" is "150.00", and a DUI or a NIT
// is the same with or without its hyphens. Two forms that send the same gift read the same.
export function giftSentBy(form: DonationFormInput): string {
  const body = donationIntentBody(form);
  return JSON.stringify([readGiftAmount(body.amount), body.giftType, readDonorData(body)]);
}

// The widget consumes urlEnlaceLargo (which already carries a query string), so
// the esWidget flag is appended with `&`.
export function widgetUrlFrom(urlEnlaceLargo: string): string {
  return `${urlEnlaceLargo}&esWidget=1`;
}

export interface GraciasDisplay {
  identificadorEnlaceComercio: string;
  idTransaccion: string;
  monto: string;
}

// Display-only parse of Wompi's redirect query string. NOTHING security-relevant
// depends on these values (the hash parameter is not verified in v1).
export function graciasDisplayFromSearch(search: string): GraciasDisplay {
  const params = new URLSearchParams(search);
  return {
    identificadorEnlaceComercio: params.get("identificadorEnlaceComercio")?.trim() ?? "",
    idTransaccion: params.get("idTransaccion")?.trim() ?? "",
    monto: params.get("monto")?.trim() ?? ""
  };
}
