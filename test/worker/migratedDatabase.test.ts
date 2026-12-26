import { describe, expect, it } from "vitest";
import { migratedDatabase, migratedDatabaseThrough } from "./support/migratedDatabase";

describe("migratedDatabase", () => {
  it("hands out the same schema and rows as running every migration", () => {
    const copy = migratedDatabase();
    const replayed = migratedDatabaseThrough("9999");
    const schema = "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name";
    expect(copy.prepare(schema).all()).toEqual(replayed.prepare(schema).all());

    const tables = replayed.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
    for (const { name } of tables) {
      const count = `SELECT COUNT(*) AS total FROM "${name}"`;
      expect(copy.prepare(count).get(), String(name)).toEqual(replayed.prepare(count).get());
    }
  });

  it("shares nothing between two databases and enforces foreign keys in each", () => {
    const [first, second] = [migratedDatabase(), migratedDatabase()];
    first.exec("DELETE FROM users");
    expect(second.prepare("SELECT id FROM users").all()).toEqual([{ id: "user_operator" }]);
    for (const database of [first, second]) {
      expect(() => database.exec(
        "INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ('s', 'nobody', 't', '2030-01-01')"
      )).toThrow("FOREIGN KEY constraint failed");
    }
  });
});
