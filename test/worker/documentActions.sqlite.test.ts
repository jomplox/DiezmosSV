import { beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import type { DteDocumentRecord } from "../../src/worker/types";
import {
  AFTER_WINDOW, DOCUMENT_ACTION_STATES, EXPIRED_STATES, IN_WINDOW, LAST_MOMENT, UNREACHABLE_STATES,
  type Answer, type DocumentActionState
} from "../documentActionStates";
import { makeDocument } from "./fixtures";
import { TEST_RESEND_REQUEST_ID } from "./support/documentDeliveryFixtures";
import { emisorConfig, generatedCertificateXml } from "./support/dteFixtures";
import { env } from "./support/env";
import { migratedDatabase } from "./support/migratedDatabase";
import { insertDocument, insertRow, openSession, storedRow, storedRows } from "./support/rows";
import { sqliteD1 } from "./support/sqliteD1";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";
import { jsonResponse } from "./support/workerFetchHelpers";

installWorkerFetchGlobals();

// What the Worker answers an operator who asks to resend, retry or invalidate a CDE, for every
// state of the CDE. A refusal sends nothing to MH or the donor and leaves the CDE as it was.

const MH = "https://apitest.dtes.mh.gob.sv";
const ACTIONS = ["resend", "retry", "invalidate"] as const;
type Action = (typeof ACTIONS)[number];

const CLAIMED = "fiscal_outcome_pending_reconciliation";
const FINALIZING = {
  error: "document_finalization_pending",
  message: "El comprobante aceptado aún está completando su registro y envío definitivo."
};
const REFUSALS: Record<Action, Partial<Record<Answer, object>>> = {
  resend: {
    document_finalization_pending: FINALIZING,
    [CLAIMED]: {
      error: CLAIMED,
      message: "El resultado fiscal está pendiente de conciliación; no se puede reenviar un comprobante potencialmente incorrecto."
    },
    document_without_seal: {
      error: "document_without_seal",
      message: "Hacienda no ha aceptado este CDE, así que todavía no hay un comprobante que enviar."
    },
    missing_email: { error: "missing_email", message: "Ingrese un correo válido." }
  },
  retry: {
    [CLAIMED]: { error: CLAIMED, message: "MH pudo haber procesado la operación. Concilie el resultado antes de cualquier reintento." },
    document_correction_required: {
      error: "document_correction_required",
      message: "Corrija los datos rechazados antes de crear un nuevo intento fiscal."
    },
    document_not_retryable: { error: "document_not_retryable", message: "Este DTE no tiene fallos pendientes para reintentar." }
  },
  invalidate: {
    [CLAIMED]: { error: CLAIMED, message: "MH pudo haber procesado la operación. Concilie el resultado antes de otra invalidación." },
    document_not_accepted: { error: "document_not_accepted" },
    document_finalization_pending: FINALIZING,
    outside_legal_window: { error: "outside_legal_window", deadline: LAST_MOMENT }
  }
};
const DONE = {
  resend: { ok: true, duplicateSuppressed: false, attemptNo: 1 },
  retry: { ok: true, result: { accepted: true } },
  invalidate: { accepted: true, emailSent: true }
};
const EFFECT = {
  resend: { mhRequests: 0, emails: 1 },
  retry: { mhRequests: 1, emails: 0 },
  invalidate: { mhRequests: 1, emails: 1 }
};

let certificateXml = "";
beforeAll(async () => {
  certificateXml = await generatedCertificateXml("test-password");
});

const everyAction = (states: DocumentActionState[]) =>
  states.flatMap((row) => ACTIONS.map((action) => ({ state: row.state, document: row.document, action, answer: row[action] })));

async function expectAnswer(now: string, { document, action, answer }: ReturnType<typeof everyAction>[number]) {
  const rig = buildRig(now, document);
  const before = rig.document();

  const response = await rig.ask(action);

  if (answer === "allowed") {
    const notified = action !== "invalidate" || document.donor_email !== null;
    expect(response).toMatchObject({ status: 200, body: notified ? DONE[action] : { accepted: true, emailSent: false } });
    expect(rig.effects()).toEqual(notified ? EFFECT[action] : { mhRequests: 1, emails: 0 });
    return;
  }
  expect(response).toEqual({ status: answer === "missing_email" ? 400 : 409, body: REFUSALS[action][answer] });
  expect(rig.effects()).toEqual({ mhRequests: 0, emails: 0 });
  expect(rig.document()).toEqual(before);
  expect(storedRows(rig.database, "email_deliveries")).toEqual([]);
}

describe("an operator's action on a CDE", () => {
  it.each(everyAction([...DOCUMENT_ACTION_STATES, ...UNREACHABLE_STATES]))(
    "$state: $action is $answer", (row) => expectAnswer(IN_WINDOW, row)
  );

  it.each(everyAction(EXPIRED_STATES))(
    "$state, after the window: $action is $answer", (row) => expectAnswer(AFTER_WINDOW, row)
  );

  it("can invalidate until the last moment of the window", async () => {
    const accepted = DOCUMENT_ACTION_STATES.find(({ state }) => state === "accepted")!;
    await expectAnswer(LAST_MOMENT, { ...accepted, action: "invalidate", answer: "allowed" });
  });

  // Only the Worker knows of the correction when it takes the claim, so the panel offers this.
  it("is refused by the claim when a correction of the gift is active", async () => {
    const signed = DOCUMENT_ACTION_STATES.find(({ state }) => state === "signed")!;
    const rig = buildRig(IN_WINDOW, signed.document);
    insertRow(rig.database, "fiscal_corrections", {
      id: "correction_1", request_id: "request_1", request_payload_sha256: "0".repeat(64), attempt_number: 1,
      target_kind: "WOMPI_EVENT", wompi_event_id: "wompi_1", environment: "00", status: "REVIEW_REQUIRED",
      before_receptor_json: "{}", corrected_receptor_json: "{}", changed_fields_json: "[]",
      processing_claim_id: "processing_1", created_by: "user_operator"
    });

    expect(await rig.ask("retry")).toEqual({
      status: 409,
      body: { error: "document_retry_in_progress", message: "Ya hay una operación fiscal en curso para este documento." }
    });
    expect(rig.effects()).toEqual({ mhRequests: 0, emails: 0 });
  });
});

function buildRig(now: string, state: DocumentActionState["document"]) {
  vi.useFakeTimers({ now: new Date(now), toFake: ["Date"] });
  const database = migratedDatabase();
  openSession(database, "OPERATOR");
  insertDocument(database, makeDocument({ signed_jws: "signed.by.issuer", ...state }));

  let mhRequests = 0;
  let emails = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
    if (String(url) === `${MH}/seguridad/auth`) return jsonResponse({ status: "OK", body: { token: "Bearer test" } });
    if (![`${MH}/fesv/recepciondte`, `${MH}/fesv/anulardte`].includes(String(url))) throw new Error(`Unexpected request to ${String(url)}`);
    mhRequests += 1;
    return jsonResponse({ estado: "PROCESADO", codigoMsg: "001", descripcionMsg: "RECIBIDO", selloRecibido: "2026NEWSEAL", observaciones: [] });
  }));
  const runtime = env(sqliteD1(database), {
    MOCK_EXTERNAL_SERVICES: "false",
    EMISOR_CONFIG_JSON: JSON.stringify(emisorConfig()),
    MH_CERT_XML: certificateXml,
    MH_CERT_PASSWORD: "test-password",
    MH_USER_TEST: "10000003520015",
    MH_PASSWORD_TEST: "test-password",
    MH_AUTH_URL_TEST: `${MH}/seguridad/auth`,
    MH_RECEPCION_URL_TEST: `${MH}/fesv/recepciondte`,
    MH_ANULACION_URL_TEST: `${MH}/fesv/anulardte`,
    EMAIL_FROM: "sender@example.org",
    EMAIL: { send: async () => ({ messageId: `message-${(emails += 1)}` }) } as unknown as SendEmail
  });
  const bodies = {
    resend: { resendRequestId: TEST_RESEND_REQUEST_ID },
    retry: {},
    invalidate: { tipoAnulacion: 2, motivoAnulacion: "Prueba" }
  };

  return {
    database,
    ask: async (action: Action) => {
      const response = await worker.fetch(
        new Request(`https://example.org/api/documents/doc_1/${action}`, {
          method: "POST",
          headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
          body: JSON.stringify(bodies[action])
        }),
        runtime
      );
      return { status: response.status, body: await response.json() };
    },
    effects: () => ({ mhRequests, emails }),
    document: () => storedRow<DteDocumentRecord>(database, "dte_documents", "doc_1")
  };
}
