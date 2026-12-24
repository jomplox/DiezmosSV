import { afterEach, describe, expect, it, vi } from "vitest";
import { buildRig, STATEMENTS, type Caller, type Rig } from "./support/mhDispatchRig";
import { storedRows } from "./support/rows";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";

installWorkerFetchGlobals();

// A correction whose CDE could not be sent because MH's sign-in was down. MH never got it, so it
// must wait as any other CDE does and go out once, whatever fails or comes between.

const CORRECTIONS = ["CDE correction", "Wompi correction", "Wompi correction, no CDE yet"] as const satisfies readonly Caller[];
type Correction = (typeof CORRECTIONS)[number];

const signInIsDown = (rig: Rig) => { rig.mh.signIn = async () => new Response("unavailable", { status: 503 }); };

async function rigInOutage(caller: Correction): Promise<Rig> {
  const rig = await buildRig(caller);
  signInIsDown(rig);
  return rig;
}

/** The numbers of the statements an outage runs, and of those that matter here. */
async function statementsOf(caller: Correction): Promise<{ steps: number[]; created: number; mark: number; email: number }> {
  const rig = await rigInOutage(caller);
  await rig.run[caller]();
  const first = (text: string) => {
    const found = rig.d1.statements.findIndex(({ sql }) => sql.includes(text));
    expect(found, text).toBeGreaterThan(0);
    return found;
  };
  return {
    steps: rig.d1.statements.map((_, index) => index),
    created: caller === "Wompi correction, no CDE yet" ? first("INSERT INTO dte_documents") : -1,
    mark: first(STATEMENTS.markCorrectionDispatch),
    email: first("INSERT INTO email_deliveries")
  };
}

/** Matches the statement number `step` that reaches D1, and no other. */
const statement = (step: number) => {
  let seen = 0;
  return () => seen++ === step;
};

/** The queue delivers again until the message is acknowledged, then the scheduled job runs. */
async function settle(rig: Rig, caller: Correction, answer: unknown): Promise<void> {
  rig.recover();
  if (answer !== "ack") expect(await rig.run[caller]()).toBe("ack");
  await rig.run["scheduled job"]();
}

function expectSentOnce(rig: Rig, when: string): void {
  const { transmissions, document, emails } = rig.observe();
  expect({ when, transmissions, status: document.status, claim: document.claim })
    .toEqual({ when, transmissions: 1, status: "ACCEPTED", claim: null });
  expect(emails.filter((email) => email === "dteReceipt SENT"), when).toHaveLength(1);
  expect(emails.filter((email) => email === "dteReceiptTransitorio SENT").length, when).toBeLessThanOrEqual(1);
}

describe.each(CORRECTIONS)("a %s met by an outage of MH's sign-in", (caller) => {
  it("waits, and the scheduled job sends the same signed CDE once MH is back", async () => {
    const rig = await rigInOutage(caller);

    expect(await rig.run[caller]()).toBe("ack");
    expect(rig.observe()).toMatchObject({
      transmissions: 0,
      document: { status: "SIGNED", claim: null, deferred: true },
      emails: ["dteReceiptTransitorio SENT"]
    });
    expect(storedRows(rig.database, "fiscal_corrections")).toMatchObject([{
      failure_message: "El CDE corregido no se pudo enviar a Hacienda. Quedó «En trámite» y el sistema lo enviará automáticamente."
    }]);
    const { signed_jws: signed, codigo_generacion: codigoGeneracion } = rig.document();

    // Delivered again, and MH still down: nothing changes and the donor hears nothing new.
    expect(await rig.run[caller]()).toBe("ack");
    await rig.run["scheduled job"]();
    expect(rig.observe()).toMatchObject({ transmissions: 0, emails: ["dteReceiptTransitorio SENT"] });

    rig.recover();
    await rig.run["scheduled job"]();
    expect(rig.observe()).toMatchObject({
      document: { status: "ACCEPTED", claim: null, finalized: true },
      emails: ["dteReceiptTransitorio SENT", "dteReceipt SENT"]
    });
    expect(rig.transmitted).toMatchObject([{ documento: signed, codigoGeneracion }]);
  });

  it("is alerted as an outage after an hour, and never as a CDE without a result", async () => {
    const rig = await rigInOutage(caller);
    await rig.run[caller]();
    const alertsAfter = async (minutes: number) => {
      rig.change({ transmission_deferred_at: new Date(Date.now() - minutes * 60_000).toISOString() });
      await rig.run["scheduled job"]();
      return rig.observe().logs.filter((entry: string) => entry.startsWith("alert "));
    };
    expect(await alertsAfter(59)).toEqual([]);
    expect(await alertsAfter(61)).toEqual(["alert mh_unavailable"]);
  });

  it("is sent once whichever statement after the mark D1 fails", async () => {
    const { steps, mark } = await statementsOf(caller);
    for (const step of steps.slice(mark + 1)) {
      const rig = await rigInOutage(caller);
      rig.d1.failOn(statement(step));
      await settle(rig, caller, await rig.run[caller]());
      expectSentOnce(rig, `D1 fails statement ${step}`);
    }
  }, 30_000);

  it("is sent once when D1 stores the deferral and reports a failure", async () => {
    const rig = await rigInOutage(caller);
    const batch = rig.runtime.DB.batch.bind(rig.runtime.DB);
    let lost = false;
    rig.runtime.DB.batch = async (statements) => {
      const results = await batch(statements);
      if (!lost && storedRows(rig.database, "dte_documents")[0]?.transmission_deferred_at) {
        lost = true;
        throw new Error("D1_ERROR: Network connection lost.");
      }
      return results as never;
    };
    const answer = await rig.run[caller]();
    expect(lost).toBe(true);
    expect(rig.observe().emails).toEqual(["dteReceiptTransitorio SENT"]);
    await settle(rig, caller, answer);
    expectSentOnce(rig, "the deferral's answer is lost");
  });

  describe.each([["MH is back", true], ["MH is still down", false]])("when %s", (_name, back) => {
    it.each([caller, "scheduled job", "operator retry"] as const)("is sent once when the %s runs before any statement once there is a CDE", async (other) => {
      const { steps, created, email } = await statementsOf(caller);
      for (const step of steps.slice(created + 1, email + 1)) {
        const rig = await rigInOutage(caller);
        rig.d1.pauseBefore(statement(step), async () => {
          if (back) rig.recover();
          await rig.run[other]();
        });
        await settle(rig, caller, await rig.run[caller]());
        expectSentOnce(rig, `${other} before statement ${step}`);
      }
    }, 30_000);
  });

  it("is sent once when it is delivered again at the deferral and MH is slow to answer", async () => {
    const { mark, email } = await statementsOf(caller);
    for (let step = mark + 1; step <= email; step += 1) {
      const rig = await rigInOutage(caller);
      let again: Promise<unknown> = Promise.resolve();
      let answerOfMh = () => {};
      rig.d1.pauseBefore(statement(step), async () => {
        rig.recover();
        const answered = rig.mh.reception;
        const received = new Promise<void>((resolve) => {
          rig.mh.reception = async () => {
            resolve();
            await new Promise<void>((release) => { answerOfMh = release; });
            return answered();
          };
        });
        again = rig.run[caller]();
        await Promise.race([again, received]);
        rig.mh.reception = answered;
      });
      const answer = await rig.run[caller]();
      await rig.run["scheduled job"]();
      answerOfMh();
      await again;
      await settle(rig, caller, answer);
      expectSentOnce(rig, `delivered again before statement ${step}`);
    }
  }, 30_000);

  it("is not deferred when the correction no longer holds its mark", async () => {
    const rig = await rigInOutage(caller);
    rig.d1.pauseBefore(STATEMENTS.defer, () => {
      rig.database.exec("UPDATE fiscal_corrections SET mh_dispatch_started_at = NULL");
    });
    expect(await rig.run[caller]()).toBe("ack");
    expect(rig.observe()).toMatchObject({
      transmissions: 0, document: { deferred: false }, correction: { failure: "FISCAL_CORRECTION_FAILED" }, emails: []
    });
  });

  // One order to a test, far from the time limit: a test that reaches it goes on running, and what it
  // sends would be counted in the test after it.
  it.each(Array.from({ length: 40 }, (_, index) => index + 1))("is sent at most once in any order of statements (seed %i)", async (seed) => {
    const random = randomFrom(seed);
    const rig = await buildRig(caller);
    const recovered = rig.mh.signIn;
    rig.mh.signIn = async () => (random() < 0.5 ? new Response("unavailable", { status: 503 }) : recovered());
    rig.d1.pauseBefore(() => true, async () => {
      for (let turns = Math.floor(random() * 6); turns > 0; turns -= 1) await new Promise(setImmediate);
    }, { times: Infinity });
    await Promise.all([rig.run[caller](), rig.run[caller](), rig.run["scheduled job"](), rig.run["scheduled job"]()]);

    const { transmissions, document, correction } = rig.observe();
    expect(transmissions).toBeLessThanOrEqual(1);
    // The second delivery can end the correction at two points where it cannot tell what the first
    // one is doing: it finds the mark, or the CDE just created. The claim stays, so a person is told.
    if (["MH_DISPATCH_UNCERTAIN", "FISCAL_CORRECTION_EXISTING_DOCUMENT_MISMATCH"].includes(correction?.failure)) {
      expect(document.status === "ACCEPTED" || document.claim !== null).toBe(true);
      return;
    }
    rig.recover();
    await rig.run[caller]();
    await rig.run["scheduled job"]();
    expectSentOnce(rig, `seed ${seed}`);
  }, 30_000);
});

describe.each(CORRECTIONS)("a %s deferred on 31 December and sent in January", (caller) => {
  afterEach(() => vi.useRealTimers());

  it.each<[string, (rig: Rig) => void]>([
    ["the deferral is stored", () => undefined],
    ["the deferral is not stored and the message comes back in January", (rig) => rig.d1.failOn(STATEMENTS.defer)]
  ])("keeps its number and date, and takes none of the new year, when %s", async (_name, arrange) => {
    // 31 December, 23:50 in El Salvador.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-01T05:50:00.000Z") });
    const rig = await rigInOutage(caller);
    arrange(rig);
    const answer = await rig.run[caller]();
    const numbered = () => {
      const { codigo_generacion, numero_control, plain_json, signed_jws } = rig.document();
      return { codigo_generacion, numero_control, plain_json, signed_jws };
    };
    const december = numbered();
    const counters = storedRows(rig.database, "document_sequences");
    expect(JSON.parse(december.plain_json).identificacion).toMatchObject({
      fecEmi: "2026-12-31", numeroControl: december.numero_control
    });
    expect(counters).toMatchObject([{ control_prefix: "M001P004" }]);

    // 1 January, 00:05.
    vi.setSystemTime(new Date("2027-01-01T06:05:00.000Z"));
    await settle(rig, caller, answer);
    expectSentOnce(rig, "in January");
    expect(numbered()).toEqual(december);
    expect(rig.transmitted).toMatchObject([
      { documento: december.signed_jws, codigoGeneracion: december.codigo_generacion }
    ]);
    expect(storedRows(rig.database, "document_sequences")).toEqual(counters);
  });
});

/** mulberry32: the same sequence for the same seed, so that a failure can be run again. */
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}
