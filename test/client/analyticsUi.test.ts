import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const appSource = readFileSync(resolve(import.meta.dirname, "../../src/client/App.tsx"), "utf8");
const viewSource = readFileSync(resolve(import.meta.dirname, "../../src/client/analyticsView.tsx"), "utf8");
const helperSource = readFileSync(resolve(import.meta.dirname, "../../src/client/analytics.ts"), "utf8");
const stylesSource = readFileSync(resolve(import.meta.dirname, "../../src/client/styles.css"), "utf8");

describe("Analítica navigation and wiring", () => {
  it("registers the Analítica nav item with a chart icon and VIEWER access", () => {
    expect(appSource).toContain('{ id: "analytics", label: "Analítica", icon: LineChart }');
    // No minRole => VIEWER (read-only), like documents/audit.
    expect(appSource).not.toContain('{ id: "analytics", label: "Analítica", icon: LineChart, minRole');
  });

  it("mounts the extracted AnalyticsView and fetches the analytics endpoint", () => {
    expect(appSource).toContain("import { AnalyticsView } from \"./analyticsView\"");
    expect(appSource).toContain('view === "analytics"');
    expect(appSource).toContain("/api/analytics?");
  });

  it("defaults the ambiente selector to the active emission environment", () => {
    // The view opens by loading the active emission environment for its default selector.
    expect(appSource).toContain('accountApi<{ emissionEnvironment: EmissionEnvironmentState }>("/api/settings/emission-environment"');
    expect(appSource).toContain("setAnalyticsEnvironment");
  });
});

describe("Analítica view contract (usted-form Spanish)", () => {
  it("states that totals and charts cover every channel, and names the charts that do not", () => {
    expect(viewSource).toContain("Los totales y los gráficos incluyen todos los canales.");
    expect(viewSource).not.toContain("solo las donaciones en línea");
    expect(viewSource).toContain("Los CDE emitidos a mano no cuentan");
    expect(viewSource).toContain('MANUAL: "CDE emitidos a mano"');
  });

  it("offers the required date-range presets and gift-type filter", () => {
    // Preset labels live in the pure helper; the gift-type filter in the view.
    expect(helperSource).toContain("Este mes");
    expect(helperSource).toContain("Últimos 3 meses");
    expect(helperSource).toContain("Este año");
    expect(helperSource).toContain("Año anterior");
    expect(helperSource).toContain("Personalizado");
    expect(viewSource).toContain('{ id: "todos", label: "Todos" }');
    expect(viewSource).toContain('{ id: "diezmo", label: "Diezmo" }');
    expect(viewSource).toContain('{ id: "ofrenda", label: "Ofrenda" }');
  });

  it("renders each required section heading", () => {
    expect(viewSource).toContain("Tendencias de donación");
    expect(viewSource).toContain("Embudo y operación");
    expect(viewSource).toContain("Análisis profundo");
    expect(viewSource).toContain("Diezmo vs. Ofrenda");
    expect(viewSource).toContain("Nuevos vs. recurrentes");
    expect(viewSource).toContain("Top 10 donantes recurrentes");
    expect(viewSource).toContain("Distribución geográfica");
    expect(viewSource).toContain("Embudo de conversión");
    expect(viewSource).toContain("Salud del Ministerio de Hacienda");
    expect(viewSource).toContain("Entregabilidad de correo");
    expect(viewSource).toContain("Retención por cohortes");
    expect(viewSource).toContain("Donantes inactivos");
    expect(viewSource).toContain("Mapa de calor");
    expect(viewSource).toContain("Proyección");
  });

  it("labels the projection as simple, without ML claims", () => {
    expect(viewSource).toContain("Proyección simple");
    expect(viewSource).toContain("no es un pronóstico");
  });

  it("explains and exposes the heatmap cell values for hover, tap, and keyboard use", () => {
    expect(viewSource).toContain("analytics-heatmap-help");
    expect(viewSource).toContain("Cada celda cruza un día con una hora");
    expect(viewSource).toContain('className="analytics-heatmap-button"');
    expect(viewSource).toContain('className="analytics-heatmap-value"');
    expect(viewSource).toContain("aria-label={heatmapLabel}");
    expect(viewSource).toContain("title={heatmapLabel}");
  });

  it("shows the Spanish empty state per section", () => {
    expect(viewSource).toContain("Sin donaciones en este período.");
  });

  it("never exposes full document numbers in the donor tables", () => {
    // Top-10 and lapsed lists render name/email/total only — no numero_control column.
    expect(viewSource).not.toContain("numero_control");
    expect(viewSource).not.toContain("codigo_generacion");
  });

  it("gives every chart an aria-label and uses only theme variables (no new hex)", () => {
    expect(viewSource).toContain('role="img"');
    expect(viewSource).toContain("aria-label=");
    // Charts theme with CSS variables; no raw hex color literals in the view.
    expect(viewSource).not.toMatch(/#[0-9a-fA-F]{6}\b/);
  });
});

describe("Analítica data on the charts", () => {
  it("breaks the geography down by departamento, municipio and país", () => {
    expect(viewSource).toContain('title="Departamentos" buckets={analytics.geography.departments}');
    expect(viewSource).toContain('title="Municipios" buckets={analytics.geography.municipalities}');
    expect(viewSource).toContain('title="Extranjero" buckets={analytics.geography.foreign}');
  });

  it("prints values on the weekly bars and summarizes the weekly series", () => {
    expect(viewSource).toContain("barLabelIndices(");
    expect(viewSource).toContain('className="analytics-bar-value');
    expect(viewSource).toContain("Promedio semanal");
    expect(viewSource).toContain("Mejor semana");
  });

  it("draws value gridlines on every bar and line chart", () => {
    expect(viewSource).toContain("<ValueAxis");
    expect(viewSource).toContain("niceScale(");
  });

  it("formats every count with a thousands separator", () => {
    expect(viewSource).toContain("formatCount(stage.count)");
    expect(viewSource).toContain("formatCount(donor.count)");
    expect(viewSource).toContain("formatCount(analytics.lapsed.count)");
  });
});

describe("Analítica styles", () => {
  it("lets the donor tables fit their cards instead of inheriting the 680px table minimum", () => {
    const tableRule = stylesSource.match(/\.analytics-table \{([^}]*)\}/)?.[1] ?? "";
    expect(tableRule).toContain("min-width: 0;");
  });

  it("sets figures in tabular numerals", () => {
    expect(stylesSource).toMatch(/\.analytics-view \{[^}]*font-variant-numeric: tabular-nums;/);
  });

  it("limits the fixed table layout to the heatmap", () => {
    const sharedTableRule = stylesSource.match(/\.analytics-cohort,\s*\.analytics-heatmap\s*\{([^}]*)\}/)?.[1] ?? "";
    const heatmapRule = stylesSource.match(/}\s*\.analytics-heatmap\s*\{([^}]*)\}/)?.[1] ?? "";

    expect(sharedTableRule).not.toContain("table-layout: fixed");
    expect(sharedTableRule).not.toContain("width: 100%");
    expect(heatmapRule).toContain("table-layout: fixed");
    expect(heatmapRule).toContain("width: 100%");
  });

  it("themes the charts with existing variables and defines the grid", () => {
    expect(stylesSource).toContain(".analytics-view");
    expect(stylesSource).toContain(".analytics-line");
    expect(stylesSource).toContain(".analytics-heatmap-cell");
    expect(stylesSource).toContain("text-align: center;");
    expect(stylesSource).toContain(".analytics-heatmap-button:hover .analytics-heatmap-value");
    expect(stylesSource).toContain(".analytics-heatmap-button:focus-visible .analytics-heatmap-value");
    // Accent-tinted chart fills reuse the theme variables.
    expect(stylesSource).toContain("var(--accent)");
  });
});

describe("Analítica — findings from the production walk", () => {
  const section = (start: string, end: string): string => {
    const from = viewSource.indexOf(start);
    const to = viewSource.indexOf(end, from + start.length);
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    return viewSource.slice(from, to);
  };

  it("agrees the monthly caption with the gift type it names", () => {
    expect(viewSource).toContain('"todas las donaciones aceptadas"');
    expect(viewSource).toContain('"los diezmos aceptados"');
    expect(viewSource).toContain('"las ofrendas aceptadas"');
    // The participle used to be fixed after the noun: "los diezmos aceptadas".
    expect(viewSource).not.toContain("${giftLabel} aceptadas");
  });

  it("puts the Tipo switch on the one chart it changes, not in the page filters", () => {
    const filters = section("function AnalyticsFilters", "\n}\n");
    const trends = section("function GivingTrendsPanel", "// ----- ");
    expect(filters).not.toContain("Filtrar por tipo de donación");
    expect(trends).toContain('label="Filtrar por tipo de donación"');
    // Only the monthly chart is split by type; the weekly one is not.
    expect(trends).toContain('granularity === "mensual" && (');
  });

  it("keeps English out of the operation summary", () => {
    expect(viewSource).not.toMatch(/checkout/i);
  });

  it("says when the inactive-donor list is shorter than its count", () => {
    expect(viewSource).toContain("analytics.lapsed.count > analytics.lapsed.donors.length");
    expect(viewSource).toContain("con mayor total histórico");
  });

  it("shows no projection figure while the worker withholds it", () => {
    expect(viewSource).toContain("analytics.projection.runRateCents === null");
    expect(viewSource).toContain("Disponible desde el día 7 del mes");
  });
});
