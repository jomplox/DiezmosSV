import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonRequestOptions } from "../../src/client/adminRequest";
import { createAnnualRuns, type AnnualRunContext, type AnnualRunView, type AnnualView } from "../../src/client/annualRun";

type LaneName = "salvadoran" | "unitedStates";

interface Call {
  path: string;
  options: JsonRequestOptions;
  answer(value: unknown): Promise<void>;
  fail(message: string): Promise<void>;
}

const salvadoranDonor = (name: string, extra = {}) => ({
  groupKey: `${name}@example.org`,
  donorName: name,
  donorEmail: `${name}@example.org`,
  previousEmails: [],
  hasEmail: true,
  count: 1,
  totalLabel: "$1.00",
  hasTestEnvironment: false,
  dossierTooLarge: false,
  ...extra
});

const unitedStatesDonor = (name: string, extra = {}) => ({
  donorKey: `${name}@example.org`,
  donorName: name,
  donorEmail: `${name}@example.org`,
  hasEmail: true,
  count: 1,
  grossTotalLabel: "$1.00",
  refundedTotalLabel: "$0.00",
  netTotalLabel: "$1.00",
  ...extra
});

const donorOf = { salvadoran: salvadoranDonor, unitedStates: unitedStatesDonor };

const LANES = [
  { lane: "salvadoran", other: "unitedStates", path: "/api/certificates/annual", busy: "certificates" },
  { lane: "unitedStates", other: "salvadoran", path: "/api/statements/stripe/annual", busy: "stripe-statements" }
] as const;

const settle = async () => {
  await vi.advanceTimersByTimeAsync(0);
};

// The admin client around the runs: requests wait until the test answers them, and runAction
// applies and reports only while the action is still current, as App's does.
function openRuns() {
  const calls: Call[] = [];
  const questions: string[] = [];
  const notices: string[] = [];
  // The notices that stay until the operator dismisses them, which are also in `notices`.
  const staying: string[] = [];
  const errors: string[] = [];
  const actions: string[] = [];
  let onQuestion = () => true;
  let view: AnnualView | null = null;
  const runs = createAnnualRuns((next) => {
    view = next;
  });
  const context: AnnualRunContext = {
    request: <T>(path: string, options: JsonRequestOptions = {}) =>
      new Promise<T>((resolve, reject) => {
        calls.push({
          path,
          options,
          answer: (value) => (resolve(value as T), settle()),
          fail: (message) => (reject(new Error(message)), settle())
        });
      }),
    async runAction(name, action, isCurrent) {
      actions.push(name);
      try {
        await action({ commit: (operation) => isCurrent() && (operation(), true) });
      } catch (error) {
        if (isCurrent()) errors.push((error as Error).message);
      }
    },
    confirm(question) {
      questions.push(question);
      return onQuestion();
    },
    notify: (text) => void notices.push(text),
    notifyFailure: (text) => void (notices.push(text), staying.push(text))
  };
  const lanes = runs.in(context);
  const run = (lane: LaneName) => ({
    ...lanes[lane],
    // The panels hand back a donor of their own lane.
    sendDonor: (donor: unknown) => lanes[lane].sendDonor(donor as never)
  });

  return {
    ...runs,
    run,
    calls,
    questions,
    notices,
    staying,
    errors,
    actions,
    answerQuestionsWith: (answer: () => boolean) => {
      onQuestion = answer;
    },
    shown: (lane: LaneName) => (view ?? runs.view())[lane] as AnnualRunView<{ donors: Array<{ donorName: string }>; hasMore: boolean }>,
    names: (lane: LaneName) => (view ?? runs.view())[lane].preview?.donors.map((donor) => donor.donorName) ?? null,
    async show(lane: LaneName, names: string[], nextCursor: string | null = null) {
      const landing = lanes[lane].reload();
      await calls.at(-1)!.answer(page(lane, names, nextCursor));
      expect((await landing)()).toBeNull();
    }
  };
}

function page(lane: LaneName, names: string[], nextCursor: string | null = null, year = 2026) {
  return { year, donors: names.map((name) => donorOf[lane](name)), hasMore: nextCursor !== null, nextCursor };
}

function sent(extra = {}) {
  return { year: 2026, sent: 1, skipped: 0, failed: 0, review: 0, hasMore: false, nextCursor: null, ...extra };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-08-08T12:00:00.000Z") });
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each(LANES)("annual run, $lane lane", ({ lane, other, path, busy }) => {
  describe("preview and paging", () => {
    it("asks for the first page of this year and shows it", async () => {
      const app = openRuns();
      await app.show(lane, ["ana"]);
      expect(app.calls.map((call) => [call.path, call.options.headers])).toEqual([[`${path}?year=2026`, undefined]]);
      expect(app.shown(lane)).toMatchObject({ year: "2026", search: "", bulkTraversalStarted: false, bulkHasMore: false });
      expect(app.names(lane)).toEqual(["ana"]);
      expect(app.names(other)).toBeNull();
    });

    it("adds the next page and sends the donor key in a header, never in the URL", async () => {
      const app = openRuns();
      app.run(lane).changeSearch("  ana & eva ");
      await vi.advanceTimersByTimeAsync(300);
      await app.show(lane, ["ana"], "José+uno@example.org");
      void app.run(lane).loadMore();
      const next = app.calls.at(-1)!;
      expect(next.path).toBe(`${path}?year=2026&q=ana%20%26%20eva`);
      expect(next.options.headers).toEqual({ "X-Preview-After": "Jos%C3%A9%2Buno%40example.org" });
      expect(app.actions).toEqual([`${busy}-preview-more`]);
      await next.answer(page(lane, ["eva"]));
      expect(app.names(lane)).toEqual(["ana", "eva"]);
      await app.run(lane).loadMore();
      expect(app.calls).toHaveLength(2);
    });

    it("asks for one next page at a time and drops it when the year changes", async () => {
      const app = openRuns();
      await app.show(lane, ["ana"], "cursor");
      void app.run(lane).loadMore();
      void app.run(lane).loadMore();
      expect(app.calls).toHaveLength(2);
      app.run(lane).changeYear("2025");
      await app.calls[1].answer(page(lane, ["late"]));
      expect(app.names(lane)).toBeNull();
      expect(app.shown(lane).year).toBe("2025");
    });

    it("reports a failed page only while it is still wanted", async () => {
      const app = openRuns();
      await app.show(lane, ["ana"], "cursor");
      void app.run(lane).loadMore();
      await app.calls.at(-1)!.fail("current");
      void app.run(lane).loadMore();
      app.run(lane).changeSearch("eva");
      await app.calls.at(-1)!.fail("stale");
      expect(app.errors).toEqual(["current"]);
    });

    it("keeps the rows but cannot page after a reload fails, until one succeeds", async () => {
      const app = openRuns();
      await app.show(lane, ["ana"], "cursor");
      const landing = app.run(lane).reload();
      await app.calls.at(-1)!.fail("offline");
      expect((await landing)()).toEqual({ reason: new Error("offline") });
      expect(app.shown(lane).preview).toMatchObject({ hasMore: true });
      await app.run(lane).loadMore();
      expect(app.calls).toHaveLength(2);
      await app.show(lane, ["ana"], "cursor");
      void app.run(lane).loadMore();
      expect(app.calls).toHaveLength(4);
    });

    it("lands only the newest reload once rows are on screen, whichever answers last", async () => {
      const app = openRuns();
      await app.show(lane, ["first"]);
      const older = app.run(lane).reload();
      const newer = app.run(lane).reload();
      await app.calls[2].answer(page(lane, ["newer"]));
      await app.calls[1].fail("stale");
      expect((await newer)()).toBeNull();
      expect((await older)()).toBeNull();
      expect(app.names(lane)).toEqual(["newer"]);
    });

    it("drops a reload answered once the search or the year has changed", async () => {
      const app = openRuns();
      const changes = [() => app.run(lane).changeSearch("eva"), () => app.run(lane).changeYear("2025")];
      for (const change of changes) {
        app.reset();
        await app.show(lane, ["ana"]);
        const landing = app.run(lane).reload();
        change();
        await app.calls.at(-1)!.answer(page(lane, ["late"]));
        expect((await landing)()).toBeNull();
        expect(app.names(lane)).toBeNull();
      }
    });

    it("lets a second reload of an empty panel land after the first", async () => {
      const app = openRuns();
      const first = app.run(lane).reload();
      const second = app.run(lane).reload();
      await app.calls[0].answer(page(lane, ["first"]));
      await app.calls[1].answer(page(lane, ["second"]));
      (await first)();
      (await second)();
      expect(app.names(lane)).toEqual(["second"]);
    });
  });

  describe("search", () => {
    it("clears the rows at once, waits for the pause, then asks for a reload", async () => {
      const app = openRuns();
      await app.show(lane, ["ana"]);
      const before = app.view().settled;
      app.run(lane).changeSearch("ev");
      await vi.advanceTimersByTimeAsync(200);
      app.run(lane).changeSearch("eva ");
      expect(app.shown(lane)).toMatchObject({ search: "eva ", preview: null });
      expect((await app.run(lane).reload())()).toBeNull();
      expect(app.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(299);
      expect(app.view().settled).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(app.view().settled).not.toBe(before);
      await app.show(lane, ["eva"]);
      expect(app.calls.at(-1)!.path).toBe(`${path}?year=2026&q=eva`);
    });

    it("asks for a reload even when the text returns to what it was", async () => {
      const app = openRuns();
      const before = app.view().settled;
      app.run(lane).changeSearch("x");
      app.run(lane).changeSearch("");
      await vi.advanceTimersByTimeAsync(300);
      expect(app.view().settled).not.toBe(before);
    });

    it("gives a year change and the same search settling after it one reload key", async () => {
      const app = openRuns();
      const before = app.reloadKey();
      app.run(lane).changeSearch("x");
      app.run(lane).changeSearch("");
      app.run(lane).changeYear("2025");
      const key = app.reloadKey();
      expect(key).not.toBe(before);
      await vi.advanceTimersByTimeAsync(300);
      expect(app.reloadKey()).toBe(key);
    });

    it("leaves the batches where they were", async () => {
      const app = openRuns();
      void app.run(lane).sendBatch();
      await app.calls[0].answer(sent({ hasMore: true, nextCursor: "after-ten" }));
      app.run(lane).changeSearch("eva");
      void app.run(lane).sendBatch();
      expect(app.calls[1].options.body).toEqual({ after: "after-ten" });
    });
  });

  describe("batches", () => {
    it("walks the year batch by batch, stops at the end and starts over on request", async () => {
      const app = openRuns();
      void app.run(lane).sendBatch();
      expect(app.actions).toEqual([`${busy}-send`]);
      expect(app.calls[0]).toMatchObject({ path: `${path}/send?year=2026`, options: { method: "POST", body: {} } });
      await app.calls[0].answer(sent({ hasMore: true, nextCursor: "after-ten" }));
      expect(app.shown(lane)).toMatchObject({ bulkTraversalStarted: true, bulkHasMore: true });
      void app.run(lane).sendBatch();
      expect(app.calls[1].options.body).toEqual({ after: "after-ten" });
      await app.calls[1].answer(sent());
      expect(app.shown(lane)).toMatchObject({ bulkTraversalStarted: true, bulkHasMore: false });
      await app.run(lane).sendBatch();
      expect(app.calls).toHaveLength(2);
      app.run(lane).restartBatches();
      expect(app.shown(lane)).toMatchObject({ bulkTraversalStarted: false, bulkHasMore: false });
      void app.run(lane).sendBatch();
      expect(app.calls[2].options.body).toEqual({});
    });

    it("forgets a batch whose year was changed while it was sending", async () => {
      const app = openRuns();
      void app.run(lane).sendBatch();
      app.run(lane).changeYear("2025");
      await app.calls[0].answer(sent({ hasMore: true, nextCursor: "old-year" }));
      expect(app.notices).toEqual([]);
      expect(app.shown(lane).bulkTraversalStarted).toBe(false);
      void app.run(lane).sendBatch();
      expect(app.calls[1]).toMatchObject({ path: `${path}/send?year=2025`, options: { body: {} } });
      app.run(lane).changeYear("2024");
      await app.calls[1].fail("stale");
      expect(app.errors).toEqual([]);
    });
  });

  describe("the claim on a send", () => {
    it.each(["batch", "donor"])("asks and sends once when a second click comes during the %s question", async (kind) => {
      const app = openRuns();
      await app.show(lane, ["ana"]);
      const click = () => (kind === "batch" ? app.run(lane).sendBatch() : app.run(lane).sendDonor(donorOf[lane]("ana")));
      app.answerQuestionsWith(() => {
        if (app.questions.length === 1) void click();
        return true;
      });
      void click();
      void click();
      expect(app.questions).toHaveLength(1);
      expect(app.calls.filter((call) => call.options.method === "POST")).toHaveLength(1);
    });

    it("sends nothing and frees both lanes when the operator says no", async () => {
      const app = openRuns();
      await app.show(lane, ["ana"]);
      app.answerQuestionsWith(() => false);
      await app.run(lane).sendBatch();
      await app.run(lane).sendDonor(donorOf[lane]("ana"));
      expect(app.calls).toHaveLength(1);
      expect(app.actions).toEqual([]);
      app.answerQuestionsWith(() => true);
      void app.run(other).sendBatch();
      expect(app.calls).toHaveLength(2);
    });

    it("holds through the reload after a single send, in both lanes", async () => {
      const app = openRuns();
      await app.show(other, ["olga"], "other-cursor");
      await app.show(lane, ["ana", "eva"], "cursor");
      const ended = app.run(lane).sendDonor(donorOf[lane]("ana"));
      expect(app.calls.at(-1)).toMatchObject({ path: `${path}/send?year=2026`, options: { method: "POST", body: { donor: "ana@example.org" } } });
      expect(app.actions).toEqual([`${busy}-send-ana@example.org`]);
      await app.calls.at(-1)!.answer(sent());
      const reload = app.calls.at(-1)!;
      expect(reload.path).toBe(`${path}?year=2026`);

      const before = app.calls.length;
      await app.run(lane).sendDonor(donorOf[lane]("eva"));
      await app.run(lane).sendBatch();
      await app.run(other).sendDonor(donorOf[other]("olga"));
      await app.run(other).sendBatch();
      await app.run(other).loadMore();
      expect((await app.run(lane).reload())()).toBeNull();
      expect(app.calls).toHaveLength(before);
      expect(app.questions).toHaveLength(1);

      await reload.answer(page(lane, ["ana again"]));
      await ended;
      expect(app.names(lane)).toEqual(["ana again"]);
      void app.run(other).sendBatch();
      expect(app.calls).toHaveLength(before + 1);
    });

    it("is freed when the send fails", async () => {
      const app = openRuns();
      void app.run(lane).sendBatch();
      await app.calls[0].fail("refused");
      expect(app.errors).toHaveLength(1);
      void app.run(lane).sendBatch();
      expect(app.calls).toHaveLength(2);
    });

    it("does not stop the other lane from reloading", async () => {
      const app = openRuns();
      await app.show(other, ["olga"]);
      void app.run(lane).sendBatch();
      await app.show(other, ["olga again"]);
      expect(app.names(other)).toEqual(["olga again"]);
    });

    it("lets this lane reload while it sends only when it has no rows to disturb", async () => {
      const app = openRuns();
      await app.show(lane, ["ana"]);
      void app.run(lane).sendBatch();
      expect((await app.run(lane).reload())()).toBeNull();
      expect(app.calls).toHaveLength(2);
      app.run(lane).changeYear("2025");
      void app.run(lane).reload();
      expect(app.calls.at(-1)!.path).toBe(`${path}?year=2025`);
    });
  });

  // The year on screen is again the one each answer was asked for, but not the same visit to it.
  describe("a year left and opened again", () => {
    async function leaveAndReturn(app: ReturnType<typeof openRuns>) {
      app.run(lane).changeYear("2025");
      app.run(lane).changeYear("2026");
      await app.show(lane, ["fresh"], "cursor");
    }

    it("drops the page asked for before", async () => {
      const app = openRuns();
      await app.show(lane, ["ana"], "cursor");
      void app.run(lane).loadMore();
      const held = app.calls.at(-1)!;
      // The panel is empty after a year change, so it reloads even while the page is in flight.
      await leaveAndReturn(app);
      await held.answer(page(lane, ["late"], "later-cursor"));
      expect(app.names(lane)).toEqual(["fresh"]);
    });

    it("drops the reload asked for before, and its failure", async () => {
      const app = openRuns();
      for (const end of [(call: Call) => call.answer(page(lane, ["late"])), (call: Call) => call.fail("late")]) {
        app.reset();
        await app.show(lane, ["ana"], "cursor");
        const landing = app.run(lane).reload();
        const held = app.calls.at(-1)!;
        await leaveAndReturn(app);
        await end(held);
        expect((await landing)()).toBeNull();
        expect(app.names(lane)).toEqual(["fresh"]);
      }
    });

    it("says and reloads nothing for the single send made before", async () => {
      const app = openRuns();
      await app.show(lane, ["ana"], "cursor");
      void app.run(lane).sendDonor(donorOf[lane]("ana"));
      const held = app.calls.at(-1)!;
      await leaveAndReturn(app);
      const asked = app.calls.length;
      await held.answer(sent());
      expect(app.notices).toEqual([]);
      expect(app.calls).toHaveLength(asked);
      expect(app.names(lane)).toEqual(["fresh"]);
    });

    it("does not take up the batch sent before", async () => {
      const app = openRuns();
      void app.run(lane).sendBatch();
      const held = app.calls.at(-1)!;
      await leaveAndReturn(app);
      await held.answer(sent({ hasMore: true, nextCursor: "after-ten" }));
      expect(app.notices).toEqual([]);
      expect(app.shown(lane)).toMatchObject({ bulkTraversalStarted: false, bulkHasMore: false });
      void app.run(lane).sendBatch();
      expect(app.calls.at(-1)!.options.body).toEqual({});
    });
  });

  it("reloads from the first page after a single send, however far the preview was paged", async () => {
    const app = openRuns();
    await app.show(lane, ["ana"], "cursor");
    void app.run(lane).loadMore();
    await app.calls.at(-1)!.answer(page(lane, ["eva"], "later-cursor"));
    const ended = app.run(lane).sendDonor(donorOf[lane]("eva"));
    await app.calls.at(-1)!.answer(sent());
    const reload = app.calls.at(-1)!;
    expect(reload.path).toBe(`${path}?year=2026`);
    expect(reload.options.headers).toBeUndefined();
    await reload.answer(page(lane, ["ana"], "cursor"));
    await ended;
    expect(app.names(lane)).toEqual(["ana"]);
  });

  describe("a single send overtaken by the operator", () => {
    it("says nothing and reloads nothing when the year changed before the answer", async () => {
      const app = openRuns();
      await app.show(lane, ["ana"]);
      void app.run(lane).sendDonor(donorOf[lane]("ana"));
      app.run(lane).changeYear("2025");
      await app.calls[1].answer(sent());
      expect(app.notices).toEqual([]);
      expect(app.calls).toHaveLength(2);
    });

    it("drops the reload after the send, and its failure, once the search changed", async () => {
      const app = openRuns();
      for (const end of [(call: Call) => call.answer(page(lane, ["late"])), (call: Call) => call.fail("late")]) {
        app.reset();
        await app.show(lane, ["ana"]);
        void app.run(lane).sendDonor(donorOf[lane]("ana"));
        await app.calls.at(-1)!.answer(sent());
        const reload = app.calls.at(-1)!;
        app.run(lane).changeSearch("eva");
        await end(reload);
        expect(app.names(lane)).toBeNull();
        expect(app.errors).toEqual([]);
      }
    });
  });

  it("forgets everything on a change of account and frees the lock", async () => {
    const app = openRuns();
    app.run(lane).changeYear("2025");
    void app.run(lane).sendBatch();
    await app.calls[0].answer(sent({ hasMore: true, nextCursor: "after-ten" }));
    app.run(lane).changeSearch("eva");
    void app.run(lane).sendBatch();
    const notices = app.notices.length;

    app.reset();
    const settled = app.view().settled;
    expect(app.shown(lane)).toEqual({ year: "2026", search: "", preview: null, bulkTraversalStarted: false, bulkHasMore: false });
    void app.run(lane).sendBatch();
    expect(app.calls[2]).toMatchObject({ path: `${path}/send?year=2026`, options: { body: {} } });

    await app.calls[1].answer(sent({ hasMore: true, nextCursor: "old-account" }));
    await vi.advanceTimersByTimeAsync(300);
    expect(app.view().settled).toBe(settled);
    expect(app.notices).toHaveLength(notices);
    expect(app.shown(lane).bulkTraversalStarted).toBe(false);
    // The old send's end does not free the new account's claim.
    await app.run(lane).sendBatch();
    expect(app.calls).toHaveLength(3);
  });
});

describe("what each lane says", () => {
  async function words(lane: LaneName) {
    const app = openRuns();
    await app.show(lane, ["Ana"]);
    for (const result of [sent(), sent({ sent: 0, failed: 1 }), sent({ sent: 0, review: 1 }), sent({ sent: 0, skipped: 1 })]) {
      void app.run(lane).sendDonor(donorOf[lane]("Ana"));
      await app.calls.at(-1)!.answer(result);
      await app.calls.at(-1)!.answer(page(lane, ["Ana"]));
    }
    for (const result of [sent({ skipped: 2, failed: 3, review: 4, hasMore: true, nextCursor: "more" }), sent()]) {
      void app.run(lane).sendBatch();
      await app.calls.at(-1)!.answer(result);
    }
    await app.run(lane).sendBatch();
    app.run(lane).restartBatches();
    // All but what went well: a constancia sent, a batch without failures or reviews, a restart.
    expect(app.staying).toEqual(app.notices.filter((_, index) => ![0, 5, 7].includes(index)));
    return { questions: [...new Set(app.questions)], notices: app.notices };
  }

  it("speaks of constancias in the Salvadoran lane", async () => {
    expect(await words("salvadoran")).toEqual({
      questions: [
        "Se enviará la constancia del año 2026 a Ana. ¿Desea continuar?",
        "Se enviará una tanda de hasta 10 constancias a donantes con correo. Podrá continuar si quedan más. ¿Desea continuar?"
      ],
      notices: [
        "Constancia 2026 enviada a Ana.",
        "No se pudo enviar la constancia a Ana.",
        "Constancia 2026 de Ana en revisión: no se pudo confirmar el envío.",
        "No se pudo enviar la constancia a Ana.",
        "Constancias 2026: 1 enviadas, 2 omitidas, 3 fallidas, 4 en revisión. Quedan donantes por procesar.",
        "Constancias 2026: 1 enviadas, 0 omitidas, 0 fallidas, 0 en revisión. Recorrido completado.",
        "El recorrido actual ya terminó. Inicie uno nuevo para volver a revisar el año.",
        "Recorrido de constancias reiniciado."
      ]
    });
  });

  it("names the United States in the U.S. lane", async () => {
    expect(await words("unitedStates")).toEqual({
      questions: [
        "Se enviará la constancia de EE. UU. del año 2026 a Ana. ¿Desea continuar?",
        "Se enviará una tanda de hasta 10 constancias de EE. UU. a donantes con correo. ¿Desea continuar?"
      ],
      notices: [
        "Constancia de EE. UU. 2026 enviada a Ana.",
        "No se pudo enviar la constancia a Ana.",
        "Constancia de EE. UU. 2026 de Ana en revisión: no se pudo confirmar el envío y el correo pudo haber llegado. No la envíe por su cuenta; contacte a soporte.",
        "Constancia de EE. UU. 2026 de Ana omitida: ya enviada, con otro envío en curso o sin confirmar, o con un fallo anterior sin reintento. El correo pudo haber llegado o no. No la envíe por su cuenta; si el donante no la tiene, contacte a soporte.",
        "Constancias de EE. UU. 2026: 1 enviadas, 2 omitidas, 3 fallidas, 4 en revisión. Los correos en revisión, en curso o sin confirmar pudieron haber llegado: no los envíe por su cuenta; contacte a soporte.",
        "Constancias de EE. UU. 2026: 1 enviadas, 0 omitidas, 0 fallidas, 0 en revisión.",
        "El recorrido de EE. UU. actual ya terminó. Inicie uno nuevo para volver a revisar el año.",
        "Recorrido de constancias de EE. UU. reiniciado."
      ]
    });
  });

  it("counts a donor with an unfinished earlier send apart from the omitted ones", async () => {
    const app = openRuns();
    await app.show("unitedStates", ["Ana"]);
    void app.run("unitedStates").sendBatch();
    await app.calls.at(-1)!.answer(sent({ skipped: 2, held: 1 }));
    await app.calls.at(-1)!.answer(page("unitedStates", ["Ana"]));
    void app.run("unitedStates").sendDonor(donorOf.unitedStates("Ana"));
    await app.calls.at(-1)!.answer(sent({ sent: 0, held: 1 }));
    expect(app.notices).toEqual([
      "Constancias de EE. UU. 2026: 1 enviadas, 2 omitidas, 1 con otro envío en curso o sin confirmar, 0 fallidas, 0 en revisión. Los correos en revisión, en curso o sin confirmar pudieron haber llegado: no los envíe por su cuenta; contacte a soporte.",
      expect.stringMatching(/^Constancia de EE\. UU\. 2026 de Ana omitida: ya enviada, con otro envío en curso o sin confirmar/)
    ]);
    expect(app.staying).toEqual(app.notices);
  });

  it.each([
    ["salvadoran", { dossierTooLarge: true }, ["Demasiados comprobantes para una sola constancia."]],
    ["salvadoran", { hasEmail: false, dossierTooLarge: true }, ["Este donante no tiene correo registrado, por lo que no se le puede enviar la constancia."]],
    ["unitedStates", { hasEmail: false }, []]
  ] as const)("refuses a donor of the %s lane with %o", async (lane, extra, notices) => {
    const app = openRuns();
    await app.show(lane, ["Ana"]);
    await app.run(lane).sendDonor(donorOf[lane]("Ana", extra));
    expect(app.staying).toEqual(notices);
    expect(app.questions).toEqual([]);
    expect(app.calls).toHaveLength(1);
  });
});
