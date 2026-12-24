import { describe, expect, it } from "vitest";
import worker from "../../src/worker/index";
import { env } from "./support/env";
import { migratedDatabase } from "./support/migratedDatabase";
import { seedAccount } from "./support/seed";
import { sqliteD1 } from "./support/sqliteD1";

describe("seedAccount", () => {
  it("signs requests in with the account's own role", async () => {
    const db = sqliteD1(migratedDatabase());
    const listUsers = async (headers: HeadersInit) =>
      (await worker.fetch(new Request("https://example.org/api/users", { headers }), env(db))).status;

    expect(await listUsers((await seedAccount(db, { role: "OWNER" })).headers)).toBe(200);
    expect(await listUsers((await seedAccount(db, { role: "VIEWER" })).headers)).toBe(403);
    expect(await listUsers({})).toBe(401);
  });
});
