import { describe, expect, it } from "vitest";
import worker from "../../src/worker/index";
import { Repository } from "../../src/worker/storage/repository";
import { env } from "./support/env";
import { migratedDatabase } from "./support/migratedDatabase";
import { seedAccount, seedCde, seedDonationIntent } from "./support/seed";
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

describe("seedCde", () => {
  it("issues a Wompi CDE under the identifiers its event reserved", async () => {
    const db = sqliteD1(migratedDatabase());
    const issuedAt = "2026-08-02T15:00:00.000Z";
    await seedCde(db, { issuedAt });
    const cde = await seedCde(db, { issuedAt });

    expect(await new Repository(db).getWompiEventById(cde.wompi_event_id!)).toMatchObject({
      control_prefix: "M001P004",
      control_sequence: 2,
      reserved_numero_control: cde.numero_control,
      reserved_codigo_generacion: cde.codigo_generacion,
      issuance_attempt_id: expect.any(String),
      issuance_status: "DOCUMENT_CREATED",
      created_document_id: cde.id
    });
  });
});

describe("seedDonationIntent", () => {
  it("completes an intent only after its payment", async () => {
    const db = sqliteD1(migratedDatabase());
    const { id: documentId } = await seedCde(db, { status: "ACCEPTED" });

    expect(await seedDonationIntent(db)).toMatchObject({ status: "LINK_CREATED", paid_at: null });
    expect(await seedDonationIntent(db, { documentId })).toMatchObject({
      status: "COMPLETED",
      paid_at: expect.any(String)
    });
  });
});
