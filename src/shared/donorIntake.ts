import {
  isCat008DistrictCode,
  isCat012DepartmentCode,
  isCat013MunicipalityCode,
  isCat020CountryCode,
  normalizeCat020CountryCode
} from "./catalogs";
import { formatDui, isValidDui } from "./dui";
import { formatNit, isValidNitFormat } from "./nit";

// The rules a gift through El Salvador must meet at intake, stated once. The /donar
// wizard runs them on the exact body it is about to send and marks the wrong fields;
// the Worker runs them again on the body it received and stays the authority. Problems
// are data: each side writes its own wording from them.
//
// No limit here may exceed what fe-cd-v2 accepts. An oversize value would pass intake,
// take the donor's gift, and only then fail when the CDE is built.
const MIN_IDENTITY_DOCUMENT = 5; // pasaporte (03) / carnet de residente (02)
const MAX_DOCUMENT = 20; // receptor.numDocumento
const MAX_RAZON_SOCIAL = 200; // receptor.nombre allows 250
const MIN_PHONE = 8; // receptor.telefono
const MAX_PHONE = 30;
const MAX_COMPLEMENTO = 200; // receptor.direccion.complemento

export const MIN_GIFT_CENTS = 100; // $1.00
export const MAX_GIFT_CENTS = 2_000_000; // $20,000.00, n1co's merchant limit

// The 00 codes across CAT-008/012/013 are "Otro (Para extranjeros)": the marker
// for the foreign-donor path, which additionally requires a CAT-020 país.
const FOREIGN_GEOGRAPHY_CODE = "00";

const DOCUMENT_TYPES = ["36", "13", "37", "03", "02"] as const;

export type DonorDocumentType = (typeof DOCUMENT_TYPES)[number];

// The donor's fiscal data, trimmed and in canonical form. Name and email are collected on
// Wompi's hosted sheet, so the only name here is an empresa's razón social.
export interface DonorData {
  donorDocumentType: DonorDocumentType;
  donorDocument: string;
  donorName: string | null;
  donorPhone: string | null;
  direccionDepartamento: string;
  direccionMunicipio: string;
  direccionDistrito: string;
  direccionComplemento: string | null;
  donorPais: string | null;
}

// `field` is the name the value travels under in the request body.
export type DonorDataProblem =
  | { field: "donorDocumentType"; code: "invalid_document_type" }
  | { field: "donorDocument"; code: "invalid_dui" | "invalid_nit" }
  | { field: "donorDocument"; code: "invalid_identity_document"; min: number; max: number }
  | { field: "donorDocument"; code: "invalid_document"; empty: boolean; max: number }
  | { field: "donorName"; code: "invalid_razon_social"; empty: boolean; max: number }
  | { field: "donorPhone"; code: "invalid_phone"; min: number; max: number }
  | { field: "departamento"; code: "invalid_departamento" }
  | { field: "municipio"; code: "invalid_municipio" }
  | { field: "distrito"; code: "invalid_distrito" }
  | { field: "complemento"; code: "invalid_complemento"; max: number }
  | { field: "pais"; code: "invalid_pais" | "invalid_pais_sv" };

export type DonorDataReading =
  | { ok: true; data: DonorData }
  // Every wrong field, in the order the Worker answers them. Never empty.
  | { ok: false; problems: DonorDataProblem[] };

// The most the Worker accepts right now through the El Salvador door and through Stripe. It
// states both on GET /api/branding, so the wizard never sends an amount it would refuse.
export interface GiftLimits {
  svMaxCents: number;
  stripeMaxCents: number;
}

export interface GiftAmountProblem {
  reason: "not_a_number" | "not_positive" | "below_minimum" | "above_maximum";
  minCents: number;
  maxCents: number;
}

export type GiftAmountReading = { ok: true; amountCents: number } | { ok: false; problem: GiftAmountProblem };

export function readDonorData(body: Record<string, unknown>): DonorDataReading {
  const problems: DonorDataProblem[] = [];

  const donorDocumentType = DOCUMENT_TYPES.find((type) => type === body.donorDocumentType);
  let donorDocument = text(body.donorDocument);
  if (!donorDocumentType) {
    problems.push({ field: "donorDocumentType", code: "invalid_document_type" });
  } else if (donorDocumentType === "13") {
    if (!isValidDui(donorDocument)) {
      problems.push({ field: "donorDocument", code: "invalid_dui" });
    }
    donorDocument = formatDui(donorDocument); // XXXXXXXX-X
  } else if (donorDocumentType === "36") {
    // Format-only (14 digits): MH validates the NIT server-side, and a homebrew
    // check digit would reject valid NITs (see nit.ts).
    if (!isValidNitFormat(donorDocument)) {
      problems.push({ field: "donorDocument", code: "invalid_nit" });
    }
    donorDocument = formatNit(donorDocument); // XXXX-XXXXXX-XXX-X
  } else if (donorDocumentType === "03" || donorDocumentType === "02") {
    if (donorDocument.length < MIN_IDENTITY_DOCUMENT || donorDocument.length > MAX_DOCUMENT) {
      problems.push({ field: "donorDocument", code: "invalid_identity_document", min: MIN_IDENTITY_DOCUMENT, max: MAX_DOCUMENT });
    }
    donorDocument = donorDocument.toUpperCase();
  } else if (!donorDocument || donorDocument.length > MAX_DOCUMENT) {
    problems.push({ field: "donorDocument", code: "invalid_document", empty: !donorDocument, max: MAX_DOCUMENT });
  }

  // Razón social: required for NIT (36) donors only, because the CDE receptor must carry
  // the empresa's legal name. For every other type it stays null so the webhook
  // cardholder name still wins on the correlated CDE.
  const donorName = donorDocumentType === "36" ? text(body.donorName) : null;
  if (donorName !== null && (!donorName || donorName.length > MAX_RAZON_SOCIAL)) {
    problems.push({ field: "donorName", code: "invalid_razon_social", empty: !donorName, max: MAX_RAZON_SOCIAL });
  }

  const donorPhone = text(body.donorPhone) || null;
  if (donorPhone && (donorPhone.length < MIN_PHONE || donorPhone.length > MAX_PHONE)) {
    problems.push({ field: "donorPhone", code: "invalid_phone", min: MIN_PHONE, max: MAX_PHONE });
  }

  const direccionDepartamento = text(body.departamento);
  if (!isCat012DepartmentCode(direccionDepartamento)) {
    problems.push({ field: "departamento", code: "invalid_departamento" });
  }
  const direccionMunicipio = text(body.municipio);
  if (!isCat013MunicipalityCode(direccionMunicipio, direccionDepartamento)) {
    problems.push({ field: "municipio", code: "invalid_municipio" });
  }
  const direccionDistrito = text(body.distrito);
  if (!isCat008DistrictCode(direccionDistrito, direccionDepartamento)) {
    problems.push({ field: "distrito", code: "invalid_distrito" });
  }

  // Optional: Wompi's hosted sheet forces the donor's address, so /donar stopped asking
  // and a domestic intent normally arrives without one. The CDE resolves it from the
  // webhook instead.
  const direccionComplemento = text(body.complemento) || null;
  if (direccionComplemento && direccionComplemento.length > MAX_COMPLEMENTO) {
    problems.push({ field: "complemento", code: "invalid_complemento", max: MAX_COMPLEMENTO });
  }

  // Foreign path: the 00 departamento requires a real CAT-020 país that is NOT El
  // Salvador, because an SV resident must use their actual departamento, municipio and
  // distrito. Domestic donors carry no país.
  let donorPais: string | null = null;
  if (direccionDepartamento === FOREIGN_GEOGRAPHY_CODE) {
    donorPais = normalizeCat020CountryCode(text(body.pais));
    if (!isCat020CountryCode(donorPais)) {
      problems.push({ field: "pais", code: "invalid_pais" });
    } else if (donorPais === "SV") {
      problems.push({ field: "pais", code: "invalid_pais_sv" });
    }
  }

  if (!donorDocumentType || problems.length > 0) {
    return { ok: false, problems };
  }
  return {
    ok: true,
    data: {
      donorDocumentType,
      donorDocument,
      donorName,
      donorPhone,
      direccionDepartamento,
      direccionMunicipio,
      direccionDistrito,
      direccionComplemento,
      donorPais
    }
  };
}

// Reads dollars (a string like "25.50" or a number) into integer cents. Sub-cent
// precision is rounded to the nearest cent rather than refused. `maxCents` narrows the
// maximum to the one that is active; without it, the most any provider takes applies.
export function readGiftAmount(value: unknown, maxCents: number = MAX_GIFT_CENTS): GiftAmountReading {
  const amount = typeof value === "number" ? value : Number.parseFloat(text(value));
  const amountCents = Math.round(amount * 100);
  const reason = !Number.isFinite(amount)
    ? "not_a_number"
    : amount <= 0
      ? "not_positive"
      : amountCents < MIN_GIFT_CENTS
        ? "below_minimum"
        : amountCents > maxCents
          ? "above_maximum"
          : null;
  return reason
    ? { ok: false, problem: { reason, minCents: MIN_GIFT_CENTS, maxCents } }
    : { ok: true, amountCents };
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
