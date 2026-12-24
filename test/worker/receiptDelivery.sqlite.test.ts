import { describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import type { DteDocumentRecord } from "../../src/worker/types";
import { makeDocument } from "./fixtures";
import { TEST_RESEND_REQUEST_ID } from "./support/documentDeliveryFixtures";
import { emisorConfig } from "./support/dteFixtures";
import { env } from "./support/env";
import { migratedDatabase } from "./support/migratedDatabase";
import { insertDocument, insertRow, openSession, storedRow, storedRows, updateRow } from "./support/rows";
import { SqliteD1 } from "./support/sqliteD1";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";
import { jsonResponse } from "./support/workerFetchHelpers";

installWorkerFetchGlobals();

// Every way a receipt e-mail can end, for the two things that send one: the Worker itself
// (on acceptance or deferral) and an operator's "reenviar". Both are driven from the Worker's
// entries, so these hold whatever the code between the entry and the provider looks like.

const MH_AUTH_URL = "https://apitest.dtes.mh.gob.sv/seguridad/auth";
const MH_RECEPCION_URL = "https://apitest.dtes.mh.gob.sv/fesv/recepciondte";
const DONOR = "donor@example.org";
const ALERT_RECIPIENT = "alerts@example.org";
const CONTROL = "DTE-15-M001P004-000000000000009";
const FINAL_SUBJECT = `Comprobante de su donación ${CONTROL}`;
const TRANSITORIO_SUBJECT = "Comprobante de su donación (en trámite)";

const MARK_POST_ACCEPT_DISPATCH = "SET post_accept_email_dispatch_started_at";
const MARK_DELIVERY_DISPATCH = /UPDATE email_deliveries\s+SET provider_dispatch_started_at/;
const FINALIZE_DELIVERY = /UPDATE email_deliveries\s+SET status = \?/;
const audit = (action: string) => ({ sql, args }: { sql: string; args: readonly unknown[] }) =>
  sql.includes("INSERT INTO audit_logs") && args.includes(action);

type Caller = "automatic" | "resend";
type Kind = "final" | "transitorio";

/** What each caller writes and answers; the rest of an outcome is the same for both. */
const CALLERS = {
  automatic: {
    actor: { actor_type: "SYSTEM", actor_id: null },
    sentAudit: { action: "EMAIL_SENT", summary: "Comprobante enviado al correo registrado." },
    failedAudit: "EMAIL_FAILED",
    alert: "Fallo al enviar comprobante",
    auditLog: "receipt_delivery_audit_failed",
    request: {},
    failure: (_outcomeClass: string, _failureCode: string) => ({}),
    key: /^dsv-receipt-v1-[a-f0-9]{64}$/
  },
  resend: {
    actor: { actor_type: "USER", actor_id: "user_operator" },
    sentAudit: { action: "EMAIL_RESENT", summary: "Comprobante reenviado al correo registrado." },
    failedAudit: "EMAIL_RESEND_FAILED",
    alert: "Fallo al reenviar comprobante",
    auditLog: "manual_receipt_resend_audit_failed",
    request: { resendRequestId: TEST_RESEND_REQUEST_ID, attemptNo: 1 },
    failure: (outcomeClass: string, failureCode: string) =>
      ({ resendRequestId: TEST_RESEND_REQUEST_ID, attemptNo: 1, outcomeClass, failureCode }),
    key: /^dsv-receipt-resend-v1-[a-f0-9]{64}$/
  }
} as const;

const KINDS = {
  final: { email_type: "dteReceipt", document_status_at_send: "ACCEPTED", subject: FINAL_SUBJECT },
  transitorio: { email_type: "dteReceiptTransitorio", document_status_at_send: "SIGNED", subject: TRANSITORIO_SUBJECT }
} as const;

const EVERY_SEND = (["automatic", "resend"] as const).flatMap((caller) =>
  (["final", "transitorio"] as const).map((kind) => ({ caller, kind }))
);

describe.each(EVERY_SEND)("$caller $kind receipt", ({ caller, kind }) => {
  const by = CALLERS[caller];
  const { subject, ...type } = KINDS[kind];

  it("records the evidence of what the provider accepted", async () => {
    const rig = buildRig(caller, kind);

    const response = await rig.send();

    if (caller === "resend") {
      expect(response).toEqual({ status: 200, body: { ok: true, duplicateSuppressed: false, attemptNo: 1 } });
    }
    const [delivery, ...others] = rig.deliveries();
    expect(others).toEqual([]);
    expect(delivery).toMatchObject({
      ...type,
      to_email: DONOR,
      status: "SENT",
      attempt_no: 1,
      resend_request_id: caller === "resend" ? TEST_RESEND_REQUEST_ID : null,
      idempotency_key: expect.stringMatching(by.key),
      provider_dispatch_started_at: expect.any(String),
      sent_at: expect.any(String),
      finalized_at: expect.any(String),
      outcome_class: null,
      failure_code: null,
      retry_safe: 0,
      template_version: expect.stringMatching(new RegExp(`^${type.email_type}:sha256:[a-f0-9]{64}$`)),
      pdf_renderer_version: expect.any(String),
      pdf_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      dte_json_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      provider_delivery_id: expect.stringMatching(/^sha256:[a-f0-9]{64}$/)
    });
    expect(rig.messages).toEqual([
      expect.objectContaining({ to: DONOR, subject, headers: { "X-Idempotency-Key": delivery.idempotency_key } })
    ]);
    expect(rig.audits()).toEqual([
      {
        ...by.actor,
        ...by.sentAudit,
        metadata: {
          emailType: delivery.email_type,
          documentStatusAtSend: delivery.document_status_at_send,
          templateVersion: delivery.template_version,
          pdfRendererVersion: delivery.pdf_renderer_version,
          pdfSha256: delivery.pdf_sha256,
          dteJsonSha256: delivery.dte_json_sha256,
          providerDeliveryId: delivery.provider_delivery_id,
          ...by.request
        }
      }
    ]);
  });

  it.each([
    ["the provider rejects it", "E_HEADER_NOT_ALLOWED", "E_HEADER_NOT_ALLOWED", "NOT_SENT", 1, "El proveedor rechazó el correo antes de aceptarlo."],
    ["the provider cannot deliver it", "E_DELIVERY_FAILED", "E_DELIVERY_FAILED", "NOT_DELIVERED", 0, "El proveedor confirmó que el correo no pudo entregarse."],
    ["the provider's answer is lost", undefined, "EMAIL_DISPATCH_UNKNOWN", "UNKNOWN", 0, "No se pudo confirmar el resultado del envío con el proveedor."],
    ["it cannot be prepared", "before the provider", "EMAIL_PRE_DISPATCH_FAILED", "NOT_SENT", 1, "El correo no pudo prepararse antes del envío."]
  ])("records and alerts the failure when %s", async (_case, fault, failureCode, outcomeClass, retrySafe, message) => {
    const rig = buildRig(caller, kind);
    const reachesProvider = fault !== "before the provider";
    if (reachesProvider) rig.provider.fail(Object.assign(new Error(`failure for ${DONOR}`), fault ? { code: fault } : {}));
    else rig.d1.failOn(MARK_DELIVERY_DISPATCH);

    const response = await rig.send();

    if (caller === "resend") {
      expect(response).toEqual({
        status: 502,
        body: { error: "email_send_failed", message, outcomeClass, manualReview: retrySafe === 0, attemptNo: 1 }
      });
    }
    const [delivery, ...others] = rig.deliveries();
    expect(others).toEqual([]);
    expect(delivery).toMatchObject({
      ...type,
      to_email: DONOR,
      status: "FAILED",
      provider_response_json: JSON.stringify({ code: failureCode }),
      provider_dispatch_started_at: reachesProvider ? expect.any(String) : null,
      sent_at: null,
      finalized_at: expect.any(String),
      outcome_class: outcomeClass,
      failure_code: failureCode,
      retry_safe: retrySafe
    });
    expect(rig.messages.map(({ to, subject }) => ({ to, subject }))).toEqual([
      ...(reachesProvider ? [{ to: DONOR, subject }] : []),
      { to: ALERT_RECIPIENT, subject: by.alert }
    ]);
    expect(rig.messages.at(-1)?.text).toContain(message);
    expect(rig.audits()).toEqual([
      { ...by.actor, action: by.failedAudit, summary: message, metadata: by.failure(outcomeClass, failureCode) },
      {
        actor_type: "SYSTEM",
        actor_id: null,
        action: "ALERT_SENT:EMAIL_FAILED",
        summary: by.alert,
        metadata: { incidentId: delivery.claim_token, channel: "email" }
      }
    ]);
    if (caller === "automatic" && kind === "final") {
      expect(rig.document().post_accept_finalized_at).toEqual(expect.any(String));
    }
  });

  it("sends nothing once another run owns the delivery", async () => {
    const rig = buildRig(caller, kind);
    rig.d1.pauseBefore(MARK_DELIVERY_DISPATCH, () =>
      updateRow(rig.database, "email_deliveries", rig.deliveries()[0].id, { claim_token: "email_claim_other" }));

    const response = await rig.send();

    if (caller === "resend") expect(response.status).toBe(500);
    expect(rig.messages).toEqual([]);
    expect(rig.audits()).toEqual([]);
    expect(rig.deliveries()).toEqual([
      expect.objectContaining({ status: "PENDING", claim_token: "email_claim_other", provider_dispatch_started_at: null })
    ]);
  });

  it("does not send again when an accepted e-mail could not be recorded", async () => {
    const rig = buildRig(caller, kind);
    rig.d1.failOn(FINALIZE_DELIVERY);

    const response = await rig.send();
    const repeated = await rig.send();

    if (caller === "resend") {
      expect(response.status).toBe(500);
      expect(repeated).toEqual({ status: 409, body: expect.objectContaining({ error: "resend_in_progress", attemptNo: 1 }) });
    }
    expect(rig.messages).toHaveLength(1);
    expect(rig.audits()).toEqual([]);
    expect(rig.deliveries()).toEqual([
      expect.objectContaining({ status: "PENDING", provider_dispatch_started_at: expect.any(String) })
    ]);
  });

  it("still counts as sent when its audit cannot be written", async () => {
    const rig = buildRig(caller, kind);
    rig.d1.failOn(audit(by.sentAudit.action));

    const response = await rig.send();

    if (caller === "resend") expect(response.status).toBe(200);
    expect(rig.deliveries()).toEqual([expect.objectContaining({ status: "SENT" })]);
    expect(rig.messages).toHaveLength(1);
    expect(rig.audits()).toEqual([]);
    expect(rig.loggedEvents()).toEqual([by.auditLog]);
  });

  it("keeps the failure but raises no alert when the failure's audit cannot be written", async () => {
    const rig = buildRig(caller, kind);
    rig.provider.fail(Object.assign(new Error("rejected"), { code: "E_HEADER_NOT_ALLOWED" }));
    rig.d1.failOn(audit(by.failedAudit));

    const response = await rig.send();

    if (caller === "resend") expect(response.status).toBe(500);
    expect(rig.deliveries()).toEqual([expect.objectContaining({ status: "FAILED", outcome_class: "NOT_SENT" })]);
    expect(rig.messages.map(({ to }) => to)).toEqual([DONOR]);
    expect(rig.audits()).toEqual([]);
  });
});

describe("a CDE without a donor e-mail", () => {
  it.each(["final", "transitorio"] as const)("records the skipped automatic %s receipt once", async (kind) => {
    const rig = buildRig("automatic", kind, { donor_email: null });

    await rig.send();
    await rig.send();

    expect(rig.messages).toEqual([]);
    expect(rig.deliveries()).toEqual([]);
    expect(rig.audits()).toEqual([
      { actor_type: "SYSTEM", actor_id: null, action: "EMAIL_SKIPPED", summary: "Documento sin correo del donante", metadata: {} }
    ]);
  });

  it("asks the operator for an address", async () => {
    const rig = buildRig("resend", "final", { donor_email: null });

    expect(await rig.send()).toEqual({ status: 400, body: { error: "missing_email", message: "Ingrese un correo válido." } });
    expect(rig.deliveries()).toEqual([]);
    expect(rig.audits()).toEqual([]);
  });
});

describe("an automatic receipt that another run claimed first", () => {
  const FRESH = new Date().toISOString();
  const STALE = new Date(Date.now() - 16 * 60 * 1000).toISOString();

  it.each([
    ["being prepared by another run", { status: "PENDING", claim_attempted_at: FRESH, provider_dispatch_started_at: null }, 0],
    ["handed to the provider with no answer", { status: "PENDING", claim_attempted_at: STALE, provider_dispatch_started_at: STALE }, 0],
    ["already sent", { status: "SENT", claim_attempted_at: STALE, provider_dispatch_started_at: STALE }, 0],
    ["failed with an unknown result", { status: "FAILED", outcome_class: "UNKNOWN", retry_safe: 0 }, 0],
    ["failed without leaving", { status: "FAILED", outcome_class: "NOT_SENT", retry_safe: 1 }, 1],
    ["left unfinished before the provider", { status: "PENDING", claim_attempted_at: STALE, provider_dispatch_started_at: null }, 1]
  ])("%s", async (_case, existing, expectedMessages) => {
    for (const kind of ["final", "transitorio"] as const) {
      const rig = buildRig("automatic", kind);
      const key = await claimedKey(kind);
      const { subject: _subject, ...type } = KINDS[kind];
      const row = {
        id: "email_existing", document_id: "doc_1", to_email: DONOR, ...type, ...existing,
        idempotency_key: key, claim_token: "email_claim_other", attempt_no: 1
      };
      // Right before the claim: a row there from the start is turned away by an earlier check.
      rig.d1.pauseBefore("INSERT INTO email_deliveries", () => insertRow(rig.database, "email_deliveries", row));

      await rig.send();

      expect(rig.messages).toHaveLength(expectedMessages);
      expect(rig.deliveries()).toEqual([
        expect.objectContaining(expectedMessages ? { id: "email_existing", status: "SENT", attempt_no: 2 } : row)
      ]);
      expect(rig.audits().map(({ action }) => action)).toEqual(expectedMessages ? ["EMAIL_SENT"] : []);
      // The receipt never holds back an accepted CDE.
      if (kind === "final") expect(rig.document().post_accept_finalized_at).toEqual(expect.any(String));
    }
  });
});

describe("a resend that wins no claim", () => {
  const OTHER_REQUEST = "22222222-2222-4222-8222-222222222222";

  it.each([
    [
      "the same request was already sent",
      { resend_request_id: TEST_RESEND_REQUEST_ID, status: "SENT" },
      { status: 200, body: { ok: true, duplicateSuppressed: true, attemptNo: 3 } }
    ],
    [
      "the request went to another address",
      { resend_request_id: TEST_RESEND_REQUEST_ID, status: "SENT", to_email: "other@example.org" },
      { status: 409, body: { error: "resend_request_conflict", message: "Este identificador de reenvío ya pertenece a otra solicitud." } }
    ],
    [
      "another request is still being sent",
      { resend_request_id: OTHER_REQUEST, status: "PENDING", claim_attempted_at: new Date().toISOString() },
      { status: 409, body: { error: "resend_in_progress", message: "Este reenvío ya está en curso.", attemptNo: 3 } }
    ],
    [
      "the last result is unknown",
      { resend_request_id: OTHER_REQUEST, status: "FAILED", outcome_class: "UNKNOWN" },
      {
        status: 409,
        body: {
          error: "resend_requires_review",
          message: "El resultado anterior no permite reenviar automáticamente; requiere revisión manual.",
          outcomeClass: "UNKNOWN",
          attemptNo: 3
        }
      }
    ]
  ])("answers and leaves the row alone when %s", async (_case, existing, expected) => {
    const rig = buildRig("resend", "final");
    const row = {
      id: "email_existing", document_id: "doc_1", to_email: DONOR, email_type: "dteReceipt",
      document_status_at_send: "ACCEPTED", claim_token: "email_claim_other", attempt_no: 3, ...existing
    };
    insertRow(rig.database, "email_deliveries", row);

    expect(await rig.send()).toEqual(expected);
    expect(rig.messages).toEqual([]);
    expect(rig.audits()).toEqual([]);
    expect(rig.deliveries()).toEqual([expect.objectContaining(row)]);
  });
});

describe("an operator's choice of what to resend", () => {
  it("goes to the address typed in, not the CDE's", async () => {
    const rig = buildRig("resend", "final");

    expect((await rig.send({ email: "corrected@example.org" })).status).toBe(200);

    expect(rig.messages.map(({ to }) => to)).toEqual(["corrected@example.org"]);
    expect(rig.deliveries()).toEqual([expect.objectContaining({ to_email: "corrected@example.org", status: "SENT" })]);
  });

  it("may type an address for a CDE that has none, but not an invalid one", async () => {
    const rig = buildRig("resend", "final", { donor_email: null });

    expect(await rig.send({ email: "corrected@" })).toMatchObject({ status: 400, body: { error: "missing_email" } });
    expect((await rig.send({ email: "corrected@example.org" })).status).toBe(200);

    expect(rig.messages.map(({ to }) => to)).toEqual(["corrected@example.org"]);
  });
});

describe("the final receipt of an accepted CDE", () => {
  it.each(["another run took it over", "its ownership could not be read"])("stays unsent and unmarked when %s", async (loss) => {
    const rig = buildRig("automatic", "final");
    if (loss === "another run took it over") {
      rig.d1.pauseBefore(MARK_POST_ACCEPT_DISPATCH, () =>
        updateRow(rig.database, "dte_documents", "doc_1", { post_accept_finalization_claim_id: "finalize_other" }));
    } else {
      rig.d1.failOn(MARK_POST_ACCEPT_DISPATCH);
    }

    await rig.send();

    expect(rig.messages).toEqual([]);
    expect(rig.audits()).toEqual([]);
    // Still claimable: with the dispatch mark, or as FAILED, nobody could send this receipt later.
    expect(rig.deliveries()).toEqual([
      expect.objectContaining({ status: "PENDING", provider_dispatch_started_at: null, finalized_at: null, outcome_class: null })
    ]);
    expect(rig.document()).toMatchObject({
      post_accept_finalized_at: null,
      post_accept_email_dispatch_started_at: null,
      post_accept_finalization_claim_id: loss === "another run took it over" ? "finalize_other" : null
    });
    expect(rig.loggedEvents()).toEqual(["post_accept_finalization_failed"]);
  });

  it("follows the transitorio once MH accepts the deferred CDE", async () => {
    const rig = buildRig("automatic", "transitorio");
    await rig.send();
    rig.mh.up = true;

    await rig.runScheduledJob();
    await rig.runScheduledJob();

    expect(rig.document().status).toBe("ACCEPTED");
    expect(rig.messages.map(({ to, subject }) => ({ to, subject }))).toEqual([
      { to: DONOR, subject: TRANSITORIO_SUBJECT },
      { to: DONOR, subject: FINAL_SUBJECT }
    ]);
    expect(rig.deliveries()).toEqual([
      expect.objectContaining({ email_type: "dteReceiptTransitorio", document_status_at_send: "SIGNED", status: "SENT", attempt_no: 1 }),
      expect.objectContaining({ email_type: "dteReceipt", document_status_at_send: "ACCEPTED", status: "SENT", attempt_no: 2 })
    ]);
    expect(rig.audits().map(({ action }) => action)).toEqual(["EMAIL_SENT", "EMAIL_SENT"]);
  });
});

describe("a resend overtaken by the scheduled job", () => {
  it.each([
    ["just before the e-mail is claimed", "INSERT OR IGNORE INTO email_deliveries"],
    ["as the e-mail is handed to the provider", MARK_DELIVERY_DISPATCH]
  ])("is refused when the job finishes the CDE %s, and then sends the final receipt", async (_moment, statement) => {
    const rig = buildRig("resend", "transitorio");
    rig.mh.up = true;
    rig.d1.pauseBefore(statement, rig.runScheduledJob);

    const refused = await rig.send();

    expect(refused).toEqual({
      status: 409,
      body: {
        error: "receipt_superseded",
        message: "El CDE cambió de estado mientras se preparaba el correo. Presione reenviar otra vez para enviar el comprobante actual."
      }
    });
    expect(rig.document().status).toBe("ACCEPTED");
    expect(rig.messages.map(({ subject }) => subject)).toEqual([FINAL_SUBJECT]);
    // No row and no failure: either would show an accepted CDE as a mail failure.
    expect(rig.deliveries()).toEqual([expect.objectContaining({ email_type: "dteReceipt", status: "SENT", resend_request_id: null })]);
    expect(rig.audits().map(({ action }) => action)).toEqual(["EMAIL_SENT"]);

    // The panel keeps the request's identifier after a refusal, so the operator's next press repeats it.
    expect((await rig.send()).status).toBe(200);
    expect(rig.messages.map(({ subject }) => subject)).toEqual([FINAL_SUBJECT, FINAL_SUBJECT]);
    expect(rig.deliveries()[1]).toMatchObject({ email_type: "dteReceipt", status: "SENT", resend_request_id: TEST_RESEND_REQUEST_ID });
  });

  // Another press is refused too, and once the job is done it would send a second copy.
  it("invites no other press while the job is still sending the final receipt", async () => {
    const rig = buildRig("resend", "transitorio");
    rig.mh.up = true;
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let job!: Promise<unknown>;
    rig.d1.pauseBefore(MARK_DELIVERY_DISPATCH, () => new Promise<void>((sending) => {
      rig.provider.onSend = () => { sending(); return released; };
      job = Promise.resolve(rig.runScheduledJob());
    }));

    const message = "El comprobante aceptado aún está completando su registro y envío definitivo.";
    const refused = await rig.send();
    const again = await rig.send();
    release();
    await job;

    expect(refused).toEqual({ status: 409, body: { error: "receipt_superseded", message } });
    expect(again).toEqual({ status: 409, body: { error: "document_finalization_pending", message } });
    expect(rig.document().post_accept_finalized_at).not.toBeNull();
    expect(rig.messages.map(({ subject }) => subject)).toEqual([FINAL_SUBJECT]);
    expect(rig.deliveries()).toEqual([expect.objectContaining({ email_type: "dteReceipt", status: "SENT" })]);
  });

  it("says the fiscal result is pending when a correction of the CDE is being sent", async () => {
    const rig = buildRig("resend", "transitorio");
    // What a correction leaves on a CDE that MH rejected, while it asks MH again.
    rig.d1.pauseBefore(MARK_DELIVERY_DISPATCH, () => updateRow(rig.database, "dte_documents", "doc_1", {
      transmission_deferred_at: null, fiscal_operation_claim_id: "fiscal_1",
      fiscal_operation_claimed_at: new Date().toISOString(), fiscal_operation_kind: "TRANSMISSION"
    }));

    const message = "El resultado fiscal está pendiente de conciliación; no se puede reenviar un comprobante potencialmente incorrecto.";
    expect(await rig.send()).toEqual({ status: 409, body: { error: "receipt_superseded", message } });
    expect(await rig.send()).toEqual({ status: 409, body: { error: "fiscal_outcome_pending_reconciliation", message } });

    expect(rig.messages).toEqual([]);
    expect(rig.deliveries()).toEqual([]);
  });

  // The final receipt says it carries MH's seal, so only an accepted CDE may invite another press.
  it.each([
    ["MH rejects the CDE", "REJECTED", "MH rechazó el CDE mientras se preparaba el correo. El comprobante no se envió."],
    [
      "the CDE fails",
      "FAILED",
      "El CDE cambió de estado mientras se preparaba el correo. El comprobante no se envió; revise el estado del CDE."
    ]
  ])("sends nothing and invites no other press when %s", async (_case, status, message) => {
    const rig = buildRig("resend", "transitorio");
    rig.mh.up = true;
    rig.mh.rejects = true;
    rig.d1.pauseBefore(MARK_DELIVERY_DISPATCH, () =>
      status === "REJECTED" ? rig.runScheduledJob() : updateRow(rig.database, "dte_documents", "doc_1", { status }));

    expect(await rig.send()).toEqual({ status: 409, body: { error: "receipt_superseded", message } });

    expect(rig.document().status).toBe(status);
    expect(rig.messages.filter(({ to }) => to === DONOR)).toEqual([]);
    expect(rig.deliveries()).toEqual([]);
  });
});

interface Message { to: string; subject: string; text: string; headers?: Record<string, string> }

// A CDE about to have its receipt sent by `caller`: accepted and not yet finalized, or signed
// and about to be deferred (automatic); accepted or already deferred (resend).
function buildRig(caller: Caller, kind: Kind, overrides: Partial<DteDocumentRecord> = {}) {
  const database = migratedDatabase();
  openSession(database, "OPERATOR");
  insertRow(database, "app_settings", { key: "alert_email", value: ALERT_RECIPIENT });
  const signed = { status: "SIGNED", sello_recibido: null, mh_estado: null, accepted_at: null, post_accept_finalized_at: null };
  insertDocument(database, makeDocument({
    wompi_event_id: null,
    signed_jws: "signed-jws",
    donor_email: DONOR,
    plain_json: JSON.stringify({
      identificacion: {
        version: 2, ambiente: "00", codigoGeneracion: "6CAE0000-0000-4000-8000-0000000000C4", numeroControl: CONTROL,
        fecEmi: "2026-06-26", horEmi: "10:00:00", tipoMoneda: "USD"
      },
      emisor: { nombre: "Iglesia Demo", numDocumento: "10000003520015" },
      receptor: { nombre: "Example Person", correo: DONOR, tipoDocumento: "13", numDocumento: "100000001", telefono: "70000001" },
      cuerpoDocumento: [{ cantidad: 1, descripcion: "DONACIÓN", valor: 100 }],
      resumen: { valorTotal: 100, totalLetras: null }
    }),
    ...(kind === "transitorio" ? signed : caller === "automatic" ? { accepted_at: new Date().toISOString(), post_accept_finalized_at: null } : {}),
    ...(kind === "transitorio" && caller === "resend" ? { transmission_deferred_at: new Date().toISOString() } : {}),
    ...overrides
  }));

  const mh = { up: false, rejects: false };
  vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
    if (String(url) === MH_AUTH_URL) {
      return mh.up ? jsonResponse({ status: "OK", body: { token: "Bearer test" } }) : new Response("unavailable", { status: 503 });
    }
    if (String(url) === MH_RECEPCION_URL) {
      if (mh.rejects) return jsonResponse({ estado: "RECHAZADO", codigoMsg: "096", descripcionMsg: "DATO INVALIDO" });
      return jsonResponse({ estado: "PROCESADO", selloRecibido: "2026FACADE0000000000000000000000000000QE", codigoMsg: "001", descripcionMsg: "RECIBIDO" });
    }
    throw new Error(`Unexpected request to ${String(url)}`);
  }));
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

  const messages: Message[] = [];
  let failure: unknown;
  const provider = {
    onSend: undefined as (() => unknown) | undefined,
    fail: (error: unknown) => { failure = error; }
  };
  const d1 = new SqliteD1(database);
  const runtime = env(d1.database, {
    MOCK_EXTERNAL_SERVICES: "false",
    EMISOR_CONFIG_JSON: JSON.stringify(emisorConfig()),
    MH_USER_TEST: "10000003520015",
    MH_PASSWORD_TEST: "test-password",
    MH_AUTH_URL_TEST: MH_AUTH_URL,
    MH_RECEPCION_URL_TEST: MH_RECEPCION_URL,
    EMAIL_FROM: "sender@example.org",
    EMAIL: {
      send: async (message: unknown) => {
        messages.push(message as Message);
        await provider.onSend?.();
        if (failure && (message as Message).to === DONOR) throw failure;
        return { messageId: `provider-message-${messages.length}` };
      }
    } as unknown as SendEmail
  });

  const runScheduledJob = () =>
    worker.scheduled({ cron: "*/15 * * * *", scheduledTime: Date.now() } as ScheduledEvent, runtime);
  const deliverQueueMessage = () =>
    worker.queue(
      {
        queue: "issuance",
        messages: [{ id: "message_1", body: { advancedDocumentId: "doc_1" }, ack: () => undefined, retry: () => undefined }],
        retryAll: () => undefined
      } as unknown as Parameters<typeof worker.queue>[0],
      runtime
    );
  const resend = async (body: { email?: string } = {}) => {
    const response = await worker.fetch(
      new Request("https://example.org/api/documents/doc_1/resend", {
        method: "POST",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ resendRequestId: TEST_RESEND_REQUEST_ID, ...body })
      }),
      runtime
    );
    return { status: response.status, body: await response.json() };
  };

  return {
    database,
    d1,
    mh,
    messages,
    provider,
    runScheduledJob,
    /** Has `caller` send the receipt. The Worker's own entries answer nobody, hence status 0. */
    send: async (body?: { email?: string }): Promise<{ status: number; body: unknown }> => {
      if (caller === "resend") return resend(body);
      await (kind === "final" ? runScheduledJob() : deliverQueueMessage());
      return { status: 0, body: null };
    },
    document: () => storedRow<DteDocumentRecord>(database, "dte_documents", "doc_1"),
    deliveries: () => storedRows(database, "email_deliveries"),
    audits: () =>
      storedRows(database, "audit_logs")
        .filter(({ action, entity_id }) => entity_id === "doc_1" && /EMAIL/.test(action))
        .map(({ actor_type, actor_id, action, summary, metadata_json }) =>
          ({ actor_type, actor_id, action, summary, metadata: JSON.parse(metadata_json) })),
    loggedEvents: () => log.mock.calls.map(([entry]) => (entry as { event: string }).event)
  };
}

/** The identity the Worker gives the automatic receipt of `doc_1`, read from one it sent. */
async function claimedKey(kind: Kind): Promise<string> {
  const rig = buildRig("automatic", kind);
  await rig.send();
  return rig.deliveries()[0].idempotency_key;
}
