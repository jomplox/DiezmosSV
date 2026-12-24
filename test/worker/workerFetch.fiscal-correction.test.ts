import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import wompiSample from "../../examples/wompi-webhook.sample.json";
import {
  fiscalCorrectionPayload,
  type FiscalReceptorCorrection
} from "../../src/shared/fiscalCorrection";
import { buildCdeDocument, buildDirectCdeDocument } from "../../src/worker/domain/dteBuilder";
import { signMhDocument } from "../../src/worker/domain/signer";
import worker from "../../src/worker/index";
import { IssuancePipeline } from "../../src/worker/services/pipeline";
import { buildCorrectedWompiCandidate } from "../../src/worker/services/fiscalCorrection";
import { MhClient, MhPreDispatchError } from "../../src/worker/services/mhClient";
import { Repository } from "../../src/worker/storage/repository";
import { utf8Bytes } from "../../src/worker/utils/encoding";
import type {
  DteDocumentRecord,
  Env,
  FiscalCorrectionRecord,
  IssuanceMessage,
  WompiWebhook
} from "../../src/worker/types";
import { makeDocument as testDocument, makeIntent } from "./fixtures";
import { emisorConfig, generatedCertificateXml } from "./support/dteFixtures";
import { env } from "./support/env";
import { migratedDatabase } from "./support/migratedDatabase";
import { insertRow, storedRow, storedRows } from "./support/rows";
import { seedAccount } from "./support/seed";
import { SqliteD1 } from "./support/sqliteD1";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";
import { sha256Hex } from "./support/workerFetchHelpers";
import { wompiEventForReservation } from "./support/wompiEventFixtures";

installWorkerFetchGlobals();

// The statements the races and faults below aim at.
const RECORD_DISPATCH = "SET mh_dispatch_started_at = ?";
const RENEW_SIGNING_LEASE = ({ sql }: { sql: string }) =>
  sql.includes("SET processing_started_at = ?") && sql.includes("AND reserved_numero_control = ?");
const RESTORE_REJECTED_DOCUMENT = ({ sql }: { sql: string }) =>
  sql.includes("UPDATE dte_documents") && sql.includes("source_document_snapshot_json = ?");
const RECORD_SIGNATURE = "SET signed_jws = ?";
const FINALIZE_CORRECTION = "SET status = ?,\n              failure_code = ?";
const CLAIM_POST_ACCEPT = "SET post_accept_finalization_claim_id = ?";

describe("guarded fiscal correction API", () => {
  interface CorrectionDb {
    sqlite: DatabaseSync;
    d1: SqliteD1;
    /** Signs a request in as the account the database was made with. */
    headers: Record<string, string>;
  }

  async function correctionDb(
    role: "VIEWER" | "OPERATOR" | "ADMIN" | "OWNER" | null = "OPERATOR"
  ): Promise<CorrectionDb> {
    const sqlite = migratedDatabase();
    const d1 = new SqliteD1(sqlite);
    const headers = role
      ? (await seedAccount(d1.database, { role, email: "staff@example.org" })).headers
      : {};
    return { sqlite, d1, headers };
  }

  const storedCorrection = (db: CorrectionDb, id: string) =>
    storedRow<FiscalCorrectionRecord>(db.sqlite, "fiscal_corrections", id);
  const storedEvent = (db: CorrectionDb, id: unknown) =>
    storedRow(db.sqlite, "wompi_events", String(id));
  const storedDocument = (db: CorrectionDb, id: string) =>
    storedRow<DteDocumentRecord>(db.sqlite, "dte_documents", id);

  function onlyDocument(db: CorrectionDb): DteDocumentRecord {
    const documents = storedRows<DteDocumentRecord>(db.sqlite, "dte_documents");
    expect(documents).toHaveLength(1);
    return documents[0];
  }

  function onlyCorrection(db: CorrectionDb): FiscalCorrectionRecord {
    const corrections = storedRows<FiscalCorrectionRecord>(db.sqlite, "fiscal_corrections");
    expect(corrections).toHaveLength(1);
    return corrections[0];
  }

  function setNextSequence(db: CorrectionDb, value: number, environment = "00"): void {
    insertRow(db.sqlite, "document_sequences", {
      environment,
      control_prefix: "M001P004",
      next_value: value
    });
  }

  function nextSequence(db: CorrectionDb, environment = "00"): number {
    const sequence = storedRows(db.sqlite, "document_sequences").find(
      (row) => row.environment === environment && row.control_prefix === "M001P004"
    );
    return sequence?.next_value ?? 1;
  }

  /** What the event of a CDE holds: the identifiers it reserved for that document. */
  function reservationOf(document: { codigo_generacion: string; numero_control: string }) {
    return {
      control_prefix: document.numero_control.split("-")[2],
      control_sequence: Number(document.numero_control.split("-")[3]),
      reserved_codigo_generacion: document.codigo_generacion,
      reserved_numero_control: document.numero_control
    };
  }

  function captureQueue(): { sent: IssuanceMessage[]; queue: Queue<IssuanceMessage> } {
    const sent: IssuanceMessage[] = [];
    return {
      sent,
      queue: { send: async (message: IssuanceMessage) => sent.push(message) } as unknown as Queue<IssuanceMessage>
    };
  }

  function correctionWebhook(overrides: Record<string, unknown> = {}): WompiWebhook {
    return {
      ...(wompiSample as WompiWebhook),
      Cliente: {
        ...(wompiSample.Cliente as WompiWebhook["Cliente"]),
        DocumentoIdentidad: "12345678-9",
        CodigoPais: "SV"
      },
      ...overrides
    };
  }

  function correctionEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const payload = correctionWebhook();
    return wompiEventForReservation({
      id: "wompi_bad_dui",
      transaction_id: payload.IdTransaccion,
      environment: "00",
      result: payload.ResultadoTransaccion,
      amount_cents: 1000,
      raw_body: JSON.stringify(payload),
      processed_at: "2026-07-17T17:00:00.000Z",
      created_document_id: null,
      issuance_claim_id: null,
      issuance_status: "FAILED",
      issuance_error_code: "WOMPI_INVALID_DONOR_DUI",
      issuance_error_message: "El DUI del receptor es inválido.",
      ...overrides
    });
  }

  function correctionReceptor(
    overrides: Partial<FiscalReceptorCorrection> = {}
  ): FiscalReceptorCorrection {
    return {
      tipoDocumento: "13",
      numDocumento: "10000002-7",
      nrc: null,
      nombre: "Ana Donante",
      codActividad: null,
      descActividad: null,
      correo: "ana@example.org",
      telefono: "70001111",
      codDomiciliado: 1,
      codPais: "SV",
      departamento: "06",
      municipio: "22",
      distrito: "01",
      complemento: "Colonia Centro",
      ...overrides
    };
  }

  function correctionRequest(
    db: CorrectionDb,
    path: string,
    body: Record<string, unknown>,
    method = "POST"
  ): Request {
    return new Request(`https://example.org${path}`, {
      method,
      headers: {
        ...db.headers,
        "Content-Type": "application/json"
      },
      ...(method === "GET" ? {} : { body: JSON.stringify(body) })
    });
  }

  function correctionRecord(
    overrides: Partial<FiscalCorrectionRecord> = {}
  ): FiscalCorrectionRecord {
    return {
      id: "fiscal_correction_1",
      request_id: "11111111-1111-4111-8111-111111111111",
      request_payload_sha256: "payload-sha",
      attempt_number: 1,
      target_kind: "WOMPI_EVENT",
      wompi_event_id: "wompi_bad_dui",
      document_id: null,
      environment: "00",
      status: "QUEUED",
      before_receptor_json: JSON.stringify(correctionReceptor({ numDocumento: "12345678-9" })),
      corrected_receptor_json: JSON.stringify(correctionReceptor()),
      changed_fields_json: JSON.stringify(["numDocumento"]),
      source_document_snapshot_json: null,
      issuance_attempt_id: "issuance_attempt_1",
      fiscal_claim_id: null,
      processing_claim_id: "correction_processing_1",
      reserved_control_prefix: null,
      reserved_control_sequence: null,
      reserved_codigo_generacion: null,
      reserved_numero_control: null,
      mh_dispatch_started_at: null,
      failure_code: null,
      failure_message: null,
      created_by: "user_operator",
      created_at: "2026-07-18T12:00:00.000Z",
      processing_started_at: null,
      completed_at: null,
      updated_at: "2026-07-18T12:00:00.000Z",
      ...overrides
    };
  }

  async function consumeCorrectionMessage(
    runtime: Env,
    body: IssuanceMessage,
    id = crypto.randomUUID()
  ): Promise<{ ack: ReturnType<typeof vi.fn>; retry: ReturnType<typeof vi.fn> }> {
    const ack = vi.fn();
    const retry = vi.fn();
    await worker.queue({
      queue: "diezmossv-staging-example-issuance",
      messages: [{ id, timestamp: new Date(), body, attempts: 1, ack, retry }],
      ackAll: vi.fn(),
      retryAll: vi.fn()
    } as unknown as MessageBatch<IssuanceMessage>, runtime);
    return { ack, retry };
  }

  async function consumeCorrectionDeadLetter(
    runtime: Env,
    body: IssuanceMessage,
    id = crypto.randomUUID()
  ): Promise<{
    ack: ReturnType<typeof vi.fn>;
    retry: ReturnType<typeof vi.fn>;
    retryAll: ReturnType<typeof vi.fn>;
  }> {
    const ack = vi.fn();
    const retry = vi.fn();
    const retryAll = vi.fn();
    await worker.queue({
      queue: "diezmossv-staging-example-issuance-dlq",
      messages: [{ id, timestamp: new Date(), body, attempts: 4, ack, retry }],
      ackAll: vi.fn(),
      retryAll
    } as unknown as MessageBatch<IssuanceMessage>, runtime);
    return { ack, retry, retryAll };
  }

  function rejectedCorrectionDocument(
    overrides: Partial<DteDocumentRecord> = {}
  ): DteDocumentRecord {
    const plain = buildDirectCdeDocument({
      amount: "10.00",
      donorName: "Donante Original",
      donorEmail: "original@example.org",
      donorDocumentType: "13",
      donorDocument: "10000002-7",
      donorPhone: "70001111",
      donorAddress: "Dirección original"
    }, emisorConfig(), {
      sequence: 7,
      environment: "00",
      issuedAt: new Date("2026-07-17T10:30:00-06:00")
    }) as Record<string, any>;
    return testDocument({
      id: "doc_rejected_correction",
      wompi_event_id: null,
      status: "REJECTED",
      plain_json: JSON.stringify(plain),
      signed_jws: "original.signed.jws",
      sello_recibido: null,
      mh_estado: "RECHAZADO",
      mh_observaciones_json: JSON.stringify([
        "Campo #/receptor/numDocumento contiene un valor inválido"
      ]),
      accepted_at: null,
      fiscal_operation_claim_id: null,
      ...overrides
    });
  }

  function rejectedProductionCorrectionDocument(
    overrides: Partial<DteDocumentRecord> = {}
  ): DteDocumentRecord {
    const document = rejectedCorrectionDocument({
      ...overrides,
      environment: "01"
    });
    const plain = JSON.parse(document.plain_json) as Record<string, any>;
    plain.identificacion = {
      ...plain.identificacion,
      ambiente: "01"
    };
    return {
      ...document,
      plain_json: JSON.stringify(plain)
    };
  }

  // ── Reissue after a CONFIGURATION fix ────────────────────────────────────
  // MH can reject for reasons that have nothing to do with the donor's data —
  // codigoMsg 802 "Firma no válida" (a bad certificate) being the case that
  // prompted this. The correction dialog deliberately refuses those: correctable
  // is false and it shows CONFIGURATION_GUIDANCE. That left no operator path at
  // all to re-issue once the configuration WAS fixed, so a paid donation stayed
  // stranded. Reissue fills exactly that gap and nothing else.
  describe("reissue after configuration fix", () => {
    // A rejection MH gave no receptor observations for: purely a config failure.
    function configRejectedDocument(overrides: Partial<DteDocumentRecord> = {}): DteDocumentRecord {
      return rejectedCorrectionDocument({
        mh_estado: "RECHAZADO",
        mh_observaciones_json: "[]",
        ...overrides
      });
    }

    it("re-issues a config-rejected document without requiring any data change", async () => {
      const db = await correctionDb();
      const document = insertRow(db.sqlite, "dte_documents", configRejectedDocument());
      const { sent, queue } = captureQueue();

      const response = await worker.fetch(
        correctionRequest(db, `/api/documents/${document.id}/reissue`, {
          correctionRequestId: "11111111-1111-4111-8111-111111111111"
        }),
        correctionRuntime(db, queue)
      );

      expect(response.status).toBe(202);
      await expect(response.json()).resolves.toMatchObject({ ok: true, queued: true });
      // Goes through the SAME pipeline as a correction, so it inherits the fresh
      // codigoGeneracion/numeroControl allocation and the re-sign.
      const correction = onlyCorrection(db);
      expect(correction).toMatchObject({ status: "QUEUED", document_id: document.id });
      expect(JSON.parse(correction.corrected_receptor_json)).toEqual(
        JSON.parse(correction.before_receptor_json)
      );
      expect(sent).toEqual([{
        advancedDocumentId: document.id,
        fiscalCorrectionId: correction.id,
        fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
        fiscalClaimId: correction.fiscal_claim_id
      }]);
    });

    // The two paths are mutually exclusive on purpose: if the donor's data really
    // was at fault, reissuing it unchanged would just be rejected again, and would
    // quietly consume another control number doing so.
    it("refuses a receptor-correctable rejection and points at correct-and-retry", async () => {
      const db = await correctionDb();
      const document = insertRow(db.sqlite, "dte_documents", configRejectedDocument({
        mh_observaciones_json: JSON.stringify([
          "Campo #/receptor/direccion contiene un valor inválido"
        ])
      }));

      const response = await worker.fetch(
        correctionRequest(db, `/api/documents/${document.id}/reissue`, {
          correctionRequestId: "70000003-2222-4222-8222-700000032222"
        }),
        correctionRuntime(db)
      );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: "reissue_not_applicable" });
      expect(storedRows(db.sqlite, "fiscal_corrections")).toEqual([]);
    });

    it("refuses to reissue a document that is not REJECTED", async () => {
      const db = await correctionDb();
      const document = insertRow(
        db.sqlite,
        "dte_documents",
        configRejectedDocument({ status: "ACCEPTED", sello_recibido: "SELLO" })
      );

      const response = await worker.fetch(
        correctionRequest(db, `/api/documents/${document.id}/reissue`, {
          correctionRequestId: "33333333-3333-4333-8333-333333333333"
        }),
        correctionRuntime(db)
      );

      expect(response.status).toBe(409);
      expect(storedRows(db.sqlite, "fiscal_corrections")).toEqual([]);
    });

    it("requires OPERATOR", async () => {
      const db = await correctionDb("VIEWER");
      const response = await worker.fetch(
        correctionRequest(db, "/api/documents/doc_rejected_correction/reissue", {
          correctionRequestId: "44444444-4444-4444-8444-444444444444"
        }),
        correctionRuntime(db)
      );
      expect(response.status).toBe(403);
    });
  });

  function correctionRuntime(
    db: CorrectionDb,
    queue?: Queue<IssuanceMessage>
  ): Env {
    return env(db.d1.database, {
      EMISOR_CONFIG_JSON: JSON.stringify(emisorConfig()),
      ...(queue ? { ISSUANCE_QUEUE: queue } : {})
    });
  }

  function expectCorrectionAudits(
    db: CorrectionDb,
    correctionId: string,
    terminalStatus: "ACCEPTED" | "REJECTED" | "FAILED" | "REVIEW_REQUIRED",
    changedFields = ["numDocumento"]
  ): void {
    const correction = storedCorrection(db, correctionId);
    expect(correction.status).toBe(terminalStatus);
    const audits = storedRows(db.sqlite, "audit_logs").filter(
      (audit) =>
        audit.entity_type === "fiscal_correction"
        && audit.entity_id === correction.id
    );
    expect(audits.map((audit) => audit.action)).toEqual([
      "FISCAL_CORRECTION_QUEUED",
      "FISCAL_CORRECTION_STARTED",
      `FISCAL_CORRECTION_${terminalStatus}`
    ]);
    for (const audit of audits) {
      const action = String(audit.action).replace("FISCAL_CORRECTION_", "");
      // The Worker sets auditRecovered on every terminal audit, so it tells no path from another.
      const { auditRecovered: _, ...metadata } = JSON.parse(String(audit.metadata_json));
      expect(metadata).toEqual({
        correctionId: correction.id,
        target: {
          kind: correction.target_kind,
          id: correction.target_kind === "WOMPI_EVENT"
            ? correction.wompi_event_id
            : correction.document_id
        },
        requestIdHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        attemptNumber: correction.attempt_number,
        changedFields,
        outcomeCode: action === "STARTED"
          ? "PROCESSING"
          : action === terminalStatus && correction.failure_code
            ? correction.failure_code
            : action
      });
      const metadataText = String(audit.metadata_json);
      expect(metadataText).not.toContain("corrected_receptor_json");
      expect(metadataText).not.toContain("before_receptor_json");
      expect(metadataText).not.toContain("10000002-7");
      expect(metadataText).not.toContain("12345678-9");
      expect(metadataText).not.toContain("Ana Donante");
      expect(metadataText).not.toContain(correction.request_id);
    }
  }

  it("requeues only stale queued and proven pre-dispatch fiscal corrections with fresh ownership", async () => {
    const db = await correctionDb();
    const stale = "2000-01-01T00:00:00.000Z";
    // One Wompi event per correction, each in the state that correction leaves it in.
    function wompiCorrection(
      name: string,
      event: Record<string, unknown>,
      correction: Partial<FiscalCorrectionRecord>
    ): FiscalCorrectionRecord {
      insertRow(db.sqlite, "wompi_events", correctionEvent({
        id: `wompi_${name}`,
        transaction_id: `transaction_${name}`,
        issuance_attempt_id: `issuance_${name}`,
        ...event
      }));
      return insertRow(db.sqlite, "fiscal_corrections", correctionRecord({
        id: `fiscal_correction_${name}`,
        request_id: `request_${name}`,
        wompi_event_id: `wompi_${name}`,
        issuance_attempt_id: `issuance_${name}`,
        processing_claim_id: `processing_${name}`,
        updated_at: stale,
        ...correction
      }));
    }
    const waiting = { processed_at: null, issuance_status: "RETRY_QUEUED" };
    const staleQueued = wompiCorrection("stale_queued", waiting, { status: "QUEUED" });
    const now = new Date().toISOString();
    const untouched = [
      wompiCorrection("fresh_queued", waiting, { status: "QUEUED", updated_at: now }),
      wompiCorrection("fresh_processing", { processed_at: null, issuance_status: "PROCESSING" }, {
        status: "PROCESSING",
        processing_started_at: now
      }),
      wompiCorrection("dispatched", { issuance_status: "DOCUMENT_CREATED" }, {
        status: "PROCESSING",
        processing_started_at: stale,
        mh_dispatch_started_at: "2000-01-01T00:01:00.000Z"
      }),
      ...(["REVIEW_REQUIRED", "ACCEPTED", "REJECTED", "FAILED"] as const).map((status) =>
        wompiCorrection(status.toLowerCase(), {}, { status, processing_started_at: stale })
      )
    ];
    const document = insertRow(db.sqlite, "dte_documents", rejectedCorrectionDocument({
      id: "doc_safe_processing",
      fiscal_operation_claim_id: "fiscal_safe_processing",
      fiscal_operation_claimed_at: stale,
      fiscal_operation_kind: "TRANSMISSION"
    }));
    const safeProcessing = insertRow(db.sqlite, "fiscal_corrections", correctionRecord({
      id: "fiscal_correction_safe_processing",
      request_id: "request_safe_processing",
      target_kind: "DTE_DOCUMENT",
      wompi_event_id: null,
      document_id: document.id,
      status: "PROCESSING",
      processing_claim_id: "processing_safe_old",
      processing_started_at: stale,
      issuance_attempt_id: null,
      fiscal_claim_id: "fiscal_safe_processing",
      source_document_snapshot_json: JSON.stringify(document)
    }));
    const { sent, queue } = captureQueue();
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte");

    await new IssuancePipeline(correctionRuntime(db, queue)).recoverStalledFiscalCorrections();

    const recovered = [staleQueued, safeProcessing].map(({ id, processing_claim_id: previousClaim }) => {
      const correction = storedCorrection(db, id);
      expect(correction.status).toBe("PROCESSING");
      expect(correction.processing_claim_id).not.toBe(previousClaim);
      return correction;
    });
    expect(sent).toHaveLength(2);
    expect(sent).toEqual(expect.arrayContaining([
      {
        wompiEventId: staleQueued.wompi_event_id,
        issuanceAttemptId: staleQueued.issuance_attempt_id,
        fiscalCorrectionId: staleQueued.id,
        fiscalCorrectionProcessingClaimId: recovered[0].processing_claim_id
      },
      {
        advancedDocumentId: safeProcessing.document_id,
        fiscalClaimId: safeProcessing.fiscal_claim_id,
        fiscalCorrectionId: safeProcessing.id,
        fiscalCorrectionProcessingClaimId: recovered[1].processing_claim_id
      }
    ]));
    for (const correction of untouched) {
      expect(storedCorrection(db, correction.id)).toEqual(correction);
    }
    const audited = storedRows(db.sqlite, "audit_logs")
      .filter((audit) => audit.entity_type === "fiscal_correction")
      .map((audit) => audit.entity_id);
    expect(new Set(audited)).toEqual(new Set([staleQueued.id, safeProcessing.id]));
    expect(transmit).not.toHaveBeenCalled();
  });

  it("keeps an owned pre-dispatch correction recoverable when its queue message reaches the DLQ", async () => {
    const db = await correctionDb();
    const event = correctionEvent({
      issuance_status: "PROCESSING",
      issuance_attempt_id: "issuance_dlq_predispatch",
      processed_at: null
    });
    const correction = correctionRecord({
      id: "fiscal_correction_dlq_predispatch",
      status: "PROCESSING",
      processing_started_at: "2000-01-01T00:00:00.000Z",
      processing_claim_id: "processing_dlq_predispatch",
      issuance_attempt_id: "issuance_dlq_predispatch"
    });
    insertRow(db.sqlite, "wompi_events", event);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const deadLetter = vi.spyOn(
      Repository.prototype,
      "markWompiIssuanceDeadLettered"
    );
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte");

    const disposition = await consumeCorrectionDeadLetter(
      correctionRuntime(db),
      {
        wompiEventId: String(event.id),
        issuanceAttemptId: correction.issuance_attempt_id!,
        fiscalCorrectionId: correction.id,
        fiscalCorrectionProcessingClaimId: correction.processing_claim_id
      }
    );

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(disposition.retryAll).not.toHaveBeenCalled();
    expect(storedCorrection(db, correction.id).status).toBe("PROCESSING");
    expect(storedCorrection(db, correction.id).mh_dispatch_started_at).toBeNull();
    expect(storedEvent(db, event.id).issuance_status).toBe("PROCESSING");
    expect(deadLetter).not.toHaveBeenCalled();
    expect(transmit).not.toHaveBeenCalled();
    expect(storedRows(db.sqlite, "audit_logs")).toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: "FISCAL_CORRECTION_STARTED",
        entity_id: correction.id
      })
    ]));
  });

  it("moves an owned dispatch-started correction from the DLQ to review without retransmitting", async () => {
    const db = await correctionDb();
    const documentId = "doc_dlq_dispatched";
    const event = correctionEvent({
      issuance_status: "DOCUMENT_CREATED",
      issuance_attempt_id: "issuance_dlq_dispatched",
      created_document_id: documentId,
      processed_at: "2000-01-01T00:00:00.000Z"
    });
    const correction = correctionRecord({
      id: "fiscal_correction_dlq_dispatched",
      status: "PROCESSING",
      processing_started_at: "2000-01-01T00:00:00.000Z",
      processing_claim_id: "processing_dlq_dispatched",
      issuance_attempt_id: "issuance_dlq_dispatched",
      mh_dispatch_started_at: "2000-01-01T00:01:00.000Z"
    });
    const documentClaimId = `fiscal_correction_${correction.id}`;
    const document = testDocument({
      id: documentId,
      wompi_event_id: String(event.id),
      status: "SIGNED",
      signed_jws: "signed-dlq-dispatched",
      fiscal_operation_claim_id: documentClaimId,
      fiscal_operation_claimed_at: "2000-01-01T00:00:30.000Z",
      fiscal_operation_kind: "TRANSMISSION",
      fiscal_operation_event_id: null
    });
    insertRow(db.sqlite, "wompi_events", event);
    insertRow(db.sqlite, "dte_documents", document);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const deadLetter = vi.spyOn(
      Repository.prototype,
      "markWompiIssuanceDeadLettered"
    );
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte");

    const disposition = await consumeCorrectionDeadLetter(
      correctionRuntime(db),
      {
        wompiEventId: String(event.id),
        issuanceAttemptId: correction.issuance_attempt_id!,
        fiscalCorrectionId: correction.id,
        fiscalCorrectionProcessingClaimId: correction.processing_claim_id
      }
    );

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(disposition.retryAll).not.toHaveBeenCalled();
    expect(storedCorrection(db, correction.id)).toMatchObject({
      status: "REVIEW_REQUIRED",
      failure_code: "MH_DISPATCH_UNCERTAIN"
    });
    expect(storedEvent(db, event.id).issuance_status).toBe("DOCUMENT_CREATED");
    expect(deadLetter).not.toHaveBeenCalled();
    expect(transmit).not.toHaveBeenCalled();
    expect(storedRows(db.sqlite, "audit_logs")).toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: "FISCAL_CORRECTION_REVIEW_REQUIRED",
        entity_id: correction.id
      })
    ]));
  });

  it("does not mutate a correction target for a DLQ message with stale ownership", async () => {
    const db = await correctionDb();
    const event = correctionEvent({
      issuance_status: "PROCESSING",
      issuance_attempt_id: "issuance_dlq_stale",
      processed_at: null
    });
    const correction = correctionRecord({
      id: "fiscal_correction_dlq_stale",
      status: "PROCESSING",
      processing_claim_id: "processing_dlq_current",
      issuance_attempt_id: "issuance_dlq_stale"
    });
    insertRow(db.sqlite, "wompi_events", event);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const deadLetter = vi.spyOn(
      Repository.prototype,
      "markWompiIssuanceDeadLettered"
    );

    const disposition = await consumeCorrectionDeadLetter(
      correctionRuntime(db),
      {
        wompiEventId: String(event.id),
        issuanceAttemptId: correction.issuance_attempt_id!,
        fiscalCorrectionId: correction.id,
        fiscalCorrectionProcessingClaimId: "processing_dlq_stale"
      }
    );

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retryAll).not.toHaveBeenCalled();
    expect(storedCorrection(db, correction.id).status).toBe("PROCESSING");
    expect(storedEvent(db, event.id).issuance_status).toBe("PROCESSING");
    expect(storedRows(db.sqlite, "audit_logs").map((audit) => audit.entity_type))
      .not.toContain("fiscal_correction");
    expect(deadLetter).not.toHaveBeenCalled();
  });

  it("reconciles terminal correction audits when an owned duplicate reaches the DLQ", async () => {
    const db = await correctionDb();
    const event = insertRow(db.sqlite, "wompi_events", correctionEvent({
      issuance_status: "DOCUMENT_CREATED",
      issuance_attempt_id: "issuance_attempt_1"
    }));
    const correction = insertRow(db.sqlite, "fiscal_corrections", correctionRecord({
      id: "fiscal_correction_dlq_terminal",
      status: "ACCEPTED",
      processing_claim_id: "processing_dlq_terminal",
      completed_at: "2000-01-01T00:02:00.000Z"
    }));
    const eventBefore = storedEvent(db, event.id);

    const disposition = await consumeCorrectionDeadLetter(
      correctionRuntime(db),
      {
        wompiEventId: correction.wompi_event_id!,
        issuanceAttemptId: correction.issuance_attempt_id!,
        fiscalCorrectionId: correction.id,
        fiscalCorrectionProcessingClaimId: correction.processing_claim_id
      }
    );

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retryAll).not.toHaveBeenCalled();
    expectCorrectionAudits(db, correction.id, "ACCEPTED");
    expect(storedEvent(db, event.id)).toEqual(eventBefore);
  });

  it.each(["ACCEPTED", "REJECTED"] as const)(
    "reconciles a stale dispatch-started %s correction without rotating ownership or requeueing",
    async (terminalStatus) => {
      const db = await correctionDb();
      const documentId = `doc_stale_terminal_${terminalStatus.toLowerCase()}`;
      const correction = correctionRecord({
        id: `fiscal_correction_stale_terminal_${terminalStatus.toLowerCase()}`,
        wompi_event_id: `wompi_stale_terminal_${terminalStatus.toLowerCase()}`,
        issuance_attempt_id: `issuance_stale_terminal_${terminalStatus.toLowerCase()}`,
        processing_claim_id: `processing_stale_terminal_${terminalStatus.toLowerCase()}`,
        status: "PROCESSING",
        processing_started_at: "2000-01-01T00:00:00.000Z",
        mh_dispatch_started_at: "2000-01-01T00:01:00.000Z"
      });
      const document = testDocument({
        id: documentId,
        wompi_event_id: correction.wompi_event_id,
        status: terminalStatus,
        signed_jws: `signed-${terminalStatus.toLowerCase()}`,
        fiscal_operation_claim_id: null,
        fiscal_operation_claimed_at: null,
        fiscal_operation_kind: null,
        post_accept_finalized_at:
          terminalStatus === "ACCEPTED" ? "2000-01-01T00:02:00.000Z" : null
      });
      const event = correctionEvent({
        id: correction.wompi_event_id,
        created_document_id: documentId,
        issuance_attempt_id: correction.issuance_attempt_id,
        issuance_status: "DOCUMENT_CREATED",
        processed_at: "2000-01-01T00:00:30.000Z",
        ...reservationOf(document)
      });
      insertRow(db.sqlite, "wompi_events", event);
      insertRow(db.sqlite, "dte_documents", document);
      insertRow(db.sqlite, "fiscal_corrections", correction);
      const queued: IssuanceMessage[] = [];
      const runtime = correctionRuntime(db, {
        send: async (message: IssuanceMessage) => queued.push(message)
      } as unknown as Queue<IssuanceMessage>);
      const transmit = vi.spyOn(MhClient.prototype, "transmitDte");
      const originalProcessingClaimId = correction.processing_claim_id;

      await new IssuancePipeline(runtime).recoverStalledFiscalCorrections();

      expect(storedCorrection(db, correction.id).status).toBe(terminalStatus);
      expect(storedCorrection(db, correction.id).processing_claim_id).toBe(originalProcessingClaimId);
      expect(queued).toEqual([]);
      expect(transmit).not.toHaveBeenCalled();
      expectCorrectionAudits(db, correction.id, terminalStatus);
    }
  );

  it("resumes a recovered signed document without rebuilding or allocating again", async () => {
    const db = await correctionDb();
    const fiscalClaimId = "fiscal_claim_recovered_signed";
    const rejectedSnapshot = rejectedCorrectionDocument({
      id: "doc_recovered_signed",
      fiscal_operation_claim_id: fiscalClaimId,
      fiscal_operation_claimed_at: "2026-07-18T12:00:00.000Z",
      fiscal_operation_kind: "TRANSMISSION"
    });
    const signedDocument = {
      ...rejectedSnapshot,
      status: "SIGNED",
      signed_jws: "recovered-corrected-signed-jws",
      mh_estado: null,
      mh_observaciones_json: "[]"
    } as DteDocumentRecord;
    const correction = correctionRecord({
      id: "fiscal_correction_recovered_signed",
      target_kind: "DTE_DOCUMENT",
      wompi_event_id: null,
      document_id: signedDocument.id,
      status: "PROCESSING",
      issuance_attempt_id: null,
      fiscal_claim_id: fiscalClaimId,
      processing_claim_id: "correction_processing_recovered_signed",
      processing_started_at: new Date().toISOString(),
      reserved_control_prefix: "M001P004",
      reserved_control_sequence: Number(signedDocument.numero_control.split("-")[3]),
      reserved_codigo_generacion: signedDocument.codigo_generacion,
      reserved_numero_control: signedDocument.numero_control,
      source_document_snapshot_json: JSON.stringify(rejectedSnapshot)
    });
    insertRow(db.sqlite, "dte_documents", signedDocument);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const sequenceBefore = nextSequence(db);
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte").mockResolvedValue({
      accepted: true,
      estado: "PROCESADO",
      selloRecibido: "SELLO-RECOVERED-SIGNED",
      observaciones: [],
      raw: { estado: "PROCESADO" }
    });

    const disposition = await consumeCorrectionMessage(
      correctionRuntime(db),
      {
        advancedDocumentId: signedDocument.id,
        fiscalCorrectionId: correction.id,
        fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
        fiscalClaimId
      }
    );

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(transmit).toHaveBeenCalledTimes(1);
    expect(nextSequence(db)).toBe(sequenceBefore);
    expect(storedCorrection(db, correction.id).status).toBe("ACCEPTED");
    expect(onlyDocument(db)).toMatchObject({
      status: "ACCEPTED",
      signed_jws: "recovered-corrected-signed-jws",
      sello_recibido: "SELLO-RECOVERED-SIGNED"
    });
  });

  it("requires OPERATOR before reading either correction target", async () => {
    const unauthenticated = await correctionDb(null);
    const viewer = await correctionDb("VIEWER");
    const setUp = viewer.d1.statements.length;

    const responses = await Promise.all([
      worker.fetch(new Request("https://example.org/api/wompi-events/wompi_bad_dui/correction-data"), correctionRuntime(unauthenticated)),
      worker.fetch(correctionRequest(viewer, "/api/documents/doc_rejected_correction/correct-and-retry", {
        correctionRequestId: crypto.randomUUID(),
        receptor: correctionReceptor()
      }), correctionRuntime(viewer))
    ]);

    expect(responses.map((response) => response.status)).toEqual([401, 403]);
    const sent = [...unauthenticated.d1.statements, ...viewer.d1.statements.slice(setUp)];
    expect(sent.filter(({ sql }) => /wompi_events|dte_documents|donation_intents/.test(sql))).toEqual([]);
  });

  it("returns only editable correction data and active status to an OPERATOR", async () => {
    const db = await correctionDb();
    insertRow(db.sqlite, "wompi_events", correctionEvent());
    insertRow(db.sqlite, "fiscal_corrections", correctionRecord({
      id: "fiscal_correction_active",
      status: "REVIEW_REQUIRED"
    }));
    insertRow(db.sqlite, "dte_documents", rejectedCorrectionDocument());

    const wompi = await worker.fetch(
      correctionRequest(db, "/api/wompi-events/wompi_bad_dui/correction-data", {}, "GET"),
      correctionRuntime(db)
    );
    const direct = await worker.fetch(
      correctionRequest(db, "/api/documents/doc_rejected_correction/correction-data", {}, "GET"),
      correctionRuntime(db)
    );

    expect(wompi.status).toBe(200);
    expect(direct.status).toBe(200);
    const wompiText = await wompi.text();
    expect(JSON.parse(wompiText)).toMatchObject({
      receptor: expect.objectContaining({
        tipoDocumento: "13",
        numDocumento: "12345678-9"
      }),
      targetStatus: "FAILED",
      correctable: true,
      activeCorrection: { id: "fiscal_correction_active", status: "REVIEW_REQUIRED" }
    });
    expect(Object.keys(JSON.parse(wompiText))).toEqual([
      "receptor", "targetStatus", "failureReason", "correctable", "guidance", "activeCorrection"
    ]);
    for (const responseText of [wompiText, await direct.text()]) {
      for (const forbidden of [
        "raw_body", "signed_jws", "amount_cents", "emisor",
        "codigo_generacion", "numero_control", "sello_recibido"
      ]) {
        expect(responseText).not.toContain(forbidden);
      }
    }
  });

  it("returns 404 for missing targets and 409 for ineligible fiscal states", async () => {
    const db = await correctionDb();
    insertRow(db.sqlite, "wompi_events", correctionEvent({
      result: "Denegada",
      raw_body: JSON.stringify(correctionWebhook({ ResultadoTransaccion: "Denegada" }))
    }));
    const documents = ([
      { status: "ACCEPTED" },
      { status: "INVALIDATED" },
      { fiscal_operation_claim_id: "pending-claim" }
    ] satisfies Array<Partial<DteDocumentRecord>>).map((state, index) =>
      insertRow(db.sqlite, "dte_documents", rejectedCorrectionDocument({
        id: `doc_ineligible_${index}`,
        codigo_generacion: `00000000-0000-4000-8000-00000000000${index}`,
        numero_control: `DTE-15-M001P004-00000000000001${index}`,
        ...state
      }))
    );

    const requestBody = () => ({
      correctionRequestId: crypto.randomUUID(),
      receptor: correctionReceptor({ nombre: "Nombre cambiado" })
    });
    const responses = [];
    responses.push(await worker.fetch(correctionRequest(db, "/api/wompi-events/missing/correction-data", {}, "GET"), correctionRuntime(db)));
    responses.push(await worker.fetch(correctionRequest(db, "/api/documents/missing/correction-data", {}, "GET"), correctionRuntime(db)));
    responses.push(await worker.fetch(correctionRequest(db, "/api/wompi-events/wompi_bad_dui/correct-and-retry", requestBody()), correctionRuntime(db)));
    for (const { id } of documents) {
      responses.push(await worker.fetch(
        correctionRequest(db, `/api/documents/${id}/correct-and-retry`, requestBody()),
        correctionRuntime(db)
      ));
    }

    expect(responses.map((response) => response.status)).toEqual([404, 404, 409, 409, 409, 409]);
    expect(storedRows(db.sqlite, "fiscal_corrections")).toEqual([]);
  });

  it("rejects protected keys and unchanged corrections before claiming", async () => {
    const db = await correctionDb();
    const payload = correctionWebhook({
      Cliente: {
        ...(correctionWebhook().Cliente ?? {}),
        DocumentoIdentidad: "10000002-7",
        Nombre: "Ana",
        Apellidos: "Donante",
        EMail: "ana@example.org",
        Celular: "70001111",
        CodigoPais: "GT",
        Direccion: "Direccion demo"
      }
    });
    insertRow(db.sqlite, "wompi_events", correctionEvent({ raw_body: JSON.stringify(payload) }));

    const topLevelProtected = await worker.fetch(correctionRequest(
      db,
      "/api/wompi-events/wompi_bad_dui/correct-and-retry",
      {
        correctionRequestId: crypto.randomUUID(),
        receptor: correctionReceptor(),
        amount_cents: 1
      }
    ), correctionRuntime(db));
    const receptorProtected = await worker.fetch(correctionRequest(
      db,
      "/api/wompi-events/wompi_bad_dui/correct-and-retry",
      {
        correctionRequestId: crypto.randomUUID(),
        receptor: { ...correctionReceptor(), emisor: { nombre: "Ataque" } }
      }
    ), correctionRuntime(db));
    const unchanged = await worker.fetch(correctionRequest(
      db,
      "/api/wompi-events/wompi_bad_dui/correct-and-retry",
      {
        correctionRequestId: crypto.randomUUID(),
        receptor: correctionReceptor({
          codDomiciliado: 2,
          codPais: "GT",
          departamento: "00",
          municipio: "00",
          distrito: "00",
          complemento: "Direccion demo"
        })
      }
    ), correctionRuntime(db));

    expect([topLevelProtected.status, receptorProtected.status, unchanged.status]).toEqual([400, 400, 400]);
    expect(storedRows(db.sqlite, "fiscal_corrections")).toEqual([]);
  });

  it("queues claimed Wompi and document corrections with every ownership token", async () => {
    const db = await correctionDb();
    const event = insertRow(db.sqlite, "wompi_events", correctionEvent());
    const document = insertRow(db.sqlite, "dte_documents", rejectedCorrectionDocument());
    const { sent, queue } = captureQueue();
    const runtime = correctionRuntime(db, queue);

    const wompi = await worker.fetch(correctionRequest(
      db,
      "/api/wompi-events/wompi_bad_dui/correct-and-retry",
      {
        correctionRequestId: "11111111-1111-4111-8111-111111111111",
        receptor: correctionReceptor({ nombre: "Nombre corregido" })
      }
    ), runtime);
    const direct = await worker.fetch(correctionRequest(
      db,
      "/api/documents/doc_rejected_correction/correct-and-retry",
      {
        correctionRequestId: "70000003-2222-4222-8222-700000032222",
        receptor: correctionReceptor({ nombre: "Nombre corregido" })
      }
    ), runtime);

    expect([wompi.status, direct.status]).toEqual([202, 202]);
    const [eventCorrection, documentCorrection] =
      storedRows<FiscalCorrectionRecord>(db.sqlite, "fiscal_corrections");
    await expect(wompi.json()).resolves.toEqual({
      ok: true,
      queued: true,
      correctionId: eventCorrection.id,
      status: "QUEUED"
    });
    expect(sent).toEqual([
      {
        wompiEventId: "wompi_bad_dui",
        fiscalCorrectionId: eventCorrection.id,
        fiscalCorrectionProcessingClaimId: eventCorrection.processing_claim_id,
        issuanceAttemptId: eventCorrection.issuance_attempt_id
      },
      {
        advancedDocumentId: "doc_rejected_correction",
        fiscalCorrectionId: documentCorrection.id,
        fiscalCorrectionProcessingClaimId: documentCorrection.processing_claim_id,
        fiscalClaimId: documentCorrection.fiscal_claim_id
      }
    ]);
    expect(eventCorrection).toMatchObject({ status: "QUEUED", wompi_event_id: event.id });
    expect(storedEvent(db, event.id)).toMatchObject({
      issuance_status: "RETRY_QUEUED",
      issuance_attempt_id: eventCorrection.issuance_attempt_id
    });
    expect(documentCorrection).toMatchObject({ status: "QUEUED", document_id: document.id });
    expect(storedDocument(db, document.id)).toMatchObject({
      status: "REJECTED",
      fiscal_operation_claim_id: documentCorrection.fiscal_claim_id,
      fiscal_operation_kind: "TRANSMISSION"
    });
  });

  it("rejects a guarded Wompi correction when its app intent binding is unresolved", async () => {
    const db = await correctionDb();
    const payload = correctionWebhook({
      IdExterno: "di_missing_correction",
      EnlacePago: {
        Id: 987654,
        IdentificadorEnlaceComercio: "di_missing_correction"
      }
    });
    insertRow(db.sqlite, "wompi_events", correctionEvent({ raw_body: JSON.stringify(payload) }));
    const { sent, queue } = captureQueue();

    const dataResponse = await worker.fetch(correctionRequest(
      db,
      "/api/wompi-events/wompi_bad_dui/correction-data",
      {},
      "GET"
    ), correctionRuntime(db));
    const response = await worker.fetch(correctionRequest(
      db,
      "/api/wompi-events/wompi_bad_dui/correct-and-retry",
      {
        correctionRequestId: "03030303-0303-4303-8303-030303030303",
        receptor: correctionReceptor({ nombre: "Nombre corregido" })
      }
    ), correctionRuntime(db, queue));

    expect(dataResponse.status).toBe(200);
    await expect(dataResponse.json()).resolves.toMatchObject({
      correctable: false,
      guidance: "La intención de donación no coincide con este evento Wompi. Revise el vínculo antes de reintentar."
    });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "wompi_intent_binding_unresolved",
      message: "La intención de donación no coincide con este evento Wompi."
    });
    expect(storedRows(db.sqlite, "fiscal_corrections")).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it("keeps guarded Wompi correction available for a bound app intent", async () => {
    const db = await correctionDb();
    const payload = correctionWebhook({
      IdExterno: "di_bound_correction",
      EnlacePago: {
        Id: 987654,
        IdentificadorEnlaceComercio: "di_bound_correction"
      }
    });
    insertRow(db.sqlite, "wompi_events", correctionEvent({ raw_body: JSON.stringify(payload) }));
    insertRow(db.sqlite, "donation_intents", makeIntent({
      id: "di_bound_correction",
      wompi_id_enlace: 987654,
      gift_type: "DIEZMO"
    }));
    const { sent, queue } = captureQueue();

    const response = await worker.fetch(correctionRequest(
      db,
      "/api/wompi-events/wompi_bad_dui/correct-and-retry",
      {
        correctionRequestId: "04040404-0404-4404-8404-040404040404",
        receptor: correctionReceptor({ nombre: "Nombre corregido" })
      }
    ), correctionRuntime(db, queue));

    expect(response.status).toBe(202);
    expect(sent).toHaveLength(1);
  });

  it("accepts a guarded correction for a legacy terminal event stuck in PROCESSING", async () => {
    const db = await correctionDb();
    insertRow(db.sqlite, "wompi_events", correctionEvent({
      issuance_status: "PROCESSING",
      processed_at: "2026-07-17T17:00:00.000Z",
      issuance_attempt_id: "legacy-stuck-attempt"
    }));
    const { sent, queue } = captureQueue();

    const response = await worker.fetch(correctionRequest(
      db,
      "/api/wompi-events/wompi_bad_dui/correct-and-retry",
      {
        correctionRequestId: "05050505-0505-4505-8505-050505050505",
        receptor: correctionReceptor({ nombre: "Nombre corregido" })
      }
    ), correctionRuntime(db, queue));

    expect(response.status).toBe(202);
    const correction = onlyCorrection(db);
    expect(correction.issuance_attempt_id).not.toBe("legacy-stuck-attempt");
    expect(storedEvent(db, "wompi_bad_dui")).toMatchObject({
      issuance_status: "RETRY_QUEUED",
      processed_at: null,
      issuance_attempt_id: correction.issuance_attempt_id
    });
    expect(sent).toEqual([{
      wompiEventId: "wompi_bad_dui",
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      issuanceAttemptId: correction.issuance_attempt_id
    }]);
  });

  it("stops a claimed Wompi correction when its bound intent becomes unresolved before queue processing", async () => {
    const db = await correctionDb();
    const payload = correctionWebhook({
      IdExterno: "di_raced_correction",
      EnlacePago: {
        Id: 987654,
        IdentificadorEnlaceComercio: "di_raced_correction"
      }
    });
    insertRow(db.sqlite, "wompi_events", correctionEvent({ raw_body: JSON.stringify(payload) }));
    insertRow(db.sqlite, "donation_intents", makeIntent({
      id: "di_raced_correction",
      wompi_id_enlace: 987654
    }));
    const { sent, queue } = captureQueue();
    const runtime = correctionRuntime(db, queue);
    const response = await worker.fetch(correctionRequest(
      db,
      "/api/wompi-events/wompi_bad_dui/correct-and-retry",
      { correctionRequestId: crypto.randomUUID(), receptor: correctionReceptor() }
    ), runtime);
    expect(response.status).toBe(202);
    // The HTTP request claimed the correction while the intent was bound. Before the
    // queued worker starts, another lifecycle write makes that binding ineligible.
    db.sqlite.prepare("UPDATE donation_intents SET status = 'COMPLETED' WHERE id = ?").run("di_raced_correction");
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte");

    const disposition = await consumeCorrectionMessage(runtime, sent[0]);

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(onlyCorrection(db)).toMatchObject({
      status: "FAILED",
      failure_code: "WOMPI_INTENT_QUARANTINED"
    });
    expect(storedRows(db.sqlite, "dte_documents")).toEqual([]);
    expect(storedRows(db.sqlite, "document_sequences")).toEqual([]);
    expect(transmit).not.toHaveBeenCalled();
  });

  it.each(["PENDING", "SIGNED", "FAILED", "CONTINGENCY_PENDING"] as const)(
    "quarantines a pre-fix unbound Wompi correction before resuming its existing %s document",
    async (documentStatus) => {
      const db = await correctionDb();
      const payload = correctionWebhook({
        IdExterno: "di_missing_existing_correction",
        EnlacePago: {
          Id: 987654,
          IdentificadorEnlaceComercio: "di_missing_existing_correction"
        },
        Cliente: {
          ...(correctionWebhook().Cliente ?? {}),
          DocumentoIdentidad: "10000002-7"
        }
      });
      const correction = correctionRecord({
        id: `fiscal_correction_existing_${documentStatus.toLowerCase()}`,
        wompi_event_id: `wompi_correction_existing_${documentStatus.toLowerCase()}`,
        issuance_attempt_id: `issuance_attempt_existing_${documentStatus.toLowerCase()}`,
        processing_claim_id: `correction_processing_existing_${documentStatus.toLowerCase()}`,
        status: "PROCESSING",
        processing_started_at: "2026-07-18T12:01:00.000Z",
        mh_dispatch_started_at: null
      });
      const plainDocument = buildCdeDocument(payload, emisorConfig(), {
        sequence: 83,
        environment: "00",
        issuedAt: new Date(payload.FechaTransaccion)
      });
      const identification = plainDocument.identificacion as Record<string, unknown>;
      const document = testDocument({
        id: `dte_correction_existing_${documentStatus.toLowerCase()}`,
        wompi_event_id: correction.wompi_event_id,
        status: documentStatus,
        codigo_generacion: String(identification.codigoGeneracion),
        numero_control: String(identification.numeroControl),
        plain_json: JSON.stringify(plainDocument),
        signed_jws: documentStatus === "PENDING" ? null : "signed-before-binding-guard",
        sello_recibido: null,
        mh_estado: null,
        accepted_at: null,
        post_accept_finalized_at: null,
        fiscal_operation_claim_id: null,
        fiscal_operation_claimed_at: null,
        fiscal_operation_kind: null
      });
      const event = correctionEvent({
        id: correction.wompi_event_id,
        transaction_id: payload.IdTransaccion,
        raw_body: JSON.stringify(payload),
        processed_at: "2026-07-18T12:00:30.000Z",
        created_document_id: document.id,
        issuance_status: "DOCUMENT_CREATED",
        issuance_attempt_id: correction.issuance_attempt_id,
        control_prefix: "M001P004",
        control_sequence: 83,
        reserved_codigo_generacion: document.codigo_generacion,
        reserved_numero_control: document.numero_control
      });
      insertRow(db.sqlite, "wompi_events", event);
      insertRow(db.sqlite, "dte_documents", document);
      insertRow(db.sqlite, "fiscal_corrections", correction);
      const sign = vi.spyOn(crypto.subtle, "sign");
      const transmit = vi.spyOn(MhClient.prototype, "transmitDte");
      const eventBefore = storedEvent(db, event.id);
      const documentBefore = { ...document };
      const sequenceBefore = nextSequence(db);
      const runtime = correctionRuntime(db);

      const disposition = await consumeCorrectionMessage(
        runtime,
        {
          wompiEventId: String(event.id),
          fiscalCorrectionId: correction.id,
          fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
          issuanceAttemptId: correction.issuance_attempt_id!
        }
      );

      expect(disposition.ack).toHaveBeenCalledTimes(1);
      expect(disposition.retry).not.toHaveBeenCalled();
      expect(storedCorrection(db, correction.id)).toMatchObject({
        status: "FAILED",
        failure_code: "WOMPI_INTENT_QUARANTINED",
        issuance_attempt_id: `issuance_attempt_existing_${documentStatus.toLowerCase()}`,
        processing_claim_id: `correction_processing_existing_${documentStatus.toLowerCase()}`
      });
      expect(storedEvent(db, event.id)).toEqual(eventBefore);
      expect(storedDocument(db, document.id)).toMatchObject({
        ...documentBefore,
        updated_at: expect.any(String),
        fiscal_operation_claim_id: `fiscal_correction_${correction.id}`,
        fiscal_operation_claimed_at: expect.any(String),
        fiscal_operation_kind: "TRANSMISSION",
        fiscal_operation_event_id: null
      });
      expect(nextSequence(db)).toBe(sequenceBefore);
      expect(sign).not.toHaveBeenCalled();
      expect(transmit).not.toHaveBeenCalled();
      expectCorrectionAudits(db, correction.id, "FAILED");

      await new IssuancePipeline(runtime).processDteDocument(document.id);

      expect(transmit).not.toHaveBeenCalled();
    }
  );

  it("preclaims, signs, and transmits a bound legacy PENDING Wompi correction exactly once", async () => {
    const db = await correctionDb();
    const payload = correctionWebhook({
      IdExterno: "di_bound_existing_pending",
      EnlacePago: {
        Id: 987654,
        IdentificadorEnlaceComercio: "di_bound_existing_pending"
      },
      Cliente: {
        ...(correctionWebhook().Cliente ?? {}),
        DocumentoIdentidad: "10000002-7"
      }
    });
    const correction = correctionRecord({
      id: "fiscal_correction_bound_existing_pending",
      wompi_event_id: "wompi_correction_bound_existing_pending",
      issuance_attempt_id: "issuance_attempt_bound_existing_pending",
      processing_claim_id: "correction_processing_bound_existing_pending",
      status: "PROCESSING",
      processing_started_at: "2026-07-18T12:01:00.000Z",
      mh_dispatch_started_at: null
    });
    const intent = makeIntent({
      id: "di_bound_existing_pending",
      wompi_id_enlace: 987654,
      gift_type: "DIEZMO"
    });
    const plainDocument = buildCorrectedWompiCandidate({
      payload,
      intent,
      correction: correctionReceptor(),
      config: emisorConfig(),
      sequence: 84,
      environment: "00"
    });
    const identification = plainDocument.identificacion as Record<string, unknown>;
    const document = testDocument({
      id: "dte_correction_bound_existing_pending",
      wompi_event_id: correction.wompi_event_id,
      status: "PENDING",
      codigo_generacion: String(identification.codigoGeneracion),
      numero_control: String(identification.numeroControl),
      plain_json: JSON.stringify(plainDocument),
      signed_jws: null,
      sello_recibido: null,
      mh_estado: null,
      accepted_at: null,
      post_accept_finalized_at: null,
      fiscal_operation_claim_id: null,
      fiscal_operation_claimed_at: null,
      fiscal_operation_kind: null
    });
    const event = correctionEvent({
      id: correction.wompi_event_id,
      transaction_id: payload.IdTransaccion,
      raw_body: JSON.stringify(payload),
      processed_at: "2026-07-18T12:00:30.000Z",
      created_document_id: document.id,
      issuance_status: "DOCUMENT_CREATED",
      issuance_attempt_id: correction.issuance_attempt_id,
      control_prefix: "M001P004",
      control_sequence: 84,
      reserved_codigo_generacion: document.codigo_generacion,
      reserved_numero_control: document.numero_control
    });
    insertRow(db.sqlite, "donation_intents", intent);
    insertRow(db.sqlite, "wompi_events", event);
    insertRow(db.sqlite, "dte_documents", document);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const claimedForSigning: unknown[] = [];
    db.d1.pauseBefore(RECORD_SIGNATURE, () => {
      claimedForSigning.push(storedDocument(db, document.id).fiscal_operation_claim_id);
    });
    const runtime = correctionRuntime(db);
    runtime.MH_CERT_XML = await generatedCertificateXml("cert-password");
    runtime.MH_CERT_PASSWORD = "cert-password";
    const sign = vi.spyOn(crypto.subtle, "sign");
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte").mockResolvedValue({
      accepted: true,
      estado: "PROCESADO",
      selloRecibido: "SELLO-BOUND-EXISTING-PENDING",
      observaciones: [],
      raw: { estado: "PROCESADO" }
    });

    const disposition = await consumeCorrectionMessage(runtime, {
      wompiEventId: String(event.id),
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      issuanceAttemptId: correction.issuance_attempt_id!
    });

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(claimedForSigning).toEqual([`fiscal_correction_${correction.id}`]);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(transmit).toHaveBeenCalledTimes(1);
    expect(storedCorrection(db, correction.id)).toMatchObject({
      status: "ACCEPTED",
      failure_code: null,
      failure_message: null,
      completed_at: expect.any(String)
    });
    expect(storedDocument(db, document.id)).toMatchObject({
      status: "ACCEPTED",
      signed_jws: expect.any(String),
      sello_recibido: "SELLO-BOUND-EXISTING-PENDING",
      fiscal_operation_claim_id: null,
      fiscal_operation_claimed_at: null,
      fiscal_operation_kind: null,
      fiscal_operation_event_id: null
    });
    expectCorrectionAudits(db, correction.id, "ACCEPTED");
  });

  it.each([
    {
      label: "corrected receptor",
      persistedCorrection: correctionReceptor({ nombre: "Receptor persistido distinto" }),
      persistedGiftType: "DIEZMO",
      currentGiftType: "DIEZMO"
    },
    {
      label: "bound gift type",
      persistedCorrection: correctionReceptor(),
      persistedGiftType: "DIEZMO",
      currentGiftType: "OFRENDA"
    }
  ] as const)(
    "quarantines an existing PENDING Wompi correction whose $label no longer matches",
    async ({ label, persistedCorrection, persistedGiftType, currentGiftType }) => {
      const suffix = label.replaceAll(" ", "_");
      const intentId = `di_mismatched_${suffix}`;
      const db = await correctionDb();
      const payload = correctionWebhook({
        IdExterno: intentId,
        EnlacePago: {
          Id: 987654,
          IdentificadorEnlaceComercio: intentId
        },
        Cliente: {
          ...(correctionWebhook().Cliente ?? {}),
          DocumentoIdentidad: "10000002-7"
        }
      });
      const correction = correctionRecord({
        id: `fiscal_correction_mismatched_${suffix}`,
        wompi_event_id: `wompi_correction_mismatched_${suffix}`,
        issuance_attempt_id: `issuance_attempt_mismatched_${suffix}`,
        processing_claim_id: `correction_processing_mismatched_${suffix}`,
        status: "PROCESSING",
        processing_started_at: "2026-07-18T12:01:00.000Z",
        mh_dispatch_started_at: null
      });
      const currentIntent = makeIntent({
        id: intentId,
        wompi_id_enlace: 987654,
        gift_type: currentGiftType
      });
      const persistedDocument = buildCorrectedWompiCandidate({
        payload,
        intent: {
          ...currentIntent,
          gift_type: persistedGiftType
        },
        correction: persistedCorrection,
        config: emisorConfig(),
        sequence: 85,
        environment: "00"
      });
      const identification = persistedDocument.identificacion as Record<string, unknown>;
      const document = testDocument({
        id: `dte_correction_mismatched_${suffix}`,
        wompi_event_id: correction.wompi_event_id,
        status: "PENDING",
        codigo_generacion: String(identification.codigoGeneracion),
        numero_control: String(identification.numeroControl),
        plain_json: JSON.stringify(persistedDocument),
        signed_jws: null,
        sello_recibido: null,
        mh_estado: null,
        accepted_at: null,
        post_accept_finalized_at: null,
        fiscal_operation_claim_id: null,
        fiscal_operation_claimed_at: null,
        fiscal_operation_kind: null
      });
      const event = correctionEvent({
        id: correction.wompi_event_id,
        transaction_id: payload.IdTransaccion,
        raw_body: JSON.stringify(payload),
        processed_at: "2026-07-18T12:00:30.000Z",
        created_document_id: document.id,
        issuance_status: "DOCUMENT_CREATED",
        issuance_attempt_id: correction.issuance_attempt_id,
        control_prefix: "M001P004",
        control_sequence: 85,
        reserved_codigo_generacion: document.codigo_generacion,
        reserved_numero_control: document.numero_control
      });
      insertRow(db.sqlite, "donation_intents", currentIntent);
      insertRow(db.sqlite, "wompi_events", event);
      insertRow(db.sqlite, "dte_documents", document);
      insertRow(db.sqlite, "fiscal_corrections", correction);
      const runtime = correctionRuntime(db);
      runtime.MH_CERT_XML = await generatedCertificateXml("cert-password");
      runtime.MH_CERT_PASSWORD = "cert-password";
      const sign = vi.spyOn(crypto.subtle, "sign");
      const transmit = vi.spyOn(MhClient.prototype, "transmitDte").mockResolvedValue({
        accepted: true,
        estado: "PROCESADO",
        selloRecibido: "MUST-NOT-TRANSMIT",
        observaciones: [],
        raw: { estado: "PROCESADO" }
      });

      const disposition = await consumeCorrectionMessage(runtime, {
        wompiEventId: String(event.id),
        fiscalCorrectionId: correction.id,
        fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
        issuanceAttemptId: correction.issuance_attempt_id!
      });

      expect(disposition.ack).toHaveBeenCalledTimes(1);
      expect(disposition.retry).not.toHaveBeenCalled();
      expect(storedCorrection(db, correction.id)).toMatchObject({
        status: "FAILED",
        failure_code: "FISCAL_CORRECTION_EXISTING_DOCUMENT_MISMATCH",
        completed_at: expect.any(String)
      });
      expect(storedDocument(db, document.id)).toMatchObject({
        status: "PENDING",
        signed_jws: null,
        sello_recibido: null,
        fiscal_operation_claim_id: `fiscal_correction_${correction.id}`,
        fiscal_operation_claimed_at: expect.any(String),
        fiscal_operation_kind: "TRANSMISSION",
        fiscal_operation_event_id: null
      });
      expect(sign).not.toHaveBeenCalled();
      expect(transmit).not.toHaveBeenCalled();
      expectCorrectionAudits(db, correction.id, "FAILED");
    }
  );

  it("issues a corrected pre-CDE Wompi failure with its existing reservation", async () => {
    const db = await correctionDb();
    setNextSequence(db, 42);
    const codigoGeneracion = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
    const numeroControl = "DTE-15-M001P004-000000000000041";
    const event = insertRow(db.sqlite, "wompi_events", correctionEvent(
      reservationOf({ codigo_generacion: codigoGeneracion, numero_control: numeroControl })
    ));
    const { sent, queue } = captureQueue();
    const runtime = correctionRuntime(db, queue);
    runtime.EMISOR_CONFIG_JSON = JSON.stringify({
      ...emisorConfig(),
      controlPrefix: "M009P009"
    });
    runtime.MH_CERT_XML = await generatedCertificateXml("cert-password");
    runtime.MH_CERT_PASSWORD = "cert-password";

    const response = await worker.fetch(correctionRequest(
      db,
      `/api/wompi-events/${String(event.id)}/correct-and-retry`,
      {
        correctionRequestId: "11111111-1111-4111-8111-111111111111",
        receptor: correctionReceptor()
      }
    ), runtime);
    expect(response.status).toBe(202);
    expect(sent).toHaveLength(1);
    const disposition = await consumeCorrectionMessage(runtime, sent[0]);

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    const correction = onlyCorrection(db);
    expect(correction).toMatchObject({
      status: "ACCEPTED",
      failure_code: null,
      failure_message: null
    });
    const created = onlyDocument(db);
    expect(created.numero_control).toBe(numeroControl);
    expect(created.codigo_generacion).toBe(codigoGeneracion);
    expect(JSON.parse(created.plain_json).receptor.numDocumento).toBe("100000027");
    expect(storedRows(db.sqlite, "document_sequences")).toEqual([
      { environment: "00", control_prefix: "M001P004", next_value: 42 }
    ]);
    expect(storedEvent(db, event.id).raw_body).toBe(event.raw_body);
    const changedFields = JSON.parse(correction.changed_fields_json) as string[];
    expect(changedFields).toContain("numDocumento");
    expectCorrectionAudits(db, correction.id, "ACCEPTED", changedFields);
  });

  it("validates before allocating one reservation for a corrected event without identifiers", async () => {
    const db = await correctionDb();
    setNextSequence(db, 51);
    const correction = correctionRecord({
      id: "fiscal_correction_unreserved",
      wompi_event_id: "wompi_correction_unreserved",
      issuance_attempt_id: "issuance_attempt_unreserved",
      processing_claim_id: "correction_processing_unreserved"
    });
    const event = correctionEvent({
      id: correction.wompi_event_id,
      processed_at: null,
      issuance_status: "RETRY_QUEUED",
      issuance_attempt_id: correction.issuance_attempt_id,
      control_prefix: null,
      control_sequence: null,
      reserved_numero_control: null,
      reserved_codigo_generacion: null
    });
    insertRow(db.sqlite, "wompi_events", event);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte");
    const runtime = correctionRuntime(db);
    runtime.MH_CERT_XML = await generatedCertificateXml("cert-password");
    runtime.MH_CERT_PASSWORD = "cert-password";
    const sequenceBefore = nextSequence(db);

    const disposition = await consumeCorrectionMessage(runtime, {
      wompiEventId: String(event.id),
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      issuanceAttemptId: correction.issuance_attempt_id!
    });

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(storedCorrection(db, correction.id).status).toBe("ACCEPTED");
    expect(nextSequence(db)).toBe(sequenceBefore + 1);
    expect(storedRows(db.sqlite, "dte_documents")).toHaveLength(1);
    expect(onlyDocument(db).numero_control).toBe(
      `DTE-15-M001P004-${String(sequenceBefore).padStart(15, "0")}`
    );
    expect(transmit).toHaveBeenCalledTimes(1);
  });

  it("does not allocate when the durable corrected candidate fails validation", async () => {
    const db = await correctionDb();
    setNextSequence(db, 56);
    const correction = correctionRecord({
      id: "fiscal_correction_invalid_candidate",
      wompi_event_id: "wompi_correction_invalid_candidate",
      issuance_attempt_id: "issuance_attempt_invalid_candidate",
      processing_claim_id: "correction_processing_invalid_candidate",
      corrected_receptor_json: JSON.stringify(correctionReceptor({
        numDocumento: "12345678-9"
      }))
    });
    const event = correctionEvent({
      id: correction.wompi_event_id,
      processed_at: null,
      issuance_status: "RETRY_QUEUED",
      issuance_attempt_id: correction.issuance_attempt_id,
      received_at: "2026-07-17T12:00:00.000Z",
      issuance_last_attempt_at: "2026-07-17T12:01:00.000Z",
      control_prefix: null,
      control_sequence: null,
      reserved_numero_control: null,
      reserved_codigo_generacion: null
    });
    insertRow(db.sqlite, "wompi_events", event);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const queued: IssuanceMessage[] = [];
    const sign = vi.spyOn(crypto.subtle, "sign");
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte");
    const runtime = correctionRuntime(db, {
      send: async (message: IssuanceMessage) => queued.push(message)
    } as unknown as Queue<IssuanceMessage>);
    const sequenceBefore = nextSequence(db);

    const disposition = await consumeCorrectionMessage(runtime, {
      wompiEventId: String(event.id),
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      issuanceAttemptId: correction.issuance_attempt_id!
    });

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(storedCorrection(db, correction.id)).toMatchObject({
      status: "FAILED",
      failure_code: "FISCAL_CORRECTION_INVALID_CANDIDATE",
      mh_dispatch_started_at: null
    });
    expect(storedEvent(db, event.id).issuance_claim_id ?? null).toBeNull();
    expect(nextSequence(db)).toBe(sequenceBefore);
    expect(storedRows(db.sqlite, "dte_documents")).toHaveLength(0);
    expect(sign).not.toHaveBeenCalled();
    expect(transmit).not.toHaveBeenCalled();

    await new IssuancePipeline(runtime).sweepStalledWompiEvents();

    expect(queued).toHaveLength(0);
    expect(storedEvent(db, event.id)).toMatchObject({
      issuance_status: "FAILED",
      processed_at: expect.any(String),
      issuance_attempt_id: null,
      issuance_claim_id: null
    });
  });

  it("acks a duplicate correction delivery without allocating or transmitting twice", async () => {
    const db = await correctionDb();
    setNextSequence(db, 61);
    const correction = correctionRecord({
      id: "fiscal_correction_duplicate",
      wompi_event_id: "wompi_correction_duplicate",
      issuance_attempt_id: "issuance_attempt_duplicate",
      processing_claim_id: "correction_processing_duplicate"
    });
    const event = correctionEvent({
      id: correction.wompi_event_id,
      processed_at: null,
      issuance_status: "RETRY_QUEUED",
      issuance_attempt_id: correction.issuance_attempt_id,
      control_prefix: null,
      control_sequence: null,
      reserved_numero_control: null,
      reserved_codigo_generacion: null
    });
    insertRow(db.sqlite, "wompi_events", event);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte");
    const runtime = correctionRuntime(db);
    runtime.MH_CERT_XML = await generatedCertificateXml("cert-password");
    runtime.MH_CERT_PASSWORD = "cert-password";
    const body: IssuanceMessage = {
      wompiEventId: String(event.id),
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      issuanceAttemptId: correction.issuance_attempt_id!
    };
    const sequenceBefore = nextSequence(db);

    const first = await consumeCorrectionMessage(runtime, body, "msg_correction_duplicate_1");
    const second = await consumeCorrectionMessage(runtime, body, "msg_correction_duplicate_2");

    expect(first.ack).toHaveBeenCalledTimes(1);
    expect(second.ack).toHaveBeenCalledTimes(1);
    expect(first.retry).not.toHaveBeenCalled();
    expect(second.retry).not.toHaveBeenCalled();
    expect(storedCorrection(db, correction.id).status).toBe("ACCEPTED");
    expect(nextSequence(db)).toBe(sequenceBefore + 1);
    expect(storedRows(db.sqlite, "dte_documents")).toHaveLength(1);
    expect(transmit).toHaveBeenCalledTimes(1);
  });

  it("allows only the correction CAS winner to transmit under concurrent delivery", async () => {
    const db = await correctionDb();
    const correction = correctionRecord({
      id: "fiscal_correction_concurrent_dispatch",
      wompi_event_id: "wompi_correction_concurrent_dispatch",
      issuance_attempt_id: "issuance_attempt_concurrent_dispatch",
      processing_claim_id: "correction_processing_concurrent_dispatch",
      status: "PROCESSING",
      processing_started_at: "2026-07-18T12:01:00.000Z"
    });
    const payload = correctionWebhook({
      IdExterno: "di_concurrent_correction",
      EnlacePago: {
        Id: 987655,
        IdentificadorEnlaceComercio: "di_concurrent_correction"
      },
      IdTransaccion: "wompi_correction_concurrent_dispatch_tx",
      Cliente: {
        ...(correctionWebhook().Cliente ?? {}),
        DocumentoIdentidad: "10000002-7"
      }
    });
    const intent = insertRow(db.sqlite, "donation_intents", makeIntent({
      id: "di_concurrent_correction",
      wompi_id_enlace: 987655,
      gift_type: "DIEZMO"
    }));
    const plainDocument = buildCorrectedWompiCandidate({
      payload,
      intent,
      correction: correctionReceptor(),
      config: emisorConfig(),
      sequence: 62,
      environment: "00"
    });
    const identifiers = (plainDocument.identificacion ?? {}) as Record<string, unknown>;
    const document = testDocument({
      id: "dte_correction_concurrent_dispatch",
      wompi_event_id: correction.wompi_event_id,
      status: "SIGNED",
      plain_json: JSON.stringify(plainDocument),
      signed_jws: "signed-corrected-document",
      sello_recibido: null,
      mh_estado: null,
      accepted_at: null,
      post_accept_finalized_at: null,
      codigo_generacion: String(identifiers.codigoGeneracion),
      numero_control: String(identifiers.numeroControl),
      fiscal_operation_claim_id: `fiscal_correction_${correction.id}`,
      fiscal_operation_claimed_at: "2026-07-18T12:02:01.000Z",
      fiscal_operation_kind: "TRANSMISSION"
    });
    const event = insertRow(db.sqlite, "wompi_events", correctionEvent({
      id: correction.wompi_event_id,
      transaction_id: payload.IdTransaccion,
      raw_body: JSON.stringify(payload),
      processed_at: "2026-07-18T12:02:00.000Z",
      created_document_id: document.id,
      issuance_status: "DOCUMENT_CREATED",
      issuance_attempt_id: correction.issuance_attempt_id,
      ...reservationOf(document)
    }));
    insertRow(db.sqlite, "dte_documents", document);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    // Neither delivery may record its dispatch until both are about to.
    let release!: () => void;
    const bothArrived = new Promise<void>((resolve) => { release = resolve; });
    let arrivals = 0;
    db.d1.pauseBefore(RECORD_DISPATCH, () => {
      arrivals += 1;
      if (arrivals === 2) release();
      return bothArrived;
    }, { times: 2 });
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte").mockResolvedValue({
      accepted: true,
      estado: "PROCESADO",
      selloRecibido: "SELLO-CONCURRENT-CORRECTION",
      observaciones: [],
      raw: { estado: "PROCESADO" }
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const runtime = correctionRuntime(db);
    const body: IssuanceMessage = {
      wompiEventId: String(event.id),
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      issuanceAttemptId: correction.issuance_attempt_id!
    };

    const [first, second] = await Promise.all([
      consumeCorrectionMessage(runtime, body, "msg_correction_concurrent_1"),
      consumeCorrectionMessage(runtime, body, "msg_correction_concurrent_2")
    ]);

    expect(transmit).toHaveBeenCalledTimes(1);
    expect(first.ack.mock.calls.length + second.ack.mock.calls.length).toBe(1);
    expect(first.retry.mock.calls.length + second.retry.mock.calls.length).toBe(1);
    expect(storedCorrection(db, correction.id)).toMatchObject({
      status: "ACCEPTED",
      mh_dispatch_started_at: expect.any(String)
    });
    expect(onlyDocument(db)).toMatchObject({
      status: "ACCEPTED",
      sello_recibido: "SELLO-CONCURRENT-CORRECTION"
    });
  });

  it("keeps a durable MH acceptance when post-accept bookkeeping throws", async () => {
    const db = await correctionDb();
    const correction = correctionRecord({
      id: "fiscal_correction_post_accept_failure",
      wompi_event_id: "wompi_correction_post_accept_failure",
      issuance_attempt_id: "issuance_attempt_post_accept_failure",
      processing_claim_id: "correction_processing_post_accept_failure"
    });
    const event = correctionEvent({
      id: correction.wompi_event_id,
      processed_at: null,
      issuance_status: "RETRY_QUEUED",
      issuance_attempt_id: correction.issuance_attempt_id
    });
    insertRow(db.sqlite, "wompi_events", event);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    db.d1.failOn(CLAIM_POST_ACCEPT);
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte");
    const runtime = correctionRuntime(db);
    runtime.MH_CERT_XML = await generatedCertificateXml("cert-password");
    runtime.MH_CERT_PASSWORD = "cert-password";

    const disposition = await consumeCorrectionMessage(runtime, {
      wompiEventId: String(event.id),
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      issuanceAttemptId: correction.issuance_attempt_id!
    });

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(transmit).toHaveBeenCalledTimes(1);
    expect(onlyDocument(db)).toMatchObject({
      status: "ACCEPTED",
      post_accept_finalized_at: null
    });
    expect(storedCorrection(db, correction.id).status).toBe("ACCEPTED");
    expectCorrectionAudits(db, correction.id, "ACCEPTED");
  });

  it("acks missing or stale correction ownership without allocating, signing, or transmitting", async () => {
    const db = await correctionDb();
    setNextSequence(db, 71);
    const correction = correctionRecord({
      id: "fiscal_correction_stale_ownership",
      wompi_event_id: "wompi_correction_stale_ownership",
      issuance_attempt_id: "issuance_attempt_owned",
      processing_claim_id: "correction_processing_owned"
    });
    const event = correctionEvent({
      id: correction.wompi_event_id,
      processed_at: null,
      issuance_status: "RETRY_QUEUED",
      issuance_attempt_id: correction.issuance_attempt_id,
      control_prefix: null,
      control_sequence: null,
      reserved_numero_control: null,
      reserved_codigo_generacion: null
    });
    insertRow(db.sqlite, "wompi_events", event);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const sign = vi.spyOn(crypto.subtle, "sign");
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const runtime = correctionRuntime(db);
    const sequenceBefore = nextSequence(db);
    const messages: IssuanceMessage[] = [
      {
        wompiEventId: String(event.id),
        fiscalCorrectionId: correction.id,
        issuanceAttemptId: correction.issuance_attempt_id!
      },
      {
        wompiEventId: String(event.id),
        fiscalCorrectionId: correction.id,
        fiscalCorrectionProcessingClaimId: "correction_processing_stale",
        issuanceAttemptId: correction.issuance_attempt_id!
      },
      {
        wompiEventId: String(event.id),
        fiscalCorrectionId: correction.id,
        fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
        issuanceAttemptId: "issuance_attempt_stale"
      },
      {
        wompiEventId: String(event.id),
        fiscalCorrectionId: correction.id,
        fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
        issuanceAttemptId: correction.issuance_attempt_id!,
        fiscalClaimId: "unexpected_fiscal_claim"
      }
    ];

    const dispositions = [];
    for (const [index, message] of messages.entries()) {
      dispositions.push(await consumeCorrectionMessage(
        runtime,
        message,
        `msg_correction_stale_${index}`
      ));
    }

    for (const disposition of dispositions) {
      expect(disposition.ack).toHaveBeenCalledTimes(1);
      expect(disposition.retry).not.toHaveBeenCalled();
    }
    expect(storedCorrection(db, correction.id).status).toBe("QUEUED");
    expect(storedEvent(db, event.id).issuance_claim_id ?? null).toBeNull();
    expect(nextSequence(db)).toBe(sequenceBefore);
    expect(storedRows(db.sqlite, "dte_documents")).toHaveLength(0);
    expect(sign).not.toHaveBeenCalled();
    expect(transmit).not.toHaveBeenCalled();
  });

  it("finalizes a corrected CDE rejected by MH as REJECTED", async () => {
    const db = await correctionDb();
    const correction = correctionRecord({
      id: "fiscal_correction_rejected",
      wompi_event_id: "wompi_correction_rejected",
      issuance_attempt_id: "issuance_attempt_rejected",
      processing_claim_id: "correction_processing_rejected"
    });
    const event = correctionEvent({
      id: correction.wompi_event_id,
      processed_at: null,
      issuance_status: "RETRY_QUEUED",
      issuance_attempt_id: correction.issuance_attempt_id
    });
    insertRow(db.sqlite, "wompi_events", event);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte").mockImplementation(async () => {
      expect(storedCorrection(db, correction.id).mh_dispatch_started_at).toBeTruthy();
      return {
        accepted: false,
        estado: "RECHAZADO",
        selloRecibido: null,
        observaciones: ["#/receptor/numDocumento rechazado"],
        raw: { estado: "RECHAZADO" }
      };
    });
    const runtime = correctionRuntime(db);
    runtime.MH_CERT_XML = await generatedCertificateXml("cert-password");
    runtime.MH_CERT_PASSWORD = "cert-password";

    const disposition = await consumeCorrectionMessage(runtime, {
      wompiEventId: String(event.id),
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      issuanceAttemptId: correction.issuance_attempt_id!
    });

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(transmit).toHaveBeenCalledTimes(1);
    expect(storedCorrection(db, correction.id).status).toBe("REJECTED");
    expect(storedCorrection(db, correction.id).mh_dispatch_started_at).toBeTruthy();
    expect(onlyDocument(db)).toMatchObject({
      status: "REJECTED",
      fiscal_operation_claim_id: null
    });
    expectCorrectionAudits(db, correction.id, "REJECTED");
  });

  it.each(["ACCEPTED", "REJECTED"] as const)(
    "recovers a known %s correction when terminal DTE persistence is followed by a finalization crash",
    async (terminalStatus) => {
      const db = await correctionDb();
      const suffix = terminalStatus.toLowerCase();
      const correction = correctionRecord({
        id: `fiscal_correction_terminal_crash_${suffix}`,
        wompi_event_id: `wompi_correction_terminal_crash_${suffix}`,
        issuance_attempt_id: `issuance_attempt_terminal_crash_${suffix}`,
        processing_claim_id: `correction_processing_terminal_crash_${suffix}`
      });
      const event = correctionEvent({
        id: correction.wompi_event_id,
        processed_at: null,
        issuance_status: "RETRY_QUEUED",
        issuance_attempt_id: correction.issuance_attempt_id
      });
      insertRow(db.sqlite, "wompi_events", event);
      insertRow(db.sqlite, "fiscal_corrections", correction);
      db.d1.failOn(FINALIZE_CORRECTION);
      const transmit = vi.spyOn(MhClient.prototype, "transmitDte")
        .mockResolvedValue({
          accepted: terminalStatus === "ACCEPTED",
          estado: terminalStatus === "ACCEPTED" ? "PROCESADO" : "RECHAZADO",
          selloRecibido:
            terminalStatus === "ACCEPTED" ? `SELLO-${suffix}` : null,
          observaciones:
            terminalStatus === "ACCEPTED" ? [] : ["Rechazo conocido"],
          raw: { estado: terminalStatus }
        });
      const runtime = correctionRuntime(db);
      runtime.MH_CERT_XML = await generatedCertificateXml("cert-password");
      runtime.MH_CERT_PASSWORD = "cert-password";

      const disposition = await consumeCorrectionMessage(runtime, {
        wompiEventId: String(event.id),
        fiscalCorrectionId: correction.id,
        fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
        issuanceAttemptId: correction.issuance_attempt_id!
      });

      expect(disposition.ack).toHaveBeenCalledTimes(1);
      expect(disposition.retry).not.toHaveBeenCalled();
      expect(transmit).toHaveBeenCalledTimes(1);
      expect(storedCorrection(db, correction.id).status).toBe(terminalStatus);
      expect(onlyDocument(db)).toMatchObject({
        status: terminalStatus,
        fiscal_operation_claim_id: null
      });
      expectCorrectionAudits(db, correction.id, terminalStatus);
    }
  );

  it("marks a proven MH pre-dispatch correction failure FAILED and defers its CDE", async () => {
    const db = await correctionDb();
    const correction = correctionRecord({
      id: "fiscal_correction_pre_dispatch",
      wompi_event_id: "wompi_correction_pre_dispatch",
      issuance_attempt_id: "issuance_attempt_pre_dispatch",
      processing_claim_id: "correction_processing_pre_dispatch"
    });
    const event = correctionEvent({
      id: correction.wompi_event_id,
      processed_at: null,
      issuance_status: "RETRY_QUEUED",
      issuance_attempt_id: correction.issuance_attempt_id
    });
    insertRow(db.sqlite, "wompi_events", event);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte").mockRejectedValue(
      new MhPreDispatchError("MH auth unavailable", new Error("auth unavailable"))
    );
    const runtime = correctionRuntime(db);
    runtime.MH_CERT_XML = await generatedCertificateXml("cert-password");
    runtime.MH_CERT_PASSWORD = "cert-password";

    const disposition = await consumeCorrectionMessage(runtime, {
      wompiEventId: String(event.id),
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      issuanceAttemptId: correction.issuance_attempt_id!
    });

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(transmit).toHaveBeenCalledTimes(1);
    expect(storedCorrection(db, correction.id)).toMatchObject({
      status: "FAILED",
      mh_dispatch_started_at: null,
      failure_code: "MH_PRE_DISPATCH_ERROR"
    });
    expect(onlyDocument(db)).toMatchObject({
      status: "SIGNED",
      transmission_deferred_at: expect.any(String),
      fiscal_operation_claim_id: null
    });
    expectCorrectionAudits(db, correction.id, "FAILED");
  });

  it("keeps an ambiguous corrected MH dispatch claimed and REVIEW_REQUIRED", async () => {
    const db = await correctionDb();
    const correction = correctionRecord({
      id: "fiscal_correction_uncertain",
      wompi_event_id: "wompi_correction_uncertain",
      issuance_attempt_id: "issuance_attempt_uncertain",
      processing_claim_id: "correction_processing_uncertain"
    });
    const event = correctionEvent({
      id: correction.wompi_event_id,
      processed_at: null,
      issuance_status: "RETRY_QUEUED",
      issuance_attempt_id: correction.issuance_attempt_id
    });
    insertRow(db.sqlite, "wompi_events", event);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte").mockImplementation(async () => {
      expect(storedCorrection(db, correction.id).mh_dispatch_started_at).toBeTruthy();
      throw new Error("connection reset after request write");
    });
    const runtime = correctionRuntime(db);
    runtime.MH_CERT_XML = await generatedCertificateXml("cert-password");
    runtime.MH_CERT_PASSWORD = "cert-password";

    const disposition = await consumeCorrectionMessage(runtime, {
      wompiEventId: String(event.id),
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      issuanceAttemptId: correction.issuance_attempt_id!
    });

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(transmit).toHaveBeenCalledTimes(1);
    expect(storedCorrection(db, correction.id)).toMatchObject({
      status: "REVIEW_REQUIRED",
      mh_dispatch_started_at: expect.any(String),
      failure_code: "MH_DISPATCH_UNCERTAIN"
    });
    expect(onlyDocument(db)).toMatchObject({
      status: "SIGNED",
      fiscal_operation_claim_id: `fiscal_correction_${correction.id}`,
      fiscal_operation_kind: "TRANSMISSION"
    });
    expectCorrectionAudits(db, correction.id, "REVIEW_REQUIRED");
  });

  it("turns a redelivered post-boundary PROCESSING correction into REVIEW_REQUIRED", async () => {
    const db = await correctionDb();
    const documentId = "dte_correction_post_boundary_redelivery";
    const correction = correctionRecord({
      id: "fiscal_correction_post_boundary_redelivery",
      wompi_event_id: "wompi_correction_post_boundary_redelivery",
      issuance_attempt_id: "issuance_attempt_post_boundary_redelivery",
      processing_claim_id: "correction_processing_post_boundary_redelivery",
      status: "PROCESSING",
      processing_started_at: "2026-07-18T12:01:00.000Z",
      mh_dispatch_started_at: "2026-07-18T12:02:00.000Z"
    });
    const event = correctionEvent({
      id: correction.wompi_event_id,
      processed_at: "2026-07-18T12:01:30.000Z",
      created_document_id: documentId,
      issuance_status: "DOCUMENT_CREATED",
      issuance_attempt_id: correction.issuance_attempt_id
    });
    insertRow(db.sqlite, "wompi_events", event);
    insertRow(db.sqlite, "dte_documents", testDocument({
      id: documentId,
      wompi_event_id: String(correction.wompi_event_id),
      status: "SIGNED",
      signed_jws: "signed-post-boundary-correction",
      fiscal_operation_claim_id: `fiscal_correction_${correction.id}`,
      fiscal_operation_claimed_at: "2026-07-18T12:01:59.000Z",
      fiscal_operation_kind: "TRANSMISSION"
    }));
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte");
    const runtime = correctionRuntime(db);

    const disposition = await consumeCorrectionMessage(runtime, {
      wompiEventId: String(event.id),
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      issuanceAttemptId: correction.issuance_attempt_id!
    });

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(transmit).not.toHaveBeenCalled();
    expect(storedCorrection(db, correction.id)).toMatchObject({
      status: "REVIEW_REQUIRED",
      mh_dispatch_started_at: "2026-07-18T12:02:00.000Z",
      failure_code: "MH_DISPATCH_UNCERTAIN"
    });
  });

  it.each(["ACCEPTED", "REJECTED"] as const)(
    "finalizes a redelivered post-boundary correction from its durable %s DTE without redispatching",
    async (terminalStatus) => {
      const db = await correctionDb();
      const suffix = terminalStatus.toLowerCase();
      const documentId = `dte_correction_terminal_redelivery_${suffix}`;
      const correction = correctionRecord({
        id: `fiscal_correction_terminal_redelivery_${suffix}`,
        wompi_event_id: `wompi_correction_terminal_redelivery_${suffix}`,
        issuance_attempt_id: `issuance_attempt_terminal_redelivery_${suffix}`,
        processing_claim_id: `correction_processing_terminal_redelivery_${suffix}`,
        status: "PROCESSING",
        processing_started_at: "2026-07-18T12:01:00.000Z",
        mh_dispatch_started_at: "2026-07-18T12:02:00.000Z"
      });
      const document = testDocument({
        id: documentId,
        wompi_event_id: String(correction.wompi_event_id),
        status: terminalStatus,
        signed_jws: `signed-terminal-redelivery-${suffix}`,
        fiscal_operation_claim_id: null,
        fiscal_operation_claimed_at: null,
        fiscal_operation_kind: null,
        post_accept_finalized_at:
          terminalStatus === "ACCEPTED" ? "2026-07-18T12:03:00.000Z" : null
      });
      const event = correctionEvent({
        id: correction.wompi_event_id,
        processed_at: "2026-07-18T12:01:30.000Z",
        created_document_id: documentId,
        issuance_status: "DOCUMENT_CREATED",
        issuance_attempt_id: correction.issuance_attempt_id,
        ...reservationOf(document)
      });
      insertRow(db.sqlite, "wompi_events", event);
      insertRow(db.sqlite, "dte_documents", document);
      insertRow(db.sqlite, "fiscal_corrections", correction);
      const transmit = vi.spyOn(MhClient.prototype, "transmitDte");
      const runtime = correctionRuntime(db);

      const disposition = await consumeCorrectionMessage(runtime, {
        wompiEventId: String(event.id),
        fiscalCorrectionId: correction.id,
        fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
        issuanceAttemptId: correction.issuance_attempt_id!
      });

      expect(disposition.ack).toHaveBeenCalledTimes(1);
      expect(disposition.retry).not.toHaveBeenCalled();
      expect(transmit).not.toHaveBeenCalled();
      expect(storedCorrection(db, correction.id)).toMatchObject({
        status: terminalStatus,
        mh_dispatch_started_at: "2026-07-18T12:02:00.000Z",
        failure_code: null
      });
      expectCorrectionAudits(db, correction.id, terminalStatus);
    }
  );

  it("retries token-owned safe pre-dispatch work while its CDE claim is busy", async () => {
    const db = await correctionDb();
    const correction = correctionRecord({
      id: "fiscal_correction_safe_busy",
      wompi_event_id: "wompi_correction_safe_busy",
      issuance_attempt_id: "issuance_attempt_safe_busy",
      processing_claim_id: "correction_processing_safe_busy",
      status: "PROCESSING",
      processing_started_at: "2026-07-18T12:01:00.000Z"
    });
    const payload = correctionWebhook({
      IdTransaccion: "wompi_correction_safe_busy_tx",
      Cliente: {
        ...(correctionWebhook().Cliente ?? {}),
        DocumentoIdentidad: "10000002-7"
      }
    });
    const document = buildCdeDocument(payload, emisorConfig(), {
      sequence: 81,
      environment: "00",
      issuedAt: new Date(payload.FechaTransaccion)
    });
    const identifiers = (document.identificacion ?? {}) as Record<string, unknown>;
    const event = correctionEvent({
      id: correction.wompi_event_id,
      transaction_id: payload.IdTransaccion,
      raw_body: JSON.stringify(payload),
      processed_at: "2026-07-18T12:02:00.000Z",
      created_document_id: "dte_correction_safe_busy",
      issuance_status: "DOCUMENT_CREATED",
      issuance_attempt_id: correction.issuance_attempt_id
    });
    insertRow(db.sqlite, "wompi_events", event);
    insertRow(db.sqlite, "dte_documents", testDocument({
      id: "dte_correction_safe_busy",
      wompi_event_id: String(event.id),
      status: "SIGNED",
      plain_json: JSON.stringify(document),
      signed_jws: "signed-by-other-owner",
      sello_recibido: null,
      mh_estado: null,
      accepted_at: null,
      codigo_generacion: String(identifiers.codigoGeneracion),
      numero_control: String(identifiers.numeroControl),
      fiscal_operation_claim_id: "foreign-safe-predispatch-claim",
      fiscal_operation_claimed_at: "2026-07-18T12:02:01.000Z",
      fiscal_operation_kind: "TRANSMISSION"
    }));
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const runtime = correctionRuntime(db);

    const disposition = await consumeCorrectionMessage(runtime, {
      wompiEventId: String(event.id),
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      issuanceAttemptId: correction.issuance_attempt_id!
    });

    expect(disposition.ack).not.toHaveBeenCalled();
    expect(disposition.retry).toHaveBeenCalledTimes(1);
    expect(transmit).not.toHaveBeenCalled();
    expect(storedCorrection(db, correction.id)).toMatchObject({
      status: "PROCESSING",
      mh_dispatch_started_at: null
    });
    expect(onlyDocument(db).fiscal_operation_claim_id).toBe("foreign-safe-predispatch-claim");
  });

  it("fences a reserved direct correction before signing after recovery rotates ownership", async () => {
    const db = await correctionDb();
    setNextSequence(db, 89);
    const source = insertRow(db.sqlite, "dte_documents", rejectedCorrectionDocument({
      id: "doc_correction_signing_fence",
      fiscal_operation_claim_id: "fiscal_claim_signing_fence",
      fiscal_operation_claimed_at: "2026-07-18T12:00:00.000Z",
      fiscal_operation_kind: "TRANSMISSION"
    }));
    const correction = insertRow(db.sqlite, "fiscal_corrections", correctionRecord({
      id: "fiscal_correction_signing_fence",
      target_kind: "DTE_DOCUMENT",
      wompi_event_id: null,
      document_id: source.id,
      issuance_attempt_id: null,
      fiscal_claim_id: "fiscal_claim_signing_fence",
      processing_claim_id: "correction_processing_signing_old",
      source_document_snapshot_json: JSON.stringify(source)
    }));
    const runtime = correctionRuntime(db);
    runtime.MH_CERT_XML = await generatedCertificateXml("cert-password");
    runtime.MH_CERT_PASSWORD = "cert-password";
    const sign = vi.spyOn(crypto.subtle, "sign");
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte").mockResolvedValue({
      accepted: true,
      estado: "PROCESADO",
      selloRecibido: "SELLO-SIGNING-FENCE",
      observaciones: [],
      raw: { estado: "PROCESADO" }
    });
    // The old delivery holds its reservation. Recovery hands the correction to a new
    // owner before that delivery renews its lease to sign.
    db.d1.pauseBefore(RENEW_SIGNING_LEASE, async () => {
      const recovered = await new Repository(runtime.DB).recoverFiscalCorrectionProcessingClaim({
        id: correction.id,
        currentProcessingClaimId: "correction_processing_signing_old",
        nextProcessingClaimId: "correction_processing_signing_new",
        staleBefore: "2099-01-01T00:00:00.000Z"
      });
      expect(recovered).toMatchObject({
        processing_claim_id: "correction_processing_signing_new",
        reserved_control_sequence: 89,
        reserved_numero_control: "DTE-15-M001P004-000000000000089"
      });
    });

    const oldDisposition = await consumeCorrectionMessage(runtime, {
      advancedDocumentId: source.id,
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: "correction_processing_signing_old",
      fiscalClaimId: correction.fiscal_claim_id!
    });

    expect(oldDisposition.ack).toHaveBeenCalledTimes(1);
    expect(oldDisposition.retry).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
    expect(transmit).not.toHaveBeenCalled();
    expect(nextSequence(db)).toBe(90);
    expect(storedDocument(db, source.id).status).toBe("REJECTED");

    const newDisposition = await consumeCorrectionMessage(runtime, {
      advancedDocumentId: source.id,
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: "correction_processing_signing_new",
      fiscalClaimId: correction.fiscal_claim_id!
    });
    expect(newDisposition.ack).toHaveBeenCalledTimes(1);
    expect(newDisposition.retry).not.toHaveBeenCalled();
    expect(sign).toHaveBeenCalledTimes(1);
    expect(transmit).toHaveBeenCalledTimes(1);
    expect(nextSequence(db)).toBe(90);
    expect(storedDocument(db, source.id).numero_control).toBe("DTE-15-M001P004-000000000000089");
    expect(storedCorrection(db, correction.id).status).toBe("ACCEPTED");
  });

  it("does not dispatch when a corrected document loses its exact claim before the marker", async () => {
    const db = await correctionDb();
    const source = insertRow(db.sqlite, "dte_documents", rejectedCorrectionDocument({
      id: "doc_correction_dispatch_owner_lost",
      fiscal_operation_claim_id: "fiscal_claim_dispatch_owner_lost",
      fiscal_operation_claimed_at: "2026-07-18T12:00:00.000Z",
      fiscal_operation_kind: "TRANSMISSION"
    }));
    const correction = insertRow(db.sqlite, "fiscal_corrections", correctionRecord({
      id: "fiscal_correction_dispatch_owner_lost",
      target_kind: "DTE_DOCUMENT",
      wompi_event_id: null,
      document_id: source.id,
      issuance_attempt_id: null,
      fiscal_claim_id: "fiscal_claim_dispatch_owner_lost",
      processing_claim_id: "correction_processing_dispatch_owner_lost",
      source_document_snapshot_json: JSON.stringify(source)
    }));
    db.d1.pauseBefore(RECORD_DISPATCH, () => {
      db.sqlite
        .prepare("UPDATE dte_documents SET fiscal_operation_claim_id = ? WHERE id = ?")
        .run("foreign-claim-before-marker", source.id);
    });
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const runtime = correctionRuntime(db);
    runtime.MH_CERT_XML = await generatedCertificateXml("cert-password");
    runtime.MH_CERT_PASSWORD = "cert-password";

    const disposition = await consumeCorrectionMessage(runtime, {
      advancedDocumentId: source.id,
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      fiscalClaimId: correction.fiscal_claim_id!
    });

    expect(disposition.ack).not.toHaveBeenCalled();
    expect(disposition.retry).toHaveBeenCalledTimes(1);
    expect(transmit).not.toHaveBeenCalled();
    expect(storedCorrection(db, correction.id)).toMatchObject({
      status: "PROCESSING",
      mh_dispatch_started_at: null
    });
    const corrected = storedDocument(db, source.id);
    expect(corrected.signed_jws).not.toBe("original.signed.jws");
    expect(corrected.fiscal_operation_claim_id).toBe("foreign-claim-before-marker");
  });

  it("rebuilds a claimed direct rejected document from its immutable snapshot", async () => {
    const db = await correctionDb();
    setNextSequence(db, 91);
    const source = rejectedCorrectionDocument({
      id: "doc_rejected_direct_correction",
      fiscal_operation_claim_id: "fiscal_claim_direct_correction",
      fiscal_operation_claimed_at: "2026-07-18T12:00:00.000Z",
      fiscal_operation_kind: "TRANSMISSION"
    });
    const correction = correctionRecord({
      id: "fiscal_correction_direct_document",
      target_kind: "DTE_DOCUMENT",
      wompi_event_id: null,
      document_id: source.id,
      issuance_attempt_id: null,
      fiscal_claim_id: "fiscal_claim_direct_correction",
      processing_claim_id: "correction_processing_direct_correction",
      corrected_receptor_json: JSON.stringify(correctionReceptor({
        nombre: "Receptor Directo Corregido",
        correo: null
      })),
      source_document_snapshot_json: JSON.stringify(source)
    });
    insertRow(db.sqlite, "dte_documents", source);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte").mockResolvedValue({
      accepted: true,
      estado: "PROCESADO",
      selloRecibido: "SELLO-DIRECT-CORRECTION",
      observaciones: [],
      raw: { estado: "PROCESADO" }
    });
    const runtime = correctionRuntime(db);
    runtime.MH_CERT_XML = await generatedCertificateXml("cert-password");
    runtime.MH_CERT_PASSWORD = "cert-password";
    const original = JSON.parse(source.plain_json) as Record<string, any>;
    const originalIdentifiers = {
      codigoGeneracion: source.codigo_generacion,
      numeroControl: source.numero_control
    };
    const sequenceBefore = nextSequence(db);

    const disposition = await consumeCorrectionMessage(runtime, {
      advancedDocumentId: correction.document_id!,
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      fiscalClaimId: correction.fiscal_claim_id!
    });

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(storedCorrection(db, correction.id).status).toBe("ACCEPTED");
    expect(nextSequence(db)).toBe(sequenceBefore + 1);
    expect(storedRows(db.sqlite, "dte_documents")).toHaveLength(1);
    const updated = onlyDocument(db);
    const corrected = JSON.parse(updated.plain_json) as Record<string, any>;
    expect(updated.id).toBe(source.id);
    expect(updated.wompi_event_id).toBeNull();
    expect(updated.codigo_generacion).not.toBe(originalIdentifiers.codigoGeneracion);
    expect(updated.numero_control).not.toBe(originalIdentifiers.numeroControl);
    expect(corrected.receptor.nombre).toBe("Receptor Directo Corregido");
    expect(corrected.emisor).toEqual(original.emisor);
    expect(corrected.cuerpoDocumento).toEqual(original.cuerpoDocumento);
    expect(corrected.resumen).toEqual(original.resumen);
    expect(corrected.otrosDocumentos).toEqual(original.otrosDocumentos);
    expect(JSON.parse(correction.source_document_snapshot_json!)).toMatchObject({
      codigo_generacion: originalIdentifiers.codigoGeneracion,
      numero_control: originalIdentifiers.numeroControl,
      signed_jws: "original.signed.jws"
    });
    expect(transmit).toHaveBeenCalledWith(expect.objectContaining({
      signedJws: expect.not.stringMatching(/^original\.signed\.jws$/)
    }));
  });

  it("fails a queued production direct correction before reservation, signing, or transmission", async () => {
    const db = await correctionDb();
    setNextSequence(db, 95, "01");
    const source = rejectedProductionCorrectionDocument({
      id: "doc_production_direct_correction",
      fiscal_operation_claim_id: "fiscal_claim_production_direct",
      fiscal_operation_claimed_at: "2026-07-18T12:00:00.000Z",
      fiscal_operation_kind: "TRANSMISSION"
    });
    const correction = correctionRecord({
      id: "fiscal_correction_production_direct",
      target_kind: "DTE_DOCUMENT",
      wompi_event_id: null,
      document_id: source.id,
      environment: "01",
      issuance_attempt_id: null,
      fiscal_claim_id: "fiscal_claim_production_direct",
      processing_claim_id: "correction_processing_production_direct",
      corrected_receptor_json: JSON.stringify(correctionReceptor({
        nombre: "Receptor corregido"
      })),
      source_document_snapshot_json: JSON.stringify(source)
    });
    insertRow(db.sqlite, "dte_documents", source);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const sign = vi.spyOn(crypto.subtle, "sign");
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte");
    const runtime = correctionRuntime(db);
    runtime.APP_ENV = "production";
    const sequenceBefore = nextSequence(db, "01");

    const disposition = await consumeCorrectionMessage(runtime, {
      advancedDocumentId: source.id,
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      fiscalClaimId: correction.fiscal_claim_id!
    });

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(storedCorrection(db, correction.id)).toMatchObject({
      status: "FAILED",
      failure_code: "FISCAL_CORRECTION_DIRECT_GENERATION_DISABLED",
      reserved_numero_control: null
    });
    expect(storedDocument(db, source.id)).toMatchObject({
      status: "REJECTED",
      fiscal_operation_claim_id: null,
      fiscal_operation_claimed_at: null,
      fiscal_operation_kind: null
    });
    expect(nextSequence(db, "01")).toBe(sequenceBefore);
    expect(sign).not.toHaveBeenCalled();
    expect(transmit).not.toHaveBeenCalled();
    expectCorrectionAudits(db, correction.id, "FAILED");
  });

  it("restores and retires a pre-fix signed production direct correction without transmitting", async () => {
    const db = await correctionDb();
    setNextSequence(db, 96, "01");
    const fiscalClaimId = "fiscal_claim_production_signed";
    const rejectedSnapshot = rejectedProductionCorrectionDocument({
      id: "doc_production_signed_correction",
      fiscal_operation_claim_id: null,
      fiscal_operation_claimed_at: null,
      fiscal_operation_kind: null
    });
    const signed = {
      ...rejectedSnapshot,
      codigo_generacion: "96969696-9696-4696-8696-969696969696",
      numero_control: "DTE-15-M001P004-000000000000096",
      status: "SIGNED",
      plain_json: JSON.stringify({
        ...(JSON.parse(rejectedSnapshot.plain_json) as Record<string, unknown>),
        receptor: correctionReceptor({ nombre: "Receptor pre-fix corregido" })
      }),
      signed_jws: "pre-fix-corrected.signed.jws",
      mh_estado: null,
      mh_observaciones_json: "[]",
      fiscal_operation_claim_id: fiscalClaimId,
      fiscal_operation_claimed_at: "2026-07-18T12:00:00.000Z",
      fiscal_operation_kind: "TRANSMISSION"
    } as DteDocumentRecord;
    const correction = correctionRecord({
      id: "fiscal_correction_production_signed",
      target_kind: "DTE_DOCUMENT",
      wompi_event_id: null,
      document_id: signed.id,
      environment: "01",
      status: "PROCESSING",
      processing_started_at: "2026-07-18T12:01:00.000Z",
      issuance_attempt_id: null,
      fiscal_claim_id: fiscalClaimId,
      processing_claim_id: "correction_processing_production_signed",
      reserved_control_prefix: "M001P004",
      reserved_control_sequence: 96,
      reserved_codigo_generacion: signed.codigo_generacion,
      reserved_numero_control: signed.numero_control,
      corrected_receptor_json: JSON.stringify(correctionReceptor({
        nombre: "Receptor pre-fix corregido"
      })),
      source_document_snapshot_json: JSON.stringify(rejectedSnapshot)
    });
    insertRow(db.sqlite, "dte_documents", signed);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const sign = vi.spyOn(crypto.subtle, "sign");
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte").mockResolvedValue({
      accepted: true,
      estado: "PROCESADO",
      selloRecibido: "SHOULD-NOT-TRANSMIT",
      observaciones: [],
      raw: { estado: "PROCESADO" }
    });
    const runtime = correctionRuntime(db);
    runtime.APP_ENV = "production";
    const sequenceBefore = nextSequence(db, "01");

    const disposition = await consumeCorrectionMessage(runtime, {
      advancedDocumentId: signed.id,
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      fiscalClaimId
    });

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(storedCorrection(db, correction.id)).toMatchObject({
      status: "FAILED",
      failure_code: "FISCAL_CORRECTION_DIRECT_GENERATION_DISABLED",
      reserved_numero_control: signed.numero_control
    });
    expect(storedDocument(db, signed.id)).toMatchObject({
      codigo_generacion: rejectedSnapshot.codigo_generacion,
      numero_control: rejectedSnapshot.numero_control,
      status: "REJECTED",
      plain_json: rejectedSnapshot.plain_json,
      signed_jws: rejectedSnapshot.signed_jws,
      mh_estado: rejectedSnapshot.mh_estado,
      mh_observaciones_json: rejectedSnapshot.mh_observaciones_json,
      fiscal_operation_claim_id: null,
      fiscal_operation_claimed_at: null,
      fiscal_operation_kind: null
    });
    expect(nextSequence(db, "01")).toBe(sequenceBefore);
    expect(sign).not.toHaveBeenCalled();
    expect(transmit).not.toHaveBeenCalled();
    expectCorrectionAudits(db, correction.id, "FAILED");
  });

  it("keeps a pre-fix signed production direct correction claimed when guarded restore loses ownership", async () => {
    const db = await correctionDb();
    const fiscalClaimId = "fiscal_claim_production_signed_restore_race";
    const rejectedSnapshot = rejectedProductionCorrectionDocument({
      id: "doc_production_signed_restore_race",
      fiscal_operation_claim_id: null,
      fiscal_operation_claimed_at: null,
      fiscal_operation_kind: null
    });
    const signed = insertRow(db.sqlite, "dte_documents", {
      ...rejectedSnapshot,
      codigo_generacion: "97979797-9797-4797-8797-979797979797",
      numero_control: "DTE-15-M001P004-000000000000097",
      status: "SIGNED",
      signed_jws: "pre-fix-restore-race.signed.jws",
      fiscal_operation_claim_id: fiscalClaimId,
      fiscal_operation_claimed_at: "2026-07-18T12:00:00.000Z",
      fiscal_operation_kind: "TRANSMISSION"
    } as DteDocumentRecord);
    const correction = insertRow(db.sqlite, "fiscal_corrections", correctionRecord({
      id: "fiscal_correction_production_signed_restore_race",
      target_kind: "DTE_DOCUMENT",
      wompi_event_id: null,
      document_id: signed.id,
      environment: "01",
      status: "PROCESSING",
      processing_started_at: "2026-07-18T12:01:00.000Z",
      issuance_attempt_id: null,
      fiscal_claim_id: fiscalClaimId,
      processing_claim_id: "correction_processing_production_signed_restore_race",
      reserved_control_prefix: "M001P004",
      reserved_control_sequence: 97,
      reserved_codigo_generacion: signed.codigo_generacion,
      reserved_numero_control: signed.numero_control,
      source_document_snapshot_json: JSON.stringify(rejectedSnapshot)
    }));
    // A transmission takes the document between the check and the restore.
    db.d1.pauseBefore(RESTORE_REJECTED_DOCUMENT, () => {
      db.sqlite
        .prepare("UPDATE dte_documents SET transmission_claim_id = ? WHERE id = ?")
        .run("transmission_in_progress", signed.id);
    });
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const runtime = correctionRuntime(db);
    runtime.APP_ENV = "production";

    const disposition = await consumeCorrectionMessage(runtime, {
      advancedDocumentId: signed.id,
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      fiscalClaimId
    });

    expect(disposition.ack).not.toHaveBeenCalled();
    expect(disposition.retry).toHaveBeenCalledTimes(1);
    expect(storedCorrection(db, correction.id)).toMatchObject({
      status: "PROCESSING",
      mh_dispatch_started_at: null
    });
    expect(storedDocument(db, signed.id)).toMatchObject({
      status: "SIGNED",
      signed_jws: "pre-fix-restore-race.signed.jws",
      fiscal_operation_claim_id: fiscalClaimId,
      fiscal_operation_kind: "TRANSMISSION"
    });
    expect(transmit).not.toHaveBeenCalled();
  });

  it("rejects a queue-time signed/archive mismatch before reserving identifiers", async () => {
    const db = await correctionDb();
    setNextSequence(db, 96);
    const password = "cert-password";
    const certXml = await generatedCertificateXml(password);
    const source = rejectedCorrectionDocument({
      id: "doc_rejected_tampered_snapshot",
      fiscal_operation_claim_id: "fiscal_claim_tampered_snapshot",
      fiscal_operation_claimed_at: "2026-07-18T12:00:00.000Z",
      fiscal_operation_kind: "TRANSMISSION"
    });
    const signedPayload = JSON.parse(source.plain_json) as Record<string, any>;
    signedPayload.emisor = {
      ...signedPayload.emisor,
      nombre: "EMISOR HISTORICO FIRMADO"
    };
    source.signed_jws = await signMhDocument(signedPayload, certXml, password);
    source.plain_json = JSON.stringify({
      ...signedPayload,
      emisor: {
        ...signedPayload.emisor,
        nombre: "EMISOR ARCHIVADO ALTERADO"
      }
    });
    const correction = correctionRecord({
      id: "fiscal_correction_tampered_snapshot",
      target_kind: "DTE_DOCUMENT",
      wompi_event_id: null,
      document_id: source.id,
      issuance_attempt_id: null,
      fiscal_claim_id: "fiscal_claim_tampered_snapshot",
      processing_claim_id: "correction_processing_tampered_snapshot",
      corrected_receptor_json: JSON.stringify(correctionReceptor({
        nombre: "Receptor corregido"
      })),
      source_document_snapshot_json: JSON.stringify(source)
    });
    insertRow(db.sqlite, "dte_documents", source);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const sign = vi.spyOn(crypto.subtle, "sign");
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte");
    const runtime = correctionRuntime(db);
    runtime.MH_CERT_XML = certXml;
    runtime.MH_CERT_PASSWORD = password;
    const sequenceBefore = nextSequence(db);

    const disposition = await consumeCorrectionMessage(runtime, {
      advancedDocumentId: source.id,
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      fiscalClaimId: correction.fiscal_claim_id!
    });

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(storedCorrection(db, correction.id)).toMatchObject({
      status: "FAILED",
      failure_code: "FISCAL_CORRECTION_INVALID_SOURCE"
    });
    expect(nextSequence(db)).toBe(sequenceBefore);
    expect(sign).not.toHaveBeenCalled();
    expect(transmit).not.toHaveBeenCalled();
  });

  it("preserves Wompi evidence and runs normal accepted finalization in production on the same row", async () => {
    const db = await correctionDb();
    setNextSequence(db, 101, "01");
    const payload = correctionWebhook({
      IdTransaccion: "wompi_rejected_correction_tx",
      Monto: "25.00",
      CodigoAutorizacion: "authorization_original",
      IdExterno: "di_document_correction",
      EnlacePago: {
        Id: 987654,
        IdentificadorEnlaceComercio: "di_document_correction",
        NombreProducto: "Ofrenda"
      },
      Cliente: {
        ...(correctionWebhook().Cliente ?? {}),
        DocumentoIdentidad: "10000002-7",
        EMail: "original@example.org"
      }
    });
    const sourcePlain = buildCdeDocument(payload, emisorConfig(), {
      sequence: 23,
      environment: "01",
      issuedAt: new Date(payload.FechaTransaccion),
      donorOverride: {
        tipoDocumento: "13",
        numDocumento: "10000002-7",
        nombre: "Receptor Wompi Original",
        correo: "original@example.org",
        telefono: "70001111",
        direccion: {
          departamento: "06",
          municipio: "22",
          distrito: "01",
          complemento: "Dirección original"
        },
        codPais: "SV",
        codDomiciliado: 1,
        giftType: "OFRENDA"
      }
    }) as Record<string, any>;
    const sourceIds = sourcePlain.identificacion as Record<string, string>;
    const source = testDocument({
      id: "doc_rejected_wompi_correction",
      wompi_event_id: "wompi_rejected_correction",
      environment: "01",
      status: "REJECTED",
      codigo_generacion: sourceIds.codigoGeneracion,
      numero_control: sourceIds.numeroControl,
      plain_json: JSON.stringify(sourcePlain),
      signed_jws: "original-wompi.signed.jws",
      sello_recibido: null,
      mh_estado: "RECHAZADO",
      mh_observaciones_json: JSON.stringify(["#/receptor/nombre rechazado"]),
      donor_name: "Receptor Wompi Original",
      donor_email: "original@example.org",
      amount_cents: 2500,
      accepted_at: null,
      fiscal_operation_claim_id: "fiscal_claim_wompi_document",
      fiscal_operation_claimed_at: "2026-07-18T12:00:00.000Z",
      fiscal_operation_kind: "TRANSMISSION"
    });
    const correction = correctionRecord({
      id: "fiscal_correction_wompi_document_processing",
      target_kind: "DTE_DOCUMENT",
      wompi_event_id: null,
      document_id: source.id,
      environment: "01",
      issuance_attempt_id: null,
      fiscal_claim_id: "fiscal_claim_wompi_document",
      processing_claim_id: "correction_processing_wompi_document",
      corrected_receptor_json: JSON.stringify(correctionReceptor({
        nombre: "Receptor Wompi Corregido",
        correo: "corrected@example.org"
      })),
      changed_fields_json: JSON.stringify(["nombre", "correo"]),
      source_document_snapshot_json: JSON.stringify(source)
    });
    insertRow(db.sqlite, "wompi_events", correctionEvent({
      id: source.wompi_event_id,
      transaction_id: payload.IdTransaccion,
      raw_body: JSON.stringify(payload),
      environment: "01",
      created_document_id: source.id,
      processed_at: "2026-07-18T12:00:00.000Z",
      issuance_status: "DOCUMENT_CREATED"
    }));
    insertRow(db.sqlite, "dte_documents", source);
    insertRow(db.sqlite, "donation_intents", {
      id: "di_document_correction",
      status: "LINK_CREATED",
      amount_cents: 2500,
      donor_name: null,
      donor_document_type: "13",
      donor_document: "10000002-7",
      donor_email: null,
      donor_phone: "70001111",
      direccion_departamento: "06",
      direccion_municipio: "22",
      direccion_distrito: "01",
      direccion_complemento: "Dirección original",
      donor_pais: null,
      gift_type: "OFRENDA",
      wompi_id_enlace: 987654,
      wompi_url_enlace: "https://s.wompi.sv/987654",
      wompi_url_enlace_largo: "https://pagos.wompi.sv/x",
      document_id: null,
      client_ip: "203.0.113.9",
      datos_token_hash: null,
      paid_at: null,
      created_at: "2026-07-18T11:00:00.000Z",
      updated_at: "2026-07-18T11:00:00.000Z",
      expires_at: "2099-07-18T12:00:00.000Z"
    });
    insertRow(db.sqlite, "fiscal_corrections", correction);
    const transmit = vi.spyOn(MhClient.prototype, "transmitDte").mockResolvedValue({
      accepted: true,
      estado: "PROCESADO",
      selloRecibido: "SELLO-WOMPI-DOCUMENT-CORRECTION",
      observaciones: [],
      raw: { estado: "PROCESADO" }
    });
    const runtime = correctionRuntime(db);
    runtime.APP_ENV = "production";
    runtime.MOCK_EXTERNAL_SERVICES = "false";
    runtime.EMAIL_FROM = "comprobantes@example.org";
    runtime.EMAIL = {
      send: async () => ({ messageId: "production-correction-email" })
    } as SendEmail;
    runtime.MH_CERT_XML = await generatedCertificateXml("cert-password");
    runtime.MH_CERT_PASSWORD = "cert-password";
    const sequenceBefore = nextSequence(db, "01");

    const disposition = await consumeCorrectionMessage(runtime, {
      advancedDocumentId: source.id,
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      fiscalClaimId: correction.fiscal_claim_id!
    });

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(storedCorrection(db, correction.id).status).toBe("ACCEPTED");
    expect(nextSequence(db, "01")).toBe(sequenceBefore + 1);
    expect(storedRows(db.sqlite, "dte_documents")).toHaveLength(1);
    const updated = onlyDocument(db);
    const corrected = JSON.parse(updated.plain_json) as Record<string, any>;
    const snapshot = JSON.parse(correction.source_document_snapshot_json!) as DteDocumentRecord;
    const original = JSON.parse(snapshot.plain_json) as Record<string, any>;
    expect(updated.id).toBe(source.id);
    expect(updated.wompi_event_id).toBe(source.wompi_event_id);
    expect(updated.codigo_generacion).not.toBe(snapshot.codigo_generacion);
    expect(updated.numero_control).not.toBe(snapshot.numero_control);
    expect(snapshot.signed_jws).toBe("original-wompi.signed.jws");
    expect(corrected.receptor).toMatchObject({
      nombre: "Receptor Wompi Corregido",
      correo: "corrected@example.org"
    });
    expect(corrected.resumen).toEqual(original.resumen);
    expect(corrected.cuerpoDocumento).toEqual(original.cuerpoDocumento);
    expect(corrected.otrosDocumentos).toEqual(original.otrosDocumentos);
    expect(corrected.apendice).toEqual(original.apendice);
    expect(transmit).toHaveBeenCalledWith(expect.objectContaining({
      signedJws: expect.not.stringMatching(/^original-wompi\.signed\.jws$/)
    }));
    expect(storedRow(db.sqlite, "donation_intents", "di_document_correction")).toMatchObject({
      status: "COMPLETED",
      document_id: source.id
    });
    expect(storedRows(db.sqlite, "email_deliveries")).toContainEqual(expect.objectContaining({
      document_id: source.id,
      email_type: "dteReceipt",
      status: "SENT"
    }));
    expectCorrectionAudits(db, correction.id, "ACCEPTED", ["nombre", "correo"]);
  });

  it("leaves a durable corrected SIGNED row on the safe retry path after proven pre-dispatch failure", async () => {
    const db = await correctionDb();
    const source = rejectedCorrectionDocument({
      id: "doc_rejected_predispatch_correction",
      fiscal_operation_claim_id: "fiscal_claim_predispatch_correction",
      fiscal_operation_claimed_at: "2026-07-18T12:00:00.000Z",
      fiscal_operation_kind: "TRANSMISSION"
    });
    const correction = correctionRecord({
      id: "fiscal_correction_document_predispatch",
      target_kind: "DTE_DOCUMENT",
      wompi_event_id: null,
      document_id: source.id,
      issuance_attempt_id: null,
      fiscal_claim_id: "fiscal_claim_predispatch_correction",
      processing_claim_id: "correction_processing_predispatch_correction",
      corrected_receptor_json: JSON.stringify(correctionReceptor({ correo: null })),
      source_document_snapshot_json: JSON.stringify(source)
    });
    insertRow(db.sqlite, "dte_documents", source);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    vi.spyOn(MhClient.prototype, "transmitDte").mockRejectedValue(
      new MhPreDispatchError("MH auth unavailable", new Error("auth unavailable"))
    );
    const runtime = correctionRuntime(db);
    runtime.MH_CERT_XML = await generatedCertificateXml("cert-password");
    runtime.MH_CERT_PASSWORD = "cert-password";

    const disposition = await consumeCorrectionMessage(runtime, {
      advancedDocumentId: source.id,
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      fiscalClaimId: correction.fiscal_claim_id!
    });

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(storedCorrection(db, correction.id)).toMatchObject({
      status: "FAILED",
      mh_dispatch_started_at: null,
      failure_code: "MH_PRE_DISPATCH_ERROR"
    });
    expect(onlyDocument(db)).toMatchObject({
      status: "SIGNED",
      fiscal_operation_claim_id: null,
      fiscal_operation_kind: null
    });
  });

  it("keeps an ambiguous corrected document dispatch claimed and REVIEW_REQUIRED", async () => {
    const db = await correctionDb();
    const source = rejectedCorrectionDocument({
      id: "doc_rejected_ambiguous_correction",
      fiscal_operation_claim_id: "fiscal_claim_ambiguous_correction",
      fiscal_operation_claimed_at: "2026-07-18T12:00:00.000Z",
      fiscal_operation_kind: "TRANSMISSION"
    });
    const correction = correctionRecord({
      id: "fiscal_correction_document_ambiguous",
      target_kind: "DTE_DOCUMENT",
      wompi_event_id: null,
      document_id: source.id,
      issuance_attempt_id: null,
      fiscal_claim_id: "fiscal_claim_ambiguous_correction",
      processing_claim_id: "correction_processing_ambiguous_correction",
      corrected_receptor_json: JSON.stringify(correctionReceptor({ correo: null })),
      source_document_snapshot_json: JSON.stringify(source)
    });
    insertRow(db.sqlite, "dte_documents", source);
    insertRow(db.sqlite, "fiscal_corrections", correction);
    vi.spyOn(MhClient.prototype, "transmitDte").mockRejectedValue(
      new Error("connection reset after request write")
    );
    const runtime = correctionRuntime(db);
    runtime.MH_CERT_XML = await generatedCertificateXml("cert-password");
    runtime.MH_CERT_PASSWORD = "cert-password";

    const disposition = await consumeCorrectionMessage(runtime, {
      advancedDocumentId: source.id,
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      fiscalClaimId: correction.fiscal_claim_id!
    });

    expect(disposition.ack).toHaveBeenCalledTimes(1);
    expect(disposition.retry).not.toHaveBeenCalled();
    expect(storedCorrection(db, correction.id)).toMatchObject({
      status: "REVIEW_REQUIRED",
      mh_dispatch_started_at: expect.any(String),
      failure_code: "MH_DISPATCH_UNCERTAIN"
    });
    expect(onlyDocument(db)).toMatchObject({
      status: "SIGNED",
      fiscal_operation_claim_id: correction.fiscal_claim_id,
      fiscal_operation_kind: "TRANSMISSION"
    });
    expectCorrectionAudits(db, correction.id, "REVIEW_REQUIRED");
  });

  it("blocks a new production direct correction before durable claim or queue submission", async () => {
    const db = await correctionDb();
    insertRow(db.sqlite, "dte_documents", rejectedProductionCorrectionDocument());
    const { sent, queue } = captureQueue();
    const runtime = correctionRuntime(db, queue);
    runtime.APP_ENV = "production";

    const response = await worker.fetch(correctionRequest(
      db,
      "/api/documents/doc_rejected_correction/correct-and-retry",
      {
        correctionRequestId: "70000003-2222-4222-8222-700000032222",
        receptor: correctionReceptor({ nombre: "Nombre corregido" })
      }
    ), runtime);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "document_correction_direct_generation_disabled"
    });
    expect(storedRows(db.sqlite, "fiscal_corrections")).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("preflights a Wompi-backed rejected document from its durable source", async () => {
    const db = await correctionDb();
    insertRow(db.sqlite, "wompi_events", correctionEvent({
      id: "wompi_rejected_source",
      environment: "01",
      raw_body: JSON.stringify(correctionWebhook({ Monto: "not-a-number" }))
    }));
    const document = insertRow(db.sqlite, "dte_documents", rejectedProductionCorrectionDocument({
      wompi_event_id: "wompi_rejected_source"
    }));
    const { sent, queue } = captureQueue();
    const runtime = correctionRuntime(db, queue);
    runtime.APP_ENV = "production";

    const response = await worker.fetch(correctionRequest(
      db,
      "/api/documents/doc_rejected_correction/correct-and-retry",
      {
        correctionRequestId: "33333333-3333-4333-8333-333333333333",
        receptor: correctionReceptor({ nombre: "Nombre corregido" })
      }
    ), runtime);

    expect(response.status).toBe(202);
    const correction = onlyCorrection(db);
    expect(sent).toEqual([{
      advancedDocumentId: document.id,
      fiscalCorrectionId: correction.id,
      fiscalCorrectionProcessingClaimId: correction.processing_claim_id,
      fiscalClaimId: correction.fiscal_claim_id
    }]);
  });

  it("accepts a signed historical issuer during direct correction preflight", async () => {
    const db = await correctionDb();
    const password = "cert-password";
    const certXml = await generatedCertificateXml(password);
    const document = rejectedCorrectionDocument();
    const historical = JSON.parse(document.plain_json) as Record<string, any>;
    historical.emisor = {
      ...historical.emisor,
      nombre: "EMISOR HISTORICO VERIFICADO"
    };
    document.plain_json = JSON.stringify(historical);
    document.signed_jws = await signMhDocument(historical, certXml, password);
    insertRow(db.sqlite, "dte_documents", document);
    const { sent, queue } = captureQueue();
    const runtime = correctionRuntime(db, queue);
    runtime.MH_CERT_XML = certXml;

    const response = await worker.fetch(correctionRequest(
      db,
      "/api/documents/doc_rejected_correction/correct-and-retry",
      {
        correctionRequestId: "66666666-6666-4666-8666-666666666666",
        receptor: correctionReceptor({ nombre: "Nombre corregido" })
      }
    ), runtime);

    expect(response.status).toBe(202);
    expect(sent).toHaveLength(1);
  });

  it("accepts a signed historical issuer when archived JSON only reorders object keys", async () => {
    const db = await correctionDb();
    const password = "cert-password";
    const certXml = await generatedCertificateXml(password);
    const document = rejectedCorrectionDocument();
    const historical = JSON.parse(document.plain_json) as Record<string, any>;
    historical.emisor = {
      ...historical.emisor,
      nombre: "EMISOR HISTORICO VERIFICADO"
    };
    document.signed_jws = await signMhDocument(historical, certXml, password);
    document.plain_json = JSON.stringify(
      Object.fromEntries(Object.entries(historical).reverse())
    );
    insertRow(db.sqlite, "dte_documents", document);
    const { sent, queue } = captureQueue();
    const runtime = correctionRuntime(db, queue);
    runtime.MH_CERT_XML = certXml;

    const response = await worker.fetch(correctionRequest(
      db,
      "/api/documents/doc_rejected_correction/correct-and-retry",
      {
        correctionRequestId: "69696969-6969-4969-8969-696969696969",
        receptor: correctionReceptor({ nombre: "Nombre corregido" })
      }
    ), runtime);

    expect(response.status).toBe(202);
    expect(sent).toHaveLength(1);
  });

  it("rejects a signed historical issuer when the certificate belongs to another NIT", async () => {
    const db = await correctionDb();
    const password = "cert-password";
    const certXml = await generatedCertificateXml(password, "99999999999999");
    const document = rejectedCorrectionDocument();
    const historical = JSON.parse(document.plain_json) as Record<string, any>;
    historical.emisor = {
      ...historical.emisor,
      nombre: "EMISOR HISTORICO NO VINCULADO"
    };
    document.plain_json = JSON.stringify(historical);
    document.signed_jws = await signMhDocument(historical, certXml, password);
    insertRow(db.sqlite, "dte_documents", document);
    const runtime = correctionRuntime(db);
    runtime.MH_CERT_XML = certXml;

    const response = await worker.fetch(correctionRequest(
      db,
      "/api/documents/doc_rejected_correction/correct-and-retry",
      {
        correctionRequestId: "70707070-7070-4070-8070-707070707071",
        receptor: correctionReceptor({ nombre: "Nombre corregido" })
      }
    ), runtime);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "fiscal_correction_not_allowed",
      message: "El emisor del CDE original no pudo verificarse."
    });
    expect(storedRows(db.sqlite, "fiscal_corrections")).toEqual([]);
  });

  it("rejects a historical issuer when signed payload and archived JSON differ", async () => {
    const db = await correctionDb();
    const password = "cert-password";
    const certXml = await generatedCertificateXml(password);
    const document = rejectedCorrectionDocument();
    const signedPayload = JSON.parse(document.plain_json) as Record<string, any>;
    signedPayload.emisor = {
      ...signedPayload.emisor,
      nombre: "EMISOR HISTORICO VERIFICADO"
    };
    document.signed_jws = await signMhDocument(signedPayload, certXml, password);
    document.plain_json = JSON.stringify({
      ...signedPayload,
      resumen: {
        ...signedPayload.resumen,
        totalPagar: 999
      }
    });
    insertRow(db.sqlite, "dte_documents", document);
    const { sent, queue } = captureQueue();
    const runtime = correctionRuntime(db, queue);
    runtime.MH_CERT_XML = certXml;

    const response = await worker.fetch(correctionRequest(
      db,
      "/api/documents/doc_rejected_correction/correct-and-retry",
      {
        correctionRequestId: "67676767-6767-4767-8767-676767676767",
        receptor: correctionReceptor({ nombre: "Nombre corregido" })
      }
    ), runtime);

    expect(response.status).toBe(409);
    expect(storedRows(db.sqlite, "fiscal_corrections")).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it("accepts an unsigned direct source when its issuer matches current config", async () => {
    const db = await correctionDb();
    insertRow(db.sqlite, "dte_documents", rejectedCorrectionDocument({ signed_jws: null }));
    const { sent, queue } = captureQueue();

    const response = await worker.fetch(correctionRequest(
      db,
      "/api/documents/doc_rejected_correction/correct-and-retry",
      {
        correctionRequestId: "68686868-6868-4868-8868-686868686868",
        receptor: correctionReceptor({ nombre: "Nombre corregido" })
      }
    ), correctionRuntime(db, queue));

    expect(response.status).toBe(202);
    expect(sent).toHaveLength(1);
  });

  it("rejects an unsigned direct source whose issuer is not current", async () => {
    const db = await correctionDb();
    const document = rejectedCorrectionDocument({ signed_jws: null });
    const foreign = JSON.parse(document.plain_json) as Record<string, any>;
    foreign.emisor = {
      ...foreign.emisor,
      nombre: "EMISOR NO CONFIABLE"
    };
    document.plain_json = JSON.stringify(foreign);
    insertRow(db.sqlite, "dte_documents", document);
    const { sent, queue } = captureQueue();

    const response = await worker.fetch(correctionRequest(
      db,
      "/api/documents/doc_rejected_correction/correct-and-retry",
      {
        correctionRequestId: "69696969-6969-4969-8969-696969696969",
        receptor: correctionReceptor({ nombre: "Nombre corregido" })
      }
    ), correctionRuntime(db, queue));

    expect(response.status).toBe(409);
    expect(storedRows(db.sqlite, "fiscal_corrections")).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it("refuses non-receptor corrections before durable claim or queue send", async () => {
    const db = await correctionDb();
    insertRow(db.sqlite, "wompi_events", correctionEvent({
      issuance_error_code: "CDE_SCHEMA",
      issuance_error_message: "NIT del emisor inválido"
    }));
    insertRow(db.sqlite, "dte_documents", rejectedCorrectionDocument({
      mh_observaciones_json: JSON.stringify(["Actividad del emisor inválida"])
    }));
    const { sent, queue } = captureQueue();
    const runtime = correctionRuntime(db, queue);
    const requestBody = {
      receptor: correctionReceptor({ nombre: "Nombre corregido" })
    };

    const wompi = await worker.fetch(correctionRequest(
      db,
      "/api/wompi-events/wompi_bad_dui/correct-and-retry",
      {
        ...requestBody,
        correctionRequestId: "44444444-4444-4444-8444-444444444444"
      }
    ), runtime);
    const direct = await worker.fetch(correctionRequest(
      db,
      "/api/documents/doc_rejected_correction/correct-and-retry",
      {
        ...requestBody,
        correctionRequestId: "55555555-5555-4555-8555-555555555555"
      }
    ), runtime);

    expect([wompi.status, direct.status]).toEqual([409, 409]);
    for (const response of [wompi, direct]) {
      await expect(response.json()).resolves.toEqual({
        error: "fiscal_correction_not_allowed",
        message: "Revise Configuración y la evidencia técnica antes de volver a intentar."
      });
    }
    expect(storedRows(db.sqlite, "fiscal_corrections")).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it("suppresses duplicate queue sends and rejects a conflicting request id", async () => {
    const db = await correctionDb();
    insertRow(db.sqlite, "wompi_events", correctionEvent());
    const { sent, queue } = captureQueue();
    const runtime = correctionRuntime(db, queue);
    const submit = (nombre: string) => worker.fetch(correctionRequest(
      db,
      "/api/wompi-events/wompi_bad_dui/correct-and-retry",
      {
        correctionRequestId: "11111111-1111-4111-8111-111111111111",
        receptor: correctionReceptor({ nombre })
      }
    ), runtime);

    const original = await submit("Nombre corregido");
    const correction = onlyCorrection(db);
    const duplicate = await submit("Nombre corregido");
    const conflict = await submit("Otro nombre");

    expect(original.status).toBe(202);
    expect(duplicate.status).toBe(200);
    await expect(duplicate.json()).resolves.toEqual({
      ok: true,
      queued: false,
      duplicate: true,
      correctionId: correction.id,
      status: "QUEUED"
    });
    expect(conflict.status).toBe(409);
    expect(sent).toHaveLength(1);
    expect(onlyCorrection(db)).toEqual(correction);
  });

  it("replays a terminal direct correction before eligibility or unchanged checks", async () => {
    const db = await correctionDb();
    const receptor = correctionReceptor({
      nombre: "Donante Original",
      correo: "original@example.org",
      complemento: "Dirección original"
    });
    const document = insertRow(db.sqlite, "dte_documents", rejectedProductionCorrectionDocument());
    const existing = insertRow(db.sqlite, "fiscal_corrections", correctionRecord({
      request_id: "70707070-7070-4070-8070-707070707070",
      request_payload_sha256: await sha256Hex(
        utf8Bytes(fiscalCorrectionPayload(receptor as any))
      ),
      target_kind: "DTE_DOCUMENT",
      wompi_event_id: null,
      document_id: document.id,
      environment: "01",
      status: "REJECTED",
      corrected_receptor_json: fiscalCorrectionPayload(receptor as any),
      source_document_snapshot_json: JSON.stringify(document),
      completed_at: "2026-07-18T13:00:00.000Z"
    }));
    const { sent, queue } = captureQueue();
    const runtime = correctionRuntime(db, queue);
    runtime.APP_ENV = "production";

    const response = await worker.fetch(correctionRequest(
      db,
      "/api/documents/doc_rejected_correction/correct-and-retry",
      {
        correctionRequestId: existing.request_id,
        receptor
      }
    ), runtime);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      queued: false,
      duplicate: true,
      correctionId: existing.id,
      status: "REJECTED"
    });
    expect(onlyCorrection(db)).toEqual(existing);
    expect(sent).toEqual([]);
  });

  it("keeps a same-id direct replay with a different payload in conflict", async () => {
    const db = await correctionDb();
    const original = correctionReceptor({ nombre: "Nombre original" });
    const document = insertRow(db.sqlite, "dte_documents", rejectedCorrectionDocument());
    const existing = insertRow(db.sqlite, "fiscal_corrections", correctionRecord({
      request_id: "71717171-7171-4171-8171-717171717171",
      request_payload_sha256: await sha256Hex(
        utf8Bytes(fiscalCorrectionPayload(original as any))
      ),
      target_kind: "DTE_DOCUMENT",
      wompi_event_id: null,
      document_id: document.id,
      status: "REJECTED",
      corrected_receptor_json: fiscalCorrectionPayload(original as any),
      source_document_snapshot_json: JSON.stringify(document),
      completed_at: "2026-07-18T13:00:00.000Z"
    }));

    const response = await worker.fetch(correctionRequest(
      db,
      "/api/documents/doc_rejected_correction/correct-and-retry",
      {
        correctionRequestId: existing.request_id,
        receptor: correctionReceptor({ nombre: "Nombre diferente" })
      }
    ), correctionRuntime(db));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "correction_request_conflict"
    });
    expect(onlyCorrection(db)).toEqual(existing);
  });

  it("keeps a durable QUEUED correction when queue submission fails", async () => {
    const db = await correctionDb();
    insertRow(db.sqlite, "wompi_events", correctionEvent());
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await worker.fetch(correctionRequest(
      db,
      "/api/wompi-events/wompi_bad_dui/correct-and-retry",
      {
        correctionRequestId: "11111111-1111-4111-8111-111111111111",
        receptor: correctionReceptor({ nombre: "Nombre corregido" })
      }
    ), correctionRuntime(db, {
      send: async () => { throw new Error("private queue failure"); }
    } as unknown as Queue<IssuanceMessage>));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "fiscal_correction_queue_failed",
      message: "La corrección quedó guardada y será reintentada automáticamente."
    });
    const correction = onlyCorrection(db);
    expect(correction.status).toBe("QUEUED");
    expect(storedEvent(db, "wompi_bad_dui")).toMatchObject({
      issuance_status: "RETRY_QUEUED",
      issuance_attempt_id: correction.issuance_attempt_id
    });
  });
});
