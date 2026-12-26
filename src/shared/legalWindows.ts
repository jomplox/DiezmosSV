import { EL_SALVADOR_TIME_ZONE, elSalvadorDayWindow } from "./elSalvadorCalendar";

export { EL_SALVADOR_TIME_ZONE };

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
}

export function cdeInvalidationDeadline(acceptedAtIso: string): string {
  // Normativa de Cumplimiento de los DTE v2.0, Cuadro 6 (fila 1): un CDE puede
  // invalidarse dentro de los diez primeros días hábiles del mes siguiente al
  // periodo tributario en que obtuvo el Sello de Recepción. Se cuentan como
  // hábiles lunes a viernes sin descontar feriados, lo que solo puede adelantar
  // el vencimiento respecto al plazo legal, nunca extenderlo.
  const acceptedDate = localDateParts(new Date(acceptedAtIso));
  const cursor = new Date(Date.UTC(acceptedDate.year, acceptedDate.month, 1, 12, 0, 0));
  let businessDays = 0;
  for (;;) {
    const weekday = cursor.getUTCDay();
    if (weekday !== 0 && weekday !== 6) {
      businessDays += 1;
      if (businessDays === 10) break;
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return endOfElSalvadorDayIso({
    year: cursor.getUTCFullYear(),
    month: cursor.getUTCMonth() + 1,
    day: cursor.getUTCDate()
  });
}

export function isWithinDeadline(deadlineIso: string, reference: Date = new Date()): boolean {
  return reference.getTime() <= new Date(deadlineIso).getTime();
}

export function formatElSalvadorDateTime(iso: string): string {
  const parts = new Intl.DateTimeFormat("es-SV", {
    timeZone: EL_SALVADOR_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(new Date(iso));
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  return `${value("day")}/${value("month")}/${value("year")}, ${value("hour")}:${value("minute")}`;
}

export function formatElSalvadorDate(iso: string): string {
  const parts = new Intl.DateTimeFormat("es-SV", {
    timeZone: EL_SALVADOR_TIME_ZONE,
    day: "2-digit",
    month: "2-digit",
    year: "numeric"
  }).formatToParts(new Date(iso));
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  return `${value("day")}/${value("month")}/${value("year")}`;
}

// YYYY-MM-DD del instante en hora local de El Salvador (UTC-6, sin horario de verano).
export function elSalvadorDateOnly(iso: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: EL_SALVADOR_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date(iso));
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  return `${value("year")}-${value("month")}-${value("day")}`;
}

// 23:59:59 local: one second before the day's window closes.
function endOfElSalvadorDayIso(date: LocalDateParts): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const { endIso } = elSalvadorDayWindow(`${date.year}-${pad(date.month)}-${pad(date.day)}`);
  return new Date(Date.parse(endIso) - 1000).toISOString();
}

function localDateParts(input: Date): LocalDateParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: EL_SALVADOR_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(input);
  const value = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return { year: value("year"), month: value("month"), day: value("day") };
}
