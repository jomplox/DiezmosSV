// The yearly restart may change the fifteen digits of numeroControl and nothing else.
// The golden file was written by the code before the restart existed, one CDE per
// issuance path and year, all numbered from the single counter at 276.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeMhJwsPayload } from "../../src/worker/domain/signer";
import type { DteDocumentRecord } from "../../src/worker/types";
import { advancedCdeDraft } from "./support/dteFixtures";
import { migratedDatabase } from "./support/migratedDatabase";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";
import {
  controlNumber,
  correctFailedWompiEvent,
  correctRejectedDocument,
  issuanceBench,
  issueThroughRoute,
  PREFIX,
  QUICK_CDE,
  rejectDocument,
  seedCounter,
  seedWompiEvent,
  setClock
} from "./support/controlSeriesFixtures";

installWorkerFetchGlobals();
afterEach(() => { vi.useRealTimers(); });

const goldenPath = `${import.meta.dirname}/support/golden/cde-content-across-years.json`;

// codigoGeneracion is random by design; everything else in the CDE is deterministic.
function content(document: DteDocumentRecord): string {
  expect(decodeMhJwsPayload(document.signed_jws!)).toEqual(JSON.parse(document.plain_json));
  return document.plain_json.replace(document.codigo_generacion, "<codigoGeneracion>");
}

async function issueEveryPath(day: string): Promise<Record<string, string>> {
  const database = migratedDatabase();
  seedCounter(database, PREFIX, 276);
  const bench = await issuanceBench(database);
  setClock(`${day}T18:30:00.000Z`);
  const paidAt = `${day}T11:40:00-06:00`;

  const wompi = await bench.pipeline.processWompiEvent(seedWompiEvent(database, "paid", paidAt));
  const quick = await issueThroughRoute(bench, "/api/test/dte", QUICK_CDE);
  const advanced = await issueThroughRoute(bench, "/api/test/dte/advanced", { draft: advancedCdeDraft() });
  const correctedEvent = await correctFailedWompiEvent(bench, seedWompiEvent(database, "failed", paidAt));
  const issued = {
    wompi: content(wompi!),
    quick: content(quick),
    advanced: content(advanced),
    correctedEvent: content(correctedEvent)
  };
  rejectDocument(database, quick.id);
  return { ...issued, correctedDocument: content(await correctRejectedDocument(bench, quick.id)) };
}

function golden(): Record<string, Record<string, string>> {
  return JSON.parse(readFileSync(goldenPath, "utf8"));
}

describe("CDE content across the yearly restart", () => {
  it("keeps a 2026 CDE byte for byte, number included", async () => {
    expect(await issueEveryPath("2026-06-26")).toEqual(golden()["2026-06-26"]);
  });

  it("changes only the digits of numeroControl in a 2027 CDE", async () => {
    const issued = await issueEveryPath("2027-03-04");
    const paths = Object.keys(golden()["2027-03-04"]);
    expect(Object.keys(issued)).toEqual(paths);
    paths.forEach((path, index) => {
      expect(issued[path]).toContain(controlNumber(1 + index));
      expect(issued[path].replace(controlNumber(1 + index), controlNumber(276 + index)))
        .toBe(golden()["2027-03-04"][path]);
    });
  });
});
