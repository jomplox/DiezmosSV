import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DetailPanel, DocumentTable, Stats } from "../../src/client/documentsView";
import type { DteDocument } from "../../src/client/types";

// Without an address for alerts this sign is all an operator gets, so it must be where they
// look: the row, the count of failures and the CDE's own page.

const invalidated = (review: DteDocument["invalidation_notice_review"]) => ({
  id: "doc_1", status: "INVALIDATED", codigo_generacion: "7CAE0000-0000-4000-8000-0000000000C4",
  numero_control: "DTE-15-M001P004-000000000000009", plain_json: "{}", amount_cents: 2500,
  created_at: "2026-07-01T14:00:00.000Z", accepted_at: "2026-07-01T14:00:00.000Z",
  invalidation_notice_review: review
}) as DteDocument;

const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const panel = (document: DteDocument) => {
  const noop = () => undefined;
  return text(renderToStaticMarkup(createElement(DetailPanel, {
    selected: document, audit: [], busy: "", now: new Date("2026-07-01T15:00:00.000Z"), onAction: noop,
    canCorrect: false, onCorrect: noop, onInvalidateRequest: noop, onDownload: noop, emailEditingId: null,
    emailDraft: "", onStartEmailEdit: noop, onEmailDraftChange: noop, onCancelEmailEdit: noop, onSaveEmail: noop
  })));
};
const row = (document: DteDocument) =>
  text(renderToStaticMarkup(createElement(DocumentTable, { documents: [document], onSelect: () => undefined })));
const failures = (document: DteDocument) =>
  /Fallos y rechazos (\d+)/.exec(text(renderToStaticMarkup(createElement(Stats, { documents: [document] }))))?.[1];

describe("an invalidation notice that waits for a person", () => {
  it.each([
    ["UNKNOWN", "Revise la entrega con el proveedor"],
    ["NOT_DELIVERED", "Avise al donante por otro medio"],
    ["NOT_SENT", "Envíelo una sola vez"]
  ] as const)("shows in the row, the count and the CDE's page when it ended %s", (review, whatToDo) => {
    const document = invalidated(review);

    expect(row(document)).toContain("Aviso por revisar");
    expect(failures(document)).toBe("1");
    expect(panel(document)).toContain("Aviso de invalidación pendiente de revisión");
    expect(panel(document)).toContain(whatToDo);
  });

  it.each([
    [{ receipt_email_status: "FAILED" }, "Correo fallido"],
    [{ receipt_email_status: "FAILED", receipt_email_requires_review: 1 }, "Correo por revisar"]
  ] as Array<[Partial<DteDocument>, string]>)("does not show an old receipt that failed: %o", (receipt, label) => {
    expect(row({ ...invalidated(null), ...receipt })).not.toContain(label);
    expect(row({ ...invalidated(null), ...receipt, status: "ACCEPTED" })).toContain(label);
  });

  it("shows nothing when no notice waits", () => {
    const document = invalidated(null);

    expect(row(document)).not.toContain("Aviso por revisar");
    expect(failures(document)).toBe("0");
    expect(panel(document)).not.toContain("pendiente de revisión");
  });
});
