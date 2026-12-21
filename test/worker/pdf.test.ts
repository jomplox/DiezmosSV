import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildDteQrPayload, DTE_PDF_RENDERER_VERSION, loadPdfBrandingLogo, renderDtePdf } from "../../src/worker/services/pdf";
import type { DteDocumentRecord } from "../../src/worker/types";
import { makeDocument } from "./fixtures";
import { FakeArchiveBucket } from "./support/inMemoryD1";
import { corruptJpegBytes, pngBytes, svgBytes } from "./support/rasterFixtures";

describe("DTE PDF rendering", () => {
  it("uses the real comprobante de donacion fiscal layout", async () => {
    const pdf = await renderDtePdf(testDocument());
    const dir = mkdtempSync(join(tmpdir(), "diezmos-pdf-"));
    const pdfPath = join(dir, "cde.pdf");
    const txtPath = join(dir, "cde.txt");
    writeFileSync(pdfPath, pdf);

    execFileSync("pdftotext", ["-layout", pdfPath, txtPath]);
    const text = execFileSync("cat", [txtPath], { encoding: "utf8" });

    expect(text).toContain("DOCUMENTO TRIBUTARIO ELECTRÓNICO");
    expect(text).toContain("COMPROBANTE DE DONACIÓN");
    expect(text).toContain("Código de generación:");
    expect(text).toContain("TIPO DE MODELO:");
    expect(text).toContain("PREVIO / TIPO DTE: 15");
    expect(text).toContain("TIPO DE TRANSMISIÓN:");
    expect(text).toContain("EMISOR:");
    expect(text).toContain("RECEPTOR:");
    expect(text).toContain("CANTIDAD");
    expect(text).toContain("DESCRIPCIÓN");
    expect(text).toContain("VALOR");
    expect(text).toContain("Valor en Letras:");
    expect(text).toContain("CIEN DOLARES 00/100 CTVS.");
    expect(text).toContain("Total de la Donación");
  });

  it("does not invent an employee activity when the fiscal document has none", async () => {
    const record = testDocument();
    const plain = JSON.parse(record.plain_json);
    plain.receptor.descActividad = null;
    record.plain_json = JSON.stringify(plain);
    expect(await renderToText(record)).not.toContain("EMPLEADOS");
  });

  it("uppercases party values except emails and hides the internal establishment code", async () => {
    const record = testDocument();
    const plain = JSON.parse(record.plain_json) as Record<string, any>;
    plain.emisor.nombre = "Misión ExampleOrganization";
    plain.emisor.nombreComercial = "Misión ExampleOrganization";
    plain.emisor.descActividad = "Actividades de organizaciones religiosas";
    plain.emisor.direccion.complemento = "Avenida ejemplo 100";
    plain.emisor.correo = "legacy-email-107@example.com";
    plain.emisor.codEstable = "0002";
    plain.receptor.nombre = "José Pérez";
    plain.receptor.descActividad = "Servicios profesionales";
    plain.receptor.tipoDocumento = "03";
    plain.receptor.numDocumento = "ab123456789";
    plain.receptor.direccion.complemento = "Colonia Escalón";
    plain.receptor.correo = "Donor.Mixed@Example.Org";
    record.plain_json = JSON.stringify(plain);
    const originalJson = record.plain_json;

    const text = await renderToText(record);

    expect(text).toContain("MISIÓN EXAMPLEORGANIZATION");
    expect(text).toContain("ACTIVIDADES DE ORGANIZACIONES RELIGIOSAS");
    expect(text).toContain("AVENIDA EJEMPLO 100");
    expect(text).toContain("JOSÉ PÉREZ");
    expect(text).toContain("SERVICIOS PROFESIONALES");
    expect(text).toContain("AB123456789");
    expect(text).toContain("COLONIA ESCALÓN");
    expect(text).toContain("SAN SALVADOR");
    expect(text).toContain("legacy-email-107@example.com");
    expect(text).toContain("Donor.Mixed@Example.Org");
    expect(text).not.toContain("Misión ExampleOrganization");
    expect(text).not.toContain("José Pérez");
    expect(text).not.toContain("ab123456789");
    expect(text).not.toContain("12345678-9");
    expect(text).not.toContain("LEGACY-EMAIL-107@EXAMPLE.COM");
    expect(text).not.toContain("DONOR.MIXED@EXAMPLE.ORG");
    expect(text).not.toContain("(0002)");
    expect(record.plain_json).toBe(originalJson);
  });

  it("versions the shrink-to-fit party address renderer as PDF evidence v7", () => {
    expect(DTE_PDF_RENDERER_VERSION).toBe("cde-pdf:v7");
  });

  it("prints the gift purpose under the donation line only when the CDE carries one", async () => {
    const record = testDocument();
    expect(await renderToText(record)).not.toContain("Destino:");

    const plain = JSON.parse(record.plain_json) as Record<string, any>;
    plain.apendice = [
      ...(plain.apendice ?? []),
      { campo: "DestinoAportacion", etiqueta: "Destino", valor: "Campaña de ejemplo" }
    ];
    record.plain_json = JSON.stringify(plain);

    expect(await renderToText(record)).toMatch(/DONACI[ÓO]N[^\n]*\n\s*Destino: Campaña de ejemplo/);
  });

  it("prints amounts of $1,000 and more with a thousands separator", async () => {
    const record = testDocument();
    const plain = JSON.parse(record.plain_json) as Record<string, any>;
    plain.cuerpoDocumento[0].valorUni = 1500;
    plain.cuerpoDocumento[0].valor = 1500;
    plain.resumen.valorTotal = 1500;
    plain.resumen.pagos[0].montoPago = 1500;
    record.plain_json = JSON.stringify(plain);
    const text = await renderToText(record);
    expect(text).toContain("1,500.00");
    expect(text).not.toContain("1500.00");
  });

  it("renders the currency code in black like the surrounding label", async () => {
    const pdf = await renderDtePdf(testDocument());
    const dir = mkdtempSync(join(tmpdir(), "diezmos-pdf-currency-"));
    const pdfPath = join(dir, "cde-currency.pdf");
    const ppmPrefix = join(dir, "cde-currency");
    writeFileSync(pdfPath, pdf);
    execFileSync("pdftoppm", ["-r", "72", "-singlefile", pdfPath, ppmPrefix]);
    const image = readPpm(`${ppmPrefix}.ppm`);
    const currencyCrop = { left: 460, right: 490, top: 88, bottom: 108 };

    expect(pixelCount(image, currencyCrop, (red, green, blue) => red - green > 18 && red - blue > 18)).toBe(0);
    expect(pixelCount(image, currencyCrop, (red, green, blue) => red < 100 && green < 100 && blue < 100)).toBeGreaterThan(8);
  });

  it("labels the receptor document by CAT-022 type and renders the full geographic address", async () => {
    const text = await renderToText(testDocument());

    expect(text).toMatch(/DUI:\s+10000002-7/);
    expect(text).not.toMatch(/NIT:\s+10000002-7/);
    // Receptor address: complemento + distrito/municipio/departamento NAMES (dept 06 / muni 23 / distrito 03).
    expect(text).toContain("AYUTUX");
    expect(text).toContain("AYUTUXTEPEQUE");
    expect(text).toContain("SAN SALVADOR CENTRO");
    expect(text).toContain("SAN SALVADOR");
  });

  it("renders the emisor geographic address labels", async () => {
    const text = await renderToText(testDocument());

    // Emisor dir: dept 06 / muni 22 / distrito 01.
    expect(text).toContain("AGUILARES");
    expect(text).toContain("SAN SALVADOR ESTE");
  });

  it("wraps a long emisor address instead of overflowing into the receptor box", async () => {
    const text = await renderToText(testDocument());
    const lines = text.split("\n");

    // The emisor address (complemento + AGUILARES, SAN SALVADOR ESTE, SAN SALVADOR + phone)
    // is far too wide for the 294pt box, so it must wrap onto multiple rendered lines: the head
    // ("AVENIDA EJEMPLO 100") and the tail ("SAN SALVADOR ESTE") land on DIFFERENT extracted lines.
    const head = lines.findIndex((line) => line.includes("AVENIDA EJEMPLO 100"));
    const tail = lines.findIndex((line) => line.includes("SAN SALVADOR ESTE"));
    expect(head).toBeGreaterThanOrEqual(0);
    expect(tail).toBeGreaterThanOrEqual(0);
    expect(tail).not.toBe(head);
    // Wrapping must preserve the geographic segment intact (not split "SAN SALVADOR" mid-phrase).
    expect(text).toContain("SAN SALVADOR ESTE");

    // Overlap symptom (the live bug): the entire emisor address rendered as ONE over-wide line
    // — complemento + every geographic segment + the emisor phone — that ran straight through the
    // emisor box's right edge into the receptor column. Assert that single-line pattern (head
    // "AVENIDA EJEMPLO 100" AND tail "SAN SALVADOR ESTE" AND emisor phone "7000-0004" together) is gone.
    // (pdftotext -layout legitimately places the emisor and receptor columns on the same y, so
    // co-occurrence of the two columns on one extracted line is NOT the symptom — the symptom is
    // the whole address collapsed onto a single over-wide emisor line.)
    const overrun = lines.filter(
      (line) => line.includes("AVENIDA EJEMPLO 100") && line.includes("SAN SALVADOR ESTE") && line.includes("7000-0004")
    );
    expect(overrun).toEqual([]);
  });

  it("keeps the emisor correo visible even when the wrapped address takes two lines", async () => {
    // The emisor box clamps at 3 rendered lines. With the fixture emisor address the
    // wrapped address needs two of them, so the correo must ride on the (short)
    // establishment line instead of occupying a fourth line that would be clamped.
    const text = await renderToText(testDocument());
    expect(text).toContain("legacy-contact-4@example.com");
  });

  it("keeps short addresses on a single unwrapped line", async () => {
    const document = withReceptor(testDocument(), {
      direccion: { departamento: "06", municipio: "23", distrito: "03", complemento: "Col 1" },
      telefono: null,
      correo: null
    });
    const text = await renderToText(document);
    const lines = text.split("\n");

    // A short receptor address fits in one line: complemento + geography all together.
    const receptorLine = lines.filter(
      (line) => line.includes("COL 1") && line.includes("AYUTUXTEPEQUE") && line.includes("SAN SALVADOR")
    );
    expect(receptorLine.length).toBeGreaterThan(0);
  });

  it("keeps the receptor phone and correo visible when a long address fills the box", async () => {
    // The receptor box clamps at 3 rendered lines. A long complemento plus its geography
    // labels fills them at the normal size, and the clamp cut the line right after the
    // phone, so the donor's correo never printed.
    const document = withReceptor(testDocument(), {
      direccion: {
        departamento: "06",
        municipio: "23",
        distrito: "14",
        complemento: "Entre Calle Ejemplo Norte y 21 Calle Poniente, 29 Avenida Ejemplo 1127, San Salvador"
      },
      telefono: "70000009",
      correo: "donante.largo@example.com"
    });

    const text = await renderToText(document);

    expect(text).toContain("donante.largo@example.com");
    expect(text).toContain("70000009");
    expect(text).toContain("29 AVENIDA EJEMPLO 1127");
    expect(text).toContain("SAN SALVADOR CENTRO");
    expect(text).not.toContain("…");
  });

  it("renders a foreign receptor address as complemento + CAT-020 country, without the 00-code labels", async () => {
    const document = withReceptor(testDocument(), {
      direccion: { departamento: "00", municipio: "00", distrito: "00", complemento: "742 Evergreen Tce" },
      codPais: "US",
      codDomiciliado: 2
    });

    const text = await renderToText(document);

    // The donor's foreign address plus their CAT-020 country label...
    expect(text).toContain("742 EVERGREEN TCE");
    expect(text).toContain("ESTADOS UNIDOS");
    // ...and never the "Otro (Para extranjeros)" placeholder printed three times
    // (the 00 code's label in CAT-008/012/013).
    expect(text).not.toContain("OTRO (PARA EXTRANJEROS)");
  });

  it("labels a NIT receptor with the NIT: prefix", async () => {
    const document = withReceptor(testDocument(), {
      tipoDocumento: "36",
      numDocumento: "06142803901121"
    });

    const text = await renderToText(document);

    // 14-digit NIT is hyphenated by formatDocument and follows the NIT: label.
    expect(text).toMatch(/NIT:\s+0614-280390-112-1/);
    expect(text).not.toMatch(/DUI:\s+0614-280390-112-1/);
  });

  it("draws the built-in logo as vector paths instead of an embedded raster image", async () => {
    const pdf = await renderDtePdf(testDocument());
    const pdfBody = Buffer.from(pdf).toString("latin1");

    expect(pdfBody).not.toContain("/Subtype /Image");
  });

  it("uses the MH public consultation QR URL with generation code and issue date", () => {
    const url = new URL(buildDteQrPayload(testDocument()));

    expect(url.href).toBe("https://admin.factura.gob.sv/consultaPublica?ambiente=00&codGen=6CAE5F7E-A590-4573-8EF2-FE48B14796C4&fechaEmi=2026-06-25");
    expect(url.searchParams.get("estado")).toBeNull();
    expect(url.searchParams.get("tipoDte")).toBeNull();
    expect(url.searchParams.get("codigoGeneracion")).toBeNull();
    expect(url.searchParams.get("sello")).toBeNull();
  });

  it("marks invalidated CDE PDFs and updates the QR payload", async () => {
    const invalidated = { ...testDocument(), status: "INVALIDATED" };
    const url = new URL(buildDteQrPayload(invalidated));
    expect(url.searchParams.get("estado")).toBe("INVALIDADO");

    const pdf = await renderDtePdf(invalidated);
    const dir = mkdtempSync(join(tmpdir(), "diezmos-pdf-invalidated-"));
    const pdfPath = join(dir, "cde-invalidated.pdf");
    writeFileSync(pdfPath, pdf);

    const ppmPrefix = join(dir, "cde-invalidated");
    execFileSync("pdftoppm", ["-r", "72", "-singlefile", pdfPath, ppmPrefix]);
    const watermarkBounds = redPixelBounds(readPpm(`${ppmPrefix}.ppm`), {
      top: 230,
      bottom: 650
    });

    expect(watermarkBounds.count).toBeGreaterThan(900);
    expect(watermarkBounds.width).toBeGreaterThan(360);
    expect(watermarkBounds.height).toBeGreaterThan(220);
  });
});

async function renderToText(record: DteDocumentRecord): Promise<string> {
  const pdf = await renderDtePdf(record);
  const dir = mkdtempSync(join(tmpdir(), "diezmos-pdf-text-"));
  const pdfPath = join(dir, "cde.pdf");
  const txtPath = join(dir, "cde.txt");
  writeFileSync(pdfPath, pdf);
  execFileSync("pdftotext", ["-layout", pdfPath, txtPath]);
  return readFileSync(txtPath, "utf8");
}

function withReceptor(record: DteDocumentRecord, receptor: Record<string, unknown>): DteDocumentRecord {
  const document = JSON.parse(record.plain_json) as { receptor?: Record<string, unknown> };
  document.receptor = { ...document.receptor, ...receptor };
  return { ...record, plain_json: JSON.stringify(document) };
}

function readPpm(path: string): { width: number; height: number; pixels: Buffer } {
  const bytes = readFileSync(path);
  let offset = 0;
  const isWhitespace = (byte: number) => byte === 9 || byte === 10 || byte === 13 || byte === 32;
  const skipWhitespaceAndComments = () => {
    while (offset < bytes.length) {
      if (isWhitespace(bytes[offset])) {
        offset += 1;
        continue;
      }
      if (bytes[offset] === 35) {
        while (offset < bytes.length && bytes[offset] !== 10) offset += 1;
        continue;
      }
      break;
    }
  };
  const nextToken = () => {
    skipWhitespaceAndComments();
    const start = offset;
    while (offset < bytes.length && !isWhitespace(bytes[offset])) offset += 1;
    return bytes.subarray(start, offset).toString("ascii");
  };

  expect(nextToken()).toBe("P6");
  const width = Number(nextToken());
  const height = Number(nextToken());
  expect(Number(nextToken())).toBe(255);
  skipWhitespaceAndComments();
  return { width, height, pixels: bytes.subarray(offset) };
}

function redPixelBounds(
  image: { width: number; height: number; pixels: Buffer },
  crop: { top: number; bottom: number }
): { count: number; width: number; height: number } {
  let minX = image.width;
  let maxX = -1;
  let minY = image.height;
  let maxY = -1;
  let count = 0;
  for (let y = crop.top; y < Math.min(crop.bottom, image.height); y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const index = (y * image.width + x) * 3;
      const red = image.pixels[index];
      const green = image.pixels[index + 1];
      const blue = image.pixels[index + 2];
      if (red > 210 && green < 235 && blue < 235 && red - green > 18 && red - blue > 18) {
        count += 1;
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
    }
  }
  return {
    count,
    width: maxX >= minX ? maxX - minX + 1 : 0,
    height: maxY >= minY ? maxY - minY + 1 : 0
  };
}

function pixelCount(
  image: { width: number; height: number; pixels: Buffer },
  crop: { left: number; right: number; top: number; bottom: number },
  matches: (red: number, green: number, blue: number) => boolean
): number {
  let count = 0;
  for (let y = crop.top; y < Math.min(crop.bottom, image.height); y += 1) {
    for (let x = crop.left; x < Math.min(crop.right, image.width); x += 1) {
      const index = (y * image.width + x) * 3;
      if (matches(image.pixels[index], image.pixels[index + 1], image.pixels[index + 2])) {
        count += 1;
      }
    }
  }
  return count;
}

describe("renderDtePdf unicode sanitization", () => {
  it("replaces unsupported Unicode from donor-controlled fields instead of throwing", async () => {
    // Wompi passes donor-typed strings straight through; WinAnsi StandardFonts throw
    // on emoji/CJK, which killed the receipt email. Unsupported chars become "?".
    const record = testDocument();
    const plain = JSON.parse(record.plain_json) as Record<string, any>;
    plain.receptor.nombre = "Jose 🙏 Vega";
    plain.receptor.direccion = { departamento: "06", municipio: "23", distrito: "03", complemento: "Casa 🏠 azul 你好" };
    plain.cuerpoDocumento[0].descripcion = "Diezmo 🙏 familiar";
    record.plain_json = JSON.stringify(plain);

    const pdf = await renderDtePdf(record);
    const dir = mkdtempSync(join(tmpdir(), "diezmos-pdf-unicode-"));
    const pdfPath = join(dir, "doc.pdf");
    const txtPath = join(dir, "doc.txt");
    writeFileSync(pdfPath, pdf);
    execFileSync("pdftotext", ["-layout", pdfPath, txtPath]);
    const text = readFileSync(txtPath, "utf8");
    expect(text).toContain("JOSE ? VEGA");
    expect(text).toContain("CASA ? AZUL ??");
  });
});

describe("renderDtePdf foreign receptor", () => {
  it("prints the país and the apéndice foreign address when direccion is null, without label overlap", async () => {
    const record = testDocument();
    const plain = JSON.parse(record.plain_json) as Record<string, any>;
    plain.receptor.direccion = null;
    plain.receptor.codPais = "AI";
    plain.receptor.codDomiciliado = 2;
    plain.receptor.tipoDocumento = "37";
    plain.receptor.numDocumento = "29092948";
    plain.apendice = [
      ...(plain.apendice ?? []),
      { campo: "DireccionExtranjera", etiqueta: "Dirección en el extranjero", valor: "Anguila: 742 Evergreen Terrace" }
    ];
    record.plain_json = JSON.stringify(plain);

    const pdf = await renderDtePdf(record);
    const dir = mkdtempSync(join(tmpdir(), "diezmos-pdf-foreign-"));
    const pdfPath = join(dir, "doc.pdf");
    const txtPath = join(dir, "doc.txt");
    writeFileSync(pdfPath, pdf);
    execFileSync("pdftotext", ["-layout", pdfPath, txtPath]);
    const text = readFileSync(txtPath, "utf8");

    // The receptor box shows the donor's real country + typed address (from the apéndice).
    expect(text).toContain("ANGUILA: 742 EVERGREEN TERRACE");
    // No overlap: with the fixed label width, "Documento:" and its number extract as
    // intact tokens instead of interleaved characters (the reported glitch).
    expect(text).toContain("Documento:");
    expect(text).toContain("29092948");
    expect(text).not.toMatch(/Documen[0-9]/);
  });
});

describe("loadPdfBrandingLogo", () => {
  it("reads the donor branding logo slot when a PNG is stored", async () => {
    const archive = new FakeArchiveBucket();
    const bytes = pngBytes(600, 200, { red: 20, green: 60, blue: 200 });
    await archive.put("branding/donor-logo", bytes, { httpMetadata: { contentType: "image/png" } });

    const logo = await loadPdfBrandingLogo({ ARCHIVE: archive as unknown as R2Bucket });

    expect(logo?.format).toBe("png");
    expect(logo?.bytes).toEqual(bytes);
  });

  it("returns null when no branding logo is stored", async () => {
    const archive = new FakeArchiveBucket();
    expect(await loadPdfBrandingLogo({ ARCHIVE: archive as unknown as R2Bucket })).toBeNull();
  });

  it("returns null for an SVG logo, which pdf-lib cannot embed", async () => {
    const archive = new FakeArchiveBucket();
    await archive.put("branding/donor-logo", svgBytes(), { httpMetadata: { contentType: "image/svg+xml" } });

    expect(await loadPdfBrandingLogo({ ARCHIVE: archive as unknown as R2Bucket })).toBeNull();
  });

  it("returns null for bytes whose stored content type lies about the format", async () => {
    const archive = new FakeArchiveBucket();
    // Stored as image/png, actually an SVG: the sniffer must not trust the metadata.
    await archive.put("branding/donor-logo", svgBytes(), { httpMetadata: { contentType: "image/png" } });

    expect(await loadPdfBrandingLogo({ ARCHIVE: archive as unknown as R2Bucket })).toBeNull();
  });

  it("returns null instead of throwing when the archive read fails or is unbound", async () => {
    const failing = { get: () => Promise.reject(new Error("R2 unavailable")) } as unknown as R2Bucket;

    expect(await loadPdfBrandingLogo({ ARCHIVE: failing })).toBeNull();
    expect(await loadPdfBrandingLogo({})).toBeNull();
    expect(await loadPdfBrandingLogo({ ARCHIVE: {} as R2Bucket })).toBeNull();
  });

  it("emits one allowlisted production event when receipt branding falls back", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(loadPdfBrandingLogo({ APP_ENV: "production" })).resolves.toBeNull();
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith({
        event: "operational_alert",
        app_env: "production",
        alert_kind: "branding_logo_fallback",
        entity_type: "credentials"
      });
    } finally {
      consoleError.mockRestore();
    }
  });

  it("keeps non-production fallback and a valid production raster quiet", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const archive = new FakeArchiveBucket();
    await archive.put("branding/donor-logo", pngBytes(10, 10, { red: 1, green: 2, blue: 3 }), {
      httpMetadata: { contentType: "image/png" }
    });
    try {
      await expect(loadPdfBrandingLogo({ APP_ENV: "local" })).resolves.toBeNull();
      await expect(loadPdfBrandingLogo({ APP_ENV: "staging" })).resolves.toBeNull();
      await expect(
        loadPdfBrandingLogo({
          APP_ENV: "production",
          ARCHIVE: archive as unknown as R2Bucket
        })
      ).resolves.toMatchObject({ format: "png" });
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe("renderDtePdf branding logo", () => {
  // Page is 612x792pt and pdftoppm renders at 72dpi, so PDF points map 1:1 onto pixels
  // (y flipped). The logo slot spans x 28..158, y 729..771 -> rows 21..63 from the top.
  const logoCrop = { left: 18, right: 180, top: 8, bottom: 68 };
  const isLogoInk = (red: number, green: number, blue: number) => blue - red > 60 && blue - green > 60;

  it("embeds the configured logo in the slot, scaled to fit without distortion", async () => {
    const pdf = await renderDtePdf(testDocument(), {
      bytes: pngBytes(600, 200, { red: 20, green: 60, blue: 200 }),
      format: "png"
    });
    expect(Buffer.from(pdf).toString("latin1")).toContain("/Subtype /Image");

    const bounds = inkBounds(renderPpm(pdf, "diezmos-pdf-logo-"), logoCrop, isLogoInk);

    // 3:1 source stays 3:1 on the page (fitted to the 130pt slot width); the tolerance
    // covers a pixel of rasterization error at 72dpi, not distortion.
    expect(bounds.width / bounds.height).toBeGreaterThan(2.85);
    expect(bounds.width / bounds.height).toBeLessThan(3.15);
    expect(bounds.width).toBeGreaterThan(95);
    expect(bounds.width).toBeLessThan(132);
    // Anchored at the slot's left edge and inside its vertical band: the header title
    // and the code box below keep their clearance.
    expect(bounds.left).toBeGreaterThanOrEqual(27);
    expect(bounds.top).toBeGreaterThanOrEqual(20);
    expect(bounds.bottom).toBeLessThan(63);
  });

  it("keeps a tall logo inside the slot instead of stretching it", async () => {
    const pdf = await renderDtePdf(testDocument(), {
      bytes: pngBytes(200, 200, { red: 20, green: 60, blue: 200 }),
      format: "png"
    });

    const bounds = inkBounds(renderPpm(pdf, "diezmos-pdf-logo-square-"), logoCrop, isLogoInk);

    expect(bounds.width / bounds.height).toBeGreaterThan(0.9);
    expect(bounds.width / bounds.height).toBeLessThan(1.1);
    expect(bounds.bottom).toBeLessThan(63);
  });

  it("falls back to the built-in vector when the stored bytes cannot be embedded", async () => {
    const pdf = await renderDtePdf(testDocument(), { bytes: corruptJpegBytes(), format: "jpeg" });
    const dir = mkdtempSync(join(tmpdir(), "diezmos-pdf-logo-corrupt-"));
    const pdfPath = join(dir, "cde.pdf");
    const txtPath = join(dir, "cde.txt");
    writeFileSync(pdfPath, pdf);
    execFileSync("pdftotext", ["-layout", pdfPath, txtPath]);

    // A valid comprobante is still produced, drawn with the vector mark.
    expect(Buffer.from(pdf).toString("latin1")).not.toContain("/Subtype /Image");
    expect(readFileSync(txtPath, "utf8")).toContain("COMPROBANTE DE DONACIÓN");
  });

  it("emits exactly one production event when a signature-valid stored raster fails embedding", async () => {
    const archive = new FakeArchiveBucket();
    await archive.put("branding/donor-logo", corruptJpegBytes(), {
      httpMetadata: { contentType: "image/jpeg" }
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const logo = await loadPdfBrandingLogo({
        APP_ENV: "production",
        ARCHIVE: archive as unknown as R2Bucket
      });
      expect(logo).toMatchObject({ format: "jpeg" });
      expect(consoleError).not.toHaveBeenCalled();

      const pdf = await renderDtePdf(testDocument(), logo);

      expect(Buffer.from(pdf).toString("latin1")).not.toContain("/Subtype /Image");
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith({
        event: "operational_alert",
        app_env: "production",
        alert_kind: "branding_logo_fallback",
        entity_type: "credentials"
      });
    } finally {
      consoleError.mockRestore();
    }
  });
});

function renderPpm(pdf: Uint8Array, prefix: string): { width: number; height: number; pixels: Buffer } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const pdfPath = join(dir, "doc.pdf");
  const ppmPrefix = join(dir, "doc");
  writeFileSync(pdfPath, pdf);
  execFileSync("pdftoppm", ["-r", "72", "-singlefile", pdfPath, ppmPrefix]);
  return readPpm(`${ppmPrefix}.ppm`);
}

function inkBounds(
  image: { width: number; height: number; pixels: Buffer },
  crop: { left: number; right: number; top: number; bottom: number },
  matches: (red: number, green: number, blue: number) => boolean
): { count: number; left: number; right: number; top: number; bottom: number; width: number; height: number } {
  let minX = image.width;
  let maxX = -1;
  let minY = image.height;
  let maxY = -1;
  let count = 0;
  for (let y = crop.top; y < Math.min(crop.bottom, image.height); y += 1) {
    for (let x = crop.left; x < Math.min(crop.right, image.width); x += 1) {
      const index = (y * image.width + x) * 3;
      if (!matches(image.pixels[index], image.pixels[index + 1], image.pixels[index + 2])) {
        continue;
      }
      count += 1;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  }
  expect(count).toBeGreaterThan(0);
  return {
    count,
    left: minX,
    right: maxX,
    top: minY,
    bottom: maxY,
    width: maxX - minX + 1,
    height: maxY - minY + 1
  };
}

function testDocument(): DteDocumentRecord {
  return makeDocument({
    plain_json: JSON.stringify({
      identificacion: {
        version: 2,
        ambiente: "00",
        tipoDte: "15",
        numeroControl: "DTE-15-M001P004-000000000000009",
        codigoGeneracion: "6CAE5F7E-A590-4573-8EF2-FE48B14796C4",
        tipoModelo: 1,
        tipoOperacion: 1,
        fecEmi: "2026-06-25",
        horEmi: "19:46:40",
        tipoMoneda: "USD"
      },
      emisor: {
        tipoDocumento: "36",
        numDocumento: "10000003520015",
        nrc: "2400001",
        nombre: "MISIÓN EXAMPLEORGANIZATION",
        codActividad: "94910",
        descActividad: "ACTIVIDADES DE ORGANIZACIONES RELIGIOSAS",
        nombreComercial: "MISIÓN EXAMPLEORGANIZATION",
        direccion: {
          departamento: "06",
          municipio: "22",
          distrito: "01",
          complemento: "AVENIDA EJEMPLO 100, COLONIA EJEMPLO, SAN SALVADOR."
        },
        telefono: "7000-0004",
        correo: "legacy-contact-4@example.com",
        codEstable: "0002",
        codPuntoVenta: "0002"
      },
      receptor: {
        tipoDocumento: "13",
        numDocumento: "10000002-7",
        nrc: null,
        nombre: "Example Person",
        codActividad: null,
        descActividad: null,
        direccion: {
          departamento: "06",
          municipio: "23",
          distrito: "03",
          complemento: "Ayutux"
        },
        telefono: "70000001",
        correo: "legacy-contact-2@example.com",
        codDomiciliado: 1,
        codPais: "SV"
      },
      cuerpoDocumento: [
        {
          numItem: 1,
          tipoDonacion: 2,
          cantidad: 1,
          codigo: "DTE-TEST",
          uniMedida: 99,
          descripcion: "DONACIÓN",
          tipoDepreciacion: 0,
          valorUni: 100,
          valor: 100
        }
      ],
      resumen: {
        valorTotal: 100,
        totalLetras: null,
        pagos: [{ codigo: "01", montoPago: 100, referencia: "STAGING" }]
      }
    }),
    sello_recibido: "20269A41C96A1C404F2D8CFA1E1FD32DD5BBBGEQ",
    post_accept_finalized_at: null
  });
}
