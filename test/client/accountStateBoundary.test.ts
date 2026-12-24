import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const appSource = readFileSync(resolve(import.meta.dirname, "../../src/client/App.tsx"), "utf8");

describe("authenticated account state boundary", () => {
  it("uses one complete account-state reset on login, logout, and session expiry", () => {
    expect(appSource).toContain("function resetAccountState()");
    expect(appSource).toMatch(/function establishSession[\s\S]*?resetAccountState\(\);[\s\S]*?setToken\(result\.token\)/);
    expect(appSource).toMatch(/async function login[\s\S]*?establishSession\(result\)/);
    expect(appSource).toMatch(/async function completeLoginMfa[\s\S]*?establishSession\(result\)/);
    expect(appSource).toMatch(/async function logout[\s\S]*?resetAccountState\(\);[\s\S]*?setToken\(""\)/);
    expect(appSource).toMatch(/function expireSession[\s\S]*?resetAccountState\(\);[\s\S]*?setToken\(""\)/);

    for (const reset of [
      "setDocuments([])",
      "setUsers([])",
      "setAdvancedDteOpen(false)",
      "setBackups([])",
      "annualRuns.reset()"
    ]) {
      expect(appSource).toContain(reset);
    }
  });

  it("defense-in-depth guards privileged panels by the current account role", () => {
    expect(appSource).toMatch(/can\(user, "OWNER"\) && \(\s*<CredentialsSection/);
    expect(appSource).toContain('advancedDteOpen && can(user, "OPERATOR")');
  });
});
