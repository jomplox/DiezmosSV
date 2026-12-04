import { describe, expect, it } from "vitest";
import worker from "../../src/worker/index";
import { env, InMemoryD1 } from "./support/inMemoryD1";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";

installWorkerFetchGlobals();

describe("admin search text", () => {
  it("is refused in a URL, where request logs and CSP reports would record it", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_admin", email: "admin@example.org", name: "Admin", role: "ADMIN" };
    const workerEnv = env(db, { STRIPE_MOCK_MODE: "1" });
    const paths = [
      "/api/documents?q=ana",
      "/api/donations?q=ana",
      "/api/donors?environment=00&name=Ana",
      "/api/donors?environment=00&email=ana%40example.org",
      "/api/donors?environment=00&documentValue=0101",
      "/api/exports/donors.csv?environment=00&name=Ana",
      "/api/certificates/annual?year=2025&q=ana",
      "/api/statements/stripe/annual?year=2025&q=ana"
    ];
    for (const path of paths) {
      const response = await worker.fetch(
        new Request(`https://example.org${path}`, { headers: { Authorization: "Bearer test-token" } }),
        workerEnv
      );
      expect(response.status, path).toBe(400);
      expect(await response.json(), path).toMatchObject({ error: "search_in_url" });
    }
  });
});
