import { describe, expect, it } from "vitest";
import {
  aggregateDonorContacts,
  buildContactsCsv,
  contactsCsvFilename,
  CONTACT_CSV_HEADERS,
  resolveContactColumns
} from "../../src/worker/services/contacts";
import { Repository } from "../../src/worker/storage/repository";
import type { DonationGiftType } from "../../src/worker/types";
import { migratedDatabase } from "./support/migratedDatabase";
import { seedCde, seedDonationIntent } from "./support/seed";
import { sqliteD1 } from "./support/sqliteD1";

describe("aggregateDonorContacts", () => {
  it("groups Wompi-lane donations per donor by lowercased email, sums dollars, counts docs, and enriches from the most recent intent", async () => {
    const db = await donationsD1([
      {
        donorEmail: "Ana@Example.org",
        donorName: "Ana",
        amountCents: 2500,
        issuedAt: "2026-02-01T18:00:00.000Z",
        donorPhone: "70000001",
        direccionComplemento: "Calle Vieja",
        direccionDepartamento: "06",
        donorPais: null,
        giftType: "DIEZMO",
        intentCreatedAt: "2026-02-01T18:00:00.000Z"
      },
      {
        donorEmail: "ana@example.org",
        donorName: "Ana Lopez",
        amountCents: 7501,
        issuedAt: "2026-05-10T18:00:00.000Z",
        donorPhone: "70000002",
        direccionComplemento: "Calle Nueva",
        direccionDepartamento: "05",
        donorPais: null,
        giftType: "DIEZMO",
        intentCreatedAt: "2026-05-10T18:00:00.000Z"
      }
    ]);

    const contacts = await aggregateDonorContacts(new Repository(db), "01");

    expect(contacts).toHaveLength(1);
    const ana = contacts[0];
    expect(ana.correo).toBe("ana@example.org");
    expect(ana.nombre).toBe("Ana");
    expect(ana.numeroDonaciones).toBe(2);
    expect(ana.totalDonadoUsd).toBe("100.01");
    // Enrichment from the MOST RECENT intent (2026-05-10):
    expect(ana.telefono).toBe("70000002");
    expect(ana.direccion).toBe("Calle Nueva");
    expect(ana.departamento).toBe("La Libertad");
    expect(ana.pais).toBe("El Salvador");
    // Local-time (UTC-6) YYYY-MM-DD span:
    expect(ana.primeraDonacion).toBe("2026-02-01");
    expect(ana.ultimaDonacion).toBe("2026-05-10");
    expect(ana.tipoPreferido).toBe("Diezmo");
  });

  it("groups by DUI: one person with two emails is one contact, two people sharing one are two", async () => {
    const at = (day: string) => ({ amountCents: 100, issuedAt: `2026-02-${day}T18:00:00.000Z`, intentCreatedAt: null });
    const db = await donationsD1([
      { donorEmail: "old@example.org", donorName: "Ana", donorDui: "10000000-1", ...at("01") },
      { donorEmail: "family@example.org", donorName: "Ana", donorDui: "10000000-1", ...at("02") },
      { donorEmail: "family@example.org", donorName: "Beto", donorDui: "10000001-9", ...at("03") }
    ]);

    const contacts = await aggregateDonorContacts(new Repository(db), "01");

    expect(contacts.map(({ nombre, correo, numeroDonaciones }) => [nombre, correo, numeroDonaciones])).toEqual([
      ["Ana", "family@example.org", 2],
      ["Beto", "family@example.org", 1]
    ]);
    // The number groups the gifts but stays out of a CRM file.
    expect(buildContactsCsv(contacts)).not.toMatch(/10000000|10000001/);
  });

  it("falls back to donor_name identity when email is missing, blanks enrichment without an intent", async () => {
    const db = await donationsD1([
      {
        donorEmail: null,
        donorName: "Sin Correo",
        amountCents: 500,
        issuedAt: "2026-03-01T18:00:00.000Z",
        intentCreatedAt: null
      }
    ]);

    const contacts = await aggregateDonorContacts(new Repository(db), "01");

    expect(contacts).toHaveLength(1);
    expect(contacts[0].nombre).toBe("Sin Correo");
    expect(contacts[0].correo).toBe("");
    // No correlated intent: phone/address/departamento and país all blank.
    expect(contacts[0].telefono).toBe("");
    expect(contacts[0].direccion).toBe("");
    expect(contacts[0].departamento).toBe("");
    expect(contacts[0].pais).toBe("");
    expect(contacts[0].tipoPreferido).toBe("");
  });

  it("labels the foreign path as Extranjero with its CAT-020 country", async () => {
    const db = await donationsD1([
      {
        donorEmail: "usa@example.org",
        donorName: "US Donor",
        amountCents: 10000,
        issuedAt: "2026-04-01T18:00:00.000Z",
        direccionDepartamento: "00",
        donorPais: "US",
        intentCreatedAt: "2026-04-01T18:00:00.000Z"
      }
    ]);

    const contacts = await aggregateDonorContacts(new Repository(db), "01");

    expect(contacts[0].departamento).toBe("Extranjero");
    expect(contacts[0].pais).toBe("Estados Unidos");
  });

  it("picks tipo_preferido by majority and blanks a tie", async () => {
    const tie = await donationsD1([
      { donorEmail: "tie@example.org", donorName: "Tie", amountCents: 100, issuedAt: "2026-01-01T18:00:00.000Z", giftType: "DIEZMO", intentCreatedAt: "2026-01-01T18:00:00.000Z" },
      { donorEmail: "tie@example.org", donorName: "Tie", amountCents: 100, issuedAt: "2026-01-02T18:00:00.000Z", giftType: "OFRENDA", intentCreatedAt: "2026-01-02T18:00:00.000Z" }
    ]);
    const majority = await donationsD1([
      { donorEmail: "maj@example.org", donorName: "Maj", amountCents: 100, issuedAt: "2026-01-01T18:00:00.000Z", giftType: "OFRENDA", intentCreatedAt: "2026-01-01T18:00:00.000Z" },
      { donorEmail: "maj@example.org", donorName: "Maj", amountCents: 100, issuedAt: "2026-01-02T18:00:00.000Z", giftType: "OFRENDA", intentCreatedAt: "2026-01-02T18:00:00.000Z" },
      { donorEmail: "maj@example.org", donorName: "Maj", amountCents: 100, issuedAt: "2026-01-03T18:00:00.000Z", giftType: "DIEZMO", intentCreatedAt: "2026-01-03T18:00:00.000Z" }
    ]);

    const tieContacts = await aggregateDonorContacts(new Repository(tie), "01");
    const majorityContacts = await aggregateDonorContacts(new Repository(majority), "01");

    expect(tieContacts[0].tipoPreferido).toBe("");
    expect(majorityContacts[0].tipoPreferido).toBe("Ofrenda");
  });

  it("sorts contacts by nombre", async () => {
    const db = await donationsD1([
      { donorEmail: "z@example.org", donorName: "Zoe", amountCents: 100, issuedAt: "2026-01-01T18:00:00.000Z", intentCreatedAt: "2026-01-01T18:00:00.000Z" },
      { donorEmail: "a@example.org", donorName: "Abel", amountCents: 100, issuedAt: "2026-01-01T18:00:00.000Z", intentCreatedAt: "2026-01-01T18:00:00.000Z" }
    ]);

    const contacts = await aggregateDonorContacts(new Repository(db), "01");

    expect(contacts.map((contact) => contact.nombre)).toEqual(["Abel", "Zoe"]);
  });

  it("counts only accepted CDEs of the ambiente that came from a Wompi payment", async () => {
    const db = sqliteD1(migratedDatabase());
    await seedCde(db, { status: "ACCEPTED", environment: "01", donorName: "Ana" });
    await seedCde(db, { status: "ACCEPTED", environment: "00", donorName: "Pruebas", donorEmail: "a@example.org" });
    await seedCde(db, { status: "REJECTED", environment: "01", donorName: "Rechazada", donorEmail: "b@example.org" });
    await seedCde(db, {
      status: "ACCEPTED",
      environment: "01",
      donorName: "Manual",
      donorEmail: "c@example.org",
      quickCdePayment: { providerLabel: "Wompi", reference: "paid-1", authorization: "000123" }
    });

    const contacts = await aggregateDonorContacts(new Repository(db), "01");

    expect(contacts.map((contact) => contact.nombre)).toEqual(["Ana"]);
  });

  it("restricts aggregates to a [startIso, endIso) issued_at window", async () => {
    const db = await donationsD1([
      { donorEmail: "ana@example.org", donorName: "Ana", amountCents: 1000, issuedAt: "2024-12-31T18:00:00.000Z", intentCreatedAt: "2024-12-31T18:00:00.000Z" },
      { donorEmail: "ana@example.org", donorName: "Ana", amountCents: 2500, issuedAt: "2025-03-01T18:00:00.000Z", intentCreatedAt: "2025-03-01T18:00:00.000Z" },
      { donorEmail: "ana@example.org", donorName: "Ana", amountCents: 2500, issuedAt: "2025-11-01T18:00:00.000Z", intentCreatedAt: "2025-11-01T18:00:00.000Z" },
      // Exactly at endIso: excluded by the half-open window.
      { donorEmail: "ana@example.org", donorName: "Ana", amountCents: 9999, issuedAt: "2026-01-01T06:00:00.000Z", intentCreatedAt: "2026-01-01T06:00:00.000Z" }
    ]);

    const contacts = await aggregateDonorContacts(new Repository(db), "01", {
      window: { startIso: "2025-01-01T06:00:00.000Z", endIso: "2026-01-01T06:00:00.000Z" }
    });

    expect(contacts).toHaveLength(1);
    // Only the two in-window donations count toward totals/dates/count.
    expect(contacts[0].numeroDonaciones).toBe(2);
    expect(contacts[0].totalDonadoUsd).toBe("50.00");
    expect(contacts[0].primeraDonacion).toBe("2025-03-01");
    expect(contacts[0].ultimaDonacion).toBe("2025-11-01");
  });

  it("counts only donations of the requested giftType and drops donors with none", async () => {
    const db = await donationsD1([
      // Ana: one DIEZMO + one OFRENDA.
      { donorEmail: "ana@example.org", donorName: "Ana", amountCents: 3000, issuedAt: "2025-02-01T18:00:00.000Z", giftType: "DIEZMO", intentCreatedAt: "2025-02-01T18:00:00.000Z" },
      { donorEmail: "ana@example.org", donorName: "Ana", amountCents: 1000, issuedAt: "2025-03-01T18:00:00.000Z", giftType: "OFRENDA", intentCreatedAt: "2025-03-01T18:00:00.000Z" },
      // Beto: only OFRENDA — must disappear entirely under a DIEZMO filter.
      { donorEmail: "beto@example.org", donorName: "Beto", amountCents: 5000, issuedAt: "2025-04-01T18:00:00.000Z", giftType: "OFRENDA", intentCreatedAt: "2025-04-01T18:00:00.000Z" }
    ]);

    const contacts = await aggregateDonorContacts(new Repository(db), "01", { giftType: "DIEZMO" });

    expect(contacts).toHaveLength(1);
    expect(contacts[0].nombre).toBe("Ana");
    // Only the DIEZMO donation counts toward totals/count; tipo_preferido reflects the filter.
    expect(contacts[0].numeroDonaciones).toBe(1);
    expect(contacts[0].totalDonadoUsd).toBe("30.00");
    expect(contacts[0].tipoPreferido).toBe("Diezmo");
  });
});

describe("resolveContactColumns", () => {
  it("defaults to all headers when no columns param is given", () => {
    expect(resolveContactColumns(null)).toEqual([...CONTACT_CSV_HEADERS]);
    expect(resolveContactColumns("")).toEqual([...CONTACT_CSV_HEADERS]);
  });

  it("returns the requested subset in canonical header order", () => {
    // Requested out of order; result follows CONTACT_CSV_HEADERS order.
    expect(resolveContactColumns("correo,nombre")).toEqual(["nombre", "correo"]);
  });

  it("throws a Spanish error naming an invalid column", () => {
    expect(() => resolveContactColumns("nombre,telefonoo")).toThrow(/telefonoo/);
  });

  it("rejects an all-invalid or empty-after-trim selection", () => {
    expect(() => resolveContactColumns(",,")).toThrow();
  });
});

describe("buildContactsCsv", () => {
  it("prefixes a UTF-8 BOM, emits the Spanish headers, uses CRLF, and escapes fields", async () => {
    const db = await donationsD1([
      {
        donorEmail: "quote@example.org",
        donorName: 'Ana "La" Vega',
        amountCents: 12345,
        issuedAt: "2026-02-01T18:00:00.000Z",
        donorPhone: "70000001",
        direccionComplemento: "Calle 1, Casa 2",
        direccionDepartamento: "06",
        giftType: "DIEZMO",
        intentCreatedAt: "2026-02-01T18:00:00.000Z"
      }
    ]);
    const contacts = await aggregateDonorContacts(new Repository(db), "01");

    const csv = buildContactsCsv(contacts);

    expect(csv.startsWith("﻿")).toBe(true);
    const [header, firstRow] = csv.slice(1).split("\r\n");
    expect(header).toBe(CONTACT_CSV_HEADERS.join(","));
    // Quote in name and comma in address force quoting; the embedded quote is doubled.
    expect(firstRow).toContain('"Ana ""La"" Vega"');
    expect(firstRow).toContain('"Calle 1, Casa 2"');
    expect(csv.endsWith("\r\n")).toBe(true);
  });

  it("neutralizes spreadsheet formulas in donor-controlled fields, leaving benign values bare", async () => {
    const db = await donationsD1([
      {
        donorEmail: "donor@example.org",
        donorName: '=HYPERLINK("http://evil.example",A1)',
        amountCents: 5000,
        issuedAt: "2026-02-01T18:00:00.000Z",
        donorPhone: "70000001",
        giftType: "DIEZMO",
        intentCreatedAt: "2026-02-01T18:00:00.000Z"
      }
    ]);
    const contacts = await aggregateDonorContacts(new Repository(db), "01");

    const csv = buildContactsCsv(contacts);

    // BOM and CRLF framing are untouched by the neutralization.
    expect(csv.startsWith("﻿")).toBe(true);
    expect(csv.endsWith("\r\n")).toBe(true);
    const [header, firstRow] = csv.slice(1).split("\r\n");
    // The header is not donor-controlled and stays exactly as before.
    expect(header).toBe(CONTACT_CSV_HEADERS.join(","));
    // The =HYPERLINK name gets a leading apostrophe, then quotes for its embedded ".
    expect(firstRow).toContain(`"'=HYPERLINK(""http://evil.example"",A1)"`);
    // A benign email (with an @ that is not leading) is left exactly as-is.
    expect(firstRow).toContain("donor@example.org");
    expect(firstRow).not.toContain("'donor@example.org");
  });

  it("names the file with the environment and count", () => {
    expect(contactsCsvFilename("01", 42)).toBe("contactos-donantes-01-42.csv");
    expect(contactsCsvFilename("00", 0)).toBe("contactos-donantes-00-0.csv");
  });

  it("emits only the selected columns in header order when given a subset", async () => {
    const db = await donationsD1([
      {
        donorEmail: "ana@example.org",
        donorName: "Ana",
        amountCents: 5000,
        issuedAt: "2026-02-01T18:00:00.000Z",
        donorPhone: "70000001",
        giftType: "DIEZMO",
        intentCreatedAt: "2026-02-01T18:00:00.000Z"
      }
    ]);
    const contacts = await aggregateDonorContacts(new Repository(db), "01");

    const csv = buildContactsCsv(contacts, ["nombre", "correo", "total_donado_usd"]);
    const [header, firstRow] = csv.slice(1).split("\r\n");
    expect(header).toBe("nombre,correo,total_donado_usd");
    expect(firstRow).toBe("Ana,ana@example.org,50.00");
  });
});

interface SeededDonation {
  donorEmail: string | null;
  donorName: string;
  donorDui?: string;
  amountCents: number;
  issuedAt: string;
  // Null leaves the CDE without a correlated intent.
  intentCreatedAt: string | null;
  donorPhone?: string;
  direccionComplemento?: string;
  direccionDepartamento?: string;
  donorPais?: string | null;
  giftType?: DonationGiftType;
}

async function donationsD1(donations: SeededDonation[]): Promise<D1Database> {
  const db = sqliteD1(migratedDatabase());
  for (const { donorEmail, donorName, donorDui, amountCents, issuedAt, intentCreatedAt, ...intent } of donations) {
    const { id } = await seedCde(db, { status: "ACCEPTED", environment: "01", donorEmail, donorName, donorDui, amountCents, issuedAt });
    if (intentCreatedAt) {
      await seedDonationIntent(db, { ...intent, amountCents, documentId: id, createdAt: intentCreatedAt });
    }
  }
  return db;
}
