import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import worker from "../../src/worker/index";
import type { DteDocumentRecord } from "../../src/worker/types";
import { makeDocument, makeIntent } from "./fixtures";
import { TEST_RESEND_REQUEST_ID } from "./support/documentDeliveryFixtures";
import { emisorConfig, generatedCertificateXml } from "./support/dteFixtures";
import { env } from "./support/env";
import { migratedDatabase } from "./support/migratedDatabase";
import { insertDocument, insertRow, openSession, storedRow, storedRows, updateRow } from "./support/rows";
import { SqliteD1 } from "./support/sqliteD1";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";
import { jsonResponse } from "./support/workerFetchHelpers";

installWorkerFetchGlobals();

// The issuer must deliver the invalidation event to the receptor. So the notice is owed from
// the moment the CDE is INVALIDATED, whatever happens to the request that invalidated it, and
// the donor gets it once. Everything here goes in through the Worker's own entries.

const MH_AUTH_URL = "https://apitest.dtes.mh.gob.sv/seguridad/auth";
const MH_ANULACION_URL = "https://apitest.dtes.mh.gob.sv/fesv/anulardte";
const DONOR = "donor@example.org";
const ALERT_RECIPIENT = "alerts@example.org";
const CONTROL = "DTE-15-M001P004-000000000000009";
const NOW = "2026-07-01T15:00:00.000Z";
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const MARK_DISPATCH = /UPDATE email_deliveries\s+SET provider_dispatch_started_at/;
const RECORD_ALERT = /UPDATE operational_alert_deliveries\s+SET status = \?/;
const FINALIZE = /UPDATE email_deliveries\s+SET status = \?/;
const audit = (action: string) => ({ sql, args }: { sql: string; args: readonly unknown[] }) =>
  sql.includes("INSERT INTO audit_logs") && args.includes(action);
const notSent = () => Object.assign(new Error("rate limited"), { code: "E_RATE_LIMIT_EXCEEDED" });
const SECOND_REQUEST = "22222222-2222-4222-8222-222222222222";
const NOTICE = { document_id: "doc_1", email_type: "dteInvalidation", document_status_at_send: "INVALIDATED" };

let certificateXml = "";
beforeAll(async () => {
  certificateXml = await generatedCertificateXml("test-password");
});

describe("the notice of an accepted invalidation", () => {
  it("is on record as owed before the provider is called, and is sent once", async () => {
    const rig = buildRig();
    let whileSending: unknown;
    rig.provider.onSend = () => {
      whileSending = { document: rig.document().status, notices: rig.notices() };
    };

    const response = await rig.invalidate();

    expect(response).toMatchObject({ status: 200, body: { accepted: true, emailSent: true } });
    expect(whileSending).toMatchObject({
      document: "INVALIDATED",
      notices: [{ ...NOTICE, to_email: DONOR, status: "PENDING", claim_token: expect.any(String) }]
    });
    expect(rig.notices()).toEqual([
      expect.objectContaining({ ...NOTICE, to_email: DONOR, status: "SENT", attempt_no: 1, sent_at: NOW })
    ]);
    expect(rig.audits()).toEqual([{ actor_type: "USER", action: "EMAIL_INVALIDATION_SENT" }]);

    await rig.later(30 * MINUTE);
    await rig.later(25 * HOUR);

    expect(rig.toDonor()).toHaveLength(1);
    expect(rig.alerts()).toEqual([]);
  });

  it.each([
    ["the provider refuses it", (rig: Rig) => rig.provider.failOnce(notSent()), "E_RATE_LIMIT_EXCEEDED", 1],
    ["it cannot be prepared", (rig: Rig) => rig.d1.failOn(MARK_DISPATCH), "EMAIL_PRE_DISPATCH_FAILED", 0]
  ])("is sent by the next scheduled job when %s", async (_case, fault, failureCode, refused) => {
    const rig = buildRig();
    fault(rig);

    const response = await rig.invalidate();

    expect(response).toMatchObject({
      status: 200,
      body: { accepted: true, emailSent: false, emailError: expect.stringContaining("lo reintentará") }
    });
    expect(rig.notices()).toEqual([
      expect.objectContaining({ ...NOTICE, status: "FAILED", outcome_class: "NOT_SENT", failure_code: failureCode, retry_safe: 1 })
    ]);
    expect(rig.toDonor()).toHaveLength(refused);

    await rig.later(MINUTE);
    await rig.later(30 * MINUTE);

    expect(rig.toDonor()).toHaveLength(refused + 1);
    expect(rig.notices()).toEqual([expect.objectContaining({ ...NOTICE, status: "SENT", attempt_no: 2 })]);
    expect(rig.audits()).toEqual([
      { actor_type: "USER", action: "EMAIL_INVALIDATION_FAILED" },
      { actor_type: "SYSTEM", action: "EMAIL_INVALIDATION_SENT" }
    ]);
    expect(rig.alerts()).toEqual([]);
  });

  it("is sent by the scheduled job when the request stopped before sending it", async () => {
    const rig = buildRig();
    // The request stops as soon as the invalidation is saved: nothing after that reaches the database.
    let stopped = false;
    let restarted = false;
    rig.d1.failOn(() => {
      stopped ||= !rig.database.isTransaction && rig.document().status === "INVALIDATED";
      return stopped && !restarted;
    }, { times: Infinity });

    expect(await rig.invalidate()).toMatchObject({ status: 200, body: { accepted: true, emailSent: false } });
    restarted = true;
    expect(rig.notices()).toEqual([expect.objectContaining({ status: "PENDING", provider_dispatch_started_at: null })]);

    await rig.later(14 * MINUTE);
    expect(rig.toDonor()).toHaveLength(0);
    await rig.later(2 * MINUTE);
    await rig.later(30 * MINUTE);

    expect(rig.toDonor()).toHaveLength(1);
    expect(rig.notices()).toEqual([expect.objectContaining({ ...NOTICE, status: "SENT" })]);
  });

  it("goes to the address the CDE has when the job sends it", async () => {
    const rig = buildRig();
    rig.provider.failOnce(notSent());
    await rig.invalidate();
    updateRow(rig.database, "dte_documents", "doc_1", { donor_email: "corrected@example.org" });

    await rig.later(MINUTE);

    expect(rig.messages.at(-1)?.to).toBe("corrected@example.org");
    expect(rig.notices()).toEqual([expect.objectContaining({ status: "SENT", to_email: "corrected@example.org" })]);
  });

  it.each([
    ["the provider's answer is lost", undefined, "UNKNOWN", "no se pudo confirmar"],
    ["the provider could not deliver it", "E_DELIVERY_FAILED", "NOT_DELIVERED", "no pudo entregarse"]
  ])("waits for a person when %s", async (_case, code, outcomeClass, message) => {
    const rig = buildRig();
    rig.provider.failOnce(Object.assign(new Error("failure"), code ? { code } : {}));

    const response = await rig.invalidate();

    expect(response).toMatchObject({
      status: 200,
      body: { accepted: true, emailSent: false, emailError: expect.stringContaining(message) }
    });
    await rig.later(16 * MINUTE);
    await rig.later(25 * HOUR);

    expect(rig.toDonor()).toHaveLength(1);
    expect(rig.notices()).toEqual([
      expect.objectContaining({ ...NOTICE, status: "FAILED", outcome_class: outcomeClass, retry_safe: 0 })
    ]);
    expect(rig.alerts()).toEqual([expect.stringContaining(message)]);
  });

  it("is reported as sent, once, when only its audit fails", async () => {
    const rig = buildRig();
    rig.d1.failOn(audit("EMAIL_INVALIDATION_SENT"));

    const response = await rig.invalidate();

    expect(response).toMatchObject({ status: 200, body: { accepted: true, emailSent: true } });
    expect(response.body).not.toHaveProperty("emailError");
    expect(rig.notices()).toEqual([expect.objectContaining({ ...NOTICE, status: "SENT" })]);
    expect(rig.audits()).toEqual([]);
    expect(rig.loggedEvents()).toContain("invalidation_notice_audit_failed");
    await rig.later(16 * MINUTE);
    expect(rig.toDonor()).toHaveLength(1);
  });

  it("is not sent again when its result could not be recorded, and a person is told once", async () => {
    const rig = buildRig();
    rig.d1.failOn(FINALIZE);

    const response = await rig.invalidate();

    expect(response).toMatchObject({ status: 200, body: { accepted: true, emailSent: false, emailError: expect.any(String) } });
    expect(rig.document().status).toBe("INVALIDATED");

    await rig.later(16 * MINUTE);
    await rig.later(16 * MINUTE);
    await rig.later(25 * HOUR);

    expect(rig.toDonor()).toHaveLength(1);
    expect(rig.notices()).toEqual([
      expect.objectContaining({ ...NOTICE, status: "FAILED", outcome_class: "UNKNOWN", failure_code: "EMAIL_RESULT_NOT_RECORDED", retry_safe: 0 })
    ]);
    expect(rig.alerts()).toEqual([expect.stringContaining("no se pudo confirmar")]);
  });

  it("stops after 24 hours and tells a person once", async () => {
    const rig = buildRig();
    rig.provider.fail(notSent());
    await rig.invalidate();

    await rig.later(12 * HOUR);
    await rig.later(11 * HOUR);
    expect(rig.toDonor()).toHaveLength(3);
    expect(rig.alerts()).toEqual([]);

    await rig.later(2 * HOUR);
    rig.provider.fail(undefined);
    await rig.later(MINUTE);
    await rig.later(24 * HOUR);

    expect(rig.toDonor()).toHaveLength(3);
    expect(rig.notices()).toEqual([
      expect.objectContaining({ ...NOTICE, status: "FAILED", outcome_class: "NOT_SENT", failure_code: "EMAIL_RETRY_WINDOW_CLOSED", retry_safe: 0 })
    ]);
    expect(rig.alerts()).toEqual([expect.stringContaining("24 horas")]);
    expect(rig.audits().at(-1)).toEqual({ actor_type: "SYSTEM", action: "EMAIL_INVALIDATION_FAILED" });
  });

  it("is sent once when two scheduled jobs overlap", async () => {
    const rig = buildRig();
    rig.provider.failOnce(notSent());
    await rig.invalidate();

    rig.wait(MINUTE);
    await Promise.all([rig.runScheduledJob(), rig.runScheduledJob()]);

    expect(rig.toDonor()).toHaveLength(2);
    expect(rig.notices()).toEqual([expect.objectContaining({ status: "SENT", attempt_no: 2 })]);
  });

  it("is left alone by a scheduled job that runs while the request is sending it", async () => {
    const rig = buildRig();
    rig.provider.onSend = () => rig.runScheduledJob();

    expect(await rig.invalidate()).toMatchObject({ status: 200, body: { accepted: true, emailSent: true } });

    expect(rig.toDonor()).toHaveLength(1);
    expect(rig.notices()).toEqual([expect.objectContaining({ status: "SENT", attempt_no: 1 })]);
    expect(rig.alerts()).toEqual([]);
  });

  it("does not hold up the other notices when one fails", async () => {
    const rig = buildRig();
    insertDocument(rig.database, acceptedDocument({
      id: "doc_2",
      wompi_event_id: "wompi_2",
      codigo_generacion: "7CAE5F7E-A590-4573-8EF2-FE48B14796C4",
      numero_control: "DTE-15-M001P004-000000000000010",
      donor_email: "second@example.org"
    }));
    rig.provider.fail(notSent());
    await rig.invalidate("doc_1");
    await rig.invalidate("doc_2");
    rig.provider.fail(undefined);
    rig.d1.failOn(({ sql, args }) => /INSERT INTO email_deliveries/.test(sql) && args.includes("doc_1"));

    await rig.later(MINUTE);

    expect(rig.loggedEvents()).toContain("invalidation_notice_retry_failed");
    expect(rig.notices().map(({ document_id, status }) => [document_id, status])).toEqual([["doc_1", "FAILED"], ["doc_2", "SENT"]]);
  });
});

describe("the alert that a notice waits for a person", () => {
  const lostAnswer = () => new Error("socket hang up");
  const undelivered = () => Object.assign(new Error("failure"), { code: "E_DELIVERY_FAILED" });

  // Each way a notice ends with a person: what comes first, then the run that ends it.
  const endings: Array<[string, (rig: Rig) => unknown, (rig: Rig) => Promise<unknown>]> = [
    ["the request gets no clear answer", (rig) => rig.provider.failOnce(lostAnswer()), (rig) => rig.invalidate()],
    ["the job gets no clear answer", async (rig) => {
      rig.provider.failOnce(notSent());
      await rig.invalidate();
      rig.provider.failOnce(lostAnswer());
    }, (rig) => rig.later(MINUTE)],
    ["the job finds no recorded result", async (rig) => {
      rig.d1.failOn(FINALIZE);
      await rig.invalidate();
    }, (rig) => rig.later(16 * MINUTE)],
    ["the job finds the 24 hours over", async (rig) => {
      rig.provider.fail(notSent());
      await rig.invalidate();
    }, (rig) => rig.later(25 * HOUR)]
  ];

  it.each(endings)("arrives once wherever the database fails while %s", async (_case, before, end) => {
    /**
     * Fails the nth statement after the invalidation is saved, or after the job lists what is
     * owed: that one alone, or with all after it, as when the Worker stops.
     */
    const run = async (fault?: { nth: number; stops: boolean }) => {
      const rig = buildRig();
      await before(rig);
      const earlier = rig.d1.statements.length;
      const reached = () => {
        const start = rig.d1.statements.findIndex(({ sql }, index) => index >= earlier && /INSERT INTO email_deliveries|AS owed/.test(sql));
        return start < 0 ? 0 : rig.d1.statements.length - 1 - start;
      };
      let recovered = false;
      if (fault) {
        rig.d1.failOn(() => !recovered && (fault.stops ? reached() >= fault.nth : reached() === fault.nth), { times: Infinity });
      }
      await end(rig).catch(() => undefined);
      recovered = true;
      const statements = reached();
      for (let hour = 0; hour < 3; hour += 1) await rig.later(61 * MINUTE);
      return { statements, alerts: rig.alerts().length, notices: rig.notices().map(({ status }) => status) };
    };

    const { statements } = await run();
    const wrong: unknown[] = [];
    for (let nth = 1; nth <= statements; nth += 1) {
      for (const stops of [false, true]) {
        const { alerts, notices } = await run({ nth, stops });
        if (alerts !== 1 || notices.join() !== "FAILED") wrong.push({ nth, stops, alerts, notices });
      }
    }
    expect(wrong).toEqual([]);
  }, 60_000);

  it.each([
    ["refuses it", notSent()],
    ["gives no clear answer", lostAnswer()],
    ["cannot deliver it", undelivered()]
  ])("arrives once when the provider %s for longer than the notice is retried", async (_case, outage) => {
    const rig = buildRig();
    rig.provider.fail(notSent());
    rig.alertProvider.fail(outage);
    await rig.invalidate();
    await rig.later(24 * HOUR);
    for (let run = 0; run < 8; run += 1) await rig.later(15 * MINUTE);

    const toDonor = rig.toDonor().length;
    expect(rig.alerts()).toEqual([]);
    // Tried again every hour at most: one whose answer was lost may have arrived.
    expect(rig.alertAttempts()).toBeLessThanOrEqual(3);

    rig.provider.fail(undefined);
    rig.alertProvider.fail(undefined);
    for (let run = 0; run < 12; run += 1) await rig.later(15 * MINUTE);

    expect(rig.alerts()).toEqual([expect.stringContaining("24 horas")]);
    expect(rig.toDonor()).toHaveLength(toDonor);
    expect(rig.audits().filter(({ action }) => action === "EMAIL_INVALIDATION_FAILED")).toHaveLength(2);
  });

  it.each([
    ["is refused", notSent()],
    ["gets no clear answer", lostAnswer()],
    ["is accepted", undefined]
  ])("arrives once when it %s and one write of that result is lost", async (_case, failure) => {
    const rig = buildRig();
    rig.provider.failOnce(lostAnswer());
    rig.alertProvider.failOnce(failure);
    rig.d1.failOn(RECORD_ALERT);
    await rig.invalidate();

    for (let hour = 0; hour < 3; hour += 1) await rig.later(61 * MINUTE);

    expect(rig.alerts()).toEqual([expect.stringContaining("no se pudo confirmar")]);
  });

  it.each([
    ["every hour while the provider refuses it", notSent(), [1, 2, 3, 4, 5, 6]],
    ["every hour for a day, then daily, while it may have arrived", lostAnswer(), [1, 2, 3, 4, 4, 5]]
  ])("is tried again %s", async (_case, failure, expected) => {
    const rig = buildRig();
    rig.provider.failOnce(lostAnswer());
    rig.alertProvider.fail(failure);
    await rig.invalidate();

    const attempts = [rig.alertAttempts()];
    for (const wait of [HOUR, HOUR, 24 * HOUR, 2 * HOUR, 23 * HOUR]) {
      await rig.later(wait + MINUTE);
      attempts.push(rig.alertAttempts());
    }

    expect(attempts).toEqual(expected);
  });

  it("is a sign in Fallos when no address is set for alerts, until the notice is on record as sent", async () => {
    const rig = buildRig();
    rig.alertsGoTo("");
    rig.provider.failOnce(notSent());
    await rig.invalidate();
    expect(await rig.fallos()).toEqual([]);

    rig.provider.failOnce(lostAnswer());
    await rig.later(MINUTE);
    await rig.later(HOUR);

    expect(rig.alertAttempts()).toBe(0);
    expect(await rig.fallos()).toEqual([{ id: "doc_1", status: "INVALIDATED", invalidation_notice_review: "UNKNOWN" }]);

    insertRow(rig.database, "email_deliveries", {
      ...NOTICE, id: "email_by_hand", to_email: DONOR, provider_response_json: "{}", status: "SENT"
    });
    expect(await rig.fallos()).toEqual([]);
  });

  it("is sent for a notice that still waits once an address is set", async () => {
    const rig = buildRig();
    rig.alertsGoTo("");
    rig.provider.failOnce(lostAnswer());
    await rig.invalidate();
    await rig.later(HOUR);
    rig.alertsGoTo(ALERT_RECIPIENT);

    await rig.later(15 * MINUTE);
    await rig.later(2 * HOUR);

    expect(rig.alerts()).toEqual([expect.stringContaining("no se pudo confirmar")]);
  });
});

describe("saving an invalidation MH accepted", () => {
  it("is not blocked by a notice row that is already there", async () => {
    const first = buildRig();
    await first.invalidate();
    const { idempotency_key } = first.notices()[0];

    const rig = buildRig();
    const existing = insertRow(rig.database, "email_deliveries", {
      ...NOTICE,
      id: "email_existing",
      to_email: DONOR,
      status: "SENT",
      provider_response_json: "{}",
      idempotency_key
    });

    const response = await rig.invalidate();

    expect(response).toMatchObject({ status: 200, body: { accepted: true, emailSent: false, emailError: expect.any(String) } });
    expect(rig.document()).toMatchObject({ status: "INVALIDATED", fiscal_operation_claim_id: null });
    await rig.later(16 * MINUTE);
    expect(rig.notices()).toEqual([expect.objectContaining(existing)]);
    expect(rig.toDonor()).toEqual([]);
  });

  it("owes no notice when the CDE has no address", async () => {
    const rig = buildRig({ donor_email: null });

    const response = await rig.invalidate();

    expect(response).toMatchObject({ status: 200, body: { accepted: true, emailSent: false } });
    expect(response.body).not.toHaveProperty("emailError");
    expect(rig.notices()).toEqual([]);
  });

  it("owes no notice when MH rejects the invalidation", async () => {
    const rig = buildRig();
    rig.mh.answer = { estado: "RECHAZADO", codigoMsg: "027", descripcionMsg: "DATO NO COINCIDE", selloRecibido: null, observaciones: [] };

    expect(await rig.invalidate()).toMatchObject({ status: 409, body: { accepted: false } });

    expect(rig.document().status).toBe("ACCEPTED");
    expect(rig.notices()).toEqual([]);
    await rig.later(16 * MINUTE);
    expect(rig.messages).toEqual([]);
  });
});

describe("an operator's resend for an invalidated CDE", () => {
  const lostAnswer = () => new Error("socket hang up");
  /** The Worker stops with the notice claimed and not yet handed to the provider. */
  const stopBeforeSending = (rig: Rig) => {
    rig.d1.failOn(MARK_DISPATCH);
    rig.d1.failOn(FINALIZE);
  };
  const giveUpAfterADay = async (rig: Rig) => {
    rig.provider.fail(notSent());
    await rig.invalidate();
    await rig.later(25 * HOUR);
    rig.provider.fail(undefined);
  };
  const review = async (rig: Rig) => (await rig.fallos()).map(({ invalidation_notice_review }) => invalidation_notice_review);

  it.each<[string, (rig: Rig) => unknown, { waits: string[]; answer: object; byOperator: number; byJob: number; after: string[] }]>([
    ["has no notice, as an older invalidation", (rig) => updateRow(rig.database, "dte_documents", "doc_1", { status: "INVALIDATED" }),
      { waits: [], answer: { status: 200 }, byOperator: 1, byJob: 0, after: [] }],
    ["was sent its notice", (rig) => rig.invalidate(),
      { waits: [], answer: { status: 200 }, byOperator: 1, byJob: 0, after: [] }],
    ["has a notice not sent yet", (rig) => { stopBeforeSending(rig); return rig.invalidate(); },
      { waits: [], answer: { status: 409, body: { error: "resend_in_progress" } }, byOperator: 0, byJob: 1, after: [] }],
    ["has a notice the job will retry", (rig) => { rig.provider.failOnce(notSent()); return rig.invalidate(); },
      { waits: [], answer: { status: 200 }, byOperator: 1, byJob: 0, after: [] }],
    ["has a notice that did not leave in 24 hours", giveUpAfterADay,
      { waits: ["NOT_SENT"], answer: { status: 200 }, byOperator: 1, byJob: 0, after: [] }],
    ["has a notice that was not delivered", (rig) => {
      rig.provider.failOnce(Object.assign(new Error("failure"), { code: "E_DELIVERY_FAILED" }));
      return rig.invalidate();
    }, { waits: ["NOT_DELIVERED"], answer: { status: 200 }, byOperator: 1, byJob: 0, after: [] }],
    ["has a notice with no clear answer", (rig) => { rig.provider.failOnce(lostAnswer()); return rig.invalidate(); },
      { waits: ["UNKNOWN"], answer: { status: 409, body: { error: "resend_requires_review" } }, byOperator: 0, byJob: 0, after: ["UNKNOWN"] }]
  ])("never makes the job send the notice again when the CDE %s", async (_case, before, expected) => {
    const rig = buildRig();
    await before(rig);
    const document = rig.document();
    const earlier = rig.toDonor().length;
    expect(await review(rig)).toEqual(expected.waits);

    expect(await rig.resend()).toMatchObject(expected.answer);
    expect(rig.toDonor()).toHaveLength(earlier + expected.byOperator);
    for (const wait of [MINUTE, 16 * MINUTE, 25 * HOUR]) await rig.later(wait);

    expect(rig.toDonor()).toHaveLength(earlier + expected.byOperator + expected.byJob);
    expect(await review(rig)).toEqual(expected.after);
    for (const { subject } of rig.toDonor()) expect(subject).toBe(`Invalidación de su comprobante ${CONTROL}`);
    expect(rig.document()).toEqual(document);
  });

  it("records the notice as what was resent", async () => {
    const rig = buildRig({ status: "INVALIDATED" });

    await rig.resend();

    expect(rig.notices()).toEqual([expect.objectContaining({ ...NOTICE, status: "SENT", to_email: DONOR })]);
    expect(storedRows(rig.database, "audit_logs")).toEqual([
      expect.objectContaining({ action: "EMAIL_RESENT", summary: "Aviso de invalidación reenviado al correo registrado." })
    ]);
  });

  it("is finished by the job, once, when it did not leave", async () => {
    const rig = buildRig({ status: "INVALIDATED" });
    rig.provider.failOnce(notSent());

    expect(await rig.resend()).toMatchObject({ status: 502, body: { outcomeClass: "NOT_SENT" } });
    expect(rig.alerts()).toEqual([expect.stringContaining(`El aviso de invalidación del CDE ${CONTROL} no pudo reenviarse`)]);
    expect(rig.messages.at(-1)).toMatchObject({ to: ALERT_RECIPIENT, subject: expect.stringContaining("Fallo al reenviar aviso de invalidación") });
    for (const wait of [MINUTE, 16 * MINUTE, 25 * HOUR]) await rig.later(wait);

    expect(rig.toDonor()).toHaveLength(2);
    expect(rig.notices().map(({ status }) => status)).toEqual(["FAILED", "SENT"]);
    expect(await rig.fallos()).toEqual([]);
  });

  it("is left to a person after 24 hours, and can then be sent", async () => {
    const rig = buildRig({ status: "INVALIDATED" });
    rig.provider.fail(notSent());
    await rig.resend();
    // The database stamps the row with its own clock, which this test does not move.
    updateRow(rig.database, "email_deliveries", rig.notices()[0].id, { created_at: NOW });
    await rig.later(12 * HOUR);
    await rig.later(13 * HOUR);
    const attempts = rig.toDonor().length;
    await rig.later(HOUR);
    await rig.later(24 * HOUR);

    expect(rig.toDonor()).toHaveLength(attempts);
    expect(rig.alerts().slice(1)).toEqual([expect.stringContaining("24 horas")]);
    expect(await review(rig)).toEqual(["NOT_SENT"]);

    rig.provider.fail(undefined);
    expect(await rig.resend(SECOND_REQUEST)).toMatchObject({ status: 200 });
    expect(await rig.fallos()).toEqual([]);
  });

  it("waits for a person, told once, when its answer is lost", async () => {
    const rig = buildRig();
    await giveUpAfterADay(rig);
    expect(rig.alerts()).toHaveLength(1);
    rig.provider.failOnce(lostAnswer());

    expect(await rig.resend()).toMatchObject({ status: 502, body: { outcomeClass: "UNKNOWN" } });
    const sent = rig.toDonor().length;
    // It may have arrived, so the sign must no longer say that it was not sent.
    expect(await review(rig)).toEqual(["UNKNOWN"]);
    expect(await rig.resend(SECOND_REQUEST)).toMatchObject({ status: 409, body: { error: "resend_requires_review" } });
    for (const wait of [MINUTE, 2 * HOUR, 25 * HOUR]) await rig.later(wait);

    expect(rig.toDonor()).toHaveLength(sent);
    expect(rig.alerts()).toHaveLength(2);
  });

  it("tells a person again when the same request first did not leave and then may have", async () => {
    const rig = buildRig({ status: "INVALIDATED" });
    rig.provider.failOnce(notSent());
    await rig.resend();
    rig.provider.failOnce(lostAnswer());
    await rig.resend();

    expect(rig.notices()).toHaveLength(1);
    expect(rig.alerts()).toHaveLength(2);
  });

  it.each<[string, (rig: Rig) => void, number, object]>([
    ["before it reached the provider", stopBeforeSending, 0, { status: 200 }],
    // This one may have arrived, so another press must not send it twice.
    ["before its result was recorded", (rig) => rig.d1.failOn(FINALIZE), 1, { status: 409, body: { error: "resend_requires_review" } }]
  ])("does not stay in progress when the donor has a notice and it stopped %s", async (_case, stop, left, answer) => {
    const rig = buildRig();
    await rig.invalidate();
    stop(rig);
    expect((await rig.resend()).status).toBe(500);
    for (const wait of [16 * MINUTE, 25 * HOUR]) await rig.later(wait);

    // The job only closes it: the donor was told, so it sends nothing and asks nobody.
    expect(rig.toDonor()).toHaveLength(1 + left);
    expect(rig.alerts()).toEqual([]);
    expect(await rig.fallos()).toEqual([]);

    expect(await rig.resend(SECOND_REQUEST)).toMatchObject(answer);
    expect(rig.toDonor()).toHaveLength(2);
  });

  it.each([
    ["was not sent", (rig: Rig) => rig.provider.failOnce(notSent()), 1],
    ["stopped before it reached the provider", stopBeforeSending, 0]
  ])("is not sent by the job when it %s and staff then sent the notice by hand", async (_case, fault, left) => {
    const rig = buildRig({ status: "INVALIDATED" });
    fault(rig);
    await rig.resend();
    // The row docs/fiscal-claim-reconciliation.md asks for says nothing of the CDE's state.
    insertRow(rig.database, "email_deliveries", {
      ...NOTICE, id: "email_by_hand", to_email: DONOR, provider_response_json: "{}", status: "SENT", document_status_at_send: null
    });

    for (const wait of [16 * MINUTE, 25 * HOUR]) await rig.later(wait);

    expect(rig.toDonor()).toHaveLength(left);
  });

  it("does not stay in progress when it stopped and the CDE has no address of its own", async () => {
    const rig = buildRig({ status: "INVALIDATED", donor_email: null });
    stopBeforeSending(rig);
    expect((await rig.resend(TEST_RESEND_REQUEST_ID, "doc_1", DONOR)).status).toBe(500);

    await rig.later(16 * MINUTE);

    expect(rig.toDonor()).toEqual([]);
    expect(await rig.fallos()).toEqual([]);
    expect(await rig.resend(SECOND_REQUEST, "doc_1", DONOR)).toMatchObject({ status: 200 });
  });

  it.each([
    ["before the e-mail is claimed", "INSERT OR IGNORE INTO email_deliveries"],
    ["as the e-mail is handed to the provider", MARK_DISPATCH]
  ])("sends no receipt when the invalidation completes %s, and then sends the notice", async (_moment, statement) => {
    const rig = buildRig();
    rig.d1.pauseBefore(statement, () => rig.invalidate());

    expect(await rig.resend()).toEqual({
      status: 409,
      body: {
        error: "receipt_superseded",
        message: "El CDE cambió de estado mientras se preparaba el correo. El comprobante no se envió; revise el estado del CDE."
      }
    });
    expect(rig.document().status).toBe("INVALIDATED");
    // The invalidation sent its own notice. The receipt leaves no row that says it failed.
    expect(rig.toDonor().map(({ subject }) => subject)).toEqual([`Invalidación de su comprobante ${CONTROL}`]);
    expect(storedRows(rig.database, "email_deliveries")).toEqual([expect.objectContaining({ ...NOTICE, status: "SENT" })]);

    expect(await rig.resend()).toMatchObject({ status: 200 });
    expect(new Set(rig.toDonor().map(({ subject }) => subject)).size).toBe(1);
  });

  it("sends no receipt while MH is answering an invalidation", async () => {
    const rig = buildRig();
    rig.d1.pauseBefore(MARK_DISPATCH, () => updateRow(rig.database, "dte_documents", "doc_1", {
      fiscal_operation_claim_id: "fiscal_1", fiscal_operation_claimed_at: NOW, fiscal_operation_kind: "INVALIDATION"
    }));

    // Another press would be refused now, and would send a second notice once MH answers.
    const message = "El resultado fiscal está pendiente de conciliación; no se puede reenviar un comprobante potencialmente incorrecto.";
    expect(await rig.resend()).toEqual({ status: 409, body: { error: "receipt_superseded", message } });
    expect(await rig.resend()).toEqual({ status: 409, body: { error: "fiscal_outcome_pending_reconciliation", message } });

    expect(rig.messages).toEqual([]);
    expect(storedRows(rig.database, "email_deliveries")).toEqual([]);
  });

  it("sends one notice when the job runs at the same moment", async () => {
    const rig = buildRig();
    rig.provider.failOnce(notSent());
    await rig.invalidate();
    rig.provider.onSend = () => rig.runScheduledJob();

    expect(await rig.resend()).toMatchObject({ status: 200 });

    expect(rig.toDonor()).toHaveLength(2);
    expect(rig.notices().map(({ status }) => status)).toEqual(["FAILED", "SENT"]);
  });

  it("can be asked for again after the Worker stopped before sending it", async () => {
    const rig = buildRig();
    await giveUpAfterADay(rig);
    const earlier = rig.toDonor().length;
    stopBeforeSending(rig);
    expect((await rig.resend()).status).toBe(500);
    expect(await rig.resend(SECOND_REQUEST)).toMatchObject({ status: 409, body: { error: "resend_in_progress" } });

    await rig.later(16 * MINUTE);
    expect(await rig.resend(SECOND_REQUEST)).toMatchObject({ status: 200 });

    expect(rig.toDonor()).toHaveLength(earlier + 1);
    expect(await rig.fallos()).toEqual([]);
  });
});

describe("the scheduled job", () => {
  // As the Worker wrote them until this job existed: no claim token.
  const before = { ...NOTICE, id: "email_old", to_email: DONOR, provider_response_json: "{}" };

  it.each([
    ["was recorded as failed", { ...before, status: "FAILED" }],
    ["was recorded as failed and marked safe to retry", { ...before, status: "FAILED", outcome_class: "NOT_SENT", retry_safe: 1 }],
    ["was left pending", { ...before, status: "PENDING", claim_attempted_at: "2026-06-30T15:00:00.000Z" }],
    ["was sent", { ...before, status: "SENT" }],
    ["left no record", null]
  ])("e-mails nobody for an earlier invalidation whose notice %s", async (_case, row) => {
    const rig = buildRig({ status: "INVALIDATED" });
    if (row) insertRow(rig.database, "email_deliveries", row);

    await rig.later(16 * MINUTE);
    await rig.later(25 * HOUR);

    expect(rig.messages).toEqual([]);
    expect(await rig.fallos()).toEqual([]);
    expect(rig.notices()).toEqual(row ? [expect.objectContaining(row)] : []);
  });

  it("leaves the notice of a reconciled invalidation to staff, before and after they record it", async () => {
    const rig = buildRig({
      fiscal_operation_claim_id: "fiscal_ambiguous",
      fiscal_operation_claimed_at: NOW,
      fiscal_operation_kind: "INVALIDATION"
    });
    // docs/fiscal-claim-reconciliation.md, "Definitive invalidation result".
    updateRow(rig.database, "dte_documents", "doc_1", {
      status: "INVALIDATED",
      fiscal_operation_claim_id: null,
      fiscal_operation_claimed_at: null,
      fiscal_operation_kind: null
    });
    await rig.later(16 * MINUTE);
    insertRow(rig.database, "email_deliveries", { ...before, id: "email_by_hand", status: "SENT" });
    await rig.later(16 * MINUTE);

    expect(rig.messages).toEqual([]);
  });

  it.each([
    ["was not sent", (rig: Rig) => rig.provider.failOnce(notSent())],
    ["has no recorded result", (rig: Rig) => rig.d1.failOn(FINALIZE)]
  ])("neither sends nor asks about a notice that %s and staff then sent by hand", async (_case, fault) => {
    const rig = buildRig();
    fault(rig);
    await rig.invalidate();
    insertRow(rig.database, "email_deliveries", { ...before, id: "email_by_hand", status: "SENT" });

    await rig.later(16 * MINUTE);
    await rig.later(25 * HOUR);

    expect(rig.toDonor()).toHaveLength(1);
    expect(rig.alerts()).toEqual([]);
  });
});

describe("one run of the scheduled job", () => {
  const owe = async (rig: Rig, last: number, first = 1) => {
    for (let index = first; index <= last; index += 1) {
      const id = `doc_${index}`;
      if (index > 1) {
        insertDocument(rig.database, acceptedDocument({
          id,
          wompi_event_id: `wompi_${index}`,
          codigo_generacion: `7CAE5F7E-A590-4573-8EF2-FE48B14796${String(index).padStart(2, "0")}`,
          numero_control: `DTE-15-M001P004-0000000000001${String(index).padStart(2, "0")}`,
          donor_email: `donor${index}@example.org`
        }));
      }
      rig.wait(1000);
      await rig.invalidate(id);
    }
  };
  const tried = (rig: Rig) => rig.notices().map(({ attempt_no }) => attempt_no);

  it("tries a few notices, the longest waiting first, and goes on to the other jobs", async () => {
    const rig = buildRig();
    rig.provider.fail(notSent());
    await owe(rig, 7);
    insertRow(rig.database, "donation_intents", makeIntent({ id: "intent_due", status: "PENDING", wompi_id_enlace: null, expires_at: NOW }));

    await rig.later(MINUTE);
    expect(tried(rig)).toEqual([2, 2, 2, 2, 2, 1, 1]);
    expect(storedRow(rig.database, "donation_intents", "intent_due")).toMatchObject({ status: "EXPIRED" });

    // Notices that keep failing do not keep the newer ones waiting.
    await rig.later(15 * MINUTE);
    expect(tried(rig).slice(5)).toEqual([2, 2]);
  });

  it.each([
    ["was sent", () => undefined],
    ["is refused every time", (rig: Rig) => rig.alertProvider.fail(notSent())],
    ["went out and could not be recorded", (rig: Rig) => rig.d1.failOn(RECORD_ALERT, { times: Infinity })],
    ["has no address to go to", (rig: Rig) => rig.alertsGoTo("")]
  ])("reaches a new notice behind many that wait for a person and whose alert %s", async (_case, alerts) => {
    const rig = buildRig();
    rig.provider.fail(new Error("socket hang up"));
    alerts(rig);
    await owe(rig, 24);
    rig.wait(2 * HOUR);
    rig.provider.fail(notSent());
    await owe(rig, 25, 25);
    rig.provider.fail(undefined);

    for (let run = 0; run < 12; run += 1) await rig.later(15 * MINUTE);

    expect(rig.notices().at(-1)).toMatchObject({ document_id: "doc_25", status: "SENT" });
  });

  it.each<[string, (rig: Rig) => unknown]>([
    ["notices that wait for a person", async (rig) => {
      rig.provider.fail(notSent());
      await owe(rig, 5);
      for (let day = 0; day < 2; day += 1) await rig.later(25 * HOUR);
    }],
    ["notices that were sent", (rig) => owe(rig, 5)],
    ["invalidations without an address", async (rig) => {
      await owe(rig, 5);
      rig.database.exec("DELETE FROM email_deliveries; UPDATE dte_documents SET donor_email = NULL;");
    }]
  ])("reaches a new notice behind resends that did not leave after %s", async (_case, before) => {
    const rig = buildRig();
    await before(rig);
    rig.provider.fail(notSent());
    for (let index = 1; index <= 5; index += 1) {
      expect(await rig.resend(`${index}1111111-1111-4111-8111-111111111111`, `doc_${index}`, "typed@example.org")).toMatchObject({ status: 502 });
    }
    await owe(rig, 6, 6);
    rig.provider.fail(undefined);

    for (let run = 0; run < 3; run += 1) await rig.later(15 * MINUTE);

    expect(rig.notices().at(-1)).toMatchObject({ document_id: "doc_6", status: "SENT" });
  });

  it.each([
    ["bounced", { status: "FAILED", outcome_class: "NOT_DELIVERED", retry_safe: 0 }],
    ["was sent", { status: "SENT" }]
  ])("still retries the notice of a CDE whose receipt %s", async (_case, receipt) => {
    const rig = buildRig();
    insertRow(rig.database, "email_deliveries", {
      id: "email_receipt", document_id: "doc_1", to_email: DONOR, provider_response_json: "{}",
      email_type: "dteReceipt", document_status_at_send: "ACCEPTED", ...receipt
    });
    rig.provider.failOnce(notSent());
    await rig.invalidate();

    await rig.later(MINUTE);

    expect(rig.notices()).toEqual([expect.objectContaining({ status: "SENT" })]);
  });
});

type Message = { to: string; subject: string; text: string };

function sender() {
  let failure: unknown;
  let once = false;
  return {
    onSend: undefined as (() => unknown) | undefined,
    fail: (error: unknown) => { failure = error; once = false; },
    failOnce: (error: unknown) => { failure = error; once = true; },
    send: async function () {
      await this.onSend?.();
      const error = failure;
      if (once) failure = undefined;
      if (error) throw error;
    }
  };
}
type Rig = ReturnType<typeof buildRig>;

function acceptedDocument(overrides: Partial<DteDocumentRecord> = {}): DteDocumentRecord {
  return makeDocument({ donor_email: DONOR, signed_jws: "signed", ...overrides });
}

/** One accepted and finished CDE, MH accepting its invalidation, at NOW. */
function buildRig(overrides: Partial<DteDocumentRecord> = {}) {
  vi.useFakeTimers({ now: new Date(NOW), toFake: ["Date"] });
  const database = migratedDatabase();
  openSession(database, "OPERATOR");
  insertRow(database, "app_settings", { key: "alert_email", value: ALERT_RECIPIENT });
  insertDocument(database, acceptedDocument(overrides));

  const mh = {
    answer: { estado: "PROCESADO", codigoMsg: "001", descripcionMsg: "Recibida", selloRecibido: "2026INVALIDACIONSEAL", observaciones: [] } as object
  };
  vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
    if (String(url) === MH_AUTH_URL) return jsonResponse({ status: "OK", body: { token: "Bearer test" } });
    if (String(url) === MH_ANULACION_URL) return jsonResponse(mh.answer);
    throw new Error(`Unexpected request to ${String(url)}`);
  }));
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

  const messages: Message[] = [];
  const alertsReceived: Message[] = [];
  // How the provider answers for the donor's e-mails, and for the operator's.
  const provider = sender();
  const alertProvider = sender();
  const d1 = new SqliteD1(database);
  const runtime = env(d1.database, {
    MOCK_EXTERNAL_SERVICES: "false",
    EMISOR_CONFIG_JSON: JSON.stringify(emisorConfig()),
    MH_CERT_XML: certificateXml,
    MH_CERT_PASSWORD: "test-password",
    MH_USER_TEST: "10000003520015",
    MH_PASSWORD_TEST: "test-password",
    MH_AUTH_URL_TEST: MH_AUTH_URL,
    MH_ANULACION_URL_TEST: MH_ANULACION_URL,
    EMAIL_FROM: "sender@example.org",
    EMAIL: {
      send: async (message: unknown) => {
        messages.push(message as Message);
        if ((message as Message).to === ALERT_RECIPIENT) {
          await alertProvider.send();
          alertsReceived.push(message as Message);
        } else {
          await provider.send();
        }
        return { messageId: `provider-message-${messages.length}` };
      }
    } as unknown as SendEmail
  });

  // A test that timed out keeps running. The clock is shared, so it must not move the next one's.
  let over = false;
  onTestFinished(() => { over = true; });
  const wait = (milliseconds: number) => {
    if (over) throw new Error("This test is over");
    vi.setSystemTime(Date.now() + milliseconds);
  };
  const runScheduledJob = () =>
    worker.scheduled({ cron: "*/15 * * * *", scheduledTime: Date.now() } as ScheduledEvent, runtime);

  return {
    database,
    d1,
    mh,
    messages,
    provider,
    alertProvider,
    alertsGoTo: (value: string) => {
      database.prepare("UPDATE app_settings SET value = ? WHERE key = 'alert_email'").run(value);
    },
    runScheduledJob,
    /** What the panel's Fallos view lists, with the sign that a notice waits for a person. */
    fallos: async () => {
      const response = await worker.fetch(
        new Request("https://example.org/api/documents?attention=failures", { headers: { Authorization: "Bearer test-token" } }),
        runtime
      );
      const { documents } = await response.json() as { documents: DteDocumentRecord[] };
      return documents.map(({ id, status, invalidation_notice_review }) => ({ id, status, invalidation_notice_review }));
    },
    invalidate: async (id = "doc_1") => {
      const response = await worker.fetch(
        new Request(`https://example.org/api/documents/${id}/invalidate`, {
          method: "POST",
          headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
          body: JSON.stringify({ tipoAnulacion: 2, motivoAnulacion: "Prueba" })
        }),
        runtime
      );
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    },
    resend: async (resendRequestId = TEST_RESEND_REQUEST_ID, id = "doc_1", email?: string) => {
      const response = await worker.fetch(
        new Request(`https://example.org/api/documents/${id}/resend`, {
          method: "POST",
          headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
          body: JSON.stringify({ resendRequestId, email })
        }),
        runtime
      );
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    },
    wait,
    /** Moves the clock on and runs the scheduled job. */
    later: async (milliseconds: number) => {
      wait(milliseconds);
      await runScheduledJob();
    },
    document: () => storedRow<DteDocumentRecord>(database, "dte_documents", "doc_1"),
    notices: () => storedRows(database, "email_deliveries").filter(({ email_type }) => email_type === "dteInvalidation"),
    toDonor: () => messages.filter(({ to }) => to === DONOR),
    alertAttempts: () => messages.filter(({ to }) => to === ALERT_RECIPIENT).length,
    alerts: () => alertsReceived.map(({ text }) => {
      expect(text).toContain(CONTROL);
      return text;
    }),
    audits: () =>
      storedRows(database, "audit_logs")
        .filter(({ action }) => /^EMAIL_INVALIDATION/.test(action))
        .map(({ actor_type, action }) => ({ actor_type, action })),
    loggedEvents: () => log.mock.calls.map(([entry]) => (entry as { event: string }).event)
  };
}
