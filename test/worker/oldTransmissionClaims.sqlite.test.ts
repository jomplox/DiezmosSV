import { afterEach, describe, expect, it, vi } from "vitest";
import { formatElSalvadorDateTime } from "../../src/shared/legalWindows";
import worker from "../../src/worker/index";
import type { DteDocumentRecord, Env } from "../../src/worker/types";
import { makeIntent } from "./fixtures";
import { awaited } from "./support/awaited";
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

describe("the alert says only what is known of the claim", () => {
  it("nothing was sent: a Wompi correction whose mark could not be stored", async () => {
    await expectUnsentAlert(await stuckRig("Wompi correction", (rig) => rig.d1.failOn(STATEMENTS.markCorrectionDispatch)));
  });

  it("nothing was sent: a CDE correction that still waits in the queue", async () => {
    const rig = await buildRig("CDE correction");
    insertRow(rig.database, "app_settings", { key: "alert_email", value: OWNER });
    await expectUnsentAlert(rig);
  });

  it.each(["CDE correction", "Wompi correction"] as const)("a %s was sent: it dates the dispatch, not the claim", async (caller) => {
    const rig = await stuckRig(caller, connectionDrops);
    const [{ mh_dispatch_started_at: sentAt }] = storedRows(rig.database, "fiscal_corrections");
    age(rig, 3 * DAY);
    await tick(rig);
    expect(alerts(rig)[0].subject).toMatch(/^CDE sin resultado de Hacienda: /);
    expect(alertText(rig)).toContain(`se empezó a enviar a Hacienda el ${formatElSalvadorDateTime(sentAt)}`);
  });

  async function expectUnsentAlert(rig: Rig) {
    expect(rig.document().fiscal_operation_claim_id).toBeTruthy();
    age(rig, HOUR + 1);
    await tick(rig);
    expect(rig.transmitted).toEqual([]);
    expect(alerts(rig)).toEqual([{ to: OWNER, subject: `Corrección de CDE sin enviar a Hacienda: ${rig.document().numero_control}` }]);
    expect(alertText(rig)).toContain("todavía no se ha enviado a Hacienda");
    expect(alertText(rig)).not.toMatch(/se empezó a enviar|pudo haberlo recibido/);
  }
});

describe("an accepted CDE whose invalidation is left without a result", () => {
  it.each<[string, (rig: Rig) => void]>([
    ["the connection drops after it is sent", connectionDrops],
    ["MH's verdict cannot be stored", (rig) => rig.d1.failOn(/UPDATE dte_events\s+SET status = \?, sello_recibido = \?/)]
  ])("is named to a person when %s", async (_why, arrange) => {
    const rig = await invalidationRig(arrange);
    const { fiscal_operation_claim_id: claim, fiscal_operation_claimed_at: claimedAt, numero_control } = rig.document();
    const sent = rig.transmitted.length;
    expect(rig.document()).toMatchObject({ status: "ACCEPTED", fiscal_operation_kind: "INVALIDATION", fiscal_operation_event_id: expect.any(String) });
    expect(claimedAt).toBeTruthy();

    age(rig, HOUR - 1);
    await tick(rig);
    expect(alerts(rig)).toEqual([]);
    expect(await fallos(rig)).toEqual([]);

    age(rig, HOUR + 1);
    await tick(rig);
    expect(alerts(rig)).toEqual([{ to: OWNER, subject: `Invalidación de CDE sin resultado de Hacienda: ${numero_control}` }]);
    expect(alertText(rig)).toContain("Hacienda pudo haberla recibido");
    expect(await fallos(rig)).toEqual(["doc_1"]);
    expect(rig.document()).toMatchObject({ status: "ACCEPTED", fiscal_operation_claim_id: claim });
    expect(rig.transmitted).toHaveLength(sent);
  });

  it("is said not to be sent when its event was never stored", async () => {
    const rig = await invalidationRig((stuck) => {
      stuck.d1.failOn("INSERT INTO dte_events");
      stuck.d1.failOn(STATEMENTS.release);
    });
    expect(rig.document()).toMatchObject({ fiscal_operation_kind: "INVALIDATION", fiscal_operation_event_id: null });
    expect(rig.transmitted).toHaveLength(1);
    age(rig, HOUR + 1);
    await tick(rig);
    expect(alerts(rig)).toEqual([{ to: OWNER, subject: `Invalidación de CDE sin enviar a Hacienda: ${rig.document().numero_control}` }]);
    expect(alertText(rig)).not.toMatch(/se empezó a enviar|pudo haberla recibido/);
  });
});

describe("the alert comes last in the scheduled job", () => {
  // Each runs the job until it can go no further.
  it.each<[string, (rig: Rig) => Promise<unknown>]>([
    ["never gets an answer from the mail provider", (rig) => awaited("the job asks the provider to send the claim alert", new Promise<void>((asked) => {
      mailProvider(rig).mockImplementation((message) => {
        if (!isClaimAlert(message as { subject: string })) return Promise.resolve({ messageId: "provider-message" });
        asked();
        return new Promise(() => undefined);
      });
      void tick(rig);
    }))],
    ["cannot read the claims", (rig) => {
      rig.d1.failOn("fiscal_operation_claimed_at < ?");
      return awaited("the job ends", tick(rig));
    }]
  ])("so one that %s stops no other work", async (_name, run) => {
    const rig = await stuckRig("operator retry", connectionDrops);
    age(rig, HOUR + 1);
    insertRow(rig.database, "donation_intents", makeIntent({ id: "intent_expiring", expires_at: "2020-01-01T00:00:00.000Z" }));
    // The certificate check is the job's last other piece of work, and says so by e-mail.
    rig.runtime.MH_CERT_XML = String(rig.runtime.MH_CERT_XML).replace("<activo>", `<validity><notAfter>${new Date(Date.now() + 5 * DAY * 60_000).toISOString()}</notAfter></validity><activo>`);

    await run(rig);
    expect(storedRows(rig.database, "donation_intents")).toMatchObject([{ status: "EXPIRED" }]);
    expect(storedRows(rig.database, "audit_logs").map(({ action }) => action)).toContain("ALERT_SENT:CERT_EXPIRING");
  });
});

describe("more old claims than one run can name", () => {
  afterEach(() => vi.useRealTimers());

  const PER_RUN = 100;
  const MANY = PER_RUN + 1;

  /**
   * One more than a run can name, five days old or less. The 50 minutes between them keep every claim
   * from completing one more day between two runs 15 minutes apart, which would name it again.
   */
  async function manyStuckRig(): Promise<Rig> {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-01T12:00:00.000Z") });
    const rig = await stuckRig("operator retry", connectionDrops);
    age(rig, 5 * DAY);
    const first = rig.document();
    for (let number = 2; number <= MANY; number += 1) {
      insertRow(rig.database, "dte_documents", {
        ...first,
        id: `doc_${number}`,
        codigo_generacion: `CODE-${number}`,
        numero_control: `CONTROL-${number}`,
        fiscal_operation_claim_id: `fiscal_${number}`,
        fiscal_operation_claimed_at: new Date(Date.now() - (5 * DAY - number * 50) * 60_000).toISOString()
      });
    }
    return rig;
  }

  it("gives each its turn when the provider takes none of the alerts", async () => {
    const rig = await manyStuckRig();
    mailProvider(rig).mockRejectedValue(new Error("connection reset"));
    for (let run = 1; run <= 2; run += 1) {
      await tick(rig);
      vi.advanceTimersByTime(15 * 60_000);
    }
    expect(new Set(alerts(rig).map(({ subject }) => subject)).size).toBe(MANY);
  });

  it("gives each its turn, the newest included, every day", async () => {
    const rig = await manyStuckRig();
    for (let day = 1; day <= 2; day += 1) {
      await tick(rig);
      expect(alerts(rig)).toHaveLength((day - 1) * MANY + PER_RUN);
      vi.advanceTimersByTime(15 * 60_000);
      await tick(rig);
      vi.advanceTimersByTime(15 * 60_000);
      const times = new Map<string, number>();
      for (const { subject } of alerts(rig)) times.set(subject, (times.get(subject) ?? 0) + 1);
      expect([...times.values()]).toEqual(Array(MANY).fill(day));
      vi.advanceTimersByTime(23.5 * 60 * 60_000);
    }
    // It waits for nothing: it sends 202 e-mails, which takes a loaded machine seconds.
  }, 30_000);

  it("finds them through the claims index", async () => {
    const rig = await stuckRig("operator retry", connectionDrops);
    await tick(rig);
    const { sql, args } = rig.d1.statements.find((statement) => statement.sql.includes("fiscal_operation_claimed_at < ?"))!;
    const plan = rig.database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args as never[]).map(({ detail }) => String(detail));
    expect(plan).toContainEqual(expect.stringMatching(/^SEARCH dte_documents USING INDEX idx_dte_documents_fiscal_claims\b/));
    expect(plan).toContainEqual(expect.stringMatching(/^SEARCH audit_logs USING COVERING INDEX idx_audit_logs_action_entity\b/));
    expect(plan.filter((step) => step.startsWith("SCAN"))).toEqual([]);
  });
});

it.each<[string, Partial<DteDocumentRecord>]>([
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

/** An accepted CDE that an operator invalidates while `arrange` holds. */
async function invalidationRig(arrange: (rig: Rig) => void): Promise<Rig> {
  const rig = await stuckRig("queue, panel CDE", () => undefined);
  expect(rig.document()).toMatchObject({ status: "ACCEPTED", post_accept_finalized_at: expect.any(String) });
  arrange(rig);
  await rig.invalidate();
  rig.recover();
  return rig;
}

const age = (rig: Rig, minutes: number) =>
  rig.change({ fiscal_operation_claimed_at: new Date(Date.now() - minutes * 60_000).toISOString() });

const tick = (rig: Rig) => rig.run["scheduled job"]();

const mailProvider = (rig: Rig) => vi.mocked((rig.runtime.EMAIL as NonNullable<Env["EMAIL"]>).send);

const isClaimAlert = ({ subject }: { subject: string }) => /^(CDE sin resultado|Corrección de CDE sin enviar|Invalidación de CDE sin)/.test(subject);

const mailed = (rig: Rig) =>
  mailProvider(rig).mock.calls
    .map(([message]) => message as unknown as { to: string; subject: string; text: string })
    .filter(isClaimAlert);

const alerts = (rig: Rig) => mailed(rig).map(({ to, subject }) => ({ to, subject }));
const alertText = (rig: Rig) => mailed(rig)[0].text;

async function fallos(rig: Rig): Promise<string[]> {
  const response = await worker.fetch(
    new Request("https://example.org/api/documents?attention=failures", { headers: { Authorization: "Bearer test-token" } }),
    rig.runtime
  );
  return ((await response.json()) as { documents: DteDocumentRecord[] }).documents.map(({ id }) => id);
}
