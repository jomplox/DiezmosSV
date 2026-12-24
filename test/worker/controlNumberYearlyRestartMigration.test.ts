import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { controlNumber, PREFIX } from "./support/controlSeriesFixtures";
import { migratedDatabaseThrough } from "./support/migratedDatabase";

const migrationSql = readFileSync(
  resolve(import.meta.dirname, "../../migrations/0053_control_number_yearly_restart.sql"),
  "utf8"
);
const CDE_COUNT = 400;

// 0053 replaces these and adds the last two; every other schema object must survive as is.
const CHANGED_OBJECTS = [
  "dte_documents",
  "reserve_wompi_document_identifiers",
  "uq_fiscal_corrections_reserved_numero"
];
const NEW_OBJECTS = ["trg_control_series_skip_used", "uq_dte_documents_control_year"];

type Row = Record<string, unknown>;

function rows(database: DatabaseSync, sql: string): Row[] {
  return database.prepare(sql).all() as Row[];
}

function contents(database: DatabaseSync): Record<string, Row[]> {
  const tables = rows(database, "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .map((row) => String(row.name));
  return Object.fromEntries(tables.map((table) => [table, rows(database, `SELECT * FROM ${table}`)]));
}

function schema(database: DatabaseSync): Record<string, unknown> {
  return Object.fromEntries(
    rows(database, "SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name")
      .map((row) => [String(row.name), row.sql])
  );
}

function shape(database: DatabaseSync): Row[][] {
  return ["table_info", "foreign_key_list"].map((pragma) => rows(database, `PRAGMA ${pragma}(dte_documents)`));
}

// A year of issuance: Wompi and direct CDEs, receipts, reservations, corrections,
// invalidations, and the contingency cycle period -> event -> CDE -> period.
function seedProductionShape(database: DatabaseSync): void {
  const run = (sql: string, ...values: Array<string | number | null>) => database.prepare(sql).run(...values);
  run(`INSERT INTO contingency_periods (id, environment, status, reason, tipo_contingencia, started_at)
       VALUES ('period', '00', 'CLOSED', 'MH fuera de servicio', 1, '2026-03-01T00:00:00.000Z')`);
  run(`INSERT INTO contingency_batches (id, contingency_period_id, environment, id_envio, status)
       VALUES ('batch', 'period', '00', 'envio', 'DONE')`);
  for (let n = 1; n <= CDE_COUNT; n += 1) {
    const fecEmi = `2026-${String(1 + (n % 12)).padStart(2, "0")}-15`;
    const environment = n % 2 === 0 ? "01" : "00";
    const wompiEventId = n % 3 === 0 ? null : `event_${n}`;
    if (wompiEventId) {
      run(
        `INSERT INTO wompi_events (
           id, transaction_id, environment, result, amount_cents, raw_body, created_document_id,
           control_prefix, control_sequence, reserved_numero_control, reserved_codigo_generacion
         ) VALUES (?, ?, ?, 'ExitosaAprobada', 2500, '{}', ?, ?, ?, ?, ?)`,
        wompiEventId, `tx_${n}`, environment, `doc_${n}`, PREFIX, n, controlNumber(n), `CODIGO-${n}`
      );
    }
    const status = n % 10 === 0 ? "INVALIDATED" : n % 25 === 1 ? "REJECTED" : "ACCEPTED";
    run(
      `INSERT INTO dte_documents (
         id, wompi_event_id, environment, codigo_generacion, numero_control, status, plain_json, signed_jws,
         donor_email, donor_name, amount_cents, issued_at, contingency_period_id, transmission_claim_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      `doc_${n}`, wompiEventId, environment, `CODIGO-${n}`, controlNumber(n), status,
      JSON.stringify({ identificacion: { fecEmi, numeroControl: controlNumber(n) }, relleno: "ñ".repeat(200) }),
      `jws.${n}`, `donor${n}@example.org`, 100 * n, `${fecEmi}T18:00:00.000Z`,
      n % 50 === 0 ? "period" : null, n % 7 === 0 ? `claim_${n}` : null
    );
    run("INSERT INTO email_deliveries (id, document_id, to_email, status, email_type) VALUES (?, ?, ?, 'SENT', 'dteReceipt')",
      `mail_${n}`, `doc_${n}`, `donor${n}@example.org`);
    if (n % 10 === 0) {
      run(
        `INSERT INTO dte_events (id, document_id, event_type, environment, codigo_generacion, status, plain_json)
         VALUES (?, ?, 'INVALIDACION', ?, ?, 'ACCEPTED', '{}')`,
        `invalidation_${n}`, `doc_${n}`, environment, `EVENTO-${n}`
      );
    }
    if (n % 50 === 0) {
      run(
        `INSERT INTO contingency_batch_lines (id, batch_id, contingency_period_id, document_id, line_no, status, codigo_generacion)
         VALUES (?, 'batch', 'period', ?, ?, 'ACCEPTED', ?)`,
        `line_${n}`, `doc_${n}`, n, `CODIGO-${n}`
      );
    }
    if (n % 25 === 1) {
      run(
        `INSERT INTO fiscal_corrections (
           id, request_id, request_payload_sha256, attempt_number, target_kind, document_id, environment, status,
           before_receptor_json, corrected_receptor_json, changed_fields_json, source_document_snapshot_json,
           processing_claim_id, created_by, reserved_control_prefix, reserved_control_sequence,
           reserved_codigo_generacion, reserved_numero_control
         ) VALUES (?, ?, 'sha', 1, 'DTE_DOCUMENT', ?, ?, 'REJECTED', '{}', '{}', '[]', '{}', 'claim', 'user_operator', ?, ?, ?, ?)`,
        `correction_${n}`, `request_${n}`, `doc_${n}`, environment, PREFIX, 1000 + n, `CORRECCION-${n}`, controlNumber(1000 + n)
      );
    }
  }
  run(
    `INSERT INTO fiscal_corrections (
       id, request_id, request_payload_sha256, attempt_number, target_kind, wompi_event_id, environment, status,
       before_receptor_json, corrected_receptor_json, changed_fields_json, processing_claim_id, created_by
     ) VALUES ('correction_event', 'request_event', 'sha', 1, 'WOMPI_EVENT', 'event_1', '00', 'ACCEPTED', '{}', '{}', '[]', 'claim', 'user_operator')`
  );
  run(`INSERT INTO dte_events (id, document_id, event_type, environment, codigo_generacion, status, plain_json)
       VALUES ('contingency', NULL, 'CONTINGENCIA', '00', 'EVENTO-C', 'ACCEPTED', '{}')`);
  run("UPDATE contingency_periods SET event_id = 'invalidation_50' WHERE id = 'period'");
  run("INSERT INTO document_sequences VALUES ('00', ?, ?), ('01', ?, ?)", PREFIX, 2000, PREFIX, 2000);
}

function seededDatabase(): DatabaseSync {
  const database = migratedDatabaseThrough("0052");
  seedProductionShape(database);
  return database;
}

function expectMigratedIntact(database: DatabaseSync, before: ReturnType<typeof snapshot>): void {
  expect(rows(database, "PRAGMA foreign_keys")).toEqual([{ foreign_keys: 1 }]);
  expect(rows(database, "PRAGMA foreign_key_check")).toEqual([]);
  expect(rows(database, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
  expect(contents(database)).toEqual(before.contents);
  expect(shape(database)).toEqual(before.shape);

  const after = schema(database);
  for (const name of NEW_OBJECTS) {
    expect(after[name]).toEqual(expect.any(String));
    delete after[name];
  }
  for (const name of CHANGED_OBJECTS) {
    expect(after[name]).not.toEqual(before.schema[name]);
    after[name] = before.schema[name];
  }
  expect(after).toEqual(before.schema);
}

function snapshot(database: DatabaseSync) {
  return { contents: contents(database), schema: schema(database), shape: shape(database) };
}

// Prepares one statement at a time, because semicolons also appear inside triggers.
function* statements(database: DatabaseSync): Generator<string> {
  let rest = migrationSql.trim();
  while (rest) {
    const { sourceSQL } = database.prepare(rest);
    yield sourceSQL;
    rest = rest.slice(sourceSQL.length).trim();
  }
}

describe("0053 control number yearly restart", () => {
  it("keeps every row, column, index and reference when applied as one transaction", () => {
    const database = seededDatabase();
    const before = snapshot(database);
    expect(before.contents.dte_documents).toHaveLength(CDE_COUNT);

    database.exec("BEGIN");
    database.exec(migrationSql);
    database.exec("COMMIT");

    expectMigratedIntact(database, before);
    expect(() => database.exec("UPDATE email_deliveries SET document_id = 'nope' WHERE id = 'mail_1'"))
      .toThrow(/FOREIGN KEY constraint failed/);
  });

  // Remote D1 is not known to defer foreign keys for a whole migration (see 0014), so the
  // script must neither need it nor lose anything if it stops between two statements.
  it("holds a whole copy of every CDE and its dependants after each statement", () => {
    const database = seededDatabase();
    const before = snapshot(database);
    const kept = ["dte_documents", "email_deliveries", "fiscal_corrections", "contingency_batch_lines"];

    let applied = 0;
    for (const statement of statements(database)) {
      database.exec(statement);
      applied += 1;
      const now = contents(database);
      for (const table of kept) {
        const whole = [now[table], now[`${table}_pre0053`]].some(
          (copy) => JSON.stringify(copy) === JSON.stringify(before.contents[table])
        );
        expect(whole, `${table} tras la sentencia ${applied}`).toBe(true);
      }
      expect(rows(database, "PRAGMA foreign_key_check")).toEqual([]);
    }

    expect(applied).toBeGreaterThan(30);
    expectMigratedIntact(database, before);
  });

  it("rolls back whole when a statement fails", () => {
    const database = seededDatabase();
    // A CDE whose JSON cannot be read has no year, so the unique index refuses it.
    database.exec("UPDATE dte_documents SET plain_json = '{' WHERE id = 'doc_9'");
    const before = snapshot(database);

    database.exec("BEGIN");
    expect(() => database.exec(migrationSql)).toThrow(/malformed JSON/);
    database.exec("ROLLBACK");

    expect(snapshot(database)).toEqual(before);
  });
});
