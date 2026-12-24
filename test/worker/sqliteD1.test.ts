import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { SqliteD1 } from "./support/sqliteD1";

// Every expected value here was read off a real D1 (workerd through Miniflare) running
// the same statement, so this file states what D1 does, not what the stand-in happens
// to do.
function giftsD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE gifts (id INTEGER PRIMARY KEY, donor TEXT UNIQUE, cents REAL, receipt BLOB);
    CREATE TABLE gift_notes (gift_id INTEGER REFERENCES gifts(id) ON DELETE CASCADE, note TEXT);
    CREATE TABLE gift_log (gift_id INTEGER);
    CREATE TRIGGER log_gift_change AFTER UPDATE ON gifts BEGIN
      INSERT INTO gift_log (gift_id) VALUES (NEW.id);
      UPDATE gift_notes SET note = 'changed' WHERE gift_id = NEW.id;
    END;
    INSERT INTO gifts (id, donor, cents) VALUES (1, 'ana', 100), (2, 'beto', 250);
    INSERT INTO gift_notes VALUES (1, 'first'), (1, 'second');
  `);
  return new SqliteD1(sqlite).database;
}

async function donors(db: D1Database): Promise<unknown[]> {
  return (await db.prepare("SELECT donor FROM gifts ORDER BY id").raw()).flat();
}

describe("SqliteD1 reads as D1 does", () => {
  it("returns plain rows with success and meta from both all() and run()", async () => {
    const db = giftsD1();
    const query = () => db.prepare("SELECT id, donor FROM gifts WHERE id = ?").bind(1);
    for (const result of [await query().all(), await query().run()]) {
      expect(result.success).toBe(true);
      expect(result.results).toStrictEqual([{ id: 1, donor: "ana" }]);
      expect(result.meta).toMatchObject({ changes: 0, changed_db: false });
    }
  });

  it("returns the first row, one named column of it, or null", async () => {
    const db = giftsD1();
    const all = "SELECT id, donor, receipt FROM gifts ORDER BY id";
    expect(await db.prepare(all).first()).toStrictEqual({ id: 1, donor: "ana", receipt: null });
    expect(await db.prepare(all).first("donor")).toBe("ana");
    expect(await db.prepare(all).first("receipt")).toBeNull();
    expect(await db.prepare("SELECT id FROM gifts WHERE id = 9").first()).toBeNull();
    expect(await db.prepare("SELECT id FROM gifts WHERE id = 9").first("id")).toBeNull();
    await expect(db.prepare(all).first("missing")).rejects.toThrow("D1_COLUMN_NOTFOUND: Column not found (missing)");
  });

  it("returns raw arrays that keep duplicate columns, with the names on request", async () => {
    const db = giftsD1();
    const query = "SELECT id, donor AS id FROM gifts WHERE id = ?";
    expect(await db.prepare(query).bind(1).raw()).toStrictEqual([[1, "ana"]]);
    expect(await db.prepare(query).bind(1).raw({ columnNames: true })).toStrictEqual([["id", "id"], [1, "ana"]]);
    expect(await db.prepare(query).bind(9).raw({ columnNames: true })).toStrictEqual([["id", "id"]]);
  });

  it("reads a BLOB back as an array of bytes however it was bound", async () => {
    const db = giftsD1();
    const bytes = new Uint8Array([0, 7, 255]);
    for (const value of [bytes, bytes.buffer, [0, 7, 255]]) {
      expect(await db.prepare("SELECT ? AS receipt").bind(value).first("receipt")).toStrictEqual([0, 7, 255]);
    }
  });
});

describe("SqliteD1 writes as D1 does", () => {
  it("counts trigger and cascade writes in meta.changes", async () => {
    const db = giftsD1();
    const updated = await db.prepare("UPDATE gifts SET cents = 1 WHERE id = 1").run();
    expect(updated.meta).toMatchObject({ changes: 4, changed_db: true });
    const deleted = await db.prepare("DELETE FROM gifts WHERE id = 1").run();
    expect(deleted.meta.changes).toBe(3);
    expect((await db.prepare("DELETE FROM gifts WHERE id = 1").run()).meta).toMatchObject({
      changes: 0,
      changed_db: false
    });
  });

  it("reports last_row_id and RETURNING rows", async () => {
    const db = giftsD1();
    const plain = await db.prepare("INSERT INTO gifts (donor) VALUES ('carla')").run();
    expect(plain.meta.last_row_id).toBe(3);
    expect(plain.results).toStrictEqual([]);
    const returning = await db.prepare("INSERT INTO gifts (donor) VALUES ('dina'), ('eva') RETURNING id").run();
    expect(returning.meta).toMatchObject({ changes: 2, last_row_id: 5 });
    expect(returning.results).toStrictEqual([{ id: 4 }, { id: 5 }]);
  });

  it("applies every row of a RETURNING write read through first()", async () => {
    const db = giftsD1();
    expect(await db.prepare("UPDATE gifts SET donor = donor || '!' RETURNING donor").first("donor")).toBe("ana!");
    expect(await donors(db)).toEqual(["ana!", "beto!"]);
  });
});

describe("SqliteD1 bind", () => {
  it("leaves an already bound statement alone when it is bound again", async () => {
    const db = giftsD1();
    const insert = db.prepare("INSERT INTO gifts (donor) VALUES (?)");
    await db.batch([insert.bind("carla"), insert.bind("dina")]);
    expect(await donors(db)).toEqual(["ana", "beto", "carla", "dina"]);
  });

  it("leaves the statement it was called on unbound", async () => {
    const select = giftsD1().prepare("SELECT ?");
    expect(await select.bind(1).raw()).toStrictEqual([[1]]);
    await expect(select.raw()).rejects.toThrow("D1_ERROR: Wrong number of parameter bindings for SQL query.");
  });

  it("stores booleans as 1 and 0", async () => {
    expect(await giftsD1().prepare("SELECT ?, ?").bind(true, false).raw()).toStrictEqual([[1, 0]]);
  });

  it.each([
    [undefined, "Type 'undefined' not supported for value 'undefined'"],
    [10n, "Type 'bigint' not supported for value '10'"],
    [{ a: 1 }, "Type 'object' not supported for value '[object Object]'"]
  ])("throws at bind for %s", (value, message) => {
    const statement = giftsD1().prepare("SELECT ?");
    expect(() => statement.bind(value)).toThrow(`D1_TYPE_ERROR: ${message}`);
  });

  it.each([
    ["too few", "SELECT ?, ?", [1]],
    ["none", "SELECT ?", []],
    ["too many", "SELECT ?", [1, 2]],
    ["too few for a numbered parameter", "SELECT ?3", [1, 2]],
    ["one for a question mark that is only text", "SELECT '?' /* ? */ -- ?", [1]]
  ])("rejects %s values", async (_name, sql, values) => {
    const statement = giftsD1().prepare(sql);
    await expect((values.length ? statement.bind(...values) : statement).all()).rejects.toThrow(
      "D1_ERROR: Wrong number of parameter bindings for SQL query."
    );
  });

  it("accepts 100 values and rejects 101", async () => {
    const db = giftsD1();
    const select = (count: number) => {
      const values = Array.from({ length: count }, (_, index) => index);
      return db.prepare(`SELECT 1 WHERE 0 IN (${values.map(() => "?").join(", ")})`).bind(...values).all();
    };
    expect((await select(100)).results).toHaveLength(1);
    await expect(select(101)).rejects.toThrow("D1_ERROR: too many SQL variables");
  });
});

describe("SqliteD1 errors", () => {
  it("reports bad SQL when the statement runs, not when it is prepared", async () => {
    const statement = giftsD1().prepare("SELECT nope FROM gifts");
    await expect(statement.all()).rejects.toThrow("D1_ERROR: no such column: nope");
  });

  it("prefixes a constraint failure and carries the cause", async () => {
    const error = await giftsD1().prepare("INSERT INTO gifts (donor) VALUES ('ana')").run().catch((caught) => caught);
    expect(error.message).toMatch(/^D1_ERROR: UNIQUE constraint failed: gifts\.donor/);
    expect(error.cause.message).toMatch(/^UNIQUE constraint failed: gifts\.donor/);
  });
});

describe("SqliteD1 batch and exec", () => {
  it("returns each statement's own rows and meta in order", async () => {
    const db = giftsD1();
    const results = await db.batch([
      db.prepare("INSERT INTO gifts (donor) VALUES ('carla') RETURNING id"),
      db.prepare("SELECT COUNT(*) AS total FROM gifts"),
      db.prepare("DELETE FROM gifts WHERE id = 2")
    ]);
    expect(results.map((result) => result.results)).toStrictEqual([[{ id: 3 }], [{ total: 3 }], []]);
    expect(results.map((result) => result.meta.changes)).toEqual([1, 0, 1]);
  });

  it("keeps nothing of a batch whose later statement fails", async () => {
    const db = giftsD1();
    await expect(
      db.batch([
        db.prepare("INSERT INTO gifts (donor) VALUES ('carla')"),
        db.prepare("INSERT INTO gifts (donor) VALUES ('ana')")
      ])
    ).rejects.toThrow("D1_ERROR: UNIQUE constraint failed");
    expect(await donors(db)).toEqual(["ana", "beto"]);
  });

  it("rejects an empty batch", async () => {
    await expect(giftsD1().batch([])).rejects.toThrow("D1_ERROR: No SQL statements detected.");
  });

  it("runs exec line by line and keeps nothing when a line fails", async () => {
    const db = giftsD1();
    const good = "INSERT INTO gifts (donor) VALUES ('carla')";
    expect(await db.exec(`${good}\nDELETE FROM gifts WHERE id = 1`)).toMatchObject({ count: 2 });
    expect(await donors(db)).toEqual(["beto", "carla"]);
    await expect(db.exec("DELETE FROM gifts\nSELECT nope")).rejects.toThrow(
      "D1_EXEC_ERROR: Error in line 1: DELETE FROM gifts: no such column: nope"
    );
    expect(await donors(db)).toEqual(["beto", "carla"]);
  });
});

describe("SqliteD1 statements", () => {
  it("lists what was sent, with its values, and nothing that was only prepared", async () => {
    const d1 = new SqliteD1(new DatabaseSync(":memory:"));
    const select = d1.database.prepare("SELECT ?");
    const [one, two] = [select.bind(1), select.bind(2)];
    await two.all();
    await d1.database.batch([one, two]);
    expect(d1.statements.map(({ sql, args }) => [sql, args])).toEqual([
      ["SELECT ?", [2]], ["SELECT ?", [1]], ["SELECT ?", [2]]
    ]);
  });
});

describe("SqliteD1 pauseBefore", () => {
  it("lets a test change the data between a read and the write that follows it", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("CREATE TABLE claims (id TEXT, owner TEXT); INSERT INTO claims VALUES ('gift', NULL)");
    const d1 = new SqliteD1(sqlite);
    const claim = () =>
      d1.database.prepare("UPDATE claims SET owner = ? WHERE id = 'gift' AND owner IS NULL").bind("late").run();
    d1.pauseBefore("UPDATE claims", async () => {
      // The same SQL from inside the action is not paused again.
      await d1.database.prepare("UPDATE claims SET owner = ? WHERE id = 'gift' AND owner IS NULL").bind("early").run();
    });
    expect((await claim()).meta.changes).toBe(0);
    expect(await d1.database.prepare("SELECT owner FROM claims").first("owner")).toBe("early");
  });

  it("holds a batch before any of its statements runs", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("CREATE TABLE audits (action TEXT)");
    const d1 = new SqliteD1(sqlite);
    const insert = d1.database.prepare("INSERT INTO audits VALUES (?)");
    let seen: unknown;
    d1.pauseBefore(({ args }) => args[0] === "second", async () => {
      seen = await d1.database.prepare("SELECT COUNT(*) AS total FROM audits").first("total");
    });
    await d1.database.batch([insert.bind("first"), insert.bind("second")]);
    expect(seen).toBe(0);
  });

  it("holds two racing writers until both have arrived", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("CREATE TABLE slots (owner TEXT)");
    const d1 = new SqliteD1(sqlite);
    let release = () => {};
    const bothArrived = new Promise<void>((resolve) => { release = resolve; });
    let arrived = 0;
    d1.pauseBefore(/INSERT INTO slots/, () => {
      arrived += 1;
      if (arrived === 2) release();
      return bothArrived;
    }, { times: 2 });
    const take = async (owner: string) => {
      const free = await d1.database.prepare("SELECT COUNT(*) AS taken FROM slots").first("taken") === 0;
      if (free) await d1.database.prepare("INSERT INTO slots VALUES (?)").bind(owner).run();
      return free;
    };
    expect(await Promise.all([take("a"), take("b")])).toEqual([true, true]);
  });

  it.each([2, Infinity])("pauses only the code under test, not its own action, with times: %s", async (times) => {
    const d1 = new SqliteD1(new DatabaseSync(":memory:"));
    await d1.database.exec("CREATE TABLE audits (action TEXT)");
    const insert = (action: string) => d1.database.prepare("INSERT INTO audits VALUES (?)").bind(action).run();
    d1.pauseBefore("INSERT INTO audits", () => insert("rival"), { times });
    await insert("shipped");
    await insert("shipped");
    expect((await d1.database.prepare("SELECT action FROM audits").raw()).flat())
      .toEqual(["rival", "shipped", "rival", "shipped"]);
  });
});

describe("SqliteD1 failOn", () => {
  it("fails only the matched statement, once, without running it", async () => {
    const d1 = new SqliteD1(new DatabaseSync(":memory:"));
    await d1.database.exec("CREATE TABLE audits (action TEXT)");
    const audit = (action: string) => d1.database.prepare("INSERT INTO audits VALUES (?)").bind(action).run();
    d1.failOn(({ args }) => args[0] === "SENT");
    await audit("CREATED");
    await expect(audit("SENT")).rejects.toThrow("D1_ERROR");
    expect((await audit("SENT")).success).toBe(true);
    expect(await d1.database.prepare("SELECT action FROM audits").raw()).toEqual([["CREATED"], ["SENT"]]);
  });

  it("rolls back the statements ahead of it in a batch and throws the given error", async () => {
    const d1 = new SqliteD1(new DatabaseSync(":memory:"));
    await d1.database.exec("CREATE TABLE audits (action TEXT)");
    const insert = d1.database.prepare("INSERT INTO audits VALUES (?)");
    const outage = new Error("D1 is down");
    d1.failOn(({ args }) => args[0] === "second", { error: outage });
    await expect(d1.database.batch([insert.bind("first"), insert.bind("second")])).rejects.toBe(outage);
    expect(await d1.database.prepare("SELECT action FROM audits").all()).toMatchObject({ results: [] });
  });

  it("fails every match when times is Infinity", async () => {
    const d1 = new SqliteD1(new DatabaseSync(":memory:"));
    d1.failOn("SELECT", { times: Infinity });
    await expect(d1.database.prepare("SELECT 1").all()).rejects.toThrow();
    await expect(d1.database.prepare("SELECT 1").first()).rejects.toThrow();
  });

  it("does not fail what a pause's action sends", async () => {
    const d1 = new SqliteD1(new DatabaseSync(":memory:"));
    await d1.database.exec("CREATE TABLE audits (action TEXT)");
    const insert = (action: string) => d1.database.prepare("INSERT INTO audits VALUES (?)").bind(action).run();
    d1.pauseBefore("INSERT INTO audits", () => insert("rival"));
    d1.failOn("INSERT INTO audits");
    await expect(insert("shipped")).rejects.toThrow("D1_ERROR");
    expect(await d1.database.prepare("SELECT action FROM audits").raw()).toEqual([["rival"]]);
  });
});

describe("SqliteD1 interceptions that never happen", () => {
  // Without this a renamed table would leave the race or fault untested and the test green.
  it.fails("fails the test when a pause is never reached", () => {
    new SqliteD1(new DatabaseSync(":memory:")).pauseBefore("no such statement", () => undefined);
  });

  it.fails("fails the test when a fault is reached fewer times than asked", async () => {
    const d1 = new SqliteD1(new DatabaseSync(":memory:"));
    d1.failOn("SELECT", { times: 2 });
    await expect(d1.database.prepare("SELECT 1").all()).rejects.toThrow();
  });

  it.fails("fails the test when only the pause's own action sends the second match", async () => {
    const d1 = new SqliteD1(new DatabaseSync(":memory:"));
    const read = () => d1.database.prepare("SELECT 1").all();
    d1.pauseBefore("SELECT", read, { times: 2 });
    await read();
  });

  it.fails("fails the test when the action fails and the code under test swallows the error", async () => {
    const d1 = new SqliteD1(new DatabaseSync(":memory:"));
    d1.pauseBefore("SELECT", () => { throw new Error("the race never happened"); });
    await d1.database.prepare("SELECT 1").all().catch(() => undefined);
  });
});
