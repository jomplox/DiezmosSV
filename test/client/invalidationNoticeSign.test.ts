import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DetailPanel, DocumentTable, Stats } from "../../src/client/documentsView";
import type { DteDocument } from "../../src/client/types";
import { makeDocument } from "../worker/fixtures";

// Without an address for alerts this sign is all an operator gets, so it must be where they
// look: the row, the count of failures and the CDE's own page.

const invalidated = (review: DteDocument["invalidation_notice_review"]) => ({
  ...makeDocument({ status: "INVALIDATED" }),
  invalidation_notice_review: review
}) as unknown as DteDocument;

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

  it("shows nothing when no notice waits", () => {
    const document = invalidated(null);

    expect(row(document)).not.toContain("Aviso por revisar");
    expect(failures(document)).toBe("0");
    expect(panel(document)).not.toContain("pendiente de revisión");
  });
});
