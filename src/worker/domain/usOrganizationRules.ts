import {
  STRIPE_US_LEGAL_NAME_MAX_LENGTH,
  STRIPE_US_MAILING_ADDRESS_LINE_MAX_LENGTH,
  STRIPE_US_SIGNER_NAME_MAX_LENGTH,
  STRIPE_US_SIGNER_TITLE_MAX_LENGTH,
  STRIPE_US_WEBSITE_MAX_LENGTH
} from "../../shared/stripeUsConfiguration";

// Reglas de los datos de la organización de EE. UU. Guardarlos (credentials.ts)
// y usarlos (stripeDonations.ts) pasan por aquí; cada lado traduce la razón a su
// propio código de error y decide qué hacer con un valor ausente.
export type UsOrganizationCheck<Value = string> =
  | { ok: true; value: Value }
  | { ok: false; reason: "missing" | "invalid" };

/**
 * `controlCharacters` conserva la única regla que hoy difiere: guardar los
 * rechaza y usar los acepta, porque rechazar un nombre ya almacenado apagaría
 * las donaciones de EE. UU. en ese despliegue.
 */
export function checkUsLegalName(
  raw: unknown,
  options: { controlCharacters: "accept" | "reject" }
): UsOrganizationCheck {
  return check(raw, (value) =>
    value.length <= STRIPE_US_LEGAL_NAME_MAX_LENGTH
    && (options.controlCharacters === "accept" || !hasControlCharacters(value)));
}

export function checkUsEin(raw: unknown): UsOrganizationCheck {
  // 00-0000000 es el EIN del modo simulado; nunca es uno real.
  return check(raw, (value) => /^\d{2}-\d{7}$/.test(value) && value !== "00-0000000");
}

export function checkUsPhone(raw: unknown): UsOrganizationCheck {
  return check(raw, (value) => value.length >= 7 && value.length <= 40 && !hasControlCharacters(value));
}

export function checkUsWebsite(raw: unknown): UsOrganizationCheck {
  return check(raw, (value) => {
    if (value.length > STRIPE_US_WEBSITE_MAX_LENGTH || hasControlCharacters(value)) return false;
    try {
      const parsed = new URL(value);
      return parsed.protocol === "https:" && !parsed.username && !parsed.password;
    } catch {
      return false;
    }
  });
}

/** Devuelve los renglones de la dirección, sin espacios sobrantes ni renglones vacíos. */
export function checkUsMailingAddress(raw: unknown): UsOrganizationCheck<string[]> {
  const text = check(raw, (value) => value.length <= 600 && !hasControlCharacters(value.replace(/\r?\n/gu, "")));
  if (!text.ok) return text;
  const lines = text.value.split(/\r?\n/gu).map((line) => line.trim()).filter(Boolean);
  return lines.length >= 2 && lines.length <= 4
    && lines.every((line) => line.length <= STRIPE_US_MAILING_ADDRESS_LINE_MAX_LENGTH)
    ? { ok: true, value: lines }
    : { ok: false, reason: "invalid" };
}

export function checkUsSignerName(raw: unknown): UsOrganizationCheck {
  return check(raw, (value) => value.length <= STRIPE_US_SIGNER_NAME_MAX_LENGTH && !hasControlCharacters(value));
}

export function checkUsSignerTitle(raw: unknown): UsOrganizationCheck {
  return check(raw, (value) => value.length <= STRIPE_US_SIGNER_TITLE_MAX_LENGTH && !hasControlCharacters(value));
}

function check(raw: unknown, isValid: (value: string) => boolean): UsOrganizationCheck {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return { ok: false, reason: "missing" };
  return isValid(value) ? { ok: true, value } : { ok: false, reason: "invalid" };
}

function hasControlCharacters(value: string): boolean {
  return /[\u0000-\u001f\u007f-\u009f]/u.test(value);
}
