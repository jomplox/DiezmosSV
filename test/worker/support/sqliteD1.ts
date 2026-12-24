import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { onTestFinished } from "vitest";

/**
 * Cloudflare D1 on node:sqlite, for tests that must run the Worker's real SQL.
 * `sqliteD1.test.ts` states the behaviour it shares with D1.
 *
 * Where it stops short of D1:
 * - `meta` holds `changes`, `last_row_id` and `changed_db` only: no timings, sizes or row counts.
 * - D1 ends an error message with the SQLite code (`: SQLITE_CONSTRAINT (extended: …)`); this does not.
 * - D1's 50-byte LIKE pattern, 5-term compound SELECT, 100-column and 100 KB limits are not enforced.
 * - `prepare` takes one statement, `exec` accepts transaction control, and `withSession` and
 *   `dump` are missing.
 */
export class SqliteD1 {
  /**
   * Every statement sent, in order, with its SQL and bound values. It includes one that
   * failed and one a pause's action sent, not one only prepared nor what `exec` ran.
   */
  readonly statements: SqliteStatement[] = [];
  readonly database = {
    prepare: (sql: string) => new SqliteStatement(this, sql),
    batch: (statements: SqliteStatement[]) => this.batch(statements),
    exec: (sql: string) => this.exec(sql)
  } as unknown as D1Database;

  private readonly pauses: Pause[] = [];
  private readonly faults: Fault[] = [];
  // Set for whatever a pause's action starts, and for nothing else running at the time.
  private readonly insideAction = new AsyncLocalStorage<true>();
  private readonly counters: StatementSync;

  constructor(private readonly sqlite: DatabaseSync) {
    this.counters = sqlite.prepare("SELECT total_changes() AS changes, last_insert_rowid() AS rowid");
  }

  /**
   * Awaits `action` before the next matching statement runs. A batch is held before its
   * transaction opens, since nothing can get between its statements. Pauses and faults
   * skip, and do not count, what `action` itself sends, so it may run the same SQL.
   *
   * Call it inside a test: the test fails if fewer than `times` matches arrive (with
   * `Infinity`, if none does). It also fails with what `action` throws, even when the code
   * under test catches that as a failed statement.
   */
  pauseBefore(match: StatementMatch, action: () => unknown, { times = 1 }: { times?: number } = {}): void {
    const failures: unknown[] = [];
    this.pauses.push(Object.assign(interception("pauseBefore", match, times), {
      action: async () => {
        try {
          await this.insideAction.run(true, action);
        } catch (error) {
          failures.push(error);
          throw error;
        }
      }
    }));
    onTestFinished(() => {
      if (failures.length > 0) throw failures[0];
    });
  }

  /**
   * Makes the next matching statement throw `error` in place of running. In a batch the
   * statements ahead of it are rolled back. `times` works as in `pauseBefore`.
   */
  failOn(
    match: StatementMatch,
    { times = 1, error = new Error("D1_ERROR: Network connection lost.") }: { times?: number; error?: unknown } = {}
  ): void {
    this.faults.push(Object.assign(interception("failOn", match, times), { error }));
  }

  async execute(statement: SqliteStatement): Promise<Execution> {
    await this.pauseFor([statement]);
    return this.executeNow(statement);
  }

  private async batch(statements: SqliteStatement[]): Promise<D1Result[]> {
    if (statements.length === 0) {
      throw new Error("D1_ERROR: No SQL statements detected.");
    }
    await this.pauseFor(statements);
    return this.transaction(() => statements.map((statement) => toResult(this.executeNow(statement))));
  }

  private async exec(sql: string): Promise<D1ExecResult> {
    const started = performance.now();
    const lines = sql.trim().split("\n");
    try {
      this.transaction(() => lines.forEach((line) => this.sqlite.exec(line)));
    } catch (error) {
      // D1 names line 1 whichever line failed.
      throw new Error(`D1_EXEC_ERROR: Error in line 1: ${lines[0]}: ${(error as Error).message}`, { cause: error });
    }
    return { count: lines.length, duration: performance.now() - started };
  }

  private transaction<T>(work: () => T): T {
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.sqlite.exec("COMMIT");
      return result;
    } catch (error) {
      // RAISE(ROLLBACK) in a trigger has already closed the transaction.
      if (this.sqlite.isTransaction) this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }

  private async pauseFor(statements: SqliteStatement[]): Promise<void> {
    if (this.insideAction.getStore()) return;
    for (const pause of [...this.pauses]) {
      if (statements.some((statement) => spend(pause, statement))) await pause.action();
    }
  }

  private executeNow(statement: SqliteStatement): Execution {
    this.statements.push(statement);
    const { sql, args } = statement;
    const fault = this.insideAction.getStore()
      ? undefined
      : this.faults.find((candidate) => spend(candidate, { sql, args }));
    if (fault) throw fault.error;
    if (args.length > 100) throw d1Error(new Error("too many SQL variables"));
    if (args.length !== parameterCount(sql)) {
      throw d1Error(new Error("Wrong number of parameter bindings for SQL query."));
    }
    try {
      const before = this.counters.get() as unknown as Counters;
      const prepared = this.sqlite.prepare(sql);
      prepared.setReturnArrays(true);
      const rows = prepared.all(...args) as unknown as unknown[][];
      const after = this.counters.get() as unknown as Counters;
      // total_changes() also counts what triggers and cascades wrote, as D1 does;
      // node:sqlite's own `changes` leaves those out.
      const changes = after.changes - before.changes;
      return {
        columns: prepared.columns().map((column) => column.name),
        rows: rows.map((row) => row.map((value) => (value instanceof Uint8Array ? [...value] : value))),
        meta: { changes, last_row_id: after.rowid, changed_db: changes > 0 }
      };
    } catch (error) {
      throw d1Error(error);
    }
  }
}

export class SqliteStatement {
  constructor(
    private readonly d1: SqliteD1,
    readonly sql: string,
    readonly args: readonly SQLInputValue[] = []
  ) {}

  // A new statement each time, as in D1: this one stays as it was.
  bind(...values: unknown[]): SqliteStatement {
    return new SqliteStatement(this.d1, this.sql, values.map(toSqlite));
  }

  async first(column?: string): Promise<unknown> {
    const { columns, rows } = await this.d1.execute(this);
    if (rows.length === 0) return null;
    if (column === undefined) return toRow(columns, rows[0]);
    if (!columns.includes(column)) {
      throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`, { cause: new Error("Column not found") });
    }
    return toRow(columns, rows[0])[column];
  }

  async all(): Promise<D1Result> {
    return toResult(await this.d1.execute(this));
  }

  async run(): Promise<D1Result> {
    return this.all();
  }

  async raw({ columnNames = false }: { columnNames?: boolean } = {}): Promise<unknown[][]> {
    const { columns, rows } = await this.d1.execute(this);
    return columnNames ? [columns, ...rows] : rows;
  }
}

export function sqliteD1(database: DatabaseSync): D1Database {
  return new SqliteD1(database).database;
}

/** Text the SQL contains, a pattern it matches, or a test of the SQL and its bound values. */
export type StatementMatch = string | RegExp | ((statement: { sql: string; args: readonly unknown[] }) => boolean);

interface Interception {
  matches: (statement: { sql: string; args: readonly unknown[] }) => boolean;
  remaining: number;
  spent: number;
}
interface Pause extends Interception { action: () => Promise<void> }
interface Fault extends Interception { error: unknown }

interface Counters { changes: number; rowid: number }
interface Execution {
  columns: string[];
  rows: unknown[][];
  meta: { changes: number; last_row_id: number; changed_db: boolean };
}

function interception(kind: string, match: StatementMatch, times: number): Interception {
  const created: Interception = {
    matches: typeof match === "function"
      ? match
      : ({ sql }) => (typeof match === "string" ? sql.includes(match) : sql.search(match) >= 0),
    remaining: times,
    spent: 0
  };
  onTestFinished(() => {
    const expected = times === Infinity ? 1 : times;
    if (created.spent < expected) {
      throw new Error(`SqliteD1.${kind}(${match}) matched ${created.spent} of ${expected} expected statements`);
    }
  });
  return created;
}

function spend(candidate: Interception, statement: { sql: string; args: readonly unknown[] }): boolean {
  if (candidate.remaining === 0 || !candidate.matches(statement)) return false;
  candidate.remaining -= 1;
  candidate.spent += 1;
  return true;
}

function toResult({ columns, rows, meta }: Execution): D1Result {
  return { success: true, meta, results: rows.map((row) => toRow(columns, row)) } as unknown as D1Result;
}

function toRow(columns: string[], values: unknown[]): Record<string, unknown> {
  return Object.fromEntries(columns.map((column, index) => [column, values[index]]));
}

function toSqlite(value: unknown): SQLInputValue {
  if (value === null || typeof value === "number" || typeof value === "string") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Uint8Array.from(value);
  throw new Error(`D1_TYPE_ERROR: Type '${typeof value}' not supported for value '${value}'`);
}

function d1Error(cause: unknown): Error {
  return new Error(`D1_ERROR: ${(cause as Error).message}`, { cause });
}

// node:sqlite binds NULL to a parameter it was given no value for, where D1 refuses the
// query, and it offers no count of the parameters. D1 takes `?` and `?NNN` only.
function parameterCount(sql: string): number {
  const code = sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\//g, " ");
  let highest = 0;
  for (const [, number] of code.matchAll(/\?(\d*)/g)) {
    highest = number ? Math.max(highest, Number(number)) : highest + 1;
  }
  return highest;
}

/** An action for `pauseBefore` that holds each caller until `count` have arrived, so that they race. */
export function meeting(count: number): () => Promise<void> {
  let arrived = 0;
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => { resolve = settle; });
  return () => {
    arrived += 1;
    if (arrived === count) resolve();
    return promise;
  };
}
