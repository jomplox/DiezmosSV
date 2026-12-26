import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/types";
import { utf8Bytes } from "../../src/worker/utils/encoding";
import { emisorConfig, generatedCertificateXml } from "./support/dteFixtures";
import { migratedDatabase } from "./support/migratedDatabase";
import { sqliteD1 } from "./support/sqliteD1";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";
import { jsonResponse, sha256Hex } from "./support/workerFetchHelpers";

installWorkerFetchGlobals();

const MH_AUTH_URL = "https://apitest.dtes.mh.gob.sv/seguridad/auth";
const MH_ANULACION_URL = "https://apitest.dtes.mh.gob.sv/fesv/anulardte";

describe("invalidating an accepted CDE that is still being finalized", () => {
  it("answers document_finalization_pending without signing, and invalidates once finalized", async () => {
    const database = migratedDatabase();
    try {
      await seedOperatorSession(database);
      seedAcceptedUnfinalizedCde(database);
      const mh = vi.fn(async (url: unknown) =>
        String(url) === MH_AUTH_URL
          ? jsonResponse({ status: "OK", body: { token: "Bearer test" } })
          : jsonResponse({ estado: "PROCESADO", selloRecibido: "SELLO-EVENTO", codigoMsg: "001", descripcionMsg: "RECIBIDO" })
      );
      vi.stubGlobal("fetch", mh);
      const runtime = await workerEnv(database);
      const sign = vi.spyOn(crypto.subtle, "sign");
      const invalidate = () =>
        worker.fetch(
          new Request("https://example.org/api/documents/doc_1/invalidate", {
            method: "POST",
            headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
            body: JSON.stringify({ tipoAnulacion: 2, motivoAnulacion: "Prueba" })
          }),
          runtime
        );

      const pending = await invalidate();

      expect({
        status: pending.status,
        error: ((await pending.json()) as { error?: string }).error,
        signatures: sign.mock.calls.length,
        mhCalls: mh.mock.calls.length,
        events: eventCount(database),
        document: documentState(database)
      }).toEqual({
        status: 409,
        error: "document_finalization_pending",
        signatures: 0,
        mhCalls: 0,
        events: 0,
        document: { status: "ACCEPTED", fiscal_operation_claim_id: null }
      });

      database.prepare("UPDATE dte_documents SET post_accept_finalized_at = ? WHERE id = 'doc_1'").run(new Date().toISOString());

      const finalized = await invalidate();

      expect(finalized.status).toBe(200);
      expect(mh.mock.calls.filter(([url]) => String(url) === MH_ANULACION_URL)).toHaveLength(1);
      expect(eventCount(database)).toBe(1);
      expect(documentState(database)).toEqual({ status: "INVALIDATED", fiscal_operation_claim_id: null });
    } finally {
      database.close();
    }
  });
});

async function workerEnv(database: DatabaseSync): Promise<Env> {
  return {
    DB: sqliteD1(database),
    APP_ENV: "local",
    MOCK_EXTERNAL_SERVICES: "false",
    EMISOR_CONFIG_JSON: JSON.stringify(emisorConfig()),
    MH_CERT_XML: await generatedCertificateXml("test-password"),
    MH_CERT_PASSWORD: "test-password",
    MH_USER_TEST: "10000003520015",
    MH_PASSWORD_TEST: "test-password",
    MH_AUTH_URL_TEST: MH_AUTH_URL,
    MH_ANULACION_URL_TEST: MH_ANULACION_URL
  } as unknown as Env;
}

async function seedOperatorSession(database: DatabaseSync): Promise<void> {
  database
    .prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ('session_1', 'user_operator', ?, '2099-01-01T00:00:00.000Z')")
    .run(await sha256Hex(utf8Bytes("test-token")));
}

// No donor e-mail: the invalidation notice is not what this test is about.
function seedAcceptedUnfinalizedCde(database: DatabaseSync): void {
  const now = new Date().toISOString();
  const plainJson = JSON.stringify({
    identificacion: { version: 2, fecEmi: now.slice(0, 10), horEmi: "10:00:00", tipoMoneda: "USD" },
    emisor: { nombre: "MISION EXAMPLEORGANIZATION", numDocumento: "10000003520015" },
    receptor: { nombre: "Example Person", correo: null, tipoDocumento: "13", numDocumento: "100000001", telefono: "70000001" },
    cuerpoDocumento: [{ cantidad: 1, descripcion: "DONACIÓN", valor: 1 }],
    resumen: { valorTotal: 1, totalLetras: null }
  });
  database
    .prepare(
      `INSERT INTO dte_documents (
         id, environment, codigo_generacion, numero_control, status, plain_json, signed_jws,
         sello_recibido, mh_estado, amount_cents, issued_at, accepted_at, donor_name, created_at, updated_at
       ) VALUES ('doc_1', '00', '11111111-1111-4111-8111-111111111111', 'DTE-15-M001P004-000000000000999',
         'ACCEPTED', ?, 'signed-jws', '2026FACADE0000000000000000000000000000QE', 'PROCESADO', 100, ?, ?, 'Example Person', ?, ?)`
    )
    .run(plainJson, now, now, now, now);
}

function eventCount(database: DatabaseSync): number {
  return Number(database.prepare("SELECT COUNT(*) AS count FROM dte_events").get()?.count);
}

function documentState(database: DatabaseSync): unknown {
  return { ...database.prepare("SELECT status, fiscal_operation_claim_id FROM dte_documents WHERE id = 'doc_1'").get() };
}
