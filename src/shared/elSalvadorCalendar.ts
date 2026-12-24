// El Salvador civil time: which local day, month or year an instant falls in, and
// which half-open UTC window [startIso, endIso) a local day, month or year covers.
// El Salvador is UTC-6 all year, with no daylight saving.

export const EL_SALVADOR_TIME_ZONE = "America/El_Salvador";

const UTC_OFFSET_HOURS = 6;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface UtcWindow {
  startIso: string;
  endIso: string;
}

interface ElSalvadorDateParts {
  year: number;
  month: number; // 1..12
  day: number;
  weekday: number; // 0=Mon..6=Sun
  hour: number; // 0..23
}

// Shift a UTC instant back by the offset so that the calendar fields of the result,
// read in UTC, are the local wall-clock fields.
function shiftToLocal(iso: string): Date {
  return new Date(new Date(iso).getTime() - UTC_OFFSET_HOURS * HOUR_MS);
}

export function elSalvadorDateParts(iso: string): ElSalvadorDateParts {
  const local = shiftToLocal(iso);
  return {
    year: local.getUTCFullYear(),
    month: local.getUTCMonth() + 1,
    day: local.getUTCDate(),
    weekday: (local.getUTCDay() + 6) % 7,
    hour: local.getUTCHours()
  };
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

export function elSalvadorMonthKey(iso: string): string {
  const { year, month } = elSalvadorDateParts(iso);
  return `${year}-${pad2(month)}`;
}

export function elSalvadorDayKey(iso: string): string {
  const { year, month, day } = elSalvadorDateParts(iso);
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

// The Monday (YYYY-MM-DD) that starts the local week of the instant.
export function elSalvadorWeekKey(iso: string): string {
  const local = shiftToLocal(iso);
  const monday = new Date(local.getTime() - ((local.getUTCDay() + 6) % 7) * DAY_MS);
  return `${monday.getUTCFullYear()}-${pad2(monday.getUTCMonth() + 1)}-${pad2(monday.getUTCDate())}`;
}

// day: 0=Mon..6=Sun, hour: 0..23.
export function elSalvadorHourOfWeek(iso: string): { day: number; hour: number } {
  const { weekday, hour } = elSalvadorDateParts(iso);
  return { day: weekday, hour };
}

// Out-of-range months and days roll over, as in Date.UTC.
function localMidnightIso(year: number, monthIndex: number, day: number): string {
  return new Date(Date.UTC(year, monthIndex, day, UTC_OFFSET_HOURS)).toISOString();
}

// One local day, YYYY-MM-DD. Parsed as an ISO date, so years before 0100 stay as written.
export function elSalvadorDayWindow(day: string): UtcWindow {
  const startMs = new Date(`${day}T00:00:00.000Z`).getTime() + UTC_OFFSET_HOURS * HOUR_MS;
  return { startIso: new Date(startMs).toISOString(), endIso: new Date(startMs + DAY_MS).toISOString() };
}

// Local days `from` through `to` (YYYY-MM-DD), both included.
export function elSalvadorRangeWindow(range: { from: string; to: string }): UtcWindow {
  const [fy, fm, fd] = range.from.split("-").map(Number);
  const [ty, tm, td] = range.to.split("-").map(Number);
  return { startIso: localMidnightIso(fy, fm - 1, fd), endIso: localMidnightIso(ty, tm - 1, td + 1) };
}

// A local month, YYYY-MM.
export function elSalvadorMonthWindow(month: string): UtcWindow {
  const [year, monthNumber] = month.split("-").map(Number);
  return { startIso: localMidnightIso(year, monthNumber - 1, 1), endIso: localMidnightIso(year, monthNumber, 1) };
}

export function elSalvadorYearWindow(year: number): UtcWindow {
  return { startIso: localMidnightIso(year, 0, 1), endIso: localMidnightIso(year + 1, 0, 1) };
}

// The two month helpers below read the IANA zone, not the fixed offset. The two
// agree except before 1921 and during the daylight saving of 1987 and 1988.

// The YYYY-MM that an instant falls in.
export function elSalvadorMonth(date: Date): string {
  const { year, month } = zoneYearMonth(date);
  return `${year}-${pad2(month)}`;
}

export function previousElSalvadorMonth(now: Date): string {
  const { year, month } = zoneYearMonth(now);
  return month === 1 ? `${year - 1}-12` : `${year}-${pad2(month - 1)}`;
}

function zoneYearMonth(date: Date): { year: number; month: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: EL_SALVADOR_TIME_ZONE,
    year: "numeric",
    month: "2-digit"
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return { year: value("year"), month: value("month") };
}
