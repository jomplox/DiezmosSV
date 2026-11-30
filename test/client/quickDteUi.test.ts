import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { quickDteValidationMessage } from "../../src/client/App";

const appSource = readFileSync(resolve(import.meta.dirname, "../../src/client/App.tsx"), "utf8");
const stylesSource = readFileSync(resolve(import.meta.dirname, "../../src/client/styles.css"), "utf8");

const NO_REFERENCE = {
  donorAddress: "",
  donorDepartamento: "",
  donorMunicipio: "",
  donorDistrito: "",
  paymentProvider: "",
  paymentReference: "",
  paymentAuthorization: ""
};

const REFERENCED_INPUT = {
  amount: "3000.00",
  donorName: "Donante",
  donorDocumentType: "37",
  donorDocument: "RECIBO-123",
  donorEmail: "",
  donorPhone: "",
  ...NO_REFERENCE,
  donorAddress: "Calle Ejemplo 123",
  donorDepartamento: "06",
  donorMunicipio: "23",
  donorDistrito: "14",
  paymentProvider: "N1CO",
  paymentReference: "N1-40001",
  paymentAuthorization: "000123"
};

describe("quick DTE UI contract", () => {
  it("uses donation wording, compact controls, and human-readable donor document labels", () => {
    expect(appSource).toContain("Registre una donación recibida en persona y emita su comprobante al instante.");
    expect(appSource).toContain('placeholder="Nombre o razón social"');
    expect(appSource).toContain("className=\"quick-document-type\"");
    expect(appSource).toContain("showCodes={false}");
    expect(stylesSource).toContain(".quick-document-type");
  });

  it("keeps DUI validation conditional and rejects malformed quick donor email", () => {
    expect(quickDteValidationMessage({
      amount: "1.00",
      donorName: "Donante",
      donorDocumentType: "13",
      donorDocument: "RECIBO-123",
      donorEmail: "",
      donorPhone: "",
      ...NO_REFERENCE
    })).toBe("DUI debe tener 9 dígitos");

    expect(quickDteValidationMessage({
      amount: "1.00",
      donorName: "Donante",
      donorDocumentType: "37",
      donorDocument: "RECIBO-123",
      donorEmail: "correo-invalido",
      donorPhone: "",
      ...NO_REFERENCE
    })).toBe("Ingrese un correo válido");

    expect(quickDteValidationMessage({
      amount: "1.00",
      donorName: "Donante",
      donorDocumentType: "37",
      donorDocument: "RECIBO-123",
      donorEmail: "",
      donorPhone: "",
      ...NO_REFERENCE
    })).toBe("");
  });

  it("offers the payment reference and donor geography controls", () => {
    expect(appSource).toContain('aria-label="Canal de pago"');
    expect(appSource).toContain('aria-label="Referencia del pago"');
    expect(appSource).toContain('aria-label="Código de autorización"');
    expect(appSource).toContain('ariaLabel="Departamento del donante"');
    expect(stylesSource).toContain(".quick-select");
  });

  it("requires a complete, well-formed payment reference and geography when any part is given", () => {
    expect(quickDteValidationMessage(REFERENCED_INPUT)).toBe("");
    expect(quickDteValidationMessage({ ...REFERENCED_INPUT, paymentAuthorization: "" }))
      .toBe("Complete canal, número de referencia y código de autorización del pago");
    expect(quickDteValidationMessage({ ...REFERENCED_INPUT, paymentProvider: "OTRO" }))
      .toBe("Seleccione un canal de pago válido");
    expect(quickDteValidationMessage({ ...REFERENCED_INPUT, paymentReference: "N1-40001; DROP" }))
      .toBe("Use solo letras, números y guiones en la referencia (máx. 64) y en el código de autorización (máx. 50)");
    expect(quickDteValidationMessage({ ...REFERENCED_INPUT, donorMunicipio: "" }))
      .toBe("Complete departamento, municipio y distrito");
  });
});
