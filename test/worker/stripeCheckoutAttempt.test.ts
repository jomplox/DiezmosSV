import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import { MockStripeAccount, type MockStripeFailure } from "../../src/worker/services/stripeClient";
import type { Env } from "../../src/worker/types";
import { env } from "./support/env";
import { migratedDatabase } from "./support/migratedDatabase";
import { SqliteD1 } from "./support/sqliteD1";
import {
  checkoutSession,
  requestCheckout,
  sendSignedWebhook,
  stripeEvent,
  stripeTestOrigin
} from "./support/stripeEvents";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";

installWorkerFetchGlobals();

// One donor, one gift: however often the request is repeated, whatever Stripe answers and
// whoever else is working on it, Stripe opens one Checkout Session at most.
// Everything enters through the Worker, on real SQLite and one pretend Stripe account.

const requestId = "0c2e2165-edb7-4e4b-bc50-95a7fa3cdfe5";
const gift = { requestId, amount: 50, frequency: "once" } as const;
const firstKey = `stripe-checkout:${requestId}`;
const secondKey = `${firstKey}:generation:2`;

let database: ReturnType<typeof migratedDatabase>;
let d1: SqliteD1;
let stripe: MockStripeAccount;
let workerEnv: Env;
let events = 0;

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  openWorld();
});
afterEach(() => {
  database.close();
  vi.restoreAllMocks();
});

function openWorld(): void {
  database = migratedDatabase();
  database.exec("INSERT INTO app_settings (key, value) VALUES ('branding_display_name', 'Organización de Prueba')");
  d1 = new SqliteD1(database);
  stripe = new MockStripeAccount();
  workerEnv = env(d1.database, {
    APP_ENV: "local",
    APP_ORIGIN: stripeTestOrigin,
    STRIPE_MOCK_MODE: "1",
    STRIPE_MOCK_ACCOUNT: stripe
  });
}

const inProgress = {
  status: 409,
  body: { error: "stripe_checkout_in_progress", message: "Su entrega se está preparando. Inténtelo de nuevo en un momento." }
};
const indeterminate = {
  status: 409,
  body: {
    error: "stripe_checkout_indeterminate",
    message: "Su entrega sigue pendiente de confirmación. Inténtelo de nuevo en un momento."
  }
};
const unavailable = {
  status: 409,
  body: { error: "stripe_checkout_unavailable", message: "Inicie una nueva entrega para continuar con Stripe." }
};
const conflict = {
  status: 409,
  body: {
    error: "stripe_checkout_request_conflict",
    message: "Esta solicitud ya corresponde a otra entrega. Inicie una nueva entrega para continuar."
  }
};
const creationFailed = {
  status: 502,
  body: {
    error: "stripe_checkout_failed",
    message: "No pudimos preparar su entrega con Stripe. Inténtelo de nuevo."
  }
};
const retrievalFailed = {
  status: 502,
  body: {
    error: "stripe_checkout_unavailable",
    message: "No pudimos recuperar su entrega con Stripe. Inténtelo de nuevo."
  }
};
const recoveryInProgress = {
  status: 409,
  body: {
    error: "stripe_recovery_in_progress",
    message: "Su entrega se está recuperando. Inténtelo de nuevo en un momento."
  }
};
const recoveryLimited = {
  status: 429,
  body: {
    error: "stripe_recovery_rate_limited",
    message: "Demasiados intentos de recuperación. Espere 15 minutos."
  }
};
const clientLimited = {
  status: 429,
  body: { error: "too_many_attempts", message: "Demasiados intentos. Espere 15 minutos e intente de nuevo." }
};
const busy = {
  status: 503,
  body: {
    error: "donation_service_busy",
    message: "No pudimos preparar su entrega en este momento. Intente de nuevo en unos minutos."
  }
};
const notFound = { status: 404, body: { error: "stripe_session_not_found" } };

describe("what a donor's request is told", () => {
  it("opens the Checkout, then returns the same one", async () => {
    const opened = await ask();
    expect(opened).toEqual({ status: 201, body: clientBody() });
    expect(await ask()).toEqual({ status: 200, body: clientBody() });
    expect(stripe.createKeys).toEqual([firstKey]);
  });

  it.each([
    ["amount", { amount: 75 }],
    ["frequency", { frequency: "monthly" }],
    ["gift type", { giftType: "offering" }]
  ] as const)("refuses the same request for another %s", async (_name, change) => {
    await ask();
    expect(await ask({ ...gift, ...change })).toEqual(conflict);
  });

  it("refuses the same request once the account's mode is another", async () => {
    await ask();
    database.exec("UPDATE stripe_checkout_sessions SET livemode = 1");
    expect(await ask()).toEqual(conflict);
    expect(stripe.createKeys).toEqual([firstKey]);
  });

  it.each<[string, string, typeof inProgress]>([
    ["being created", "status = 'CREATING', stripe_session_id = NULL, creation_attempt_count = 2", inProgress],
    ["being created for the last time", "status = 'CREATING', stripe_session_id = NULL, creation_attempt_count = 3", indeterminate],
    ["left ambiguous for the last time", "status = 'FAILED', stripe_session_id = NULL, creation_outcome_class = 'AMBIGUOUS', creation_attempt_count = 3", indeterminate],
    ["rejected for the last time", "status = 'FAILED', stripe_session_id = NULL, creation_outcome_class = 'DEFINITE_FAILURE', creation_attempt_count = 3", unavailable],
    ["complete", "status = 'COMPLETE'", unavailable],
    ["expired", "status = 'EXPIRED'", unavailable],
    ["failed by an event", "status = 'FAILED', checkout_event_created = 1", unavailable]
  ])("answers for a Checkout %s without asking Stripe", async (_name, state, expected) => {
    await ask();
    database.exec(`UPDATE stripe_checkout_sessions SET ${state}`);
    expect(await ask()).toEqual(expected);
    expect(stripe.createKeys).toEqual([firstKey]);
  });

  it("is told to wait while the budget is claimed and nothing is reserved yet", async () => {
    let rival: unknown;
    d1.pauseBefore("INSERT OR IGNORE INTO stripe_checkout_sessions", async () => { rival = await ask(); });
    expect((await ask()).status).toBe(201);
    expect(rival).toEqual(inProgress);
    expect(stripe.createKeys).toEqual([firstKey]);
  });

  it("continues with the Checkout reserved just before its own reservation", async () => {
    d1.pauseBefore("INSERT OR IGNORE INTO stripe_checkout_sessions", async () => {
      // The rival gets a claim of its own, so both of them reach the reservation.
      database.exec("UPDATE provider_creation_claims SET stripe_request_id = 'unseen'");
      expect((await ask()).status).toBe(201);
    });
    expect(await ask()).toEqual({ status: 200, body: clientBody() });
    expect(stripe.createKeys).toEqual([firstKey]);
    expect(database.prepare("SELECT stripe_request_id FROM provider_creation_claims").all())
      .toEqual([{ stripe_request_id: requestId }]);
  });

  it("fails when neither the reservation nor the release of its claim can be stored", async () => {
    d1.failOn("INSERT OR IGNORE INTO stripe_checkout_sessions");
    d1.failOn("DELETE FROM provider_creation_claims");
    expect((await ask()).status).toBe(500);
    expect(d1.statements.filter(({ sql }) => sql.includes("DELETE FROM provider_creation_claims"))).toHaveLength(1);
    expect(stripe.createKeys).toEqual([]);
  });

  it("is refused when its Checkout was given another session meanwhile", async () => {
    d1.pauseBefore(/SET stripe_session_id = \?/, () => {
      database.exec("UPDATE stripe_checkout_sessions SET stripe_session_id = 'cs_test_another_session', status = 'OPEN'");
    });
    expect(await ask()).toEqual(creationFailed);
    expect(checkouts()).toMatchObject([{ status: "OPEN", stripe_session_id: "cs_test_another_session" }]);
  });

  it("is turned away while Stripe is not configured, whatever it asked before", async () => {
    await ask();
    workerEnv.STRIPE_MOCK_MODE = undefined;
    expect(await ask()).toEqual({
      status: 503,
      body: { error: "stripe_unavailable", message: "La entrega por Stripe no está disponible en este momento." }
    });
  });

  it("is told when an open Checkout cannot be read back, and can try again", async () => {
    await ask();
    stripe.failNextRetrieve("unavailable");
    expect(await ask()).toEqual(retrievalFailed);
    expect(recoveryReads()).toEqual(["OPEN_REPLAY FAILED"]);
    expect((await ask()).status).toBe(200);
    expect(recoveryReads()).toEqual(["OPEN_REPLAY FAILED", "OPEN_REPLAY COMPLETE"]);
  });

  it("only looks at the client secret of an open Checkout read back", async () => {
    await ask();
    stripe.sessions[0].amountTotal = 1;
    stripe.sessions[0].metadata = {};
    expect(await ask()).toEqual({ status: 200, body: clientBody() });
    stripe.sessions[0].clientSecret = "cs_test_other_secret_mock";
    expect(await ask()).toEqual(retrievalFailed);
    stripe.sessions[0].clientSecret = `${stripe.sessions[0].id}_secret_mock`;
    stripe.sessions[0].url = "https://checkout.stripe.test/hosted";
    expect(await ask()).toEqual(retrievalFailed);
  });

  it("is told when another read of the same Checkout is running, or too many have run", async () => {
    await ask();
    let rival: unknown;
    d1.pauseBefore(/UPDATE stripe_provider_recovery_reads\s+SET status = \?/, async () => { rival = await ask(); });
    expect((await ask()).status).toBe(200);
    expect(rival).toEqual(recoveryInProgress);
    for (let read = 2; read <= 5; read += 1) expect((await ask()).status).toBe(200);
    expect(await ask()).toEqual(recoveryLimited);
  });
});

describe("the creation budget", () => {
  const fill = (count: number, client: string) => {
    const now = new Date();
    const insert = database.prepare(
      `INSERT INTO provider_creation_claims (id, provider, client_key_hash, stripe_request_id, claimed_at, expires_at)
       VALUES (?, 'STRIPE', ?, ?, ?, ?)`
    );
    for (let index = 0; index < count; index += 1) {
      insert.run(`seed_${index}`, client, `seed-${index}`, now.toISOString(), new Date(+now + 900_000).toISOString());
    }
  };
  const capacityAudits = () => database.prepare(
    "SELECT entity_id, metadata_json FROM audit_logs WHERE action = 'PROVIDER_CREATION_CAPACITY_EXHAUSTED'"
  ).all().map((row) => ({ ...JSON.parse(String(row.metadata_json)), entity: String(row.entity_id).split(":")[0] }));
  const exhausted = [{ scope: "PROVIDER", provider: "STRIPE", windowMinutes: 15, limit: 600, entity: "stripe" }];
  const ownClient = () => String(database.prepare("SELECT client_key_hash FROM provider_creation_claims").get()!.client_key_hash);

  it("refuses a first request over capacity and leaves the evidence", async () => {
    fill(600, "others");
    expect(await ask()).toEqual(busy);
    expect(capacityAudits()).toEqual(exhausted);
    expect(checkouts()).toEqual([]);
    expect(stripe.createKeys).toEqual([]);
  });

  it("refuses a first request from a client over its limit without that evidence", async () => {
    await ask({ ...gift, requestId: "3fd5c02f-9fd4-4a30-8b0c-5d29ddf7e1ce" });
    fill(4, ownClient());
    expect(await ask()).toEqual(clientLimited);
    expect(capacityAudits()).toEqual([]);
    expect(stripe.createKeys).toHaveLength(1);
  });

  it("holds a retry after a rejection to the same budget", async () => {
    stripe.failNextCreate("rejected");
    expect(await ask()).toEqual(creationFailed);
    const client = ownClient();
    database.exec("UPDATE stripe_checkout_sessions SET provider_creation_claim_id = NULL; DELETE FROM provider_creation_claims");
    fill(600, "others");
    expect(await ask()).toEqual(busy);
    expect(capacityAudits()).toEqual(exhausted);
    database.exec("DELETE FROM provider_creation_claims");
    fill(5, client);
    expect(await ask()).toEqual(clientLimited);
    expect(capacityAudits()).toEqual(exhausted);
    expect(stripe.createKeys).toEqual([firstKey]);
  });
});

describe("a create Stripe did not confirm", () => {
  it.each<[MockStripeFailure, boolean, "AMBIGUOUS" | "DEFINITE_FAILURE", string]>([
    ["rejected", false, "DEFINITE_FAILURE", secondKey],
    ["unavailable", false, "AMBIGUOUS", firstKey],
    ["rate_limited", false, "AMBIGUOUS", firstKey],
    ["timeout", false, "AMBIGUOUS", firstKey],
    ["unavailable", true, "AMBIGUOUS", firstKey],
    ["timeout", true, "AMBIGUOUS", firstKey]
  ])("%s (session opened: %s) is %s and retried as %s", async (failure, afterOpening, outcome, retryKey) => {
    stripe.failNextCreate(failure, { afterOpening });
    expect(await ask()).toEqual(creationFailed);
    expect(checkouts()).toEqual([{
      status: "FAILED",
      stripe_session_id: null,
      creation_outcome_class: outcome,
      creation_attempt_count: 1,
      idempotency_generation: 1,
      error_code: "stripe_checkout_create_failed"
    }]);

    expect(await ask()).toEqual({ status: 201, body: clientBody() });
    expect(stripe.createKeys).toEqual([firstKey, retryKey]);
    expect(stripe.sessions).toHaveLength(1);
    expect(checkouts()).toEqual([{
      status: "OPEN",
      stripe_session_id: stripe.sessions[0].id,
      creation_outcome_class: null,
      creation_attempt_count: 2,
      idempotency_generation: retryKey === secondKey ? 2 : 1,
      error_code: null
    }]);
  });

  it("is asked for three times at most", async () => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      stripe.failNextCreate("timeout", { afterOpening: true });
      expect(await ask()).toEqual(creationFailed);
    }
    expect(await ask()).toEqual(indeterminate);
    expect(stripe.createKeys).toEqual([firstKey, firstKey, firstKey]);
    expect(stripe.sessions).toHaveLength(1);
  });

  it("waits for an attempt under way, then takes it over under the same key", async () => {
    d1.failOn(/SET stripe_session_id = \?/);
    expect(await ask()).toEqual({ status: 201, body: clientBody() });
    expect(await ask()).toEqual(inProgress);
    abandonAttempt();
    expect(await ask()).toEqual({ status: 201, body: clientBody() });
    expect(stripe.createKeys).toEqual([firstKey, firstKey]);
    expect(stripe.sessions).toHaveLength(1);
  });
});

// A Checkout Session is taken as the reserved gift's in three places, on different terms.
describe("a session that is not the reserved gift's", () => {
  type Session = MockStripeAccount["sessions"][number];
  const other = "stripe_checkout_other";
  const differences: Array<[name: string, difference: Partial<Session>, raw: Record<string, unknown>]> = [
    ["client reference", { clientReferenceId: other }, { client_reference_id: other }],
    ["checkout id", { metadata: { checkout_id: other } }, { metadata: { checkout_id: other } }],
    ["lane", { metadata: { lane: "other" } }, { metadata: { lane: "other" } }],
    ["frequency", { metadata: { frequency: "monthly" } }, { metadata: { frequency: "monthly" } }],
    ["gift type", { metadata: { gift_type: "offering" } }, { metadata: { gift_type: "offering" } }],
    ["mode", { mode: "subscription" }, { mode: "subscription" }],
    ["amount", { amountTotal: 4999 }, { amount_total: 4999 }],
    ["currency", { currency: "eur" }, { currency: "eur" }],
    ["expiry", { expiresAt: 0 }, { expires_at: 0 }]
  ];
  // The webhook must not look at these: a completed session has no client secret.
  const routeOnly: Array<[string, Partial<Session>]> = [
    ["mode of the account", { livemode: true }],
    ["missing client secret", { clientSecret: null }],
    ["client secret of another session", { clientSecret: "cs_test_other_secret_mock" }],
    ["hosted page", { url: "https://checkout.stripe.test/hosted" }]
  ];
  const routeDifferences = [...differences.map(([name, difference]) => [name, difference] as const), ...routeOnly];
  const answerWith = (difference: Partial<Session>) => {
    const create = stripe.create.bind(stripe);
    vi.spyOn(stripe, "create").mockImplementation((...request) => {
      const session = create(...request);
      return Object.assign(session, difference, { metadata: { ...session.metadata, ...difference.metadata } });
    });
  };

  it.each(routeDifferences)("is an unconfirmed create when its %s differs", async (_name, difference) => {
    answerWith(difference);
    expect(await ask()).toEqual(creationFailed);
    expect(checkouts()).toMatchObject([{
      status: "FAILED", stripe_session_id: null, creation_outcome_class: "AMBIGUOUS"
    }]);
  });

  it.each(routeDifferences)("is not found by its id when its %s differs", async (_name, difference) => {
    const session = await openUnattached();
    Object.assign(session, difference, { metadata: { ...session.metadata, ...difference.metadata } });
    expect(await status()).toEqual(notFound);
    expect(recoveryReads()).toEqual(["STATUS_RECOVERY COMPLETE"]);
    expect(checkouts()).toMatchObject([{ status: "CREATING", stripe_session_id: null }]);
  });

  it.each(differences)("rejects the event that would attach it when its %s differs", async (_name, _difference, raw) => {
    await openUnattached();
    expect(await complete(raw)).toEqual({ status: 500, code: "checkout_identity_mismatch" });
    expect(checkouts()).toMatchObject([{ status: "CREATING", stripe_session_id: null }]);
  });

  it.each(differences)("judges the event for an attached session when its %s differs", async (name, _difference, raw) => {
    await ask();
    // Only attaching needs the expiry.
    expect(await complete(raw)).toEqual(
      name === "expiry" ? { status: 200, code: null } : { status: 500, code: "checkout_identity_mismatch" }
    );
  });

  it("accepts a completed event whatever its client secret and url say", async () => {
    await openUnattached();
    expect(await complete({ client_secret: null, url: "https://checkout.stripe.test/hosted" }))
      .toEqual({ status: 200, code: null });
    expect(checkouts()).toMatchObject([{ status: "COMPLETE", stripe_session_id: stripe.sessions[0].id }]);
  });

  it("names a reservation it does not have, and one made in the other mode", async () => {
    await openUnattached();
    expect(await complete({ client_reference_id: other, metadata: { checkout_id: other } }))
      .toEqual({ status: 500, code: "checkout_not_found" });
    database.exec("UPDATE stripe_checkout_sessions SET livemode = 1");
    expect(await complete()).toEqual({ status: 500, code: "event_mode_mismatch" });
    // The mode is judged before the rest of the identity.
    expect(await complete({ amount_total: 1 })).toEqual({ status: 500, code: "event_mode_mismatch" });
  });

  it("treats a gift of unspecified type as an offering in events only", async () => {
    const session = await openUnattached();
    // As a row from before gift types. A trigger keeps a known type from being forgotten.
    database.exec("DROP TRIGGER stripe_checkout_sessions_prevent_gift_type_downgrade; UPDATE stripe_checkout_sessions SET gift_type = 'UNSPECIFIED'");
    session.metadata.gift_type = "offering";
    expect(await status()).toEqual(notFound);
    expect(await complete({ metadata: { gift_type: "offering" } })).toEqual({ status: 500, code: "checkout_gift_type_invalid" });
    expect(checkouts()).toMatchObject([{ status: "COMPLETE", stripe_session_id: session.id }]);
  });
});

describe("finding a Checkout by its session", () => {
  const open = {
    status: 200,
    body: {
      status: "OPEN", frequency: "ONCE", giftType: "TITHE", amountCents: 5000, currency: "usd",
      canManageRecurring: false, recurringStatus: null
    }
  };

  it("answers from the Checkout it is attached to, even with Stripe unconfigured", async () => {
    await ask();
    expect(await status(stripe.sessions[0].id, { APP_ENV: "elsewhere" })).toEqual(open);
    expect(recoveryReads()).toEqual([]);
  });

  it("attaches a session Stripe confirms", async () => {
    const session = await openUnattached();
    expect(await status(session.id, { APP_ENV: "elsewhere" })).toEqual(notFound);
    expect(await status()).toEqual(open);
    expect(recoveryReads()).toEqual(["STATUS_RECOVERY COMPLETE"]);
    expect(checkouts()).toMatchObject([{ status: "OPEN", stripe_session_id: session.id }]);
  });

  it("finds nothing when Stripe does not answer, or the session has no reservation", async () => {
    await openUnattached();
    stripe.failNextRetrieve("timeout");
    expect(await status()).toEqual(notFound);
    expect(recoveryReads()).toEqual(["STATUS_RECOVERY FAILED"]);
    database.exec("DELETE FROM stripe_checkout_sessions");
    expect(await status()).toEqual(notFound);
    expect(recoveryReads()).toEqual(["STATUS_RECOVERY FAILED", "STATUS_RECOVERY COMPLETE"]);
  });

  it("refuses to take over a reservation that already has another session", async () => {
    const session = await openUnattached();
    database.exec("UPDATE stripe_checkout_sessions SET stripe_session_id = 'cs_test_another_session'");
    expect(await status(session.id)).toEqual(notFound);
  });

  it("reads one session once at a time", async () => {
    await openUnattached();
    let rival: unknown;
    d1.pauseBefore(/UPDATE stripe_provider_recovery_reads\s+SET status = \?/, async () => { rival = await status(); });
    expect(await status()).toEqual(open);
    expect(rival).toEqual(recoveryInProgress);
  });
});

// Each case runs a whole rival request just before one statement of the donor's own, for
// every statement it sends, so no interleaving of the two depends on timing.
describe("one gift opens one session at most", () => {
  const before: Record<string, () => Promise<unknown>> = {
    "nothing": async () => undefined,
    "a rejection": () => failedAsk("rejected"),
    "no answer": () => failedAsk("timeout"),
    "a lost answer": () => failedAsk("timeout", true),
    "a refusal for rate": () => failedAsk("rate_limited"),
    "an abandoned attempt": async () => { await openUnattached(); abandonAttempt(); },
    "a lost answer and a rejection": async () => { await failedAsk("timeout", true); await failedAsk("rejected"); },
    "a lost answer and no answer": async () => { await failedAsk("timeout", true); await failedAsk("timeout"); },
    "an abandoned attempt and a rejection": async () => {
      await openUnattached();
      abandonAttempt();
      await failedAsk("rejected");
    },
    "an open Checkout": () => ask()
  };
  const answers: Record<string, () => void> = {
    "answers": () => undefined,
    "rejects": () => stripe.failNextCreate("rejected"),
    "loses its answer": () => stripe.failNextCreate("timeout", { afterOpening: true })
  };
  const rivals: Record<string, () => Promise<unknown>> = {
    "the same request": () => ask(),
    "its completed event": async () => { if (stripe.sessions[0]) await complete(); },
    "a status recovery": async () => { if (stripe.sessions[0]) await status(); }
  };
  const cases = Object.keys(before).flatMap((history) => Object.keys(answers)
    .map((answer) => [history, answer] as const));

  async function arrange(history: string, answer: string): Promise<number> {
    database.close();
    openWorld();
    await before[history]();
    answers[answer]();
    return d1.statements.length;
  }

  async function statementsOfOneRequest(history: string, answer: string): Promise<number> {
    const sent = await arrange(history, answer);
    await ask();
    return d1.statements.length - sent;
  }

  async function expectOneSession(context: string): Promise<void> {
    abandonAttempt();
    const last = await ask();
    expect(stripe.sessions.length, context).toBeLessThanOrEqual(1);
    if (last.status < 300) expect(last, context).toMatchObject({ body: clientBody() });
  }

  describe.each(Object.keys(rivals))("while %s runs", (rival) => {
    it.each(cases)("after %s, when Stripe %s", async (history, answer) => {
      const steps = await statementsOfOneRequest(history, answer);
      expect(steps).toBeGreaterThan(0);
      for (let step = 1; step <= steps; step += 1) {
        await arrange(history, answer);
        let sent = 0;
        d1.pauseBefore(() => (sent += 1) === step, rivals[rival]);
        const context = `before statement ${step} of ${steps}`;
        const own = await ask();
        if (own.status < 300) expect(own, context).toMatchObject({ body: clientBody() });
        await expectOneSession(context);
      }
    });
  });

  it.each(cases)("when a statement fails after %s and Stripe %s", async (history, answer) => {
    const steps = await statementsOfOneRequest(history, answer);
    for (let step = 1; step <= steps; step += 1) {
      await arrange(history, answer);
      let sent = 0;
      d1.failOn(() => (sent += 1) === step);
      await ask();
      await expectOneSession(`failing statement ${step} of ${steps}`);
    }
  });

  // The rejection says nothing about the earlier attempt, which did open a session.
  it.each(["a lost answer", "an abandoned attempt"])("keeps the first key when Stripe rejects a retry after %s", async (history) => {
    await arrange(history, "rejects");
    expect(await ask()).toEqual(creationFailed);
    expect(checkouts()).toMatchObject([{ status: "FAILED", creation_outcome_class: "AMBIGUOUS", idempotency_generation: 1 }]);
    expect(await ask()).toEqual({ status: 201, body: clientBody() });
    expect(stripe.createKeys).toEqual([firstKey, firstKey, firstKey]);
    expect(stripe.sessions).toHaveLength(1);
  });

  it("stops asking Stripe when an unclear create is followed by rejections only", async () => {
    await failedAsk("timeout", true);
    await failedAsk("rejected");
    await failedAsk("rejected");
    expect(await ask()).toEqual(indeterminate);
    expect(stripe.createKeys).toEqual([firstKey, firstKey, firstKey]);
    expect(await complete()).toEqual({ status: 200, code: null });
    expect(await ask()).toEqual(unavailable);
  });

  it("keeps the new key when the retry after a clear rejection is unclear", async () => {
    await failedAsk("rejected");
    await failedAsk("timeout", true);
    await ask();
    expect(stripe.createKeys).toEqual([firstKey, secondKey, secondKey]);
    expect(stripe.sessions).toHaveLength(1);
  });

  // The donor holds the session although storing it failed, and a later attempt was unclear.
  it("returns the session a status read found after an unclear create", async () => {
    await openUnattached();
    abandonAttempt();
    await failedAsk("timeout");
    expect(await status()).toMatchObject({ status: 200, body: { status: "OPEN" } });
    expect(await ask()).toEqual({ status: 200, body: clientBody() });
    expect(stripe.createKeys).toEqual([firstKey, firstKey]);
  });

  it("settles a gift whose completed event arrives while its session is being attached", async () => {
    d1.pauseBefore(/SET stripe_session_id = \?/, () => complete());
    expect(await ask()).toEqual({ status: 201, body: clientBody() });
    expect(checkouts()).toMatchObject([{ status: "COMPLETE", stripe_session_id: stripe.sessions[0].id }]);
    expect(await ask()).toEqual(unavailable);
    expect(stripe.createKeys).toEqual([firstKey]);
  });
});

interface Answer { status: number; body: Record<string, unknown> }

async function ask(body: Parameters<typeof requestCheckout>[1] = gift): Promise<Answer> {
  const { response, body: answer } = await requestCheckout(workerEnv, body);
  if (response.status !== 500 && answer.error !== "stripe_unavailable") {
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  }
  return { status: response.status, body: answer };
}

async function failedAsk(failure: MockStripeFailure, afterOpening = false): Promise<void> {
  stripe.failNextCreate(failure, { afterOpening });
  expect(await ask()).toEqual(creationFailed);
}

async function status(sessionId = stripe.sessions[0].id, values: Partial<Env> = {}): Promise<Answer> {
  const response = await worker.fetch(new Request(`${stripeTestOrigin}/api/donations/stripe/session/${sessionId}`, {
    headers: { "CF-Connecting-IP": "203.0.113.50" }
  }), { ...workerEnv, ...values });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

// Stripe has the session, but the answer never reached the reservation.
async function openUnattached(): Promise<MockStripeAccount["sessions"][number]> {
  await ask();
  database.exec(`UPDATE stripe_checkout_sessions SET status = 'CREATING', stripe_session_id = NULL, expires_at = NULL`);
  return stripe.sessions[0];
}

function abandonAttempt(): void {
  database.exec("UPDATE stripe_checkout_sessions SET updated_at = '2000-01-01T00:00:00.000Z' WHERE status = 'CREATING'");
}

async function complete(change: Record<string, unknown> = {}): Promise<{ status: number; code: unknown }> {
  const reserved = database.prepare("SELECT id FROM stripe_checkout_sessions").get()!;
  const session = checkoutSession({
    id: stripe.sessions[0].id,
    checkoutId: String(reserved.id),
    amountCents: 5000,
    frequency: "once",
    paymentIntentId: "pi_fixture"
  });
  const id = `evt_completed_${events += 1}`;
  const response = await sendSignedWebhook(workerEnv, stripeEvent(id, "checkout.session.completed", {
    ...session,
    ...change,
    metadata: { ...session.metadata as object, ...change.metadata as object }
  }));
  const event = database.prepare("SELECT failure_code FROM stripe_webhook_events WHERE id = ?").get(id)!;
  return { status: response.status, code: event.failure_code };
}

function clientBody(): Record<string, unknown> {
  const { id, clientSecret } = stripe.sessions[0];
  return { sessionId: id, clientSecret, publishableKey: "pk_test_mock", mock: true };
}

function checkouts(): Array<Record<string, unknown>> {
  return database.prepare(
    `SELECT status, stripe_session_id, creation_outcome_class, creation_attempt_count, idempotency_generation, error_code
       FROM stripe_checkout_sessions`
  ).all().map((row) => ({ ...row }));
}

function recoveryReads(): string[] {
  return database.prepare(
    "SELECT kind || ' ' || status AS read FROM stripe_provider_recovery_reads ORDER BY rowid"
  ).all().map((row) => String(row.read));
}
