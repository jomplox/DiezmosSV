import { describe, expect, it } from "vitest";
import worker from "../../src/worker/index";
import type { DteDocumentRecord } from "../../src/worker/types";
import { makeDocument as testDocument, makeIntent, numberedDocument } from "./fixtures";
import { env } from "./support/env";
import { migratedDatabase } from "./support/migratedDatabase";
import { indexDocuments, insertDocument, insertRow, openSession } from "./support/rows";
import { SqliteD1, sqliteD1 } from "./support/sqliteD1";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";

installWorkerFetchGlobals();

describe("document listing", () => {
  it("lists invalidated documents when that status is selected", async () => {
    const db = migratedDatabase();
    openSession(db, "VIEWER");
    insertDocument(db, numberedDocument(1, { id: "doc_invalidated", status: "INVALIDATED" }));
    insertDocument(db, numberedDocument(2, { id: "doc_accepted", status: "ACCEPTED" }));

    const response = await worker.fetch(
      new Request("https://example.org/api/documents?status=INVALIDATED", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(sqliteD1(db))
    );

    expect(response.status).toBe(200);
    const page = await response.json() as { documents: DteDocumentRecord[] };
    expect(page.documents.map((document) => document.id)).toEqual(["doc_invalidated"]);
  });

  it("rejects unbounded or unknown document status filters", async () => {
    const db = migratedDatabase();
    openSession(db, "VIEWER");
    const request = (status: string) => worker.fetch(
      new Request(`https://example.org/api/documents?status=${status}`, {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(sqliteD1(db))
    );

    for (const status of ["UNKNOWN", Array.from({ length: 150 }, () => "FAILED").join(",")]) {
      const response = await request(status);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: "invalid_document_status" });
    }
  });

  it("returns a bounded page with a cursor for older matching documents", async () => {
    const db = migratedDatabase();
    openSession(db, "VIEWER");
    insertDocument(db, testDocument({
      id: "doc_1",
      wompi_event_id: "wompi_1",
      codigo_generacion: "11111111-1111-4111-8111-111111111111",
      numero_control: "DTE-15-M001P004-000000000000001",
      donor_name: "Staging Smoke",
      donor_email: "one@example.org",
      created_at: "2026-06-26T03:00:00.000Z"
    }));
    insertDocument(db, testDocument({
      id: "doc_2",
      wompi_event_id: "wompi_2",
      codigo_generacion: "70000003-2222-4222-8222-700000032222",
      numero_control: "DTE-15-M001P004-000000000000002",
      donor_name: "Staging Smoke",
      donor_email: "two@example.org",
      created_at: "2026-06-26T02:00:00.000Z"
    }));
    insertDocument(db, testDocument({
      id: "doc_3",
      wompi_event_id: "wompi_3",
      codigo_generacion: "33333333-3333-4333-8333-333333333333",
      numero_control: "DTE-15-M001P004-000000000000003",
      donor_name: "Staging Smoke",
      donor_email: "three@example.org",
      created_at: "2026-06-26T01:00:00.000Z"
    }));
    await indexDocuments(db);

    const firstResponse = await worker.fetch(
      new Request("https://example.org/api/documents?limit=2", {
        headers: { Authorization: "Bearer test-token", "X-Search": "q=Smoke" }
      }),
      env(sqliteD1(db))
    );

    expect(firstResponse.status).toBe(200);
    const firstPage = await firstResponse.json() as { documents: DteDocumentRecord[]; hasMore: boolean; nextCursor: string | null; limit: number };
    expect(firstPage.documents.map((document) => document.id)).toEqual(["doc_1", "doc_2"]);
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.nextCursor).toBeTruthy();
    expect(firstPage.limit).toBe(2);

    const secondResponse = await worker.fetch(
      new Request(`https://example.org/api/documents?limit=2&cursor=${encodeURIComponent(firstPage.nextCursor ?? "")}`, {
        headers: { Authorization: "Bearer test-token", "X-Search": "q=Smoke" }
      }),
      env(sqliteD1(db))
    );

    expect(secondResponse.status).toBe(200);
    await expect(secondResponse.json()).resolves.toMatchObject({
      documents: [expect.objectContaining({ id: "doc_3" })],
      hasMore: false,
      nextCursor: null,
      limit: 2
    });
  });

  it("uses indexed token-prefix search instead of scanning document text columns", async () => {
    const db = migratedDatabase();
    const d1 = new SqliteD1(db);
    openSession(db, "VIEWER");
    insertDocument(db, testDocument({
      id: "doc_1",
      wompi_event_id: "wompi_1",
      codigo_generacion: "11111111-1111-4111-8111-111111111111",
      numero_control: "DTE-15-M001P004-000000000000001",
      donor_name: "Staging Smoke",
      donor_email: "smoke@example.org",
      created_at: "2026-06-26T03:00:00.000Z"
    }));
    insertDocument(db, testDocument({
      id: "doc_2",
      wompi_event_id: "wompi_2",
      codigo_generacion: "70000003-2222-4222-8222-700000032222",
      numero_control: "DTE-15-M001P004-000000000000002",
      donor_name: "Example Person",
      donor_email: "donor@example.org",
      created_at: "2026-06-26T02:00:00.000Z"
    }));
    await indexDocuments(db);

    const response = await worker.fetch(
      new Request("https://example.org/api/documents?limit=10", {
        headers: { Authorization: "Bearer test-token", "X-Search": "q=Stag%20Smok" }
      }),
      env(d1.database)
    );

    expect(response.status).toBe(200);
    const page = await response.json() as { documents: DteDocumentRecord[] };
    expect(page.documents.map((document) => document.id)).toEqual(["doc_1"]);
    expect(d1.statements.some(({ sql }) => sql.includes("dte_document_search") && sql.includes("MATCH ?"))).toBe(true);
    expect(d1.statements.some(({ sql }) => sql.includes("LIKE ? ESCAPE"))).toBe(false);
  });
});

describe("document detail donor-data-verified flag", () => {
  it("marks the document as donor-data-verified when a COMPLETED intent references it", async () => {
    const db = migratedDatabase();
    openSession(db, "VIEWER");
    insertDocument(db, testDocument({ id: "doc_paid" }));
    insertRow(db, "donation_intents", makeIntent({
      id: "di_done",
      status: "COMPLETED",
      amount_cents: 2550,
      donor_name: "Beto Completo",
      donor_document_type: "13",
      donor_document: "000000000",
      donor_email: "beto@example.org",
      donor_phone: null,
      direccion_departamento: "06",
      direccion_municipio: "22",
      direccion_distrito: "01",
      direccion_complemento: "San Salvador",
      wompi_id_enlace: 987654,
      wompi_url_enlace: null,
      wompi_url_enlace_largo: null,
      document_id: "doc_paid",
      client_ip: "203.0.113.9",
      datos_token_hash: null,
      paid_at: null,
      created_at: "2026-07-05T12:00:00.000Z",
      updated_at: "2026-07-05T12:05:00.000Z",
      expires_at: "2026-07-05T13:00:00.000Z"
    }));

    const response = await worker.fetch(
      new Request("https://example.org/api/documents/doc_paid", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(sqliteD1(db))
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ donorDataVerified: true });
  });

  it("does not set the flag for a document with no completed intent", async () => {
    const db = migratedDatabase();
    openSession(db, "VIEWER");
    insertDocument(db, testDocument({ id: "doc_plain" }));

    const response = await worker.fetch(
      new Request("https://example.org/api/documents/doc_plain", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(sqliteD1(db))
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ donorDataVerified: false });
  });

  it("returns the authoritative latest receipt delivery without relying on an audit row", async () => {
    const db = migratedDatabase();
    openSession(db, "VIEWER");
    insertDocument(db, testDocument({ id: "doc_email_failure" }));
    insertRow(db, "email_deliveries", {
      id: "email_failure_authority",
      document_id: "doc_email_failure",
      to_email: "donor@example.org",
      status: "FAILED",
      provider_response_json: JSON.stringify({ code: "E_HEADER_NOT_ALLOWED" }),
      sent_at: null,
      email_type: "dteReceipt",
      document_status_at_send: "ACCEPTED",
      template_version: null,
      pdf_renderer_version: null,
      pdf_sha256: null,
      dte_json_sha256: null,
      provider_delivery_id: null,
      claim_attempted_at: "2026-07-17T17:00:00.000Z",
      idempotency_key: "delivery-authority",
      claim_token: "delivery-authority-claim",
      provider_dispatch_started_at: "2026-07-17T17:00:01.000Z",
      finalized_at: "2026-07-17T17:00:02.000Z",
      outcome_class: "NOT_SENT",
      failure_code: "E_HEADER_NOT_ALLOWED",
      retry_safe: 1,
      resend_request_id: null,
      attempt_no: 2,
      created_at: "2026-07-17T17:00:00.000Z"
    });

    const response = await worker.fetch(
      new Request("https://example.org/api/documents/doc_email_failure", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(sqliteD1(db))
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      audit: [],
      receiptEmailDelivery: {
        status: "FAILED",
        outcomeClass: "NOT_SENT",
        failureCode: "E_HEADER_NOT_ALLOWED",
        retrySafe: true,
        attemptNo: 2,
        occurredAt: "2026-07-17T17:00:02.000Z"
      }
    });
  });

  it("returns bounded reconciliation guidance for a document owned by a failed Wompi correction", async () => {
    const db = migratedDatabase();
    openSession(db, "VIEWER");
    insertDocument(db, testDocument({
      id: "doc_failed_correction_detail",
      wompi_event_id: "wompi_failed_correction_detail",
      status: "PENDING",
      fiscal_operation_claim_id:
        "fiscal_correction_fiscal_correction_failed_detail",
      fiscal_operation_claimed_at: "2026-07-18T12:05:00.000Z",
      fiscal_operation_kind: "TRANSMISSION",
      fiscal_operation_event_id: null
    }));
    insertRow(db, "fiscal_corrections", {
      id: "fiscal_correction_failed_detail",
      request_id: "11111111-1111-4111-8111-111111111111",
      request_payload_sha256: "a".repeat(64),
      attempt_number: 1,
      target_kind: "WOMPI_EVENT",
      wompi_event_id: "wompi_failed_correction_detail",
      environment: "00",
      status: "FAILED",
      before_receptor_json: "{}",
      corrected_receptor_json: "{}",
      changed_fields_json: "[]",
      processing_claim_id: "processing_claim_1",
      failure_code: "FISCAL_CORRECTION_EXISTING_DOCUMENT_MISMATCH",
      failure_message:
        "El CDE preexistente no coincide con la corrección fiscal vigente o con la intención Wompi enlazada. Requiere reconciliación manual; no se transmitió a MH.",
      created_by: "user_operator"
    });

    const response = await worker.fetch(
      new Request(
        "https://example.org/api/documents/doc_failed_correction_detail",
        { headers: { Authorization: "Bearer test-token" } }
      ),
      env(sqliteD1(db))
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      fiscalReconciliation: {
        id: "fiscal_correction_failed_detail",
        status: "FAILED",
        failureCode: "FISCAL_CORRECTION_EXISTING_DOCUMENT_MISMATCH",
        failureMessage:
          "El CDE preexistente no coincide con la corrección fiscal vigente o con la intención Wompi enlazada. Requiere reconciliación manual; no se transmitió a MH."
      }
    });
  });
});
