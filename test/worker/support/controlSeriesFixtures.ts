// Issues CDEs through the real routes and pipeline against a migrated SQLite database,
// so the control-number tests exercise the triggers and unique indexes themselves.
import type { DatabaseSync } from "node:sqlite";
import { expect, vi } from "vitest";
import type { FiscalReceptorCorrection } from "../../../src/shared/fiscalCorrection";
import worker from "../../../src/worker/index";
import { IssuancePipeline } from "../../../src/worker/services/pipeline";
import { Repository } from "../../../src/worker/storage/repository";
import type { DteDocumentRecord, Env } from "../../../src/worker/types";
import { utf8Bytes } from "../../../src/worker/utils/encoding";
import { emisorConfig, generatedCertificateXml } from "./dteFixtures";
import { env, InMemoryD1 } from "./inMemoryD1";
import { SqliteD1 } from "./sqliteD1";
import { sha256Hex } from "./workerFetchHelpers";

export const PREFIX = "M001P004";

export function controlNumber(sequence: number): string {
  return `DTE-15-${PREFIX}-${String(sequence).padStart(15, "0")}`;
}

export function counters(database: DatabaseSync): Record<string, number> {
  const rows = database.prepare(
    "SELECT control_prefix, next_value FROM document_sequences WHERE environment = '00' ORDER BY control_prefix"
  ).all() as Array<{ control_prefix: string; next_value: number }>;
  return Object.fromEntries(rows.map((row) => [row.control_prefix, row.next_value]));
}

export function seedCounter(database: DatabaseSync, seriesKey: string, nextValue: number): void {
  database.prepare("INSERT INTO document_sequences VALUES ('00', ?, ?)").run(seriesKey, nextValue);
}

// A stored CDE with only what the unique index and the triggers read.
export function seedCde(
  database: DatabaseSync,
  sequence: number,
  fecEmi: string,
  overrides: { environment?: string; status?: string } = {}
): string {
  const id = `doc_${crypto.randomUUID()}`;
  const environment = overrides.environment ?? "00";
  database.prepare(
    `INSERT INTO dte_documents (
       id, environment, codigo_generacion, numero_control, status, plain_json, amount_cents, issued_at
     ) VALUES (?, ?, ?, ?, ?, ?, 100, ?)`
  ).run(
    id,
    environment,
    crypto.randomUUID(),
    controlNumber(sequence),
    overrides.status ?? "ACCEPTED",
    JSON.stringify({ identificacion: { tipoDte: "15", fecEmi } }),
    `${fecEmi}T18:00:00.000Z`
  );
  return id;
}

export function seedWompiEvent(
  database: DatabaseSync,
  id: string,
  paidAt = "2026-06-26T01:40:00-06:00"
): string {
  database.prepare(
    `INSERT INTO donation_intents (
       id, status, amount_cents, donor_document_type, donor_document, donor_phone,
       direccion_departamento, direccion_municipio, direccion_distrito, direccion_complemento,
       wompi_id_enlace, expires_at
     ) VALUES (?, 'LINK_CREATED', 2500, '13', '10000002-7', '70001111', '05', '24', '01', 'Calle Donante 123', 987654, '2099-01-01T00:00:00.000Z')`
  ).run(`di_${id}`);
  database.prepare(
    `INSERT INTO wompi_events (id, transaction_id, environment, result, amount_cents, raw_body)
     VALUES (?, ?, '00', 'ExitosaAprobada', 2500, ?)`
  ).run(id, `tx_${id}`, JSON.stringify({
    IdCuenta: "acct_1",
    FechaTransaccion: paidAt,
    Monto: "25.00",
    IdTransaccion: `tx_${id}`,
    ResultadoTransaccion: "ExitosaAprobada",
    EsProductiva: false,
    IdExterno: `di_${id}`,
    EnlacePago: { Id: 987654, IdentificadorEnlaceComercio: `di_${id}` },
    cliente: {
      Nombre: "Fallback",
      Apellidos: "Cliente",
      EMail: "fallback@example.org",
      Celular: "70000003",
      CodigoPais: "SV"
    }
  }));
  return id;
}

export interface IssuanceBench {
  database: DatabaseSync;
  runtime: Env;
  repository: Repository;
  pipeline: IssuancePipeline;
}

export async function issuanceBench(database: DatabaseSync): Promise<IssuanceBench> {
  const runtime = env(new InMemoryD1(), {
    DB: new SqliteD1(database).database,
    EMISOR_CONFIG_JSON: JSON.stringify(emisorConfig()),
    MH_CERT_XML: await generatedCertificateXml("cert-password"),
    MH_CERT_PASSWORD: "cert-password"
  });
  // The advanced route is for owners; an owner may also do everything an operator can.
  database.exec("UPDATE users SET role = 'OWNER' WHERE id = 'user_operator'");
  database.prepare(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at)
     VALUES ('session_1', 'user_operator', ?, '2099-01-01T00:00:00.000Z')`
  ).run(await sha256Hex(utf8Bytes("session-token")));
  return {
    database,
    runtime,
    repository: new Repository(runtime.DB),
    pipeline: new IssuancePipeline(runtime)
  };
}

export function setClock(instant: string): void {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(instant) });
}

export async function postAsOwner(
  bench: IssuanceBench,
  path: string,
  body: unknown
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await worker.fetch(new Request(`https://example.org${path}`, {
    method: "POST",
    headers: { Authorization: "Bearer session-token", "Content-Type": "application/json" },
    body: JSON.stringify(body)
  }), bench.runtime);
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

export const QUICK_CDE = {
  amount: "10",
  donorName: "Example Person",
  donorDocument: "100000001",
  donorDocumentType: "37",
  donorEmail: "donor@example.org",
  donorPhone: "70000001"
};

// Issues through a route and transmits it as the queue would.
export async function issueThroughRoute(
  bench: IssuanceBench,
  path: "/api/test/dte" | "/api/test/dte/advanced",
  body: unknown
): Promise<DteDocumentRecord> {
  const response = await postAsOwner(bench, path, body);
  expect(response).toMatchObject({ status: 202 });
  return bench.pipeline.processDteDocument(String(response.body.documentId));
}

export const CORRECTED_RECEPTOR: FiscalReceptorCorrection = {
  tipoDocumento: "13",
  numDocumento: "100000027",
  nrc: null,
  nombre: "Donante Corregido",
  codActividad: null,
  descActividad: null,
  correo: "corregido@example.org",
  telefono: "70001112",
  codDomiciliado: 1,
  codPais: "SV",
  departamento: "05",
  municipio: "24",
  distrito: "01",
  complemento: "Calle Corregida 9"
};

function correctionClaim() {
  return {
    requestId: crypto.randomUUID(),
    requestPayloadSha256: "payload-sha256",
    environment: "00" as const,
    beforeReceptorJson: "{}",
    correctedReceptorJson: JSON.stringify(CORRECTED_RECEPTOR),
    changedFieldsJson: JSON.stringify(["nombre"]),
    createdBy: "user_operator"
  };
}

export function rejectDocument(database: DatabaseSync, documentId: string): void {
  database.prepare(
    `UPDATE dte_documents
        SET status = 'REJECTED', mh_estado = 'RECHAZADO', sello_recibido = NULL, accepted_at = NULL
      WHERE id = ?`
  ).run(documentId);
}

export async function correctRejectedDocument(
  bench: IssuanceBench,
  documentId: string
): Promise<DteDocumentRecord> {
  const claim = await bench.repository.claimDocumentFiscalCorrection({ ...correctionClaim(), documentId });
  if (claim.kind !== "claimed") throw new Error(`corrección no reclamada: ${claim.kind}`);
  const result = await bench.pipeline.processFiscalCorrection(claim.correction.id, {
    processingClaimId: claim.correction.processing_claim_id,
    fiscalClaimId: claim.correction.fiscal_claim_id!
  });
  expect(result).toMatchObject({ status: "ACCEPTED", failure_message: null });
  return (await bench.repository.getDteDocument(documentId))!;
}

export async function correctFailedWompiEvent(
  bench: IssuanceBench,
  wompiEventId: string
): Promise<DteDocumentRecord> {
  bench.database.prepare(
    "UPDATE wompi_events SET issuance_status = 'FAILED' WHERE id = ?"
  ).run(wompiEventId);
  const claim = await bench.repository.claimWompiFiscalCorrection({ ...correctionClaim(), wompiEventId });
  if (claim.kind !== "claimed") throw new Error(`corrección no reclamada: ${claim.kind}`);
  const result = await bench.pipeline.processFiscalCorrection(claim.correction.id, {
    processingClaimId: claim.correction.processing_claim_id,
    issuanceAttemptId: claim.correction.issuance_attempt_id!
  });
  expect(result).toMatchObject({ status: "ACCEPTED", failure_message: null });
  return (await bench.repository.getDteDocumentByWompiEvent(wompiEventId))!;
}

export function identification(document: DteDocumentRecord): Record<string, unknown> {
  return (JSON.parse(document.plain_json) as { identificacion: Record<string, unknown> }).identificacion;
}
