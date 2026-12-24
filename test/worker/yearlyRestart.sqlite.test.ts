// The CDE control number restarts at 1 with the first CDE of each fiscal year. The year is
// that of fecEmi in El Salvador, and 2026 keeps the counter it already had.
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Repository } from "../../src/worker/storage/repository";
import { advancedCdeDraft } from "./support/dteFixtures";
import { migratedDatabase } from "./support/migratedDatabase";
import { SqliteD1 } from "./support/sqliteD1";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";
import {
  controlNumber,
  correctFailedWompiEvent,
  correctRejectedDocument,
  counters,
  identification,
  issuanceBench,
  issueThroughRoute,
  postAsOwner,
  PREFIX,
  QUICK_CDE,
  rejectDocument,
  seedCde,
  seedCounter,
  seedWompiEvent,
  setClock
} from "./support/controlSeriesFixtures";

installWorkerFetchGlobals();
afterEach(() => { vi.useRealTimers(); });

const SERIES_2027 = `${PREFIX}@2027`;

function databaseAt(nextValue: number): { database: DatabaseSync; repository: Repository } {
  const database = migratedDatabase();
  seedCounter(database, PREFIX, nextValue);
  return { database, repository: new Repository(new SqliteD1(database).database) };
}

// The statements the Worker released before 0053 runs, which must keep working on the
// new schema: that is the state between migrating and deploying, and after a rollback.
const previousWorker = {
  next(database: DatabaseSync): number {
    database.prepare(
      "INSERT OR IGNORE INTO document_sequences (environment, control_prefix, next_value) VALUES (?, ?, 1)"
    ).run("00", PREFIX);
    return (database.prepare(
      "UPDATE document_sequences SET next_value = next_value + 1 WHERE environment = ? AND control_prefix = ? RETURNING next_value - 1 AS value"
    ).get("00", PREFIX) as { value: number }).value;
  },
  reserve(database: DatabaseSync, wompiEventId: string): unknown {
    database.prepare(
      `UPDATE wompi_events
         SET control_prefix = ?, reserved_codigo_generacion = ?
         WHERE id = ?
           AND environment = ?
           AND control_prefix IS NULL
           AND control_sequence IS NULL
           AND reserved_numero_control IS NULL
           AND reserved_codigo_generacion IS NULL`
    ).run(PREFIX, crypto.randomUUID().toUpperCase(), wompiEventId, "00");
    return database.prepare(
      "SELECT control_prefix, control_sequence, reserved_numero_control FROM wompi_events WHERE id = ?"
    ).get(wompiEventId);
  }
};

describe("the year of fecEmi picks the series", () => {
  it("restarts the quick CDE at midnight in El Salvador, not at midnight UTC", async () => {
    const { database } = databaseAt(813);
    const bench = await issuanceBench(database);
    const issued: unknown[] = [];
    for (const instant of ["2027-01-01T00:00:00.000Z", "2027-01-01T05:59:59.999Z", "2027-01-01T06:00:00.000Z"]) {
      setClock(instant);
      const { fecEmi, numeroControl } = identification(await issueThroughRoute(bench, "/api/test/dte", QUICK_CDE));
      issued.push([fecEmi, numeroControl]);
    }
    expect(issued).toEqual([
      ["2026-12-31", controlNumber(813)],
      ["2026-12-31", controlNumber(814)],
      ["2027-01-01", controlNumber(1)]
    ]);
    expect(counters(database)).toEqual({ [PREFIX]: 815, [SERIES_2027]: 2 });
  });

  it("restarts again the year after", async () => {
    const { repository } = databaseAt(813);
    expect([
      await repository.nextControlSequence("00", PREFIX, "2027-12-31"),
      await repository.nextControlSequence("00", PREFIX, "2027-12-31"),
      await repository.nextControlSequence("00", PREFIX, "2028-01-01")
    ]).toEqual([1, 2, 1]);
  });

  it("refuses to allocate without a complete fecEmi", async () => {
    const { database, repository } = databaseAt(813);
    await expect(repository.nextControlSequence("00", PREFIX, "2027")).rejects.toThrow(/fecha de emisión/);
    expect(counters(database)).toEqual({ [PREFIX]: 813 });
  });

  it.each([
    ["quick", "/api/test/dte", QUICK_CDE],
    ["advanced", "/api/test/dte/advanced", { draft: advancedCdeDraft() }]
  ] as const)("keeps number and fecEmi in the same year when the %s route crosses midnight", async (_name, path, body) => {
    const { database } = databaseAt(813);
    const bench = await issuanceBench(database);
    setClock("2027-01-01T05:59:59.999Z");
    const allocate = Repository.prototype.nextControlSequence;
    vi.spyOn(Repository.prototype, "nextControlSequence").mockImplementation(async function (this: Repository, ...args) {
      const sequence = await allocate.apply(this, args);
      setClock("2027-01-01T06:00:00.000Z");
      return sequence;
    });

    const issued = identification(await issueThroughRoute(bench, path, body));

    expect(issued).toMatchObject({ fecEmi: "2026-12-31", horEmi: "23:59:59", numeroControl: controlNumber(813) });
  });
});

describe("Wompi reservations", () => {
  it("keeps both series straight when events race across midnight", async () => {
    const { database, repository } = databaseAt(813);
    for (const id of ["a", "b", "c"]) seedWompiEvent(database, id);
    const [first, last, second] = await Promise.all([
      repository.reserveWompiDocumentIdentifiers("a", "00", PREFIX, "2027-01-01"),
      repository.reserveWompiDocumentIdentifiers("b", "00", PREFIX, "2026-12-31"),
      repository.reserveWompiDocumentIdentifiers("c", "00", PREFIX, "2027-01-01")
    ]);
    expect(last.numeroControl).toBe(controlNumber(813));
    expect([first.numeroControl, second.numeroControl].sort()).toEqual([controlNumber(1), controlNumber(2)]);
    expect(counters(database)).toEqual({ [PREFIX]: 814, [SERIES_2027]: 3 });
  });

  it("gives one number to an event reserved twice at once", async () => {
    const { database, repository } = databaseAt(813);
    seedWompiEvent(database, "a");
    const reserve = () => repository.reserveWompiDocumentIdentifiers("a", "00", PREFIX, "2027-01-01");
    const [first, second] = await Promise.all([reserve(), reserve()]);
    expect(first.numeroControl).toBe(controlNumber(1));
    expect(second).toEqual(first);
    expect(counters(database)).toEqual({ [PREFIX]: 813, [SERIES_2027]: 2 });
  });

  it("numbers a gift paid on 31 December in 2026 even when January has begun", async () => {
    const { database } = databaseAt(813);
    const bench = await issuanceBench(database);
    setClock("2027-01-02T15:00:00.000Z");

    const january = await bench.pipeline.processWompiEvent(seedWompiEvent(database, "jan", "2027-01-01T00:00:00-06:00"));
    const december = await bench.pipeline.processWompiEvent(seedWompiEvent(database, "dec", "2026-12-31T23:59:59-06:00"));

    expect(january).toMatchObject({ status: "ACCEPTED", numero_control: controlNumber(1) });
    expect(identification(january!)).toMatchObject({ fecEmi: "2027-01-01" });
    expect(december).toMatchObject({ status: "ACCEPTED", numero_control: controlNumber(813) });
    expect(identification(december!)).toMatchObject({ fecEmi: "2026-12-31", numeroControl: controlNumber(813) });
    expect(counters(database)).toEqual({ [PREFIX]: 814, [SERIES_2027]: 2 });
  });
});

describe("corrections and invalidations of a 2026 CDE in 2027", () => {
  it("corrects a rejected CDE inside the year of its fecEmi", async () => {
    const { database } = databaseAt(813);
    seedCounter(database, SERIES_2027, 813);
    const bench = await issuanceBench(database);
    setClock("2027-01-01T05:00:00.000Z");
    const december = await issueThroughRoute(bench, "/api/test/dte", QUICK_CDE);
    setClock("2027-01-05T15:00:00.000Z");
    const january = await issueThroughRoute(bench, "/api/test/dte", QUICK_CDE);
    expect([december.numero_control, january.numero_control]).toEqual([controlNumber(813), controlNumber(813)]);

    // Both corrections end up reserving the same digits, one per year.
    for (const document of [december, january]) rejectDocument(database, document.id);
    const correctedDecember = await correctRejectedDocument(bench, december.id);
    const correctedJanuary = await correctRejectedDocument(bench, january.id);

    expect(identification(correctedDecember)).toMatchObject({ fecEmi: "2026-12-31", numeroControl: controlNumber(814) });
    expect(identification(correctedJanuary)).toMatchObject({ fecEmi: "2027-01-05", numeroControl: controlNumber(814) });
    expect(counters(database)).toEqual({ [PREFIX]: 815, [SERIES_2027]: 815 });
  });

  it("returns the same reservation when the correction is delivered twice", async () => {
    const { database, repository } = databaseAt(813);
    const bench = await issuanceBench(database);
    const documentId = seedCde(database, 5, "2027-01-03", { status: "REJECTED" });
    const claim = await bench.repository.claimDocumentFiscalCorrection({
      requestId: crypto.randomUUID(),
      requestPayloadSha256: "payload",
      documentId,
      environment: "00",
      beforeReceptorJson: "{}",
      correctedReceptorJson: "{}",
      changedFieldsJson: "[]",
      createdBy: "user_operator"
    });
    if (claim.kind !== "claimed") throw new Error(claim.kind);
    const ownership = {
      processingClaimId: claim.correction.processing_claim_id,
      fiscalClaimId: claim.correction.fiscal_claim_id!
    };
    await repository.claimFiscalCorrectionProcessing({ id: claim.correction.id, ...ownership });
    const reserve = () => repository.reserveFiscalCorrectionDocumentIdentifiers({
      ...ownership,
      correctionId: claim.correction.id,
      documentId,
      environment: "00",
      controlPrefix: PREFIX,
      fecEmi: "2027-01-03",
      codigoGeneracion: "11111111-1111-4111-8111-111111111111"
    });

    const first = await reserve();

    expect(first).toMatchObject({ sequence: 1, numeroControl: controlNumber(1) });
    expect(await reserve()).toEqual(first);
    expect(counters(database)).toEqual({ [PREFIX]: 813, [SERIES_2027]: 2 });
  });

  it("corrects a failed Wompi event that already holds a 2027 reservation", async () => {
    const { database } = databaseAt(813);
    const bench = await issuanceBench(database);
    seedWompiEvent(database, "a", "2027-01-02T10:00:00-06:00");
    await bench.repository.reserveWompiDocumentIdentifiers("a", "00", PREFIX, "2027-01-02");

    const corrected = await correctFailedWompiEvent(bench, "a");

    expect(identification(corrected)).toMatchObject({ fecEmi: "2027-01-02", numeroControl: controlNumber(1) });
    expect(counters(database)).toEqual({ [PREFIX]: 813, [SERIES_2027]: 2 });
  });

  it("invalidates with the number and date of the original and takes no number", async () => {
    const { database } = databaseAt(813);
    const bench = await issuanceBench(database);
    setClock("2027-01-01T05:00:00.000Z");
    const december = await issueThroughRoute(bench, "/api/test/dte", QUICK_CDE);
    setClock("2027-01-04T15:00:00.000Z");

    const response = await postAsOwner(bench, `/api/documents/${december.id}/invalidate`, {
      motivoAnulacion: "Donación duplicada"
    });

    expect(response).toMatchObject({ status: 200 });
    const event = database.prepare("SELECT plain_json, status FROM dte_events WHERE document_id = ?")
      .get(december.id) as { plain_json: string; status: string };
    expect(event.status).toBe("ACCEPTED");
    expect(JSON.parse(event.plain_json)).toMatchObject({
      identificacion: { fecEmi: "2027-01-04" },
      documento: { numeroControl: controlNumber(813), fecEmi: "2026-12-31" }
    });
    expect(counters(database)).toEqual({ [PREFIX]: 814 });
  });
});

describe("a number is unique per ambiente and year of fecEmi", () => {
  it("lets the same number exist once in each", () => {
    const { database } = databaseAt(813);
    seedCde(database, 1, "2026-06-30");
    seedCde(database, 1, "2027-01-01");
    seedCde(database, 1, "2027-01-01", { environment: "01" });
    for (const fecEmi of ["2026-12-31", "2027-12-31"]) {
      expect(() => seedCde(database, 1, fecEmi)).toThrow(/UNIQUE constraint failed/);
    }
  });
});

// A release after 1 January, or a rollback and redeploy, leaves CDEs dated in the new year
// whose numbers came from the old counter. The restarted series must jump over them.
describe("numbers a year has already used", () => {
  it("skips them when allocating directly", async () => {
    const { database, repository } = databaseAt(813);
    for (const used of [4, 5, 6]) seedCde(database, used, "2027-01-02");
    const allocated: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const sequence = await repository.nextControlSequence("00", PREFIX, "2027-02-01");
      seedCde(database, sequence, "2027-02-01");
      allocated.push(sequence);
    }
    expect(allocated).toEqual([1, 2, 3, 7, 8, 9]);
  });

  it("skips them for Wompi reservations", async () => {
    const { database, repository } = databaseAt(813);
    for (const used of [2, 3]) seedCde(database, used, "2027-01-02");
    const allocated: number[] = [];
    for (const id of ["a", "b"]) {
      seedWompiEvent(database, id);
      allocated.push((await repository.reserveWompiDocumentIdentifiers(id, "00", PREFIX, "2027-02-01")).sequence);
    }
    expect(allocated).toEqual([1, 4]);
  });

  it("skips them for corrections", async () => {
    const { database } = databaseAt(813);
    seedCounter(database, SERIES_2027, 1);
    const bench = await issuanceBench(database);
    setClock("2027-02-01T15:00:00.000Z");
    const first = await issueThroughRoute(bench, "/api/test/dte", QUICK_CDE);
    for (const used of [3, 4]) seedCde(database, used, "2027-01-02");
    rejectDocument(database, first.id);
    expect(await correctRejectedDocument(bench, first.id)).toMatchObject({ numero_control: controlNumber(2) });
    expect(counters(database)).toEqual({ [PREFIX]: 813, [SERIES_2027]: 5 });
  });

  it("starts at 1 when only the first number of the year is free, and never touches 2026", async () => {
    const { database, repository } = databaseAt(813);
    seedCde(database, 814, "2026-06-30");
    seedCde(database, 815, "2027-01-02");
    expect(await repository.nextControlSequence("00", PREFIX, "2026-12-31")).toBe(813);
    expect(await repository.nextControlSequence("00", PREFIX, "2027-01-03")).toBe(1);
    expect(counters(database)).toEqual({ [PREFIX]: 814, [SERIES_2027]: 2 });
  });
});

describe("the previous Worker on the new schema", () => {
  it("keeps allocating from the 2026 counter", () => {
    const { database } = databaseAt(813);
    seedWompiEvent(database, "a");
    expect(previousWorker.next(database)).toBe(813);
    expect(previousWorker.reserve(database, "a")).toEqual({
      control_prefix: PREFIX,
      control_sequence: 814,
      reserved_numero_control: controlNumber(814)
    });
    expect(counters(database)).toEqual({ [PREFIX]: 815 });
  });

  it("leaves reservations dated 2027 that the new Worker honours", async () => {
    const { database } = databaseAt(813);
    const bench = await issuanceBench(database);
    seedWompiEvent(database, "a", "2027-01-02T10:00:00-06:00");
    previousWorker.reserve(database, "a");

    const issued = await bench.pipeline.processWompiEvent("a");

    expect(identification(issued!)).toMatchObject({ fecEmi: "2027-01-02", numeroControl: controlNumber(813) });
    expect(counters(database)).toEqual({ [PREFIX]: 814 });
  });

  // Why the rollback steps raise the 2026 counter first: it is global to the old code, so
  // it walks into whatever the 2027 series has already issued.
  it("collides after a late rollback unless its counter starts above the 2027 numbers", () => {
    const { database } = databaseAt(813);
    for (const used of [813, 814]) seedCde(database, used, "2027-11-01");
    expect(() => seedCde(database, previousWorker.next(database), "2027-11-02")).toThrow(/UNIQUE constraint failed/);
    database.prepare("UPDATE document_sequences SET next_value = 815 WHERE control_prefix = ?").run(PREFIX);
    expect(() => seedCde(database, previousWorker.next(database), "2027-11-02")).not.toThrow();
  });
});
