import type {
  AnalyticsFunnel,
  AnalyticsHeatmapCell,
  AnalyticsMonthlyPoint,
  AnalyticsResponse,
  AnalyticsYoyPoint
} from "./types";

// Pure client helpers for the Analítica view: formatting + series transforms. No React
// here — these are unit-testable in isolation. Amounts arrive as integer cents.

export type ClientAnalytics = AnalyticsResponse;

export type GiftTypeFilter = "todos" | "diezmo" | "ofrenda";

const SPANISH_MONTHS = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

// "2026-07" -> "jul 2026" (usted-form Spanish month abbreviation + year).
export function formatMonthLabel(monthKey: string): string {
  const [year, month] = monthKey.split("-").map(Number);
  const name = SPANISH_MONTHS[(month - 1) % 12] ?? monthKey;
  return `${name} ${year}`;
}

// Monday week key "2026-07-06" -> "06/07" (dd/mm).
export function formatWeekLabel(weekKey: string): string {
  const [, month, day] = weekKey.split("-");
  return `${day}/${month}`;
}

export interface AnalyticsRangePreset {
  id: "mes" | "trimestre" | "anio" | "anio_anterior" | "personalizado";
  label: string;
  from: string;
  to: string;
}

function isoDay(date: Date): string {
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  return `${date.getUTCFullYear()}-${month < 10 ? "0" : ""}${month}-${day < 10 ? "0" : ""}${day}`;
}

// El Salvador local "today" from a UTC instant (fixed UTC-6). Presets are computed in
// local time so "Este mes" starts on the first of the local month.
function elSalvadorToday(now: Date): Date {
  return new Date(now.getTime() - 6 * 3_600_000);
}

// Date-range presets. "Personalizado" carries the current custom bounds (defaults to
// the last 90 days) and is what the two date inputs edit.
export function analyticsRangePresets(now: Date): AnalyticsRangePreset[] {
  const local = elSalvadorToday(now);
  const year = local.getUTCFullYear();
  const month = local.getUTCMonth();
  const today = isoDay(local);
  const monthStart = isoDay(new Date(Date.UTC(year, month, 1)));
  const threeMonthsAgo = isoDay(new Date(Date.UTC(year, month - 2, 1)));
  const yearStart = isoDay(new Date(Date.UTC(year, 0, 1)));
  const priorYearStart = isoDay(new Date(Date.UTC(year - 1, 0, 1)));
  const priorYearEnd = isoDay(new Date(Date.UTC(year - 1, 11, 31)));
  const ninetyAgo = isoDay(new Date(local.getTime() - 89 * 86_400_000));
  return [
    { id: "mes", label: "Este mes", from: monthStart, to: today },
    { id: "trimestre", label: "Últimos 3 meses", from: threeMonthsAgo, to: today },
    { id: "anio", label: "Este año", from: yearStart, to: today },
    { id: "anio_anterior", label: "Año anterior", from: priorYearStart, to: priorYearEnd },
    { id: "personalizado", label: "Personalizado", from: ninetyAgo, to: today }
  ];
}

interface MonthlyChartPoint {
  key: string;
  label: string;
  totalCents: number;
  count: number;
  averageCents: number;
  ratio: number; // normalized height in [0,1]
}

export interface MonthlyChartModel {
  points: MonthlyChartPoint[];
  maxCents: number;
}

// Normalizes a monthly series into ratios for a hand-rolled SVG area/line chart.
export function monthlyChartModel(series: AnalyticsMonthlyPoint[]): MonthlyChartModel {
  const maxCents = series.reduce((max, point) => Math.max(max, point.totalCents), 0);
  return {
    maxCents,
    points: series.map((point) => ({
      key: point.key,
      label: formatMonthLabel(point.key),
      totalCents: point.totalCents,
      count: point.count,
      averageCents: point.averageCents,
      ratio: maxCents > 0 ? point.totalCents / maxCents : 0
    }))
  };
}

export interface YoyChartModel {
  months: string[];
  current: number[];
  prior: number[];
  maxCents: number;
  // False until some prior-year month has gifts; the overlay is not drawn before then.
  hasPrior: boolean;
}

// Current vs prior-year overlay on a shared scale for the YoY line chart.
export function yoyChartModel(series: AnalyticsYoyPoint[]): YoyChartModel {
  const maxCents = series.reduce((max, point) => Math.max(max, point.currentCents, point.priorCents), 0);
  return {
    months: series.map((point) => point.month),
    current: series.map((point) => point.currentCents),
    prior: series.map((point) => point.priorCents),
    maxCents,
    hasPrior: series.some((point) => point.priorCents > 0)
  };
}

// Cohort and heatmap cells mix the chart color into the surface by this percentage. A
// 0-100 share tops out at 60% so the dark figure printed on the darkest cell stays legible.
export function sequentialFillPct(share: number): number {
  return Math.round(share * 0.6);
}

// The giving series shown for a gift-type filter. "Todos" is the full monthly total;
// "diezmo"/"ofrenda" project the corresponding slice of the monthly gift split onto the
// same MonthlyPoint shape so the chart code is identical for all three.
export function filterGiftType(analytics: ClientAnalytics, filter: GiftTypeFilter): AnalyticsMonthlyPoint[] {
  if (filter === "todos") {
    return analytics.giving.monthly;
  }
  return analytics.giving.giftSplit.map((split) => {
    const cents = filter === "diezmo" ? split.diezmoCents : split.ofrendaCents;
    return { key: split.key, totalCents: cents, count: 0, averageCents: 0 };
  });
}

export interface FunnelStage {
  label: string;
  count: number;
  dropPct: number;
}

// Four labeled funnel stages in usted-form Spanish. The first stage has no drop-off.
export function funnelStages(funnel: AnalyticsFunnel): FunnelStage[] {
  return [
    { label: "Creadas", count: funnel.created, dropPct: 0 },
    { label: "Datos adjuntos", count: funnel.datos, dropPct: funnel.datosDropPct },
    { label: "Pagadas", count: funnel.paid, dropPct: funnel.paidDropPct },
    { label: "Completadas", count: funnel.completed, dropPct: funnel.completedDropPct }
  ];
}

// Peak cell count, used to scale the heatmap color intensity.
export function heatmapMax(cells: AnalyticsHeatmapCell[]): number {
  return cells.reduce((max, cell) => Math.max(max, cell.count), 0);
}

// Hours drawn on the heatmap: from the first to the last hour of the day with a gift, so
// the empty small hours do not take half the grid. The whole day when there is no gift.
export function heatmapHourRange(cells: AnalyticsHeatmapCell[]): { from: number; to: number } {
  const hours = cells.filter((cell) => cell.count > 0).map((cell) => cell.hour);
  return hours.length > 0 ? { from: Math.min(...hours), to: Math.max(...hours) } : { from: 0, to: 23 };
}

export const DAY_LABELS = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"];

// ----- Chart scales and labels -----

export interface ValueScale {
  max: number;
  ticks: number[];
}

// Rounds a series peak up to a "nice" axis top with 3–4 evenly spaced gridlines
// (1, 2, 2.5 or 5 × a power of ten). Count axes stay on whole numbers.
export function niceScale(peak: number, options: { integer?: boolean } = {}): ValueScale {
  if (!(peak > 0)) {
    return { max: 1, ticks: [0] };
  }
  const raw = peak / 4;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const multipliers = options.integer ? [1, 2, 5, 10] : [1, 2, 2.5, 5, 10];
  const multiplier = multipliers.find((candidate) => candidate * magnitude >= raw) ?? 10;
  let step = Number((multiplier * magnitude).toPrecision(12));
  if (options.integer) {
    step = Math.max(1, Math.ceil(step));
  }
  const max = Math.ceil(peak / step) * step;
  const ticks: number[] = [];
  for (let tick = 0; tick <= max; tick += step) {
    ticks.push(Number(tick.toPrecision(12)));
  }
  return { max, ticks };
}

const WHOLE_DOLLARS = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 0,
  maximumFractionDigits: 0
});

// Axis and bar labels read in whole dollars ("$25,000"); exact cents stay in the
// tooltips and tables.
export function formatChartCents(amountCents: number): string {
  return WHOLE_DOLLARS.format(amountCents / 100);
}

// Which bars get a printed value: the peak and the latest one. Every other value is read
// off the gridlines or the tooltip. The latest label is dropped when a taller bar in a
// slot it spills into would cut through it.
export function barLabelIndices(values: number[], slotWidth: number, labelWidth: (index: number) => number): Set<number> {
  const filled = values.flatMap((value, index) => (value > 0 ? [index] : []));
  if (filled.length === 0) {
    return new Set();
  }
  const peak = filled.reduce((best, index) => (values[index] > values[best] ? index : best), filled[0]);
  const latest = filled[filled.length - 1];
  const reach = Math.max(0, Math.ceil(labelWidth(latest) / 2 / slotWidth - 0.5));
  const clear = values.slice(Math.max(0, latest - reach), latest).every((value) => value <= values[latest]);
  return new Set(clear ? [peak, latest] : [peak]);
}

// Keyboard stepping through a row of positions (chart categories, section tabs): the
// arrows move one step and stop at the ends, Home/End jump, Escape leaves (null).
// Returns undefined for a key that does not move the position.
export function arrowKeyIndex(key: string, current: number | null, count: number): number | null | undefined {
  if (count === 0) {
    return undefined;
  }
  switch (key) {
    case "ArrowRight":
      return current === null ? 0 : Math.min(current + 1, count - 1);
    case "ArrowLeft":
      return current === null ? count - 1 : Math.max(current - 1, 0);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    case "Escape":
      return null;
    default:
      return undefined;
  }
}

export interface WeeklyStats {
  total: number;
  average: number;
  peak: { key: string; value: number } | null;
}

export function weeklyStats(points: Array<{ key: string; value: number }>): WeeklyStats {
  const total = points.reduce((sum, point) => sum + point.value, 0);
  const peak = points.reduce<WeeklyStats["peak"]>((best, point) => (!best || point.value > best.value ? point : best), null);
  return {
    total,
    average: points.length > 0 ? Math.round(total / points.length) : 0,
    peak: peak ? { key: peak.key, value: peak.value } : null
  };
}

// Percentage change against a comparison total; null when there is nothing to compare against.
export function changePct(current: number, comparison: number): number | null {
  return comparison > 0 ? ((current - comparison) / comparison) * 100 : null;
}

// 15 -> "▲ 15 %", -25.44 -> "▼ 25.4 %". The arrow carries the direction, so it never
// depends on color.
export function formatChange(pct: number): string {
  const size = Math.round(Math.abs(pct) * 10) / 10;
  return size === 0 ? "= 0 %" : `${pct > 0 ? "▲" : "▼"} ${size} %`;
}

// { from: "2026-11-01", to: "2026-11-30" } -> "01/11 – 30/11/2026"; both years when they differ.
export function formatDayRange(range: { from: string; to: string }): string {
  const [fromYear, fromMonth, fromDay] = range.from.split("-");
  const [toYear, toMonth, toDay] = range.to.split("-");
  const start = fromYear === toYear ? `${fromDay}/${fromMonth}` : `${fromDay}/${fromMonth}/${fromYear}`;
  return `${start} – ${toDay}/${toMonth}/${toYear}`;
}

// What the Fallos view is holding for the operator. Both counts come from the same two
// requests that view makes, so the strip in Analítica cannot disagree with it.
export interface AttentionCounts {
  failedDocuments: number;
  moreFailedDocuments: boolean;
  paymentsWithoutCde: number;
}

// { failedDocuments: 3, paymentsWithoutCde: 1 } -> ["3 CDE con fallo", "1 pago sin CDE"]; empty when nothing waits.
export function attentionItems(counts: AttentionCounts): string[] {
  const items: string[] = [];
  if (counts.failedDocuments > 0) {
    items.push(`${counts.moreFailedDocuments ? "más de " : ""}${counts.failedDocuments} CDE con fallo`);
  }
  if (counts.paymentsWithoutCde > 0) {
    items.push(`${counts.paymentsWithoutCde} ${counts.paymentsWithoutCde === 1 ? "pago" : "pagos"} sin CDE`);
  }
  return items;
}
