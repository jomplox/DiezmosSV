import { describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import type { DteDocumentRecord, Env } from "../../src/worker/types";
import { buildRig, STATEMENTS, type Caller, type Rig } from "./support/mhDispatchRig";
import { insertRow, storedRows } from "./support/rows";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";

installWorkerFetchGlobals();

// A CDE whose dispatch ended without a known answer keeps its claim, so that nothing sends it
// again. Nothing else would ever mention it: the scheduled job must tell a person.

const HOUR = 60;
const DAY = 24 * HOUR;
const OWNER = "owner@example.org";

const connectionDrops = (rig: Rig) => { rig.mh.reception = async () => { throw new TypeError("connection reset"); }; };
const verdictIsNotStored = (rig: Rig) => rig.d1.failOn(STATEMENTS.complete);
const deferralIsNotStored = (rig: Rig) => {
  rig.mh.signIn = async () => new Response("unavailable", { status: 503 });
  rig.d1.failOn(STATEMENTS.defer);
};
const releaseIsNotStored = (rig: Rig) => {
  rig.mh.signIn = async () => new Response("unavailable", { status: 503 });
  rig.d1.failOn(STATEMENTS.release);
};

const STUCK: Array<[string, Caller, (rig: Rig) => void]> = [
  ...(["queue, panel CDE", "queue, Wompi CDE", "scheduled job", "operator retry", "CDE correction", "Wompi correction"] as const)
    .flatMap((caller): typeof STUCK => [
      ["the connection drops after the CDE is sent", caller, connectionDrops],
      ["MH's verdict cannot be stored", caller, verdictIsNotStored]
    ]),
  ["the deferral cannot be stored", "queue, panel CDE", deferralIsNotStored],
  ["the deferral cannot be stored", "operator retry", deferralIsNotStored],
  ["the release cannot be stored", "scheduled job", releaseIsNotStored]
];

describe("a CDE left claimed without a result", () => {
  it.each(STUCK)("is named to a person when %s (%s)", async (_why, caller, arrange) => {
    const rig = await stuckRig(caller, arrange);
    const { fiscal_operation_claim_id: claim, status, numero_control, codigo_generacion } = rig.document();
    const sent = rig.transmitted.length;
    expect(claim).toBeTruthy();

    age(rig, HOUR - 1);
    await tick(rig);
    expect(alerts(rig)).toEqual([]);
    expect(await fallos(rig)).toEqual([]);

    vi.spyOn(console, "error").mockImplementation(() => undefined);
    age(rig, HOUR + 1);
    await tick(rig);
    expect(alerts(rig)).toEqual([{ to: OWNER, subject: `CDE sin resultado de Hacienda: ${numero_control}` }]);
    expect(alertText(rig)).toContain(codigo_generacion);
    expect(alertText(rig)).toContain("docs/fiscal-claim-reconciliation.md");
    expect(vi.mocked(console.error)).toHaveBeenCalledWith(
      expect.objectContaining({ event: "operational_alert", alert_kind: "mh_result_pending" })
    );
    expect(await fallos(rig)).toEqual(["doc_1"]);

    // It only tells a person: the claim is neither released nor used.
    expect(rig.document()).toMatchObject({ status, fiscal_operation_claim_id: claim });
    expect(rig.transmitted).toHaveLength(sent);
  });

  it("is named once a day while it stands, and no more once it is settled", async () => {
    const rig = await stuckRig("operator retry", connectionDrops);
    const alertsAfter = async (minutes: number) => {
      age(rig, minutes);
      await tick(rig);
      return alerts(rig).length;
    };

    expect(await alertsAfter(HOUR + 1)).toBe(1);
    expect(await alertsAfter(HOUR + 16)).toBe(1);
    expect(await alertsAfter(DAY + HOUR - 1)).toBe(1);
    expect(await alertsAfter(DAY + HOUR + 1)).toBe(2);
    expect(await alertsAfter(DAY + 2 * HOUR)).toBe(2);
    expect(await alertsAfter(5 * DAY + HOUR + 1)).toBe(3);
    expect(storedRows(rig.database, "audit_logs").filter(({ action }) => action === "ALERT_SENT:MH_RESULT_PENDING")).toHaveLength(3);

    rig.change({ status: "ACCEPTED", fiscal_operation_claim_id: null, fiscal_operation_claimed_at: null, fiscal_operation_kind: null });
    await tick(rig);
    expect(alerts(rig)).toHaveLength(3);
    expect(await fallos(rig)).toEqual([]);
  });

  it("is named again when a later claim gets stuck", async () => {
    const rig = await stuckRig("operator retry", connectionDrops);
    age(rig, HOUR + 1);
    await tick(rig);
    rig.change({ fiscal_operation_claim_id: "fiscal_later" });
    await tick(rig);
    expect(alerts(rig)).toHaveLength(2);
  });

  it("is named even when the job's own sweep of deferred CDEs fails", async () => {
    const rig = await stuckRig("operator retry", connectionDrops);
    age(rig, HOUR + 1);
    rig.d1.failOn("transmission_deferred_at IS NOT NULL AND fiscal_operation_claim_id IS NULL");
    await rig.run["scheduled job"]();
    expect(alerts(rig)).toHaveLength(1);
  });
});

it.each<[string, Partial<DteDocumentRecord>]>([
  ["an invalidation's claim", { status: "ACCEPTED", fiscal_operation_kind: "INVALIDATION" }],
  ["a CDE of the other ambiente", { environment: "01" }]
])("the job does not alert on %s", async (_name, changes) => {
  const rig = await stuckRig("operator retry", connectionDrops);
  rig.change(changes);
  age(rig, HOUR + 1);
  await tick(rig);
  expect(alerts(rig)).toEqual([]);
});

/** `caller` runs into trouble, and MH and D1 are healthy again afterwards. */
async function stuckRig(caller: Caller, arrange: (rig: Rig) => void): Promise<Rig> {
  const rig = await buildRig(caller);
  insertRow(rig.database, "app_settings", { key: "alert_email", value: OWNER });
  arrange(rig);
  await rig.run[caller]();
  rig.recover();
  return rig;
}

const age = (rig: Rig, minutes: number) =>
  rig.change({ fiscal_operation_claimed_at: new Date(Date.now() - minutes * 60_000).toISOString() });

const tick = (rig: Rig) => rig.run["scheduled job"]();

const mailed = (rig: Rig) =>
  vi.mocked((rig.runtime.EMAIL as NonNullable<Env["EMAIL"]>).send).mock.calls
    .map(([message]) => message as unknown as { to: string; subject: string; text: string })
    .filter(({ subject }) => subject.startsWith("CDE sin resultado"));

const alerts = (rig: Rig) => mailed(rig).map(({ to, subject }) => ({ to, subject }));
const alertText = (rig: Rig) => mailed(rig)[0].text;

async function fallos(rig: Rig): Promise<string[]> {
  const response = await worker.fetch(
    new Request("https://example.org/api/documents?attention=failures", { headers: { Authorization: "Bearer test-token" } }),
    rig.runtime
  );
  return ((await response.json()) as { documents: DteDocumentRecord[] }).documents.map(({ id }) => id);
}
