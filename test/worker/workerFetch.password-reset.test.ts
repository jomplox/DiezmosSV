import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import { AuthService } from "../../src/worker/services/auth";
import { Repository } from "../../src/worker/storage/repository";
import { utf8Bytes } from "../../src/worker/utils/encoding";
import { env } from "./support/env";
import { migratedDatabase } from "./support/migratedDatabase";
import { insertRow, storedRow, storedRows, updateRow } from "./support/rows";
import { meeting, SqliteD1, sqliteD1 } from "./support/sqliteD1";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";
import { sha256Hex } from "./support/workerFetchHelpers";
import { fetchAndWaitUntil } from "./support/workerFetchRequests";
import { seededUserLifecycleDb } from "./support/userFixtures";

installWorkerFetchGlobals();

describe("password reset", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-07-04T12:00:00.000Z") });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function databaseWithKnownUser(): DatabaseSync {
    const db = migratedDatabase();
    updateRow(db, "users", "user_operator", { password_hash: "old-hash", password_salt: "old-salt" });
    return db;
  }

  it("emails a reset link and stores only a hashed token for a known user", async () => {
    const db = databaseWithKnownUser();
    const sentMessages: Array<{ to: string; subject: string; text: string }> = [];

    const response = await fetchAndWaitUntil(
      new Request("https://example.org/api/auth/password-reset/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "operator@example.org" })
      }),
      env(sqliteD1(db), {
        MOCK_EXTERNAL_SERVICES: "false",
        EMAIL_FROM: "legacy-contact-6@example.com",
        EMAIL: {
          send: async (message: unknown) => {
            sentMessages.push(message as { to: string; subject: string; text: string });
            return { messageId: "cf-email-reset" };
          }
        } as SendEmail
      })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true });
    expect(storedRows(db, "password_reset_tokens")).toHaveLength(1);
    expect(sentMessages).toHaveLength(1);
    const link = /https:\/\/example\.org\/admin#reset=([A-Za-z0-9_-]+)/.exec(sentMessages[0].text);
    expect(link).toBeTruthy();
    expect((sentMessages[0] as { html?: string }).html).toContain(`href="https://example.org/admin#reset=${link![1]}"`);
    expect(String(storedRows(db, "password_reset_tokens")[0].token_hash)).toBe(await sha256Hex(utf8Bytes(link![1])));
    expect(String(storedRows(db, "password_reset_tokens")[0].token_hash)).not.toBe(link![1]);
    expect(storedRows(db, "audit_logs")).toContainEqual(expect.objectContaining({
      action: "PASSWORD_RESET_REQUESTED",
      entity_id: "user_operator",
      rate_limit_claim_id: storedRows(db, "security_rate_limit_claims")[0].id
    }));
  });

  it("builds the reset link from APP_ORIGIN even when the request carries a different origin", async () => {
    const db = databaseWithKnownUser();
    const sentMessages: Array<{ text: string; html?: string }> = [];

    // Host-header poisoning: the request arrives via an attacker-controlled origin,
    // but the emailed reset link must use the canonical APP_ORIGIN so the token
    // cannot be captured by pointing the link at an attacker host.
    const response = await fetchAndWaitUntil(
      new Request("https://attacker.example/api/auth/password-reset/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "operator@example.org" })
      }),
      env(sqliteD1(db), {
        APP_ORIGIN: "https://app.example.org",
        MOCK_EXTERNAL_SERVICES: "false",
        EMAIL_FROM: "legacy-contact-6@example.com",
        EMAIL: {
          send: async (message: unknown) => {
            sentMessages.push(message as { text: string; html?: string });
            return { messageId: "cf-email-reset" };
          }
        } as SendEmail
      })
    );

    expect(response.status).toBe(200);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].text).toContain("https://app.example.org/admin#reset=");
    expect(sentMessages[0].text).not.toContain("https://attacker.example/admin#reset=");
    expect(sentMessages[0].html).toContain('href="https://app.example.org/admin#reset=');
  });

  it("returns ok without creating tokens or sending email for unknown accounts", async () => {
    const db = migratedDatabase();
    const sentMessages: unknown[] = [];

    const response = await fetchAndWaitUntil(
      new Request("https://example.org/api/auth/password-reset/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "nadie@example.org" })
      }),
      env(sqliteD1(db), {
        MOCK_EXTERNAL_SERVICES: "false",
        EMAIL: {
          send: async (message: unknown) => {
            sentMessages.push(message);
            return { messageId: "cf-email-reset" };
          }
        } as SendEmail
      })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true });
    expect(storedRows(db, "password_reset_tokens")).toHaveLength(0);
    expect(sentMessages).toHaveLength(0);
  });

  it("atomically admits only three overlapping reset requests for one account", async () => {
    const db = databaseWithKnownUser();
    const sentMessages: unknown[] = [];
    const runtime = env(sqliteD1(db), {
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "legacy-contact-6@example.com",
      EMAIL: {
        send: async (message: unknown) => {
          sentMessages.push(message);
          return { messageId: `reset-${sentMessages.length}` };
        }
      } as SendEmail
    });
    const request = () =>
      fetchAndWaitUntil(
        new Request("https://example.org/api/auth/password-reset/request", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "operator@example.org" })
        }),
        runtime
      );

    const responses = await Promise.all(Array.from({ length: 20 }, request));

    expect(responses.every((response) => response.status === 200)).toBe(true);
    expect(sentMessages).toHaveLength(3);
    expect(storedRows(db, "password_reset_tokens")).toHaveLength(3);
    expect(storedRows(db, "password_reset_tokens").filter((token) => !token.used_at)).toHaveLength(1);
    expect(storedRows(db, "security_rate_limit_claims").filter((claim) => claim.scope === "password_reset")).toHaveLength(3);
    expect(storedRows(db, "security_rate_limit_claims")[0].key_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(storedRows(db, "security_rate_limit_claims")[0].key_hash).not.toContain("user_operator");
  });

  it("counts a pre-migration account audit against the account-wide reset budget", async () => {
    const db = databaseWithKnownUser();
    insertRow(db, "audit_logs", {
      id: "legacy_reset_audit",
      actor_type: "SYSTEM",
      entity_type: "user",
      summary: "Password reset requested",
      action: "PASSWORD_RESET_REQUESTED",
      entity_id: "user_operator",
      created_at: "2026-07-04T11:55:00.000Z"
    });
    const sentMessages: unknown[] = [];
    const runtime = env(sqliteD1(db), {
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "legacy-contact-6@example.com",
      EMAIL: {
        send: async (message: unknown) => {
          sentMessages.push(message);
          return { messageId: `reset-${sentMessages.length}` };
        }
      } as SendEmail
    });
    const request = () =>
      fetchAndWaitUntil(
        new Request("https://example.org/api/auth/password-reset/request", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "operator@example.org" })
        }),
        runtime
      );

    const responses = await Promise.all(Array.from({ length: 20 }, request));

    expect(responses.every((response) => response.status === 200)).toBe(true);
    expect(sentMessages).toHaveLength(2);
    expect(storedRows(db, "security_rate_limit_claims").filter((claim) => claim.scope === "password_reset")).toHaveLength(2);
  });

  it("does not let rotating sources multiply one account's reset budget", async () => {
    const db = databaseWithKnownUser();
    const sentMessages: unknown[] = [];
    const runtime = env(sqliteD1(db), {
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "legacy-contact-6@example.com",
      EMAIL: {
        send: async (message: unknown) => {
          sentMessages.push(message);
          return { messageId: `reset-${sentMessages.length}` };
        }
      } as SendEmail
    });
    const request = (callerIp: string) =>
      fetchAndWaitUntil(
        new Request("https://example.org/api/auth/password-reset/request", {
          method: "POST",
          headers: { "Content-Type": "application/json", "cf-connecting-ip": callerIp },
          body: JSON.stringify({ email: "operator@example.org" })
        }),
        runtime
      );

    const responses = await Promise.all(
      Array.from({ length: 12 }, (_, index) => request(`198.51.100.${index + 1}`))
    );

    expect(responses.every((response) => response.status === 200)).toBe(true);
    expect(sentMessages).toHaveLength(3);
    expect(storedRows(db, "password_reset_tokens").filter((token) => !token.used_at)).toHaveLength(1);
    const claims = storedRows(db, "security_rate_limit_claims").filter((claim) => claim.scope === "password_reset");
    expect(claims).toHaveLength(3);
    expect(new Set(claims.map((claim) => claim.key_hash)).size).toBe(3);
    expect(new Set(claims.map((claim) => claim.subject_key_hash)).size).toBe(1);
    expect(claims[0].subject_key_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(claims[0].subject_key_hash).not.toContain("user_operator");
  });

  it("consumes reset quota and invalidates each exact token when delivery fails", async () => {
    const db = databaseWithKnownUser();
    const send = vi.fn().mockRejectedValue(new Error("provider unavailable"));
    const runtime = env(sqliteD1(db), {
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "legacy-contact-6@example.com",
      EMAIL: { send } as unknown as SendEmail
    });
    const request = () =>
      fetchAndWaitUntil(
        new Request("https://example.org/api/auth/password-reset/request", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "operator@example.org" })
        }),
        runtime
      );

    const responses = await Promise.all(Array.from({ length: 20 }, request));

    expect(responses.every((response) => response.status === 200)).toBe(true);
    expect(send).toHaveBeenCalledTimes(3);
    expect(storedRows(db, "security_rate_limit_claims").filter((claim) => claim.scope === "password_reset")).toHaveLength(3);
    expect(storedRows(db, "password_reset_tokens")).toHaveLength(3);
    expect(storedRows(db, "password_reset_tokens").every((token) => Boolean(token.used_at))).toBe(true);
  });

  it("supersedes earlier unused reset tokens when a new one is issued", async () => {
    const db = databaseWithKnownUser();
    const runtime = env(sqliteD1(db));
    const auth = new AuthService(runtime);

    const first = await auth.createPasswordResetToken("operator@example.org");
    const second = await auth.createPasswordResetToken("operator@example.org");

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(storedRows(db, "password_reset_tokens")).toHaveLength(2);
    expect(storedRows(db, "password_reset_tokens")[0].used_at).not.toBeNull();
    expect(storedRows(db, "password_reset_tokens")[1].used_at).toBeNull();
  });

  it.each(["email-change", "disable-reenable"] as const)(
    "does not mint a reset token when %s wins after the account lookup",
    async (mutation) => {
      const db = databaseWithKnownUser();
      const d1 = new SqliteD1(db);
      const runtime = env(d1.database);
      d1.pauseBefore("INSERT INTO password_reset_tokens", async () => {
        const repository = new Repository(runtime.DB);
        if (mutation === "email-change") {
          await repository.updateUser("user_operator", { email: "changed@example.org" });
        } else {
          await repository.updateUser("user_operator", { disabled: true });
          await repository.updateUser("user_operator", { disabled: false });
        }
      });

      const result = await new AuthService(runtime).createPasswordResetToken("operator@example.org");

      expect(result).toBeNull();
      expect(storedRows(db, "password_reset_tokens")).toHaveLength(0);
      expect(storedRow(db, "users", "user_operator").auth_generation).toBe(mutation === "email-change" ? 1 : 2);
    }
  );

  it.each(["self-reset", "admin-reset"] as const)(
    "does not mint a reset token when a concurrent %s changes the password",
    async (mutation) => {
      const db = databaseWithKnownUser();
      const d1 = new SqliteD1(db);
      const runtime = env(d1.database);
      const existingTokenHash = await sha256Hex(utf8Bytes("existing-reset-token"));
      insertRow(db, "password_reset_tokens", {
        id: "reset_existing",
        user_id: "user_operator",
        token_hash: existingTokenHash,
        expires_at: "2099-07-04T23:00:00.000Z"
      });
      d1.pauseBefore("INSERT INTO password_reset_tokens", async () => {
        const repository = new Repository(runtime.DB);
        if (mutation === "self-reset") {
          await repository.resetPasswordWithToken(
            "user_operator",
            existingTokenHash,
            "self-reset-hash",
            "self-reset-salt"
          );
        } else {
          await repository.setUserPassword(
            "user_operator",
            "admin-reset-hash",
            "admin-reset-salt"
          );
        }
      });

      const result = await new AuthService(runtime).createPasswordResetToken("operator@example.org");

      expect(result).toBeNull();
      expect(storedRows(db, "password_reset_tokens")).toHaveLength(1);
      expect(storedRows(db, "password_reset_tokens")[0].used_at).toEqual(expect.any(String));
      expect(storedRow(db, "users", "user_operator")).toMatchObject({
        password_hash: `${mutation}-hash`,
        password_salt: `${mutation}-salt`
      });
    }
  );

  it("resets the password, revokes sessions, and consumes the token", async () => {
    const db = databaseWithKnownUser();
    insertRow(db, "sessions", { id: "session_1", user_id: "user_operator", token_hash: "hash", expires_at: "2026-07-05T00:00:00.000Z" });
    insertRow(db, "password_reset_tokens", {
      id: "reset_1",
      user_id: "user_operator",
      token_hash: await sha256Hex(utf8Bytes("known-token")),
      expires_at: "2026-07-04T23:00:00.000Z"
    });

    const response = await worker.fetch(
      new Request("https://example.org/api/auth/password-reset/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "known-token", password: "Fresh#Pass2026" })
      }),
      env(sqliteD1(db), { MOCK_EXTERNAL_SERVICES: "false" })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true });
    expect(storedRow(db, "users", "user_operator").password_hash).not.toBe("old-hash");
    expect(storedRow(db, "sessions", "session_1").revoked_at).toBeTruthy();
    expect(storedRows(db, "password_reset_tokens")[0].used_at).toBeTruthy();
    expect(storedRows(db, "audit_logs")).toContainEqual(expect.objectContaining({ action: "PASSWORD_RESET_COMPLETED", entity_id: "user_operator" }));
  });

  it("serializes reset redemption with lifecycle invalidation in both orders", async () => {
    const firstDb = seededUserLifecycleDb();
    const firstD1 = new SqliteD1(firstDb);
    const firstEnv = env(firstD1.database);
    const firstRawToken = "lifecycle-reset-first";
    updateRow(firstDb, "password_reset_tokens", "reset_lifecycle_0", {
      token_hash: await sha256Hex(utf8Bytes(firstRawToken))
    });
    firstD1.pauseBefore("UPDATE users", async () => {
      await new Repository(firstEnv.DB).updateUser("user_target", {
        email: "transitioned@example.org"
      });
    });

    await expect(
      new AuthService(firstEnv).confirmPasswordReset(
        firstRawToken,
        "New#Password2026"
      )
    ).rejects.toThrow(/válido|expiró/i);
    expect(storedRow(firstDb, "users", "user_target").email).toBe("transitioned@example.org");
    expect(storedRow(firstDb, "users", "user_target").password_hash).toBe("target-hash");
    expect(storedRows(firstDb, "sessions").filter((row) => row.user_id === "user_target").every((row) => row.revoked_at != null)).toBe(true);
    expect(storedRows(firstDb, "password_reset_tokens").every((row) => row.used_at != null)).toBe(true);

    const secondDb = seededUserLifecycleDb();
    const secondEnv = env(sqliteD1(secondDb));
    const secondRawToken = "reset-wins-first";
    updateRow(secondDb, "password_reset_tokens", "reset_lifecycle_0", {
      token_hash: await sha256Hex(utf8Bytes(secondRawToken))
    });
    await new AuthService(secondEnv).confirmPasswordReset(
      secondRawToken,
      "New#Password2026"
    );
    await new Repository(secondEnv.DB).updateUser("user_target", {
      email: "after-reset@example.org"
    });
    expect(storedRow(secondDb, "users", "user_target").email).toBe("after-reset@example.org");
    expect(storedRow(secondDb, "users", "user_target").password_hash).not.toBe("target-hash");
    expect(storedRows(secondDb, "sessions").filter((row) => row.user_id === "user_target").every((row) => row.revoked_at != null)).toBe(true);
    expect(storedRows(secondDb, "password_reset_tokens").every((row) => row.used_at != null)).toBe(true);
  });

  it("invalidates every sibling password reset token after one succeeds", async () => {
    const db = databaseWithKnownUser();
    const d1 = new SqliteD1(db);
    insertRow(db, "sessions", { id: "session_1", user_id: "user_operator", token_hash: "session-hash", expires_at: "2026-07-05T00:00:00.000Z" });
    insertRow(db, "password_reset_tokens", {
      id: "reset_1",
      user_id: "user_operator",
      token_hash: await sha256Hex(utf8Bytes("first-token")),
      expires_at: "2026-07-04T23:00:00.000Z"
    });
    insertRow(db, "password_reset_tokens", {
      id: "reset_2",
      user_id: "user_operator",
      token_hash: await sha256Hex(utf8Bytes("sibling-token")),
      expires_at: "2026-07-04T23:00:00.000Z"
    });

    const confirm = (token: string, password: string) =>
      worker.fetch(
        new Request("https://example.org/api/auth/password-reset/confirm", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token, password })
        }),
        env(d1.database, { MOCK_EXTERNAL_SERVICES: "false" })
      );

    const first = await confirm("first-token", "First#Pass2026");
    const sibling = await confirm("sibling-token", "Second#Pass2026");

    expect(first.status).toBe(200);
    expect(sibling.status).toBe(400);
    await expect(sibling.json()).resolves.toMatchObject({ error: "invalid_reset_token" });
    expect(storedRows(db, "password_reset_tokens").every((token) => Boolean(token.used_at))).toBe(true);
    expect(storedRow(db, "sessions", "session_1").revoked_at).toBeTruthy();
    expect(d1.statements.filter(({ sql }) => sql.startsWith("UPDATE users"))).toHaveLength(1);
  });

  it("does not change the password when a reset token loses the atomic race", async () => {
    const db = databaseWithKnownUser();
    const d1 = new SqliteD1(db);
    insertRow(db, "sessions", { id: "session_1", user_id: "user_operator", token_hash: "session-hash", expires_at: "2026-07-05T00:00:00.000Z" });
    insertRow(db, "password_reset_tokens", {
      id: "reset_1",
      user_id: "user_operator",
      token_hash: await sha256Hex(utf8Bytes("racing-token")),
      expires_at: "2026-07-04T23:00:00.000Z"
    });
    d1.pauseBefore("UPDATE users", () => {
      updateRow(db, "password_reset_tokens", "reset_1", { used_at: "2026-07-04T12:00:00.000Z" });
    });

    const response = await worker.fetch(
      new Request("https://example.org/api/auth/password-reset/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "racing-token", password: "Fresh#Pass2026" })
      }),
      env(d1.database, { MOCK_EXTERNAL_SERVICES: "false" })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_reset_token" });
    expect(storedRow(db, "users", "user_operator").password_hash).toBe("old-hash");
    expect(storedRow(db, "sessions", "session_1").revoked_at).toBeNull();
  });

  it("allows exactly one of two concurrent confirmations to consume a reset token", async () => {
    const db = databaseWithKnownUser();
    const d1 = new SqliteD1(db);
    insertRow(db, "sessions", { id: "session_1", user_id: "user_operator", token_hash: "session-hash", expires_at: "2026-07-05T00:00:00.000Z" });
    insertRow(db, "password_reset_tokens", {
      id: "reset_1",
      user_id: "user_operator",
      token_hash: await sha256Hex(utf8Bytes("shared-token")),
      expires_at: "2026-07-04T23:00:00.000Z"
    });

    d1.pauseBefore("UPDATE users", meeting(2), { times: 2 });
    const confirm = (password: string) =>
      worker.fetch(
        new Request("https://example.org/api/auth/password-reset/confirm", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: "shared-token", password })
        }),
        env(d1.database, { MOCK_EXTERNAL_SERVICES: "false" })
      );

    const responses = await Promise.all([confirm("First#Pass2026"), confirm("Second#Pass2026")]);

    expect(responses.map((response) => response.status).sort()).toEqual([200, 400]);
    expect(storedRows(db, "password_reset_tokens")[0].used_at).toBeTruthy();
    expect(storedRow(db, "sessions", "session_1").revoked_at).toBeTruthy();
  });

  it("rolls back password, sessions, and tokens when the reset batch fails", async () => {
    const db = databaseWithKnownUser();
    const d1 = new SqliteD1(db);
    insertRow(db, "sessions", { id: "session_1", user_id: "user_operator", token_hash: "session-hash", expires_at: "2026-07-05T00:00:00.000Z" });
    insertRow(db, "password_reset_tokens", {
      id: "reset_1",
      user_id: "user_operator",
      token_hash: await sha256Hex(utf8Bytes("rollback-token")),
      expires_at: "2026-07-04T23:00:00.000Z"
    });
    d1.failOn("UPDATE sessions");

    const response = await worker.fetch(
      new Request("https://example.org/api/auth/password-reset/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "rollback-token", password: "Fresh#Pass2026" })
      }),
      env(d1.database, { MOCK_EXTERNAL_SERVICES: "false" })
    );

    expect(response.status).toBe(500);
    expect(storedRow(db, "users", "user_operator").password_hash).toBe("old-hash");
    expect(storedRow(db, "sessions", "session_1").revoked_at).toBeNull();
    expect(storedRows(db, "password_reset_tokens")[0].used_at).toBeNull();
  });

  it("rejects expired tokens", async () => {
    const db = databaseWithKnownUser();
    insertRow(db, "password_reset_tokens", {
      id: "reset_1",
      user_id: "user_operator",
      token_hash: await sha256Hex(utf8Bytes("stale-token")),
      expires_at: "2026-07-04T00:00:00.000Z"
    });

    const response = await worker.fetch(
      new Request("https://example.org/api/auth/password-reset/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "stale-token", password: "Fresh#Pass2026" })
      }),
      env(sqliteD1(db), { MOCK_EXTERNAL_SERVICES: "false" })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_reset_token" });
    expect(storedRow(db, "users", "user_operator").password_hash).toBe("old-hash");
  });

  it("rejects weak passwords without consuming the token", async () => {
    const db = databaseWithKnownUser();
    insertRow(db, "password_reset_tokens", {
      id: "reset_1",
      user_id: "user_operator",
      token_hash: await sha256Hex(utf8Bytes("known-token")),
      expires_at: "2026-07-04T23:00:00.000Z"
    });

    const response = await worker.fetch(
      new Request("https://example.org/api/auth/password-reset/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "known-token", password: "corta" })
      }),
      env(sqliteD1(db), { MOCK_EXTERNAL_SERVICES: "false" })
    );

    expect(response.status).toBe(400);
    expect(storedRow(db, "users", "user_operator").password_hash).toBe("old-hash");
    expect(storedRows(db, "password_reset_tokens")[0].used_at).toBeNull();
  });
});
