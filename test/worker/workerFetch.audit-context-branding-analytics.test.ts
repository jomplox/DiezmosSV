import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import worker from "../../src/worker/index";
import { Repository } from "../../src/worker/storage/repository";
import { utf8Bytes } from "../../src/worker/utils/encoding";
import type { IssuanceMessage } from "../../src/worker/types";
import { env, FakeArchiveBucket } from "./support/env";
import { migratedDatabase } from "./support/migratedDatabase";
import { insertDocument, insertRow, openSession, storedRows, updateRow } from "./support/rows";
import { SqliteD1, sqliteD1 } from "./support/sqliteD1";
import { makeDocument as testDocument, makeIntent, numberedDocument } from "./fixtures";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";
import { wompiEventForReservation } from "./support/wompiEventFixtures";

installWorkerFetchGlobals();

describe("audit actor context", () => {
  // Cloudflare only sets request.cf in the Workers runtime, so tests attach it
  // manually; the worker reads it defensively via (request as any).cf.
  function withCf(request: Request, cf: Record<string, unknown>): Request {
    Object.defineProperty(request, "cf", { value: cf, configurable: true });
    return request;
  }

  const SV_CF = {
    country: "SV",
    city: "San Salvador",
    region: "San Salvador",
    timezone: "America/El_Salvador",
    asn: 27773,
    asOrganization: "Claro El Salvador",
    colo: "SJO",
    httpProtocol: "HTTP/2",
    tlsVersion: "TLSv1.3"
  };

  it("records the client IP and cf context on a failed login audit", async () => {
    const db = migratedDatabase();

    const request = withCf(
      new Request("https://example.org/api/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "cf-connecting-ip": "203.0.113.86",
          "user-agent": "Mozilla/5.0 Test"
        },
        body: JSON.stringify({ email: "nobody@example.org", password: "whatever" })
      }),
      SV_CF
    );

    const response = await worker.fetch(request, env(sqliteD1(db)));

    expect(response.status).toBe(401);
    const failure = storedRows(db, "audit_logs").find((audit) => audit.action === "LOGIN_FAILED");
    expect(failure).toBeTruthy();
    expect(failure?.actor_ip).toBe("203.0.113.86");
    expect(JSON.parse(String(failure?.actor_context))).toMatchObject({
      country: "SV",
      city: "San Salvador",
      asOrganization: "Claro El Salvador",
      userAgent: "Mozilla/5.0 Test"
    });
  });

  it("bounds oversized actor fields on a failed login audit", async () => {
    const db = migratedDatabase();
    const request = withCf(
      new Request("https://example.org/api/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "cf-connecting-ip": "2".repeat(200),
          "user-agent": "Browser".repeat(200)
        },
        body: JSON.stringify({ email: "nobody@example.org", password: "whatever" })
      }),
      {
        ...SV_CF,
        country: "S".repeat(20),
        city: "á".repeat(1_000),
        asOrganization: "Org".repeat(1_000),
        ignored: "x".repeat(100_000)
      }
    );

    const response = await worker.fetch(request, env(sqliteD1(db)));

    expect(response.status).toBe(401);
    const failure = storedRows(db, "audit_logs").find((audit) => audit.action === "LOGIN_FAILED");
    expect(failure).toBeTruthy();
    expect(utf8Bytes(String(failure?.actor_ip)).byteLength).toBeLessThanOrEqual(64);
    const actorContext = String(failure?.actor_context);
    expect(utf8Bytes(actorContext).byteLength).toBeLessThanOrEqual(4096);
    expect(JSON.parse(actorContext)).toMatchObject({
      _truncated: expect.arrayContaining(["country", "city", "asOrganization", "userAgent"])
    });
    expect(JSON.parse(actorContext)).not.toHaveProperty("ignored");
  });

  it("bounds actor fields when createAudit is called directly", async () => {
    const db = migratedDatabase();
    const repo = new Repository(env(sqliteD1(db)).DB);

    await repo.createAudit({
      action: "DIRECT_AUDIT_TEST",
      entityType: "test",
      entityId: "direct",
      summary: "Direct audit boundary",
      actorIp: "🧪".repeat(100),
      actorContext: {
        city: "á".repeat(1_000),
        userAgent: "🧪".repeat(10_000),
        asn: 27773,
        ignored: "x".repeat(100_000)
      }
    });

    const audit = storedRows(db, "audit_logs").find((row) => row.action === "DIRECT_AUDIT_TEST");
    expect(audit).toBeTruthy();
    expect(utf8Bytes(String(audit?.actor_ip)).byteLength).toBeLessThanOrEqual(64);
    expect(String(audit?.actor_ip)).not.toContain("�");
    const actorContext = String(audit?.actor_context);
    expect(utf8Bytes(actorContext).byteLength).toBeLessThanOrEqual(4096);
    expect(JSON.parse(actorContext)).toMatchObject({
      asn: 27773,
      _truncated: expect.arrayContaining(["city", "userAgent"])
    });
    expect(JSON.parse(actorContext)).not.toHaveProperty("ignored");
  });

  it("records the client IP and cf context on an admin user update audit", async () => {
    const db = migratedDatabase();
    openSession(db, "OPERATOR");
    openSession(db, "ADMIN");

    const request = withCf(
      new Request("https://example.org/api/users/user_operator", {
        method: "PATCH",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json",
          "cf-connecting-ip": "203.0.113.209",
          "user-agent": "AdminBrowser/1.0"
        },
        body: JSON.stringify({ role: "ADMIN" })
      }),
      SV_CF
    );

    const response = await worker.fetch(request, env(sqliteD1(db)));

    expect(response.status).toBe(200);
    const audit = storedRows(db, "audit_logs").find((row) => row.action === "USER_UPDATED");
    expect(audit?.actor_ip).toBe("203.0.113.209");
    expect(JSON.parse(String(audit?.actor_context))).toMatchObject({
      asOrganization: "Claro El Salvador",
      userAgent: "AdminBrowser/1.0"
    });
  });

  it("leaves cron/queue (SYSTEM) audits without actor IP or context", async () => {
    const db = migratedDatabase();
    insertRow(db, "wompi_events", wompiEventForReservation({
      id: "wompi_1",
      transaction_id: "wompi_1_tx",
      issuance_status: "PROCESSING",
      issuance_attempt_id: null
    }));
    // A dead-letter batch runs in the queue handler with no incoming Request.
    await worker.queue(
      {
        queue: "issuance-dlq",
        messages: [
          {
            body: { wompiEventId: "wompi_1" } as IssuanceMessage,
            ack: () => undefined,
            retry: () => undefined
          }
        ]
      } as unknown as MessageBatch<IssuanceMessage>,
      env(sqliteD1(db))
    );

    const audit = storedRows(db, "audit_logs").find((row) => row.action === "ISSUANCE_DEAD_LETTERED");
    expect(audit).toBeTruthy();
    expect(audit?.actor_ip ?? null).toBeNull();
    expect(audit?.actor_context ?? null).toBeNull();
  });

  it.each(["VIEWER", "OPERATOR"] as const)("projects account audit rows safely for %s users", async (role) => {
    const db = migratedDatabase();
    openSession(db, role);
    insertRow(db, "users", {
      id: "user_admin",
      email: "admin@example.org",
      name: "Ada Admin",
      role: "ADMIN",
      password_hash: "h",
      password_salt: "s",
      disabled_at: "",
      created_at: "2026-06-26T01:46:47.015Z",
      updated_at: "2026-06-26T01:46:47.015Z"
    });
    insertRow(db, "audit_logs", {
      id: "audit_user_1",
      actor_type: "USER",
      actor_id: "user_admin",
      action: "USER_UPDATED",
      entity_type: "user",
      entity_id: "user_operator",
      summary: "Usuario actualizado",
      metadata_json: "{}",
      actor_ip: "203.0.113.86",
      actor_context: JSON.stringify({ city: "San Salvador", country: "SV", asOrganization: "Claro El Salvador" }),
      created_at: "2026-06-26T01:46:47.015Z"
    });
    insertRow(db, "audit_logs", {
      id: "audit_system_1",
      actor_type: "SYSTEM",
      actor_id: null,
      action: "ISSUANCE_DEAD_LETTERED",
      entity_type: "wompi_event",
      entity_id: "wompi_1",
      summary: "seeded",
      metadata_json: "{}",
      actor_ip: null,
      actor_context: null,
      created_at: "2026-06-26T01:46:46.015Z"
    });

    const response = await worker.fetch(
      new Request("https://example.org/api/audit", { headers: { Authorization: "Bearer test-token" } }),
      env(sqliteD1(db))
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { audit: Array<Record<string, unknown>> };
    const userRow = body.audit.find((row) => row.id === "audit_user_1");
    const systemRow = body.audit.find((row) => row.id === "audit_system_1");

    // Account rows hide both the actor and target identity from lower audit audiences.
    expect(userRow?.actor_id ?? null).toBeNull();
    expect(userRow?.actor_name ?? null).toBeNull();
    expect(userRow?.actor_email ?? null).toBeNull();
    expect(userRow?.actor_ip ?? null).toBeNull();
    expect(userRow?.actor_context ?? null).toBeNull();
    expect(userRow?.entity_id ?? null).toBeNull();
    expect(userRow?.summary).toBe("Usuario actualizado");
    expect(userRow?.metadata_json).toBe("{}");
    // SYSTEM rows have no resolvable user and no captured context.
    expect(systemRow?.actor_name ?? null).toBeNull();
    expect(systemRow?.actor_ip ?? null).toBeNull();
  });

  it.each(["VIEWER", "OPERATOR"] as const)("rejects every user-scoped audit filter before preparing audit SQL for %s", async (role) => {
    const userScopeQueries = [
      "entityType=user&entityId=user_admin",
      "entityType=user&entityId=arbitrary-account-id",
      "entityType=user",
      "entityType=user&entityId=",
      "entityType=%75ser&entityId=user_admin",
      "entityType=user&entityType=dte_document&entityId=user_admin"
    ];

    for (const query of userScopeQueries) {
      const db = migratedDatabase();
      const d1 = new SqliteD1(db);
      openSession(db, role);

      const response = await worker.fetch(
        new Request(`https://example.org/api/audit?${query}`, {
          headers: { Authorization: "Bearer test-token" }
        }),
        env(d1.database)
      );

      expect(response.status, query).toBe(403);
      expect(d1.statements.some(({ sql }) => sql.includes("FROM audit_logs")), query).toBe(false);
    }
  });

  it.each(["VIEWER", "OPERATOR"] as const)("keeps non-user audit scopes available with the lower-role projection for %s", async (role) => {
    const db = migratedDatabase();
    openSession(db, role);
    insertRow(db, "users", {
      id: "user_admin",
      email: "admin@example.org",
      name: "Ada Admin",
      role: "ADMIN",
      password_hash: "h",
      password_salt: "s",
      disabled_at: "",
      created_at: "2026-06-26T01:46:47.015Z",
      updated_at: "2026-06-26T01:46:47.015Z"
    });
    const sensitiveContext = JSON.stringify({ city: "San Salvador", country: "SV" });
    insertRow(db, "audit_logs", {
      id: "audit_scoped_user",
      actor_type: "USER",
      actor_id: "user_admin",
      action: "USER_UPDATED",
      entity_type: "user",
      entity_id: "user_operator",
      summary: "operator@example.org ascendido",
      metadata_json: JSON.stringify({ email: "operator@example.org" }),
      actor_ip: "203.0.113.86",
      actor_context: sensitiveContext,
      created_at: "2026-06-26T01:46:49.015Z"
    });
    insertRow(db, "audit_logs", {
      id: "audit_document_projection",
      actor_type: "USER",
      actor_id: "user_admin",
      action: "DTE_RETRIED",
      entity_type: "dte_document",
      entity_id: "doc_projection",
      summary: "Documento reintentado",
      metadata_json: "{}",
      actor_ip: "203.0.113.86",
      actor_context: sensitiveContext,
      created_at: "2026-06-26T01:46:48.015Z"
    });
    insertRow(db, "audit_logs", {
      id: "audit_contingency_projection",
      actor_type: "USER",
      actor_id: "user_admin",
      action: "CONTINGENCY_OPENED",
      entity_type: "contingency_period",
      entity_id: "cont_projection",
      summary: "Contingencia abierta",
      metadata_json: "{}",
      actor_ip: "203.0.113.86",
      actor_context: sensitiveContext,
      created_at: "2026-06-26T01:46:47.015Z"
    });

    const headers = { Authorization: "Bearer test-token" };
    const [userScopedResponse, documentResponse, contingencyResponse] = await Promise.all([
      worker.fetch(
        new Request("https://example.org/api/audit?entityType=user&entityId=user_operator", { headers }),
        env(sqliteD1(db))
      ),
      worker.fetch(
        new Request("https://example.org/api/audit?entityType=dte_document&entityId=doc_projection", { headers }),
        env(sqliteD1(db))
      ),
      worker.fetch(
        new Request("https://example.org/api/audit?entityType=contingency_period&entityId=cont_projection", { headers }),
        env(sqliteD1(db))
      )
    ]);

    expect(userScopedResponse.status).toBe(403);
    expect(documentResponse.status).toBe(200);
    expect(contingencyResponse.status).toBe(200);
    const document = (await documentResponse.json()) as { audit: Array<Record<string, unknown>> };
    const contingency = (await contingencyResponse.json()) as { audit: Array<Record<string, unknown>> };

    for (const row of [document.audit[0], contingency.audit[0]]) {
      expect(row).toMatchObject({ actor_email: null, actor_ip: null, actor_context: null });
    }
  });

  it.each(["ADMIN", "OWNER"] as const)("retains account-scoped audit identity and context for %s", async (role) => {
    const db = migratedDatabase();
    insertRow(db, "users", {
      id: "user_admin",
      email: "admin@example.org",
      name: "Ada Admin",
      role: "ADMIN",
      password_hash: "h",
      password_salt: "s",
      created_at: "2026-06-26T01:46:47.015Z",
      updated_at: "2026-06-26T01:46:47.015Z"
    });
    openSession(db, role);
    insertRow(db, "audit_logs", {
      id: "audit_user_scoped_identity",
      actor_type: "USER",
      actor_id: "user_admin",
      action: "USER_UPDATED",
      entity_type: "user",
      entity_id: "user_operator",
      summary: "Usuario actualizado",
      metadata_json: "{}",
      actor_ip: "203.0.113.86",
      actor_context: JSON.stringify({ city: "San Salvador", country: "SV" }),
      created_at: "2026-06-26T01:46:47.015Z"
    });

    const response = await worker.fetch(
      new Request("https://example.org/api/audit?entityType=user&entityId=user_operator", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(sqliteD1(db))
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { audit: Array<Record<string, unknown>> };
    expect(body.audit[0]).toMatchObject({
      actor_id: "user_admin",
      actor_name: "Ada Admin",
      actor_email: "admin@example.org",
      actor_ip: "203.0.113.86",
      entity_id: "user_operator"
    });
    expect(JSON.parse(String(body.audit[0]?.actor_context))).toMatchObject({ city: "San Salvador" });
  });

  it("returns sensitive audit actor fields for ADMIN users", async () => {
    const db = migratedDatabase();
    openSession(db, "ADMIN", { id: "user_admin_session", email: "admin-session@example.org", name: "Admin Session" });
    insertRow(db, "users", {
      id: "user_admin",
      email: "admin@example.org",
      name: "Ada Admin",
      role: "ADMIN",
      password_hash: "h",
      password_salt: "s",
      disabled_at: "",
      created_at: "2026-06-26T01:46:47.015Z",
      updated_at: "2026-06-26T01:46:47.015Z"
    });
    insertRow(db, "audit_logs", {
      id: "audit_user_1",
      actor_type: "USER",
      actor_id: "user_admin",
      action: "USER_UPDATED",
      entity_type: "user",
      entity_id: "user_operator",
      summary: "Usuario actualizado",
      metadata_json: "{}",
      actor_ip: "203.0.113.86",
      actor_context: JSON.stringify({ city: "San Salvador", country: "SV", asOrganization: "Claro El Salvador" }),
      created_at: "2026-06-26T01:46:47.015Z"
    });

    const response = await worker.fetch(
      new Request("https://example.org/api/audit", { headers: { Authorization: "Bearer test-token" } }),
      env(sqliteD1(db))
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { audit: Array<Record<string, unknown>> };
    expect(body.audit[0]).toMatchObject({
      actor_name: "Ada Admin",
      actor_email: "admin@example.org",
      actor_ip: "203.0.113.86"
    });
    expect(JSON.parse(String(body.audit[0]?.actor_context))).toMatchObject({ city: "San Salvador" });
  });
});

describe("branding", () => {
  function ownerDb(): DatabaseSync {
    const db = migratedDatabase();
    openSession(db, "OWNER");
    return db;
  }

  function authed(role: "VIEWER" | "OPERATOR" | "ADMIN" | "OWNER"): DatabaseSync {
    const db = migratedDatabase();
    openSession(db, role);
    return db;
  }

  it("returns the defaults for the public branding endpoint before anything is set", async () => {
    const db = migratedDatabase();
    const response = await worker.fetch(new Request("https://example.org/api/branding"), env(sqliteD1(db)));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      displayName: "ExamplePerson1",
      accentColor: "#0f766e",
      supportEmail: "legacy-contact-1@example.com",
      logoVersion: null,
      donorLogoVersion: null,
      giftLimits: { svMaxCents: 2_000_000, stripeMaxCents: 2_500_000 }
    });
  });

  it("reflects a saved name and color on the public branding endpoint", async () => {
    const db = ownerDb();
    const put = await worker.fetch(
      new Request("https://example.org/api/settings/branding", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: "  Iglesia Central  ", accentColor: "#123ABC", supportEmail: "  legacy-email-119@example.com " })
      }),
      env(sqliteD1(db))
    );
    expect(put.status).toBe(200);
    await expect(put.json()).resolves.toMatchObject({
      ok: true,
      displayName: "Iglesia Central",
      accentColor: "#123abc",
      supportEmail: "legacy-email-119@example.com"
    });
    expect(storedRows(db, "audit_logs").at(-1)).toMatchObject({ action: "BRANDING_UPDATED", entity_type: "app_setting" });

    const response = await worker.fetch(new Request("https://example.org/api/branding"), env(sqliteD1(db)));
    await expect(response.json()).resolves.toMatchObject({
      displayName: "Iglesia Central",
      accentColor: "#123abc",
      supportEmail: "legacy-email-119@example.com",
      logoVersion: null,
      donorLogoVersion: null
    });
  });

  it("carries the support email in the branding audit metadata", async () => {
    const db = ownerDb();
    await worker.fetch(
      new Request("https://example.org/api/settings/branding", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: "Iglesia Central", accentColor: "#123abc", supportEmail: "legacy-email-119@example.com" })
      }),
      env(sqliteD1(db))
    );
    const audit = storedRows(db, "audit_logs").at(-1) as { action: string; metadata_json?: string };
    expect(audit.action).toBe("BRANDING_UPDATED");
    expect(String(audit.metadata_json)).toContain("legacy-email-119@example.com");
  });

  it("rejects a malformed support email with a Spanish message", async () => {
    const db = ownerDb();
    const response = await worker.fetch(
      new Request("https://example.org/api/settings/branding", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: "Iglesia", accentColor: "#0f766e", supportEmail: "no-arroba" })
      }),
      env(sqliteD1(db))
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string; message: string };
    expect(body.error).toBe("invalid_branding");
    expect(body.message).toContain("correo");
    expect(storedRows(db, "audit_logs")).toHaveLength(0);
  });

  it("rejects a bad hex color with a Spanish message", async () => {
    const db = ownerDb();
    const response = await worker.fetch(
      new Request("https://example.org/api/settings/branding", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: "Iglesia", accentColor: "#zzz" })
      }),
      env(sqliteD1(db))
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string; message: string };
    expect(body.error).toBe("invalid_branding");
    expect(body.message).toContain("color");
    expect(storedRows(db, "audit_logs")).toHaveLength(0);
  });

  it("rejects an empty name with a Spanish message", async () => {
    const db = ownerDb();
    const response = await worker.fetch(
      new Request("https://example.org/api/settings/branding", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: "   ", accentColor: "#0f766e" })
      }),
      env(sqliteD1(db))
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_branding" });
  });

  it("rejects an 81-character name", async () => {
    const db = ownerDb();
    const response = await worker.fetch(
      new Request("https://example.org/api/settings/branding", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: "a".repeat(81), accentColor: "#0f766e" })
      }),
      env(sqliteD1(db))
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_branding" });
  });

  it("forbids a VIEWER from writing branding", async () => {
    const db = authed("VIEWER");
    const response = await worker.fetch(
      new Request("https://example.org/api/settings/branding", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: "Iglesia", accentColor: "#0f766e" })
      }),
      env(sqliteD1(db))
    );
    expect(response.status).toBe(403);
  });

  it("forbids an OPERATOR from writing branding", async () => {
    const db = authed("OPERATOR");
    const response = await worker.fetch(
      new Request("https://example.org/api/settings/branding", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: "Iglesia", accentColor: "#0f766e" })
      }),
      env(sqliteD1(db))
    );
    expect(response.status).toBe(403);
  });

  it("requires a session to write branding", async () => {
    const db = migratedDatabase();
    const response = await worker.fetch(
      new Request("https://example.org/api/settings/branding", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: "Iglesia", accentColor: "#0f766e" })
      }),
      env(sqliteD1(db))
    );
    expect(response.status).toBe(401);
  });

  const logoCases: Array<{ contentType: string; ext: string }> = [
    { contentType: "image/svg+xml", ext: "svg" },
    { contentType: "image/png", ext: "png" },
    { contentType: "image/jpeg", ext: "jpg" }
  ];

  for (const { contentType } of logoCases) {
    it(`stores a ${contentType} logo and serves it with hardening headers`, async () => {
      const db = ownerDb();
      const archive = new FakeArchiveBucket();
      const bytes = new Uint8Array([1, 2, 3, 4, 5]);

      const put = await worker.fetch(
        new Request("https://example.org/api/settings/branding/logo", {
          method: "PUT",
          headers: { Authorization: "Bearer test-token", "Content-Type": contentType },
          body: bytes
        }),
        env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
      );
      expect(put.status).toBe(200);
      const putBody = (await put.json()) as { ok: boolean; logoVersion: string };
      expect(putBody.ok).toBe(true);
      expect(putBody.logoVersion).toBeTruthy();
      expect(archive.putCalls.at(-1)?.key).toBe("branding/logo");
      expect(storedRows(db, "audit_logs").at(-1)).toMatchObject({ action: "BRANDING_LOGO_UPDATED" });

      const publicBranding = await worker.fetch(
        new Request("https://example.org/api/branding"),
        env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
      );
      await expect(publicBranding.json()).resolves.toMatchObject({ logoVersion: putBody.logoVersion });

      const logo = await worker.fetch(
        new Request("https://example.org/api/branding/logo"),
        env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
      );
      expect(logo.status).toBe(200);
      expect(logo.headers.get("Content-Type")).toBe(contentType);
      expect(logo.headers.get("Cache-Control")).toBe("public, max-age=300");
      expect(logo.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(logo.headers.get("Content-Security-Policy")).toBe("script-src 'none'; default-src 'none'; style-src 'unsafe-inline'");
      await expect(logo.arrayBuffer()).resolves.toEqual(bytes.buffer);
    });
  }

  it("stores and serves the donor logo separately from the admin/email logo", async () => {
    const db = ownerDb();
    const archive = new FakeArchiveBucket();
    const adminBytes = new Uint8Array([1, 2, 3]);
    const donorBytes = new Uint8Array([7, 8, 9]);

    const adminPut = await worker.fetch(
      new Request("https://example.org/api/settings/branding/logo", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "image/png" },
        body: adminBytes
      }),
      env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
    );
    const adminBody = (await adminPut.json()) as { logoVersion: string };

    const donorPut = await worker.fetch(
      new Request("https://example.org/api/settings/branding/donor-logo", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "image/png" },
        body: donorBytes
      }),
      env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
    );
    expect(donorPut.status).toBe(200);
    const donorBody = (await donorPut.json()) as { ok: boolean; donorLogoVersion: string };
    expect(donorBody.ok).toBe(true);
    expect(donorBody.donorLogoVersion).toBeTruthy();
    expect(archive.putCalls.map((call) => call.key)).toContain("branding/logo");
    expect(archive.putCalls.map((call) => call.key)).toContain("branding/donor-logo");
    expect(storedRows(db, "audit_logs").at(-1)).toMatchObject({ action: "BRANDING_DONOR_LOGO_UPDATED" });

    const publicBranding = await worker.fetch(
      new Request("https://example.org/api/branding"),
      env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
    );
    await expect(publicBranding.json()).resolves.toMatchObject({
      logoVersion: adminBody.logoVersion,
      donorLogoVersion: donorBody.donorLogoVersion
    });

    const donorLogo = await worker.fetch(
      new Request("https://example.org/api/branding/donor-logo"),
      env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
    );
    expect(donorLogo.status).toBe(200);
    expect(donorLogo.headers.get("Content-Type")).toBe("image/png");
    await expect(donorLogo.arrayBuffer()).resolves.toEqual(donorBytes.buffer);

    const adminLogo = await worker.fetch(
      new Request("https://example.org/api/branding/logo"),
      env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
    );
    await expect(adminLogo.arrayBuffer()).resolves.toEqual(adminBytes.buffer);
  });

  it("rejects a logo upload with an unsupported content type", async () => {
    const db = ownerDb();
    const archive = new FakeArchiveBucket();
    const response = await worker.fetch(
      new Request("https://example.org/api/settings/branding/logo", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "image/gif" },
        body: new Uint8Array([1, 2, 3])
      }),
      env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_branding_logo" });
    expect(archive.putCalls).toHaveLength(0);
    expect(storedRows(db, "audit_logs")).toHaveLength(0);
  });

  it("rejects a logo upload larger than 512 KB", async () => {
    const db = ownerDb();
    const archive = new FakeArchiveBucket();
    const bytes = new Uint8Array(512 * 1024 + 1);
    const response = await worker.fetch(
      new Request("https://example.org/api/settings/branding/logo", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "image/png" },
        body: bytes
      }),
      env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
    );
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ error: "request_body_too_large" });
    expect(archive.putCalls).toHaveLength(0);
  });

  it("returns 404 for the logo stream when none is stored", async () => {
    const db = migratedDatabase();
    const response = await worker.fetch(new Request("https://example.org/api/branding/logo"), env(sqliteD1(db)));
    expect(response.status).toBe(404);
  });

  it("removes a stored logo and records an audit", async () => {
    const db = ownerDb();
    const archive = new FakeArchiveBucket();
    await worker.fetch(
      new Request("https://example.org/api/settings/branding/logo", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "image/png" },
        body: new Uint8Array([9, 9, 9])
      }),
      env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
    );

    const remove = await worker.fetch(
      new Request("https://example.org/api/settings/branding/logo", {
        method: "DELETE",
        headers: { Authorization: "Bearer test-token" }
      }),
      env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
    );
    expect(remove.status).toBe(200);
    await expect(remove.json()).resolves.toMatchObject({ ok: true });
    expect(archive.deleteCalls).toContain("branding/logo");
    expect(storedRows(db, "audit_logs").at(-1)).toMatchObject({ action: "BRANDING_LOGO_REMOVED" });

    const publicBranding = await worker.fetch(
      new Request("https://example.org/api/branding"),
      env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
    );
    await expect(publicBranding.json()).resolves.toMatchObject({ logoVersion: null });
  });

  it("removes a stored donor logo without removing the admin/email logo", async () => {
    const db = ownerDb();
    const archive = new FakeArchiveBucket();
    await worker.fetch(
      new Request("https://example.org/api/settings/branding/logo", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "image/png" },
        body: new Uint8Array([1, 1, 1])
      }),
      env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
    );
    const donorPut = await worker.fetch(
      new Request("https://example.org/api/settings/branding/donor-logo", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "image/png" },
        body: new Uint8Array([2, 2, 2])
      }),
      env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
    );
    const donorBody = (await donorPut.json()) as { donorLogoVersion: string };

    const remove = await worker.fetch(
      new Request("https://example.org/api/settings/branding/donor-logo", {
        method: "DELETE",
        headers: { Authorization: "Bearer test-token" }
      }),
      env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
    );
    expect(remove.status).toBe(200);
    await expect(remove.json()).resolves.toMatchObject({ ok: true, donorLogoVersion: null });
    expect(donorBody.donorLogoVersion).toBeTruthy();
    expect(archive.deleteCalls).toContain("branding/donor-logo");
    expect(archive.deleteCalls).not.toContain("branding/logo");
    expect(storedRows(db, "audit_logs").at(-1)).toMatchObject({ action: "BRANDING_DONOR_LOGO_REMOVED" });

    const publicBranding = await worker.fetch(
      new Request("https://example.org/api/branding"),
      env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
    );
    await expect(publicBranding.json()).resolves.toMatchObject({ logoVersion: expect.any(String), donorLogoVersion: null });
  });

  it("forbids a non-owner from uploading a logo", async () => {
    const db = authed("ADMIN");
    const archive = new FakeArchiveBucket();
    const response = await worker.fetch(
      new Request("https://example.org/api/settings/branding/logo", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "image/png" },
        body: new Uint8Array([1, 2, 3])
      }),
      env(sqliteD1(db), { ARCHIVE: archive as unknown as R2Bucket })
    );
    expect(response.status).toBe(403);
    expect(archive.putCalls).toHaveLength(0);
  });
});

const ANALYTICS_MAX_BYTES = 8 * 1024 * 1024;
// The tests that fill the 10,000-row budget make the Worker read 323 pages. They take under
// 2 seconds in CI and up to 7 on an overloaded machine, over the default limit of 5.
const ROW_BUDGET_TIMEOUT_MS = 10_000;
const ANALYTICS_CAPACITY_RESPONSE = {
  error: "analytics_range_too_large",
  message: "El rango solicitado contiene demasiados datos. Reduzca las fechas."
};

describe("analytics endpoint", () => {
  it("requires a session (401 without a token)", async () => {
    const db = migratedDatabase();
    const response = await worker.fetch(new Request("https://example.org/api/analytics"), env(sqliteD1(db)));
    expect(response.status).toBe(401);
  });

  it("rejects a malformed date range", async () => {
    const db = migratedDatabase();
    openSession(db, "VIEWER");
    const response = await worker.fetch(
      new Request("https://example.org/api/analytics?from=2026-13-40&to=2026-01-01", { headers: { Authorization: "Bearer test-token" } }),
      env(sqliteD1(db))
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_analytics_range" });
  });

  it("rejects analytics ranges wider than one year", async () => {
    const db = migratedDatabase();
    openSession(db, "VIEWER");
    const response = await worker.fetch(
      new Request("https://example.org/api/analytics?from=1900-01-01&to=9998-12-31", { headers: { Authorization: "Bearer test-token" } }),
      env(sqliteD1(db))
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_analytics_range" });
  });

  it("charts hand-issued CDEs alongside the Wompi lane", async () => {
    const db = migratedDatabase();
    openSession(db, "VIEWER");
    // Wompi-lane accepted doc (environment 00).
    insertDocument(db, testDocument({
      id: "doc_wompi",
      wompi_event_id: "wompi_lane",
      environment: "00",
      status: "ACCEPTED",
      donor_email: "lane@example.org",
      donor_name: "Lane Donor",
      amount_cents: 5000,
      issued_at: "2026-06-10T18:00:00.000Z",
      accepted_at: "2026-06-10T18:00:20.000Z"
    }));
    // Hand-issued CDE (no wompi_event_id, no intent): counted, with no gift type or address.
    insertDocument(db, numberedDocument(10, {
      id: "doc_manual",
      wompi_event_id: null,
      environment: "00",
      status: "ACCEPTED",
      donor_email: "manual@example.org",
      amount_cents: 999999,
      issued_at: "2026-06-11T18:00:00.000Z"
    }));
    insertRow(db, "donation_intents", makeIntent({
      id: "di_lane",
      status: "COMPLETED",
      document_id: "doc_wompi",
      donor_document: "DUI-1",
      gift_type: "DIEZMO",
      direccion_departamento: "06",
      direccion_municipio: "23",
      donor_pais: null,
      created_at: "2026-06-10T17:50:00.000Z",
      paid_at: "2026-06-10T17:55:00.000Z"
    }));
    insertRow(db, "email_deliveries", { id: "em_1", to_email: "lane@example.org", document_id: "doc_wompi", status: "SENT", created_at: "2026-06-10T18:01:00.000Z" });
    insertRow(db, "email_deliveries", { id: "em_2", to_email: "manual@example.org", document_id: "doc_manual", status: "SENT", created_at: "2026-06-11T18:01:00.000Z" });

    const response = await worker.fetch(
      new Request("https://example.org/api/analytics?from=2026-06-01&to=2026-06-30&environment=00", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(sqliteD1(db))
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { analytics: Record<string, any> };
    const analytics = body.analytics;
    expect(analytics.environment).toBe("00");
    expect(analytics.hasData).toBe(true);
    // Both lanes count toward the month.
    const june = analytics.giving.monthly.find((point: any) => point.key === "2026-06");
    expect(june).toMatchObject({ totalCents: 1004999, count: 2 });
    // The gift split routes the Wompi gift to Diezmo via its intent; the hand-issued CDE has no type.
    expect(analytics.giving.giftSplit.find((point: any) => point.key === "2026-06")).toMatchObject({ diezmoCents: 5000, otherCents: 999999 });
    // Geography buckets only the gift with a donor address, under department 06.
    expect(analytics.geography.departments.find((row: any) => row.code === "06")?.count).toBe(1);
    // ...and under its CAT-013 municipio, labeled in the department's casing.
    expect(analytics.geography.municipalities).toEqual([
      { code: "06-23", label: "San Salvador Centro", count: 1, totalCents: 5000 }
    ]);
    // The funnel stays the online wizard's; email covers every CDE.
    expect(analytics.funnel).toMatchObject({ created: 1, datos: 1, paid: 1, completed: 1 });
    expect(analytics.email.weekly.reduce((sum: number, point: any) => sum + point.sent, 0)).toBe(2);
    // Top donors never leak numero de control.
    expect(JSON.stringify(analytics.giving.topDonors)).not.toContain("numero_control");
  });

  it("totals every channel for the period, the period before and the same period last year", async () => {
    const db = migratedDatabase();
    openSession(db, "VIEWER");
    let sequence = 0;
    const accepted = (id: string, wompiEventId: string | null, amountCents: number, issuedAt: string, overrides: Record<string, unknown> = {}) =>
      numberedDocument(++sequence, { id, wompi_event_id: wompiEventId, environment: "00", status: "ACCEPTED", amount_cents: amountCents, issued_at: issuedAt, ...overrides });
    insertDocument(db, accepted("doc_online", "wompi_lane", 5000, "2026-06-10T18:00:00.000Z"));
    insertDocument(db, accepted("doc_manual", null, 20000, "2026-06-11T18:00:00.000Z"));
    insertDocument(db, accepted("doc_manual_rejected", null, 7000, "2026-06-12T18:00:00.000Z", { status: "REJECTED" }));
    insertDocument(db, accepted("doc_manual_invalidated", null, 9000, "2026-06-13T18:00:00.000Z", { status: "INVALIDATED" }));
    // An invalidation or a retry is deciding on this one, so it is not a gift to count yet.
    insertDocument(db, accepted("doc_under_operation", "wompi_operation", 8000, "2026-06-13T19:00:00.000Z", { fiscal_operation_claim_id: "claim_operation" }));
    insertDocument(db, accepted("doc_other_environment", null, 40000, "2026-06-14T18:00:00.000Z", { environment: "01" }));
    insertDocument(db, accepted("doc_previous_month", "wompi_may", 3000, "2026-05-20T18:00:00.000Z"));
    insertDocument(db, accepted("doc_last_year", null, 1000, "2025-06-20T18:00:00.000Z"));
    insertRow(db, "stripe_gifts", { id: "gift_partial", source_type: "PAYMENT_INTENT", source_id: "pi_gift_partial", frequency: "ONCE", amount_cents: 10000, refunded_amount_cents: 2500, status: "PARTIALLY_REFUNDED", settled_at: "2026-06-12T15:00:00.000Z", gift_type: "TITHE" });
    insertRow(db, "stripe_gifts", { id: "gift_refunded", source_type: "PAYMENT_INTENT", source_id: "pi_gift_refunded", frequency: "ONCE", amount_cents: 6000, refunded_amount_cents: 6000, status: "REFUNDED", settled_at: "2026-06-12T16:00:00.000Z", gift_type: "TITHE" });
    const summaryFor = async (environment: "00" | "01") => {
      const response = await worker.fetch(
        new Request(`https://example.org/api/analytics?from=2026-06-01&to=2026-06-30&environment=${environment}`, {
          headers: { Authorization: "Bearer test-token" }
        }),
        env(sqliteD1(db))
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { analytics: { summary: Record<string, any>; hasData: boolean; giving: Record<string, any> } }).analytics;
    };

    const active = await summaryFor("00");
    // The charts count what the headline counts: the monthly bars add up to the total.
    expect(active.giving.monthly).toEqual([{ key: "2026-06", totalCents: 32500, count: 3, averageCents: 10833 }]);
    expect(active.summary).toEqual({
      channels: [
        { channel: "ONLINE", totalCents: 5000, count: 1 },
        { channel: "STRIPE", totalCents: 7500, count: 1 },
        { channel: "MANUAL", totalCents: 20000, count: 1 }
      ],
      totalCents: 32500,
      count: 3,
      previous: { range: { from: "2026-05-01", to: "2026-05-31" }, totalCents: 3000, count: 1 },
      lastYear: { range: { from: "2025-06-01", to: "2025-06-30" }, totalCents: 1000, count: 1 }
    });

    // Stripe gifts belong to the deployment's own environment, never to the other one.
    const other = await summaryFor("01");
    expect(other.summary.channels).toEqual([
      { channel: "ONLINE", totalCents: 0, count: 0 },
      { channel: "STRIPE", totalCents: 0, count: 0 },
      { channel: "MANUAL", totalCents: 40000, count: 1 }
    ]);
    expect(other.hasData).toBe(true);
  });

  it.each([
    ["VIEWER", false],
    ["OPERATOR", false],
    ["ADMIN", true],
    ["OWNER", true]
  ] as const)("shows donor names in analytics to %s: %s", async (role, visible) => {
    const db = migratedDatabase();
    openSession(db, role, { id: "user_role", email: "panel@example.org", name: "Panel" });
    insertDocument(db, testDocument({
      id: "doc_wompi",
      wompi_event_id: "wompi_lane",
      environment: "00",
      status: "ACCEPTED",
      donor_email: "lane@example.org",
      donor_name: "Lane Donor",
      amount_cents: 5000,
      issued_at: "2026-06-10T18:00:00.000Z",
      accepted_at: "2026-06-10T18:00:20.000Z"
    }));
    const response = await worker.fetch(
      new Request("https://example.org/api/analytics?from=2026-06-01&to=2026-06-30&environment=00", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(sqliteD1(db))
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect((JSON.parse(text) as { analytics: { donorDetail: boolean } }).analytics.donorDetail).toBe(visible);
    expect(text.includes("lane@example.org")).toBe(visible);
    expect(text.includes("Lane Donor")).toBe(visible);
  });

  it("returns 422 before materializing more than ten thousand analytics rows", async () => {
    const db = migratedDatabase();
    const d1 = new SqliteD1(db);
    openSession(db, "VIEWER");
    insertAcceptedDocuments(db, 10_001);

    const response = await worker.fetch(
      new Request(
        "https://example.org/api/analytics?from=2026-06-01&to=2026-06-30&environment=00",
        { headers: { Authorization: "Bearer test-token" } }
      ),
      env(d1.database)
    );

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual(ANALYTICS_CAPACITY_RESPONSE);
    expect(
      d1.statements.some(({ sql }) => sql.includes("FROM donation_intents i"))
    ).toBe(false);
    expect(
      d1.statements.some(({ sql }) => sql.includes("FROM email_deliveries e"))
    ).toBe(false);
  }, ROW_BUDGET_TIMEOUT_MS);

  it("returns 422 when serialized analytics rows exceed eight MiB", async () => {
    const db = migratedDatabase();
    openSession(db, "VIEWER");
    insertDocument(db, testDocument({
      id: "doc_byte_budget",
      wompi_event_id: "wompi_byte_budget",
      environment: "00",
      donor_name: "🧪".repeat(2_100_000),
      issued_at: "2026-06-10T18:00:00.000Z"
    }));

    const response = await worker.fetch(
      new Request(
        "https://example.org/api/analytics?from=2026-06-01&to=2026-06-30&environment=00",
        { headers: { Authorization: "Bearer test-token" } }
      ),
      env(sqliteD1(db))
    );
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual(ANALYTICS_CAPACITY_RESPONSE);
  });

  it("shares remaining row capacity across document and intent readers", async () => {
    const db = migratedDatabase();
    const d1 = new SqliteD1(db);
    openSession(db, "VIEWER");
    insertAcceptedDocuments(db, 9_999);
    insertRow(db, "donation_intents", testAnalyticsIntent({ id: "di_shared_budget_1" }));
    insertRow(db, "donation_intents", testAnalyticsIntent({ id: "di_shared_budget_2" }));

    const response = await worker.fetch(
      new Request(
        "https://example.org/api/analytics?from=2026-06-01&to=2026-06-30&environment=00",
        { headers: { Authorization: "Bearer test-token" } }
      ),
      env(d1.database)
    );

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual(ANALYTICS_CAPACITY_RESPONSE);
    expect(
      d1.statements.find(({ sql }) => sql.includes("FROM donation_intents i"))?.args.at(-1)
    ).toBe(2);
    expect(
      d1.statements.some(({ sql }) => sql.includes("FROM email_deliveries e"))
    ).toBe(false);
  }, ROW_BUDGET_TIMEOUT_MS);

  it("accepts exactly ten thousand analytics rows", async () => {
    const db = migratedDatabase();
    const d1 = new SqliteD1(db);
    openSession(db, "VIEWER");
    insertAcceptedDocuments(db, 10_000);

    const response = await worker.fetch(
      new Request(
        "https://example.org/api/analytics?from=2026-06-01&to=2026-06-30&environment=00",
        { headers: { Authorization: "Bearer test-token" } }
      ),
      env(d1.database)
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { analytics: { giving: { monthly: Array<{ count: number }> } } };
    expect(body.analytics.giving.monthly[0]?.count).toBe(10_000);
    expect(
      d1.statements.find(({ sql }) => sql.includes("FROM donation_intents i"))?.args.at(-1)
    ).toBe(1);
  }, ROW_BUDGET_TIMEOUT_MS);

  it("bounds document query pages for realistically amended donor emails", async () => {
    const db = migratedDatabase();
    const d1 = new SqliteD1(db);
    openSession(db, "VIEWER");
    const amendedEmail = `${"a".repeat(262_000)}@x.co`;
    expect(
      utf8Bytes(JSON.stringify({ email: amendedEmail })).byteLength
    ).toBeLessThanOrEqual(256 * 1024);
    for (let index = 0; index < 32; index += 1) {
      insertDocument(db, numberedDocument(index, {
        id: `doc_amended_email_${String(index).padStart(2, "0")}`,
        environment: "00",
        donor_email: amendedEmail,
        issued_at: "2026-06-10T18:00:00.000Z"
      }));
    }
    const serializedRowBytes = await analyticsRowBytes(db, "documents");
    expect(serializedRowBytes * 31).toBeLessThan(ANALYTICS_MAX_BYTES);
    expect(serializedRowBytes * 32).toBeGreaterThan(ANALYTICS_MAX_BYTES);

    const response = await worker.fetch(
      new Request(
        "https://example.org/api/analytics?from=2026-06-01&to=2026-06-30&environment=00",
        { headers: { Authorization: "Bearer test-token" } }
      ),
      env(d1.database)
    );

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual(ANALYTICS_CAPACITY_RESPONSE);
    const documentQueryLimits = d1.statements
      .filter(({ sql }) => sql.includes("SELECT d.id, d.wompi_event_id"))
      .map(({ args }) => Number(args.at(-1)));
    expect(documentQueryLimits[0]).toBe(31);
    expect(documentQueryLimits.every((limit) => limit <= 31)).toBe(true);
    expect(
      d1.statements.some(({ sql }) => sql.includes("FROM donation_intents i"))
    ).toBe(false);
  });

  it("shares serialized UTF-8 capacity across document and intent readers", async () => {
    const db = migratedDatabase();
    const d1 = new SqliteD1(db);
    openSession(db, "VIEWER");
    const document = testDocument({
      id: "doc_combined_bytes",
      wompi_event_id: "wompi_combined_bytes",
      environment: "00",
      donor_name: "🧪".repeat(1_050_000),
      issued_at: "2026-06-10T18:00:00.000Z"
    });
    const intent = testAnalyticsIntent({
      id: "di_combined_bytes",
      donor_document: "🧪".repeat(1_050_000)
    });
    insertDocument(db, document);
    insertRow(db, "donation_intents", intent);

    const documentBytes = await analyticsRowBytes(db, "documents");
    const intentBytes = await analyticsRowBytes(db, "intents");
    expect(documentBytes).toBeLessThan(ANALYTICS_MAX_BYTES);
    expect(intentBytes).toBeLessThan(ANALYTICS_MAX_BYTES);
    expect(documentBytes + intentBytes).toBeGreaterThan(ANALYTICS_MAX_BYTES);

    const response = await worker.fetch(
      new Request(
        "https://example.org/api/analytics?from=2026-06-01&to=2026-06-30&environment=00",
        { headers: { Authorization: "Bearer test-token" } }
      ),
      env(d1.database)
    );

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual(ANALYTICS_CAPACITY_RESPONSE);
    expect(
      d1.statements.some(({ sql }) => sql.includes("FROM donation_intents i"))
    ).toBe(true);
    expect(
      d1.statements.some(({ sql }) => sql.includes("FROM email_deliveries e"))
    ).toBe(false);
  });

  it("accepts exactly eight MiB of serialized analytics rows", async () => {
    const db = migratedDatabase();
    openSession(db, "VIEWER");
    await insertIntentWithAnalyticsBytes(db, ANALYTICS_MAX_BYTES);
    expect(await analyticsRowBytes(db, "intents")).toBe(ANALYTICS_MAX_BYTES);

    const response = await worker.fetch(
      new Request(
        "https://example.org/api/analytics?from=2026-06-01&to=2026-06-30&environment=00",
        { headers: { Authorization: "Bearer test-token" } }
      ),
      env(sqliteD1(db))
    );

    expect(response.status).toBe(200);
  });

  it("rejects one byte beyond eight MiB with the exact capacity response", async () => {
    const db = migratedDatabase();
    openSession(db, "VIEWER");
    await insertIntentWithAnalyticsBytes(db, ANALYTICS_MAX_BYTES + 1);
    expect(await analyticsRowBytes(db, "intents")).toBe(ANALYTICS_MAX_BYTES + 1);

    const response = await worker.fetch(
      new Request(
        "https://example.org/api/analytics?from=2026-06-01&to=2026-06-30&environment=00",
        { headers: { Authorization: "Bearer test-token" } }
      ),
      env(sqliteD1(db))
    );

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual(ANALYTICS_CAPACITY_RESPONSE);
  });

  it("scopes every metric to the requested ambiente", async () => {
    const db = migratedDatabase();
    openSession(db, "VIEWER");
    insertDocument(db, testDocument({ id: "doc_00", wompi_event_id: "w00", environment: "00", amount_cents: 1000, issued_at: "2026-06-10T18:00:00.000Z" }));
    insertDocument(db, numberedDocument(1, { id: "doc_01", wompi_event_id: "w01", environment: "01", amount_cents: 8000, issued_at: "2026-06-10T18:00:00.000Z" }));
    const response = await worker.fetch(
      new Request("https://example.org/api/analytics?from=2026-06-01&to=2026-06-30&environment=01", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(sqliteD1(db))
    );
    const body = (await response.json()) as { analytics: Record<string, any> };
    const june = body.analytics.giving.monthly.find((point: any) => point.key === "2026-06");
    // Only the 01 doc is counted; the 00 doc is invisible in this ambiente.
    expect(june).toMatchObject({ totalCents: 8000, count: 1 });
  });
});

function testAnalyticsIntent(
  overrides: Parameters<typeof makeIntent>[0] = {}
): ReturnType<typeof makeIntent> {
  return makeIntent({
    id: "di_analytics",
    status: "COMPLETED",
    donor_document: "10000000-1",
    gift_type: "DIEZMO",
    created_at: "2026-06-10T17:50:00.000Z",
    paid_at: "2026-06-10T17:55:00.000Z",
    ...overrides
  });
}

/** What the first analytics row of that reader counts against the byte budget. */
async function analyticsRowBytes(db: DatabaseSync, reader: "documents" | "intents"): Promise<number> {
  const repo = new Repository(sqliteD1(db));
  const june = { startIso: "2026-06-01T06:00:00.000Z", endIso: "2026-07-01T06:00:00.000Z" };
  const [row] = reader === "documents"
    ? await repo.listDocumentsForAnalytics(june, "00", null, 1)
    : await repo.listDonationIntentsForAnalytics(june, "00", null, 1);
  return utf8Bytes(JSON.stringify(row)).byteLength + 1;
}

async function insertIntentWithAnalyticsBytes(db: DatabaseSync, bytes: number): Promise<void> {
  insertRow(db, "donation_intents", testAnalyticsIntent({ id: "di_exact_byte_budget", donor_document: "" }));
  const missing = bytes - (await analyticsRowBytes(db, "intents"));
  updateRow(db, "donation_intents", "di_exact_byte_budget", { donor_document: "a".repeat(missing) });
}

/** One transaction, and no Wompi events, so that ten thousand rows go in quickly. */
function insertAcceptedDocuments(db: DatabaseSync, count: number): void {
  db.exec("BEGIN");
  for (let index = 0; index < count; index += 1) {
    insertDocument(db, numberedDocument(index, {
      id: `doc_budget_${String(index).padStart(5, "0")}`,
      wompi_event_id: null,
      environment: "00",
      issued_at: "2026-06-10T18:00:00.000Z"
    }));
  }
  db.exec("COMMIT");
}
