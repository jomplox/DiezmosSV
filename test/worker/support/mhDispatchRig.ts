import type { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import wompiSample from "../../../examples/wompi-webhook.sample.json";
import { elSalvadorDayKey } from "../../../src/shared/elSalvadorCalendar";
import type { FiscalReceptorCorrection } from "../../../src/shared/fiscalCorrection";
import { buildDirectCdeDocument } from "../../../src/worker/domain/dteBuilder";
import worker from "../../../src/worker/index";
import { buildCorrectedWompiCandidate } from "../../../src/worker/services/fiscalCorrection";
import type { DteDocumentRecord, Env, IssuanceMessage, WompiWebhook } from "../../../src/worker/types";
import { controlSeriesKey } from "../../../src/worker/utils/ids";
import { makeDocument } from "../fixtures";
import { emisorConfig, generatedCertificateXml } from "./dteFixtures";
import { env } from "./env";
import { migratedDatabase } from "./migratedDatabase";
import { insertRow, openSession, setNextSequence, storedRows, updateRow } from "./rows";
import { SqliteD1, type StatementMatch } from "./sqliteD1";
import { wompiEventForReservation } from "./wompiEventFixtures";
import { jsonResponse } from "./workerFetchHelpers";

// One CDE and everything that can send it to MH, each through its real entry: the issuance
// queue (a CDE of the panel, a CDE of a Wompi payment, and both kinds of fiscal correction),
// the scheduled job and the operator's retry. Only MH and the e-mail provider are stood in for.

const MH_TEST = "https://apitest.dtes.mh.gob.sv";
const MH_PRODUCTION = "https://api.dtes.mh.gob.sv";
const MH_AUTH_PATH = "/seguridad/auth";
const MH_RECEPCION_PATH = "/fesv/recepciondte";
const MH_ANULACION_PATH = "/fesv/anulardte";
export const SELLO = "20269A41C96A1C404F2D8CFA1E1FD32DD5BBBGQE";
const CERT_PASSWORD = "cert-password";
const REQUEST_CLAIM = "fiscal_from_request";
const JWS = "header.payload.signature";

export const CALLERS = [
  "queue, panel CDE",
  "queue, Wompi CDE",
  "scheduled job",
  "operator retry",
  "CDE correction",
  "Wompi correction",
  "Wompi correction, no CDE yet"
] as const;
export type Caller = (typeof CALLERS)[number];

/** The statements around a dispatch. */
export const STATEMENTS = {
  claim: "SET status = 'SIGNED', fiscal_operation_claim_id = ?",
  markCorrectionDispatch: "SET mh_dispatch_started_at = ?",
  readToken: "FROM mh_tokens",
  storeToken: "INSERT INTO mh_tokens",
  takeWompiCde: /UPDATE dte_documents\s+SET fiscal_operation_claim_id = \?/,
  complete: /SET status = \?, sello_recibido = \?, mh_estado = \?, mh_observaciones_json = \?, accepted_at = \?/,
  defer: "SET status = 'SIGNED', transmission_deferred_at = ?",
  release: /UPDATE dte_documents\s+SET fiscal_operation_claim_id = NULL, fiscal_operation_claimed_at = NULL/,
  fail: "SET status = 'FAILED', sello_recibido = NULL"
} satisfies Record<string, StatementMatch>;

const signInAccepted = async () => jsonResponse({ status: "OK", body: { token: "Bearer test" } });
const receptionAccepted = async () =>
  jsonResponse({ estado: "PROCESADO", selloRecibido: SELLO, observaciones: [] });
export const receptionRejected = async () =>
  jsonResponse({ estado: "RECHAZADO", selloRecibido: null, observaciones: ["Campo #/receptor/numDocumento inválido"] }, { status: 400 });

let certificate: Promise<string> | undefined;

export type Rig = Awaited<ReturnType<typeof buildRig>>;

/** The CDE as `caller` finds it: unsigned, deferred, failed, or already claimed by a correction. */
export async function buildRig(caller: Caller, changes: Partial<DteDocumentRecord> = {}) {
  const database = migratedDatabase();
  openSession(database, "OPERATOR");
  const d1 = new SqliteD1(database);
  const base = caller.includes("Wompi") ? wompiCde() : panelCde();
  const found: Record<Caller, Partial<DteDocumentRecord>> = {
    "queue, panel CDE": { status: "PENDING" },
    "queue, Wompi CDE": { status: "PENDING" },
    "scheduled job": { status: "SIGNED", signed_jws: JWS, transmission_deferred_at: minutesAgo(5) },
    "operator retry": { status: "FAILED", signed_jws: JWS },
    "CDE correction": rejectedAndClaimed(),
    "Wompi correction": { status: "PENDING" },
    "Wompi correction, no CDE yet": {}
  };
  const document = { ...base.document, ...found[caller], ...changes };
  if (caller === "Wompi correction, no CDE yet") {
    insertRow(database, "wompi_events", {
      ...base.event,
      processed_at: null,
      created_document_id: null,
      issuance_status: "RETRY_QUEUED",
      reserved_codigo_generacion: null,
      reserved_numero_control: null,
      control_prefix: null,
      control_sequence: null
    });
  } else {
    if (base.event) insertRow(database, "wompi_events", base.event);
    insertRow(database, "dte_documents", document);
  }
  setNextSequence(database, 10, "00", todaysSeries());
  if (caller === "CDE correction") openCdeCorrection(database);
  if (caller === "Wompi correction, no CDE yet") openWompiCorrection(database, { status: "QUEUED" });
  if (caller === "Wompi correction") openWompiCorrection(database);

  const mh = { signIn: signInAccepted as () => Promise<Response>, reception: receptionAccepted as () => Promise<Response> };
  const transmitted: Array<Record<string, unknown>> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
    const host = runtime.APP_ENV === "production" ? MH_PRODUCTION : MH_TEST;
    if (String(url) === host + MH_AUTH_PATH) return mh.signIn();
    if ([MH_RECEPCION_PATH, MH_ANULACION_PATH].some((path) => String(url) === host + path)) {
      transmitted.push(JSON.parse(String(init?.body)));
      return mh.reception();
    }
    throw new Error(`Unexpected request to ${String(url)}`);
  }));
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

  const runtime = env(d1.database, {
    MOCK_EXTERNAL_SERVICES: "false",
    EMISOR_CONFIG_JSON: JSON.stringify(emisorConfig()),
    MH_CERT_XML: await (certificate ??= generatedCertificateXml(CERT_PASSWORD)),
    MH_CERT_PASSWORD: CERT_PASSWORD,
    MH_USER_TEST: "10000003520015",
    MH_PASSWORD_TEST: "test-password",
    MH_AUTH_URL_TEST: MH_TEST + MH_AUTH_PATH,
    MH_RECEPCION_URL_TEST: MH_TEST + MH_RECEPCION_PATH,
    MH_ANULACION_URL_TEST: MH_TEST + MH_ANULACION_PATH,
    MH_USER_PROD: "10000003520015",
    MH_PASSWORD_PROD: "production-password",
    MH_AUTH_URL_PROD: MH_PRODUCTION + MH_AUTH_PATH,
    MH_RECEPCION_URL_PROD: MH_PRODUCTION + MH_RECEPCION_PATH,
    EMAIL_FROM: "sender@example.org",
    EMAIL: { send: vi.fn(async () => ({ messageId: "provider-message" })) } as unknown as Env["EMAIL"]
  });

  const deliver = async (body: IssuanceMessage) => {
    const calls: string[] = [];
    await worker.queue(
      {
        queue: "issuance",
        messages: [{ id: "message_1", body, ack: () => calls.push("ack"), retry: () => calls.push("retry") }],
        retryAll: () => calls.push("retryAll")
      } as unknown as MessageBatch<IssuanceMessage>,
      runtime
    );
    return calls.join("+");
  };
  const deliverWompiCorrection = () => deliver({
    wompiEventId: "wompi_1",
    fiscalCorrectionId: "correction_1",
    fiscalCorrectionProcessingClaimId: "processing_1",
    issuanceAttemptId: "attempt_1"
  });
  const run: Record<Caller, () => Promise<unknown>> = {
    "queue, panel CDE": () => deliver({ advancedDocumentId: document.id }),
    "queue, Wompi CDE": () => deliver({ wompiEventId: "wompi_1", issuanceAttemptId: "attempt_1" }),
    "scheduled job": () =>
      worker.scheduled({ cron: "*/15 * * * *", scheduledTime: Date.now() } as ScheduledEvent, runtime).then(() => "done"),
    "operator retry": async () => {
      const response = await worker.fetch(
        new Request(`https://example.org/api/documents/${onlyDocument(database).id}/retry`, {
          method: "POST",
          headers: { Authorization: "Bearer test-token" }
        }),
        runtime
      );
      return { status: response.status, ...(await response.json() as object) };
    },
    "CDE correction": () => deliver({
      advancedDocumentId: document.id,
      fiscalCorrectionId: "correction_1",
      fiscalCorrectionProcessingClaimId: "processing_1",
      fiscalClaimId: REQUEST_CLAIM
    }),
    "Wompi correction": deliverWompiCorrection,
    "Wompi correction, no CDE yet": deliverWompiCorrection
  };

  return {
    database,
    d1,
    mh,
    runtime,
    run,
    transmitted,
    invalidate: () => worker.fetch(
      new Request(`https://example.org/api/documents/${onlyDocument(database).id}/invalidate`, {
        method: "POST",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ tipoAnulacion: 2, motivoAnulacion: "Example" })
      }),
      runtime
    ),
    document: () => onlyDocument(database),
    change: (values: Record<string, unknown>) => updateRow(database, "dte_documents", onlyDocument(database).id, values),
    /** The same CDE in the production deployment. */
    moveToProduction: () => {
      const { id, plain_json } = onlyDocument(database);
      const plain = JSON.parse(plain_json);
      plain.identificacion.ambiente = "01";
      updateRow(database, "dte_documents", id, { environment: "01", plain_json: JSON.stringify(plain) });
      runtime.APP_ENV = "production";
    },
    recover: () => Object.assign(mh, { signIn: signInAccepted, reception: receptionAccepted }),
    letIn: (other: Caller) => letIn(database, other),
    observe: () => observe(database, transmitted.length, logged.mock.calls.map(([entry]) => entry))
  };
}

/** What a dispatch leaves behind, without ids and times. */
function observe(database: DatabaseSync, transmissions: number, logs: any[]) {
  const row = onlyDocument(database);
  const [correction] = storedRows(database, "fiscal_corrections");
  return {
    transmissions,
    document: {
      status: row.status,
      sello: row.sello_recibido,
      mhEstado: row.mh_estado,
      observaciones: JSON.parse(row.mh_observaciones_json ?? "null"),
      accepted: Boolean(row.accepted_at),
      finalized: Boolean(row.post_accept_finalized_at),
      deferred: Boolean(row.transmission_deferred_at),
      claim: row.fiscal_operation_claim_id ? row.fiscal_operation_claim_id.replace(/^fiscal_[0-9a-f-]{36}$/, "fiscal_new") : null
    },
    correction: correction
      ? { status: correction.status, failure: correction.failure_code, dispatchMarked: Boolean(correction.mh_dispatch_started_at) }
      : null,
    audits: storedRows(database, "audit_logs").map((audit) => `${audit.action} by ${audit.actor_id ?? audit.actor_type}: ${audit.summary}`),
    emails: storedRows(database, "email_deliveries").map((delivery) => `${delivery.email_type} ${delivery.status}`),
    logs: logs.map((entry) => entry.alert_kind ? `alert ${entry.alert_kind}` : entry.event)
  };
}

function onlyDocument(database: DatabaseSync): DteDocumentRecord {
  const documents = storedRows<DteDocumentRecord>(database, "dte_documents");
  if (documents.length !== 1) throw new Error(`expected one CDE, found ${documents.length}`);
  return documents[0];
}

// The CDEs here are dated today, so their numbers come from this year's counter.
const todaysSeries = () => controlSeriesKey("M001P004", elSalvadorDayKey(new Date().toISOString()));
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const receptor: FiscalReceptorCorrection = {
  tipoDocumento: "13",
  numDocumento: "10000002-7",
  nrc: null,
  nombre: "Example Person",
  codActividad: null,
  descActividad: null,
  correo: "donor@example.org",
  telefono: "70001111",
  codDomiciliado: 1,
  codPais: "SV",
  departamento: "06",
  municipio: "22",
  distrito: "01",
  complemento: "Colonia Centro"
};

function cdeRow(plain: Record<string, unknown>, wompiEventId: string | null): DteDocumentRecord {
  const identification = plain.identificacion as { codigoGeneracion: string; numeroControl: string };
  return makeDocument({
    id: "doc_1",
    wompi_event_id: wompiEventId,
    codigo_generacion: identification.codigoGeneracion,
    numero_control: identification.numeroControl,
    plain_json: JSON.stringify(plain),
    signed_jws: null,
    sello_recibido: null,
    mh_estado: null,
    mh_observaciones_json: "[]",
    donor_email: receptor.correo,
    donor_name: receptor.nombre,
    amount_cents: 1000,
    accepted_at: null,
    post_accept_finalized_at: null,
    created_at: minutesAgo(5),
    updated_at: minutesAgo(5)
  });
}

function panelCde(): { document: DteDocumentRecord; event?: Record<string, unknown> } {
  return {
    document: cdeRow(
      buildDirectCdeDocument(
        {
          amount: "10.00",
          donorName: "Example Person",
          donorEmail: "donor@example.org",
          donorDocumentType: "13",
          donorDocument: "10000002-7",
          donorPhone: "70001111",
          donorAddress: "Colonia Centro"
        },
        emisorConfig(),
        { sequence: 9, environment: "00", issuedAt: new Date() }
      ),
      null
    )
  };
}

/** Built from the corrected receptor, so that a Wompi correction finds its own CDE. */
function wompiCde(): { document: DteDocumentRecord; event?: Record<string, unknown> } {
  const payload = { ...wompiSample, FechaTransaccion: new Date().toISOString() } as WompiWebhook;
  const document = cdeRow(
    buildCorrectedWompiCandidate({
      payload,
      intent: null,
      correction: receptor,
      config: emisorConfig(),
      sequence: 9,
      environment: "00"
    }),
    "wompi_1"
  );
  return {
    document,
    event: wompiEventForReservation({
      transaction_id: payload.IdTransaccion,
      raw_body: JSON.stringify(payload),
      processed_at: minutesAgo(5),
      received_at: minutesAgo(6),
      created_document_id: document.id,
      issuance_status: "DOCUMENT_CREATED",
      issuance_attempt_id: "attempt_1",
      control_prefix: todaysSeries(),
      control_sequence: 9,
      reserved_codigo_generacion: document.codigo_generacion,
      reserved_numero_control: document.numero_control
    })
  };
}

const correctionRow = () => ({
  id: "correction_1",
  request_id: "11111111-1111-4111-8111-111111111111",
  request_payload_sha256: "payload-sha",
  attempt_number: 1,
  environment: "00",
  status: "QUEUED",
  before_receptor_json: JSON.stringify({ ...receptor, numDocumento: "12345678-9" }),
  corrected_receptor_json: JSON.stringify(receptor),
  changed_fields_json: JSON.stringify(["numDocumento"]),
  processing_claim_id: "processing_1",
  created_by: "user_operator",
  created_at: minutesAgo(1),
  updated_at: minutesAgo(1)
});

/** Makes the one CDE look the way `other` needs it, without touching a claim that is held. */
function letIn(database: DatabaseSync, other: Caller): void {
  const { id, fiscal_operation_claim_id: held } = onlyDocument(database);
  if (other === "scheduled job") updateRow(database, "dte_documents", id, { transmission_deferred_at: minutesAgo(5) });
  if (other === "operator retry") updateRow(database, "dte_documents", id, { transmission_deferred_at: null });
  if (other === "Wompi correction") openWompiCorrection(database);
  if (other === "CDE correction") {
    if (!held) updateRow(database, "dte_documents", id, rejectedAndClaimed());
    openCdeCorrection(database);
  }
}

const rejectedAndClaimed = (): Partial<DteDocumentRecord> => ({
  status: "REJECTED",
  signed_jws: "original.signed.jws",
  mh_estado: "RECHAZADO",
  mh_observaciones_json: JSON.stringify(["Campo #/receptor/numDocumento contiene un valor inválido"]),
  fiscal_operation_claim_id: REQUEST_CLAIM,
  fiscal_operation_claimed_at: minutesAgo(5),
  fiscal_operation_kind: "TRANSMISSION"
});

function openCdeCorrection(database: DatabaseSync): void {
  const document = onlyDocument(database);
  insertRow(database, "fiscal_corrections", {
    ...correctionRow(),
    target_kind: "DTE_DOCUMENT",
    document_id: document.id,
    fiscal_claim_id: REQUEST_CLAIM,
    source_document_snapshot_json: JSON.stringify(document)
  });
}

/** By default the correction is under way: its CDE exists, so a consumer started it before. */
function openWompiCorrection(
  database: DatabaseSync,
  status: Record<string, unknown> = { status: "PROCESSING", processing_started_at: minutesAgo(1) }
): void {
  insertRow(database, "fiscal_corrections", {
    ...correctionRow(),
    ...status,
    target_kind: "WOMPI_EVENT",
    wompi_event_id: "wompi_1",
    issuance_attempt_id: "attempt_1"
  });
}
