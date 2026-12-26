import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeAnalytics, type AnalyticsRange } from "../../src/worker/services/analytics";
import { Repository } from "../../src/worker/storage/repository";
import { migratedDatabase } from "./support/migratedDatabase";
import { SqliteD1 } from "./support/sqliteD1";

// 15 December 2026, noon in El Salvador.
const NOW = new Date("2026-12-15T18:00:00.000Z");
const SHORT_PERIOD: AnalyticsRange = { from: "2026-11-01", to: "2026-12-15" };
const WHOLE_YEAR: AnalyticsRange = { from: "2026-01-01", to: "2026-12-15" };
const LABELS = {
  department: (code: string) => code,
  municipality: (_department: string, code: string) => code,
  country: (code: string) => code
};

describe("Analítica numbers that do not belong to the chosen period (real SQLite)", () => {
  let database: DatabaseSync;
  let repository: Repository;

  beforeEach(() => {
    database = migratedDatabase();
    // ana: July and October. beto: September, October, December. carla: October.
    // dina: late November. eva: August.
    seedGift(database, "ana_jul", "ana@example.org", 10_000, "2026-07-10T18:00:00.000Z");
    seedGift(database, "ana_oct", "ana@example.org", 10_000, "2026-10-10T18:00:00.000Z");
    seedGift(database, "beto_sep", "beto@example.org", 30_000, "2026-09-05T18:00:00.000Z");
    seedGift(database, "beto_oct", "beto@example.org", 30_000, "2026-10-20T18:00:00.000Z");
    seedGift(database, "beto_dec", "beto@example.org", 30_000, "2026-12-02T18:00:00.000Z");
    seedGift(database, "carla_oct", "carla@example.org", 5_000, "2026-10-08T18:00:00.000Z");
    seedGift(database, "dina_nov", "dina@example.org", 20_000, "2026-11-20T18:00:00.000Z");
    seedGift(database, "eva_aug", "eva@example.org", 9_000, "2026-08-01T18:00:00.000Z");
    repository = new Repository(new SqliteD1(database).database);
  });

  afterEach(() => {
    database.close();
  });

  const analyticsFor = (range: AnalyticsRange) =>
    computeAnalytics(repository, range, "01", NOW, LABELS, { donorDetail: true, includeStripe: false });

  it("averages the three complete months before this one, whatever the period", async () => {
    const shortPeriod = await analyticsFor(SHORT_PERIOD);
    const wholeYear = await analyticsFor(WHOLE_YEAR);

    // September 30,000 + October 45,000 + November 20,000, over three months.
    expect(shortPeriod.projection.movingAverageCents).toBe(31_667);
    expect(shortPeriod.projection).toEqual(wholeYear.projection);
  });

  it("counts the donors who gave in the prior 90 days but not the last 30, whatever the period", async () => {
    const shortPeriod = await analyticsFor(SHORT_PERIOD);
    const wholeYear = await analyticsFor(WHOLE_YEAR);

    // ana and carla last gave in October.
    expect(shortPeriod.lapsed.count).toBe(2);
    expect(shortPeriod.lapsed).toEqual(wholeYear.lapsed);
    expect(shortPeriod.lapsed.donors.find((donor) => donor.donorEmail === "ana@example.org")?.totalCents).toBe(20_000);
  });

  it("sizes each cohort by its donors' first gift ever and lists the cohorts of the period", async () => {
    const shortPeriod = await analyticsFor(SHORT_PERIOD);
    const wholeYear = await analyticsFor(WHOLE_YEAR);

    const sizes = (cohorts: Array<{ cohort: string; size: number }>) => cohorts.map(({ cohort, size }) => [cohort, size]);
    expect(sizes(wholeYear.cohorts)).toEqual([
      ["2026-07", 1],
      ["2026-08", 1],
      ["2026-09", 1],
      ["2026-10", 1],
      ["2026-11", 1]
    ]);
    // beto gave in December but first gave in September, so December starts no cohort.
    expect(sizes(shortPeriod.cohorts)).toEqual([["2026-11", 1]]);
  });

  it("counts a donor who first gave before the period as recurring", async () => {
    const shortPeriod = await analyticsFor(SHORT_PERIOD);

    expect(shortPeriod.giving.donorMix).toEqual([
      { key: "2026-11", newDonors: 1, returningDonors: 0 },
      { key: "2026-12", newDonors: 0, returningDonors: 1 }
    ]);
  });

  it("reads each CDE's DUI, so a donor who changed email is not lapsed", async () => {
    database.prepare(
      `UPDATE dte_documents
          SET plain_json = '{"receptor":{"tipoDocumento":"13","numDocumento":"100000001"}}'
        WHERE donor_email IN ('carla@example.org', 'dina@example.org')`
    ).run();

    const { lapsed } = await analyticsFor(SHORT_PERIOD);

    expect(lapsed.donors.map((donor) => donor.donorEmail)).toEqual(["ana@example.org"]);
  });

  it("still totals only the gifts of the period", async () => {
    const shortPeriod = await analyticsFor(SHORT_PERIOD);

    expect(shortPeriod.giving.monthly.map((point) => [point.key, point.totalCents])).toEqual([
      ["2026-11", 20_000],
      ["2026-12", 30_000]
    ]);
    expect(shortPeriod.giving.topDonors.map((donor) => donor.donorEmail)).toEqual(["beto@example.org", "dina@example.org"]);
  });
});

function seedGift(database: DatabaseSync, id: string, donorEmail: string, amountCents: number, issuedAt: string): void {
  const serial = id.replace(/\W/g, "").padStart(15, "0").slice(-15);
  database.prepare(
    `INSERT INTO dte_documents (
       id, environment, codigo_generacion, numero_control, status, plain_json,
       signed_jws, sello_recibido, mh_estado, amount_cents, issued_at,
       accepted_at, donor_email, donor_name, created_at, updated_at
     ) VALUES (?, '01', ?, ?, 'ACCEPTED', '{}', 'signed', 'seal', 'PROCESADO', ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    `generation-${id}`,
    `DTE-15-M001P001-${serial}`,
    amountCents,
    issuedAt,
    issuedAt,
    donorEmail,
    donorEmail.split("@")[0],
    issuedAt,
    issuedAt
  );
}
