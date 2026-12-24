import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/types";
import { utf8Bytes } from "../../src/worker/utils/encoding";
import { setClock } from "./support/controlSeriesFixtures";
import { advancedCdeDraft, emisorConfig } from "./support/dteFixtures";
import { migratedDatabase } from "./support/migratedDatabase";
import { sqliteD1 } from "./support/sqliteD1";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";
import { sha256Hex } from "./support/workerFetchHelpers";

installWorkerFetchGlobals();

// The counter's key depends on the year.
beforeEach(() => setClock("2026-08-02T15:00:00.000Z"));
afterEach(() => vi.useRealTimers());

const validInput = {
  amount: "10",
  donorName: "Example Person",
  donorDocument: "100000001",
  donorEmail: "donor@example.org",
  donorPhone: "70000001"
};

describe("CDE rápido control numbers", () => {
  it.each([
    ["a bad DUI", { donorDocument: "1" }],
    ["a zero amount", { amount: "0" }],
    ["an invalid amount", { amount: "abc" }],
    ["an amount that rounds to zero", { amount: "0.004" }]
  ])("uses no control number when the request has %s", async (_case, invalid) => {
    const database = migratedDatabase();
    try {
      await seedOperatorSession(database);
      expect(sequences(database)).toEqual([]);

      const rejected = await createQuickCde(database, { ...validInput, ...invalid });

      expect(rejected.status).toBe(400);
      expect(((await rejected.json()) as { error?: string }).error).toBe("invalid_test_payload");
      expect(sequences(database)).toEqual([]);

      const created = await createQuickCde(database, validInput);

      expect(created.status).toBe(202);
      expect(controlNumbers(database)).toEqual(["DTE-15-M001P004-000000000000001"]);
      expect(sequences(database)).toEqual([{ environment: "00", control_prefix: "M001P004", next_value: 2 }]);
    } finally {
      database.close();
    }
  });
});

describe("advanced CDE control numbers", () => {
  it("uses no control number when the draft total is zero", async () => {
    const database = migratedDatabase();
    try {
      await seedOperatorSession(database);
      database.prepare("UPDATE users SET role = 'OWNER' WHERE id = 'user_operator'").run();
      const draft = advancedCdeDraft();

      const rejected = await createAdvancedCde(database, {
        ...draft,
        resumen: { ...(draft.resumen as Record<string, unknown>), valorTotal: 0 }
      });

      expect({ status: rejected.status, sequences: sequences(database) }).toEqual({ status: 400, sequences: [] });
      expect(((await rejected.json()) as { error?: string }).error).toBe("invalid_advanced_cde");

      const created = await createAdvancedCde(database, draft);

      expect(created.status).toBe(202);
      expect(controlNumbers(database)).toEqual(["DTE-15-M001P004-000000000000001"]);
    } finally {
      database.close();
    }
  });
});

function createQuickCde(database: DatabaseSync, body: Record<string, unknown>): Promise<Response> {
  return postCde(database, "/api/test/dte", body);
}

function createAdvancedCde(database: DatabaseSync, draft: Record<string, unknown>): Promise<Response> {
  return postCde(database, "/api/test/dte/advanced", { draft });
}

function postCde(database: DatabaseSync, path: string, body: Record<string, unknown>): Promise<Response> {
  return worker.fetch(
    new Request(`https://example.org${path}`, {
      method: "POST",
      headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
      body: JSON.stringify(body)
    }),
    {
      DB: sqliteD1(database),
      ISSUANCE_QUEUE: { send: async () => undefined },
      APP_ENV: "local",
      MOCK_EXTERNAL_SERVICES: "true",
      EMISOR_CONFIG_JSON: JSON.stringify(emisorConfig())
    } as unknown as Env
  );
}

async function seedOperatorSession(database: DatabaseSync): Promise<void> {
  database
    .prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ('session_1', 'user_operator', ?, '2099-01-01T00:00:00.000Z')")
    .run(await sha256Hex(utf8Bytes("test-token")));
}

function sequences(database: DatabaseSync): unknown[] {
  return database.prepare("SELECT environment, control_prefix, next_value FROM document_sequences").all().map((row) => ({ ...row }));
}

function controlNumbers(database: DatabaseSync): unknown[] {
  return database.prepare("SELECT numero_control FROM dte_documents").all().map((row) => row.numero_control);
}
