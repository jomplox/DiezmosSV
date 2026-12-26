import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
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
import { migratedDatabase } from "./support/migratedDatabase";
import { insertRow, storedRow, storedRows } from "./support/rows";
import { sqliteD1 } from "./support/sqliteD1";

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
  const empresa = { donorDocumentType: "36", donorDocument: "0614-000000-112-1" };
  const foreign = { departamento: "00", municipio: "00", distrito: "00" };

  it.each<[string, Record<string, unknown>, string, string]>([
    ["unknown document type", { donorDocumentType: "99" }, "invalid_document_type", "Seleccione un tipo de documento válido: DUI, Empresa, Otro, Pasaporte o Carnet de Residente."],
    ["DUI check digit", { donorDocumentType: "13", donorDocument: "90000002-0" }, "invalid_dui", "DUI inválido: revise el número y el dígito verificador."],
    ["short NIT", { ...empresa, donorDocument: "0614000000112", donorName: "Empresa" }, "invalid_nit", "Ingrese el NIT de la empresa (14 dígitos)."],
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

describe("donation intents repository", () => {
  let database: DatabaseSync;
  let repository: Repository;

  beforeEach(() => {
    database = migratedDatabase();
    repository = new Repository(sqliteD1(database));
  });

  it("stores a PENDING intent as given and returns it", async () => {
    const created = await repository.createDonationIntent({
      id: "di_seed",
      amountCents: 2550,
      // Name and email are no longer collected on the form — they arrive on the
      // webhook from Wompi — so a non-NIT intent stores null for both.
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

    expect(created).toEqual(storedIntent("di_seed"));
    expect(created).toMatchObject({
      status: "PENDING",
      amount_cents: 2550,
      donor_name: null,
      donor_document_type: "13",
      donor_document: "000000000",
      donor_email: null,
      donor_phone: null,
      direccion_departamento: "06",
      direccion_municipio: "22",
      direccion_distrito: "01",
      direccion_complemento: "San Salvador",
      donor_pais: null,
      gift_type: null,
      client_ip: "203.0.113.9",
      expires_at: "2026-07-05T13:00:00.000Z",
      datos_token_hash: null,
      provider_creation_claim_id: "provider_seed"
    });
  });

  it("stores the razón social and país when the intent carries them (NIT / foreign path)", async () => {
    await repository.createDonationIntent({
      id: "di_foreign",
      amountCents: 5000,
      donorName: "Empresa Ejemplo, S.A. de C.V.",
      donorDocumentType: "36",
      donorDocument: "0614-000000-112-1",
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

    expect(storedIntent("di_foreign")).toMatchObject({
      donor_name: "Empresa Ejemplo, S.A. de C.V.",
      donor_document_type: "36",
      donor_document: "0614-000000-112-1",
      direccion_complemento: "742 Evergreen Terrace, Springfield",
      donor_pais: "US",
      gift_type: "DIEZMO",
      datos_token_hash: "a".repeat(64),
      provider_creation_claim_id: "provider_foreign"
    });
  });

  describe("datos capability", () => {
    const capability = "b".repeat(64);
    const datos = {
      donorDocumentType: "13",
      donorDocument: "10000001-9",
      donorName: null,
      donorPhone: "70001122",
      direccionDepartamento: "06",
      direccionMunicipio: "23",
      direccionDistrito: "14",
      direccionComplemento: "Colonia Escalón",
      donorPais: null
    } as const;

    function insertDraft(overrides: Partial<DonationIntentRecord> = {}): void {
      insertRow(database, "donation_intents", {
        ...makeIntent({ id: "di_1" }),
        donor_document: null,
        wompi_url_enlace: "https://s.wompi.sv/987654",
        wompi_url_enlace_largo: "https://pagos.wompi.sv/IntentoPago/Redirect?id=773b3c29-abc",
        datos_token_hash: capability,
        expires_at: "2099-01-01T00:00:00.000Z",
        ...overrides
      });
    }

    it("takes the donor's datos once", async () => {
      insertDraft();

      await expect(repository.applyIntentDatosWithCapability("di_1", capability, datos)).resolves.toEqual({
        id: "di_1",
        urlEnlace: "https://s.wompi.sv/987654",
        urlEnlaceLargo: "https://pagos.wompi.sv/IntentoPago/Redirect?id=773b3c29-abc"
      });
      expect(storedIntent("di_1")).toMatchObject({
        donor_document: "10000001-9",
        donor_phone: "70001122",
        direccion_complemento: "Colonia Escalón",
        datos_token_hash: null
      });
      await expect(repository.applyIntentDatosWithCapability("di_1", capability, datos)).resolves.toBeNull();
    });

    it.each<[string, Partial<DonationIntentRecord>]>([
      ["another capability", { datos_token_hash: "c".repeat(64) }],
      ["no link yet", { status: "PENDING" }],
      ["a completed entrega", { paid_at: "2026-07-05T12:30:00.000Z" }],
      ["a document already on file", { donor_document: "000000000" }],
      ["an expired window", { expires_at: "2026-07-05T13:00:00.000Z" }]
    ])("refuses datos for an intent with %s", async (_state, overrides) => {
      insertDraft(overrides);
      const before = storedIntent("di_1");

      await expect(repository.applyIntentDatosWithCapability("di_1", capability, datos)).resolves.toBeNull();
      expect(storedIntent("di_1")).toEqual(before);
    });
  });

  it("reads a single intent by id", async () => {
    insertRow(database, "donation_intents", makeIntent({ id: "di_1" }));
    insertRow(database, "donation_intents", makeIntent({ id: "di_2" }));

    expect(await repository.getDonationIntent("di_1")).toEqual(storedIntent("di_1"));
    expect(await repository.getDonationIntent("di_missing")).toBeNull();
  });

  it("attaches the Wompi link and flips status to LINK_CREATED", async () => {
    insertRow(database, "donation_intents", makeIntent({ id: "di_1", status: "PENDING" }));

    await repository.attachIntentLink("di_1", {
      idEnlace: 987654,
      urlEnlace: "https://s.wompi.sv/987654",
      urlEnlaceLargo: "https://pagos.wompi.sv/IntentoPago/Redirect?id=773b3c29-abc"
    });

    expect(storedIntent("di_1")).toMatchObject({
      status: "LINK_CREATED",
      wompi_id_enlace: 987654,
      wompi_url_enlace: "https://s.wompi.sv/987654",
      wompi_url_enlace_largo: "https://pagos.wompi.sv/IntentoPago/Redirect?id=773b3c29-abc"
    });
  });

  it("marks an intent COMPLETED and records the emitted document id", async () => {
    insertRow(database, "donation_intents", makeIntent({ id: "di_1" }));

    await expect(repository.markIntentCompleted("di_1", "dte_42")).resolves.toBe(true);
    // document_id links the intent to the CDE so the admin panel can show its numero de control.
    expect(storedIntent("di_1")).toMatchObject({ status: "COMPLETED", document_id: "dte_42" });

    // The same CDE again is harmless; another one never replaces it.
    await expect(repository.markIntentCompleted("di_1", "dte_42")).resolves.toBe(true);
    await expect(repository.markIntentCompleted("di_1", "dte_43")).resolves.toBe(false);
    expect(storedIntent("di_1").document_id).toBe("dte_42");

    insertRow(database, "donation_intents", makeIntent({ id: "di_taken", status: "EXPIRED", document_id: "dte_41" }));
    await expect(repository.markIntentCompleted("di_taken", "dte_42")).resolves.toBe(false);
    expect(storedIntent("di_taken")).toMatchObject({ status: "EXPIRED", document_id: "dte_41" });
  });

  it("does not complete an intent that never got its payment link", async () => {
    insertRow(database, "donation_intents", makeIntent({ id: "di_pending", status: "PENDING" }));

    await expect(repository.markIntentCompleted("di_pending", "dte_42")).resolves.toBe(false);
    expect(storedIntent("di_pending")).toMatchObject({ status: "PENDING", document_id: null });
  });

  it("lists a bounded oldest-first page of expiring intents", async () => {
    // Oldest-first and capped, so attacker-created intents cannot force
    // one cron invocation to read (and deactivate) an unbounded row set.
    const minutes = Array.from({ length: INTENT_EXPIRY_SWEEP_LIMIT + 1 }, (_, index) => index).reverse();
    for (const minute of minutes) {
      insertRow(database, "donation_intents", makeIntent({
        id: `di_${String(minute).padStart(3, "0")}`,
        // The index on status and expiry already reads one status oldest first.
        status: minute % 2 === 0 ? "PENDING" : "LINK_CREATED",
        expires_at: new Date(Date.UTC(2026, 6, 5, 10, minute)).toISOString()
      }));
    }

    const page = await repository.listIntentsExpiringBefore("2026-07-05T13:00:00.000Z");

    expect(page.map(({ id }) => id)).toEqual(
      minutes.reverse().slice(0, INTENT_EXPIRY_SWEEP_LIMIT).map((minute) => `di_${String(minute).padStart(3, "0")}`)
    );
  });

  it("expires only the bounded page of intent ids the sweep processed", async () => {
    insertRow(database, "donation_intents", makeIntent({ id: "di_old" }));
    insertRow(database, "donation_intents", makeIntent({ id: "di_older", status: "PENDING" }));
    insertRow(database, "donation_intents", makeIntent({ id: "di_done", status: "COMPLETED" }));
    insertRow(database, "donation_intents", makeIntent({ id: "di_next_page" }));

    await repository.expireDonationIntentsByIds(["di_old", "di_older", "di_done"], "2026-07-05T13:00:00.000Z");

    expect(storedRows(database, "donation_intents").map(({ id, status }) => [id, status])).toEqual([
      ["di_old", "EXPIRED"],
      ["di_older", "EXPIRED"],
      ["di_done", "COMPLETED"],
      ["di_next_page", "LINK_CREATED"]
    ]);
  });

  function storedIntent(id: string): DonationIntentRecord {
    return storedRow<DonationIntentRecord>(database, "donation_intents", id);
  }
});
