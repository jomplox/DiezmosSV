import { readFileSync } from "node:fs";
import type { SQLInputValue } from "node:sqlite";
import { expect, it } from "vitest";
import { buildRig, SELLO, STATEMENTS, type Caller, type Rig } from "./support/mhDispatchRig";
import { storedRows } from "./support/rows";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";

installWorkerFetchGlobals();

// Runs the statements of docs/fiscal-claim-reconciliation.md as they stand there, on a CDE that a
// real dispatch left claimed, and then takes the step that the runbook gives to send it again.

const SECTION = "### Transmission NOT_RECEIVED";
const RECONCILED_AT = "2026-06-01T12:00:00.000Z";

const connectionDrops = (rig: Rig) => { rig.mh.reception = async () => { throw new TypeError("connection reset"); }; };
const markIsNotStored = (rig: Rig) => rig.d1.failOn(STATEMENTS.markCorrectionDispatch);

it.each<[Caller, Caller, (rig: Rig) => void, number[]]>([
  ["queue, panel CDE", "operator retry", connectionDrops, [1, 1]],
  ["queue, Wompi CDE", "operator retry", connectionDrops, [1, 1]],
  ["scheduled job", "scheduled job", connectionDrops, [1, 1]],
  ["CDE correction", "operator retry", connectionDrops, [1, 1, 1]],
  ["Wompi correction", "operator retry", connectionDrops, [1, 1, 1]],
  // Its correction is already FAILED, so there is nothing to close.
  ["Wompi correction", "operator retry", markIsNotStored, [1, 1]]
])("releases a CDE that MH never received and sends it once more (%s, then %s)", async (caller, resend, arrange, changes) => {
  const rig = await buildRig(caller);
  arrange(rig);
  await rig.run[caller]();
  rig.recover();
  const stuck = rig.document();
  const sentBefore = rig.transmitted.length;
  expect(stuck.fiscal_operation_claim_id).toBeTruthy();

  expect(reconcile(rig, { closeCorrection: changes.length === 3 })).toEqual(changes);

  expect(rig.document()).toMatchObject({
    status: "SIGNED",
    fiscal_operation_claim_id: null,
    fiscal_operation_claimed_at: null,
    fiscal_operation_kind: null,
    signed_jws: stuck.signed_jws,
    codigo_generacion: stuck.codigo_generacion
  });
  expect(storedRows(rig.database, "fiscal_corrections").every(({ status }) => status === "FAILED")).toBe(true);
  const audit = storedRows(rig.database, "audit_logs").find(({ action }) => action === "FISCAL_CLAIM_RELEASED_AFTER_RECONCILIATION")!;
  expect(JSON.parse(audit.metadata_json)).toMatchObject({
    outcome: "NOT_RECEIVED",
    mhReference: "MH-CASE-1",
    operationKind: "TRANSMISSION",
    priorClaimId: stuck.fiscal_operation_claim_id,
    reconciliationId: "reconciliation_1"
  });

  await rig.run[resend]();
  expect(rig.transmitted).toHaveLength(sentBefore + 1);
  expect(rig.document()).toMatchObject({ status: "ACCEPTED", sello_recibido: SELLO, fiscal_operation_claim_id: null });
});

it.each(["CDE correction", "Wompi correction"] as const)("changes nothing when the %s that holds the claim is not closed with it", async (caller) => {
  const rig = await buildRig(caller);
  connectionDrops(rig);
  await rig.run[caller]();
  const before = rig.document();
  expect(reconcile(rig, { closeCorrection: false })).toEqual([0, 0]);
  expect(rig.document()).toEqual(before);
});

it.each<[string, Record<string, string>]>([
  ["claim", { claim_id: "fiscal_other" }],
  ["status", { expected_status: "PENDING" }]
])("changes nothing when the CDE no longer has the recorded %s", async (_name, recorded) => {
  const rig = await buildRig("Wompi correction");
  connectionDrops(rig);
  await rig.run["Wompi correction"]();
  const [correction] = storedRows(rig.database, "fiscal_corrections");
  expect(reconcile(rig, { closeCorrection: true, recorded })).toEqual([0, 0, 0]);
  expect(storedRows(rig.database, "fiscal_corrections")).toEqual([correction]);
});

/** Runs the runbook's batch in one transaction and returns the changes of each statement. */
function reconcile(
  rig: Rig,
  { closeCorrection, recorded = {} }: { closeCorrection: boolean; recorded?: Record<string, string> }
): number[] {
  const runbook = readFileSync("docs/fiscal-claim-reconciliation.md", "utf8");
  const section = runbook.slice(runbook.indexOf(SECTION)).split("\n### ")[0];
  const statements = section.match(/```sql\n([\s\S]*?)```/)![1].split(";").map((sql) => sql.trim()).filter(Boolean);
  expect(statements).toHaveLength(3);
  const { id, status, fiscal_operation_claim_id: claim } = rig.document();
  const values: Record<string, SQLInputValue> = {
    document_id: id,
    claim_id: claim ?? null,
    expected_status: status,
    correction_id: storedRows(rig.database, "fiscal_corrections")[0]?.id ?? null,
    reconciled_at: RECONCILED_AT,
    audit_id: "audit_reconciliation_1",
    reconciliation_id: "reconciliation_1",
    mh_reference: "MH-CASE-1",
    ...recorded
  };
  rig.database.exec("BEGIN");
  const changes = (closeCorrection ? statements : statements.slice(1)).map((sql) => {
    const names = [...new Set([...sql.matchAll(/:([a-z_]+)/g)].map(([, name]) => name))];
    return Number(rig.database.prepare(sql).run(Object.fromEntries(names.map((name) => [name, values[name]]))).changes);
  });
  rig.database.exec("COMMIT");
  return changes;
}
