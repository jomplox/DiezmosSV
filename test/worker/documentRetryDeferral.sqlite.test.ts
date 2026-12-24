import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/types";
import { utf8Bytes } from "../../src/worker/utils/encoding";
import { emisorConfig } from "./support/dteFixtures";
import { migratedDatabase } from "./support/migratedDatabase";
import { sqliteD1 } from "./support/sqliteD1";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";
import { jsonResponse, sha256Hex } from "./support/workerFetchHelpers";

installWorkerFetchGlobals();

const MH_AUTH_URL = "https://apitest.dtes.mh.gob.sv/seguridad/auth";
const MH_RECEPCION_URL = "https://apitest.dtes.mh.gob.sv/fesv/recepciondte";

const MOMENTS = {
  "just before the e-mail is claimed": "INSERT INTO email_deliveries",
  "as the e-mail is handed to the provider": "SET provider_dispatch_started_at"
};

describe("a deferral overtaken by the scheduled job", () => {
  for (const [moment, statement] of Object.entries(MOMENTS)) {
    it.each(["operator retry", "new CDE"] as const)(`sends only the final receipt when the job finishes ${moment} (%s)`, async (caller) => {
      const rig = await buildRig("SIGNED");
      try {
        rig.mh.signIn = async () => new Response("unavailable", { status: 503 });
        rig.runBefore(statement, async () => {
          rig.mh.signIn = signInAccepted;
          await rig.runScheduledJob();
        });

        await (caller === "operator retry" ? rig.retry() : rig.deliverQueueMessage());

        expect(rig.audits("DTE_TRANSMISSION_DEFERRED")).toHaveLength(1);
        expect(rig.transmissions()).toBe(1);
        expect(rig.document()).toMatchObject({ status: "ACCEPTED", fiscal_operation_claim_id: null });
        expect(rig.emailSend).toHaveBeenCalledTimes(1);
        // The unsent transitorio leaves no row: a later FAILED one would put the accepted CDE in Fallos.
        expect(rig.deliveries()).toEqual([{ email_type: "dteReceipt", status: "SENT" }]);
      } finally {
        rig.database.close();
      }
    });
  }
});

describe("operator retry of a signed CDE", () => {
  it.each(["FAILED", "SIGNED"])("defers a %s CDE while MH sign-in is down, and the scheduled job completes it", async (status) => {
    const rig = await buildRig(status);
    try {
      rig.mh.signIn = async () => new Response("unavailable", { status: 503 });

      const response = await rig.retry();

      expect({ status: response.status, body: await response.json() }).toEqual({ status: 202, body: { ok: true, deferred: true } });
      expect(rig.document()).toEqual({
        status: "SIGNED",
        transmission_deferred_at: expect.any(String),
        fiscal_operation_claim_id: null
      });
      expect(rig.audits("DTE_TRANSMISSION_DEFERRED")).toEqual([{ actor_type: "SYSTEM", actor_id: null }]);
      expect(rig.audits("DTE_RETRY_ENQUEUED")).toEqual([{ actor_type: "USER", actor_id: "user_operator" }]);
      expect(rig.transmissions()).toBe(0);
      // Same treatment as a new CDE in an outage: the donor gets the "en trámite" e-mail.
      expect(rig.sentEmailTypes()).toEqual(["dteReceiptTransitorio"]);

      rig.mh.signIn = signInAccepted;
      await rig.runScheduledJob();

      expect(rig.transmissions()).toBe(1);
      expect(rig.document()).toMatchObject({ status: "ACCEPTED", fiscal_operation_claim_id: null });

      await rig.runScheduledJob();
      expect(rig.transmissions()).toBe(1);
    } finally {
      rig.database.close();
    }
  });

  it("keeps the claim and does not defer when the connection drops after transmission starts", async () => {
    const rig = await buildRig("FAILED");
    try {
      rig.mh.reception = async () => {
        throw new TypeError("connection reset");
      };

      const response = await rig.retry();

      expect(response.status).toBe(500);
      expect(rig.transmissions()).toBe(1);
      expect(rig.document()).toEqual({
        status: "SIGNED",
        transmission_deferred_at: null,
        fiscal_operation_claim_id: expect.any(String)
      });
      expect(rig.audits("DTE_TRANSMISSION_DEFERRED")).toEqual([]);
      expect(rig.sentEmailTypes()).toEqual([]);

      // MH may hold the document, so neither the job nor the operator may send it again.
      rig.mh.reception = receptionAccepted;
      await rig.runScheduledJob();
      expect((await rig.retry()).status).toBe(409);
      expect(rig.transmissions()).toBe(1);
    } finally {
      rig.database.close();
    }
  });
});

const signInAccepted = async () => jsonResponse({ status: "OK", body: { token: "Bearer test" } });
const receptionAccepted = async () =>
  jsonResponse({ estado: "PROCESADO", selloRecibido: "20269A41C96A1C404F2D8CFA1E1FD32DD5BBBGQE", codigoMsg: "001", descripcionMsg: "RECIBIDO" });

async function buildRig(status: string) {
  const database = migratedDatabase();
  database
    .prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ('session_1', 'user_operator', ?, '2099-01-01T00:00:00.000Z')")
    .run(await sha256Hex(utf8Bytes("test-token")));
  seedSignedCde(database, status);

  const mh: Record<"signIn" | "reception", () => Promise<Response>> = { signIn: signInAccepted, reception: receptionAccepted };
  const fetchMock = vi.fn(async (url: unknown) => {
    if (String(url) === MH_AUTH_URL) return mh.signIn();
    if (String(url) === MH_RECEPCION_URL) return mh.reception();
    throw new Error(`Unexpected request to ${String(url)}`);
  });
  vi.stubGlobal("fetch", fetchMock);

  const db = sqliteD1(database);
  const emailSend = vi.fn(async () => ({ messageId: "provider-message" }));
  const runtime = {
    DB: db,
    APP_ENV: "local",
    MOCK_EXTERNAL_SERVICES: "false",
    EMISOR_CONFIG_JSON: JSON.stringify(emisorConfig()),
    MH_USER_TEST: "10000003520015",
    MH_PASSWORD_TEST: "test-password",
    MH_AUTH_URL_TEST: MH_AUTH_URL,
    MH_RECEPCION_URL_TEST: MH_RECEPCION_URL,
    EMAIL_FROM: "sender@example.org",
    EMAIL: { send: emailSend }
  } as unknown as Env;

  return {
    database,
    mh,
    emailSend,
    // Runs the action once, right before the first statement containing the given SQL executes.
    runBefore: (sqlPart: string, action: () => Promise<void>) => {
      const prepare = db.prepare;
      db.prepare = (sql: string) => {
        const statement = prepare(sql);
        if (!sql.includes(sqlPart)) return statement;
        db.prepare = prepare;
        const first = statement.first.bind(statement) as () => Promise<unknown>;
        statement.first = (async () => {
          await action();
          return first();
        }) as typeof statement.first;
        return statement;
      };
    },
    deliverQueueMessage: () =>
      worker.queue(
        {
          queue: "issuance",
          messages: [{ id: "message_1", body: { advancedDocumentId: "doc_1" }, ack: () => undefined, retry: () => undefined }],
          retryAll: () => undefined
        } as unknown as Parameters<typeof worker.queue>[0],
        runtime
      ),
    retry: () =>
      worker.fetch(
        new Request("https://example.org/api/documents/doc_1/retry", {
          method: "POST",
          headers: { Authorization: "Bearer test-token" }
        }),
        runtime
      ),
    runScheduledJob: () =>
      worker.scheduled({ cron: "*/15 * * * *", scheduledTime: Date.now() } as ScheduledEvent, runtime),
    transmissions: () => fetchMock.mock.calls.filter(([url]) => String(url) === MH_RECEPCION_URL).length,
    document: () => ({
      ...database.prepare("SELECT status, transmission_deferred_at, fiscal_operation_claim_id FROM dte_documents WHERE id = 'doc_1'").get()
    }),
    audits: (action: string) =>
      database
        .prepare("SELECT actor_type, actor_id FROM audit_logs WHERE entity_id = 'doc_1' AND action = ?")
        .all(action)
        .map((row) => ({ ...row })),
    deliveries: () => database.prepare("SELECT email_type, status FROM email_deliveries").all().map((row) => ({ ...row })),
    sentEmailTypes: () =>
      database.prepare("SELECT email_type FROM email_deliveries WHERE status = 'SENT'").all().map((row) => row.email_type)
  };
}

function seedSignedCde(database: DatabaseSync, status: string): void {
  const now = new Date().toISOString();
  const plainJson = JSON.stringify({
    identificacion: {
      version: 2,
      ambiente: "00",
      codigoGeneracion: "11111111-1111-4111-8111-111111111111",
      numeroControl: "DTE-15-M001P004-000000000000999",
      fecEmi: now.slice(0, 10),
      horEmi: "10:00:00",
      tipoMoneda: "USD"
    },
    emisor: { nombre: "MISION EXAMPLEORGANIZATION", numDocumento: "10000003520015" },
    receptor: { nombre: "Example Person", correo: "donor@example.org", tipoDocumento: "13", numDocumento: "100000001", telefono: "70000001" },
    cuerpoDocumento: [{ cantidad: 1, descripcion: "DONACIÓN", valor: 1 }],
    resumen: { valorTotal: 1, totalLetras: null }
  });
  database
    .prepare(
      `INSERT INTO dte_documents (
         id, environment, codigo_generacion, numero_control, status, plain_json, signed_jws,
         amount_cents, issued_at, donor_email, donor_name, created_at, updated_at
       ) VALUES ('doc_1', '00', '11111111-1111-4111-8111-111111111111', 'DTE-15-M001P004-000000000000999',
         ?, ?, 'signed-jws', 100, ?, 'donor@example.org', 'Example Person', ?, ?)`
    )
    .run(status, plainJson, now, now, now);
}
