import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import type { DteDocumentRecord, Env } from "../../src/worker/types";
import { buildRig, type Caller, type Rig } from "./support/mhDispatchRig";
import { insertRow } from "./support/rows";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";

installWorkerFetchGlobals();

// MH accepted the CDE, and what comes after (the donation intent, the receipt, the audits) never
// ends. The scheduled job tries again, but only a person can find out why it keeps failing.

const HOUR = 60;
const DAY = 24 * HOUR;
const OWNER = "owner@example.org";
const NOW = new Date("2026-06-01T12:00:00.000Z");

/** Every finalization fails before it takes its claim, until `recover`. */
const claimFails = (rig: Rig) => rig.database.exec(
  `CREATE TRIGGER claim_fails BEFORE UPDATE OF post_accept_finalization_claim_id ON dte_documents
     WHEN NEW.post_accept_finalization_claim_id IS NOT NULL
     BEGIN SELECT RAISE(ABORT, 'D1 refused the claim'); END`
);
const recover = (rig: Rig) => rig.database.exec("DROP TRIGGER claim_fails");

/** The provider takes the receipt and its outcome is never stored, so the receipt stays locked. */
const receiptOutcomeIsLost = (rig: Rig) => rig.database.exec(
  `CREATE TRIGGER outcome_is_lost BEFORE UPDATE OF status ON email_deliveries
     BEGIN SELECT RAISE(ABORT, 'D1 refused the outcome'); END`
);

afterEach(() => vi.useRealTimers());

describe("an accepted CDE that stays unfinalized", () => {
  const cases = (["queue, panel CDE", "queue, Wompi CDE", "scheduled job", "operator retry", "CDE correction", "Wompi correction"] as const)
    .flatMap((caller): Array<[string, Caller, (rig: Rig) => void]> => [
      ["its finalization cannot be claimed", caller, claimFails],
      ["the outcome of its receipt is lost", caller, receiptOutcomeIsLost]
    ]);

  it.each(cases)("is named to a person when %s (%s)", async (_why, caller, arrange) => {
    const rig = await unfinalizedRig(caller, arrange);
    const { numero_control, codigo_generacion } = rig.document();

    await tickAt(rig, HOUR - 1);
    expect(alerts(rig)).toEqual([]);
    const receipts = receiptsSent(rig);

    await tickAt(rig, HOUR + 1);
    expect(alerts(rig)).toEqual([{ to: OWNER, subject: `CDE aceptado sin terminar: ${numero_control}` }]);
    expect(mailed(rig)[0].text).toContain(codigo_generacion);
    expect(mailed(rig)[0].text).toContain("docs/fiscal-claim-reconciliation.md");
    expect(vi.mocked(console.error)).toHaveBeenCalledWith(
      expect.objectContaining({ event: "operational_alert", alert_kind: "cde_not_finalized" })
    );
    expect(await fallos(rig)).toEqual(["doc_1"]);

    // It only tells a person.
    expect(rig.document()).toMatchObject({ status: "ACCEPTED", post_accept_finalized_at: null });
    expect(receiptsSent(rig)).toBe(receipts);
    expect(rig.transmitted).toHaveLength(1);
  });

  it("is listed only after an hour", async () => {
    const rig = await unfinalizedRig("queue, panel CDE", claimFails);
    vi.setSystemTime(NOW.getTime() + (HOUR - 1) * 60_000);
    expect(await fallos(rig)).toEqual([]);
    vi.setSystemTime(NOW.getTime() + (HOUR + 1) * 60_000);
    expect(await fallos(rig)).toEqual(["doc_1"]);
  });

  it("is named once a day while it stands", async () => {
    const rig = await unfinalizedRig("queue, panel CDE", claimFails);
    const alertsAt = async (minutes: number) => {
      await tickAt(rig, minutes);
      return alerts(rig).length;
    };
    expect(await alertsAt(HOUR + 1)).toBe(1);
    expect(await alertsAt(HOUR + 16)).toBe(1);
    expect(await alertsAt(DAY + HOUR - 1)).toBe(1);
    expect(await alertsAt(DAY + HOUR + 1)).toBe(2);
    expect(await alertsAt(DAY + 2 * HOUR)).toBe(2);
  });

  it("is not named by the run that finishes it, nor listed after", async () => {
    const rig = await unfinalizedRig("queue, panel CDE", claimFails);
    recover(rig);
    await tickAt(rig, DAY);
    expect(rig.document().post_accept_finalized_at).toBeTruthy();
    expect(alerts(rig)).toEqual([]);
    expect(await fallos(rig)).toEqual([]);
  });

  it("of the other ambiente is not named", async () => {
    const rig = await unfinalizedRig("queue, panel CDE", claimFails);
    rig.change({ environment: "01" });
    await tickAt(rig, HOUR + 1);
    expect(alerts(rig)).toEqual([]);
  });

  it("is named even when the alerts on old claims fail", async () => {
    const rig = await unfinalizedRig("queue, panel CDE", claimFails);
    rig.d1.failOn("fiscal_operation_claimed_at < ?");
    await tickAt(rig, HOUR + 1);
    expect(alerts(rig)).toHaveLength(1);
  });

  it("gets its turn when there are more than one run can name", async () => {
    const rig = await unfinalizedRig("queue, panel CDE", claimFails);
    const first = rig.document();
    for (let number = 2; number <= 130; number += 1) {
      insertRow(rig.database, "dte_documents", {
        ...first, id: `doc_${number}`, codigo_generacion: `CODE-${number}`, numero_control: `CONTROL-${number}`
      });
    }
    await tickAt(rig, HOUR + 1);
    await tickAt(rig, HOUR + 16);
    expect(new Set(alerts(rig).map(({ subject }) => subject)).size).toBe(130);
    expect(alerts(rig)).toHaveLength(130);
  });

  it("is found through the index of unfinalized CDEs", async () => {
    const rig = await unfinalizedRig("queue, panel CDE", claimFails);
    await tickAt(rig, HOUR + 1);
    const { sql, args } = rig.d1.statements.find((statement) => statement.sql.includes("ALERT_SENT:CDE_NOT_FINALIZED"))!;
    const plan = rig.database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args as never[]).map(({ detail }) => String(detail));
    expect(plan).toContainEqual(expect.stringMatching(/USING INDEX idx_dte_documents_post_accept_pending\b/));
    expect(plan).toContainEqual(expect.stringMatching(/^SEARCH audit_logs USING COVERING INDEX idx_audit_logs_action_entity\b/));
  });
});

/** `caller` gets the CDE accepted at NOW, and `arrange` keeps it from being finalized. */
async function unfinalizedRig(caller: Caller, arrange: (rig: Rig) => void): Promise<Rig> {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  const rig = await buildRig(caller);
  insertRow(rig.database, "app_settings", { key: "alert_email", value: OWNER });
  arrange(rig);
  await rig.run[caller]();
  expect(rig.document()).toMatchObject({ status: "ACCEPTED", accepted_at: NOW.toISOString(), post_accept_finalized_at: null });
  return rig;
}

async function tickAt(rig: Rig, minutes: number): Promise<void> {
  vi.setSystemTime(NOW.getTime() + minutes * 60_000);
  await rig.run["scheduled job"]();
}

const messages = (rig: Rig) =>
  vi.mocked((rig.runtime.EMAIL as NonNullable<Env["EMAIL"]>).send).mock.calls
    .map(([message]) => message as unknown as { to: string; subject: string; text: string });
const mailed = (rig: Rig) => messages(rig).filter(({ subject }) => subject.startsWith("CDE aceptado sin terminar"));
const alerts = (rig: Rig) => mailed(rig).map(({ to, subject }) => ({ to, subject }));
const receiptsSent = (rig: Rig) => messages(rig).filter(({ to }) => to === "donor@example.org").length;

async function fallos(rig: Rig): Promise<string[]> {
  const response = await worker.fetch(
    new Request("https://example.org/api/documents?attention=failures", { headers: { Authorization: "Bearer test-token" } }),
    rig.runtime
  );
  return ((await response.json()) as { documents: DteDocumentRecord[] }).documents.map(({ id }) => id);
}
