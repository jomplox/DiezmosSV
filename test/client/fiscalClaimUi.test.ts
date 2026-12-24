import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DocumentTable } from "../../src/client/documentsView";
import type { DteDocument } from "../../src/client/types";

const appSource =
  readFileSync(resolve(import.meta.dirname, "../../src/client/App.tsx"), "utf8") +
  readFileSync(resolve(import.meta.dirname, "../../src/client/documentsView.tsx"), "utf8");
const typesSource = readFileSync(resolve(import.meta.dirname, "../../src/client/types.ts"), "utf8");
const reconciliationRunbook = readFileSync(resolve(import.meta.dirname, "../../docs/fiscal-claim-reconciliation.md"), "utf8");

describe("ambiguous fiscal outcome visibility", () => {
  it("surfaces the durable claim", () => {
    expect(typesSource).toContain("fiscal_operation_claim_id");
    expect(typesSource).toContain("fiscal_operation_claimed_at");
    expect(typesSource).toContain("fiscal_operation_kind");
    expect(typesSource).toContain("fiscal_operation_event_id");
    expect(appSource).toContain("Resultado fiscal pendiente de conciliación");
  });

  it("explains a terminal pre-dispatch correction quarantine without implying MH processed it", () => {
    expect(typesSource).toContain("FiscalReconciliationState");
    expect(appSource).toContain("fiscalReconciliation?: FiscalReconciliationState");
    expect(appSource).toContain("Requiere reconciliación");
    expect(appSource).toContain("fiscalReconciliation.failureMessage");
    expect(appSource).toContain("No use Reintentar DTE; revise y concilie este caso.");
    expect(appSource).toMatch(
      /fiscalReconciliation[\s\S]*?Requiere reconciliación[\s\S]*?no se transmitió a MH/
    );
    expect(appSource).toMatch(
      /fiscalReconciliation \?[\s\S]*?:[\s\S]*?MH pudo haber procesado/
    );
  });

  it("labels and counts correction-owned nonterminal documents in the failures view", () => {
    expect(appSource).toContain("Corrección por conciliar");
    expect(appSource).toMatch(
      /function isCorrectionReconciliationDocument[\s\S]*?fiscal_correction_[\s\S]*?PENDING[\s\S]*?SIGNED[\s\S]*?CONTINGENCY_PENDING/
    );
    expect(appSource).toContain("showCorrectionAttention={view === \"failures\"}");
    expect(appSource).toMatch(
      /onlyFailed\s*\?\s*documents\.length \+ preCdeFailureCount\s*:\s*\(counts\.FAILED/
    );
  });

  it.each([
    ["its dispatch left no result", { fiscal_operation_claim_id: "fiscal_1" }, "Resultado por conciliar"],
    ["the correction of a payment owns it", { fiscal_operation_claim_id: "fiscal_correction_1" }, "Corrección por conciliar"],
    ["the correction of a rejected CDE owns it", { fiscal_operation_claim_id: "fiscal_claim_1" }, "Corrección por conciliar"],
    ["nothing holds it", { fiscal_operation_claim_id: null, fiscal_operation_kind: null }, null]
  ] as const)("says in Fallos why a SIGNED CDE is listed when %s", (_why, claim, label) => {
    const document = {
      id: "doc_1", status: "SIGNED", codigo_generacion: "CODE", amount_cents: 100, created_at: "2026-06-01T12:00:00.000Z",
      fiscal_operation_kind: "TRANSMISSION", ...claim
    } as DteDocument;
    const table = (showCorrectionAttention: boolean) =>
      renderToStaticMarkup(createElement(DocumentTable, { documents: [document], showCorrectionAttention, onSelect: () => undefined }));

    expect(table(true).match(/[^>]* por conciliar/g)).toEqual(label ? [label] : null);
    expect(table(false)).not.toContain("por conciliar");
  });

  it.each([
    ["its invalidation left no result", { fiscal_operation_claim_id: "fiscal_1", fiscal_operation_kind: "INVALIDATION", post_accept_finalized_at: "2026-06-01T12:00:00.000Z" }, "Invalidación por conciliar"],
    ["the claim is of a transmission", { fiscal_operation_claim_id: "fiscal_1", fiscal_operation_kind: "TRANSMISSION", post_accept_finalized_at: "2026-06-01T12:00:00.000Z" }, undefined],
    ["it was never finalized", { post_accept_finalized_at: null }, "Comprobante por completar"],
    ["nothing is left to do", { post_accept_finalized_at: "2026-06-01T12:00:00.000Z" }, undefined]
  ] as const)("says in Fallos why an ACCEPTED CDE is listed when %s", (_why, state, label) => {
    const document = {
      id: "doc_1", status: "ACCEPTED", codigo_generacion: "CODE", amount_cents: 100, created_at: "2026-06-01T12:00:00.000Z", ...state
    } as DteDocument;
    const table = (showCorrectionAttention: boolean) =>
      renderToStaticMarkup(createElement(DocumentTable, { documents: [document], showCorrectionAttention, onSelect: () => undefined }));

    expect(table(true).match(/[^>]* por (conciliar|completar)/)?.[0]).toBe(label);
    expect(table(false)).not.toMatch(/ por (conciliar|completar)/);
  });

  it("documents the three exact reconciliation outcomes and D1-compatible atomic execution", () => {
    expect(reconciliationRunbook).toContain("Outcome 1: still unknown");
    expect(reconciliationRunbook).toContain("Outcome 2: MH confirms NOT_RECEIVED");
    expect(reconciliationRunbook).toContain("Outcome 3: MH confirms a definitive result");
    expect(reconciliationRunbook).toContain("env.DB.batch([...])");
    expect(reconciliationRunbook).toContain("exact claim id");
    expect(reconciliationRunbook).toContain("fiscal_operation_kind = 'INVALIDATION'");
    expect(reconciliationRunbook).toContain("exact `fiscal_operation_event_id`");
    expect(reconciliationRunbook).toContain("event update, document update, and audit insert must each report `changes = 1`");
    expect(reconciliationRunbook).toContain("FISCAL_CLAIM_RELEASED_AFTER_RECONCILIATION");
    expect(reconciliationRunbook).toContain("Never use a latest-event query, partial direct edit, or bulk claim clear");
  });
});
