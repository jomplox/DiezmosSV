import { describe, expect, it } from "vitest";
import {
  buildRig,
  CALLERS,
  receptionRejected,
  SELLO,
  STATEMENTS,
  type Caller,
  type Rig
} from "./support/mhDispatchRig";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";
import { jsonResponse } from "./support/workerFetchHelpers";

installWorkerFetchGlobals();

// Every way of sending a CDE to MH can end, for everything that sends one, and that no two of
// them ever send the same CDE. All of it is driven from the Worker's entries on real SQL, so it
// holds whatever the code between the entry and MH looks like.

type Seen = ReturnType<Rig["observe"]> & { answer: unknown };
type Outcome = "accepted" | "rejected" | "notSent" | "unknown" | "verdictLost"
  | "claimLost" | "claimFails" | "markLost" | "markFails";

const PRE_DISPATCH = "MH_PRE_DISPATCH_ERROR";
const REFUSED = "Falló la autenticación con el Ministerio de Hacienda (HTTP 503)";
const NO_TOKEN = "La autenticación con el Ministerio de Hacienda no devolvió body.token (pruebas respondió 103 CONTRASEÑA EXPIRADA)";
const D1_LOST = "D1_ERROR: Network connection lost.";
const OBSERVACION = "Campo #/receptor/numDocumento inválido";
const RECEIPT_SENT = "EMAIL_SENT by SYSTEM: Comprobante enviado al correo registrado.";
const OTHER_CLAIM = "fiscal_other";
const JWS = "header.payload.signature";

const refuseSignIn = (rig: Rig) => { rig.mh.signIn = async () => new Response("unavailable", { status: 503 }); };
const takeClaim = (rig: Rig) => () => rig.change({ fiscal_operation_claim_id: OTHER_CLAIM });
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

/** Each case, the outcome it must end in, and the reason it leaves behind. */
const CASES: Array<{ name: string; outcome: Outcome; why?: string; logs?: string[]; arrange: (rig: Rig) => void }> = [
  { name: "MH accepts", outcome: "accepted", arrange: () => undefined },
  { name: "MH rejects", outcome: "rejected", arrange: (rig) => { rig.mh.reception = receptionRejected; } },
  { name: "the stored token cannot be read", outcome: "notSent", why: D1_LOST, arrange: (rig) => rig.d1.failOn(STATEMENTS.readToken) },
  { name: "MH refuses the token", outcome: "notSent", why: REFUSED, arrange: refuseSignIn },
  {
    name: "MH answers the sign-in without a token", outcome: "notSent", why: NO_TOKEN, logs: ["mh_sign_in_refused"],
    arrange: (rig) => { rig.mh.signIn = async () => Response.json({ status: "ERROR", body: { codigoMsg: "103", descripcionMsg: "CONTRASEÑA EXPIRADA" } }); }
  },
  { name: "the new token cannot be stored", outcome: "notSent", why: D1_LOST, arrange: (rig) => rig.d1.failOn(STATEMENTS.storeToken) },
  {
    name: "the connection drops mid-request", outcome: "unknown",
    arrange: (rig) => { rig.mh.reception = async () => { throw new TypeError("connection reset"); }; }
  },
  {
    name: "MH does not answer in time", outcome: "unknown",
    arrange: (rig) => { rig.mh.reception = async () => { throw new DOMException("timed out", "TimeoutError"); }; }
  },
  { name: "MH answers 502", outcome: "unknown", arrange: (rig) => { rig.mh.reception = async () => new Response("bad gateway", { status: 502 }); } },
  { name: "MH answers something unreadable", outcome: "unknown", arrange: (rig) => { rig.mh.reception = async () => new Response("<html>"); } },
  { name: "MH accepts without a seal", outcome: "unknown", arrange: (rig) => { rig.mh.reception = async () => jsonResponse({ estado: "PROCESADO" }); } },
  { name: "the verdict cannot be stored", outcome: "unknown", arrange: (rig) => rig.d1.failOn(STATEMENTS.complete) },
  { name: "the claim is gone when MH accepts", outcome: "verdictLost", arrange: (rig) => rig.d1.pauseBefore(STATEMENTS.complete, takeClaim(rig)) },
  {
    name: "the claim is gone when MH rejects", outcome: "verdictLost",
    arrange: (rig) => {
      rig.mh.reception = receptionRejected;
      rig.d1.pauseBefore(STATEMENTS.complete, takeClaim(rig));
    }
  },
  { name: "another claim comes first", outcome: "claimLost", arrange: (rig) => rig.d1.pauseBefore(STATEMENTS.claim, takeClaim(rig)) },
  { name: "the claim cannot be written", outcome: "claimFails", arrange: (rig) => rig.d1.failOn(STATEMENTS.claim) },
  {
    name: "the claim is gone before the correction's mark", outcome: "markLost",
    arrange: (rig) => rig.d1.pauseBefore(STATEMENTS.markCorrectionDispatch, takeClaim(rig))
  },
  { name: "the correction's mark cannot be written", outcome: "markFails", arrange: (rig) => rig.d1.failOn(STATEMENTS.markCorrectionDispatch) }
];

const PENDING_ROW = {
  status: "SIGNED", sello: null, mhEstado: null, observaciones: [] as string[],
  accepted: false, finalized: false, deferred: false, claim: null as string | null
};
const ACCEPTED_ROW = { ...PENDING_ROW, status: "ACCEPTED", sello: SELLO, mhEstado: "PROCESADO", accepted: true, finalized: true };
const REJECTED_ROW = { ...PENDING_ROW, status: "REJECTED", mhEstado: "RECHAZADO", observaciones: [OBSERVACION] };
const QUIET = { document: PENDING_ROW, correction: null, audits: [] as string[], emails: [] as string[], logs: [] as string[] };
const claimed = (claim: string) => ({ ...PENDING_ROW, claim });

/** A CDE from the issuance queue: `prefix` is what the audits of its kind start with. */
function fromTheQueue(prefix: "ADVANCED_CDE" | "DTE"): (why: string) => Partial<Record<Outcome, Seen>> {
  const control = "DTE-15-M001P004-000000000000009";
  return (why) => ({
    accepted: {
      ...QUIET, answer: "ack", transmissions: 1, document: ACCEPTED_ROW, emails: ["dteReceipt SENT"],
      audits: [
        RECEIPT_SENT,
        `${prefix}_ACCEPTED by SYSTEM: ${control} PROCESADO`,
        ...(prefix === "DTE" ? ["DTE_ACCEPTED_FINALIZED by SYSTEM: Finalización post-aceptación completada"] : [])
      ]
    },
    rejected: { ...QUIET, answer: "ack", transmissions: 1, document: REJECTED_ROW, audits: [`${prefix}_REJECTED by SYSTEM: ${control} RECHAZADO`] },
    notSent: {
      ...QUIET, answer: "ack", transmissions: 0,
      document: { ...PENDING_ROW, mhEstado: "MH_NO_DISPONIBLE", observaciones: [why], deferred: true },
      emails: ["dteReceiptTransitorio SENT"],
      audits: [`DTE_TRANSMISSION_DEFERRED by SYSTEM: ${control}: ${why}`, RECEIPT_SENT]
    },
    unknown: { ...QUIET, answer: "retry", transmissions: 1, document: claimed("fiscal_new"), logs: ["issuance_message_failed"] },
    verdictLost: { ...QUIET, answer: "ack", transmissions: 1, document: claimed(OTHER_CLAIM) },
    claimLost: { ...QUIET, answer: "ack", transmissions: 0, document: claimed(OTHER_CLAIM) },
    claimFails: { ...QUIET, answer: "retry", transmissions: 0, logs: ["issuance_message_failed"] }
  });
}

function fromTheScheduledJob(): Partial<Record<Outcome, Seen>> {
  const control = "DTE-15-M001P004-000000000000009";
  const quiet = { ...QUIET, answer: "done", document: { ...PENDING_ROW, deferred: true } };
  return {
    accepted: {
      ...quiet, transmissions: 1, document: { ...ACCEPTED_ROW, deferred: true }, emails: ["dteReceipt SENT"],
      audits: [RECEIPT_SENT, `DTE_ACCEPTED by SYSTEM: ${control} PROCESADO (transmisión diferida)`]
    },
    rejected: {
      ...quiet, transmissions: 1, document: { ...REJECTED_ROW, deferred: true },
      audits: [`DTE_REJECTED by SYSTEM: ${control} RECHAZADO (transmisión diferida)`]
    },
    notSent: { ...quiet, transmissions: 0 },
    unknown: { ...quiet, transmissions: 1, document: { ...claimed("fiscal_new"), deferred: true }, logs: ["deferred_transmission_retry_failed"] },
    verdictLost: { ...quiet, transmissions: 1, document: { ...claimed(OTHER_CLAIM), deferred: true } },
    claimLost: { ...quiet, transmissions: 0, document: { ...claimed(OTHER_CLAIM), deferred: true } },
    claimFails: { ...quiet, transmissions: 0, logs: ["deferred_transmission_retry_failed"] }
  };
}

function fromTheOperator(why: string): Partial<Record<Outcome, Seen>> {
  const failed = { ...PENDING_ROW, status: "FAILED" };
  const internalError = { status: 500, error: "internal_error", message: "Ocurrió un error interno." };
  const inProgress = (message: string) => ({ status: 409, error: "document_retry_in_progress", message });
  const verdict = (accepted: boolean, raw: { estado: string; selloRecibido: string | null; observaciones: string[] }) =>
    ({ status: 200, ok: true, result: { accepted, ...raw, raw } });
  return {
    accepted: {
      ...QUIET, answer: verdict(true, { estado: "PROCESADO", selloRecibido: SELLO, observaciones: [] }), transmissions: 1,
      document: { ...ACCEPTED_ROW, finalized: false }, audits: ["DTE_RETRIED by user_operator: PROCESADO"]
    },
    rejected: {
      ...QUIET, answer: verdict(false, { estado: "RECHAZADO", selloRecibido: null, observaciones: [OBSERVACION] }), transmissions: 1,
      document: REJECTED_ROW, audits: ["DTE_RETRIED by user_operator: RECHAZADO"]
    },
    notSent: {
      ...QUIET, answer: { status: 202, ok: true, deferred: true }, transmissions: 0,
      document: { ...PENDING_ROW, mhEstado: "MH_NO_DISPONIBLE", observaciones: [why], deferred: true },
      emails: ["dteReceiptTransitorio SENT"],
      audits: [
        `DTE_TRANSMISSION_DEFERRED by SYSTEM: DTE-15-M001P004-000000000000009: ${why}`,
        RECEIPT_SENT,
        "DTE_RETRY_ENQUEUED by user_operator: Hacienda no disponible; transmisión diferida"
      ]
    },
    unknown: { ...QUIET, answer: internalError, transmissions: 1, document: claimed("fiscal_new"), logs: ["unhandled_worker_request_error"] },
    verdictLost: { ...QUIET, answer: inProgress("La operación fiscal ya no pertenece a este reintento."), transmissions: 1, document: claimed(OTHER_CLAIM) },
    claimLost: {
      ...QUIET, answer: inProgress("Ya hay una operación fiscal en curso para este documento."), transmissions: 0,
      document: { ...failed, claim: OTHER_CLAIM }
    },
    claimFails: { ...QUIET, answer: internalError, transmissions: 0, document: failed, logs: ["unhandled_worker_request_error"] }
  };
}

function fromACorrection(caller: Caller): (why: string) => Partial<Record<Outcome, Seen>> {
  const ofCde = caller === "CDE correction";
  const prefix = ofCde ? "ADVANCED_CDE" : "DTE";
  const claim = ofCde ? "fiscal_from_request" : "fiscal_correction_correction_1";
  const control = `DTE-15-M001P004-0000000000000${caller === "Wompi correction" ? "09" : "10"}`;
  const queued = "FISCAL_CORRECTION_QUEUED by user_operator: Corrección fiscal en cola";
  const started = "FISCAL_CORRECTION_STARTED by SYSTEM: Procesamiento de corrección fiscal iniciado";
  const settled = (status: string, failure: string | null, dispatchMarked: boolean) => ({ correction: { status, failure, dispatchMarked } });
  const running = (dispatchMarked: boolean) => ({ ...settled("PROCESSING", null, dispatchMarked), audits: [queued, started] });
  return (why) => ({
    accepted: {
      ...QUIET, answer: "ack", transmissions: 1, document: ACCEPTED_ROW, emails: ["dteReceipt SENT"], ...settled("ACCEPTED", null, true),
      audits: [
        queued, started, RECEIPT_SENT, `${prefix}_ACCEPTED by SYSTEM: ${control} PROCESADO`,
        ...(ofCde ? [] : ["DTE_ACCEPTED_FINALIZED by SYSTEM: Finalización post-aceptación completada"]),
        "FISCAL_CORRECTION_ACCEPTED by SYSTEM: Corrección fiscal aceptada"
      ]
    },
    rejected: {
      ...QUIET, answer: "ack", transmissions: 1, document: REJECTED_ROW, ...settled("REJECTED", null, true),
      audits: [
        queued, started, `${prefix}_REJECTED by SYSTEM: ${control} RECHAZADO`,
        "FISCAL_CORRECTION_REJECTED by SYSTEM: Corrección fiscal rechazada"
      ]
    },
    notSent: {
      ...QUIET, answer: "ack", transmissions: 0, ...settled("FAILED", PRE_DISPATCH, false),
      document: { ...PENDING_ROW, mhEstado: "MH_NO_DISPONIBLE", observaciones: [why], deferred: true },
      emails: ["dteReceiptTransitorio SENT"],
      audits: [
        queued, started,
        "FISCAL_CORRECTION_FAILED by SYSTEM: El CDE corregido no se pudo enviar a Hacienda. Quedó «En trámite» y el sistema lo enviará automáticamente.",
        `DTE_TRANSMISSION_DEFERRED by SYSTEM: ${control}: ${why}`,
        RECEIPT_SENT
      ]
    },
    unknown: {
      ...QUIET, answer: "ack", transmissions: 1, document: claimed(claim), ...settled("REVIEW_REQUIRED", "MH_DISPATCH_UNCERTAIN", true),
      audits: [queued, started, "FISCAL_CORRECTION_REVIEW_REQUIRED by SYSTEM: Corrección fiscal requiere revisión"]
    },
    verdictLost: { ...QUIET, answer: "retry", transmissions: 1, document: claimed(OTHER_CLAIM), ...running(true), logs: ["fiscal_correction_message_failed"] },
    markLost: { ...QUIET, answer: "retry", transmissions: 0, document: claimed(OTHER_CLAIM), ...running(false), logs: ["fiscal_correction_message_failed"] },
    markFails: {
      ...QUIET, answer: "ack", transmissions: 0, document: ofCde ? PENDING_ROW : claimed(claim),
      ...settled("FAILED", "FISCAL_CORRECTION_FAILED", false),
      audits: [queued, started, "FISCAL_CORRECTION_FAILED by SYSTEM: Corrección fiscal fallida"]
    },
    // The other two take the CDE before the dispatch, so they have no claim of its own to lose.
    ...(caller === "Wompi correction, no CDE yet" && {
      claimLost: { ...QUIET, answer: "retry", transmissions: 0, document: claimed(OTHER_CLAIM), ...running(false), logs: ["fiscal_correction_message_failed"] },
      claimFails: {
        ...QUIET, answer: "ack", transmissions: 0, ...settled("FAILED", "FISCAL_CORRECTION_FAILED", false),
        audits: [queued, started, "FISCAL_CORRECTION_FAILED by SYSTEM: Corrección fiscal fallida"]
      }
    })
  });
}

const EXPECTED: Record<Caller, (why: string) => Partial<Record<Outcome, Seen>>> = {
  "queue, panel CDE": fromTheQueue("ADVANCED_CDE"),
  "queue, Wompi CDE": fromTheQueue("DTE"),
  "scheduled job": fromTheScheduledJob,
  "operator retry": fromTheOperator,
  "CDE correction": fromACorrection("CDE correction"),
  "Wompi correction": fromACorrection("Wompi correction"),
  "Wompi correction, no CDE yet": fromACorrection("Wompi correction, no CDE yet")
};

/** Everything that can reach one and the same CDE. */
const PANEL: Caller[] = ["queue, panel CDE", "scheduled job", "operator retry", "CDE correction"];
const WOMPI: Caller[] = ["queue, Wompi CDE", "scheduled job", "operator retry", "Wompi correction"];

describe.each(CALLERS)("%s", (caller) => {
  const cases = CASES.filter(({ outcome }) => EXPECTED[caller]("")[outcome]);

  it.each(cases)("$name: $outcome", async ({ outcome, why = "", logs = [], arrange }) => {
    const rig = await buildRig(caller);
    arrange(rig);

    const answer = await rig.run[caller]();

    const seen = rig.observe();
    const expected = EXPECTED[caller](why)[outcome]!;
    expect({ answer, ...seen }).toEqual({ ...expected, logs: [...logs, ...expected.logs] });

    // MH works again and each of them tries, so that a second transmission would show.
    rig.recover();
    for (const next of [caller, ...(caller.includes("Wompi") ? WOMPI : PANEL)]) {
      if (next === "scheduled job") rig.change({ transmission_deferred_at: minutesAgo(5) });
      if (next === "operator retry") rig.change({ transmission_deferred_at: null });
      await rig.run[next]();
    }
    // A CDE without a claim goes out once, if it had not. One with a claim stays as it is.
    expect(rig.transmitted).toHaveLength(seen.document.claim === null ? 1 : seen.transmissions);
    expect(Boolean(rig.document().fiscal_operation_claim_id)).toBe(seen.document.claim !== null);
  });
});

describe("the verdict was stored although D1 reported a failure", () => {
  const stored = {
    accepted: { status: "ACCEPTED", sello_recibido: SELLO, mh_estado: "PROCESADO", accepted_at: minutesAgo(0) },
    rejected: { status: "REJECTED", mh_estado: "RECHAZADO" }
  };
  const unhandled = { status: 500, error: "internal_error", message: "Ocurrió un error interno." };
  const corrected = (status: string) => ({ answer: "ack", correction: { status, failure: null, dispatchMarked: true } });

  it.each<[Caller, keyof typeof stored, Record<string, unknown>]>([
    ["queue, panel CDE", "accepted", { answer: "retry", finalized: false, logs: ["issuance_message_failed"] }],
    ["queue, panel CDE", "rejected", { answer: "ack", finalized: false, logs: [] }],
    ["queue, Wompi CDE", "accepted", { answer: "retry", finalized: false, logs: ["issuance_message_failed"] }],
    ["queue, Wompi CDE", "rejected", { answer: "ack", finalized: false, logs: [] }],
    // The same run of the job finishes what it finds accepted.
    ["scheduled job", "accepted", { answer: "done", finalized: true, logs: [] }],
    ["scheduled job", "rejected", { answer: "done", finalized: false, logs: [] }],
    ["operator retry", "accepted", { answer: unhandled, finalized: false, logs: ["unhandled_worker_request_error"] }],
    ["operator retry", "rejected", { answer: unhandled, finalized: false, logs: ["unhandled_worker_request_error"] }],
    ["CDE correction", "accepted", { ...corrected("ACCEPTED"), finalized: false, logs: [] }],
    ["CDE correction", "rejected", { ...corrected("REJECTED"), finalized: false, logs: [] }],
    ["Wompi correction", "accepted", { ...corrected("ACCEPTED"), finalized: false, logs: [] }],
    ["Wompi correction", "rejected", { ...corrected("REJECTED"), finalized: false, logs: [] }]
  ])("%s, %s: keeps it", async (caller, verdict, expected) => {
    const rig = await buildRig(caller);
    rig.d1.pauseBefore(STATEMENTS.complete, () => rig.change({
      ...stored[verdict], fiscal_operation_claim_id: null, fiscal_operation_claimed_at: null, fiscal_operation_kind: null
    }));
    rig.d1.failOn(STATEMENTS.complete);

    const answer = await rig.run[caller]();

    const { document, correction, logs, transmissions } = rig.observe();
    expect({ correction, answer, logs, finalized: document.finalized }).toEqual({ correction: null, ...expected });
    expect(document).toMatchObject({ status: stored[verdict].status, claim: null });
    expect(transmissions).toBe(1);
  });
});

describe("a CDE that was not sent and cannot be put aside", () => {
  const cannotDefer = { answer: "retry", document: claimed("fiscal_new"), logs: ["issuance_message_failed"] };
  const notItsOwn = { answer: "ack", document: claimed(OTHER_CLAIM), logs: [] };
  const unhandled = { status: 500, error: "internal_error", message: "Ocurrió un error interno." };
  const { defer, release } = STATEMENTS;

  it.each<[Caller, string, (rig: Rig) => void, Record<string, unknown>]>([
    ["queue, panel CDE", "the claim is gone", (rig) => rig.d1.pauseBefore(defer, takeClaim(rig)), notItsOwn],
    ["queue, panel CDE", "D1 fails", (rig) => rig.d1.failOn(defer), cannotDefer],
    ["queue, Wompi CDE", "the claim is gone", (rig) => rig.d1.pauseBefore(defer, takeClaim(rig)), notItsOwn],
    ["queue, Wompi CDE", "D1 fails", (rig) => rig.d1.failOn(defer), cannotDefer],
    ["scheduled job", "the claim is gone", (rig) => rig.d1.pauseBefore(release, takeClaim(rig)),
      { answer: "done", document: { ...claimed(OTHER_CLAIM), deferred: true }, logs: [] }],
    ["scheduled job", "D1 fails", (rig) => rig.d1.failOn(release),
      { answer: "done", document: { ...claimed("fiscal_new"), deferred: true }, logs: ["deferred_transmission_retry_sweep_failed"] }],
    ["operator retry", "the claim is gone", (rig) => rig.d1.pauseBefore(defer, takeClaim(rig)), {
      answer: { status: 409, error: "document_retry_in_progress", message: "La operación fiscal ya no pertenece a este reintento." },
      document: claimed(OTHER_CLAIM), logs: []
    }],
    ["operator retry", "D1 fails", (rig) => rig.d1.failOn(defer),
      { answer: unhandled, document: claimed("fiscal_new"), logs: ["unhandled_worker_request_error"] }],
    ["Wompi correction", "the claim is gone", (rig) => rig.d1.pauseBefore(defer, takeClaim(rig)), {
      answer: "ack", document: claimed(OTHER_CLAIM), logs: [],
      correction: { status: "FAILED", failure: "FISCAL_CORRECTION_FAILED", dispatchMarked: false }
    }],
    ["Wompi correction", "D1 fails", (rig) => rig.d1.failOn(defer), {
      answer: "retry", document: claimed("fiscal_correction_correction_1"), logs: ["fiscal_correction_message_failed"],
      correction: { status: "PROCESSING", failure: null, dispatchMarked: false }
    }]
  ])("%s: %s", async (caller, _name, arrange, expected) => {
    const rig = await buildRig(caller);
    refuseSignIn(rig);
    arrange(rig);

    const answer = await rig.run[caller]();

    const { document, correction, logs, emails, transmissions } = rig.observe();
    expect({ answer, document, correction, logs }).toEqual({ correction: null, ...expected });
    expect({ emails, transmissions }).toEqual({ emails: [], transmissions: 0 });
  });
});

describe("what is sent to MH, and from which status", () => {
  const ROW_CODE = "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB";
  const codeIn = (rig: Rig) => JSON.parse(rig.document().plain_json).identificacion.codigoGeneracion as string;

  it.each<[Caller, "document" | "row"]>([
    ["queue, panel CDE", "document"],
    ["queue, Wompi CDE", "document"],
    ["scheduled job", "row"],
    ["operator retry", "row"]
  ])("%s takes the code from the %s", async (caller, source) => {
    const rig = await buildRig(caller, { codigo_generacion: ROW_CODE });
    await rig.run[caller]();
    expect(rig.transmitted).toEqual([{
      ambiente: "00",
      idEnvio: expect.any(Number),
      version: 2,
      tipoDte: "15",
      documento: rig.document().signed_jws,
      codigoGeneracion: source === "row" ? ROW_CODE : codeIn(rig)
    }]);
  });

  it.each<[Caller, string]>([
    ["queue, panel CDE", "15"],
    ["scheduled job", "15"],
    ["operator retry", ""]
  ])("%s sends type %o for a row without one", async (caller, tipoDte) => {
    const rig = await buildRig(caller, { tipo_dte: "" as "15" });
    await rig.run[caller]();
    expect(rig.transmitted).toEqual([expect.objectContaining({ tipoDte })]);
  });

  it.each<[Caller, string[]]>([
    ["queue, panel CDE", []],
    ["scheduled job", ["00"]],
    ["operator retry", ["00"]]
  ])("%s with a document of the other ambiente sends %o", async (caller, ambientes) => {
    const rig = await buildRig(caller);
    const plain = JSON.parse(rig.document().plain_json);
    plain.identificacion.ambiente = "01";
    rig.change({ plain_json: JSON.stringify(plain), signed_jws: JWS });
    await rig.run[caller]();
    expect(rig.transmitted.map(({ ambiente }) => ambiente)).toEqual(ambientes);
  });

  it.each<Caller>(["queue, panel CDE", "scheduled job", "operator retry"])("%s in production sends ambiente 01", async (caller) => {
    const rig = await buildRig(caller);
    rig.moveToProduction();
    await rig.run[caller]();
    expect(rig.transmitted.map(({ ambiente }) => ambiente)).toEqual(["01"]);
    expect(rig.document()).toMatchObject({ status: "ACCEPTED", fiscal_operation_claim_id: null });
  });

  it.each(["FAILED", "SIGNED", "CONTINGENCY_PENDING"] as const)("operator retry sends a CDE found %s", async (status) => {
    const rig = await buildRig("operator retry", { status });
    await rig.run["operator retry"]();
    expect(rig.observe()).toMatchObject({ transmissions: 1, document: { status: "ACCEPTED", claim: null } });
  });

  it.each<[Caller, "SIGNED" | "FAILED", "SIGNED" | "FAILED"]>([
    ["queue, panel CDE", "SIGNED", "FAILED"],
    ["scheduled job", "SIGNED", "FAILED"],
    ["operator retry", "FAILED", "SIGNED"],
    ["operator retry", "SIGNED", "FAILED"]
  ])("%s that read %s sends nothing once the CDE is %s", async (caller, read, now) => {
    const rig = await buildRig(caller, { status: read, signed_jws: JWS });
    rig.d1.pauseBefore(STATEMENTS.claim, () => rig.change({ status: now }));
    await rig.run[caller]();
    expect(rig.observe()).toMatchObject({ transmissions: 0, document: { status: now, claim: null } });
  });
});

describe("a CDE signed again just before the claim", () => {
  it.each<Caller>(["queue, panel CDE", "queue, Wompi CDE", "scheduled job", "operator retry"])(
    "%s does not send the signature it had read",
    async (caller) => {
      const rig = await buildRig(caller, { signed_jws: JWS });
      rig.d1.pauseBefore(STATEMENTS.claim, () => rig.change({ signed_jws: "newer.payload.signature" }));
      await rig.run[caller]();
      expect(rig.transmitted).toEqual([]);
      expect(rig.document()).toMatchObject({ signed_jws: "newer.payload.signature", fiscal_operation_claim_id: null });
    }
  );
});

describe("two of them on one CDE send it once", () => {
  const POINTS = {
    "taking the CDE": STATEMENTS.takeWompiCde,
    "its claim": STATEMENTS.claim,
    "its mark on the correction": STATEMENTS.markCorrectionDispatch,
    "asking for a token": STATEMENTS.readToken,
    "storing the verdict": STATEMENTS.complete
  };
  type Point = keyof typeof POINTS;
  const pointsOf = (caller: Caller): Point[] => [
    ...(caller === "Wompi correction" ? ["taking the CDE" as const] : []),
    ...(caller.includes("correction") ? ["its mark on the correction" as const] : ["its claim" as const]),
    "asking for a token",
    "storing the verdict"
  ];
  const races = [PANEL, WOMPI].flatMap((world) =>
    world.flatMap((held) => world.flatMap((other) => pointsOf(held).map((point) => ({ held, other, point, issued: world[0] }))))
  );

  it.each(races)("$held held before $point while $other runs ($issued)", async ({ held, other, point, issued }) => {
    const rig = held.includes("correction")
      ? await buildRig(held)
      : await buildRig(issued, {
          status: "SIGNED",
          signed_jws: JWS,
          transmission_deferred_at: held === "scheduled job" ? minutesAgo(5) : null
        });
    rig.d1.pauseBefore(POINTS[point], async () => {
      if (other !== held) rig.letIn(other);
      await rig.run[other]();
    });

    await rig.run[held]();

    expect(rig.transmitted).toHaveLength(1);
    expect(rig.document()).toMatchObject({ status: "ACCEPTED", sello_recibido: SELLO, fiscal_operation_claim_id: null });
  });
});
