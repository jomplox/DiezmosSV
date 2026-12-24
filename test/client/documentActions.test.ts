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
    fiscal_outcome_pending_reconciliation: CLAIMED,
    document_without_seal: "Disponible cuando Hacienda acepte el CDE",
    missing_email: "Agregue primero el correo de envío"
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
  id: "doc_1", codigo_generacion: "7CAE0000-0000-4000-8000-0000000000C4", numero_control: "DTE-15-M001P004-000000000000009",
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

    // What is resent for an invalidated CDE is the notice.
    const notice = document.status === "INVALIDATED";
    expect(shown[notice ? "Reenviar correo" : "Reenviar aviso"]).toBeUndefined();
    expect(shown[notice ? "Reenviar aviso" : "Reenviar correo"]).toEqual(
      notice && resend === "allowed"
        ? { offered: true, hint: "Reenviar el aviso de invalidación al correo del donante" }
        : button("resend", resend)
    );
    expect(shown["Invalidar"]).toEqual(button("invalidate", invalidate));
    if (document.status === "REJECTED") {
      expect(shown["Reintentar DTE"]).toBeUndefined();
    } else {
      expect(shown["Reintentar DTE"]).toEqual(button("retry", retry));
    }

    // After a failed e-mail the same action is offered inside the warning instead.
    const afterFailure = panel(cde(document), now, failedReceipt);
    if (notice) {
      expect(afterFailure).toEqual(shown);
      return;
    }
    expect(afterFailure["Reenviar correo"]).toBeUndefined();
    expect(afterFailure["Reenviar ahora"].offered).toBe(resend === "allowed");
  });

  it.each([
    ["NOT_SENT", true],
    ["NOT_DELIVERED", true],
    ["UNKNOWN", false]
  ] as const)("offers the notice again after one that ended %s: %s", (review, offered) => {
    const invalidated = DOCUMENT_ACTION_STATES.find(({ state }) => state === "invalidated")!.document;
    const button = panel({ ...cde(invalidated), invalidation_notice_review: review }, IN_WINDOW)["Reenviar aviso"];
    expect(button.offered).toBe(offered);
    if (!offered) expect(button.hint).toBe("Requiere revisión de soporte");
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

  it.each([
    ["another operation started", { fiscal_operation_claim_id: "fiscal_1" }, CLAIMED],
    ["the CDE is not finalized", { post_accept_finalized_at: null }, FINALIZING]
  ])("is refused with the reason once %s", (_case, change, hint) => {
    expect(dialog(cde({ ...accepted, ...change }), IN_WINDOW)).toEqual({ offered: false, hint });
  });
});
