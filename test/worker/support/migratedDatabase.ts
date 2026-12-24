import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const migrationsDirectory = resolve(import.meta.dirname, "../../../migrations");

export function migrationFiles(): string[] {
  return readdirSync(migrationsDirectory)
    .filter((filename) => /^\d{4}_.+\.sql$/.test(filename))
    .sort();
}

export function applyMigrations(database: DatabaseSync): void {
  for (const filename of migrationFiles()) {
    database.exec(readFileSync(resolve(migrationsDirectory, filename), "utf8"));
  }
}

let template: Buffer | undefined;

/**
 * A database with every migration applied and one operator account. The migrations run
 * once per test file; each call after that opens a copy, which costs about 1 ms instead
 * of 60. The copy goes through a file because node:sqlite can only load a database from
 * bytes in Node 26, and the FTS5 tables keep a dump of the schema from being replayed.
 */
export function migratedDatabase(): DatabaseSync {
  const directory = mkdtempSync(join(tmpdir(), "migrated-d1-"));
  try {
    if (!template) {
      const path = join(directory, "template.sqlite");
      const migrated = migratedDatabaseThrough("9999");
      migrated.prepare("VACUUM INTO ?").run(path);
      migrated.close();
      template = readFileSync(path);
    }
    const path = join(directory, "copy.sqlite");
    writeFileSync(path, template);
    const database = new DatabaseSync(path);
    // Journal in memory: the file is deleted below, as soon as SQLite holds it open.
    database.exec("PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF; PRAGMA foreign_keys = ON");
    return database;
  } finally {
    rmSync(directory, { recursive: true });
  }
}

/** Runs the migrations up to and including a four-digit prefix, for tests of a later one. */
export function migratedDatabaseThrough(lastMigrationPrefix: string): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  for (const filename of migrationFiles()) {
    if (filename.slice(0, 4) > lastMigrationPrefix) {
      break;
    }
    database.exec(readFileSync(resolve(migrationsDirectory, filename), "utf8"));
  }
  database.prepare(
    `INSERT INTO users (id, email, name, role, password_hash, password_salt)
     VALUES ('user_operator', 'operator@example.org', 'Operator', 'OPERATOR', 'hash', 'salt')`
  ).run();
  return database;
}
