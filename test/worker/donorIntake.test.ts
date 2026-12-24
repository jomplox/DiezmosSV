import { describe, expect, it } from "vitest";
import { readDonorData, readGiftAmount } from "../../src/shared/donorIntake";

const domestic = { departamento: "06", municipio: "23", distrito: "14" };
const foreign = { departamento: "00", municipio: "00", distrito: "00", pais: "US" };
const passport = { donorDocumentType: "03", donorDocument: "P1234567", ...domestic };
const empresa = { donorDocumentType: "36", donorDocument: "0614-280390-112-1", donorName: "Empresa Ejemplo", ...domestic };

function refusals(body: Record<string, unknown>): string[] {
  const read = readDonorData(body);
  return read.ok ? [] : read.problems.map((problem) => `${problem.field}: ${problem.code}`);
}

describe("donor intake rules", () => {
  // fe-cd-v2 is the source of the ceilings: receptor.numDocumento 20, telefono 8-30,
  // direccion.complemento 200.
  it.each<[string, Record<string, unknown>, string[]]>([
    ["passport of 4", { ...passport, donorDocument: "A".repeat(4) }, ["donorDocument: invalid_identity_document"]],
    ["passport of 5", { ...passport, donorDocument: "A".repeat(5) }, []],
    ["passport of 20", { ...passport, donorDocument: "A".repeat(20) }, []],
    ["passport of 21", { ...passport, donorDocument: "A".repeat(21) }, ["donorDocument: invalid_identity_document"]],
    ["carnet of 20", { ...passport, donorDocumentType: "02", donorDocument: "A".repeat(20) }, []],
    ["carnet of 21", { ...passport, donorDocumentType: "02", donorDocument: "A".repeat(21) }, ["donorDocument: invalid_identity_document"]],
    ["Otro left blank", { ...passport, donorDocumentType: "37", donorDocument: "  " }, ["donorDocument: invalid_document"]],
    ["Otro of 1", { ...passport, donorDocumentType: "37", donorDocument: "A" }, []],
    ["Otro of 20", { ...passport, donorDocumentType: "37", donorDocument: "A".repeat(20) }, []],
    ["Otro of 21", { ...passport, donorDocumentType: "37", donorDocument: "A".repeat(21) }, ["donorDocument: invalid_document"]],
    ["DUI with a good check digit", { ...passport, donorDocumentType: "13", donorDocument: "100000019" }, []],
    ["DUI with a bad check digit", { ...passport, donorDocumentType: "13", donorDocument: "04182769-0" }, ["donorDocument: invalid_dui"]],
    ["NIT of 13 digits", { ...empresa, donorDocument: "0614280390112" }, ["donorDocument: invalid_nit"]],
    ["empresa without a razón social", { ...empresa, donorName: " " }, ["donorName: invalid_razon_social"]],
    ["razón social of 200", { ...empresa, donorName: "x".repeat(200) }, []],
    ["razón social of 201", { ...empresa, donorName: "x".repeat(201) }, ["donorName: invalid_razon_social"]],
    ["razón social on a personal document", { ...passport, donorName: "x".repeat(201) }, []],
    ["document type outside the five", { ...passport, donorDocumentType: "99" }, ["donorDocumentType: invalid_document_type"]],
    ["phone of 7", { ...passport, donorPhone: "1".repeat(7) }, ["donorPhone: invalid_phone"]],
    ["phone of 8", { ...passport, donorPhone: "1".repeat(8) }, []],
    ["phone of 30", { ...passport, donorPhone: "1".repeat(30) }, []],
    ["phone of 31", { ...passport, donorPhone: "1".repeat(31) }, ["donorPhone: invalid_phone"]],
    ["complemento of 200", { ...passport, complemento: "x".repeat(200) }, []],
    ["complemento of 201", { ...passport, complemento: "x".repeat(201) }, ["complemento: invalid_complemento"]],
    ["municipio of another departamento", { ...passport, departamento: "01", distrito: "01" }, ["municipio: invalid_municipio"]],
    ["distrito of another departamento", { ...passport, departamento: "01", municipio: "13" }, ["distrito: invalid_distrito"]],
    ["foreign donor", { ...passport, ...foreign }, []],
    ["foreign donor without a país", { ...passport, ...foreign, pais: "" }, ["pais: invalid_pais"]],
    ["foreign donor with an unknown país", { ...passport, ...foreign, pais: "XX" }, ["pais: invalid_pais"]],
    ["foreign donor residing in El Salvador", { ...passport, ...foreign, pais: "SV" }, ["pais: invalid_pais_sv"]]
  ])("%s", (_name, body, expected) => {
    expect(refusals(body)).toEqual(expected);
  });

  it("reports every wrong field at once, in the order the Worker answers them", () => {
    expect(refusals({ donorDocumentType: "36", donorDocument: "1" })).toEqual([
      "donorDocument: invalid_nit",
      "donorName: invalid_razon_social",
      "departamento: invalid_departamento",
      "municipio: invalid_municipio",
      "distrito: invalid_distrito"
    ]);
  });

  it("returns accepted donor data trimmed and in canonical form", () => {
    expect(readDonorData({ ...passport, donorDocument: " ab-123456 ", donorName: "Ignorado", pais: "US" })).toEqual({
      ok: true,
      data: {
        donorDocumentType: "03",
        donorDocument: "AB-123456",
        donorName: null,
        donorPhone: null,
        direccionDepartamento: "06",
        direccionMunicipio: "23",
        direccionDistrito: "14",
        direccionComplemento: null,
        donorPais: null
      }
    });
    expect(readDonorData({ ...empresa, ...foreign, donorDocument: "06142803901121", donorName: " Empresa ", pais: "us" })).toMatchObject({
      ok: true,
      data: { donorDocument: "0614-280390-112-1", donorName: "Empresa", donorPais: "US" }
    });
    // "Otro" is stored as typed: it is not an identity document with a canonical case.
    expect(readDonorData({ ...passport, donorDocumentType: "37", donorDocument: "Recibo-9" })).toMatchObject({
      ok: true,
      data: { donorDocument: "Recibo-9" }
    });
  });

  it.each<[unknown, string | number]>([
    ["", "not_a_number"],
    ["abc", "not_a_number"],
    [undefined, "not_a_number"],
    ["0", "not_positive"],
    [-5, "not_positive"],
    ["0.99", "below_minimum"],
    ["1", 100],
    [25.5, 2550],
    ["20000.00", 2_000_000],
    ["20000.01", "above_maximum"]
  ])("reads the gift amount %j", (amount, expected) => {
    const read = readGiftAmount(amount);
    expect(read.ok ? read.amountCents : read.problem.reason).toBe(expected);
  });
});
