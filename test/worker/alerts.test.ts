import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { sendOperationalAlert } from "../../src/worker/services/alerts";
import { Repository } from "../../src/worker/storage/repository";
import type { Env } from "../../src/worker/types";
import { makeIntent } from "./fixtures";
import { awaited } from "./support/awaited";
import { migratedDatabase } from "./support/migratedDatabase";
import { buildRig } from "./support/mhDispatchRig";
import { insertRow, storedRows, updateRow } from "./support/rows";
import { meeting, SqliteD1, sqliteD1 } from "./support/sqliteD1";

describe("operational alert dispatch", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("sends an alert email to the configured recipient with kind, title, and detail", async () => {
    const db = migratedDatabase();
    insertRow(db, "app_settings", { key: "alert_email", value: "owner@example.org" });
    const sent: Array<{ to: string; subject: string; text?: string; html?: string }> = [];
    const env = {
      DB: sqliteD1(db),
      ISSUANCE_QUEUE: {} as Queue,
      ASSETS: {} as Fetcher,
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "alerts@example.org",
      EMAIL: {
        send: async (message: unknown) => {
          sent.push(message as { to: string; subject: string; text?: string; html?: string });
          return { messageId: "alert-1" };
        }
      } as SendEmail
    } as Env;
    const repo = new Repository(env.DB);

    await sendOperationalAlert(env, repo, {
      kind: "DTE_FAILED",
      title: "Fallo al emitir DTE",
      detail: "El documento dte_1 falló: MH no disponible",
      entityType: "dte_document",
      entityId: "dte_1",
      incidentId: "attempt_1"
    });

    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("owner@example.org");
    expect(sent[0].subject).toContain("Fallo al emitir DTE");
    expect(sent[0].html).toContain("El documento dte_1 falló: MH no disponible");
    expect(storedRows(db, "audit_logs")).toContainEqual(
      expect.objectContaining({ action: "ALERT_SENT:DTE_FAILED", entity_type: "dte_document", entity_id: "dte_1" })
    );
  });

  it("sends operational alerts to every comma-separated recipient", async () => {
    const db = migratedDatabase();
    insertRow(db, "app_settings", { key: "alert_email", value: "owner@example.org, admin@example.org" });
    const sent: Array<{ to: string; subject: string }> = [];
    const env = {
      DB: sqliteD1(db),
      ISSUANCE_QUEUE: {} as Queue,
      ASSETS: {} as Fetcher,
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "alerts@example.org",
      EMAIL: {
        send: async (message: unknown) => {
          sent.push(message as { to: string; subject: string });
          return { messageId: `alert-${sent.length}` };
        }
      } as SendEmail
    } as Env;
    const repo = new Repository(env.DB);

    await sendOperationalAlert(env, repo, {
      kind: "DTE_FAILED",
      title: "Fallo al emitir DTE",
      detail: "El documento dte_multi falló",
      entityType: "dte_document",
      entityId: "dte_multi",
      incidentId: "attempt_multi"
    });

    expect(sent.map((message) => message.to).sort()).toEqual([
      "admin@example.org",
      "owner@example.org"
    ]);
    expect(storedRows(db, "audit_logs").filter((audit) => audit.action === "ALERT_SENT:DTE_FAILED")).toHaveLength(1);
  });

  it("uses the configured APP_ORIGIN in the alert email body", async () => {
    const db = migratedDatabase();
    insertRow(db, "app_settings", { key: "alert_email", value: "owner@example.org" });
    const sent: Array<{ html?: string }> = [];
    const env = {
      DB: sqliteD1(db),
      ISSUANCE_QUEUE: {} as Queue,
      ASSETS: {} as Fetcher,
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "alerts@example.org",
      APP_ORIGIN: "https://worker.example.invalid",
      EMAIL: {
        send: async (message: unknown) => {
          sent.push(message as { html?: string });
          return { messageId: "alert-origin" };
        }
      } as SendEmail
    } as Env;
    const repo = new Repository(env.DB);

    await sendOperationalAlert(env, repo, {
      kind: "DTE_FAILED",
      title: "Fallo al emitir DTE",
      detail: "detalle",
      entityType: "dte_document",
      entityId: "dte_origin",
      incidentId: "attempt_origin"
    });

    expect(sent).toHaveLength(1);
    expect(sent[0].html).toContain("https://worker.example.invalid/admin");
  });

  it("does nothing when alert_email is not configured", async () => {
    const db = migratedDatabase();
    const sent: unknown[] = [];
    const env = {
      DB: sqliteD1(db),
      ISSUANCE_QUEUE: {} as Queue,
      ASSETS: {} as Fetcher,
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL: { send: async (message: unknown) => { sent.push(message); return { messageId: "x" }; } } as SendEmail
    } as Env;
    const repo = new Repository(env.DB);

    await sendOperationalAlert(env, repo, {
      kind: "DTE_FAILED",
      title: "Fallo al emitir DTE",
      detail: "detalle",
      entityType: "dte_document",
      entityId: "dte_2",
      incidentId: "attempt_2"
    });

    expect(sent).toHaveLength(0);
    expect(storedRows(db, "audit_logs")).toHaveLength(0);
  });

  it("does not use retired app-managed alert transport configuration", async () => {
    const db = migratedDatabase();
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const env = {
      DB: sqliteD1(db),
      ISSUANCE_QUEUE: {} as Queue,
      ASSETS: {} as Fetcher,
      MOCK_EXTERNAL_SERVICES: "false",
      ["ALERT_" + "WEBHOOK_URL"]: "https://hooks.example.test/alerts",
      ["ALERT_" + "WEBHOOK_KIND"]: "slack"
    } as unknown as Env & Record<`ALERT_${"WEBHOOK_URL" | "WEBHOOK_KIND"}`, string>;

    await sendOperationalAlert(env, new Repository(env.DB), {
      kind: "DTE_FAILED",
      title: "Fallo al emitir DTE",
      detail: "detalle",
      entityType: "dte_document",
      entityId: "dte_retired_transport",
      incidentId: "attempt_retired_transport"
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("emits a privacy-safe advanced CDE failure event without incident content", async () => {
    const db = migratedDatabase();
    const env = {
      DB: sqliteD1(db),
      ISSUANCE_QUEUE: {} as Queue,
      ASSETS: {} as Fetcher,
      APP_ENV: "staging",
      MOCK_EXTERNAL_SERVICES: "false"
    } as Env;
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await sendOperationalAlert(env, new Repository(env.DB), {
      kind: "ADVANCED_CDE_FAILED",
      title: "Fallo para ana@example.org",
      detail: "https://private.example/dte_123 incident attempt_1",
      entityType: "dte_document",
      entityId: "dte_123",
      incidentId: "attempt_1"
    });

    expect(spy).toHaveBeenCalledWith({
      event: "operational_alert",
      app_env: "staging",
      alert_kind: "advanced_cde_failed",
      entity_type: "dte_document"
    });
    expect(spy.mock.calls[0][0]).not.toHaveProperty("title");
    expect(spy.mock.calls[0][0]).not.toHaveProperty("detail");
    expect(spy.mock.calls[0][0]).not.toHaveProperty("entity_id");
    expect(spy.mock.calls[0][0]).not.toHaveProperty("incident_id");
    spy.mockRestore();
  });

  it("emits exactly one native event when app email is configured", async () => {
    const db = migratedDatabase();
    insertRow(db, "app_settings", { key: "alert_email", value: "owner@example.org" });
    const send = vi.fn(async () => ({ messageId: "alert-independent" }));
    const env = {
      DB: sqliteD1(db),
      ISSUANCE_QUEUE: {} as Queue,
      ASSETS: {} as Fetcher,
      APP_ENV: "staging",
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "alerts@example.org",
      EMAIL: { send } as SendEmail
    } as Env;
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await sendOperationalAlert(env, new Repository(env.DB), {
      kind: "DTE_FAILED",
      title: "Fallo al emitir DTE",
      detail: "detalle",
      entityType: "dte_document",
      entityId: "dte_independent",
      incidentId: "attempt_independent"
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(
      spy.mock.calls.filter(([entry]) =>
        (entry as { event?: unknown }).event === "operational_alert"
      )
    ).toEqual([[
      {
        event: "operational_alert",
        app_env: "staging",
        alert_kind: "dte_failed",
        entity_type: "dte_document"
      }
    ]]);
  });

  it("emits exactly one native event when the D1 recipient lookup fails", async () => {
    const db = migratedDatabase();
    const d1 = new SqliteD1(db);
    d1.failOn("SELECT value FROM app_settings WHERE key = ?", { error: new Error("D1 lookup failed for owner@example.org") });
    const env = {
      DB: d1.database,
      ISSUANCE_QUEUE: {} as Queue,
      ASSETS: {} as Fetcher,
      APP_ENV: "staging",
      MOCK_EXTERNAL_SERVICES: "false"
    } as Env;
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(
      sendOperationalAlert(env, new Repository(env.DB), {
        kind: "DTE_FAILED",
        title: "Fallo al emitir DTE",
        detail: "detalle",
        entityType: "dte_document",
        entityId: "dte_lookup_failure",
        incidentId: "attempt_lookup_failure"
      })
    ).resolves.toBe(true);

    expect(
      spy.mock.calls.filter(([entry]) =>
        (entry as { event?: unknown }).event === "operational_alert"
      )
    ).toEqual([[
      {
        event: "operational_alert",
        app_env: "staging",
        alert_kind: "dte_failed",
        entity_type: "dte_document"
      }
    ]]);
  });

  it("leaves no unhandled rejection when the claim and the branding both fail", async () => {
    const db = migratedDatabase();
    insertRow(db, "app_settings", { key: "alert_email", value: "owner@example.org" });
    const d1 = new SqliteD1(db);
    // Everything after the recipients are read.
    d1.failOn(() => d1.statements.length > 1, { times: Infinity });
    const env = { DB: d1.database, MOCK_EXTERNAL_SERVICES: "false" } as Env;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    onTestFinished(() => { process.off("unhandledRejection", unhandled); });

    await sendOperationalAlert(env, new Repository(env.DB), {
      kind: "DTE_FAILED",
      title: "Fallo al emitir DTE",
      detail: "detalle",
      entityType: "dte_document",
      entityId: "dte_1",
      incidentId: "attempt_1"
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(unhandled).not.toHaveBeenCalled();
  });

  it("suppresses a second alert for the same entity and kind", async () => {
    const db = migratedDatabase();
    insertRow(db, "app_settings", { key: "alert_email", value: "owner@example.org" });
    const sent: unknown[] = [];
    const env = {
      DB: sqliteD1(db),
      ISSUANCE_QUEUE: {} as Queue,
      ASSETS: {} as Fetcher,
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "alerts@example.org",
      EMAIL: { send: async (message: unknown) => { sent.push(message); return { messageId: "x" }; } } as SendEmail
    } as Env;
    const repo = new Repository(env.DB);
    const alert = {
      kind: "DTE_FAILED",
      title: "Fallo al emitir DTE",
      detail: "detalle",
      entityType: "dte_document",
      entityId: "dte_3",
      incidentId: "attempt_3"
    };

    await sendOperationalAlert(env, repo, alert);
    await sendOperationalAlert(env, repo, alert);

    expect(sent).toHaveLength(1);
    expect(storedRows(db, "audit_logs").filter((audit) => audit.action === "ALERT_SENT:DTE_FAILED")).toHaveLength(1);
  });

  it("sends a new alert when the same entity has a different incident", async () => {
    const db = migratedDatabase();
    insertRow(db, "app_settings", { key: "alert_email", value: "owner@example.org" });
    const sent: unknown[] = [];
    const env = {
      DB: sqliteD1(db),
      ISSUANCE_QUEUE: {} as Queue,
      ASSETS: {} as Fetcher,
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "alerts@example.org",
      EMAIL: { send: async (message: unknown) => { sent.push(message); return { messageId: "x" }; } } as SendEmail
    } as Env;
    const repo = new Repository(env.DB);
    const alert = {
      kind: "DTE_FAILED",
      title: "Fallo al emitir DTE",
      detail: "detalle",
      entityType: "dte_document",
      entityId: "dte_repeated"
    };

    await sendOperationalAlert(env, repo, { ...alert, incidentId: "attempt_first" });
    await sendOperationalAlert(env, repo, { ...alert, incidentId: "attempt_second" });

    expect(sent).toHaveLength(2);
    expect(storedRows(db, "audit_logs").filter((audit) => audit.action === "ALERT_SENT:DTE_FAILED")).toHaveLength(2);
  });

  it("atomically suppresses concurrent dispatches for the same incident and recipient", async () => {
    const db = migratedDatabase();
    const d1 = new SqliteD1(db);
    insertRow(db, "app_settings", { key: "alert_email", value: "owner@example.org" });
    d1.pauseBefore("INSERT INTO operational_alert_deliveries", meeting(2), { times: 2 });
    const send = vi.fn(async () => ({ messageId: "concurrent-alert" }));
    const env = {
      DB: d1.database,
      ISSUANCE_QUEUE: {} as Queue,
      ASSETS: {} as Fetcher,
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "alerts@example.org",
      EMAIL: { send } as SendEmail
    } as Env;
    const repo = new Repository(env.DB);
    const alert = {
      kind: "DTE_FAILED",
      title: "Fallo al emitir DTE",
      detail: "detalle",
      entityType: "dte_document",
      entityId: "dte_concurrent",
      incidentId: "attempt_concurrent"
    };

    await Promise.all([sendOperationalAlert(env, repo, alert), sendOperationalAlert(env, repo, alert)]);

    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not resend after a successful provider call whose audit write fails", async () => {
    const db = migratedDatabase();
    const d1 = new SqliteD1(db);
    insertRow(db, "app_settings", { key: "alert_email", value: "owner@example.org" });
    d1.failOn("INSERT INTO audit_logs");
    const send = vi.fn(async () => ({ messageId: "sent-before-audit-failure" }));
    const env = {
      DB: d1.database,
      ISSUANCE_QUEUE: {} as Queue,
      ASSETS: {} as Fetcher,
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "alerts@example.org",
      EMAIL: { send } as SendEmail
    } as Env;
    const repo = new Repository(env.DB);
    const alert = {
      kind: "DTE_FAILED",
      title: "Fallo al emitir DTE",
      detail: "detalle",
      entityType: "dte_document",
      entityId: "dte_audit_failure",
      incidentId: "attempt_audit_failure"
    };

    await sendOperationalAlert(env, repo, alert);
    await sendOperationalAlert(env, repo, alert);

    expect(send).toHaveBeenCalledTimes(1);
  });

  it("retries only the recipient proven not sent after a partial multi-recipient failure", async () => {
    const db = migratedDatabase();
    insertRow(db, "app_settings", { key: "alert_email", value: "owner@example.org, admin@example.org" });
    const attempts: string[] = [];
    let rejectAdminOnce = true;
    const env = {
      DB: sqliteD1(db),
      ISSUANCE_QUEUE: {} as Queue,
      ASSETS: {} as Fetcher,
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "alerts@example.org",
      EMAIL: {
        send: async (message: unknown) => {
          const recipient = String((message as { to?: unknown }).to);
          attempts.push(recipient);
          if (recipient === "admin@example.org" && rejectAdminOnce) {
            rejectAdminOnce = false;
            throw Object.assign(new Error("private recipient rejection"), {
              code: "E_RECIPIENT_NOT_ALLOWED"
            });
          }
          return { messageId: `alert-${attempts.length}` };
        }
      } as SendEmail
    } as Env;
    const repo = new Repository(env.DB);
    const alert = {
      kind: "DTE_FAILED",
      title: "Fallo al emitir DTE",
      detail: "detalle",
      entityType: "dte_document",
      entityId: "dte_partial",
      incidentId: "attempt_partial"
    };

    await sendOperationalAlert(env, repo, alert);
    await sendOperationalAlert(env, repo, alert);

    expect(attempts.filter((recipient) => recipient === "owner@example.org")).toHaveLength(1);
    expect(attempts.filter((recipient) => recipient === "admin@example.org")).toHaveLength(2);
  });

  it("does not audit a channel as sent while another recipient remains ambiguous", async () => {
    const db = migratedDatabase();
    insertRow(db, "app_settings", { key: "alert_email", value: "owner@example.org, admin@example.org" });
    const attempts: string[] = [];
    let ownerAttempt = 0;
    let adminAttempt = 0;
    const env = {
      DB: sqliteD1(db),
      ISSUANCE_QUEUE: {} as Queue,
      ASSETS: {} as Fetcher,
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "alerts@example.org",
      EMAIL: {
        send: async (message: unknown) => {
          const recipient = String((message as { to?: unknown }).to);
          attempts.push(recipient);
          if (recipient === "owner@example.org" && ++ownerAttempt === 1) {
            throw new Error("ambiguous response channel closure");
          }
          if (recipient === "admin@example.org" && ++adminAttempt === 1) {
            throw Object.assign(new Error("recipient rejected before acceptance"), {
              code: "E_RECIPIENT_NOT_ALLOWED"
            });
          }
          return { messageId: `alert-${attempts.length}` };
        }
      } as SendEmail
    } as Env;
    const repo = new Repository(env.DB);
    const alert = {
      kind: "DTE_FAILED",
      title: "Fallo al emitir DTE",
      detail: "detalle",
      entityType: "dte_document",
      entityId: "dte_partial_ambiguous",
      incidentId: "attempt_partial_ambiguous"
    };

    await sendOperationalAlert(env, repo, alert);
    await sendOperationalAlert(env, repo, alert);

    expect(attempts.filter((recipient) => recipient === "owner@example.org")).toHaveLength(1);
    expect(attempts.filter((recipient) => recipient === "admin@example.org")).toHaveLength(2);
    expect(storedRows(db, "audit_logs").filter((audit) => audit.action === "ALERT_SENT:DTE_FAILED")).toHaveLength(0);
    expect(storedRows(db, "audit_logs").filter((audit) => audit.action === "ALERT_FAILED:DTE_FAILED")).toHaveLength(2);
  });

  it("redacts addresses, URLs, and bearer tokens from alert channels and audits", async () => {
    const db = migratedDatabase();
    insertRow(db, "app_settings", { key: "alert_email", value: "owner@example.org" });
    const emails: unknown[] = [];
    const env = {
      DB: sqliteD1(db),
      ISSUANCE_QUEUE: {} as Queue,
      ASSETS: {} as Fetcher,
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "alerts@example.org",
      EMAIL: {
        send: async (message: unknown) => {
          emails.push(message);
          return { messageId: "redacted-alert" };
        }
      } as SendEmail
    } as Env;
    const repo = new Repository(env.DB);
    const privateDetail =
      "Falló ana@example.org en https://private.example/token/abc con Authorization: Bearer secret-token";

    await sendOperationalAlert(env, repo, {
      kind: "EMAIL_FAILED",
      title: "Fallo al enviar comprobante",
      detail: privateDetail,
      entityType: "dte_document",
      entityId: "dte_redaction",
      incidentId: "attempt_redaction"
    });

    const durable = JSON.stringify({ emails, audits: storedRows(db, "audit_logs") });
    expect(durable).not.toContain("ana@example.org");
    expect(durable).not.toContain("https://private.example/token/abc");
    expect(durable).not.toContain("secret-token");
  });

  it("records ALERT_FAILED and does not throw when the email provider fails", async () => {
    const db = migratedDatabase();
    insertRow(db, "app_settings", { key: "alert_email", value: "owner@example.org" });
    const env = {
      DB: sqliteD1(db),
      ISSUANCE_QUEUE: {} as Queue,
      ASSETS: {} as Fetcher,
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "alerts@example.org",
      EMAIL: {
        send: async () => {
          throw new Error("destination address is not a verified address");
        }
      } as SendEmail
    } as Env;
    const repo = new Repository(env.DB);

    await expect(
      sendOperationalAlert(env, repo, {
        kind: "WOMPI_EVENT_STALLED",
        title: "Evento Wompi estancado",
        detail: "detalle",
        entityType: "wompi_event",
        entityId: "wompi_1",
        incidentId: "wompi_attempt_1"
      })
    ).resolves.toBe(false);

    expect(storedRows(db, "audit_logs")).toContainEqual(
      expect.objectContaining({ action: "ALERT_FAILED:WOMPI_EVENT_STALLED", entity_type: "wompi_event", entity_id: "wompi_1" })
    );
  });

  it("never throws even if recording the ALERT_FAILED audit also fails", async () => {
    const db = migratedDatabase();
    const d1 = new SqliteD1(db);
    insertRow(db, "app_settings", { key: "alert_email", value: "owner@example.org" });
    d1.failOn("INSERT INTO audit_logs");
    const env = {
      DB: d1.database,
      ISSUANCE_QUEUE: {} as Queue,
      ASSETS: {} as Fetcher,
      MOCK_EXTERNAL_SERVICES: "false",
      EMAIL_FROM: "alerts@example.org",
      EMAIL: {
        send: async () => {
          throw new Error("destination address is not a verified address");
        }
      } as SendEmail
    } as Env;
    const repo = new Repository(env.DB);

    await expect(
      sendOperationalAlert(env, repo, {
        kind: "WOMPI_EVENT_STALLED",
        title: "Evento Wompi estancado",
        detail: "detalle",
        entityType: "wompi_event",
        entityId: "wompi_2",
        incidentId: "wompi_attempt_2"
      })
    ).resolves.toBe(false);
  });

  describe("when the mail provider never answers", () => {
    afterEach(() => vi.useRealTimers());

    const alert = {
      kind: "MH_UNAVAILABLE",
      title: "Hacienda no disponible",
      detail: "detalle",
      entityType: "dte_document",
      entityId: "dte_1",
      incidentId: "incident_1"
    };
    const never = () => new Promise<never>(() => undefined);

    it("gives up after 20 seconds, still tells the others, and does not send that alert again", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const db = migratedDatabase();
      insertRow(db, "app_settings", { key: "alert_email", value: "stuck@example.org, owner@example.org" });
      // One alert is stuck at the provider, and the other is sent and no longer against the clock.
      const onlyOneWaits = meeting(3);
      const send = vi.fn((message: unknown) => {
        if ((message as { to: string }).to !== "stuck@example.org") return Promise.resolve({ messageId: "alert-1" });
        void onlyOneWaits();
        return never();
      });
      const d1 = new SqliteD1(db);
      d1.pauseBefore(({ sql, args }) => sql.includes("UPDATE operational_alert_deliveries") && args.includes("SENT"), () => { void onlyOneWaits(); });
      const env = {
        DB: d1.database,
        ISSUANCE_QUEUE: {} as Queue,
        ASSETS: {} as Fetcher,
        MOCK_EXTERNAL_SERVICES: "false",
        EMAIL_FROM: "alerts@example.org",
        EMAIL: { send } as unknown as SendEmail
      } as Env;
      let settled = false;
      const sending = sendOperationalAlert(env, new Repository(env.DB), alert).then(() => { settled = true; });

      await awaited("one alert is stuck at the provider and the other is recorded as sent", onlyOneWaits());
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(19_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await awaited("the stuck alert is given up on", sending);

      // The provider may have taken it, so its outcome is unknown and nobody sends it twice.
      const deliveries = storedRows(db, "operational_alert_deliveries");
      expect(deliveries).toHaveLength(2);
      expect(deliveries).toContainEqual(expect.objectContaining({ status: "SENT" }));
      expect(deliveries).toContainEqual(expect.objectContaining({
        status: "FAILED", outcome_class: "UNKNOWN", failure_code: "EMAIL_SEND_TIMEOUT", retry_safe: 0
      }));
      await sendOperationalAlert(env, new Repository(env.DB), alert);
      expect(send).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("lets the scheduled job reach its later sweeps", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const rig = await buildRig("Wompi correction, no CDE yet");
      rig.database.exec("DELETE FROM fiscal_corrections");
      insertRow(rig.database, "app_settings", { key: "alert_email", value: "owner@example.org" });
      updateRow(rig.database, "wompi_events", "wompi_1", {
        received_at: "2026-01-01T00:00:00.000Z",
        issuance_last_attempt_at: "2026-01-01T00:00:00.000Z"
      });
      for (const number of [1, 2, 3]) {
        insertRow(rig.database, "audit_logs", {
          id: `audit_${number}`,
          actor_type: "SYSTEM",
          action: "WOMPI_EVENT_REQUEUED",
          entity_type: "wompi_event",
          entity_id: "wompi_1",
          summary: "Reencolado",
          metadata_json: "{}",
          created_at: `2026-01-02T0${number}:00:00.000Z`
        });
      }
      insertRow(rig.database, "donation_intents", {
        ...makeIntent({ id: "di_1", wompi_id_enlace: null }),
        expires_at: "2026-01-01T00:00:00.000Z"
      });
      const intentStatus = () => storedRows(rig.database, "donation_intents")[0].status;
      const asked = meeting(2);
      vi.mocked((rig.runtime.EMAIL as SendEmail).send).mockImplementationOnce(() => {
        void asked();
        return never();
      });

      const job = rig.run["scheduled job"]();
      await awaited("the job asks the provider to send the alert", asked());
      expect(intentStatus()).not.toBe("EXPIRED");
      await vi.advanceTimersByTimeAsync(20_000);
      await awaited("the job ends", job);
      expect(intentStatus()).toBe("EXPIRED");
    });
  });
});
