import { readFileSync } from "node:fs";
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
// Longer than the 15 minutes that a claim on an alert is held.
const LATER = "retry in 1200 s";
const ALL_LATER = "retryAll in 1200 s";

describe("a dead letter of a payment without a CDE", () => {
  it.each([
    ["the mark", MARK],
    ["its audit", "INSERT INTO audit_logs"]
  ])("is whole on the next delivery when %s cannot be stored", async (_name, statement) => {
    const rig = await paymentWithoutCde();
    const [before] = storedRows(rig.database, "wompi_events");
    rig.d1.failOn(statement);

    expect(await deliver(rig, "issuance-dlq")).toBe(ALL_LATER);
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

describe("while D1 is down", () => {
  it("the issuance queue still tries again at once", async () => {
    const rig = await paymentWithoutCde();
    rig.d1.failOn("SET issuance_status = 'PROCESSING'");
    rig.d1.failOn("SELECT * FROM dte_documents WHERE wompi_event_id = ?");
    expect(await deliver(rig, "issuance")).toBe("retryAll");
  });

  it("a payment without a CDE that outlasts its dead letter is recovered by the scheduled job", async () => {
    const rig = await paymentWithoutCde();
    rig.d1.failOn(MARK, { times: 4 });
    for (let delivery = 0; delivery < 4; delivery += 1) expect(await deliver(rig, "issuance-dlq")).toBe(ALL_LATER);
    expect(alerts(rig)).toEqual([]);

    const longAgo = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    updateRow(rig.database, "wompi_events", "wompi_1", { received_at: longAgo, issuance_last_attempt_at: longAgo });
    const send = vi.fn(async () => undefined);
    rig.runtime.ISSUANCE_QUEUE = { send } as unknown as Queue;
    await rig.run["scheduled job"]();
    expect(send.mock.calls).toEqual([[{ wompiEventId: "wompi_1", issuanceAttemptId: expect.any(String) }]]);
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
    expect(await deliver(rig, "issuance-dlq")).toBe(ALL_LATER);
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

describe("a dead letter that finds its CDE", () => {
  const signing = "UPDATE dte_documents SET signed_jws = ?";

  it.each([
    ["queue, Wompi CDE", MESSAGE],
    ["queue, panel CDE", { advancedDocumentId: "doc_1" }]
  ] as const)("still PENDING is alerted and listed, and support sends it once with a new message (%s)", async (caller, body) => {
    const rig = await alertedRig(caller);
    // Every delivery stops while the CDE is being signed, and cannot store the failure either.
    rig.d1.failOn(signing, { times: 4 });
    rig.d1.failOn(STATEMENTS.fail, { times: 4 });
    for (let delivery = 0; delivery < 4; delivery += 1) expect(await deliver(rig, "issuance", body)).toBe("retry");
    expect(rig.document()).toMatchObject({ status: "PENDING", signed_jws: null, fiscal_operation_claim_id: null });

    expect(await deliver(rig, "issuance-dlq", body)).toBe("ack");
    expect(audited(rig)).toEqual(["dte_document doc_1"]);
    expect(alerts(rig)).toEqual([ALERT]);
    expect(await fallos(rig)).toEqual(["doc_1"]);
    expect(await rig.run["operator retry"]()).toMatchObject({ status: 409 });

    const step = supportStep();
    expect(step.check(rig)).toEqual({
      id: "doc_1", status: "PENDING", signed: 0, claimed: 0, deferred: 0, mh_answered: 0, open_corrections: 0
    });
    for (let copy = 0; copy < 2; copy += 1) expect(await deliver(rig, "issuance", step.message)).toBe("ack");
    expect(rig.transmitted).toHaveLength(1);
    expect(rig.document()).toMatchObject({ status: "ACCEPTED", fiscal_operation_claim_id: null });
    expect(rig.document().post_accept_finalized_at).toBeTruthy();
    expect(await fallos(rig)).toEqual([]);
  });

  it("still PENDING is alerted again when support's message is dead-lettered too", async () => {
    const rig = await alertedRig("queue, Wompi CDE");
    await deliver(rig, "issuance-dlq");
    await deliver(rig, "issuance-dlq", supportStep().message);
    expect(alerts(rig)).toEqual([ALERT, ALERT]);
  });

  it.each<[string, Parameters<typeof buildRig>[0], (rig: Rig) => void, Record<string, number>]>([
    ["is claimed", "queue, Wompi CDE", (rig) => rig.change({ fiscal_operation_claim_id: "fiscal_1", fiscal_operation_claimed_at: "2026-06-01T12:00:00.000Z", fiscal_operation_kind: "TRANSMISSION" }), { claimed: 1 }],
    ["has a correction under way", "Wompi correction", () => undefined, { open_corrections: 1 }],
    ["was signed", "queue, Wompi CDE", (rig) => rig.change({ signed_jws: "header.payload.signature" }), { signed: 1 }],
    ["has an answer from MH", "queue, Wompi CDE", (rig) => rig.change({ mh_estado: "PROCESADO" }), { mh_answered: 1 }]
  ])("is not for support to send when it %s", async (_name, caller, arrange, found) => {
    const rig = await buildRig(caller);
    arrange(rig);
    expect(supportStep().check(rig)).toMatchObject({ status: "PENDING", ...found });
  });

  it("in contingency is alerted and listed", async () => {
    const rig = await claimNeverTaken();
    rig.change({ status: "CONTINGENCY_PENDING" });
    expect(await deliver(rig, "issuance-dlq")).toBe("ack");
    expect(alerts(rig)).toEqual([ALERT]);
    expect(await fallos(rig)).toEqual(["doc_1"]);
  });

  it("says so for a message from before attempts had an id", async () => {
    const rig = await claimNeverTaken();
    updateRow(rig.database, "wompi_events", "wompi_1", { issuance_attempt_id: null });
    expect(await deliver(rig, "issuance-dlq", { wompiEventId: "wompi_1" })).toBe("ack");
    expect(audited(rig)).toEqual(["dte_document doc_1"]);
    expect(alerts(rig)).toEqual([ALERT]);
  });
});

describe("the alert of a dead letter", () => {
  const PANEL = { advancedDocumentId: "doc_1" };
  const refuses = (error: Error) => (rig: Rig) => {
    vi.mocked((rig.runtime.EMAIL as NonNullable<Env["EMAIL"]>).send).mockRejectedValueOnce(error);
  };
  const cannot = (statement: Parameters<Rig["d1"]["failOn"]>[0]) => (rig: Rig) => { rig.d1.failOn(statement); };

  const notSent: Array<[string, (rig: Rig) => void]> = [
    ["the recipients cannot be read", cannot("SELECT value FROM app_settings")],
    ["it cannot be claimed", cannot("INSERT INTO operational_alert_deliveries")],
    ["its dispatch cannot be marked", cannot("SET provider_dispatch_started_at = ?")],
    ["the provider is over its limit", refuses(Object.assign(new Error("slow down"), { code: "E_RATE_LIMIT_EXCEEDED" }))]
  ];
  it.each(notSent.flatMap(([name, arrange]) => [
    { name, arrange, kind: "a payment", body: MESSAGE },
    { name, arrange, kind: "a panel CDE", body: PANEL }
  ]))("is sent on a later delivery when $name ($kind)", async ({ arrange, body }) => {
    const rig = body === PANEL ? await alertedRig("queue, panel CDE") : await paymentWithoutCde();
    arrange(rig);
    expect(await deliver(rig, "issuance-dlq", body)).toBe(LATER);
    expect(sent(rig)).toBe(0);
    for (let delivery = 0; delivery < 2; delivery += 1) expect(await deliver(rig, "issuance-dlq", body)).toBe("ack");
    expect(sent(rig)).toBe(1);
    expect(audited(rig)).toHaveLength(1);
  });

  const settled: Array<[string, Partial<DteDocumentRecord>]> = [
    ["accepted", { status: "ACCEPTED", accepted_at: "2026-06-01T12:00:00.000Z" }],
    ["rejected", { status: "REJECTED" }],
    ["failed, which has its own alert", { status: "FAILED" }],
    ["claimed", { fiscal_operation_claim_id: "fiscal_1", fiscal_operation_claimed_at: new Date().toISOString(), fiscal_operation_kind: "TRANSMISSION" }],
    ["deferred", { status: "SIGNED", transmission_deferred_at: "2026-06-01T12:00:00.000Z" }]
  ];
  it.each(settled.flatMap(([name, changes]) => [
    { name, changes, caller: "queue, Wompi CDE" as const, body: MESSAGE },
    { name, changes, caller: "queue, panel CDE" as const, body: PANEL }
  ]))("is not sent later if the CDE is by then $name ($caller)", async ({ changes, caller, body }) => {
    const rig = await alertedRig(caller);
    cannot("INSERT INTO operational_alert_deliveries")(rig);
    expect(await deliver(rig, "issuance-dlq", body)).toBe(LATER);
    rig.change(changes);
    expect(await deliver(rig, "issuance-dlq", body)).toBe("ack");
    expect(alerts(rig)).toEqual([]);
    expect(audited(rig)).toEqual(["dte_document doc_1"]);
  });

  it("is sent for a message whose CDE does not exist", async () => {
    const rig = await alertedRig("queue, panel CDE");
    expect(await deliver(rig, "issuance-dlq", { advancedDocumentId: "doc_unknown" })).toBe("ack");
    expect(alerts(rig)).toEqual([ALERT]);
  });

  it("is sent once the claim of a lost run is over", async () => {
    const rig = await paymentWithoutCde();
    rig.d1.failOn("SET provider_dispatch_started_at = ?");
    // Neither of the two writes that would free the claim is stored.
    rig.d1.failOn("SET status = ?, finalized_at", { times: 2 });
    for (let delivery = 0; delivery < 2; delivery += 1) expect(await deliver(rig, "issuance-dlq")).toBe(LATER);
    const [claim] = storedRows(rig.database, "operational_alert_deliveries");
    expect(claim).toMatchObject({ status: "PENDING", provider_dispatch_started_at: null });
    updateRow(rig.database, "operational_alert_deliveries", claim.id, {
      claim_attempted_at: new Date(Date.now() - 20 * 60_000).toISOString()
    });
    expect(await deliver(rig, "issuance-dlq")).toBe("ack");
    expect(sent(rig)).toBe(1);
  });

  it("goes again only to the recipient who did not get it", async () => {
    const rig = await paymentWithoutCde();
    updateSetting(rig, `${OWNER},second@example.org`);
    refuses(Object.assign(new Error("slow down"), { code: "E_RATE_LIMIT_EXCEEDED" }))(rig);
    expect(await deliver(rig, "issuance-dlq")).toBe(LATER);
    expect(sent(rig)).toBe(1);
    expect(await deliver(rig, "issuance-dlq")).toBe("ack");
    const { calls } = vi.mocked((rig.runtime.EMAIL as NonNullable<Env["EMAIL"]>).send).mock;
    expect(calls).toHaveLength(3);
    expect(sent(rig)).toBe(2);
  });

  it("is not sent again when the provider may have it", async () => {
    const rig = await paymentWithoutCde();
    refuses(new Error("connection reset"))(rig);
    for (let delivery = 0; delivery < 2; delivery += 1) expect(await deliver(rig, "issuance-dlq")).toBe("ack");
    expect(alerts(rig)).toHaveLength(1);
  });

  it("is given up when nobody is set to receive it", async () => {
    const rig = await paymentWithoutCde();
    rig.database.exec("DELETE FROM app_settings");
    expect(await deliver(rig, "issuance-dlq")).toBe("ack");
    expect(audited(rig)).toHaveLength(1);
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

/** The query and the message of docs/fiscal-claim-reconciliation.md, as they stand there. */
function supportStep() {
  const runbook = readFileSync("docs/fiscal-claim-reconciliation.md", "utf8");
  const section = runbook.split("\n## ").find((text) => text.startsWith("Sending a CDE that is still PENDING"))!;
  const example = "11111111-1111-4111-8111-111111111111";
  const query = section.match(/--command "([^"]+)"/)![1];
  return {
    check: (rig: Rig) => ({ ...rig.database.prepare(query.replace(example, rig.document().codigo_generacion)).get() }),
    message: JSON.parse(section.match(/```json\n([\s\S]*?)```/)![1].replace(`dte_${example}`, "doc_1")) as IssuanceMessage
  };
}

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
      messages: [{ id: "message_1", body, ack: () => calls.push("ack"), retry: (options?: QueueRetryOptions) => calls.push(options ? `retry in ${options.delaySeconds} s` : "retry") }],
      retryAll: (options?: QueueRetryOptions) => calls.push(options ? `retryAll in ${options.delaySeconds} s` : "retryAll")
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

/** The alerts that the provider took. */
const sent = (rig: Rig) =>
  storedRows(rig.database, "operational_alert_deliveries").filter(({ status }) => status === "SENT").length;

const updateSetting = (rig: Rig, recipients: string) =>
  rig.database.prepare("UPDATE app_settings SET value = ? WHERE key = 'alert_email'").run(recipients);

const alertLogs = () =>
  vi.mocked(console.error).mock.calls.filter(([entry]) => entry?.alert_kind === "issuance_dead_lettered").length;

async function fallos(rig: Rig): Promise<string[]> {
  const response = await worker.fetch(
    new Request("https://example.org/api/documents?attention=failures", { headers: { Authorization: "Bearer test-token" } }),
    rig.runtime
  );
  return ((await response.json()) as { documents: DteDocumentRecord[] }).documents.map(({ id }) => id);
}
