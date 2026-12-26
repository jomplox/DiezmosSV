import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { retryToast } from "../../src/client/App";

describe("operator retry message", () => {
  it("says the system keeps trying when Hacienda is unavailable", () => {
    expect(retryToast({ deferred: true })).toBe("Hacienda no está disponible; el sistema seguirá intentando");
  });

  it("keeps the executed message for a retry that was not deferred", () => {
    expect(retryToast({})).toBe("Reintento ejecutado");
  });

  it("is what the document action shows for a retry", () => {
    const appSource = readFileSync(resolve(import.meta.dirname, "../../src/client/App.tsx"), "utf8");
    const actionBlock = appSource.match(/async function documentAction[\s\S]*?\n  async function saveDocumentEmail/)?.[0] ?? "";

    expect(actionBlock).toContain('action === "retry" ? retryToast(result)');
  });
});
