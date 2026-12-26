import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { Repository } from "../../src/worker/storage/repository";
import { donorDocumentKey } from "../../src/worker/storage/repository/donorIdentity";
import { migratedDatabase } from "./support/migratedDatabase";
import { SqliteD1 } from "./support/sqliteD1";

const range = {
  startIso: "2025-01-01T06:00:00.000Z",
  endIso: "2026-01-01T06:00:00.000Z"
};

describe("annual certificate bounded repository reads", () => {
  it("fetches at most a 51-summary sentinel page and resumes strictly after the displayed cursor", async () => {
    const database = migratedDatabase();
    for (let index = 0; index < 55; index += 1) {
      const sequence = String(index).padStart(3, "0");
      seedCertificateDocument(database, {
        id: `page_${sequence}`,
        donorEmail: `donor${sequence}@example.org`,
        donorName: `Donor ${sequence}`,
        issuedAt: `2025-02-01T12:${String(index % 60).padStart(2, "0")}:00.000Z`
      });
    }
    const d1 = new SqliteD1(database);
    const repository = new Repository(d1.database);

    const first = await repository.listAnnualCertificateDonorTargets(range, {
      afterGroupKey: null,
      limit: 999,
      search: null,
      unsentEmailOnly: false,
      year: 2025
    });
    expect(first).toHaveLength(51);
    expect(first[0].groupKey).toBe("donor000@example.org");
    expect(first[50].groupKey).toBe("donor050@example.org");

    const second = await repository.listAnnualCertificateDonorTargets(range, {
      afterGroupKey: first[49].groupKey,
      limit: 50,
      search: null,
      unsentEmailOnly: false,
      year: 2025
    });
    expect(second.map((target) => target.groupKey)).toEqual([
      "donor050@example.org",
      "donor051@example.org",
      "donor052@example.org",
      "donor053@example.org",
      "donor054@example.org"
    ]);

    const statements = d1.statements.filter((statement) => statement.sql.includes("annual_certificate_targets"));
    expect(statements).toHaveLength(2);
    expect(statements.every((statement) => /LIMIT\s+\?/i.test(statement.sql))).toBe(true);
    expect(statements[0].args.at(-1)).toBe(51);
    expect(statements[1].args.at(-1)).toBe(51);
    database.close();
  });

  it("uses FTS only to choose recipient keys, then returns each match's complete annual aggregate", async () => {
    const database = migratedDatabase();
    seedCertificateDocument(database, {
      id: "search_early",
      donorEmail: "jose@example.org",
      donorName: "José Álvarez",
      issuedAt: "2025-01-10T12:00:00.000Z",
      amountCents: 2500
    });
    seedCertificateDocument(database, {
      id: "search_later",
      donorEmail: "jose@example.org",
      donorName: "Nombre que no coincide",
      issuedAt: "2025-09-10T12:00:00.000Z",
      amountCents: 7501
    });
    seedCertificateDocument(database, {
      id: "search_other",
      donorEmail: "beto@example.org",
      donorName: "Beto",
      issuedAt: "2025-04-10T12:00:00.000Z",
      amountCents: 400
    });
    const d1 = new SqliteD1(database);
    const repository = new Repository(d1.database);

    const targets = await repository.listAnnualCertificateDonorTargets(range, {
      afterGroupKey: null,
      limit: 50,
      search: "jose",
      unsentEmailOnly: false,
      year: 2025
    });

    expect(targets).toEqual([
      {
        groupKey: "jose@example.org",
        donorName: "Nombre que no coincide",
        donorEmail: "jose@example.org",
        previousEmails: [],
        count: 2,
        totalCents: 10001,
        hasTestEnvironment: false
      }
    ]);
    const statement = d1.statements.find((candidate) => candidate.sql.includes("annual_certificate_targets"));
    expect(statement?.sql).toContain("dte_document_search MATCH ?");
    expect(statement?.args).toContain("jose*");
    database.close();
  });

  it("excludes no-email and already-sent targets before the 11-row bulk sentinel", async () => {
    const database = migratedDatabase();
    seedCertificateDocument(database, {
      id: "bulk_no_email",
      donorEmail: null,
      donorName: "A Sin Correo",
      issuedAt: "2025-01-02T12:00:00.000Z"
    });
    for (let index = 0; index < 70; index += 1) {
      const sequence = String(index).padStart(2, "0");
      seedCertificateDocument(database, {
        id: `bulk_${sequence}`,
        donorEmail: `bulk${sequence}@example.org`,
        donorName: `Bulk ${sequence}`,
        issuedAt: `2025-03-${String((index % 28) + 1).padStart(2, "0")}T12:00:00.000Z`
      });
    }
    database.prepare(
      `INSERT INTO audit_logs (id, actor_type, action, entity_type, entity_id, summary)
       VALUES ('bulk_sent', 'SYSTEM', 'DONOR_CERTIFICATE_SENT', 'donor_certificate',
               '2025:bulk00@example.org', 'already sent')`
    ).run();
    const d1 = new SqliteD1(database);
    const repository = new Repository(d1.database);

    const targets = await repository.listAnnualCertificateDonorTargets(range, {
      afterGroupKey: null,
      limit: 999,
      search: null,
      unsentEmailOnly: true,
      year: 2025
    });

    const statement = d1.statements.find((candidate) => candidate.sql.includes("annual_certificate_targets"));
    expect(statement?.sql).toContain("DONOR_CERTIFICATE_SENT");
    expect(statement?.args).toEqual([range.startIso, range.endIso, "2025", 11]);
    expect(statement?.args.at(-1)).toBe(11);
    expect(targets).toHaveLength(11);
    expect(targets.every((target) => target.donorEmail !== null)).toBe(true);
    expect(targets.map((target) => target.groupKey)).not.toContain("bulk00@example.org");
    database.close();
  });

  it("groups a donor whose email differs only in capitalisation into one recipient", async () => {
    const database = migratedDatabase();
    seedCertificateDocument(database, {
      id: "case_first",
      donorEmail: "Ana@Example.org",
      donorName: "Ana",
      issuedAt: "2025-02-01T12:00:00.000Z",
      amountCents: 100
    });
    seedCertificateDocument(database, {
      id: "case_second",
      donorEmail: "ana@example.org",
      donorName: "Ana",
      issuedAt: "2025-03-01T12:00:00.000Z",
      amountCents: 250
    });
    const repository = new Repository(new SqliteD1(database).database);

    const targets = await repository.listAnnualCertificateDonorTargets(range, {
      afterGroupKey: null,
      limit: 50,
      search: null,
      unsentEmailOnly: false,
      year: 2025
    });

    expect(targets).toEqual([
      {
        groupKey: "ana@example.org",
        donorName: "Ana",
        donorEmail: "ana@example.org",
        previousEmails: [],
        count: 2,
        totalCents: 350,
        hasTestEnvironment: false
      }
    ]);
    const documents = await repository.listAnnualCertificateDonorDocuments(range, targets[0].groupKey, 26);
    expect(documents.map((document) => document.id)).toEqual(["case_first", "case_second"]);
    database.close();
  });

  it("leaves out of the bulk a donor whose statement went out under another capitalisation", async () => {
    const database = migratedDatabase();
    seedCertificateDocument(database, {
      id: "sent_case_first",
      donorEmail: "Ana@Example.org",
      donorName: "Ana",
      issuedAt: "2025-02-01T12:00:00.000Z"
    });
    seedCertificateDocument(database, {
      id: "sent_case_second",
      donorEmail: "ana@example.org",
      donorName: "Ana",
      issuedAt: "2025-03-01T12:00:00.000Z"
    });
    database.prepare(
      `INSERT INTO audit_logs (id, actor_type, action, entity_type, entity_id, summary)
       VALUES ('case_sent', 'SYSTEM', 'DONOR_CERTIFICATE_SENT', 'donor_certificate',
               '2025:ana@example.org', 'already sent')`
    ).run();
    const repository = new Repository(new SqliteD1(database).database);

    const targets = await repository.listAnnualCertificateDonorTargets(range, {
      afterGroupKey: null,
      limit: 10,
      search: null,
      unsentEmailOnly: true,
      year: 2025
    });

    expect(targets).toEqual([]);
    database.close();
  });

  describe("donor identity", () => {
    const everyDonor = { afterGroupKey: null, limit: 50, search: null, unsentEmailOnly: false, year: 2025 };
    const DUI = "100000001";
    const OTHER_DUI = "100000019";

    it("groups one DUI into one recipient whatever email, name or punctuation each gift carried", async () => {
      const database = migratedDatabase();
      seedCertificateDocument(database, {
        id: "dui_first",
        donorEmail: "old@example.org",
        donorName: "Ana",
        issuedAt: "2025-02-01T12:00:00.000Z",
        amountCents: 100,
        document: { type: "13", number: DUI }
      });
      seedCertificateDocument(database, {
        id: "dui_second",
        donorEmail: "new@example.org",
        donorName: "Ana Prueba",
        issuedAt: "2025-03-01T12:00:00.000Z",
        amountCents: 250,
        document: { type: "13", number: "10000000-1" }
      });
      seedCertificateDocument(database, {
        id: "dui_third",
        donorEmail: null,
        donorName: null,
        issuedAt: "2025-04-01T12:00:00.000Z",
        amountCents: 50,
        document: { type: "13", number: DUI }
      });
      const repository = new Repository(new SqliteD1(database).database);

      const targets = await repository.listAnnualCertificateDonorTargets(range, everyDonor);

      // The most recent name and email on record are the ones used.
      expect(targets).toEqual([
        {
          groupKey: `document:13:${DUI}`,
          donorName: "Ana Prueba",
          donorEmail: "new@example.org",
          previousEmails: ["old@example.org"],
          count: 3,
          totalCents: 400,
          hasTestEnvironment: false
        }
      ]);
      const documents = await repository.listAnnualCertificateDonorDocuments(range, targets[0].groupKey, 26);
      expect(documents.map((document) => document.id)).toEqual(["dui_first", "dui_second", "dui_third"]);
      database.close();
    });

    it("keeps two people who share an email apart, and still owes the second a statement", async () => {
      const database = migratedDatabase();
      for (const [id, number] of [["shared_one", DUI], ["shared_two", OTHER_DUI]]) {
        seedCertificateDocument(database, {
          id,
          donorEmail: "family@example.org",
          donorName: id,
          issuedAt: "2025-02-01T12:00:00.000Z",
          document: { type: "13", number }
        });
      }
      const repository = new Repository(new SqliteD1(database).database);

      const all = await repository.listAnnualCertificateDonorTargets(range, everyDonor);
      expect(all.map((target) => [target.groupKey, target.donorName, target.count])).toEqual([
        [`document:13:${DUI}`, "shared_one", 1],
        [`document:13:${OTHER_DUI}`, "shared_two", 1]
      ]);

      database.prepare(
        `INSERT INTO audit_logs (id, actor_type, action, entity_type, entity_id, summary)
         VALUES ('shared_sent', 'SYSTEM', 'DONOR_CERTIFICATE_SENT', 'donor_certificate', ?, 'sent')`
      ).run(`2025:document:13:${DUI}`);
      const unsent = await repository.listAnnualCertificateDonorTargets(range, { ...everyDonor, limit: 10, unsentEmailOnly: true });
      expect(unsent.map((target) => target.donorName)).toEqual(["shared_two"]);
      database.close();
    });

    it.each([
      ["36", "0614-010190-101-1", "06140101901011"],
      ["03", "ab 123456", "AB123456"],
      ["02", "000123456", "000123456"],
      ["37", "ñu-778899", "ñU778899"]
    ])("groups a donor by a type %s document as well", async (type, number, normalized) => {
      const database = migratedDatabase();
      for (const [id, written] of [["first", number], ["second", normalized]]) {
        seedCertificateDocument(database, {
          id,
          donorEmail: `${id}@example.org`,
          donorName: "Ana",
          issuedAt: `2025-0${id === "first" ? 2 : 3}-01T12:00:00.000Z`,
          document: { type, number: written }
        });
      }
      const repository = new Repository(new SqliteD1(database).database);

      const targets = await repository.listAnnualCertificateDonorTargets(range, everyDonor);

      expect(targets).toMatchObject([
        { groupKey: `document:${type}:${normalized}`, donorEmail: "second@example.org", previousEmails: ["first@example.org"], count: 2 }
      ]);
      const documents = await repository.listAnnualCertificateDonorDocuments(range, targets[0].groupKey, 26);
      expect(documents.map((document) => donorDocumentKey(document.plain_json))).toEqual([targets[0].groupKey, targets[0].groupKey]);
      database.close();
    });

    it("lists each earlier email once, most recent first, without the one in use", async () => {
      const database = migratedDatabase();
      ["a@example.org", "b@example.org", "now@example.org", "A@Example.org", null, "Now@Example.org"].forEach((donorEmail, index) => {
        seedCertificateDocument(database, {
          id: `gift_${index}`,
          donorEmail,
          donorName: "Ana",
          issuedAt: `2025-0${index + 1}-01T12:00:00.000Z`,
          document: { type: "13", number: DUI }
        });
      });
      const repository = new Repository(new SqliteD1(database).database);

      const [target] = await repository.listAnnualCertificateDonorTargets(range, everyDonor);

      expect(target).toMatchObject({ donorEmail: "Now@Example.org", previousEmails: ["A@Example.org", "b@example.org"], count: 6 });
      database.close();
    });

    it("never takes a missing or unspecified document for an identity", async () => {
      const database = migratedDatabase();
      for (const [id, type, number] of [
        ["none_one", "37", "SIN-DOCUMENTO"],
        ["none_two", "37", "sin-documento"],
        ["free_text_one", "37", "N/A"],
        ["free_text_two", "37", "N/A"],
        ["zeros", "37", "000000000"],
        ["blank_dui", "13", " "]
      ]) {
        seedCertificateDocument(database, {
          id,
          donorEmail: `${id}@example.org`,
          donorName: id,
          issuedAt: "2025-02-01T12:00:00.000Z",
          document: { type, number }
        });
      }
      const repository = new Repository(new SqliteD1(database).database);

      const targets = await repository.listAnnualCertificateDonorTargets(range, everyDonor);

      expect(targets.map((target) => target.groupKey)).toEqual([
        "blank_dui@example.org",
        "free_text_one@example.org",
        "free_text_two@example.org",
        "none_one@example.org",
        "none_two@example.org",
        "zeros@example.org"
      ]);
      database.close();
    });
  });

  it.each([
    ["NaN", Number.NaN],
    ["positive infinity", Number.POSITIVE_INFINITY],
    ["negative infinity", Number.NEGATIVE_INFINITY],
    ["a fraction", 1.5],
    ["zero", 0],
    ["a negative number", -1]
  ])("rejects %s as a target limit before preparing SQL", async (_label, limit) => {
    const database = migratedDatabase();
    const d1 = new SqliteD1(database);
    const repository = new Repository(d1.database);

    try {
      await expect(repository.listAnnualCertificateDonorTargets(range, {
        afterGroupKey: null,
        limit,
        search: null,
        unsentEmailOnly: false,
        year: 2025
      })).rejects.toThrow("annual certificate target limit must be a positive finite integer");
      expect(d1.statements).toHaveLength(0);
    } finally {
      database.close();
    }
  });

  it("reads at most 26 ordered full DTE rows for one exact canonical recipient", async () => {
    const database = migratedDatabase();
    for (let index = 0; index < 30; index += 1) {
      seedCertificateDocument(database, {
        id: `dossier_${String(index).padStart(2, "0")}`,
        donorEmail: "dossier@example.org",
        donorName: "Dossier",
        issuedAt: `2025-05-${String(index + 1).padStart(2, "0")}T12:00:00.000Z`
      });
    }
    seedCertificateDocument(database, {
      id: "dossier_claimed",
      donorEmail: "dossier@example.org",
      donorName: "Dossier",
      issuedAt: "2025-02-01T12:00:00.000Z",
      claimId: "in-flight"
    });
    const d1 = new SqliteD1(database);
    const repository = new Repository(d1.database);

    const documents = await repository.listAnnualCertificateDonorDocuments(
      range,
      "dossier@example.org",
      999
    );

    expect(documents).toHaveLength(26);
    expect(documents[0].id).toBe("dossier_00");
    expect(documents[25].id).toBe("dossier_25");
    expect(documents.map((document) => document.id)).not.toContain("dossier_claimed");
    const statement = d1.statements.find((candidate) => candidate.sql.includes("annual_certificate_documents"));
    expect(statement?.sql).toMatch(/ORDER BY\s+issued_at ASC,\s*id ASC[\s\S]*LIMIT\s+\?/i);
    expect(statement?.args.at(-1)).toBe(26);
    database.close();
  });
});

function seedCertificateDocument(
  database: DatabaseSync,
  input: {
    id: string;
    donorEmail: string | null;
    donorName: string | null;
    issuedAt: string;
    amountCents?: number;
    environment?: "00" | "01";
    claimId?: string | null;
    document?: { type: string; number: string };
  }
): void {
  const serial = input.id.replace(/\W/g, "").padStart(15, "0").slice(-15);
  database.prepare(
    `INSERT INTO dte_documents (
       id, environment, codigo_generacion, numero_control, status, plain_json,
       signed_jws, sello_recibido, mh_estado, amount_cents, issued_at,
       accepted_at, donor_email, donor_name, fiscal_operation_claim_id,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, 'ACCEPTED', ?, 'signed', 'seal', 'PROCESADO', ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    input.id,
    input.environment ?? "01",
    `generation-${input.id}`,
    `DTE-15-M001P001-${serial}`,
    JSON.stringify(input.document
      ? { receptor: { tipoDocumento: input.document.type, numDocumento: input.document.number } }
      : {}),
    input.amountCents ?? 100,
    input.issuedAt,
    input.issuedAt,
    input.donorEmail,
    input.donorName,
    input.claimId ?? null,
    input.issuedAt,
    input.issuedAt
  );
  database.prepare(
    `INSERT INTO dte_document_search (
       document_id, codigo_generacion, codigo_generacion_compact,
       numero_control, numero_control_compact, numero_control_serial,
       donor_email, donor_name
     ) SELECT id, codigo_generacion, lower(replace(codigo_generacion, '-', '')),
              numero_control, lower(replace(numero_control, '-', '')),
              ?, donor_email, donor_name
         FROM dte_documents WHERE id = ?`
  ).run(serial.replace(/^0+/, "") || serial, input.id);
}
