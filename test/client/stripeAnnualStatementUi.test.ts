import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const appSource =
  readFileSync(resolve(import.meta.dirname, "../../src/client/App.tsx"), "utf8") +
  readFileSync(resolve(import.meta.dirname, "../../src/client/exportsPanel.tsx"), "utf8");

describe("Stripe annual statement UI contract", () => {
  it("keeps the U.S. reporting lane explicitly separate from the Salvadoran CDE dossier", () => {
    expect(appSource).toContain("El Salvador — CDE");
    expect(appSource).toContain("EE. UU. — Stripe");
    expect(appSource).toContain("constancia 501(c)(3) de EE. UU.");
    expect(appSource).toContain("no es un expediente CDE salvadoreño");
  });
});
