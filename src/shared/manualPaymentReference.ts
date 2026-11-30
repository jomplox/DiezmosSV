// Payment reference for a quick (manual) CDE: the provider that took the gift plus its
// own transaction id and authorization code. The CDE carries them where a webhook-born
// CDE does (otrosDocumentos, pagos.referencia, apéndice), and production requires all
// three so no comprobante is issued without a verifiable payment behind it.
export const MANUAL_PAYMENT_PROVIDERS = [{ code: "N1CO", label: "n1co" }] as const;

export interface ManualPaymentReference {
  provider: string;
  providerLabel: string;
  reference: string;
  authorization: string;
}

export interface ManualPaymentReferenceFields {
  paymentProvider?: unknown;
  paymentReference?: unknown;
  paymentAuthorization?: unknown;
}

export type ManualPaymentReferenceResult =
  | { ok: true; value: ManualPaymentReference | null }
  | {
      ok: false;
      error: "missing_payment_reference" | "incomplete_payment_reference" | "invalid_payment_reference";
      message: string;
    };

// fe-cd-v2 caps pagos.referencia (the authorization) at 50 characters; the transaction id
// also travels in otrosDocumentos.detalleDocumento (300) and the apéndice (150).
const REFERENCE_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const AUTHORIZATION_PATTERN = /^[A-Za-z0-9-]{1,50}$/;

function trimmedText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function parseManualPaymentReference(
  fields: ManualPaymentReferenceFields,
  options: { required: boolean }
): ManualPaymentReferenceResult {
  const provider = trimmedText(fields.paymentProvider);
  const reference = trimmedText(fields.paymentReference);
  const authorization = trimmedText(fields.paymentAuthorization);
  if (!provider && !reference && !authorization) {
    return options.required
      ? {
          ok: false,
          error: "missing_payment_reference",
          message: "Producción requiere canal, número de referencia y código de autorización del pago"
        }
      : { ok: true, value: null };
  }
  if (!provider || !reference || !authorization) {
    return {
      ok: false,
      error: "incomplete_payment_reference",
      message: "Complete canal, número de referencia y código de autorización del pago"
    };
  }
  const known = MANUAL_PAYMENT_PROVIDERS.find((option) => option.code === provider);
  if (!known) {
    return { ok: false, error: "invalid_payment_reference", message: "Seleccione un canal de pago válido" };
  }
  if (!REFERENCE_PATTERN.test(reference) || !AUTHORIZATION_PATTERN.test(authorization)) {
    return {
      ok: false,
      error: "invalid_payment_reference",
      message: "Use solo letras, números y guiones en la referencia (máx. 64) y en el código de autorización (máx. 50)"
    };
  }
  return { ok: true, value: { provider: known.code, providerLabel: known.label, reference, authorization } };
}
