// Who a CDE's donor is. The number of an identity document stays with one person or company,
// while an email, a phone or a name can change or be shared by a family, so gifts are grouped
// by type and number, and only a CDE without a document falls back to its email.
//
// Type 37 (Otro) carries whatever the donor typed, and "SIN-DOCUMENTO" when they typed nothing.
// Text without a digit other than zero names nobody and would make strangers one donor, so it
// is not a document.
//
// `donorDocumentKeySql` and `donorDocumentKey` must give the same key for the same CDE.
// SQLite's UPPER folds ASCII only.

/** SQL for the key of the CDE whose JSON is in `plainJsonColumn`; NULL without a document. */
export function donorDocumentKeySql(plainJsonColumn: string): string {
  const type = `json_extract(${plainJsonColumn}, '$.receptor.tipoDocumento')`;
  const number = `json_extract(${plainJsonColumn}, '$.receptor.numDocumento')`;
  return `CASE WHEN ${type} <> '' AND ${number} GLOB '*[1-9]*'
            THEN 'document:' || ${type} || ':' || UPPER(REPLACE(REPLACE(${number}, '-', ''), ' ', ''))
          END`;
}

export function donorDocumentKey(plainJson: string): string | null {
  const receptor = (JSON.parse(plainJson) as { receptor?: { tipoDocumento?: unknown; numDocumento?: unknown } } | null)?.receptor;
  const type = String(receptor?.tipoDocumento ?? "");
  const number = String(receptor?.numDocumento ?? "");
  if (!type || !/[1-9]/.test(number)) return null;
  return `document:${type}:${number.replace(/[- ]/g, "").replace(/[a-z]/g, (letter) => letter.toUpperCase())}`;
}
