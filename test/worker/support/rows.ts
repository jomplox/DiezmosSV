import type { DatabaseSync, SQLInputValue } from "node:sqlite";

// For a state the Worker leaves behind only after a crash, or that an older version wrote.
// `seed.ts` covers the ordinary ones. SQLite still checks every constraint and foreign key,
// so a row goes in after the rows it refers to.

/** Inserts `row` as given and returns it. Columns it leaves out get the table's defaults. */
export function insertRow<Row extends object>(database: DatabaseSync, table: string, row: Row): Row {
  const columns = Object.keys(row);
  database
    .prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
    .run(...(Object.values(row) as SQLInputValue[]));
  return row;
}

/** Every row of `table`, in the order they were inserted. */
export function storedRows<Row = Record<string, any>>(database: DatabaseSync, table: string): Row[] {
  return database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row) => ({ ...row })) as Row[];
}

/** The row as it stands now. Fails when the table has none with that id. */
export function storedRow<Row = Record<string, any>>(database: DatabaseSync, table: string, id: string): Row {
  const row = database.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
  if (!row) throw new Error(`${table} has no row ${id}`);
  return { ...row } as Row;
}
