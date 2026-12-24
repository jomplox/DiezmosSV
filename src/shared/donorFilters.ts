// D1 refuses a LIKE pattern over 50 bytes, and listDonors adds a % at each end.
const DONOR_FILTER_MAX_BYTES = 48;

/** Why the donor list cannot be filtered by this text, or null when it can. */
export function donorFilterLengthError(
  filters: { documentValue: string; name: string; email: string }
): string | null {
  // listDonors drops spaces and hyphens from the document before matching it.
  const patterns = [filters.documentValue.trim().replace(/[- ]/g, ""), filters.name.trim(), filters.email.trim()];
  const encoder = new TextEncoder();
  return patterns.some((value) => encoder.encode(value).byteLength > DONOR_FILTER_MAX_BYTES)
    ? `Los filtros de documento, nombre y correo admiten hasta ${DONOR_FILTER_MAX_BYTES} caracteres. Las letras con tilde y la ñ cuentan como dos.`
    : null;
}
