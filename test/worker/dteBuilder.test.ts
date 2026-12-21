import { describe, expect, it } from "vitest";
import wompiSample from "../../examples/wompi-webhook.sample.json";
import {
  assertCdeIssuerMatchesConfig,
  buildAdvancedCdeDocument,
  buildCdeDocument,
  buildDirectCdeDocument,
  buildInvalidacionEvent,
  cdeEmisorFromConfig,
  RECEPTOR_ADDRESS_FALLBACK,
  resolveDonorComplemento
} from "../../src/worker/domain/dteBuilder";
import { DocumentSchemaValidationError, validateCde } from "../../src/worker/domain/schema";
import type { DteDocumentRecord, EmisorConfig, WompiWebhook } from "../../src/worker/types";
import { emisorConfig } from "./fixtures";

const FALLBACK_COMPLEMENTO = RECEPTOR_ADDRESS_FALLBACK;

describe("DTE builders", () => {
  it("builds a schema-valid CDE from the Wompi webhook sample", () => {
    const document = buildCdeDocument(wompiSample as WompiWebhook, emisorConfig, {
      sequence: 1,
      issuedAt: new Date("2026-06-02T14:05:20.742-06:00")
    }) as Record<string, any>;

    expect(document.identificacion.tipoDte).toBe("15");
    expect(document.identificacion.ambiente).toBe("00");
    expect(document.identificacion.numeroControl).toBe("DTE-15-00010001-000000000000001");
    expect(document.otrosDocumentos[0].codDocAsociado).toBe(1);
    expect(document.receptor.nombre).toBe("Donante Demo");
    expect(document.resumen.valorTotal).toBe(10);
    // Legal description is pinned to the church's production convention, NOT the
    // Wompi link's free-form NombreProducto (uppercase, accented; see the real CDE
    // in examples/DTE-15-M001P004-000000000006702.json).
    expect(document.cuerpoDocumento[0].descripcion).toBe("DONACIÓN");
  });

  it("names the provider in the payment reference: Wompi unchanged, n1co labelled n1co", () => {
    const wompi = buildCdeDocument(wompiSample as WompiWebhook, emisorConfig, {
      sequence: 1,
      issuedAt: new Date("2026-06-02T14:05:20.742-06:00")
    }) as Record<string, any>;
    const n1co = buildCdeDocument({
      IdCuenta: "",
      FechaTransaccion: "2026-10-10T18:00:00.000Z",
      Monto: "25.50",
      IdTransaccion: "n1co-22805",
      ResultadoTransaccion: "ExitosaAprobada",
      CodigoAutorizacion: "831000",
      Cantidad: 1,
      EsProductiva: false,
      Proveedor: "N1CO",
      EnlacePago: { Id: 22805, IdentificadorEnlaceComercio: "di_n1co" },
      Cliente: { Nombre: "Ana Pérez", EMail: "ana@example.org" }
    }, emisorConfig, { sequence: 2, issuedAt: new Date("2026-10-10T12:00:00-06:00") }) as Record<string, any>;

    expect(wompi.otrosDocumentos[0].descDocumento).toBe("Referencia Wompi");
    expect(wompi.apendice[0]).toMatchObject({ campo: "IdTransaccion", etiqueta: "Wompi" });
    expect(n1co.otrosDocumentos[0]).toMatchObject({ descDocumento: "Referencia n1co", detalleDocumento: "n1co-22805" });
    expect(n1co.apendice.slice(0, 3)).toEqual([
      { campo: "IdTransaccion", etiqueta: "n1co", valor: "n1co-22805" },
      { campo: "Autorizacion", etiqueta: "Código de autorización", valor: "831000" },
      { campo: "Aplicativo", etiqueta: "Aplicativo", valor: "n1co" }
    ]);
    expect(n1co.resumen.pagos[0]).toMatchObject({ montoPago: 25.5, referencia: "831000" });
  });

  it("uses the approved employee activity for domestic donations and preserves explicit activity", () => {
    const document = buildCdeDocument(wompiSample as WompiWebhook, emisorConfig, { sequence: 1 }) as Record<string, any>;
    expect(document.receptor).toMatchObject({ codDomiciliado: 1, codActividad: "10001", descActividad: "Empleados" });
    document.receptor.codActividad = "62010";
    document.receptor.descActividad = "Programación informática";
    const advanced = buildAdvancedCdeDocument(document, emisorConfig, { sequence: 2 }) as Record<string, any>;
    expect(advanced.receptor).toMatchObject({ codActividad: "62010", descActividad: "Programación informática" });
  });

  it("keeps activity null for non-domiciled donors", () => {
    const document = buildCdeDocument({
      ...wompiSample,
      Cliente: { ...wompiSample.Cliente, CodigoPais: "US" }
    } as WompiWebhook, emisorConfig, { sequence: 1 }) as Record<string, any>;
    expect(document.receptor).toMatchObject({ codDomiciliado: 2, codActividad: null, descActividad: null });
  });

  it.each(["10000002-7", "100000027"])("keeps DUI and employee activity fiscal-ready across issuance paths: %s", (dui) => {
    const webhook = buildCdeDocument({
      ...wompiSample,
      Cliente: { ...wompiSample.Cliente, DocumentoIdentidad: dui }
    } as WompiWebhook, emisorConfig, { sequence: 1 });
    const direct = buildDirectCdeDocument({
      donorName: "Donante Demo", donorDocumentType: "13", donorDocument: dui, amount: "10.00"
    }, emisorConfig, { sequence: 2 });
    const advancedInput = structuredClone(direct) as Record<string, any>;
    advancedInput.receptor.numDocumento = dui;
    advancedInput.receptor.codActividad = null;
    advancedInput.receptor.descActividad = null;
    const advanced = buildAdvancedCdeDocument(advancedInput, emisorConfig, { sequence: 3 });

    for (const document of [webhook, direct, advanced]) {
      expect(document.receptor).toMatchObject({
        tipoDocumento: "13", numDocumento: "100000027",
        codActividad: "10001", descActividad: "Empleados"
      });
      // The retention-document rename must never leak into a donation receptor.
      expect(document.receptor).not.toHaveProperty("numeroDocumento");
    }
    expect(advancedInput.receptor.numDocumento).toBe(dui);
    expect(advancedInput.receptor.codActividad).toBeNull();
  });

  it("uses a reserved generation code for a Wompi CDE", () => {
    const document = buildCdeDocument(wompiSample as WompiWebhook, emisorConfig, {
      sequence: 31,
      codigoGeneracion: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA"
    });

    expect((document.identificacion as Record<string, unknown>).codigoGeneracion)
      .toBe("AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA");
  });

  it("builds a schema-valid CDE for cent amounts that are not binary-exact", () => {
    const document = buildCdeDocument(
      { ...wompiSample, Monto: "1.11" } as WompiWebhook,
      emisorConfig,
      {
        sequence: 1,
        issuedAt: new Date("2026-07-13T16:06:23.4101468-06:00")
      }
    ) as Record<string, any>;

    expect(document.cuerpoDocumento[0].valorUni).toBe(1.11);
    expect(document.cuerpoDocumento[0].valor).toBe(1.11);
    expect(document.resumen.valorTotal).toBe(1.11);
    expect(document.resumen.pagos[0].montoPago).toBe(1.11);
  });

  // A float multipleOf check rejected ~12% of cent amounts (21.15 / 1e-8 is
  // 2114999999.9999998), stranding completed entregas without a CDE. Every cent amount
  // is an exact multiple of the schema's 0.01 and 1e-8 as MH reads the JSON.
  it("builds a schema-valid CDE for every cent amount up to $1,000", () => {
    const document = buildCdeDocument({ ...wompiSample, Monto: "21.15" } as WompiWebhook, emisorConfig, {
      sequence: 1,
      issuedAt: new Date("2026-10-29T20:38:49.827-06:00")
    }) as Record<string, any>;
    const rejected: number[] = [];
    for (let cents = 1; cents <= 100_000; cents += 1) {
      const amount = Number((cents / 100).toFixed(2));
      document.cuerpoDocumento[0].valorUni = amount;
      document.cuerpoDocumento[0].valor = amount;
      document.resumen.valorTotal = amount;
      document.resumen.pagos[0].montoPago = amount;
      try {
        validateCde(document);
      } catch {
        rejected.push(amount);
      }
    }

    expect(rejected.slice(0, 10)).toEqual([]);
  });

  it.each([
    ["/resumen/valorTotal", "must be multiple of 0.01", (draft: Record<string, any>) => {
      draft.resumen.valorTotal = 21.155;
    }],
    ["/cuerpoDocumento/0/valor", "must be multiple of 1e-8", (draft: Record<string, any>) => {
      draft.cuerpoDocumento[0].valor = 21.150000001;
    }]
  ])("still rejects an amount finer than the schema allows at %s", (path, message, corrupt) => {
    const draft = buildCdeDocument(wompiSample as WompiWebhook, emisorConfig, {
      sequence: 1,
      issuedAt: new Date("2026-06-02T14:05:20.742-06:00")
    }) as Record<string, any>;
    corrupt(draft);

    let detail = "";
    try {
      buildAdvancedCdeDocument(draft, emisorConfig, { sequence: 2, environment: "00" });
    } catch (error) {
      detail = error instanceof DocumentSchemaValidationError ? error.detail : String(error);
    }
    expect(detail).toBe(`${path} ${message}`);
  });

  it("pins the CDE descripcion to DONACIÓN even when the Wompi link carries a product name", () => {
    const document = buildCdeDocument(
      { ...wompiSample, EnlacePago: { ...wompiSample.EnlacePago, NombreProducto: "Testing" } } as WompiWebhook,
      emisorConfig,
      { sequence: 1, issuedAt: new Date("2026-06-02T14:05:20.742-06:00") }
    ) as Record<string, any>;

    // "Testing" (a Wompi link name) must never reach the fiscal document.
    expect(document.cuerpoDocumento[0].descripcion).toBe("DONACIÓN");
  });

  it("pins the quick (direct) CDE descripcion to DONACIÓN", () => {
    const document = buildDirectCdeDocument(
      { donorName: "Donante Directo", donorDocument: "SIN-DOCUMENTO", donorDocumentType: "37", amount: "5.00" },
      emisorConfig,
      { sequence: 3, environment: "00", issuedAt: new Date("2026-06-02T14:05:20.742-06:00") }
    ) as Record<string, any>;

    expect(document.cuerpoDocumento[0].descripcion).toBe("DONACIÓN");
  });

  it("bypasses final validation only for direct template previews", () => {
    const invalidInput = {
      donorName: "Vista previa",
      donorDocument: "SIN-DOCUMENTO",
      donorDocumentType: "99",
      amount: "1.11"
    };
    const options = {
      sequence: 3,
      environment: "00" as const,
      issuedAt: new Date("2026-06-02T14:05:20.742-06:00")
    };

    const preview = buildDirectCdeDocument(invalidInput, emisorConfig, {
      ...options,
      templatePreview: true
    }) as Record<string, any>;

    expect(preview.receptor.tipoDocumento).toBe("99");
    expect(() => buildDirectCdeDocument(invalidInput, emisorConfig, options)).toThrow(/CAT-022/i);
  });

  it("builds a CDE for real payment-link payloads without document or address", () => {
    const cliente: Record<string, unknown> = { ...wompiSample.Cliente };
    delete cliente.DocumentoIdentidad;
    delete cliente.Direccion;
    const document = buildCdeDocument({ ...wompiSample, Cliente: cliente } as WompiWebhook, emisorConfig, {
      sequence: 1,
      issuedAt: new Date("2026-06-02T14:05:20.742-06:00")
    }) as Record<string, any>;

    expect(document.receptor.tipoDocumento).toBe("37");
    expect(document.receptor.numDocumento).toBe("SIN-DOCUMENTO");
    expect(document.receptor.direccion).toEqual({
      departamento: emisorConfig.direccion.departamento,
      municipio: emisorConfig.direccion.municipio,
      distrito: emisorConfig.direccion.distrito,
      complemento: FALLBACK_COMPLEMENTO
    });
  });

  it("sends DUI as nine digits without punctuation under MH field 39 rule 10", () => {
    const document = buildCdeDocument(
      { ...wompiSample, Cliente: { ...wompiSample.Cliente, DocumentoIdentidad: "100000027" } } as WompiWebhook,
      emisorConfig,
      {
        sequence: 1,
        issuedAt: new Date("2026-06-02T14:05:20.742-06:00")
      }
    ) as Record<string, any>;

    expect(document.receptor.tipoDocumento).toBe("13");
    expect(document.receptor.numDocumento).toBe("100000027");
  });

  it("classifies non-DUI donor documents as Otro (CAT-022 37)", () => {
    const document = buildCdeDocument(
      { ...wompiSample, Cliente: { ...wompiSample.Cliente, DocumentoIdentidad: "P-A123456" } } as WompiWebhook,
      emisorConfig,
      {
        sequence: 1,
        issuedAt: new Date("2026-06-02T14:05:20.742-06:00")
      }
    ) as Record<string, any>;

    expect(document.receptor.tipoDocumento).toBe("37");
    expect(document.receptor.numDocumento).toBe("P-A123456");
  });

  it("falls back to the emisor geography when the quick CDE has no donor address", () => {
    const document = buildDirectCdeDocument(
      { donorName: "Donante Directo", donorDocument: "SIN-DOCUMENTO", donorDocumentType: "37", amount: "5.00" },
      emisorConfig,
      { sequence: 3, environment: "00", issuedAt: new Date("2026-06-02T14:05:20.742-06:00") }
    ) as Record<string, any>;

    expect(document.receptor.direccion).toEqual({
      departamento: emisorConfig.direccion.departamento,
      municipio: emisorConfig.direccion.municipio,
      distrito: emisorConfig.direccion.distrito,
      complemento: FALLBACK_COMPLEMENTO
    });
  });

  it("carries a verified payment reference and the donor's own geography on a quick CDE", () => {
    const document = buildDirectCdeDocument(
      {
        donorName: "Donante Referenciado",
        donorDocumentType: "13",
        donorDocument: "10000002-7",
        amount: "3000.00",
        donorAddress: "Calle Ejemplo 123",
        donorDepartamento: "06",
        donorMunicipio: "23",
        donorDistrito: "14"
      },
      emisorConfig,
      {
        sequence: 4,
        environment: "01",
        issuedAt: new Date("2026-06-02T14:05:20.742-06:00"),
        payment: { providerLabel: "n1co", reference: "N1-40001", authorization: "000123" }
      }
    ) as Record<string, any>;

    expect(document.otrosDocumentos).toEqual([
      { codDocAsociado: 1, descDocumento: "Referencia n1co", detalleDocumento: "N1-40001" }
    ]);
    expect(document.resumen.pagos).toEqual([
      { codigo: emisorConfig.paymentMethodCode, montoPago: 3000, referencia: "000123" }
    ]);
    expect(document.apendice).toEqual([
      { campo: "Origen", etiqueta: "Origen", valor: "DTE rápido" },
      { campo: "IdTransaccion", etiqueta: "n1co", valor: "N1-40001" },
      { campo: "Autorizacion", etiqueta: "Código de autorización", valor: "000123" }
    ]);
    expect(JSON.stringify(document)).not.toContain("Donación offline");
    expect(document.receptor.direccion).toEqual({
      departamento: "06",
      municipio: "23",
      distrito: "14",
      complemento: "Calle Ejemplo 123"
    });
  });

  it("refuses a partial or uncatalogued quick CDE geography", () => {
    const base = { donorName: "Donante Directo", donorDocument: "SIN-DOCUMENTO", donorDocumentType: "37", amount: "5.00" };
    const options = { sequence: 3, environment: "00" as const };

    expect(() => buildDirectCdeDocument({ ...base, donorDepartamento: "06" }, emisorConfig, options))
      .toThrow("Complete departamento, municipio y distrito");
    expect(() => buildDirectCdeDocument(
      { ...base, donorDepartamento: "06", donorMunicipio: "99", donorDistrito: "14" },
      emisorConfig,
      options
    )).toThrow(/CAT-013/);
  });

  it("accepts valid DUI check-digit vectors in CDE receptor data", () => {
    const document = buildCdeDocument(
      { ...wompiSample, Cliente: { ...wompiSample.Cliente, DocumentoIdentidad: "00000000-0" } } as WompiWebhook,
      emisorConfig,
      {
        sequence: 1,
        issuedAt: new Date("2026-06-02T14:05:20.742-06:00")
      }
    ) as Record<string, any>;

    expect(document.receptor.tipoDocumento).toBe("13");
    expect(document.receptor.numDocumento).toBe("000000000");
  });

  it("rejects invalid DUI check digits before building a CDE for MH", () => {
    expect(() =>
      buildCdeDocument(
        { ...wompiSample, Cliente: { ...wompiSample.Cliente, DocumentoIdentidad: "00000000-9" } } as WompiWebhook,
        emisorConfig,
        {
          sequence: 1,
          issuedAt: new Date("2026-06-02T14:05:20.742-06:00")
        }
      )
    ).toThrow(/DUI.*digito verificador/i);
  });

  it("rejects invalid DUI values in advanced CDE drafts", () => {
    const draft = buildCdeDocument(
      { ...wompiSample, Cliente: { ...wompiSample.Cliente, DocumentoIdentidad: "00016297-5" } } as WompiWebhook,
      emisorConfig,
      {
        sequence: 1,
        issuedAt: new Date("2026-06-02T14:05:20.742-06:00")
      }
    ) as Record<string, any>;
    draft.receptor.numDocumento = "00016297-6";

    expect(() =>
      buildAdvancedCdeDocument(draft, emisorConfig, {
        sequence: 2,
        environment: "00",
        issuedAt: new Date("2026-06-02T14:05:20.742-06:00")
      })
    ).toThrow(/DUI.*digito verificador/i);
  });

  it("replaces every advanced-draft issuer field from trusted configuration", () => {
    const draft = buildCdeDocument(
      wompiSample as WompiWebhook,
      emisorConfig,
      { sequence: 1 }
    ) as Record<string, any>;
    draft.emisor = {
      ...draft.emisor,
      numDocumento: "06142803901122",
      nombre: "Attacker",
      correo: "attacker@example.org"
    };

    const generated = buildAdvancedCdeDocument(draft, emisorConfig, {
      sequence: 2,
      environment: "00"
    });

    expect(generated.emisor).toEqual(cdeEmisorFromConfig(emisorConfig));
    expect(() =>
      assertCdeIssuerMatchesConfig(generated, emisorConfig)
    ).not.toThrow();
  });

  it("rejects any persisted issuer drift before signing", () => {
    const draft = buildCdeDocument(
      wompiSample as WompiWebhook,
      emisorConfig,
      { sequence: 1 }
    );
    const trusted = buildAdvancedCdeDocument(
      draft,
      emisorConfig,
      { sequence: 2, environment: "00" }
    );
    (trusted.emisor as Record<string, unknown>).correo =
      "changed@example.org";

    expect(() =>
      assertCdeIssuerMatchesConfig(trusted, emisorConfig)
    ).toThrow(/emisor/i);
  });

  it("normalizes omitted optional issuer fields for every builder across persistence", () => {
    const config = {
      ...emisorConfig,
      direccion: { ...emisorConfig.direccion }
    } as Partial<EmisorConfig>;
    delete config.nrc;
    delete config.nombreComercial;
    delete config.codEstable;
    delete config.codPuntoVenta;
    const trustedConfig = config as EmisorConfig;
    const wompiDocument = buildCdeDocument(
      wompiSample as WompiWebhook,
      trustedConfig,
      { sequence: 1 }
    );
    const directDocument = buildDirectCdeDocument(
      {
        donorName: "Donante Directo",
        donorDocumentType: "37",
        donorDocument: "SIN-DOCUMENTO",
        amount: "5.00"
      },
      trustedConfig,
      { sequence: 2, environment: "00" }
    );
    const advancedDocument = buildAdvancedCdeDocument(wompiDocument, trustedConfig, {
      sequence: 3,
      environment: "00"
    });

    for (const generated of [wompiDocument, directDocument, advancedDocument]) {
      const persisted = JSON.parse(JSON.stringify(generated)) as Record<string, any>;

      expect(persisted.emisor).toMatchObject({
        nrc: null,
        nombreComercial: null,
        codEstable: null,
        codPuntoVenta: null
      });
      expect(() =>
        assertCdeIssuerMatchesConfig(persisted, trustedConfig)
      ).not.toThrow();
    }
  });

  it("does not alias the generated issuer address to trusted configuration", () => {
    const config: EmisorConfig = {
      ...emisorConfig,
      direccion: { ...emisorConfig.direccion }
    };
    const originalComplemento = config.direccion.complemento;
    const draft = buildCdeDocument(
      wompiSample as WompiWebhook,
      config,
      { sequence: 1 }
    );
    const generated = buildAdvancedCdeDocument(draft, config, {
      sequence: 2,
      environment: "00"
    });
    const generatedAddress = (generated.emisor as Record<string, any>)
      .direccion as Record<string, unknown>;

    generatedAddress.complemento = "Changed after generation";

    expect.soft(config.direccion.complemento).toBe(originalComplemento);
    expect(() =>
      assertCdeIssuerMatchesConfig(generated, config)
    ).toThrow(/emisor/i);
  });

  it("rejects country codes outside CAT-020 before building a CDE for MH", () => {
    expect(() =>
      buildCdeDocument(
        { ...wompiSample, Cliente: { ...wompiSample.Cliente, DocumentoIdentidad: "00000000-0", CodigoPais: "ZZ" } } as WompiWebhook,
        emisorConfig,
        {
          sequence: 1,
          issuedAt: new Date("2026-06-02T14:05:20.742-06:00")
        }
      )
    ).toThrow(/CAT-020/i);
  });

  it("rejects advanced CDE catalog values outside their MH catalogs", () => {
    const draft = buildCdeDocument(
      { ...wompiSample, Cliente: { ...wompiSample.Cliente, DocumentoIdentidad: "00000000-0" } } as WompiWebhook,
      emisorConfig,
      {
        sequence: 1,
        issuedAt: new Date("2026-06-02T14:05:20.742-06:00")
      }
    ) as Record<string, any>;
    draft.receptor.direccion = {
      departamento: "06",
      municipio: "22",
      distrito: "01",
      complemento: "Direccion de prueba"
    };
    draft.receptor.tipoDocumento = "99";
    draft.receptor.codDomiciliado = 9;
    draft.cuerpoDocumento[0].tipoDonacion = 9;
    draft.cuerpoDocumento[0].uniMedida = 999;
    draft.resumen.pagos[0].codigo = "ZZ";
    draft.otrosDocumentos[0].codDocAsociado = 99;

    expect(() =>
      buildAdvancedCdeDocument(draft, emisorConfig, {
        sequence: 2,
        environment: "00",
        issuedAt: new Date("2026-06-02T14:05:20.742-06:00")
      })
    ).toThrow(/catálogo/i);
  });

  it("rejects advanced CDE address codes from a different department", () => {
    const draft = buildCdeDocument(
      { ...wompiSample, Cliente: { ...wompiSample.Cliente, DocumentoIdentidad: "00000000-0" } } as WompiWebhook,
      emisorConfig,
      {
        sequence: 1,
        issuedAt: new Date("2026-06-02T14:05:20.742-06:00")
      }
    ) as Record<string, any>;
    draft.receptor.direccion = {
      departamento: "06",
      municipio: "13",
      distrito: "22",
      complemento: "Direccion de prueba"
    };

    expect(() =>
      buildAdvancedCdeDocument(draft, emisorConfig, {
        sequence: 2,
        environment: "00",
        issuedAt: new Date("2026-06-02T14:05:20.742-06:00")
      })
    ).toThrow(/catálogo/i);
  });

  it("uses the intent donorOverride for the receptor with real donor-chosen catalog codes", () => {
    const document = buildCdeDocument(
      { ...wompiSample, Cliente: { ...wompiSample.Cliente, DocumentoIdentidad: undefined, Direccion: undefined } } as WompiWebhook,
      emisorConfig,
      {
        sequence: 1,
        issuedAt: new Date("2026-06-02T14:05:20.742-06:00"),
        donorOverride: {
          tipoDocumento: "13",
          numDocumento: "10000002-7",
          nombre: "Ana Donante",
          correo: "ana@example.org",
          telefono: "70001111",
          direccion: {
            departamento: "05",
            municipio: "24",
            distrito: "01",
            complemento: "Calle Donante 123, Antiguo Cuscatlán"
          }
        }
      }
    ) as Record<string, any>;

    expect(document.receptor.tipoDocumento).toBe("13");
    expect(document.receptor.numDocumento).toBe("100000027");
    expect(document.receptor.nombre).toBe("Ana Donante");
    expect(document.receptor.correo).toBe("ana@example.org");
    expect(document.receptor.telefono).toBe("70001111");
    // The whole payoff: the receptor address carries the donor's own catalog codes,
    // not the emisor's default geography.
    expect(document.receptor.direccion).toEqual({
      departamento: "05",
      municipio: "24",
      distrito: "01",
      complemento: "Calle Donante 123, Antiguo Cuscatlán"
    });
  });

  it("appends a TipoAportacion apéndice line for a Diezmo intent (descripcion stays DONACIÓN)", () => {
    const document = buildCdeDocument(wompiSample as WompiWebhook, emisorConfig, {
      sequence: 1,
      issuedAt: new Date("2026-06-02T14:05:20.742-06:00"),
      donorOverride: {
        tipoDocumento: "13",
        numDocumento: "10000002-7",
        nombre: "Ana Donante",
        correo: "ana@example.org",
        telefono: null,
        direccion: { departamento: "05", municipio: "24", distrito: "01", complemento: "Calle Donante 123" },
        giftType: "DIEZMO"
      }
    }) as Record<string, any>;

    const tipo = document.apendice.find((entry: any) => entry.campo === "TipoAportacion");
    expect(tipo).toEqual({ campo: "TipoAportacion", etiqueta: "Tipo", valor: "Diezmo" });
    // The legal descripcion is unaffected by the informational tipo.
    expect(document.cuerpoDocumento[0].descripcion).toBe("DONACIÓN");
  });

  it("appends a TipoAportacion apéndice line for an Ofrenda intent", () => {
    const document = buildCdeDocument(wompiSample as WompiWebhook, emisorConfig, {
      sequence: 1,
      issuedAt: new Date("2026-06-02T14:05:20.742-06:00"),
      donorOverride: {
        tipoDocumento: "13",
        numDocumento: "10000002-7",
        nombre: "Ana Donante",
        correo: "ana@example.org",
        telefono: null,
        direccion: { departamento: "05", municipio: "24", distrito: "01", complemento: "Calle Donante 123" },
        giftType: "OFRENDA"
      }
    }) as Record<string, any>;

    const tipo = document.apendice.find((entry: any) => entry.campo === "TipoAportacion");
    expect(tipo).toEqual({ campo: "TipoAportacion", etiqueta: "Tipo", valor: "Ofrenda" });
  });

  it("names the gift purpose on its own apéndice line, right after the Tipo", () => {
    const document = buildCdeDocument(wompiSample as WompiWebhook, emisorConfig, {
      sequence: 1,
      issuedAt: new Date("2026-06-02T14:05:20.742-06:00"),
      donorOverride: {
        tipoDocumento: "13",
        numDocumento: "10000002-7",
        nombre: "Ana Donante",
        correo: "ana@example.org",
        telefono: null,
        direccion: { departamento: "05", municipio: "24", distrito: "01", complemento: "Calle Donante 123" },
        giftType: "OFRENDA",
        giftPurpose: "Campaña de ejemplo"
      }
    }) as Record<string, any>;

    expect(document.apendice.slice(-2)).toEqual([
      { campo: "TipoAportacion", etiqueta: "Tipo", valor: "Ofrenda" },
      { campo: "DestinoAportacion", etiqueta: "Destino", valor: "Campaña de ejemplo" }
    ]);
    expect(document.cuerpoDocumento[0].descripcion).toBe("DONACIÓN");
  });

  it("omits the TipoAportacion apéndice line when the intent carries no gift type", () => {
    const document = buildCdeDocument(wompiSample as WompiWebhook, emisorConfig, {
      sequence: 1,
      issuedAt: new Date("2026-06-02T14:05:20.742-06:00"),
      donorOverride: {
        tipoDocumento: "13",
        numDocumento: "10000002-7",
        nombre: "Ana Donante",
        correo: "ana@example.org",
        telefono: null,
        direccion: { departamento: "05", municipio: "24", distrito: "01", complemento: "Calle Donante 123" }
      }
    }) as Record<string, any>;

    expect(document.apendice.find((entry: any) => entry.campo === "TipoAportacion")).toBeUndefined();
    expect(document.apendice.find((entry: any) => entry.campo === "DestinoAportacion")).toBeUndefined();
  });

  it("marks the receptor non-domiciled with the override país for foreign-donor intents", () => {
    const document = buildCdeDocument(wompiSample as WompiWebhook, emisorConfig, {
      sequence: 1,
      issuedAt: new Date("2026-06-02T14:05:20.742-06:00"),
      donorOverride: {
        tipoDocumento: "03",
        numDocumento: "AB-123456",
        nombre: "John Foreign",
        correo: "john@example.org",
        telefono: null,
        direccion: {
          departamento: "00",
          municipio: "00",
          distrito: "00",
          complemento: "742 Evergreen Terrace, Springfield"
        },
        codPais: "US",
        codDomiciliado: 2
      }
    }) as Record<string, any>;

    expect(document.receptor.codPais).toBe("US");
    expect(document.receptor.codDomiciliado).toBe(2);
    // MH rejects ANY direccion object for a non-domiciled receptor — the 00/00/00
    // extranjero marker AND a valid SV geography both fail with codigoMsg 096 (verified
    // live in ambiente 00). The schema allows null and the receptor-distrito validation
    // is "cuando aplique": for codDomiciliado 2 the direccion travels null; the donor's
    // country rides in codPais and the foreign address stays on the intent record.
    expect(document.receptor.direccion).toBeNull();
    // The donor's typed foreign address must survive on the LEGAL document: it rides
    // the apéndice (informational), since MH forbids a direccion object for
    // non-domiciled receptors. The PDF renders the receptor address from this entry.
    const apendice = document.apendice as Array<{ campo: string; etiqueta: string; valor: string }>;
    const foreign = apendice.find((entry) => entry.campo === "DireccionExtranjera");
    expect(foreign).toEqual({
      campo: "DireccionExtranjera",
      etiqueta: "Dirección en el extranjero",
      valor: "Estados Unidos: 742 Evergreen Terrace, Springfield"
    });
    // Schema cap: valor is 150 max.
    expect(foreign!.valor.length).toBeLessThanOrEqual(150);
  });

  it("adds no foreign-address apéndice for domestic intents", () => {
    const document = buildCdeDocument(wompiSample as WompiWebhook, emisorConfig, {
      sequence: 1,
      issuedAt: new Date("2026-06-02T14:05:20.742-06:00"),
      donorOverride: {
        tipoDocumento: "13",
        numDocumento: "10000002-7",
        nombre: "Example Person",
        correo: "donor@example.org",
        telefono: null,
        direccion: { departamento: "05", municipio: "24", distrito: "01", complemento: "Calle Donante 123" }
      }
    }) as Record<string, any>;
    const apendice = document.apendice as Array<{ campo: string }>;
    expect(apendice.find((entry) => entry.campo === "DireccionExtranjera")).toBeUndefined();
  });

  it("keeps the payload-derived codPais/codDomiciliado when the override carries none", () => {
    const document = buildCdeDocument(wompiSample as WompiWebhook, emisorConfig, {
      sequence: 1,
      issuedAt: new Date("2026-06-02T14:05:20.742-06:00"),
      donorOverride: {
        tipoDocumento: "13",
        numDocumento: "10000002-7",
        nombre: "Ana Donante",
        correo: "ana@example.org",
        telefono: null,
        direccion: { departamento: "05", municipio: "24", distrito: "01", complemento: "Calle Donante 123" }
      }
    }) as Record<string, any>;

    // A domestic intent (no donor_pais) leaves the existing payload-based
    // codPais/codDomiciliado behavior untouched.
    expect(document.receptor.codPais).toBe("SV");
    expect(document.receptor.codDomiciliado).toBe(1);
  });

  it("still validates a DUI donorOverride before building a CDE for MH", () => {
    expect(() =>
      buildCdeDocument(wompiSample as WompiWebhook, emisorConfig, {
        sequence: 1,
        issuedAt: new Date("2026-06-02T14:05:20.742-06:00"),
        donorOverride: {
          tipoDocumento: "13",
          numDocumento: "00000000-9",
          nombre: "Ana Donante",
          correo: "ana@example.org",
          telefono: null,
          direccion: { departamento: "05", municipio: "24", distrito: "01", complemento: "Calle Donante 123" }
        }
      })
    ).toThrow(/DUI.*digito verificador/i);
  });

  it("dates invalidation events at emittedAt while retaining the original CDE date", () => {
    const original = buildCdeDocument(wompiSample as WompiWebhook, emisorConfig, {
      sequence: 1,
      issuedAt: new Date("2026-06-02T14:05:20.742-06:00")
    }) as Record<string, any>;
    const record = {
      id: "dte_1",
      wompi_event_id: "wompi_1",
      tipo_dte: "15",
      environment: "00",
      codigo_generacion: "11111111-1111-4111-8111-111111111111",
      numero_control: "DTE-15-M001P004-000000000000001",
      status: "ACCEPTED",
      plain_json: JSON.stringify(original),
      signed_jws: "signed",
      sello_recibido: "S".repeat(40),
      mh_estado: "PROCESADO",
      mh_observaciones_json: "[]",
      donor_email: null,
      donor_name: null,
      amount_cents: 1000,
      issued_at: "2026-06-02T20:05:20.742Z",
      accepted_at: "2026-06-02T20:06:20.742Z",
      contingency_period_id: null,
      transmission_deferred_at: null,
      transmission_claim_id: null,
      created_at: "2026-06-02T20:05:20.742Z",
      updated_at: "2026-06-02T20:06:20.742Z"
    } satisfies DteDocumentRecord;
    const event = buildInvalidacionEvent(
      record,
      { ...emisorConfig, codEstableMH: "0002", codPuntoVentaMH: "0002", controlPrefix: "00020002" },
      {
        tipoAnulacion: 2,
        motivoAnulacion: "Invalidacion de prueba",
        nombreResponsable: "Responsable Legal",
        tipDocResponsable: "13",
        numDocResponsable: "000000000",
        nombreSolicita: "Operador",
        tipDocSolicita: "13",
        numDocSolicita: "000000000"
      },
      new Date("2026-06-03T15:05:20.742-06:00")
    ) as Record<string, any>;

    expect(event.emisor.codEstableMH).toBe("M001");
    expect(event.emisor.codPuntoVentaMH).toBe("P004");
    expect(event.identificacion.fecEmi).toBe("2026-06-03");
    expect(event.identificacion.horEmi).toBe("15:05:20");
    expect(event.documento.fecEmi).toBe(original.identificacion.fecEmi);
  });
});

// Wompi's production sheet forces the donor's address, so /donar stopped asking for it.
// The complemento is resolved ONCE here and reused by both the CDE receptor and the
// donation_intents backfill, so the fiscal document and the CRM export never disagree.
describe("resolveDonorComplemento", () => {
  const withDireccion = (Direccion: string | undefined): WompiWebhook =>
    ({ ...wompiSample, Cliente: { ...wompiSample.Cliente, Direccion } }) as WompiWebhook;

  it("prefers the complemento the donor typed on the intent", () => {
    expect(resolveDonorComplemento("Calle Donante 123", withDireccion("Av. Wompi 456"))).toBe("Calle Donante 123");
  });

  it("falls back to the Wompi address when the intent carries none", () => {
    expect(resolveDonorComplemento(null, withDireccion("Av. Wompi 456"))).toBe("Av. Wompi 456");
  });

  it("falls back to the constant when neither source has an address", () => {
    expect(resolveDonorComplemento(null, withDireccion(undefined))).toBe(RECEPTOR_ADDRESS_FALLBACK);
  });

  it("treats a whitespace-only Wompi address as absent", () => {
    expect(resolveDonorComplemento(null, withDireccion("   "))).toBe(RECEPTOR_ADDRESS_FALLBACK);
  });

  // MH's fe-cd-v2 caps direccion.complemento at 200. Our form used to enforce that;
  // now the value comes from Wompi, whose hosted-link Direccion has no documented cap.
  it("clamps an oversize Wompi address to MH's 200-character limit", () => {
    const resolved = resolveDonorComplemento(null, withDireccion("A".repeat(250)));
    expect(resolved).toHaveLength(200);
    expect(resolved).toBe("A".repeat(200));
  });
});
