import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { paymentReferenceLabel } from "../../src/worker/domain/dteBuilder";
import { Repository } from "../../src/worker/storage/repository";
import { migratedDatabase } from "./support/migratedDatabase";
import { seedCde } from "./support/seed";
import { sqliteD1 } from "./support/sqliteD1";

// One entrega may have one live CDE. The label and reference come out of the document
// JSON, so these CDEs carry what the real builders write there.
describe("findLiveDteDocumentByPaymentReference", () => {
  const WOMPI = paymentReferenceLabel("Wompi");
  let sqlite: DatabaseSync;
  let db: D1Database;
  let repo: Repository;

  beforeEach(() => {
    sqlite = migratedDatabase();
    db = sqliteD1(sqlite);
    repo = new Repository(db);
  });

  it("finds the CDE issued from a Wompi payment", async () => {
    await seedCde(db, { transactionId: "other" });
    const cde = await seedCde(db, { transactionId: "paid-1" });

    expect(await repo.findLiveDteDocumentByPaymentReference("00", WOMPI, "paid-1")).toEqual({
      id: cde.id,
      numero_control: cde.numero_control,
      status: "SIGNED"
    });
  });

  it("finds the CDE issued from the admin panel for the same kind of reference", async () => {
    const cde = await seedCde(db, {
      quickCdePayment: { providerLabel: "Wompi", reference: "paid-1", authorization: "000123" }
    });

    expect(await repo.findLiveDteDocumentByPaymentReference("00", WOMPI, "paid-1")).toMatchObject({ id: cde.id });
  });

  it("does not match another reference, provider or ambiente", async () => {
    await seedCde(db, { transactionId: "paid-1" });

    expect(await repo.findLiveDteDocumentByPaymentReference("00", WOMPI, "paid-2")).toBeNull();
    expect(await repo.findLiveDteDocumentByPaymentReference("00", paymentReferenceLabel("n1co"), "paid-1")).toBeNull();
    expect(await repo.findLiveDteDocumentByPaymentReference("01", WOMPI, "paid-1")).toBeNull();
  });

  it("blocks a re-issue for every status except REJECTED and INVALIDATED", async () => {
    const { id } = await seedCde(db, { transactionId: "paid-1" });
    const blocking: string[] = [];
    // The schema's own list, so a status added later has to be decided here.
    const { sql } = sqlite.prepare("SELECT sql FROM sqlite_schema WHERE name = 'dte_documents'").get() as { sql: string };
    const statuses = [...sql.match(/status IN \(([^)]*)\)/)![1].matchAll(/'(\w+)'/g)].map(([, status]) => status);
    for (const status of statuses) {
      sqlite.prepare("UPDATE dte_documents SET status = ? WHERE id = ?").run(status, id);
      if (await repo.findLiveDteDocumentByPaymentReference("00", WOMPI, "paid-1")) blocking.push(status);
    }
    expect(blocking.sort()).toEqual(["ACCEPTED", "CONTINGENCY_PENDING", "FAILED", "PENDING", "SIGNED", "TRANSMITTED"]);
  });

  it("finds the first CDE when one payment already has two", async () => {
    const first = await seedCde(db, { transactionId: "paid-1" });
    const second = await seedCde(db, {
      quickCdePayment: { providerLabel: "Wompi", reference: "paid-1", authorization: "000123" }
    });
    const createdAt = sqlite.prepare("UPDATE dte_documents SET created_at = ? WHERE id = ?");
    // Both ways round, so neither insertion nor id order can stand in for created_at.
    for (const [older, newer] of [[first, second], [second, first]]) {
      createdAt.run("2026-01-01T00:00:00.000Z", older.id);
      createdAt.run("2026-01-02T00:00:00.000Z", newer.id);
      expect(await repo.findLiveDteDocumentByPaymentReference("00", WOMPI, "paid-1")).toMatchObject({ id: older.id });
    }
  });

  it("finds the re-issued CDE past the one MH rejected", async () => {
    const payment = { providerLabel: "Wompi", reference: "paid-1", authorization: "000123" };
    await seedCde(db, { transactionId: "paid-1", status: "REJECTED" });
    expect(await repo.findLiveDteDocumentByPaymentReference("00", WOMPI, "paid-1")).toBeNull();

    const reissued = await seedCde(db, { quickCdePayment: payment, status: "ACCEPTED" });
    expect(await repo.findLiveDteDocumentByPaymentReference("00", WOMPI, "paid-1")).toMatchObject({ id: reissued.id });
  });
});
