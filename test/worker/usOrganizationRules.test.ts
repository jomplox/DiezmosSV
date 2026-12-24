import { describe, expect, it } from "vitest";
import {
  checkUsEin,
  checkUsLegalName,
  checkUsMailingAddress,
  checkUsPhone,
  checkUsSignerName,
  checkUsSignerTitle,
  checkUsWebsite
} from "../../src/worker/domain/usOrganizationRules";

const missing = { ok: false, reason: "missing" };
const invalid = { ok: false, reason: "invalid" };
const accepted = (value: string | string[]) => ({ ok: true, value });

type Case = [label: string, raw: unknown, expected: unknown];

// Un valor ausente y uno en blanco dan la misma razón en todos los campos; cada
// llamador decide si eso es un error o un "no tocar".
const absent: Case[] = [
  ["undefined", undefined, missing],
  ["null", null, missing],
  ["a non-string", 123456789, missing],
  ["empty", "", missing],
  ["only whitespace", " \t\r\n\u00a0 ", missing]
];

describe("U.S. organization field rules", () => {
  it.each<Case>([
    ...absent,
    ["surrounding whitespace", "  Example Nonprofit\n", accepted("Example Nonprofit")],
    ["non-ASCII letters", "Fundación Ejemplo “Ñandú”", accepted("Fundación Ejemplo “Ñandú”")],
    ["mixed case with an accented letter", "Friends of Misión Ejemplo Norte", accepted("Friends of Misión Ejemplo Norte")],
    ["upper case without the accent", "FRIENDS OF MISION EJEMPLO NORTE", accepted("FRIENDS OF MISION EJEMPLO NORTE")],
    ["80 characters", "L".repeat(80), accepted("L".repeat(80))],
    ["81 characters", "L".repeat(81), invalid]
  ])("legal name: %s", (_label, raw, expected) => {
    expect(checkUsLegalName(raw, { controlCharacters: "reject" })).toEqual(expected);
    expect(checkUsLegalName(raw, { controlCharacters: "accept" })).toEqual(expected);
  });

  it.each(["\u0000", "\t", "\n", "\u001f", "\u007f", "\u009f"])(
    "legal name: an inner control character %j depends on the named option",
    (character) => {
      const name = `Example${character}Nonprofit`;
      expect(checkUsLegalName(name, { controlCharacters: "reject" })).toEqual(invalid);
      expect(checkUsLegalName(name, { controlCharacters: "accept" })).toEqual(accepted(name));
    }
  );

  it.each<Case>([
    ...absent,
    ["two digits, hyphen, seven digits", "12-3456789", accepted("12-3456789")],
    ["surrounding whitespace", " 12-3456789\n", accepted("12-3456789")],
    ["the mock-mode placeholder", "00-0000000", invalid],
    ["no hyphen", "123456789", invalid],
    ["a space for the hyphen", "12 3456789", invalid],
    ["an en dash", "12–3456789", invalid],
    ["a digit too many", "12-34567890", invalid],
    ["full-width digits", "１２-3456789", invalid],
    ["a letter", "12-345678A", invalid]
  ])("EIN: %s", (_label, raw, expected) => {
    expect(checkUsEin(raw)).toEqual(expected);
  });

  it.each<Case>([
    ...absent,
    ["punctuation kept as written", " +1 (555) 010-0100 ", accepted("+1 (555) 010-0100")],
    ["6 characters", "555010", invalid],
    ["7 characters", "5550100", accepted("5550100")],
    ["40 characters", "5".repeat(40), accepted("5".repeat(40))],
    ["41 characters", "5".repeat(41), invalid],
    ["an inner tab", "555\t010 0100", invalid],
    ["a C1 control character", "555\u0085010 0100", invalid]
  ])("phone: %s", (_label, raw, expected) => {
    expect(checkUsPhone(raw)).toEqual(expected);
  });

  it.each<Case>([
    ...absent,
    ["https, kept as written", " HTTPS://Example.org/Path?a=1#b ", accepted("HTTPS://Example.org/Path?a=1#b")],
    ["a non-ASCII host", "https://ejemplo-ñ.example", accepted("https://ejemplo-ñ.example")],
    ["100 characters", `https://example.org/${"w".repeat(80)}`, accepted(`https://example.org/${"w".repeat(80)}`)],
    ["101 characters", `https://example.org/${"w".repeat(81)}`, invalid],
    ["http", "http://example.org", invalid],
    ["no scheme", "example.org", invalid],
    ["no host", "https://", invalid],
    ["a user name", "https://user@example.org", invalid],
    ["a password", "https://:secret@example.org", invalid],
    // new URL() descarta los saltos de línea: sin la regla propia, pasaría.
    ["an inner newline", "https://exam\nple.org", invalid]
  ])("website: %s", (_label, raw, expected) => {
    expect(checkUsWebsite(raw)).toEqual(expected);
  });

  const line = (length: number) => "A".repeat(length);
  it.each<Case>([
    ...absent,
    ["LF lines", "100 Test Avenue\nNew York, NY", accepted(["100 Test Avenue", "New York, NY"])],
    [
      "CRLF, padded and blank lines",
      "\r\n 100 Test Avenue \r\n\r\n  New York, NY\r\n",
      accepted(["100 Test Avenue", "New York, NY"])
    ],
    ["1 line", "100 Test Avenue", invalid],
    ["4 lines", "a\nb\nc\nd", accepted(["a", "b", "c", "d"])],
    ["5 lines", "a\nb\nc\nd\ne", invalid],
    ["an 80-character line", `${line(80)}\nb`, accepted([line(80), "b"])],
    ["an 81-character line", `${line(81)}\nb`, invalid],
    ["600 characters with inner padding", `a\n${" ".repeat(597)}b`, accepted(["a", "b"])],
    ["601 characters with inner padding", `a\n${" ".repeat(598)}b`, invalid],
    ["a lone carriage return", "a\rb\nc", invalid],
    ["an inner tab", "a\tb\nc", invalid]
  ])("mailing address: %s", (_label, raw, expected) => {
    expect(checkUsMailingAddress(raw)).toEqual(expected);
  });

  const signerCases: Case[] = [
    ...absent,
    ["surrounding whitespace and accents", "  Tesorería Ñ ", accepted("Tesorería Ñ")],
    ["60 characters", "S".repeat(60), accepted("S".repeat(60))],
    ["61 characters", "S".repeat(61), invalid],
    ["an inner newline", "Test\nSigner", invalid],
    ["a delete character", "Test\u007fSigner", invalid]
  ];
  it.each(signerCases)("signer name: %s", (_label, raw, expected) => {
    expect(checkUsSignerName(raw)).toEqual(expected);
  });
  it.each(signerCases)("signer title: %s", (_label, raw, expected) => {
    expect(checkUsSignerTitle(raw)).toEqual(expected);
  });
});
