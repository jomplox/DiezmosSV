import { describe, expect, it } from "vitest";
import {
  elSalvadorDayKey,
  elSalvadorDayWindow,
  elSalvadorHourOfWeek,
  elSalvadorMonth,
  elSalvadorMonthKey,
  elSalvadorMonthWindow,
  elSalvadorRangeWindow,
  elSalvadorWeekKey,
  elSalvadorYearWindow,
  previousElSalvadorMonth
} from "../../src/shared/elSalvadorCalendar";
import { cdeInvalidationDeadline } from "../../src/shared/legalWindows";

// El Salvador is UTC-6 all year, so local midnight is 06:00 UTC.

describe("El Salvador local keys at the edges of a day, month and year", () => {
  it.each([
    // instant, day, month, Monday of the week, weekday (0=Mon), hour
    ["2026-05-01T05:59:59.999Z", "2026-04-30", "2026-04", "2026-04-27", 3, 23],
    ["2026-05-01T06:00:00.000Z", "2026-05-01", "2026-05", "2026-04-27", 4, 0],
    ["2028-02-29T05:59:59.999Z", "2028-02-28", "2028-02", "2028-02-28", 0, 23],
    ["2028-02-29T06:00:00.000Z", "2028-02-29", "2028-02", "2028-02-28", 1, 0],
    ["2028-03-01T05:59:59.999Z", "2028-02-29", "2028-02", "2028-02-28", 1, 23],
    ["2027-01-01T05:59:59.999Z", "2026-12-31", "2026-12", "2026-12-28", 3, 23],
    ["2027-01-01T06:00:00.000Z", "2027-01-01", "2027-01", "2026-12-28", 4, 0],
    // A Monday turning over from Sunday.
    ["2026-07-06T05:59:59.999Z", "2026-07-05", "2026-07", "2026-06-29", 6, 23],
    ["2026-07-06T06:00:00.000Z", "2026-07-06", "2026-07", "2026-07-06", 0, 0]
  ])("%s", (instant, day, month, week, weekday, hour) => {
    expect(elSalvadorDayKey(instant)).toBe(day);
    expect(elSalvadorMonthKey(instant)).toBe(month);
    expect(elSalvadorWeekKey(instant)).toBe(week);
    expect(elSalvadorHourOfWeek(instant)).toEqual({ day: weekday, hour });
    expect(elSalvadorMonth(new Date(instant))).toBe(month);
  });

  it.each([
    ["2026-08-01T05:59:59.999Z", "2026-06"],
    ["2026-08-01T06:00:00.000Z", "2026-07"],
    ["2027-01-01T05:59:59.999Z", "2026-11"],
    ["2027-01-01T06:00:00.000Z", "2026-12"]
  ])("the month before %s is %s", (instant, month) => {
    expect(previousElSalvadorMonth(new Date(instant))).toBe(month);
  });
});

describe("El Salvador windows are half-open UTC instants", () => {
  it.each([
    ["one day", "2026-12-23", "2026-12-23", "2026-12-23T06:00:00.000Z", "2026-12-24T06:00:00.000Z"],
    ["29 February", "2028-02-29", "2028-02-29", "2028-02-29T06:00:00.000Z", "2028-03-01T06:00:00.000Z"],
    ["31 December", "2026-12-31", "2026-12-31", "2026-12-31T06:00:00.000Z", "2027-01-01T06:00:00.000Z"],
    ["a range across a year", "2026-12-01", "2027-01-31", "2026-12-01T06:00:00.000Z", "2027-02-01T06:00:00.000Z"]
  ])("day range: %s", (_name, from, to, startIso, endIso) => {
    expect(elSalvadorRangeWindow({ from, to })).toEqual({ startIso, endIso });
  });

  it.each([
    ["2028-02", "2028-02-01T06:00:00.000Z", "2028-03-01T06:00:00.000Z"],
    ["2026-12", "2026-12-01T06:00:00.000Z", "2027-01-01T06:00:00.000Z"],
    ["2027-01", "2027-01-01T06:00:00.000Z", "2027-02-01T06:00:00.000Z"]
  ])("month %s", (month, startIso, endIso) => {
    expect(elSalvadorMonthWindow(month)).toEqual({ startIso, endIso });
  });

  // A day parsed as written and a range built from its numbers part ways before year 100.
  it("keeps each day reading for a two-digit year", () => {
    expect(elSalvadorDayWindow("0099-01-01").startIso).toBe("0099-01-01T06:00:00.000Z");
    expect(elSalvadorRangeWindow({ from: "0099-01-01", to: "0099-01-01" }).startIso).toBe("1999-01-01T06:00:00.000Z");
  });

  it.each([
    [2025, "2025-01-01T06:00:00.000Z", "2026-01-01T06:00:00.000Z"],
    [2028, "2028-01-01T06:00:00.000Z", "2029-01-01T06:00:00.000Z"]
  ])("year %i", (year, startIso, endIso) => {
    expect(elSalvadorYearWindow(year)).toEqual({ startIso, endIso });
  });
});

describe("CDE invalidation deadline at a local month edge", () => {
  // Tenth business day of the following month, through 23:59:59 local.
  it.each([
    ["2027-01-01T05:59:59.999Z", "2027-01-15T05:59:59.000Z"],
    ["2027-01-01T06:00:00.000Z", "2027-02-13T05:59:59.000Z"],
    ["2028-02-29T12:00:00.000Z", "2028-03-15T05:59:59.000Z"]
  ])("accepted %s", (acceptedAt, deadline) => {
    expect(cdeInvalidationDeadline(acceptedAt)).toBe(deadline);
  });
});
