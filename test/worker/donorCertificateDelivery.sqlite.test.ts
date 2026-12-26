import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendAnnualCertificates, type AnnualCertificateSendRequest } from "../../src/worker/services/certificate";
import { Repository } from "../../src/worker/storage/repository";
import type { Env } from "../../src/worker/types";
import { emisorConfig } from "./support/dteFixtures";
import { migratedDatabase } from "./support/migratedDatabase";
import { sqliteD1 } from "./support/sqliteD1";

const YEAR = 2025;
const DONOR_EMAIL = "ana@example.org";
const ENTITY_ID = `${YEAR}:${DONOR_EMAIL}`;

describe("annual certificate delivery on real SQLite", () => {
  let database: DatabaseSync;
  let providerSend: ReturnType<typeof vi.fn<(message: unknown) => Promise<{ messageId: string }>>>;

  beforeEach(() => {
    database = migratedDatabase();
    seedAcceptedDocument(database, { id: "gift_1", issuedAt: "2025-02-01T16:00:00.000Z" });
    seedAcceptedDocument(database, { id: "gift_2", issuedAt: "2025-03-01T16:00:00.000Z" });
    providerSend = vi.fn(async () => ({ messageId: "accepted-by-provider" }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    database.close();
  });

  function run(request: AnnualCertificateSendRequest = {}, values: Partial<Env> = {}) {
    const db = sqliteD1(database);
    const workerEnv = {
      DB: db,
      APP_ENV: "local",
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "sender@example.org",
      EMAIL: { send: providerSend },
      EMISOR_CONFIG_JSON: JSON.stringify(emisorConfig()),
      ...values
    } as unknown as Env;
    return sendAnnualCertificates(workerEnv, new Repository(db), YEAR, "user_operator", request);
  }

  it("holds a donor for review after an unclear provider answer instead of sending again", async () => {
    providerSend.mockRejectedValueOnce(new Error("connection reset after accept"));

    const first = await run();
    const second = await run();

    expect(providerSend).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ processed: 1, sent: 0, skipped: 0, failed: 0, review: 1 });
    expect(second).toMatchObject({ processed: 1, sent: 0, skipped: 0, failed: 0, review: 1 });
    const reviews = audits(database, "DONOR_CERTIFICATE_REVIEW");
    expect(reviews.length).toBeGreaterThan(0);
    expect(reviews[0]).toMatchObject({ entity_id: ENTITY_ID });
    expect(reviews[0].summary).toContain(DONOR_EMAIL);
  });

  it("holds the same donor when the statement's e-mail changes capitalisation between runs", async () => {
    database.prepare("UPDATE dte_documents SET donor_email = 'Ana@Example.org' WHERE id = 'gift_1'").run();
    providerSend.mockRejectedValueOnce(new Error("connection reset after accept"));

    await run();
    database.prepare("UPDATE dte_documents SET status = 'INVALIDATED' WHERE id = 'gift_1'").run();
    const second = await run();

    expect(providerSend).toHaveBeenCalledTimes(1);
    expect(second).toMatchObject({ processed: 1, sent: 0, failed: 0, review: 1 });
  });

  it("counts a good send as sent when its audit fails, and does not send it again", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    database.exec(
      `CREATE TRIGGER refuse_sent_audit BEFORE INSERT ON audit_logs
       WHEN NEW.action = 'DONOR_CERTIFICATE_SENT'
       BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`
    );

    const first = await run();
    database.exec("DROP TRIGGER refuse_sent_audit");
    const second = await run();

    expect(providerSend).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ processed: 1, sent: 1, failed: 0, review: 0 });
    expect(second).toMatchObject({ processed: 1, sent: 0, skipped: 1, failed: 0, review: 0 });
    expect(audits(database, "DONOR_CERTIFICATE_FAILED")).toHaveLength(0);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ event: "donor_certificate_record_failed" }));
  });

  it("counts a good send as sent when its result cannot be recorded, and does not send it again", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    database.exec(
      `CREATE TRIGGER refuse_result BEFORE UPDATE ON operational_alert_deliveries
       WHEN NEW.status = 'SENT'
       BEGIN SELECT RAISE(ABORT, 'result unavailable'); END`
    );

    const first = await run();
    database.exec("DROP TRIGGER refuse_result");
    const second = await run();

    expect(providerSend).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ sent: 1, failed: 0, review: 0 });
    expect(second).toMatchObject({ processed: 0, sent: 0 });
    expect(audits(database, "DONOR_CERTIFICATE_SENT")).toHaveLength(1);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ event: "donor_certificate_record_failed" }));
  });

  it("sends once when a second run overlaps one that is held at the moment of sending", async () => {
    let releaseFirst = (): void => undefined;
    let firstReached = (): void => undefined;
    const reached = new Promise<void>((resolve) => { firstReached = resolve; });
    providerSend.mockImplementationOnce(() => new Promise((resolve) => {
      releaseFirst = () => resolve({ messageId: "accepted-by-provider" });
      firstReached();
    }));

    const firstRun = run();
    await reached;
    const second = await run();
    releaseFirst();
    const first = await firstRun;

    expect(providerSend).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ sent: 1, failed: 0, review: 0 });
    expect(second).toMatchObject({ processed: 1, sent: 0, failed: 0, review: 1 });
  });

  it("holds a donor whose individual send ended unclear instead of sending again in bulk", async () => {
    providerSend.mockRejectedValueOnce(new Error("connection reset after accept"));

    const individual = await run({ donor: DONOR_EMAIL });
    const bulk = await run();

    expect(providerSend).toHaveBeenCalledTimes(1);
    expect(individual).toMatchObject({ mode: "single", sent: 0, failed: 0, review: 1 });
    expect(bulk).toMatchObject({ processed: 1, sent: 0, skipped: 0, failed: 0, review: 1 });
  });

  it("does not send in bulk after an individual send whose audit failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    database.exec(
      `CREATE TRIGGER refuse_sent_audit BEFORE INSERT ON audit_logs
       WHEN NEW.action = 'DONOR_CERTIFICATE_SENT'
       BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`
    );

    const individual = await run({ donor: DONOR_EMAIL });
    database.exec("DROP TRIGGER refuse_sent_audit");
    const bulk = await run();

    expect(providerSend).toHaveBeenCalledTimes(1);
    expect(individual).toMatchObject({ mode: "single", sent: 1, failed: 0, review: 0 });
    expect(bulk).toMatchObject({ processed: 1, sent: 0, skipped: 1, failed: 0, review: 0 });
  });

  it("sends once when a bulk run starts while an individual send is in flight", async () => {
    let releaseIndividual = (): void => undefined;
    let individualReached = (): void => undefined;
    const reached = new Promise<void>((resolve) => { individualReached = resolve; });
    providerSend.mockImplementationOnce(() => new Promise((resolve) => {
      releaseIndividual = () => resolve({ messageId: "accepted-by-provider" });
      individualReached();
    }));

    const individualSend = run({ donor: DONOR_EMAIL });
    await reached;
    const bulk = await run();
    releaseIndividual();
    const individual = await individualSend;

    expect(providerSend).toHaveBeenCalledTimes(1);
    expect(individual).toMatchObject({ mode: "single", sent: 1, failed: 0, review: 0 });
    expect(bulk).toMatchObject({ processed: 1, sent: 0, failed: 0, review: 1 });
  });

  it("sends on the next run after the provider confirms the e-mail was not delivered", async () => {
    providerSend.mockRejectedValueOnce(Object.assign(new Error("delivery failed"), { code: "E_DELIVERY_FAILED" }));

    const first = await run();
    const second = await run();

    expect(providerSend).toHaveBeenCalledTimes(2);
    expect(first).toMatchObject({ processed: 1, sent: 0, failed: 1, review: 0 });
    expect(second).toMatchObject({ processed: 1, sent: 1, failed: 0, review: 0 });
    expect(audits(database, "DONOR_CERTIFICATE_REVIEW")).toHaveLength(0);
  });

  it("sends to both donors when their e-mails differ only in an accented capital", async () => {
    database.prepare("UPDATE dte_documents SET donor_email = 'JOSÉ@example.org' WHERE id = 'gift_1'").run();
    database.prepare("UPDATE dte_documents SET donor_email = 'josé@example.org' WHERE id = 'gift_2'").run();

    const result = await run();

    expect(result).toMatchObject({ processed: 2, sent: 2, skipped: 0, failed: 0, review: 0 });
    expect(providerSend).toHaveBeenCalledTimes(2);
  });

  it("sends on the next run after a failure before the provider is contacted", async () => {
    const first = await run({}, { EMAIL_FROM: "" });
    expect(providerSend).not.toHaveBeenCalled();
    const second = await run();
    const third = await run();

    expect(first).toMatchObject({ processed: 1, sent: 0, failed: 1, review: 0 });
    expect(second).toMatchObject({ processed: 1, sent: 1, failed: 0, review: 0 });
    expect(third).toMatchObject({ processed: 0, sent: 0 });
    expect(providerSend).toHaveBeenCalledTimes(1);
  });

  // Earlier releases kept one statement per e-mail and recorded it under that e-mail.
  describe("with only a sent audit from an earlier release", () => {
    beforeEach(() => {
      database.prepare(
        `INSERT INTO audit_logs (id, actor_type, action, entity_type, entity_id, summary)
         VALUES ('old_sent', 'SYSTEM', 'DONOR_CERTIFICATE_SENT', 'donor_certificate', ?, 'sent before claims')`
      ).run(ENTITY_ID);
    });

    it.each([["an e-mail", null], ["a DUI", "100000001"]])("does not e-mail a donor known by %s again", async (_label, dui) => {
      if (dui) setDui(database, dui);

      const result = await run();

      expect(providerSend).not.toHaveBeenCalled();
      expect(result).toMatchObject({ processed: 0, sent: 0, failed: 0, review: 0 });
    });

    it("sends the complete statement to a donor whose other e-mail it left out", async () => {
      seedAcceptedDocument(database, { id: "gift_3", donorEmail: "new@example.org", issuedAt: "2025-04-01T16:00:00.000Z" });
      setDui(database, "100000001");

      expect(await run()).toMatchObject({ processed: 1, sent: 1 });
      expect(providerSend).toHaveBeenCalledWith(expect.objectContaining({ to: "new@example.org" }));
    });

    it("sends their own statement to each person it had put together under one e-mail", async () => {
      setDui(database, "100000001", "gift_1");
      setDui(database, "100000019", "gift_2");

      expect(await run()).toMatchObject({ processed: 2, sent: 2 });
    });
  });

  it("lets staff send one more copy on purpose, also to a donor held for review", async () => {
    await run();
    expect(providerSend).toHaveBeenCalledTimes(1);
    const resend = await run({ donor: DONOR_EMAIL });
    expect(providerSend).toHaveBeenCalledTimes(2);
    expect(resend).toMatchObject({ mode: "single", sent: 1, failed: 0, review: 0 });

    seedAcceptedDocument(database, { id: "gift_b", donorEmail: "berta@example.org", issuedAt: "2025-04-01T16:00:00.000Z" });
    providerSend.mockRejectedValueOnce(new Error("connection reset after accept"));
    expect(await run()).toMatchObject({ processed: 1, review: 1 });
    expect(await run({ donor: "berta@example.org" })).toMatchObject({ sent: 1, review: 0 });
    expect(await run()).toMatchObject({ processed: 0, review: 0 });
    expect(providerSend).toHaveBeenCalledTimes(4);
  });
});

function setDui(database: DatabaseSync, dui: string, id = "%"): void {
  database.prepare(
    `UPDATE dte_documents
        SET plain_json = json_set(plain_json, '$.receptor.tipoDocumento', '13', '$.receptor.numDocumento', ?)
      WHERE id LIKE ?`
  ).run(dui, id);
}

function audits(database: DatabaseSync, action: string): Array<{ entity_id: string; summary: string }> {
  return database.prepare(
    "SELECT entity_id, summary FROM audit_logs WHERE action = ? ORDER BY rowid"
  ).all(action) as Array<{ entity_id: string; summary: string }>;
}

function seedAcceptedDocument(
  database: DatabaseSync,
  input: { id: string; issuedAt: string; donorEmail?: string }
): void {
  const donorEmail = input.donorEmail ?? DONOR_EMAIL;
  const plainJson = JSON.stringify({
    identificacion: { version: 2, fecEmi: input.issuedAt.slice(0, 10), horEmi: "10:00:00", tipoMoneda: "USD" },
    emisor: { nombre: "MISION EXAMPLEORGANIZATION", numDocumento: "10000003520015" },
    receptor: { nombre: "Ana Prueba", correo: donorEmail, tipoDocumento: "37", numDocumento: "SIN-DOCUMENTO" },
    cuerpoDocumento: [{ cantidad: 1, descripcion: "DONACIÓN", valor: 1 }],
    resumen: { valorTotal: 1, totalLetras: null }
  });
  database.prepare(
    `INSERT INTO dte_documents (
       id, environment, codigo_generacion, numero_control, status, plain_json,
       signed_jws, sello_recibido, mh_estado, amount_cents, issued_at,
       accepted_at, donor_email, donor_name, created_at, updated_at
     ) VALUES (?, '01', ?, ?, 'ACCEPTED', ?, 'signed', 'seal', 'PROCESADO', 100, ?, ?, ?, 'Ana Prueba', ?, ?)`
  ).run(
    input.id,
    `generation-${input.id}`,
    `DTE-15-M001P001-${input.id.replace(/\W/g, "").padStart(15, "0")}`,
    plainJson,
    input.issuedAt,
    input.issuedAt,
    donorEmail,
    input.issuedAt,
    input.issuedAt
  );
}
