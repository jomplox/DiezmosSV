import { beforeAll, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import type { DteDocumentRecord } from "../../src/worker/types";
import { DOCUMENT_ACTION_STATES, IN_WINDOW } from "../documentActionStates";
import { makeDocument } from "./fixtures";
import { TEST_RESEND_REQUEST_ID } from "./support/documentDeliveryFixtures";
import { emisorConfig, generatedCertificateXml } from "./support/dteFixtures";
import { env } from "./support/env";
import { migratedDatabase } from "./support/migratedDatabase";
import { insertDocument, openSession, storedRow, storedRows } from "./support/rows";
import { sqliteD1 } from "./support/sqliteD1";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";
import { jsonResponse } from "./support/workerFetchHelpers";

installWorkerFetchGlobals();

const MH = "https://apitest.dtes.mh.gob.sv";
const WITHOUT_SEAL = ["pending", "signed", "transmitted", "in contingency", "rejected", "failed"];

let certificateXml = "";
beforeAll(async () => {
  certificateXml = await generatedCertificateXml("test-password");
});

it.each(WITHOUT_SEAL)("a CDE that is %s has no receipt to resend", async (state) => {
  const rig = buildRig(state);

  expect(await rig.ask("resend")).toMatchObject({ status: 409, body: { error: "document_without_seal" } });
  expect(rig.subjects).toEqual([]);
});

it("resending an invalidated CDE sends its notice, not its receipt", async () => {
  const rig = buildRig("invalidated");

  expect(await rig.ask("resend")).toMatchObject({ status: 200 });
  expect(rig.subjects).toEqual([expect.stringMatching(/^Invalidación de su comprobante/)]);
});

// An unconfirmed resend from before the seal would block the final receipt, and with it the
// CDE's finalization and its invalidation.
it("a CDE accepted later gets its final receipt and can be invalidated", async () => {
  const rig = buildRig("failed");
  rig.failNextEmail();
  await rig.ask("resend");
  rig.workingEmail();
  expect(await rig.ask("retry")).toMatchObject({ status: 200, body: { ok: true } });

  await rig.job("2026-08-09T17:00:00.000Z");
  await rig.job("2026-08-10T17:00:00.000Z");

  expect(rig.document()).toMatchObject({ status: "ACCEPTED", post_accept_finalized_at: expect.any(String) });
  expect(storedRows(rig.database, "email_deliveries")).toEqual([
    expect.objectContaining({ email_type: "dteReceipt", document_status_at_send: "ACCEPTED", status: "SENT" })
  ]);
  expect(await rig.ask("invalidate")).toMatchObject({ status: 200 });
});

function buildRig(state: string) {
  vi.useFakeTimers({ now: new Date(IN_WINDOW), toFake: ["Date"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const database = migratedDatabase();
  openSession(database, "OPERATOR");
  const { document } = DOCUMENT_ACTION_STATES.find((row) => row.state === state)!;
  insertDocument(database, makeDocument({ signed_jws: "signed.by.issuer", donor_email: "donor@example.org", wompi_event_id: null, ...document }));
  vi.stubGlobal("fetch", vi.fn(async (url: unknown) =>
    String(url) === `${MH}/seguridad/auth`
      ? jsonResponse({ status: "OK", body: { token: "Bearer test" } })
      : jsonResponse({ estado: "PROCESADO", codigoMsg: "001", descripcionMsg: "RECIBIDO", selloRecibido: "20269A41C96A1C404F2D8CFA1E1FD32DD5BBBGQE", observaciones: [] })));
  let failing = false;
  const subjects: string[] = [];
  const send = async ({ subject }: { subject: string }) => {
    subjects.push(subject);
    if (failing) throw new Error("connection lost");
    return { messageId: `message-${subjects.length}` };
  };
  const runtime = env(sqliteD1(database), {
    MOCK_EXTERNAL_SERVICES: "false",
    EMISOR_CONFIG_JSON: JSON.stringify(emisorConfig()),
    MH_CERT_XML: certificateXml, MH_CERT_PASSWORD: "test-password",
    MH_USER_TEST: "10000003520015", MH_PASSWORD_TEST: "test-password",
    MH_AUTH_URL_TEST: `${MH}/seguridad/auth`,
    MH_RECEPCION_URL_TEST: `${MH}/fesv/recepciondte`,
    MH_ANULACION_URL_TEST: `${MH}/fesv/anulardte`,
    EMAIL_FROM: "sender@example.org",
    EMAIL: { send } as unknown as SendEmail
  });
  const bodies = { resend: { resendRequestId: TEST_RESEND_REQUEST_ID }, retry: {}, invalidate: { tipoAnulacion: 2, motivoAnulacion: "Prueba" } };
  return {
    database,
    subjects,
    failNextEmail: () => { failing = true; },
    workingEmail: () => { failing = false; },
    ask: async (action: keyof typeof bodies) => {
      const response = await worker.fetch(new Request(`https://example.org/api/documents/doc_1/${action}`, {
        method: "POST",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify(bodies[action])
      }), runtime);
      return { status: response.status, body: await response.json() };
    },
    job: async (now: string) => {
      vi.setSystemTime(new Date(now));
      const pending: Promise<unknown>[] = [];
      await worker.scheduled!(
        { cron: "*/15 * * * *", scheduledTime: Date.parse(now), noRetry() {} } as ScheduledController,
        runtime,
        { waitUntil: (work: Promise<unknown>) => pending.push(work), passThroughOnException() {} } as unknown as ExecutionContext
      );
      await Promise.all(pending);
    },
    document: () => storedRow<DteDocumentRecord>(database, "dte_documents", "doc_1")
  };
}
