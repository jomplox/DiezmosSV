import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  AnnualCertificatePanel,
  BackupsPanel,
  ExportPanel,
  StripeAnnualStatementPanel,
  certificatePreviewPath,
  statementCursorOptions,
  stripeStatementPreviewPath
} from "../../src/client/exportsPanel";

const noop = async () => {};

function f960(loading: boolean, rows: Array<Record<string, string>> = []): string {
  return renderToStaticMarkup(createElement(ExportPanel, {
    startDate: "2026-12-01",
    endDate: "2026-12-03",
    preview: { rows: rows as never, rowCount: rows.length, amountTotal: "0.00" },
    loading,
    busy: "",
    onStartDateChange: () => {},
    onEndDateChange: () => {},
    onDownload: noop
  }));
}

const annualProps = {
  year: "2026",
  yearOptions: [2026, 2025],
  search: "",
  busy: false,
  rowBusy: "",
  bulkTraversalStarted: false,
  bulkHasMore: false,
  onYearChange: () => {},
  onSearchChange: () => {},
  onSend: noop,
  onSendDonor: noop,
  onLoadMore: noop,
  onResetBulk: () => {}
};

function backups(loading: boolean): string {
  return renderToStaticMarkup(createElement(BackupsPanel, {
    months: [],
    loading,
    verifyByMonth: {},
    busy: "",
    onVerify: noop,
    onDownload: noop,
    onDownloadAll: noop,
    onExport: noop
  }));
}

describe("Exportar before its first answer", () => {
  it("says the F960 preview is loading instead of reporting an empty range", () => {
    const loading = f960(true);
    expect(loading).toContain("Cargando…");
    expect(loading).not.toContain("Sin datos para este rango.");
    expect(loading).not.toContain("<strong>0</strong>");

    const empty = f960(false);
    expect(empty).toContain("Sin datos para este rango.");
    expect(empty).toContain("<strong>0</strong>");
    expect(empty).not.toContain("Cargando…");
  });

  it("says the Salvadoran statement list is loading instead of reporting no donations", () => {
    const loading = renderToStaticMarkup(createElement(AnnualCertificatePanel, { ...annualProps, preview: null }));
    expect(loading).toContain("Cargando…");
    expect(loading).not.toContain("Sin donaciones aceptadas para este año.");

    const empty = renderToStaticMarkup(createElement(AnnualCertificatePanel, {
      ...annualProps,
      preview: { year: 2026, donors: [], hasMore: false, nextCursor: null }
    }));
    expect(empty).toContain("Sin donaciones aceptadas para este año.");
    expect(empty).not.toContain("Cargando…");
  });

  it("says the U.S. statement list is loading instead of reporting no donations", () => {
    const loading = renderToStaticMarkup(createElement(StripeAnnualStatementPanel, { ...annualProps, preview: null }));
    expect(loading).toContain("Cargando…");
    expect(loading).not.toContain("Sin donaciones de Stripe para este año.");

    const empty = renderToStaticMarkup(createElement(StripeAnnualStatementPanel, {
      ...annualProps,
      preview: { year: 2026, livemode: false, timeZone: "America/New_York", donors: [], hasMore: false, nextCursor: null }
    }));
    expect(empty).toContain("Sin donaciones de Stripe para este año.");
    expect(empty).not.toContain("Cargando…");
  });

  it("says the backups are loading instead of reporting no closed months", () => {
    expect(backups(true)).toContain("Cargando…");
    expect(backups(true)).not.toContain("Aún no hay meses cerrados para respaldar.");
    expect(backups(false)).toContain("Aún no hay meses cerrados para respaldar.");
    expect(backups(false)).not.toContain("Cargando…");
  });
});

describe("Exportar copy and controls", () => {
  it("shows the F960 emission date the way every other table shows dates", () => {
    const markup = f960(false, [{
      nit: "", nombre: "Donante Ejemplo", codigoActividad: "", tipoDonacion: "", sello: "S", codigoGeneracion: "G",
      monto: "25.00", dui: "", periodo: "2026-12", fechaEmision: "2026-12-01", numeroControl: "DTE-15", correo: ""
    }]);
    expect(markup).toContain(">01/12/2026<");
    expect(markup).not.toContain(">2026-12-01<");
  });

  it("puts a send icon, not a download icon, on the buttons that send e-mail", () => {
    const salvadoran = renderToStaticMarkup(createElement(AnnualCertificatePanel, {
      ...annualProps,
      preview: {
        year: 2026,
        hasMore: false,
        nextCursor: null,
        donors: [{ groupKey: "k", donorName: "Donante Ejemplo", donorEmail: "donante@example.org", hasEmail: true, count: 1, totalLabel: "$25.00", hasTestEnvironment: false, dossierTooLarge: false }]
      }
    }));
    const unitedStates = renderToStaticMarkup(createElement(StripeAnnualStatementPanel, {
      ...annualProps,
      preview: {
        year: 2026,
        livemode: false,
        timeZone: "America/New_York",
        hasMore: false,
        nextCursor: null,
        donors: [{ donorKey: "k", donorName: "Donor Example", donorEmail: "donor@example.org", hasEmail: true, count: 1, grossTotalLabel: "$25.00", refundedTotalLabel: "$0.00", netTotalLabel: "$25.00" }]
      }
    }));
    for (const markup of [salvadoran, unitedStates]) {
      expect(markup.match(/lucide-send/g)).toHaveLength(2);
      expect(markup).not.toContain("lucide-download");
    }
  });

  it("names both statement search boxes in visible text", () => {
    const salvadoran = renderToStaticMarkup(createElement(AnnualCertificatePanel, { ...annualProps, preview: null }));
    const unitedStates = renderToStaticMarkup(createElement(StripeAnnualStatementPanel, { ...annualProps, preview: null }));
    for (const markup of [salvadoran, unitedStates]) {
      expect(markup).toMatch(/<label class="certificate-search"><span>Buscar donante<\/span><input type="search"/);
    }
  });

  it("describes the U.S. statement in Spanish", () => {
    const markup = renderToStaticMarkup(createElement(StripeAnnualStatementPanel, { ...annualProps, preview: null }));
    expect(markup).toContain("Es una constancia 501(c)(3) de EE. UU.; no es un expediente CDE salvadoreño.");
    expect(markup).not.toContain("acknowledgment");
  });
});

describe("statement list requests", () => {
  it("sends the continuation cursor, a donor's email or name, in a header and never in the URL", () => {
    expect(certificatePreviewPath("2026", " ana ")).toBe("/api/certificates/annual?year=2026&q=ana");
    expect(stripeStatementPreviewPath("2026", "")).toBe("/api/statements/stripe/annual?year=2026");
    expect(statementCursorOptions("ana@example.org")).toEqual({ headers: { "X-Statement-After": "ana%40example.org" } });
    // A donor without an email is keyed by name, which a header cannot carry unencoded.
    expect(statementCursorOptions("José Álvarez")).toEqual({ headers: { "X-Statement-After": "Jos%C3%A9%20%C3%81lvarez" } });
    expect(statementCursorOptions(null)).toEqual({});
  });
});
