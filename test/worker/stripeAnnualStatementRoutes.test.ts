import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import { env } from "./support/env";
import { migratedDatabase } from "./support/migratedDatabase";
import { openSession } from "./support/rows";
import { sqliteD1 } from "./support/sqliteD1";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";

installWorkerFetchGlobals();

describe("Stripe annual statement routes", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-07-05T12:00:00.000Z") });
  });

  afterEach(() => vi.useRealTimers());

  it("allows ADMIN and OWNER preview access while refusing lower roles", async () => {
    for (const role of ["ADMIN", "OWNER"] as const) {
      const db = migratedDatabase();
      openSession(db, role);
      const response = await worker.fetch(
        new Request("https://example.org/api/statements/stripe/annual?year=2025", {
          headers: { Authorization: "Bearer test-token" }
        }),
        env(sqliteD1(db), { STRIPE_MOCK_MODE: "1" })
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        year: 2025,
        livemode: false,
        donors: [],
        hasMore: false,
        nextCursor: null
      });
    }

    const db = migratedDatabase();
    openSession(db, "OPERATOR");
    const response = await worker.fetch(
      new Request("https://example.org/api/statements/stripe/annual?year=2025", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(sqliteD1(db), { STRIPE_MOCK_MODE: "1" })
    );
    expect(response.status).toBe(403);
  });

  it("rejects invalid years, cursors, and strict send bodies before dispatch", async () => {
    const db = migratedDatabase();
    openSession(db, "ADMIN");
    const workerEnv = env(sqliteD1(db), { STRIPE_MOCK_MODE: "1" });

    const invalidYear = await worker.fetch(
      new Request("https://example.org/api/statements/stripe/annual?year=2027", { headers: { Authorization: "Bearer test-token" } }),
      workerEnv
    );
    expect(invalidYear.status).toBe(400);

    const invalidCursor = await worker.fetch(
      new Request("https://example.org/api/statements/stripe/annual?year=2025", {
        headers: { Authorization: "Bearer test-token", "X-Preview-After": "x".repeat(321) }
      }),
      workerEnv
    );
    expect(invalidCursor.status).toBe(400);

    // A cursor is a donor key, usually an e-mail: it is refused in the URL so it cannot be logged there.
    const cursorInUrl = await worker.fetch(
      new Request("https://example.org/api/statements/stripe/annual?year=2025&after=ana%40example.org", {
        headers: { Authorization: "Bearer test-token" }
      }),
      workerEnv
    );
    expect(cursorInUrl.status).toBe(400);
    expect(await cursorInUrl.json()).toEqual({ error: "invalid_stripe_annual_statement_cursor" });

    const invalidBody = await worker.fetch(
      new Request("https://example.org/api/statements/stripe/annual/send?year=2025", {
        method: "POST",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ donor: "ana@example.org", after: "ana@example.org" })
      }),
      workerEnv
    );
    expect(invalidBody.status).toBe(400);
  });

  it("maps statement configuration and single-donor failures to safe API errors", async () => {
    const db = migratedDatabase();
    openSession(db, "ADMIN");
    const response = await worker.fetch(
      new Request("https://example.org/api/statements/stripe/annual/send?year=2025", {
        method: "POST",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ donor: "missing@example.org" })
      }),
      env(sqliteD1(db), { STRIPE_MOCK_MODE: "1" })
    );
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: "stripe_annual_statement_donor_not_found" });
  });

  it("returns the Stripe service bulk result through the authenticated send route", async () => {
    const db = migratedDatabase();
    openSession(db, "ADMIN");
    const response = await worker.fetch(
      new Request("https://example.org/api/statements/stripe/annual/send?year=2025", {
        method: "POST",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: "{}"
      }),
      env(sqliteD1(db), { STRIPE_MOCK_MODE: "1" })
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      year: 2025,
      livemode: false,
      mode: "bulk",
      processed: 0,
      sent: 0,
      review: 0,
      hasMore: false,
      nextCursor: null
    });
    expect(db.prepare("SELECT summary FROM audit_logs WHERE action = 'STRIPE_ANNUAL_STATEMENTS_RUN'").get()).toEqual({
      summary: "Tanda de constancias de EE. UU. 2025: 0 enviadas, 0 omitidas, 0 con otro envío en curso o sin confirmar, 0 fallidas, 0 en revisión"
    });
  });
});
