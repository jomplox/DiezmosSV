// Who a CDE's donor is. A DUI (13) or NIT (36) belongs to one person or company for life,
// while an email, a phone or a name can change or be shared by a family, so gifts are grouped
// by that number and only a CDE without one falls back to its email. Every other CAT-022 type
// falls back too: a CDE without a document is issued as type 37, number "SIN-DOCUMENTO", which
// would make strangers one donor.
//
// `donorDocumentKeySql` and `donorDocumentKey` must give the same key for the same CDE.

/** SQL for the key of the CDE whose JSON is in `plainJsonColumn`; NULL without a DUI or NIT. */
export function donorDocumentKeySql(plainJsonColumn: string): string {
  const type = `json_extract(${plainJsonColumn}, '$.receptor.tipoDocumento')`;
  const number = `json_extract(${plainJsonColumn}, '$.receptor.numDocumento')`;
  return `CASE WHEN ${type} IN ('13', '36')
            THEN 'document:' || ${type} || ':' || NULLIF(REPLACE(REPLACE(${number}, '-', ''), ' ', ''), '')
          END`;
}

export function donorDocumentKey(plainJson: string): string | null {
  const receptor = (JSON.parse(plainJson) as { receptor?: { tipoDocumento?: unknown; numDocumento?: unknown } } | null)?.receptor;
  if (receptor?.tipoDocumento !== "13" && receptor?.tipoDocumento !== "36") return null;
  const number = String(receptor.numDocumento ?? "").replace(/[- ]/g, "");
  return number ? `document:${receptor.tipoDocumento}:${number}` : null;
}
