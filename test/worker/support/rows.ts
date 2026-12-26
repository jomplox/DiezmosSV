import { createHash } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { indexDteDocument } from "../../../src/worker/storage/repository/dteDocuments";
import type { DteDocumentRecord } from "../../../src/worker/types";
import { sqliteD1 } from "./sqliteD1";

// For a test that states exact rows: ids it asserts on, or a state the Worker leaves behind
// only after a crash, or that an older version wrote. `seed.ts` covers the ordinary ones.
// SQLite still checks every constraint and foreign key, so a row goes in after the rows it
// refers to. Rows here are frozen copies: assigning to one throws, since it would not reach the
// database.

/** Inserts `row` as given and returns it. Columns it leaves out get the table's defaults. */
export function insertRow<Row extends object>(database: DatabaseSync, table: string, row: Row): Row {
  const columns = Object.keys(row);
  database
    .prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
    .run(...(Object.values(row) as SQLInputValue[]));
  return Object.freeze(row);
}

/** Inserts a CDE and, unless the database already has it, the Wompi event it was issued for. */
export function insertDocument(database: DatabaseSync, document: DteDocumentRecord): DteDocumentRecord {
  const eventId = document.wompi_event_id;
  if (eventId && !database.prepare("SELECT 1 FROM wompi_events WHERE id = ?").get(eventId)) {
    const [, , controlPrefix, sequence] = document.numero_control.split("-");
    insertRow(database, "wompi_events", {
      id: eventId,
      transaction_id: `transaction_${eventId}`,
      environment: document.environment,
      result: "ExitosaAprobada",
      amount_cents: document.amount_cents,
      raw_body: "{}",
      processed_at: document.created_at,
      created_document_id: document.id,
      issuance_status: "DOCUMENT_CREATED",
      control_prefix: controlPrefix,
      control_sequence: Number(sequence),
      reserved_numero_control: document.numero_control,
      reserved_codigo_generacion: document.codigo_generacion
    });
  }
  return insertRow(database, "dte_documents", document);
}

/** Adds every stored CDE to the search index, as the Worker does when it stores one. */
export async function indexDocuments(database: DatabaseSync): Promise<void> {
  const d1 = sqliteD1(database);
  for (const document of storedRows<DteDocumentRecord>(database, "dte_documents")) {
    await indexDteDocument(d1, document);
  }
}

/**
 * Makes `Authorization: Bearer test-token` a session of the account `user_<role>`, creating it
 * if needed. A second call hands the token to another account.
 */
export function openSession(
  database: DatabaseSync,
  role: "VIEWER" | "OPERATOR" | "ADMIN" | "OWNER",
  user: { id?: string; email?: string; name?: string } = {}
): void {
  const name = role.toLowerCase();
  const { id = `user_${name}`, email = `${name}@example.org` } = user;
  database.prepare(
    `INSERT INTO users (id, email, name, role, password_hash, password_salt) VALUES (?, ?, ?, ?, 'hash', 'salt')
     ON CONFLICT (id) DO NOTHING`
  ).run(id, email, user.name ?? role[0] + name.slice(1), role);
  const tokenHash = createHash("sha256").update("test-token").digest("hex");
  database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
  insertRow(database, "sessions", {
    id: `session_${id}`,
    user_id: id,
    token_hash: tokenHash,
    expires_at: "2099-01-01T00:00:00.000Z"
  });
}

/** Changes columns of one row, as another request or an earlier run would have. */
export function updateRow(database: DatabaseSync, table: string, id: string, changes: Record<string, unknown>): void {
  const { changes: updated } = database
    .prepare(`UPDATE ${table} SET ${Object.keys(changes).map((column) => `${column} = ?`).join(", ")} WHERE id = ?`)
    .run(...(Object.values(changes) as SQLInputValue[]), id);
  if (updated !== 1) throw new Error(`${table} has no row ${id}`);
}

/** Every row of `table` as it stands now, in the order they were inserted. */
export function storedRows<Row = Record<string, any>>(database: DatabaseSync, table: string): Row[] {
  return database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row) => Object.freeze({ ...row })) as Row[];
}

/** The row as it stands now. Fails when the table has none with that id. */
export function storedRow<Row = Record<string, any>>(database: DatabaseSync, table: string, id: string): Row {
  const row = database.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
  if (!row) throw new Error(`${table} has no row ${id}`);
  return Object.freeze({ ...row }) as Row;
}

/** Sets the control number the next CDE of that ambiente and point of sale takes. */
export function setNextSequence(database: DatabaseSync, value: number, environment = "00", prefix = "M001P004"): void {
  database.prepare(
    `INSERT INTO document_sequences (environment, control_prefix, next_value) VALUES (?, ?, ?)
     ON CONFLICT (environment, control_prefix) DO UPDATE SET next_value = excluded.next_value`
  ).run(environment, prefix, value);
}

/**
 * The control number the next CDE of that ambiente and point of sale takes, for 2026 or earlier.
 * It fails when a later year has a counter, since a number taken there would not show.
 */
export function nextSequence(database: DatabaseSync, environment = "00", prefix = "M001P004"): number {
  const later = database
    .prepare("SELECT control_prefix FROM document_sequences WHERE environment = ? AND control_prefix LIKE ? || '@%'")
    .get(environment, prefix);
  if (later) throw new Error(`a number was taken from ${later.control_prefix}: fix the date in this test`);
  const row = database
    .prepare("SELECT next_value FROM document_sequences WHERE environment = ? AND control_prefix = ?")
    .get(environment, prefix);
  return Number(row?.next_value ?? 1);
}
