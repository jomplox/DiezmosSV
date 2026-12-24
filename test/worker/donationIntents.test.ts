import { describe, expect, it } from "vitest";
import {
  intentProviderFor,
  IntentValidationError,
  validateDonorData,
  validateDraftIntentInput,
  validateIntentInput
} from "../../src/worker/services/donations";
import { INTENT_EXPIRY_SWEEP_LIMIT, Repository } from "../../src/worker/storage/repository";
import type { DonationIntentRecord } from "../../src/worker/types";
import { makeIntent } from "./fixtures";

const validDonorData = {
  donorDocumentType: "03",
  donorDocument: "P1234567",
  donorPhone: "70001122",
  departamento: "06",
  municipio: "23",
  distrito: "14",
  complemento: "Colonia Escalón"
};

function refusalOf(validate: () => unknown): { code: string; message: string } | null {
  try {
    validate();
    return null;
  } catch (error) {
    if (!(error instanceof IntentValidationError)) throw error;
    return { code: error.code, message: error.message };
  }
}

// The accepted set itself is owned by donorIntake.test.ts. This pins what the Worker
// adds: the code and wording each refusal has always answered with.
describe("donor intake refusals", () => {
  const document = "Ingrese el documento del donante (máximo 20 caracteres).";
  const identity = "Ingrese su documento (entre 5 y 20 caracteres).";
  const razonSocial = "Ingrese la razón social (máximo 200 caracteres).";
  const phone = "Ingrese un teléfono de 8 a 30 caracteres.";
  const empresa = { donorDocumentType: "36", donorDocument: "0614-280390-112-1" };
  const foreign = { departamento: "00", municipio: "00", distrito: "00" };

  it.each<[string, Record<string, unknown>, string, string]>([
    ["unknown document type", { donorDocumentType: "99" }, "invalid_document_type", "Seleccione un tipo de documento válido: DUI, Empresa, Otro, Pasaporte o Carnet de Residente."],
    ["DUI check digit", { donorDocumentType: "13", donorDocument: "04182769-0" }, "invalid_dui", "DUI inválido: revise el número y el dígito verificador."],
    ["short NIT", { ...empresa, donorDocument: "0614280390112", donorName: "Empresa" }, "invalid_nit", "Ingrese el NIT de la empresa (14 dígitos)."],
    ["4-character passport", { donorDocument: "A123" }, "invalid_identity_document", identity],
    ["21-character passport", { donorDocument: "A".repeat(21) }, "invalid_identity_document", identity],
    ["21-character carnet", { donorDocumentType: "02", donorDocument: "A".repeat(21) }, "invalid_identity_document", identity],
    ["blank Otro", { donorDocumentType: "37", donorDocument: " " }, "invalid_document", document],
    ["21-character Otro", { donorDocumentType: "37", donorDocument: "A".repeat(21) }, "invalid_document", document],
    ["missing razón social", empresa, "invalid_razon_social", razonSocial],
    ["201-character razón social", { ...empresa, donorName: "x".repeat(201) }, "invalid_razon_social", razonSocial],
    ["7-character phone", { donorPhone: "1".repeat(7) }, "invalid_phone", phone],
    ["31-character phone", { donorPhone: "1".repeat(31) }, "invalid_phone", phone],
    ["unknown departamento", { departamento: "99" }, "invalid_departamento", "Seleccione un departamento válido."],
    ["municipio of another departamento", { departamento: "01" }, "invalid_municipio", "Seleccione un municipio válido para el departamento."],
    ["distrito of another departamento", { departamento: "01", municipio: "13" }, "invalid_distrito", "Seleccione un distrito válido para el departamento."],
    ["201-character complemento", { complemento: "x".repeat(201) }, "invalid_complemento", "La dirección no debe exceder 200 caracteres."],
    ["foreign donor without a país", foreign, "invalid_pais", "Seleccione un país válido."],
    ["foreign donor residing in SV", { ...foreign, pais: "SV" }, "invalid_pais_sv", "Si reside en El Salvador, seleccione su departamento, municipio y distrito."]
  ])("answers %s with its own code and message", (_name, overrides, code, message) => {
    expect(refusalOf(() => validateDonorData({ ...validDonorData, ...overrides }))).toEqual({ code, message });
  });

  it("answers with the first wrong field when several are wrong", () => {
    const wrong = { donorDocumentType: "36", donorDocument: "1", donorPhone: "1", departamento: "99", complemento: "x".repeat(201) };
    expect(refusalOf(() => validateDonorData(wrong))?.code).toBe("invalid_nit");
    expect(refusalOf(() => validateDonorData({ ...wrong, donorDocument: empresa.donorDocument }))?.code).toBe("invalid_razon_social");
    expect(refusalOf(() => validateDonorData({ ...validDonorData, ...foreign, complemento: "x".repeat(201) }))?.code).toBe("invalid_complemento");
  });

  it.each([
    ["", "Ingrese un monto válido en dólares."],
    ["0", "Ingrese un monto válido en dólares."],
    ["0.99", "El monto debe estar entre $1.00 y $20,000.00."],
    ["20000.01", "El monto debe estar entre $1.00 y $20,000.00."]
  ])("refuses the amount %j", (amount, message) => {
    expect(refusalOf(() => validateIntentInput({ ...validDonorData, amount }))).toEqual({ code: "invalid_amount", message });
  });

  it("keeps Wompi's lower limit for a draft and for a gift n1co cannot take", () => {
    const refusal = { code: "invalid_amount", message: "El monto debe estar entre $1.00 y $1,000.00." };
    expect(refusalOf(() => validateDraftIntentInput({ amount: "1000.01" }))).toEqual(refusal);
    expect(refusalOf(() => intentProviderFor(100_001, false))).toEqual(refusal);
  });
});

// Lightweight D1 fake: records every prepared SQL + bindings and serves rows from
// a seeded map, so we can assert the SQL shapes of the donation-intent methods
// without standing up the full InMemoryD1 fake (which Task 2 will extend).
class RecordingD1 {
  readonly calls: Array<{ sql: string; args: unknown[] }> = [];
  readonly intents = new Map<string, DonationIntentRecord>();
  intentDatosUpdateSucceeds = false;

  prepare(sql: string) {
    return new RecordingStatement(this, sql);
  }
}

class RecordingStatement {
  private args: unknown[] = [];
  constructor(private readonly db: RecordingD1, private readonly sql: string) {}

  bind(...args: unknown[]): this {
    this.args = args;
    return this;
  }

  async first<T>(): Promise<T | null> {
    this.db.calls.push({ sql: this.sql, args: this.args });
    if (this.sql.includes("UPDATE donation_intents") && this.sql.includes("RETURNING id")) {
      return (this.db.intentDatosUpdateSucceeds
        ? {
            id: String(this.args.at(-3)),
            wompi_url_enlace: "https://s.wompi.sv/987654",
            wompi_url_enlace_largo: "https://pagos.wompi.sv/IntentoPago/Redirect?id=773b3c29-abc"
          }
        : null) as T | null;
    }
    if (this.sql.includes("FROM donation_intents WHERE id = ?")) {
      return (this.db.intents.get(String(this.args[0])) ?? null) as T | null;
    }
    return null;
  }

  async run(): Promise<Record<string, never>> {
    this.db.calls.push({ sql: this.sql, args: this.args });
    return {};
  }

  async all<T>(): Promise<{ results: T[] }> {
    this.db.calls.push({ sql: this.sql, args: this.args });
    return { results: [] };
  }
}

function repo(): { repository: Repository; db: RecordingD1 } {
  const db = new RecordingD1();
  return { repository: new Repository(db as unknown as D1Database), db };
}

describe("donation intents repository", () => {
  it("inserts a PENDING intent with an expiry and returns the created row", async () => {
    const { repository, db } = repo();
    db.intents.set("di_seed", seedIntent({ id: "di_seed" }));

    const created = await repository.createDonationIntent({
      id: "di_seed",
      amountCents: 2550,
      // Name and email are no longer collected on the form — they arrive on the
      // webhook from Wompi — so a non-NIT intent binds null for both.
      donorName: null,
      donorDocumentType: "13",
      donorDocument: "000000000",
      donorEmail: null,
      donorPhone: null,
      direccionDepartamento: "06",
      direccionMunicipio: "22",
      direccionDistrito: "01",
      direccionComplemento: "San Salvador",
      donorPais: null,
      giftType: null,
      clientIp: "203.0.113.9",
      expiresAt: "2026-07-05T13:00:00.000Z",
      datosTokenHash: null,
      providerCreationClaimId: "provider_seed"
    });

    expect(created.id).toBe("di_seed");
    const insert = db.calls.find((call) => call.sql.includes("INSERT INTO donation_intents"));
    expect(insert).toBeTruthy();
    // PENDING is the seeded status for a new intent (written as a SQL literal).
    expect(insert!.sql).toContain("'PENDING'");
    // The 0011 column set: donor_pais rides between the address and the client ip.
    expect(insert!.sql).toContain("donor_pais");
    // The 0012 column: gift_type is appended LAST so existing positional binds hold.
    expect(insert!.sql).toContain("gift_type");
    expect(insert!.args).toContain("2026-07-05T13:00:00.000Z");
    expect(insert!.args).toContain(2550);
    expect(insert!.args).toContain("203.0.113.9");
    // donor_name and donor_email are bound null (positions 3 and 6 of the VALUES list).
    expect(insert!.args[2]).toBeNull();
    expect(insert!.args[5]).toBeNull();
    // donor_pais is bound null for a domestic intent (position 12, after complemento).
    expect(insert!.args[11]).toBeNull();
    // The capability hash and admission provenance follow gift_type.
    expect(insert!.args[14]).toBeNull();
    expect(insert!.args[15]).toBeNull();
    expect(insert!.args[16]).toBe("provider_seed");
  });

  it("binds the razón social and país when the intent carries them (NIT / foreign path)", async () => {
    const { repository, db } = repo();
    db.intents.set("di_foreign", seedIntent({ id: "di_foreign" }));

    await repository.createDonationIntent({
      id: "di_foreign",
      amountCents: 5000,
      donorName: "Empresa Ejemplo, S.A. de C.V.",
      donorDocumentType: "36",
      donorDocument: "0614-280390-112-1",
      donorEmail: null,
      donorPhone: null,
      direccionDepartamento: "00",
      direccionMunicipio: "00",
      direccionDistrito: "00",
      direccionComplemento: "742 Evergreen Terrace, Springfield",
      donorPais: "US",
      giftType: "DIEZMO",
      clientIp: "203.0.113.9",
      expiresAt: "2026-07-05T13:00:00.000Z",
      datosTokenHash: "a".repeat(64),
      providerCreationClaimId: "provider_foreign"
    });

    const insert = db.calls.find((call) => call.sql.includes("INSERT INTO donation_intents"));
    expect(insert).toBeTruthy();
    expect(insert!.args).toContain("Empresa Ejemplo, S.A. de C.V.");
    expect(insert!.args).toContain("US");
    expect(insert!.args).toContain("0614-280390-112-1");
    // A chosen gift type is bound as the last INSERT arg.
    expect(insert!.args).toContain("DIEZMO");
    expect(insert!.args[14]).toBe("DIEZMO");
    expect(insert!.args[15]).toBe("a".repeat(64));
    expect(insert!.args[16]).toBe("provider_foreign");
  });

  it("consumes a datos capability with one guarded UPDATE RETURNING", async () => {
    const { repository, db } = repo();
    db.intentDatosUpdateSucceeds = true;

    const updated = await repository.applyIntentDatosWithCapability("di_1", "b".repeat(64), {
      donorDocumentType: "13",
      donorDocument: "10000001-9",
      donorName: null,
      donorPhone: "70001122",
      direccionDepartamento: "06",
      direccionMunicipio: "23",
      direccionDistrito: "14",
      direccionComplemento: "Colonia Escalón",
      donorPais: null
    });

    expect(updated).toEqual({
      id: "di_1",
      urlEnlace: "https://s.wompi.sv/987654",
      urlEnlaceLargo: "https://pagos.wompi.sv/IntentoPago/Redirect?id=773b3c29-abc"
    });
    const update = db.calls.find((call) => call.sql.includes("UPDATE donation_intents") && call.sql.includes("RETURNING id"));
    expect(update).toBeTruthy();
    expect(update!.sql).toContain("datos_token_hash = NULL");
    expect(update!.sql).toContain("datos_token_hash = ?");
    expect(update!.sql).toContain("status = 'LINK_CREATED'");
    expect(update!.sql).toContain("paid_at IS NULL");
    expect(update!.sql).toContain("donor_document IS NULL");
    expect(update!.sql).toContain("expires_at > ?");
    expect(update!.args).toContain("b".repeat(64));
  });

  it("reads a single intent by id", async () => {
    const { repository, db } = repo();
    db.intents.set("di_1", seedIntent({ id: "di_1" }));

    const found = await repository.getDonationIntent("di_1");
    expect(found?.id).toBe("di_1");
    expect(db.calls.at(-1)?.sql).toContain("FROM donation_intents WHERE id = ?");
  });

  it("attaches the Wompi link and flips status to LINK_CREATED", async () => {
    const { repository, db } = repo();

    await repository.attachIntentLink("di_1", {
      idEnlace: 987654,
      urlEnlace: "https://s.wompi.sv/987654",
      urlEnlaceLargo: "https://pagos.wompi.sv/IntentoPago/Redirect?id=773b3c29-abc"
    });

    const update = db.calls.find((call) => call.sql.includes("UPDATE donation_intents") && call.sql.includes("wompi_id_enlace"));
    expect(update).toBeTruthy();
    expect(update!.sql).toContain("status = 'LINK_CREATED'");
    expect(update!.sql).toContain("wompi_url_enlace_largo");
    expect(update!.args).toContain(987654);
    expect(update!.args).toContain("https://s.wompi.sv/987654");
    expect(update!.args).toContain("https://pagos.wompi.sv/IntentoPago/Redirect?id=773b3c29-abc");
    expect(update!.args).toContain("di_1");
  });

  it("marks an intent COMPLETED and records the emitted document id", async () => {
    const { repository, db } = repo();

    await repository.markIntentCompleted("di_1", "dte_42");

    const update = db.calls.find((call) => call.sql.includes("UPDATE donation_intents") && call.sql.includes("status = 'COMPLETED'"));
    expect(update).toBeTruthy();
    // document_id links the intent to the CDE so the admin panel can show its numero de control.
    expect(update!.sql).toContain("document_id = ?");
    expect(update!.args).toContain("dte_42");
    expect(update!.args).toContain("di_1");
  });


  it("lists a bounded oldest-first page of expiring intents", async () => {
    const { repository, db } = repo();

    await repository.listIntentsExpiringBefore("2026-07-05T13:00:00.000Z");

    const select = db.calls.find((call) => call.sql.includes("SELECT id, wompi_id_enlace"));
    expect(select).toBeTruthy();
    // Oldest-first + LIMIT caps the snapshot so attacker-created intents cannot force
    // one cron invocation to read (and deactivate) an unbounded row set.
    expect(select!.sql).toContain("ORDER BY expires_at ASC, id ASC LIMIT ?");
    expect(select!.args).toEqual(["2026-07-05T13:00:00.000Z", INTENT_EXPIRY_SWEEP_LIMIT]);
  });

  it("expires only the bounded page of intent ids the sweep processed", async () => {
    const { repository, db } = repo();

    await repository.expireDonationIntentsByIds(["di_old", "di_older"], "2026-07-05T13:00:00.000Z");

    const update = db.calls.find((call) => call.sql.includes("UPDATE donation_intents") && call.sql.includes("id IN"));
    expect(update).toBeTruthy();
    expect(update!.sql).toContain("status IN ('PENDING','LINK_CREATED')");
    expect(update!.sql).toContain("id IN (?, ?)");
    expect(update!.args).toEqual(["2026-07-05T13:00:00.000Z", "di_old", "di_older"]);
  });

});

function seedIntent(overrides: Partial<DonationIntentRecord> = {}): DonationIntentRecord {
  return makeIntent({
    status: "PENDING",
    client_ip: "203.0.113.9",
    ...overrides
  });
}
