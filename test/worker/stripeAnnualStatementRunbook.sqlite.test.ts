import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sendStripeAnnualStatements } from "../../src/worker/services/stripeAnnualStatement";
import { Repository } from "../../src/worker/storage/repository";
import { env } from "./support/env";
import { migratedDatabase } from "./support/migratedDatabase";
import { insertRow, storedRows, updateRow } from "./support/rows";
import { sqliteD1 } from "./support/sqliteD1";

// Runs the commands of docs/stripe-us-giving.md as they stand there, on statements that the
// real sending code left stuck, and then sends again from the same code.

const TABLE = "stripe_annual_statement_deliveries";
const EXAMPLE_ID = "stripe_annual_statement_11111111-1111-4111-8111-111111111111";
const ACCEPTED = 1;
const NOT_ACCEPTED = 2;
const ONE_MORE_SEND = 3;

let database: DatabaseSync;
let providerSend: ReturnType<typeof vi.fn>;

beforeEach(() => {
  database = migratedDatabase();
  insertRow(database, "stripe_checkout_sessions", {
    id: "checkout_1",
    request_id: "request_1",
    request_fingerprint: "fingerprint_1",
    frequency: "ONCE",
    gift_type: "TITHE",
    amount_cents: 10_000,
    livemode: 0,
    status: "COMPLETE",
    payment_status: "PAID"
  });
  insertRow(database, "stripe_gifts", {
    id: "gift_1",
    source_type: "PAYMENT_INTENT",
    source_id: "pi_1",
    checkout_id: "checkout_1",
    stripe_payment_intent_id: "pi_1",
    payment_method_type: "legacy_stripe",
    frequency: "ONCE",
    gift_type: "TITHE",
    amount_cents: 10_000,
    donor_name: "Ana",
    donor_email: "ana@example.org",
    settled_at: "2025-06-01T12:00:00.000Z",
    status: "PAID"
  });
  providerSend = vi.fn(async () => ({ messageId: "accepted-by-provider" }));
});

afterEach(() => {
  vi.restoreAllMocks();
  database.close();
});

const undelivered = () => Object.assign(new Error("delivery failed"), { code: "E_DELIVERY_FAILED" });

async function send() {
  const db = sqliteD1(database);
  const workerEnv = env(db, {
    APP_ENV: "local",
    STRIPE_MOCK_MODE: "1",
    MOCK_EXTERNAL_SERVICES: "false",
    EMAIL_FROM: "sender@example.org",
    EMAIL: { send: providerSend } as unknown as SendEmail
  });
  const { sent, skipped, held, failed, review } = await sendStripeAnnualStatements(
    workerEnv, new Repository(db), 2025, false, "user_operator", { donor: "ana@example.org", now: "2026-01-10T12:00:00.000Z" }
  );
  return { sent, skipped, held, failed, review };
}

const outcome = (name: "sent" | "skipped" | "held" | "failed" | "review") => ({ sent: 0, skipped: 0, held: 0, failed: 0, review: 0, [name]: 1 });

function commands(): string[] {
  const guide = readFileSync("docs/stripe-us-giving.md", "utf8");
  const section = guide.slice(guide.indexOf("### Constancia anual sin resultado conocido")).split(/\n## /)[0];
  return [...section.matchAll(/--command "([^"]*)"/g)].map(([, sql]) => sql);
}

const stuck = () => database.prepare(commands()[0]).all() as Array<{ id: string; status: string; failure_code: string | null }>;

/** Runs one of the documented updates and returns the rows it says it changed. */
function resolve(step: number, id: string) {
  const sql = commands()[step];
  expect(sql).toContain(`id = '${EXAMPLE_ID}'`);
  return database.prepare(sql.replace(EXAMPLE_ID, id)).all();
}

it("allows one more send of a statement the provider could not deliver", async () => {
  providerSend.mockRejectedValueOnce(undelivered());
  expect(await send()).toEqual(outcome("failed"));
  expect(await send()).toEqual(outcome("skipped"));

  const [{ id, ...row }, ...others] = stuck();
  expect(others).toEqual([]);
  expect(row).toMatchObject({ status: "FAILED", failure_code: "E_DELIVERY_FAILED", donor_email: "ana@example.org" });
  // The provider's answer is known, so neither step for an unknown one applies.
  expect(resolve(ACCEPTED, id)).toEqual([]);
  expect(resolve(NOT_ACCEPTED, id)).toEqual([]);

  expect(resolve(ONE_MORE_SEND, id)).toEqual([{ id, status: "FAILED" }]);
  expect(resolve(ONE_MORE_SEND, id)).toEqual([]);
  expect(await send()).toEqual(outcome("sent"));
  expect(await send()).toEqual(outcome("skipped"));
  expect(providerSend).toHaveBeenCalledTimes(2);
  expect(stuck()).toEqual([]);
  expect(resolve(ONE_MORE_SEND, id)).toEqual([]);
});

it.each([
  ["accepted", ACCEPTED, "SENT", "skipped", 1],
  ["did not accept", NOT_ACCEPTED, "FAILED", "sent", 2]
] as const)("records that the provider %s a statement without a known outcome", async (_answer, step, status, next, mails) => {
  providerSend.mockRejectedValueOnce(new Error("connection reset after accept"));
  expect(await send()).toEqual(outcome("review"));

  const [{ id }] = stuck();
  expect(resolve(ONE_MORE_SEND, id)).toEqual([]);
  expect(resolve(step, id)).toEqual([{ id, status }]);
  expect(resolve(step, id)).toEqual([]);
  expect(stuck()).toEqual([]);
  expect(await send()).toEqual(outcome(next));
  expect(await send()).toEqual(outcome("skipped"));
  expect(providerSend).toHaveBeenCalledTimes(mails);
});

it("finds a statement whose e-mail left and was never recorded, once its send is over", async () => {
  database.exec(
    `CREATE TRIGGER refuse_result BEFORE UPDATE OF status ON ${TABLE} WHEN OLD.dispatch_started_at IS NOT NULL
     BEGIN SELECT RAISE(ABORT, 'result unavailable'); END`
  );
  await expect(send()).rejects.toThrow("result unavailable");
  database.exec("DROP TRIGGER refuse_result");
  const [{ id }] = storedRows(database, TABLE);

  updateRow(database, TABLE, id, { lease_expires_at: "2999-01-01T00:00:00.000Z" });
  expect(await send()).toEqual(outcome("held"));
  expect(stuck()).toEqual([]);
  for (const step of [ACCEPTED, NOT_ACCEPTED, ONE_MORE_SEND]) expect(resolve(step, id)).toEqual([]);

  updateRow(database, TABLE, id, { lease_expires_at: "2026-01-10T12:05:00.000Z" });
  expect(stuck()).toMatchObject([{ id, status: "PROCESSING" }]);
  expect(resolve(ACCEPTED, id)).toEqual([{ id, status: "SENT" }]);
  expect(await send()).toEqual(outcome("skipped"));
  expect(providerSend).toHaveBeenCalledTimes(1);
});

it.each(["superseded_stale_pre_dispatch", "duplicate_sent_snapshot_suppressed"])(
  "leaves alone a statement closed as %s",
  async (failureCode) => {
    providerSend.mockRejectedValueOnce(undelivered());
    await send();
    const [{ id }] = storedRows(database, TABLE);
    updateRow(database, TABLE, id, { failure_code: failureCode });
    expect(stuck()).toEqual([]);
    expect(resolve(ONE_MORE_SEND, id)).toEqual([]);
  }
);

it("leaves alone an undelivered statement that a corrected one replaced", async () => {
  providerSend.mockRejectedValueOnce(undelivered());
  await send();
  const [{ id }] = storedRows(database, TABLE);
  updateRow(database, "stripe_gifts", "gift_1", { refunded_amount_cents: 2_500, status: "PARTIALLY_REFUNDED" });
  expect(await send()).toEqual(outcome("sent"));
  expect(stuck()).toEqual([]);
  expect(resolve(ONE_MORE_SEND, id)).toEqual([]);
});

// The sender closes such a row under another code, so this one is written by hand: the table allows it.
it("leaves alone an undelivered statement whose same figures were already sent", async () => {
  expect(await send()).toEqual(outcome("sent"));
  const [sent] = storedRows(database, TABLE);
  insertRow(database, TABLE, {
    ...sent, id: EXAMPLE_ID, revision: 2, status: "FAILED", failure_code: "E_DELIVERY_FAILED",
    provider_id_hash: null, sent_at: null
  });
  expect(stuck()).toEqual([]);
  expect(resolve(ONE_MORE_SEND, EXAMPLE_ID)).toEqual([]);
});

it("shows every statement of one donor and year", async () => {
  await send();
  const lookup = commands()[4];
  for (const example of ["'donante@example.org'", "year = 2026", "livemode = 1"]) expect(lookup).toContain(example);
  const sql = lookup.replace("donante@example.org", "ana@example.org").replace("year = 2026", "year = 2025").replace("livemode = 1", "livemode = 0");
  expect(database.prepare(sql).all()).toMatchObject([{ revision: 1, status: "SENT", retry_safe: 0 }]);
});
