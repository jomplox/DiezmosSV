import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DetailPanel, InvalidationConfirmDialog } from "../../src/client/documentsView";
import type { DteDocument, ReceiptEmailDeliveryState } from "../../src/client/types";
import {
  AFTER_WINDOW, DOCUMENT_ACTION_STATES, EXPIRED_STATES, IN_WINDOW, LAST_MOMENT, UNREACHABLE_STATES,
  type Answer, type DocumentActionState
} from "../documentActionStates";

// The panel offers an action exactly when the Worker would take it, and its hint says why not.
// `documentActions.sqlite.test.ts` holds the Worker to the same table.

const CLAIMED = "Requiere conciliación fiscal";
const FINALIZING = "Finalización local en curso";
const HINTS: Record<"resend" | "retry" | "invalidate", Partial<Record<Answer, string>>> = {
  resend: {
    allowed: "Reenviar el comprobante al correo del donante",
    document_finalization_pending: FINALIZING,
    fiscal_outcome_pending_reconciliation: CLAIMED
  },
  retry: {
    allowed: "Reintentar procesamiento",
    document_not_retryable: "Disponible solo para DTE con fallos o contingencia",
    fiscal_outcome_pending_reconciliation: CLAIMED
  },
  // The legal window's own box explains the other two.
  invalidate: { document_finalization_pending: FINALIZING, fiscal_outcome_pending_reconciliation: CLAIMED }
};

const cde = (state: DocumentActionState["document"]) => ({
  id: "doc_1", codigo_generacion: "7CAE5F7E-A590-4573-8EF2-FE48B14796C4", numero_control: "DTE-15-M001P004-000000000000009",
  plain_json: "{}", mh_observaciones_json: "[]", amount_cents: 2500, created_at: "2026-07-01T14:00:00.000Z", ...state
}) as DteDocument;
const noop = () => undefined;
const buttons = (markup: string) =>
  Object.fromEntries([...markup.matchAll(/<button([^>]*)>(.*?)<\/button>/g)].map(([, attributes, content]) => [
    content.replace(/<[^>]+>/g, "").trim(),
    { offered: !/\bdisabled=""/.test(attributes), hint: /title="([^"]*)"/.exec(attributes)?.[1] }
  ]));
const panel = (document: DteDocument, now: string, receiptEmailDelivery: ReceiptEmailDeliveryState | null = null) =>
  buttons(renderToStaticMarkup(createElement(DetailPanel, {
    selected: document, audit: [], receiptEmailDelivery, busy: "", now: new Date(now), onAction: noop,
    canCorrect: true, onCorrect: noop, onInvalidateRequest: noop, onDownload: noop, emailEditingId: null,
    emailDraft: "", onStartEmailEdit: noop, onEmailDraftChange: noop, onCancelEmailEdit: noop, onSaveEmail: noop
  })));
const dialog = (document: DteDocument, now: string) =>
  buttons(renderToStaticMarkup(createElement(InvalidationConfirmDialog, {
    document, busy: false, now: new Date(now), onFormChange: noop, onCancel: noop, onConfirm: noop,
    form: { tipoAnulacion: 2, motivoAnulacion: "Donación registrada con otro nombre", codigoGeneracionR: "" }
  })))["Confirmar invalidación"];

const failedReceipt: ReceiptEmailDeliveryState = {
  status: "FAILED", outcomeClass: "NOT_SENT", failureCode: null, retrySafe: true, requiresReview: false,
  attemptNo: 1, occurredAt: "2026-07-01T15:00:00.000Z"
};
const cases = [
  ...DOCUMENT_ACTION_STATES.map((row) => ({ ...row, when: "in the window", now: IN_WINDOW })),
  ...EXPIRED_STATES.map((row) => ({ ...row, when: "after the window", now: AFTER_WINDOW }))
];

describe("what the panel offers for a CDE", () => {
  it.each(cases)("$state, $when", ({ document, now, resend, retry, invalidate }) => {
    const shown = panel(cde(document), now);
    const button = (action: keyof typeof HINTS, answer: Answer) => ({ offered: answer === "allowed", hint: HINTS[action][answer] });

    expect(shown["Reenviar correo"]).toEqual(button("resend", resend));
    expect(shown["Invalidar"]).toEqual(button("invalidate", invalidate));
    if (document.status === "REJECTED") {
      expect(shown["Reintentar DTE"]).toBeUndefined();
    } else {
      expect(shown["Reintentar DTE"]).toEqual(button("retry", retry));
    }

    // After a failed e-mail the same action is offered inside the warning instead.
    const afterFailure = panel(cde(document), now, failedReceipt);
    expect(afterFailure["Reenviar correo"]).toBeUndefined();
    expect(afterFailure["Reenviar ahora"].offered).toBe(resend === "allowed");
  });

  it.each(UNREACHABLE_STATES)("$state", ({ document, resend, retry, invalidate }) => {
    const shown = panel(cde(document), IN_WINDOW);
    const offered = [shown["Reenviar correo"], shown["Reintentar DTE"], shown["Invalidar"]].map((button) => button.offered);
    expect(offered).toEqual([resend, retry, invalidate].map((answer) => answer === "allowed"));
  });

  it("puts the correction in place of the retry for a rejected CDE", () => {
    const rejected = DOCUMENT_ACTION_STATES.find(({ state }) => state === "rejected")!;
    expect(panel(cde(rejected.document), IN_WINDOW)["Corregir y reintentar"].offered).toBe(true);
  });
});

describe("confirming an invalidation", () => {
  const accepted = DOCUMENT_ACTION_STATES.find(({ state }) => state === "accepted")!.document;

  it("is possible until the last moment of the window", () => {
    expect(dialog(cde(accepted), LAST_MOMENT).offered).toBe(true);
    expect(dialog(cde(accepted), AFTER_WINDOW).offered).toBe(false);
  });

  // Today the open dialog does not notice an operation that started after it was opened.
  it.each([
    ["was claimed", { fiscal_operation_claim_id: "fiscal_1" }],
    ["went back to finalizing", { post_accept_finalized_at: null }]
  ])("is still offered when the CDE %s meanwhile", (_case, change) => {
    expect(dialog(cde({ ...accepted, ...change }), IN_WINDOW).offered).toBe(true);
  });
});
