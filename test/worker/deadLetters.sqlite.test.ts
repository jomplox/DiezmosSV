import { describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import type { DteDocumentRecord, Env, IssuanceMessage } from "../../src/worker/types";
import { buildRig, STATEMENTS, type Rig } from "./support/mhDispatchRig";
import { insertRow, storedRows, updateRow } from "./support/rows";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";

installWorkerFetchGlobals();

// A message that used up its deliveries is the last word on a gift: whatever it leaves unfinished
// must reach a person, or nobody will look.

const OWNER = "owner@example.org";
const MESSAGE = { wompiEventId: "wompi_1", issuanceAttemptId: "attempt_1" };
const MARK = "SET issuance_status = 'DEAD_LETTERED'";
const ALERT = { to: OWNER, subject: "Mensaje de emisión agotó reintentos" };

describe("a dead letter of a payment without a CDE", () => {
  it.each([
    ["the mark", MARK],
    ["its audit", "INSERT INTO audit_logs"]
  ])("is whole on the next delivery when %s cannot be stored", async (_name, statement) => {
    const rig = await paymentWithoutCde();
    const [before] = storedRows(rig.database, "wompi_events");
    rig.d1.failOn(statement);

    expect(await deliver(rig, "issuance-dlq")).toBe("retryAll");
    expect(storedRows(rig.database, "wompi_events")).toEqual([before]);
    expect(audited(rig)).toEqual([]);
    expect(alerts(rig)).toEqual([]);

    expect(await deliver(rig, "issuance-dlq")).toBe("ack");
    expect(storedRows(rig.database, "wompi_events")[0]).toMatchObject({ issuance_status: "DEAD_LETTERED" });
    expect(audited(rig)).toEqual(["wompi_event wompi_1"]);
    expect(alerts(rig)).toEqual([ALERT]);
  });

  it("sends the alert that a lost run did not, and only once", async () => {
    const rig = await paymentWithoutCde();
    // Marked, and the Worker stopped there: neither the audit nor the alert was written.
    updateRow(rig.database, "wompi_events", "wompi_1", {
      issuance_status: "DEAD_LETTERED",
      issuance_dead_lettered_at: "2026-06-01T12:00:00.000Z",
      processed_at: "2026-06-01T12:00:00.000Z"
    });
    for (let delivery = 0; delivery < 3; delivery += 1) expect(await deliver(rig, "issuance-dlq")).toBe("ack");
    expect(audited(rig)).toEqual(["wompi_event wompi_1"]);
    expect(alerts(rig)).toEqual([ALERT]);
    expect(alertLogs()).toBe(1);
    expect(storedRows(rig.database, "wompi_events")[0]).toMatchObject({ issuance_dead_lettered_at: "2026-06-01T12:00:00.000Z" });
  });

  it("says nothing for an attempt that a newer one replaced", async () => {
    const rig = await paymentWithoutCde();
    await deliver(rig, "issuance-dlq");
    updateRow(rig.database, "wompi_events", "wompi_1", { issuance_attempt_id: "attempt_2" });
    expect(await deliver(rig, "issuance-dlq")).toBe("ack");
    expect(alerts(rig)).toHaveLength(1);
  });
});

describe("a dead letter of a payment whose CDE was left unfinished", () => {
  it("is audited, alerted once and listed in Fallos, and changes no CDE", async () => {
    const rig = await claimNeverTaken();
    const left = rig.document();
    expect(left).toMatchObject({ status: "SIGNED", fiscal_operation_claim_id: null, transmission_deferred_at: null });
    expect(await fallos(rig)).toEqual([]);

    for (let delivery = 0; delivery < 2; delivery += 1) expect(await deliver(rig, "issuance-dlq")).toBe("ack");

    expect(audited(rig)).toEqual(["dte_document doc_1"]);
    expect(alerts(rig)).toEqual([ALERT]);
    expect(await fallos(rig)).toEqual(["doc_1"]);
    expect(rig.document()).toEqual(left);
    expect(rig.transmitted).toEqual([]);

    // The operator who finds it there sends it, and it leaves the list.
    await rig.run["operator retry"]();
    expect(rig.document().status).toBe("ACCEPTED");
    expect(await fallos(rig)).toEqual([]);
  });

  it("is whole on the next delivery when its audit cannot be stored", async () => {
    const rig = await claimNeverTaken();
    rig.d1.failOn("INSERT INTO audit_logs");
    expect(await deliver(rig, "issuance-dlq")).toBe("retryAll");
    expect(await deliver(rig, "issuance-dlq")).toBe("ack");
    expect(audited(rig)).toEqual(["dte_document doc_1"]);
    expect(alerts(rig)).toEqual([ALERT]);
  });

  it.each<[string, Partial<DteDocumentRecord>]>([
    ["is accepted", { status: "ACCEPTED", accepted_at: "2026-06-01T12:00:00.000Z" }],
    ["is rejected", { status: "REJECTED" }],
    ["failed, which has its own alert", { status: "FAILED" }],
    ["is held by a claim", { fiscal_operation_claim_id: "fiscal_1", fiscal_operation_claimed_at: new Date().toISOString(), fiscal_operation_kind: "TRANSMISSION" }],
    ["is deferred", { transmission_deferred_at: "2026-06-01T12:00:00.000Z" }]
  ])("says nothing when the CDE %s", async (_name, changes) => {
    const rig = await claimNeverTaken();
    rig.change(changes);
    expect(await deliver(rig, "issuance-dlq")).toBe("ack");
    expect(audited(rig)).toEqual([]);
    expect(alerts(rig)).toEqual([]);
  });

  it("says nothing for an attempt that a newer one replaced", async () => {
    const rig = await claimNeverTaken();
    updateRow(rig.database, "wompi_events", "wompi_1", { issuance_attempt_id: "attempt_2" });
    expect(await deliver(rig, "issuance-dlq")).toBe("ack");
    expect(alerts(rig)).toEqual([]);
  });
});

it("a dead-lettered CDE of the panel is listed in Fallos until it is claimed or deferred", async () => {
  const rig = await alertedRig("queue, panel CDE");
  const body = { advancedDocumentId: "doc_1" };
  rig.d1.failOn(STATEMENTS.claim, { times: 4 });
  for (let delivery = 0; delivery < 4; delivery += 1) expect(await deliver(rig, "issuance", body)).toBe("retry");
  expect(await deliver(rig, "issuance-dlq", body)).toBe("ack");
  expect(alerts(rig)).toEqual([ALERT]);
  expect(await fallos(rig)).toEqual(["doc_1"]);

  rig.change({ transmission_deferred_at: new Date().toISOString() });
  expect(await fallos(rig)).toEqual([]);
  rig.change({
    transmission_deferred_at: null,
    fiscal_operation_claim_id: "fiscal_1",
    fiscal_operation_claimed_at: new Date().toISOString(),
    fiscal_operation_kind: "TRANSMISSION"
  });
  expect(await fallos(rig)).toEqual([]);
});

it("looks up the dead letters of Fallos through the index", async () => {
  const rig = await claimNeverTaken();
  await fallos(rig);
  const list = rig.d1.statements.find(({ sql }) => sql.includes("audit_logs.action = 'ISSUANCE_DEAD_LETTERED'"))!;
  const plan = rig.database.prepare(`EXPLAIN QUERY PLAN ${list.sql}`).all(...(list.args as string[])) as Array<{ detail: string }>;
  const reads = new Set(plan.map(({ detail }) => detail).filter((detail) => detail.includes("audit_logs")));
  expect([...reads]).toEqual(["SEARCH audit_logs USING COVERING INDEX idx_audit_logs_action_entity (action=? AND entity_id=?)"]);
});

async function alertedRig(caller: Parameters<typeof buildRig>[0]): Promise<Rig> {
  const rig = await buildRig(caller);
  insertRow(rig.database, "app_settings", { key: "alert_email", value: OWNER });
  return rig;
}

async function paymentWithoutCde(): Promise<Rig> {
  const rig = await alertedRig("Wompi correction, no CDE yet");
  rig.database.exec("DELETE FROM fiscal_corrections");
  return rig;
}

/** D1 fails on every delivery just as the CDE is about to be claimed for its dispatch. */
async function claimNeverTaken(): Promise<Rig> {
  const rig = await alertedRig("queue, Wompi CDE");
  rig.d1.failOn(STATEMENTS.claim, { times: 4 });
  for (let delivery = 0; delivery < 4; delivery += 1) expect(await deliver(rig, "issuance")).toBe("retry");
  return rig;
}

async function deliver(rig: Rig, queue: string, body: IssuanceMessage = MESSAGE): Promise<string> {
  const calls: string[] = [];
  await worker.queue(
    {
      queue,
      messages: [{ id: "message_1", body, ack: () => calls.push("ack"), retry: () => calls.push("retry") }],
      retryAll: () => calls.push("retryAll")
    } as unknown as MessageBatch<IssuanceMessage>,
    rig.runtime
  );
  return calls.join("+");
}

const audited = (rig: Rig) =>
  storedRows(rig.database, "audit_logs")
    .filter(({ action }) => action === "ISSUANCE_DEAD_LETTERED")
    .map(({ entity_type, entity_id }) => `${entity_type} ${entity_id}`);

const alerts = (rig: Rig) =>
  vi.mocked((rig.runtime.EMAIL as NonNullable<Env["EMAIL"]>).send).mock.calls
    .map(([message]) => message as unknown as { to: string; subject: string })
    .filter(({ to }) => to === OWNER)
    .map(({ to, subject }) => ({ to, subject }));

const alertLogs = () =>
  vi.mocked(console.error).mock.calls.filter(([entry]) => entry?.alert_kind === "issuance_dead_lettered").length;

async function fallos(rig: Rig): Promise<string[]> {
  const response = await worker.fetch(
    new Request("https://example.org/api/documents?attention=failures", { headers: { Authorization: "Bearer test-token" } }),
    rig.runtime
  );
  return ((await response.json()) as { documents: DteDocumentRecord[] }).documents.map(({ id }) => id);
}
