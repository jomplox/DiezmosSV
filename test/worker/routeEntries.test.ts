import type { DatabaseSync } from "node:sqlite";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/types";
import { sha256Hex, utf8Bytes } from "../../src/worker/utils/encoding";
import { emisorConfig } from "./support/dteFixtures";
import { migratedDatabase } from "./support/migratedDatabase";
import { sqliteD1 } from "./support/sqliteD1";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";

// What every /api route entry answers before its handler's own rules apply: who is
// refused, with which body, and which methods the path does not take. The rows are
// literals, not read from the route tables, so an entry that loses its role or method
// fails here. Add a row with every new entry.
installWorkerFetchGlobals();

const ROLES = ["VIEWER", "OPERATOR", "ADMIN", "OWNER"] as const;
type Role = (typeof ROLES)[number];
type Caller = Role | "ANONYMOUS";
const CALLERS: readonly Caller[] = ["ANONYMOUS", ...ROLES];

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
type Method = (typeof METHODS)[number];

const SIGN_IN_REQUIRED = { status: 401, body: { error: "auth_error", message: "Debe iniciar sesión" } };
const ROLE_TOO_LOW = {
  status: 403,
  body: { error: "auth_error", message: "Su usuario no tiene permisos suficientes" }
};
const METHOD_NOT_ALLOWED = { status: 405, body: { error: "method_not_allowed" } };
const NOT_FOUND = { status: 404, body: { error: "not_found" } };

/** What the handler answers an admitted caller who sends no body and no query. */
type HandlerAnswer = string;

interface PathRow {
  path: string;
  entries: Partial<Record<Method, readonly ["PUBLIC" | Role, HandlerAnswer]>>;
}

const DOCUMENT = "/api/documents/doc_1";

const PATHS: readonly PathRow[] = [
  { path: "/api/health", entries: { GET: ["PUBLIC", "200"], HEAD: ["PUBLIC", "200"] } },
  { path: "/api/auth/bootstrap-status", entries: { GET: ["PUBLIC", "200"] } },
  { path: "/api/branding", entries: { GET: ["PUBLIC", "200"] } },
  { path: "/api/branding/logo", entries: { GET: ["PUBLIC", "404 not_found"] } },
  { path: "/api/branding/donor-logo", entries: { GET: ["PUBLIC", "404 not_found"] } },
  { path: "/api/donations/intent", entries: { POST: ["PUBLIC", "415 unsupported_media_type"] } },
  { path: "/api/donations/intent/di_1/datos", entries: { POST: ["PUBLIC", "415 unsupported_media_type"] } },
  { path: "/api/donations/intent/di_1/status", entries: { GET: ["PUBLIC", "404 intent_not_found"] } },
  { path: "/api/donations/intent/di_1/n1co", entries: { POST: ["PUBLIC", "415 unsupported_media_type"] } },
  { path: "/api/donations/stripe/checkout", entries: { POST: ["PUBLIC", "415 unsupported_media_type"] } },
  { path: "/api/donations/stripe/session/cs_1", entries: { GET: ["PUBLIC", "404 stripe_session_not_found"] } },
  { path: "/api/donations/stripe/portal", entries: { POST: ["PUBLIC", "415 unsupported_media_type"] } },
  { path: "/api/donations/stripe/portal/link", entries: { POST: ["PUBLIC", "415 unsupported_media_type"] } },

  { path: "/api/auth/bootstrap-owner", entries: { POST: ["PUBLIC", "503 bootstrap_configuration_invalid"] } },
  { path: "/api/auth/login", entries: { POST: ["PUBLIC", "415 unsupported_media_type"] } },
  { path: "/api/auth/login/mfa", entries: { POST: ["PUBLIC", "415 unsupported_media_type"] } },
  { path: "/api/auth/logout", entries: { POST: ["PUBLIC", "401 auth_error"] } },
  { path: "/api/auth/password-reset/request", entries: { POST: ["PUBLIC", "400 invalid_json_body"] } },
  { path: "/api/auth/password-reset/confirm", entries: { POST: ["PUBLIC", "400 invalid_json_body"] } },

  { path: "/api/documents", entries: { GET: ["VIEWER", "200"] } },
  { path: "/api/donations", entries: { GET: ["ADMIN", "200"] } },
  { path: "/api/donors", entries: { GET: ["ADMIN", "400 invalid_donor_environment"] } },

  { path: "/api/wompi-events/issuance-failures", entries: { GET: ["VIEWER", "200"] } },
  { path: "/api/wompi-events/we_1/retry", entries: { POST: ["OPERATOR", "404 not_found"] } },
  { path: "/api/wompi-events/we_1/correction-data", entries: { GET: ["OPERATOR", "404 not_found"] } },
  { path: "/api/wompi-events/we_1/correct-and-retry", entries: { POST: ["OPERATOR", "400 invalid_json_body"] } },

  { path: "/api/credentials", entries: { GET: ["OWNER", "200"], POST: ["OWNER", "400 invalid_json_body"] } },
  { path: "/api/credentials/writer-token", entries: { POST: ["OWNER", "400 cloudflare_token_required"] } },
  { path: "/api/settings/stripe", entries: { GET: ["OWNER", "200"], POST: ["OWNER", "400 invalid_json_body"] } },
  { path: "/api/settings/stripe/acknowledgments", entries: { GET: ["OWNER", "200"] } },
  { path: "/api/settings/stripe/acknowledgments/ack_1/reconcile", entries: { POST: ["OWNER", "404 stripe_acknowledgment_not_found"] } },
  { path: "/api/settings/stripe/legacy-subscriptions/adopt", entries: { POST: ["OWNER", "400 invalid_json_body"] } },
  { path: "/api/settings/stripe/webhook-secret/stage", entries: { POST: ["OWNER", "400 invalid_json_body"] } },
  { path: "/api/settings/stripe/webhook-secret/promote", entries: { POST: ["OWNER", "400 missing_staged_webhook_secret"] } },
  { path: "/api/settings/stripe/webhook-secret/cancel", entries: { POST: ["OWNER", "503 credential_writer_not_configured"] } },
  { path: "/api/settings/emission-environment", entries: { GET: ["VIEWER", "200"], PUT: ["OWNER", "400 invalid_emission_environment"] } },
  { path: "/api/settings/email-templates", entries: { GET: ["OWNER", "200"], PUT: ["OWNER", "409 email_templates_reload_required"] } },
  { path: "/api/settings/email-sender", entries: { GET: ["OWNER", "200"], PUT: ["OWNER", "400 invalid_email_sender"] } },
  { path: "/api/settings/wompi-notifications", entries: { GET: ["OWNER", "200"], PUT: ["OWNER", "400 invalid_wompi_notifications"] } },
  { path: "/api/settings/branding", entries: { PUT: ["OWNER", "400 invalid_branding"] } },
  { path: "/api/settings/branding/logo", entries: { PUT: ["OWNER", "400 invalid_branding_logo"], DELETE: ["OWNER", "200"] } },
  { path: "/api/settings/branding/donor-logo", entries: { PUT: ["OWNER", "400 invalid_branding_logo"], DELETE: ["OWNER", "200"] } },
  { path: "/api/settings/alert-email", entries: { GET: ["OWNER", "200"], PUT: ["OWNER", "200"] } },

  { path: "/api/admin/retention-export?month=invalid", entries: { POST: ["OWNER", "400 invalid_retention_month"] } },
  { path: "/api/admin/backups", entries: { GET: ["ADMIN", "200"] } },
  { path: "/api/admin/backups/2026-01/verify", entries: { POST: ["ADMIN", "404 not_found"] } },
  { path: "/api/admin/backups/2026-01/download", entries: { GET: ["ADMIN", "400 invalid_backup_table"] } },
  { path: "/api/admin/backups/2026-01/download-all", entries: { GET: ["ADMIN", "404 not_found"] } },
  { path: "/api/exports/f960", entries: { GET: ["ADMIN", "200"] } },
  { path: "/api/exports/f960.csv", entries: { GET: ["ADMIN", "200"] } },
  { path: "/api/exports/f960.xlsx", entries: { GET: ["ADMIN", "200"] } },
  { path: "/api/exports/contacts", entries: { GET: ["ADMIN", "400 invalid_export_environment"] } },
  { path: "/api/exports/donors.csv", entries: { GET: ["ADMIN", "400 invalid_donor_environment"] } },
  { path: "/api/certificates/annual", entries: { GET: ["ADMIN", "400 invalid_certificate_year"] } },
  { path: "/api/certificates/annual/send", entries: { POST: ["ADMIN", "400 invalid_certificate_year"] } },
  { path: "/api/statements/stripe/annual", entries: { GET: ["ADMIN", "503 stripe_annual_statement_unavailable"] } },
  { path: "/api/statements/stripe/annual/send", entries: { POST: ["ADMIN", "503 stripe_annual_statement_unavailable"] } },

  { path: `${DOCUMENT}/correction-data`, entries: { GET: ["OPERATOR", "200"] } },
  { path: `${DOCUMENT}/correct-and-retry`, entries: { POST: ["OPERATOR", "400 invalid_json_body"] } },
  { path: `${DOCUMENT}/reissue`, entries: { POST: ["OPERATOR", "400 invalid_json_body"] } },
  { path: DOCUMENT, entries: { GET: ["VIEWER", "200"] } },
  { path: `${DOCUMENT}/pdf`, entries: { GET: ["VIEWER", "200"] } },
  { path: `${DOCUMENT}/json`, entries: { GET: ["VIEWER", "200"] } },
  { path: `${DOCUMENT}/email`, entries: { PATCH: ["OPERATOR", "400 invalid_json_body"] } },
  { path: `${DOCUMENT}/resend`, entries: { POST: ["OPERATOR", "400 invalid_resend_request_id"] } },
  { path: `${DOCUMENT}/retry`, entries: { POST: ["OPERATOR", "409 document_correction_required"] } },
  { path: `${DOCUMENT}/invalidate`, entries: { POST: ["OPERATOR", "409 document_not_accepted"] } },

  { path: "/api/audit", entries: { GET: ["VIEWER", "200"] } },
  { path: "/api/analytics", entries: { GET: ["VIEWER", "200"] } },
  { path: "/api/contingency", entries: { GET: ["VIEWER", "200"] } },
  { path: "/api/test/dte", entries: { POST: ["OPERATOR", "400 missing_donor_name"] } },
  { path: "/api/test/dte/advanced-template", entries: { POST: ["OWNER", "200"] } },
  { path: "/api/test/dte/advanced", entries: { POST: ["OWNER", "400 invalid_advanced_cde"] } },

  { path: "/api/users", entries: { GET: ["ADMIN", "200"], POST: ["ADMIN", "400 invalid_json_body"] } },
  { path: "/api/users/user_viewer/password", entries: { POST: ["ADMIN", "400 missing_user_password"] } },
  { path: "/api/users/user_viewer", entries: { PATCH: ["ADMIN", "200"] } }
];

let env: Env;

beforeEach(() => {
  // Nothing here may leave the machine: a handler that dials out gets a refusal.
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

// One database serves the whole file: the requests carry no body, so no row depends on
// what an earlier one stored.
beforeAll(async () => {
  const database = migratedDatabase();
  await seedCallers(database);
  seedDocument(database);
  env = {
    DB: sqliteD1(database),
    APP_ENV: "local",
    MOCK_EXTERNAL_SERVICES: "true",
    EMISOR_CONFIG_JSON: JSON.stringify(emisorConfig()),
    ISSUANCE_QUEUE: { send: async () => undefined },
    ASSETS: { fetch: async () => new Response("asset") },
    ARCHIVE: {
      get: async () => null,
      head: async () => null,
      put: async () => null,
      delete: async () => undefined,
      list: async () => ({ objects: [], truncated: false, delimitedPrefixes: [] })
    }
  } as unknown as Env;
});

async function seedCallers(database: DatabaseSync): Promise<void> {
  for (const role of ROLES) {
    const id = `user_${role.toLowerCase()}`;
    database.prepare(
      `INSERT OR IGNORE INTO users (id, email, name, role, password_hash, password_salt)
       VALUES (?, ?, ?, ?, 'hash', 'salt')`
    ).run(id, `${id}@example.org`, role, role);
    database.prepare(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at)
       VALUES (?, ?, ?, '2099-01-01T00:00:00.000Z')`
    ).run(`session_${id}`, id, await sha256Hex(utf8Bytes(`token-${role}`)));
  }
}

function seedDocument(database: DatabaseSync): void {
  database.prepare(
    `INSERT INTO dte_documents (
       id, environment, codigo_generacion, numero_control, status, plain_json,
       donor_email, donor_name, amount_cents, issued_at
     ) VALUES ('doc_1', '00', 'generation-1', 'control-1', 'REJECTED', '{}',
       'donor@example.org', 'Donor', 2500, '2026-09-01T00:00:00.000Z')`
  ).run();
}

async function ask(method: string, path: string, caller: Caller, runtime = env): Promise<Response> {
  return worker.fetch(
    new Request(`https://example.org${path}`, {
      method,
      headers: caller === "ANONYMOUS" ? {} : { Authorization: `Bearer token-${caller}` }
    }),
    runtime,
    { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext
  );
}

async function refusal(response: Response): Promise<{ status: number; body: unknown }> {
  const text = await response.text();
  return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : text };
}

async function handlerAnswer(response: Response): Promise<HandlerAnswer> {
  const { status, body } = await refusal(response);
  const error = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  return error === undefined ? String(status) : `${status} ${String(error)}`;
}

function outranks(caller: Caller, required: Role): boolean {
  return caller !== "ANONYMOUS" && ROLES.indexOf(caller) >= ROLES.indexOf(required);
}

const entries = PATHS.flatMap(({ path, entries: methods }) =>
  Object.entries(methods).map(([method, [access, answer]]) => [
    access === "PUBLIC"
      ? `${method} ${path} answers anyone`
      : `${method} ${path} admits ${access} and nobody below`,
    { method, path, access, answer }
  ] as const)
);

describe("route entries", () => {
  it.each(entries)("%s", async (_title, { method, path, access, answer }) => {
    if (access !== "PUBLIC") {
      expect(await refusal(await ask(method, path, "ANONYMOUS"))).toEqual(SIGN_IN_REQUIRED);
      for (const role of ROLES.filter((candidate) => !outranks(candidate, access))) {
        expect(await refusal(await ask(method, path, role)), role).toEqual(ROLE_TOO_LOW);
      }
    }
    const caller = access === "PUBLIC" ? "ANONYMOUS" : access;
    expect(await handlerAnswer(await ask(method, path, caller))).toBe(answer);
  });

  it.each(PATHS.map((row) => [row.path, row] as const))("%s answers 405 to a method it does not take", async (_path, { path, entries: methods }) => {
    // A protected path answers only callers who could use one of its methods.
    const roles = Object.values(methods).map(([access]) => access);
    const required = ROLES.find((role) => roles.includes(role));
    for (const method of METHODS.filter((candidate) => !methods[candidate])) {
      for (const caller of CALLERS) {
        const expected = !required || outranks(caller, required)
          ? METHOD_NOT_ALLOWED
          : caller === "ANONYMOUS" ? SIGN_IN_REQUIRED : ROLE_TOO_LOW;
        expect(await refusal(await ask(method, path, caller)), `${method} as ${caller}`).toEqual(expected);
      }
    }
  });

  it.each(["/api/unknown", "/api/settings/unknown", "/api/documents/doc_1/archive", "/api/documents/doc_1/pdf/extra", "/api/credentials/"])(
    "%s is no entry, so every caller gets 404",
    async (path) => {
      for (const method of METHODS) {
        for (const caller of CALLERS) {
          expect(await refusal(await ask(method, path, caller)), `${method} as ${caller}`).toEqual(NOT_FOUND);
        }
      }
    }
  );

  it("reserves quick issuance for owners in production", async () => {
    const production = { ...env, APP_ENV: "production" } as Env;
    expect(await refusal(await ask("POST", "/api/test/dte", "ANONYMOUS", production))).toEqual(SIGN_IN_REQUIRED);
    expect(await refusal(await ask("POST", "/api/test/dte", "ADMIN", production))).toEqual(ROLE_TOO_LOW);
    expect(await handlerAnswer(await ask("POST", "/api/test/dte", "OWNER", production))).toBe("400 missing_donor_name");
  });
});
