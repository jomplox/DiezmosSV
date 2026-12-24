import { resolveObjectURL, type Blob as NodeBlob } from "node:buffer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AccountStateGuard, StaleAccountStateError } from "../../src/client/accountState";
import { createAdminRequest, isApiError, isSessionExpired, type AdminRequest } from "../../src/client/adminRequest";

const ORIGIN = "https://admin.example.test";
const LOGO = new File(["logo-bytes"], "logo.png", { type: "image/png" });

// The fake Worker: records each request as the browser would send it and gives one answer.
let sent: Request[];
let saved: Array<{ filename: string; blob: NodeBlob | undefined; href: string }>;

function workerAnswers(answer: () => Response | Promise<Response>): void {
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    sent.push(new Request(new URL(path, ORIGIN), init));
    return answer();
  });
}

beforeEach(() => {
  sent = [];
  saved = [];
  // Stands in for the browser's save: what the object URL holds when the link is clicked.
  vi.stubGlobal("document", {
    createElement: () => {
      const link = {
        href: "",
        download: "",
        click: () => saved.push({ filename: link.download, blob: resolveObjectURL(link.href), href: link.href })
      };
      return link;
    }
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const everyVerb: Array<[string, (request: AdminRequest) => Promise<unknown>]> = [
  ["json", (request) => request.json("/api/documents")],
  ["download", (request) => request.download("/api/exports/f960.csv", "f960.csv")],
  ["upload", (request) => request.upload("/api/settings/branding/logo", LOGO)]
];

describe("admin request", () => {
  it("sends a JSON call as the signed-in account and returns the parsed answer", async () => {
    workerAnswers(() => Response.json({ ok: true, id: "dte-1" }));

    const answer = await createAdminRequest("session-token").json("/api/documents/dte-1/email", {
      method: "PATCH",
      headers: { "X-Preview-After": "cursor-1" },
      body: { email: "ana@example.org" }
    });

    expect(answer).toEqual({ ok: true, id: "dte-1" });
    expect(sent[0].method).toBe("PATCH");
    expect(sent[0].url).toBe(`${ORIGIN}/api/documents/dte-1/email`);
    expect(sent[0].headers.get("Authorization")).toBe("Bearer session-token");
    expect(sent[0].headers.get("Content-Type")).toBe("application/json");
    expect(sent[0].headers.get("X-Preview-After")).toBe("cursor-1");
    expect(await sent[0].json()).toEqual({ email: "ana@example.org" });
  });

  it.each<[string, (request: AdminRequest) => Promise<unknown>]>([
    ["json", (request) => request.json("/api/statements/stripe/annual/send", { method: "POST" })],
    ["upload", (request) => request.upload("/api/settings/branding/logo", LOGO)]
  ])("does not take a cut-short answer to %s for an empty one", async (_verb, call) => {
    workerAnswers(() => new Response('{"sent": 1, "ski'));

    const error = await call(createAdminRequest("session-token")).catch((reason: unknown) => reason);

    expect(error).toEqual(new Error("La respuesta del servidor llegó incompleta. Actualice y revise antes de repetir la acción."));
    // The Worker did not refuse: it may have done the work.
    expect(isApiError(error)).toBe(false);
  });

  it("accepts an answer that has no content by design", async () => {
    workerAnswers(() => new Response(null, { status: 204 }));

    await expect(createAdminRequest("session-token").json("/api/auth/logout", { method: "POST" })).resolves.toEqual({});
  });

  it("sends no credentials before sign-in", async () => {
    workerAnswers(() => Response.json({ bootstrapAvailable: false }));

    await createAdminRequest("").json("/api/auth/bootstrap-status");

    expect(sent[0].method).toBe("GET");
    expect(sent[0].headers.has("Authorization")).toBe(false);
  });

  it.each<[string, (request: AdminRequest, path: string) => Promise<unknown>]>([
    ["json", (request, path) => request.json(path)],
    ["download", (request, path) => request.download(path, "donantes.csv")]
  ])("keeps typed search text out of the address of a %s", async (_verb, call) => {
    workerAnswers(() => Response.json({}));

    await call(createAdminRequest("session-token"), "/api/donors?environment=01&name=Ana%20Mar%C3%ADa&limit=25");

    expect(sent[0].url).toBe(`${ORIGIN}/api/donors?environment=01&limit=25`);
    expect(sent[0].headers.get("X-Search")).toBe("name=Ana+Mar%C3%ADa");
  });

  it.each([
    ["the name the Worker gives it", { "Content-Disposition": 'attachment; filename="F960-2026-08.csv"' }, "F960-2026-08.csv"],
    ["the caller's name when the Worker gives none", {}, "f960.csv"]
  ])("saves a download under %s", async (_case, headers: Record<string, string>, filename) => {
    workerAnswers(() => new Response("numero;monto", { headers }));

    await createAdminRequest("session-token").download("/api/exports/f960.csv?startDate=2026-08-01", "f960.csv");

    expect(sent[0].method).toBe("GET");
    expect(sent[0].url).toBe(`${ORIGIN}/api/exports/f960.csv?startDate=2026-08-01`);
    expect(sent[0].headers.get("Authorization")).toBe("Bearer session-token");
    expect(saved).toHaveLength(1);
    expect(saved[0].filename).toBe(filename);
    expect(await saved[0].blob?.text()).toBe("numero;monto");
    // The object URL is released once the browser has the file.
    expect(resolveObjectURL(saved[0].href)).toBeUndefined();
  });

  it("uploads the file itself under its own media type", async () => {
    workerAnswers(() => Response.json({ logoVersion: "v2" }));

    const answer = await createAdminRequest("session-token").upload("/api/settings/branding/logo", LOGO);

    expect(answer).toEqual({ logoVersion: "v2" });
    expect(sent[0].method).toBe("PUT");
    expect(sent[0].headers.get("Authorization")).toBe("Bearer session-token");
    expect(sent[0].headers.get("Content-Type")).toBe("image/png");
    expect(await sent[0].text()).toBe("logo-bytes");
  });

  describe.each(everyVerb)("%s", (_verb, call) => {
    it("reports a refusal in the operator's words and keeps its details", async () => {
      workerAnswers(() => Response.json({ error: "document_not_accepted", outcomeClass: "UNKNOWN" }, { status: 409 }));

      const error = await call(createAdminRequest("session-token")).catch((reason: unknown) => reason);

      if (!isApiError(error)) throw new Error("expected the Worker's refusal");
      expect(error.message).toBe("El DTE debe estar aceptado y sellado para esta acción.");
      expect(error.details).toEqual({ error: "document_not_accepted", outcomeClass: "UNKNOWN" });
      expect(isSessionExpired(error)).toBe(false);
      expect(saved).toEqual([]);
    });

    it("prefers the Worker's message over its code", async () => {
      workerAnswers(() => Response.json({ error: "invalid_range", message: "Revise el rango." }, { status: 400 }));

      await expect(call(createAdminRequest("session-token"))).rejects.toThrow("Revise el rango.");
    });

    it("names the status when a refusal has no readable body", async () => {
      workerAnswers(() => new Response("<html>", { status: 502 }));

      await expect(call(createAdminRequest("session-token"))).rejects.toThrow("HTTP 502");
    });

    it("recognises an expired session", async () => {
      workerAnswers(() => Response.json({ error: "Authentication required" }, { status: 401 }));

      const error = await call(createAdminRequest("session-token")).catch((reason: unknown) => reason);

      expect(isSessionExpired(error)).toBe(true);
      expect(saved).toEqual([]);
    });

    it("does not mistake a lost connection for a refusal", async () => {
      workerAnswers(() => Promise.reject(new TypeError("Failed to fetch")));

      const error = await call(createAdminRequest("session-token")).catch((reason: unknown) => reason);

      expect(error).toBeInstanceOf(TypeError);
      expect(isApiError(error)).toBe(false);
      expect(isSessionExpired(error)).toBe(false);
    });

    it("drops an answer that arrives after the account changed", async () => {
      const guard = new AccountStateGuard();
      workerAnswers(() => {
        guard.advance();
        return Response.json({ private: "previous account" });
      });

      const request = createAdminRequest("session-token", (operation) => guard.run(operation));

      await expect(call(request)).rejects.toBeInstanceOf(StaleAccountStateError);
      expect(saved).toEqual([]);
    });
  });
});
