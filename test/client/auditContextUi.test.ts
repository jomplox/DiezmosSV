import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const stylesSource = readFileSync(resolve(import.meta.dirname, "../../src/client/styles.css"), "utf8");

describe("Auditoría actor/context UI contract", () => {
  it("styles the audit context detail block", () => {
    expect(stylesSource).toContain(".audit-context-grid");
    expect(stylesSource).toContain(".audit-expand-toggle");
    expect(stylesSource).toContain(".audit-actor");
  });
});
