import { describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import {
  env,
  InMemoryD1
} from "./support/inMemoryD1";
import { migratedDatabase } from "./support/migratedDatabase";
import { sqliteD1 } from "./support/sqliteD1";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";
import { sha256Hex, utf8Bytes } from "../../src/worker/utils/encoding";
import { DEFAULT_EMAIL_TEMPLATES } from "../../src/worker/services/emailTemplates";

installWorkerFetchGlobals();

describe("credential administration", () => {
  it("returns safe credential status to owners", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };

    const response = await worker.fetch(
      new Request("https://example.org/api/credentials", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(db, {
        APP_ENV: "staging",
        CLOUDFLARE_SCRIPT_NAME: "diezmossv-staging-example",
        MH_USER_TEST: "0614",
        MH_PASSWORD_TEST: "test-password",
        MH_CERT_XML_PART_1: "<CertificadoMH>",
        MH_CERT_XML_PART_2: "</CertificadoMH>",
        MH_CERT_PASSWORD: "cert-password",
        WOMPI_API_SECRET: "wompi-secret"
      })
    );

    expect(response.status).toBe(200);
    const data = await response.json() as Record<string, unknown>;
    expect(data).toMatchObject({
      credentials: {
        target: {
          appEnv: "staging",
          scriptName: "diezmossv-staging-example",
          writerConfigured: false,
          writerMissing: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]
        },
        groups: {
          mhTest: { ready: true },
          signer: { ready: true },
          wompi: {
            label: "Webhook entrante de Wompi",
            ready: true,
            items: [
              {
                name: "WOMPI_API_SECRET",
                label: "Firma del webhook entrante",
                configured: true
              }
            ]
          }
        }
      }
    });
    expect(JSON.stringify(data)).not.toContain("test-password");
    expect(JSON.stringify(data)).not.toContain("cert-password");
    expect(JSON.stringify(data)).not.toContain("wompi-secret");
  });

  it.each([
    ["staging", "production"],
    ["production", "test"]
  ] as const)("rejects %s credential writes for the %s-incompatible environment", async (appEnv, environment) => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await worker.fetch(
      new Request("https://example.org/api/credentials", {
        method: "POST",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ environment, mhUser: "replacement-user" })
      }),
      env(db, {
        APP_ENV: appEnv,
        CLOUDFLARE_ACCOUNT_ID: "account",
        CLOUDFLARE_API_TOKEN: "writer-token",
        CLOUDFLARE_SCRIPT_NAME: `example-worker-${appEnv}`
      })
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: "environment_not_allowed" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.audits.find((row) => row.action === "CREDENTIALS_UPDATED")).toBeUndefined();
  });

  it("returns a clear error when credential update is not configured", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };

    const response = await worker.fetch(
      new Request("https://example.org/api/credentials", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ environment: "test", mhUser: "0614", mhPassword: "test-password" })
      }),
      env(db, { APP_ENV: "staging" })
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: "credential_writer_not_configured"
    });
    expect(db.audits).toHaveLength(0);
  });

  it("lets owners bootstrap the Cloudflare writer token without echoing it", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true }), {
        headers: { "Content-Type": "application/json" }
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await worker.fetch(
      new Request("https://example.org/api/credentials/writer-token", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ token: "cf-writer-token" })
      }),
      env(db, {
        APP_ENV: "staging",
        CLOUDFLARE_ACCOUNT_ID: "account-id",
        CLOUDFLARE_SCRIPT_NAME: "diezmossv-staging-example"
      })
    );

    expect(response.status).toBe(200);
    const data = await response.json() as Record<string, unknown>;
    expect(data).toMatchObject({
      ok: true,
      updated: ["CLOUDFLARE_API_TOKEN"],
      credentials: {
        target: {
          writerConfigured: true,
          writerMissing: []
        }
      }
    });
    expect(JSON.stringify(data)).not.toContain("cf-writer-token");
    expect(JSON.stringify(db.audits)).not.toContain("cf-writer-token");
    expect(db.audits).toContainEqual(expect.objectContaining({
      action: "CLOUDFLARE_WRITER_ENABLED",
      entity_id: "diezmossv-staging-example"
    }));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.cloudflare.com/client/v4/accounts/account-id/workers/scripts/diezmossv-staging-example/secrets-bulk");
    expect(init.redirect).toBe("error");
    expect(init.headers).toMatchObject({ Authorization: "Bearer cf-writer-token" });
  });
});

describe("Stripe owner settings", () => {
  it("trims a whitespace-padded legal name and does not rewrite it on an unchanged save", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const rawLegalName = "  FRIENDS OF MISION EJEMPLO NORTE  ";
    const configuredEnv = env(db, {
      APP_ENV: "staging",
      CLOUDFLARE_ACCOUNT_ID: "account",
      CLOUDFLARE_API_TOKEN: "writer-token",
      CLOUDFLARE_SCRIPT_NAME: "worker",
      STRIPE_US_LEGAL_NAME: rawLegalName,
      STRIPE_US_EIN: "98-7654321",
      STRIPE_US_TIME_ZONE: "America/New_York",
      STRIPE_US_PHONE: "+1 (555) 010-0100",
      STRIPE_US_WEBSITE: "https://www.example.org",
      STRIPE_US_MAILING_ADDRESS: "100 Example Ave SW, PMB 10000\nExample City, NY 10001, USA",
      STRIPE_US_SIGNER_NAME: "María Ejemplo",
      STRIPE_US_SIGNER_TITLE: "Treasurer"
    });
    try {
      const read = await worker.fetch(
        new Request("https://example.org/api/settings/stripe", {
          headers: { Authorization: "Bearer test-token" }
        }),
        configuredEnv
      );
      expect(read.status).toBe(200);
      const body = await read.json() as {
        stripe: { configuration: Record<string, string> };
      };
      expect(body.stripe.configuration.legalName).toBe("FRIENDS OF MISION EJEMPLO NORTE");

      const unchangedSave = await worker.fetch(
        new Request("https://example.org/api/settings/stripe", {
          method: "POST",
          headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
          body: JSON.stringify(body.stripe.configuration)
        }),
        configuredEnv
      );
      expect(unchangedSave.status).toBe(400);
      await expect(unchangedSave.json()).resolves.toMatchObject({
        error: "no_stripe_credentials_supplied"
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(configuredEnv.STRIPE_US_LEGAL_NAME).toBe(rawLegalName);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows the stored legal name as written and saves a new spelling of it", async () => {
    const database = migratedDatabase();
    database.prepare(
      `INSERT INTO users (id, email, name, role, password_hash, password_salt)
       VALUES ('user_owner', 'owner@example.org', 'Owner', 'OWNER', 'hash', 'salt')`
    ).run();
    database.prepare(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at)
       VALUES ('session_owner', 'user_owner', ?, '2030-01-01T00:00:00.000Z')`
    ).run(await sha256Hex(utf8Bytes("test-token")));
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ success: true }), {
      headers: { "Content-Type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);
    const configuredEnv = {
      ...env(new InMemoryD1(), {
        APP_ENV: "staging",
        CLOUDFLARE_ACCOUNT_ID: "account",
        CLOUDFLARE_API_TOKEN: "writer-token",
        CLOUDFLARE_SCRIPT_NAME: "worker",
        STRIPE_US_LEGAL_NAME: "FRIENDS OF MISION EJEMPLO NORTE",
        STRIPE_US_EIN: "98-7654321"
      }),
      DB: sqliteD1(database)
    };
    const read = async () => {
      const response = await worker.fetch(
        new Request("https://example.org/api/settings/stripe", {
          headers: { Authorization: "Bearer test-token" }
        }),
        configuredEnv
      );
      const body = await response.json() as { stripe: { configuration: Record<string, string> } };
      return body.stripe.configuration;
    };
    const save = (configuration: Record<string, string>) => worker.fetch(
      new Request("https://example.org/api/settings/stripe", {
        method: "POST",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify(configuration)
      }),
      configuredEnv
    );
    try {
      const shown = await read();
      expect(shown.legalName).toBe("FRIENDS OF MISION EJEMPLO NORTE");
      const saved = await save({ ...shown, legalName: "Friends of Misión Ejemplo Norte" });
      expect(saved.status).toBe(200);
      await expect(saved.json()).resolves.toMatchObject({ updated: ["STRIPE_US_LEGAL_NAME"], deleted: [] });
      expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)).secrets).toEqual({
        STRIPE_US_LEGAL_NAME: {
          type: "secret_text",
          name: "STRIPE_US_LEGAL_NAME",
          text: "Friends of Misión Ejemplo Norte"
        }
      });

      configuredEnv.STRIPE_US_LEGAL_NAME = "Friends of Misión Ejemplo Norte";
      const reread = await read();
      expect(reread.legalName).toBe("Friends of Misión Ejemplo Norte");
      expect((await save(reread)).status).toBe(400);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns owner-visible organization configuration while keeping provider credentials private", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    db.stripeWebhookEvents.push({
      id: "evt_private_object_id",
      event_type: "checkout.session.completed",
      livemode: 0,
      status: "PROCESSED",
      received_at: "2026-08-11T10:00:00.000Z",
      processed_at: "2026-08-11T10:00:01.000Z",
      failure_code: "private_failure_internal",
      donor_email: "donor@example.org"
    });

    const response = await worker.fetch(
      new Request("https://example.org/api/settings/stripe", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(db, {
        APP_ENV: "staging",
        STRIPE_RESTRICTED_KEY: "rk_test_private",
        STRIPE_PUBLISHABLE_KEY: "pk_test_private",
        STRIPE_WEBHOOK_SECRET: "whsec_private",
        STRIPE_PAYMENT_METHOD_CONFIGURATION_ID: "pmc_private",
        STRIPE_BILLING_PORTAL_CONFIGURATION_ID: "bpc_private",
        STRIPE_US_LEGAL_NAME: "Private Legal Name",
        STRIPE_US_EIN: "12-3456789",
        STRIPE_US_TIME_ZONE: "America/New_York",
        STRIPE_US_PHONE: "+1 555 010 0100",
        STRIPE_US_WEBSITE: "https://example.org",
        STRIPE_US_MAILING_ADDRESS: "100 Test Avenue\nNew York, NY 10001, USA",
        STRIPE_US_SIGNER_NAME: "Test Signer",
        STRIPE_US_SIGNER_TITLE: "Treasurer"
      })
    );

    expect(response.status).toBe(200);
    const data = await response.json() as Record<string, unknown>;
    expect(data).toMatchObject({
      stripe: {
        credentials: { ready: true },
        operational: { appEnv: "staging", mode: "Pruebas", mockMode: false },
        configuration: {
          legalName: "Private Legal Name",
          ein: "12-3456789",
          timeZone: "America/New_York",
          organizationPhone: "+1 555 010 0100",
          organizationWebsite: "https://example.org",
          organizationMailingAddress: "100 Test Avenue\nNew York, NY 10001, USA",
          signerName: "Test Signer",
          signerTitle: "Treasurer"
        },
        webhookHealth: {
          lastReceivedAt: "2026-08-11T10:00:00.000Z",
          eventType: "checkout.session.completed",
          processingStatus: "PROCESSED",
          livemodeMatches: true,
          verifiedByProcessedEvent: true
        }
      }
    });
    const serialized = JSON.stringify(data);
    for (const privateValue of [
      "rk_test_private", "pk_test_private", "whsec_private", "pmc_private", "bpc_private",
      "evt_private_object_id", "donor@example.org", "private_failure_internal"
    ]) {
      expect(serialized).not.toContain(privateValue);
    }
  });

  it("reports a clear no-events state and remains owner-only", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_admin", email: "admin@example.org", name: "Admin", role: "ADMIN" };
    const forbidden = await worker.fetch(
      new Request("https://example.org/api/settings/stripe", { headers: { Authorization: "Bearer test-token" } }),
      env(db)
    );
    expect(forbidden.status).toBe(403);

    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    const response = await worker.fetch(
      new Request("https://example.org/api/settings/stripe", { headers: { Authorization: "Bearer test-token" } }),
      env(db)
    );
    await expect(response.json()).resolves.toMatchObject({
      stripe: { webhookHealth: { state: "none", label: "Sin eventos recibidos" } }
    });
  });

  it("exposes sanitized acknowledgment reconciliation and keeps resolution owner-only", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    db.stripeAcknowledgmentDeliveries.push({
      id: "stripe_ack_review_fixture",
      revision: 2,
      kind: "PARTIAL_REFUND",
      status: "REVIEW",
      amount_cents: 5000,
      refunded_amount_cents: 1000,
      failure_code: "EMAIL_DISPATCH_UNKNOWN",
      created_at: "2026-08-11T10:00:00.000Z",
      updated_at: "2026-08-11T10:01:00.000Z",
      donor_name: "Private Donor",
      donor_email: "private-donor@example.org"
    });

    const list = await worker.fetch(new Request(
      "https://example.org/api/settings/stripe/acknowledgments",
      { headers: { Authorization: "Bearer test-token" } }
    ), env(db));
    expect(list.status).toBe(200);
    const body = await list.json() as Record<string, unknown>;
    expect(body).toMatchObject({
      acknowledgments: [{
        id: "stripe_ack_review_fixture",
        revision: 2,
        kind: "PARTIAL_REFUND",
        status: "REVIEW",
        grossAmountCents: 5000,
        refundedAmountCents: 1000,
        netAmountCents: 4000,
        failureCode: "EMAIL_DISPATCH_UNKNOWN"
      }]
    });
    expect(JSON.stringify(body)).not.toContain("Private Donor");
    expect(JSON.stringify(body)).not.toContain("private-donor@example.org");

    const resolved = await worker.fetch(new Request(
      "https://example.org/api/settings/stripe/acknowledgments/stripe_ack_review_fixture/reconcile",
      {
        method: "POST",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ resolution: "CONFIRMED_NOT_SENT" })
      }
    ), env(db));
    expect(resolved.status).toBe(200);
    expect(db.stripeAcknowledgmentDeliveries[0]).toMatchObject({ status: "FAILED", retry_safe: 1 });
    expect(db.audits).toContainEqual(expect.objectContaining({
      action: "STRIPE_ACKNOWLEDGMENT_RECONCILED",
      entity_id: "stripe_ack_review_fixture"
    }));

    db.sessionUser = { id: "user_admin", email: "admin@example.org", name: "Admin", role: "ADMIN" };
    const forbidden = await worker.fetch(new Request(
      "https://example.org/api/settings/stripe/acknowledgments",
      { headers: { Authorization: "Bearer test-token" } }
    ), env(db));
    expect(forbidden.status).toBe(403);
  });

  it("keeps legacy Stripe subscription adoption owner-only and validates it before Stripe", async () => {
    const db = new InMemoryD1();
    const adopt = (body: unknown) => worker.fetch(new Request(
      "https://example.org/api/settings/stripe/legacy-subscriptions/adopt",
      {
        method: "POST",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify(body)
      }
    ), env(db, { STRIPE_MOCK_MODE: "1" }));

    db.sessionUser = { id: "user_admin", email: "admin@example.org", name: "Admin", role: "ADMIN" };
    expect((await adopt({ subscriptionId: "sub_LegacyFixture1", backfillYear: 2026 })).status).toBe(403);

    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    const invalidId = await adopt({ subscriptionId: "cus_not_a_subscription", backfillYear: 2026 });
    expect(invalidId.status).toBe(400);
    await expect(invalidId.json()).resolves.toEqual({ error: "invalid_stripe_subscription_id" });
    const invalidYear = await adopt({ subscriptionId: "sub_LegacyFixture1", backfillYear: "2026" });
    expect(invalidYear.status).toBe(400);
    await expect(invalidYear.json()).resolves.toEqual({ error: "invalid_backfill_year" });
    const mock = await adopt({ subscriptionId: "sub_LegacyFixture1", backfillYear: 2026 });
    expect(mock.status).toBe(503);
    await expect(mock.json()).resolves.toEqual({ error: "stripe_legacy_adoption_unavailable" });
  });

  it("rejects invalid replacements before calling Cloudflare", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const response = await worker.fetch(
        new Request("https://example.org/api/settings/stripe", {
          method: "POST",
          headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
          body: JSON.stringify({ restrictedKey: "rk_live_wrong" })
        }),
        env(db, {
          APP_ENV: "staging",
          CLOUDFLARE_ACCOUNT_ID: "account",
          CLOUDFLARE_API_TOKEN: "writer-token",
          CLOUDFLARE_SCRIPT_NAME: "worker"
        })
      );
      expect(response.status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects blanking a configured organization value and reports a save with no edits", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const configured = {
      APP_ENV: "staging",
      CLOUDFLARE_ACCOUNT_ID: "account",
      CLOUDFLARE_API_TOKEN: "writer-token",
      CLOUDFLARE_SCRIPT_NAME: "worker",
      STRIPE_US_LEGAL_NAME: "Example Nonprofit",
      STRIPE_US_EIN: "12-3456789",
      STRIPE_US_TIME_ZONE: "America/New_York",
      STRIPE_US_PHONE: "+1 555 010 0100",
      STRIPE_US_WEBSITE: "https://example.org",
      STRIPE_US_MAILING_ADDRESS: "100 Test Avenue\nNew York, NY 10001, USA",
      STRIPE_US_SIGNER_NAME: "Test Signer",
      STRIPE_US_SIGNER_TITLE: "Treasurer"
    };
    const submitted = {
      legalName: "Example Nonprofit",
      ein: "12-3456789",
      timeZone: "America/New_York",
      organizationPhone: "+1 555 010 0100",
      organizationWebsite: "https://example.org",
      organizationMailingAddress: "100 Test Avenue\nNew York, NY 10001, USA",
      signerName: "Test Signer",
      signerTitle: "Treasurer"
    };
    const save = async (body: Record<string, string>) => worker.fetch(
      new Request("https://example.org/api/settings/stripe", {
        method: "POST",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify(body)
      }),
      env(db, configured)
    );
    try {
      const blanked = await save({ ...submitted, organizationWebsite: "" });
      expect(blanked.status).toBe(400);
      await expect(blanked.json()).resolves.toMatchObject({ error: "blank_us_website" });

      const unchanged = await save(submitted);
      expect(unchanged.status).toBe(400);
      await expect(unchanged.json()).resolves.toMatchObject({ error: "no_stripe_credentials_supplied" });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(db.audits.find((row) => row.action === "STRIPE_CREDENTIALS_UPDATED")).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("still rotates a credential for a client that never sends the organization fields", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ success: true }), {
      headers: { "Content-Type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const response = await worker.fetch(
        new Request("https://example.org/api/settings/stripe", {
          method: "POST",
          headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
          body: JSON.stringify({ restrictedKey: "rk_test_rotated_private" })
        }),
        env(db, {
          APP_ENV: "staging",
          CLOUDFLARE_ACCOUNT_ID: "account",
          CLOUDFLARE_API_TOKEN: "writer-token",
          CLOUDFLARE_SCRIPT_NAME: "worker",
          STRIPE_US_LEGAL_NAME: "Example Nonprofit",
          STRIPE_US_EIN: "12-3456789",
          STRIPE_US_TIME_ZONE: "America/New_York",
          STRIPE_US_PHONE: "+1 555 010 0100",
          STRIPE_US_WEBSITE: "https://example.org",
          STRIPE_US_MAILING_ADDRESS: "100 Test Avenue\nNew York, NY 10001, USA",
          STRIPE_US_SIGNER_NAME: "Test Signer",
          STRIPE_US_SIGNER_TITLE: "Treasurer"
        })
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        ok: true,
        updated: ["STRIPE_RESTRICTED_KEY"],
        deleted: []
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("writes valid replacements through the bulk writer and audits names only", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ success: true }), {
      headers: { "Content-Type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const response = await worker.fetch(
        new Request("https://example.org/api/settings/stripe", {
          method: "POST",
          headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
          body: JSON.stringify({
            restrictedKey: "rk_test_new_private",
            publishableKey: "pk_test_new_private",
            timeZone: "America/Chicago"
          })
        }),
        env(db, {
          APP_ENV: "staging",
          CLOUDFLARE_ACCOUNT_ID: "account",
          CLOUDFLARE_API_TOKEN: "writer-token",
          CLOUDFLARE_SCRIPT_NAME: "worker"
        })
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        ok: true,
        updated: ["STRIPE_RESTRICTED_KEY", "STRIPE_PUBLISHABLE_KEY", "STRIPE_US_TIME_ZONE"],
        deleted: []
      });
      const audit = db.audits.find((row) => row.action === "STRIPE_CREDENTIALS_UPDATED");
      expect(JSON.parse(String(audit?.metadata_json))).toEqual({
        updated: ["STRIPE_RESTRICTED_KEY", "STRIPE_PUBLISHABLE_KEY", "STRIPE_US_TIME_ZONE"],
        deleted: []
      });
      expect(JSON.stringify(audit)).not.toContain("rk_test_new_private");
      expect(JSON.stringify(audit)).not.toContain("America/Chicago");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stages, promotes, and cancels webhook secrets with value-free audits", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ success: true }), {
      headers: { "Content-Type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);
    const base = {
      APP_ENV: "staging",
      CLOUDFLARE_ACCOUNT_ID: "account",
      CLOUDFLARE_API_TOKEN: "writer-token",
      CLOUDFLARE_SCRIPT_NAME: "worker",
      STRIPE_WEBHOOK_SECRET: "whsec_active_private"
    };
    try {
      const stage = await worker.fetch(new Request("https://example.org/api/settings/stripe/webhook-secret/stage", {
        method: "POST",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ webhookSecretNext: "whsec_next_private" })
      }), env(db, base));
      expect(stage.status).toBe(200);

      db.stripeWebhookEvents.push({
        id: "evt_verified_next",
        event_type: "checkout.session.completed",
        livemode: 0,
        status: "PROCESSED",
        verified_secret_slot: "NEXT",
        verified_secret_generation: await sha256Hex(utf8Bytes("whsec_next_private")),
        received_at: new Date().toISOString()
      });

      const promote = await worker.fetch(new Request("https://example.org/api/settings/stripe/webhook-secret/promote", {
        method: "POST",
        headers: { Authorization: "Bearer test-token" }
      }), env(db, { ...base, STRIPE_WEBHOOK_SECRET_NEXT: "whsec_next_private" }));
      expect(promote.status).toBe(200);

      const cancel = await worker.fetch(new Request("https://example.org/api/settings/stripe/webhook-secret/cancel", {
        method: "POST",
        headers: { Authorization: "Bearer test-token" }
      }), env(db, { ...base, STRIPE_WEBHOOK_SECRET_NEXT: "whsec_next_private" }));
      expect(cancel.status).toBe(200);

      const bodies = fetchMock.mock.calls.map((call) => JSON.parse(String((call[1] as RequestInit).body)).secrets);
      expect(bodies[0]).toEqual({
        STRIPE_WEBHOOK_SECRET_NEXT: { type: "secret_text", name: "STRIPE_WEBHOOK_SECRET_NEXT", text: "whsec_next_private" }
      });
      expect(bodies[1]).toEqual({
        STRIPE_WEBHOOK_SECRET: { type: "secret_text", name: "STRIPE_WEBHOOK_SECRET", text: "whsec_next_private" },
        STRIPE_WEBHOOK_SECRET_NEXT: { type: "secret_text", name: "STRIPE_WEBHOOK_SECRET_NEXT", text: "whsec_active_private" }
      });
      expect(bodies[2]).toEqual({ STRIPE_WEBHOOK_SECRET_NEXT: null });
      expect(JSON.stringify(await stage.json())).not.toContain("whsec_next_private");
      expect(JSON.stringify(db.audits)).not.toContain("whsec_next_private");
      expect(db.audits.map((audit) => audit.action)).toEqual(expect.arrayContaining([
        "STRIPE_WEBHOOK_SECRET_STAGED",
        "STRIPE_WEBHOOK_SECRET_PROMOTED",
        "STRIPE_WEBHOOK_SECRET_CANCELED"
      ]));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns remote mutation success with an audit-degraded signal when the value-free audit fails", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    db.failNextAuditAction = "STRIPE_WEBHOOK_SECRET_PROMOTED";
    db.stripeWebhookEvents.push({
      id: "evt_verified_next_audit_degraded",
      event_type: "checkout.session.completed",
      livemode: 0,
      status: "PROCESSED",
      verified_secret_slot: "NEXT",
      verified_secret_generation: await sha256Hex(utf8Bytes("whsec_next_private")),
      received_at: new Date().toISOString()
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true }), {
      headers: { "Content-Type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const response = await worker.fetch(new Request(
        "https://example.org/api/settings/stripe/webhook-secret/promote",
        { method: "POST", headers: { Authorization: "Bearer test-token" } }
      ), env(db, {
        APP_ENV: "staging",
        CLOUDFLARE_ACCOUNT_ID: "account",
        CLOUDFLARE_API_TOKEN: "writer-token",
        CLOUDFLARE_SCRIPT_NAME: "worker",
        STRIPE_WEBHOOK_SECRET: "whsec_active_private",
        STRIPE_WEBHOOK_SECRET_NEXT: "whsec_next_private"
      }));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        ok: true,
        updated: ["STRIPE_WEBHOOK_SECRET", "STRIPE_WEBHOOK_SECRET_NEXT"],
        deleted: [],
        audit: "degraded"
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith(expect.objectContaining({
        event: "stripe_webhook_secret_audit_failed"
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects promotion until the staged secret verifies a recent correct-mode event", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true }), {
      headers: { "Content-Type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const response = await worker.fetch(new Request(
        "https://example.org/api/settings/stripe/webhook-secret/promote",
        { method: "POST", headers: { Authorization: "Bearer test-token" } }
      ), env(db, {
        APP_ENV: "staging",
        CLOUDFLARE_ACCOUNT_ID: "account",
        CLOUDFLARE_API_TOKEN: "writer-token",
        CLOUDFLARE_SCRIPT_NAME: "worker",
        STRIPE_WEBHOOK_SECRET: "whsec_active_private",
        STRIPE_WEBHOOK_SECRET_NEXT: "whsec_next_private"
      }));
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: "staged_webhook_secret_not_verified" });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves the active secret when promotion is missing or the atomic writer fails", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: false }), {
      status: 500,
      headers: { "Content-Type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);
    const base = {
      APP_ENV: "staging",
      CLOUDFLARE_ACCOUNT_ID: "account",
      CLOUDFLARE_API_TOKEN: "writer-token",
      CLOUDFLARE_SCRIPT_NAME: "worker",
      STRIPE_WEBHOOK_SECRET: "whsec_active_private"
    };
    try {
      const missing = await worker.fetch(new Request("https://example.org/api/settings/stripe/webhook-secret/promote", {
        method: "POST",
        headers: { Authorization: "Bearer test-token" }
      }), env(db, base));
      expect(missing.status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();

      db.stripeWebhookEvents.push({
        id: "evt_verified_next_for_failure",
        event_type: "checkout.session.completed",
        livemode: 0,
        status: "PROCESSED",
        verified_secret_slot: "NEXT",
        verified_secret_generation: await sha256Hex(utf8Bytes("whsec_next_private")),
        received_at: new Date().toISOString()
      });

      const noWriter = await worker.fetch(new Request("https://example.org/api/settings/stripe/webhook-secret/promote", {
        method: "POST",
        headers: { Authorization: "Bearer test-token" }
      }), env(db, {
        APP_ENV: "staging",
        STRIPE_WEBHOOK_SECRET: "whsec_active_private",
        STRIPE_WEBHOOK_SECRET_NEXT: "whsec_next_private"
      }));
      expect(noWriter.status).toBe(503);
      expect(fetchMock).not.toHaveBeenCalled();

      const failed = await worker.fetch(new Request("https://example.org/api/settings/stripe/webhook-secret/promote", {
        method: "POST",
        headers: { Authorization: "Bearer test-token" }
      }), env(db, { ...base, STRIPE_WEBHOOK_SECRET_NEXT: "whsec_next_private" }));
      expect(failed.status).toBe(502);
      expect(JSON.stringify(await failed.json())).not.toContain("whsec_active_private");
      expect(db.audits.find((audit) => audit.action === "STRIPE_WEBHOOK_SECRET_PROMOTED")).toBeUndefined();
      const requestPatch = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)).secrets;
      expect(requestPatch).toHaveProperty("STRIPE_WEBHOOK_SECRET", expect.objectContaining({ text: "whsec_next_private" }));
      expect(requestPatch).toHaveProperty("STRIPE_WEBHOOK_SECRET_NEXT", expect.objectContaining({ text: "whsec_active_private" }));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Wompi notification settings", () => {
  it("lets owners configure normalized notification targets for newly generated links", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };

    const putResponse = await worker.fetch(
      new Request("https://example.org/api/settings/wompi-notifications", {
        method: "PUT",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          emailsNotificacion: " TESORERIA@EXAMPLE.ORG, avisos@example.org ",
          telefonosNotificacion: " 7000-0000, +503 7123 4567 ",
          notificarTransaccionCliente: true
        })
      }),
      env(db)
    );

    expect(putResponse.status).toBe(200);
    await expect(putResponse.json()).resolves.toMatchObject({
      ok: true,
      wompiNotifications: {
        emailsNotificacion: "tesoreria@example.org,avisos@example.org",
        telefonosNotificacion: "70000000,+50371234567",
        notificarTransaccionCliente: true
      }
    });
    expect(db.settings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        key: "wompi_notification_emails",
        value: "tesoreria@example.org,avisos@example.org",
        updated_by: "user_owner"
      }),
      expect.objectContaining({
        key: "wompi_notification_phones",
        value: "70000000,+50371234567",
        updated_by: "user_owner"
      }),
      expect.objectContaining({
        key: "wompi_notify_donor_email",
        value: "true",
        updated_by: "user_owner"
      })
    ]));
    const audit = db.audits.find((row) => row.action === "WOMPI_NOTIFICATIONS_UPDATED");
    expect(audit).toMatchObject({
      entity_type: "app_setting",
      entity_id: "wompi_notifications",
      summary: "Notificaciones de Wompi actualizadas"
    });
    expect(JSON.stringify(audit)).not.toContain("tesoreria@example.org");
    expect(JSON.stringify(audit)).not.toContain("70000000");

    const getResponse = await worker.fetch(
      new Request("https://example.org/api/settings/wompi-notifications", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(db)
    );

    expect(getResponse.status).toBe(200);
    await expect(getResponse.json()).resolves.toMatchObject({
      wompiNotifications: {
        emailsNotificacion: "tesoreria@example.org,avisos@example.org",
        telefonosNotificacion: "70000000,+50371234567",
        notificarTransaccionCliente: true
      }
    });
  });

  it.each([
    [
      "a malformed email list",
      {
        emailsNotificacion: "tesoreria@example.org,correo-invalido",
        telefonosNotificacion: "",
        notificarTransaccionCliente: false
      }
    ],
    [
      "a malformed phone list",
      {
        emailsNotificacion: "",
        telefonosNotificacion: "7000-ABCD",
        notificarTransaccionCliente: false
      }
    ],
    [
      "a non-boolean donor notification flag",
      {
        emailsNotificacion: "",
        telefonosNotificacion: "",
        notificarTransaccionCliente: "true"
      }
    ]
  ])("rejects %s without changing settings", async (_description, body) => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };

    const response = await worker.fetch(
      new Request("https://example.org/api/settings/wompi-notifications", {
        method: "PUT",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body)
      }),
      env(db)
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid_wompi_notifications"
    });
    expect(db.settings).toHaveLength(0);
  });

  it("keeps Wompi notification settings owner-only", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_admin", email: "admin@example.org", name: "Admin", role: "ADMIN" };

    const response = await worker.fetch(
      new Request("https://example.org/api/settings/wompi-notifications", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(db)
    );

    expect(response.status).toBe(403);
  });
});

describe("email template settings", () => {
  const salvadoranTemplates = {
    dteReceipt: {
      subject: "  CDE {{numeroControl}} actualizado  ",
      body: "  Entrega {{monto}}.  "
    },
    dteInvalidation: {
      subject: "CDE {{numeroControl}} invalidado",
      body: "Estado {{estado}}."
    }
  };
  const unitedStatesTemplates = {
    stripeAcknowledgment: { subject: "Constancia inmediata v2", body: "Gracias, {{donante}}." },
    stripeRefund: { subject: "Corrección v2", body: "Monto neto {{montoNeto}}." },
    stripeAnnualStatement: { subject: "Constancia anual v2", body: "Total {{totalNeto}}." }
  };

  it("rejects legacy unscoped replacement and leaves settings and audit unchanged", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    db.settings.push({
      key: "email_templates_json",
      value: JSON.stringify(DEFAULT_EMAIL_TEMPLATES),
      updated_by: "previous_owner"
    });
    const settingsBefore = structuredClone(db.settings);

    const response = await putEmailTemplates(db, {
      templates: DEFAULT_EMAIL_TEMPLATES
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "email_templates_reload_required"
    });
    expect(db.settings).toEqual(settingsBefore);
    expect(db.audits).toHaveLength(0);
  });

  it("returns a reload conflict for malformed stored JSON without writing or auditing", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    db.settings.push({ key: "email_templates_json", value: "{malformed", updated_by: "previous_owner" });
    const settingsBefore = structuredClone(db.settings);

    const response = await putEmailTemplates(db, {
      scope: "SV_CDE",
      templates: salvadoranTemplates
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "email_templates_reload_required"
    });
    expect(db.settings).toEqual(settingsBefore);
    expect(db.audits).toHaveLength(0);
  });

  it("returns a reload conflict for non-object stored JSON without writing or auditing", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    db.settings.push({
      key: "email_templates_json",
      value: JSON.stringify(["not", "template settings"]),
      updated_by: "previous_owner"
    });
    const settingsBefore = structuredClone(db.settings);

    const response = await putEmailTemplates(db, {
      scope: "SV_CDE",
      templates: salvadoranTemplates
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "email_templates_reload_required"
    });
    expect(db.settings).toEqual(settingsBefore);
    expect(db.audits).toHaveLength(0);
  });

  it("lets the first Salvadoran save complete a legacy two-template row and persists all five templates", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    db.settings.push({
      key: "email_templates_json",
      value: JSON.stringify({
        dteReceipt: DEFAULT_EMAIL_TEMPLATES.dteReceipt,
        dteInvalidation: DEFAULT_EMAIL_TEMPLATES.dteInvalidation
      }),
      updated_by: "legacy_owner"
    });

    const response = await putEmailTemplates(db, {
      scope: "SV_CDE",
      templates: salvadoranTemplates
    });

    expect(response.status).toBe(200);
    const saved = await response.json() as {
      emailTemplates: { templates: Record<string, { subject: string; body: string }> };
    };
    expect(saved.emailTemplates.templates).toEqual({
      dteReceipt: { subject: "CDE {{numeroControl}} actualizado", body: "Entrega {{monto}}." },
      dteInvalidation: salvadoranTemplates.dteInvalidation,
      stripeAcknowledgment: DEFAULT_EMAIL_TEMPLATES.stripeAcknowledgment,
      stripeRefund: DEFAULT_EMAIL_TEMPLATES.stripeRefund,
      stripeAnnualStatement: DEFAULT_EMAIL_TEMPLATES.stripeAnnualStatement
    });
    expect(db.audits).toHaveLength(1);
    expect(db.audits.map((audit) => JSON.parse(String(audit.metadata_json)))).toEqual([
      { scope: "SV_CDE", types: ["dteReceipt", "dteInvalidation"] }
    ]);

    const freshGet = await worker.fetch(
      new Request("https://example.org/api/settings/email-templates", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(db)
    );

    expect(freshGet.status).toBe(200);
    await expect(freshGet.json()).resolves.toMatchObject({
      emailTemplates: {
        templates: {
          dteReceipt: { subject: "CDE {{numeroControl}} actualizado", body: "Entrega {{monto}}." },
          dteInvalidation: salvadoranTemplates.dteInvalidation,
          stripeAcknowledgment: DEFAULT_EMAIL_TEMPLATES.stripeAcknowledgment,
          stripeRefund: DEFAULT_EMAIL_TEMPLATES.stripeRefund,
          stripeAnnualStatement: DEFAULT_EMAIL_TEMPLATES.stripeAnnualStatement
        }
      }
    });
  });

  it("preserves a valid U.S. customization while completing missing U.S. templates on the first Salvadoran save", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    const customRefund = { subject: "Corrección personalizada", body: "Monto neto {{montoNeto}}." };
    db.settings.push({
      key: "email_templates_json",
      value: JSON.stringify({
        dteReceipt: DEFAULT_EMAIL_TEMPLATES.dteReceipt,
        dteInvalidation: DEFAULT_EMAIL_TEMPLATES.dteInvalidation,
        stripeRefund: customRefund
      }),
      updated_by: "legacy_owner"
    });

    const response = await putEmailTemplates(db, {
      scope: "SV_CDE",
      templates: salvadoranTemplates
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      emailTemplates: {
        templates: {
          dteReceipt: { subject: "CDE {{numeroControl}} actualizado", body: "Entrega {{monto}}." },
          stripeRefund: customRefund,
          stripeAcknowledgment: DEFAULT_EMAIL_TEMPLATES.stripeAcknowledgment,
          stripeAnnualStatement: DEFAULT_EMAIL_TEMPLATES.stripeAnnualStatement
        }
      }
    });
  });

  it("returns a reload conflict for an invalid untouched scope without overwriting it", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    const stored = {
      ...DEFAULT_EMAIL_TEMPLATES,
      stripeRefund: { subject: "Corrección personalizada", body: "   " }
    };
    db.settings.push({ key: "email_templates_json", value: JSON.stringify(stored), updated_by: "previous_owner" });
    const settingsBefore = structuredClone(db.settings);

    const response = await putEmailTemplates(db, {
      scope: "SV_CDE",
      templates: salvadoranTemplates
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "email_templates_reload_required"
    });
    expect(db.settings).toEqual(settingsBefore);
    expect(db.audits).toHaveLength(0);
  });

  it("returns a reload conflict when a legacy writer installs an explicitly invalid U.S. template after preflight", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    db.settings.push({
      key: "email_templates_json",
      value: JSON.stringify(DEFAULT_EMAIL_TEMPLATES),
      updated_by: "previous_owner"
    });
    const legacyRaw = JSON.stringify({
      dteReceipt: DEFAULT_EMAIL_TEMPLATES.dteReceipt,
      dteInvalidation: DEFAULT_EMAIL_TEMPLATES.dteInvalidation,
      stripeRefund: { subject: "Corrección dañada", body: "   " }
    });
    let signalBatchReached!: () => void;
    let releaseBatch!: () => void;
    const batchReached = new Promise<void>((resolve) => {
      signalBatchReached = resolve;
    });
    const batchReleased = new Promise<void>((resolve) => {
      releaseBatch = resolve;
    });
    db.beforeEmailTemplateBatch = async () => {
      db.beforeEmailTemplateBatch = null;
      signalBatchReached();
      await batchReleased;
    };

    const responsePromise = putEmailTemplates(db, {
      scope: "SV_CDE",
      templates: salvadoranTemplates
    });
    await batchReached;
    const setting = db.settings.find((row) => row.key === "email_templates_json")!;
    setting.value = legacyRaw;
    setting.updated_by = "legacy_worker";
    releaseBatch();
    const response = await responsePromise;

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "email_templates_reload_required"
    });
    expect(db.settings).toContainEqual(expect.objectContaining({
      key: "email_templates_json",
      value: legacyRaw,
      updated_by: "legacy_worker"
    }));
    expect(db.audits).toHaveLength(0);
  });

  it("retries a changed valid snapshot and preserves the intervening opposite-scope update", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    db.settings.push({
      key: "email_templates_json",
      value: JSON.stringify(DEFAULT_EMAIL_TEMPLATES),
      updated_by: "previous_owner"
    });
    const concurrentRefund = { subject: "Corrección concurrente", body: "Monto neto {{montoNeto}}." };
    db.beforeEmailTemplateBatch = () => {
      db.beforeEmailTemplateBatch = null;
      const setting = db.settings.find((row) => row.key === "email_templates_json")!;
      setting.value = JSON.stringify({
        ...DEFAULT_EMAIL_TEMPLATES,
        stripeRefund: concurrentRefund
      });
      setting.updated_by = "concurrent_owner";
    };

    const response = await putEmailTemplates(db, {
      scope: "SV_CDE",
      templates: salvadoranTemplates
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      emailTemplates: {
        templates: {
          dteReceipt: { subject: "CDE {{numeroControl}} actualizado" },
          stripeRefund: concurrentRefund
        }
      }
    });
    expect(db.emailTemplateBatchCount).toBe(2);
    expect(db.audits).toHaveLength(1);
  });

  it("bounds repeated valid snapshot contention and returns a reload conflict", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    db.settings.push({
      key: "email_templates_json",
      value: JSON.stringify(DEFAULT_EMAIL_TEMPLATES),
      updated_by: "previous_owner"
    });
    db.beforeEmailTemplateBatch = () => {
      const setting = db.settings.find((row) => row.key === "email_templates_json")!;
      const current = JSON.parse(String(setting.value)) as typeof DEFAULT_EMAIL_TEMPLATES;
      setting.value = JSON.stringify({
        ...current,
        stripeRefund: {
          subject: `Corrección concurrente ${db.emailTemplateBatchCount}`,
          body: "Monto neto {{montoNeto}}."
        }
      });
      setting.updated_by = "concurrent_owner";
    };

    const response = await putEmailTemplates(db, {
      scope: "SV_CDE",
      templates: salvadoranTemplates
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "email_templates_reload_required"
    });
    expect(db.emailTemplateBatchCount).toBe(3);
    const stored = JSON.parse(String(db.settings[0]?.value)) as typeof DEFAULT_EMAIL_TEMPLATES;
    expect(stored.dteReceipt).toEqual(DEFAULT_EMAIL_TEMPLATES.dteReceipt);
    expect(db.audits).toHaveLength(0);
  });

  it("repairs invalid values inside the submitted scope and preserves valid opposite-scope values", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    const stored = {
      ...DEFAULT_EMAIL_TEMPLATES,
      dteReceipt: { subject: "", body: "valor dañado" },
      stripeRefund: { subject: "Corrección personalizada", body: "Monto neto {{montoNeto}}." }
    };
    db.settings.push({ key: "email_templates_json", value: JSON.stringify(stored), updated_by: "previous_owner" });

    const response = await putEmailTemplates(db, {
      scope: "SV_CDE",
      templates: salvadoranTemplates
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      emailTemplates: {
        templates: {
          dteReceipt: { subject: "CDE {{numeroControl}} actualizado", body: "Entrega {{monto}}." },
          stripeRefund: stored.stripeRefund
        }
      }
    });
  });

  it("lets owners edit subject and body templates for each email type", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };

    const salvadoranResponse = await putEmailTemplates(db, {
      scope: "SV_CDE",
      templates: {
        dteReceipt: {
          subject: "CDE {{numeroControl}} emitido",
          body: "Estimado {{donante}}, se emitió {{numeroControl}} por {{monto}}."
        },
        dteInvalidation: {
          subject: "CDE {{numeroControl}} invalidado",
          body: "El CDE {{numeroControl}} quedó {{estado}}."
        }
      }
    });
    expect(salvadoranResponse.status).toBe(200);

    const response = await putEmailTemplates(db, {
      scope: "US_STRIPE",
      templates: {
        stripeAcknowledgment: {
          subject: "Constancia inmediata para {{donante}}",
          body: "Gracias por su entrega de {{monto}} a {{nombreLegal}}."
        },
        stripeRefund: {
          subject: "{{tipoConstancia}} para {{donante}}",
          body: "El monto neto reconocido es {{montoNeto}}."
        },
        stripeAnnualStatement: {
          subject: "Constancia anual {{anio}} para {{donante}}",
          body: "Adjuntamos el resumen de {{descripcionDonaciones}} por {{totalNeto}}."
        }
      }
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      emailTemplates: {
        definitions: [
          expect.objectContaining({ type: "dteReceipt", label: "Envío de comprobante" }),
          expect.objectContaining({ type: "dteInvalidation", label: "Invalidación de comprobante" }),
          expect.objectContaining({ type: "stripeAcknowledgment", scope: "US_STRIPE", label: "Constancia inmediata" }),
          expect.objectContaining({ type: "stripeRefund", scope: "US_STRIPE", label: "Corrección o revocación por reembolso" }),
          expect.objectContaining({ type: "stripeAnnualStatement", scope: "US_STRIPE", label: "Constancia anual" })
        ],
        placeholders: expect.arrayContaining(["{{numeroControl}}", "{{donante}}", "{{monto}}"]),
        templates: {
          dteReceipt: {
            subject: "CDE {{numeroControl}} emitido",
            body: "Estimado {{donante}}, se emitió {{numeroControl}} por {{monto}}."
          },
          dteInvalidation: {
            subject: "CDE {{numeroControl}} invalidado",
            body: "El CDE {{numeroControl}} quedó {{estado}}."
          },
          stripeAcknowledgment: {
            subject: "Constancia inmediata para {{donante}}",
            body: "Gracias por su entrega de {{monto}} a {{nombreLegal}}."
          },
          stripeRefund: {
            subject: "{{tipoConstancia}} para {{donante}}",
            body: "El monto neto reconocido es {{montoNeto}}."
          },
          stripeAnnualStatement: {
            subject: "Constancia anual {{anio}} para {{donante}}",
            body: "Adjuntamos el resumen de {{descripcionDonaciones}} por {{totalNeto}}."
          }
        }
      }
    });
    expect(db.settings).toContainEqual(expect.objectContaining({
      key: "email_templates_json",
      updated_by: "user_owner"
    }));
    expect(db.audits).toContainEqual(expect.objectContaining({
      action: "EMAIL_TEMPLATES_UPDATED",
      entity_type: "app_setting",
      entity_id: "email_templates_json"
    }));

    const getResponse = await worker.fetch(
      new Request("https://example.org/api/settings/email-templates", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(db)
    );

    expect(getResponse.status).toBe(200);
    await expect(getResponse.json()).resolves.toMatchObject({
      emailTemplates: {
        templates: {
          dteReceipt: { subject: "CDE {{numeroControl}} emitido" },
          dteInvalidation: { subject: "CDE {{numeroControl}} invalidado" },
          stripeAcknowledgment: { subject: "Constancia inmediata para {{donante}}" },
          stripeRefund: { subject: "{{tipoConstancia}} para {{donante}}" },
          stripeAnnualStatement: { subject: "Constancia anual {{anio}} para {{donante}}" }
        }
      }
    });
  });

  it("writes only the submitted country group and keeps what the other owner just saved", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };

    // Propietario 2 guarda EE. UU. mientras el panel de propietario 1 sigue abierto con
    // la copia anterior.
    const usResponse = await putEmailTemplates(db, {
      scope: "US_STRIPE",
      templates: {
        stripeAcknowledgment: { subject: "Constancia inmediata v2", body: "Gracias, {{donante}}." },
        stripeRefund: { subject: "Corrección v2", body: "Monto neto {{montoNeto}}." },
        stripeAnnualStatement: { subject: "Constancia anual v2", body: "Total {{totalNeto}}." }
      }
    });

    expect(usResponse.status).toBe(200);

    // Propietario 1 guarda El Salvador sin haber visto la escritura de propietario 2.
    const svResponse = await putEmailTemplates(db, {
      scope: "SV_CDE",
      templates: {
        dteReceipt: { subject: "CDE {{numeroControl}} emitido", body: "Se emitió {{numeroControl}}." },
        dteInvalidation: { subject: "CDE {{numeroControl}} invalidado", body: "Quedó {{estado}}." }
      }
    });

    expect(svResponse.status).toBe(200);
    await expect(svResponse.json()).resolves.toMatchObject({
      emailTemplates: {
        templates: {
          dteReceipt: { subject: "CDE {{numeroControl}} emitido" },
          dteInvalidation: { subject: "CDE {{numeroControl}} invalidado" },
          stripeAcknowledgment: { subject: "Constancia inmediata v2", body: "Gracias, {{donante}}." },
          stripeRefund: { subject: "Corrección v2" },
          stripeAnnualStatement: { subject: "Constancia anual v2" }
        }
      }
    });
    // Con el guardado por país, la fila de auditoría es el único registro de quién cambió
    // qué grupo de correspondencia fiscal.
    expect(db.audits.map((audit) => ({
      actorId: audit.actor_id,
      ...JSON.parse(String(audit.metadata_json))
    }))).toEqual([
      {
        actorId: "user_owner",
        scope: "US_STRIPE",
        types: ["stripeAcknowledgment", "stripeRefund", "stripeAnnualStatement"]
      },
      {
        actorId: "user_owner",
        scope: "SV_CDE",
        types: ["dteReceipt", "dteInvalidation"]
      }
    ]);
  });

  it("preserves concurrent Salvadoran and U.S. saves after both requests read the same baseline", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    db.settings.push({
      key: "email_templates_json",
      value: JSON.stringify(DEFAULT_EMAIL_TEMPLATES),
      updated_by: "previous_owner"
    });
    let settingReads = 0;
    let releaseReads!: () => void;
    const bothRequestsRead = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    db.beforeSettingRead = async () => {
      settingReads += 1;
      if (settingReads === 2) releaseReads();
      await bothRequestsRead;
    };

    const [svResponse, usResponse] = await Promise.all([
      putEmailTemplates(db, { scope: "SV_CDE", templates: salvadoranTemplates }),
      putEmailTemplates(db, { scope: "US_STRIPE", templates: unitedStatesTemplates })
    ]);
    db.beforeSettingRead = null;

    expect([svResponse.status, usResponse.status]).toEqual([200, 200]);
    const stored = JSON.parse(String(db.settings.find((row) => row.key === "email_templates_json")?.value));
    expect(stored).toMatchObject({
      dteReceipt: { subject: "CDE {{numeroControl}} actualizado" },
      stripeAcknowledgment: { subject: "Constancia inmediata v2" },
      stripeRefund: { subject: "Corrección v2" },
      stripeAnnualStatement: { subject: "Constancia anual v2" }
    });
    expect(db.audits.map((audit) => JSON.parse(String(audit.metadata_json)).scope).sort()).toEqual([
      "SV_CDE",
      "US_STRIPE"
    ]);
  });

  it("does not persist the settings mutation when the matching audit insert fails", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    const stored = {
      ...DEFAULT_EMAIL_TEMPLATES,
      stripeRefund: { subject: "Corrección personalizada", body: "Monto neto {{montoNeto}}." }
    };
    db.settings.push({ key: "email_templates_json", value: JSON.stringify(stored), updated_by: "previous_owner" });
    const settingsBefore = structuredClone(db.settings);
    db.failNextAuditAction = "EMAIL_TEMPLATES_UPDATED";
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const response = await putEmailTemplates(db, {
        scope: "SV_CDE",
        templates: salvadoranTemplates
      });

      expect(response.status).toBe(500);
      expect(db.settings).toEqual(settingsBefore);
      expect(db.audits).toHaveLength(0);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("still validates the submitted group when the save is scoped", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };

    const blankBody = await putEmailTemplates(db, {
      scope: "US_STRIPE",
      templates: {
        stripeAcknowledgment: { subject: "Constancia inmediata", body: "   " },
        stripeRefund: { subject: "Corrección", body: "Monto neto {{montoNeto}}." },
        stripeAnnualStatement: { subject: "Constancia anual", body: "Total {{totalNeto}}." }
      }
    });

    expect(blankBody.status).toBe(400);
    await expect(blankBody.json()).resolves.toMatchObject({
      error: "invalid_email_templates",
      message: "Complete asunto y cuerpo para: Constancia inmediata."
    });

    const badSubject = await putEmailTemplates(db, {
      scope: "SV_CDE",
      templates: {
        dteReceipt: { subject: "Asunto\r\ninyectado", body: "Se emitió {{numeroControl}}." },
        dteInvalidation: { subject: "CDE invalidado", body: "Quedó {{estado}}." }
      }
    });

    expect(badSubject.status).toBe(400);
    await expect(badSubject.json()).resolves.toMatchObject({ error: "invalid_email_templates" });

    // Una plantilla del grupo enviado que falta tampoco puede colarse con el valor guardado.
    const missingTemplate = await putEmailTemplates(db, {
      scope: "SV_CDE",
      templates: {
        dteReceipt: { subject: "CDE emitido", body: "Se emitió {{numeroControl}}." }
      }
    });

    expect(missingTemplate.status).toBe(400);
    await expect(missingTemplate.json()).resolves.toMatchObject({
      message: "Complete la plantilla: Invalidación de comprobante."
    });

    expect(db.settings).not.toContainEqual(expect.objectContaining({ key: "email_templates_json" }));
  });

  it("rejects an unrecognized scope instead of falling back to a full replace", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };

    const response = await putEmailTemplates(db, {
      scope: "SV",
      templates: {
        dteReceipt: { subject: "CDE emitido", body: "Se emitió {{numeroControl}}." },
        dteInvalidation: { subject: "CDE invalidado", body: "Quedó {{estado}}." }
      }
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid_email_templates",
      message: "Grupo de plantillas de correo no reconocido."
    });
    expect(db.settings).not.toContainEqual(expect.objectContaining({ key: "email_templates_json" }));
  });
});

async function putEmailTemplates(db: InMemoryD1, body: unknown): Promise<Response> {
  return worker.fetch(
    new Request("https://example.org/api/settings/email-templates", {
      method: "PUT",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    }),
    env(db)
  );
}

describe("email sender setting", () => {
  it("lets owners customize and read back the visible sender name and Reply-To address", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };

    const putResponse = await worker.fetch(
      new Request("https://example.org/api/settings/email-sender", {
        method: "PUT",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          senderName: "  Fundación Misión ExampleOrganization  ",
          replyToAddress: "  LEGACY-CONTACT-7@EXAMPLE.COM  "
        })
      }),
      env(db, { EMAIL_FROM: "legacy-contact-4@example.com" })
    );

    expect(putResponse.status).toBe(200);
    await expect(putResponse.json()).resolves.toMatchObject({
      ok: true,
      emailSender: {
        senderName: "Fundación Misión ExampleOrganization",
        senderAddress: "legacy-contact-4@example.com",
        replyToAddress: "legacy-contact-7@example.com"
      }
    });
    expect(db.settings).toContainEqual(expect.objectContaining({
      key: "email_sender_name",
      value: "Fundación Misión ExampleOrganization",
      updated_by: "user_owner"
    }));
    expect(db.settings).toContainEqual(expect.objectContaining({
      key: "email_reply_to",
      value: "legacy-contact-7@example.com",
      updated_by: "user_owner"
    }));
    const senderAudit = db.audits.find((row) => row.action === "EMAIL_SENDER_UPDATED");
    expect(senderAudit).toMatchObject({
      action: "EMAIL_SENDER_UPDATED",
      entity_type: "app_setting",
      entity_id: "email_sender_identity"
    });
    expect(JSON.parse(String(senderAudit?.metadata_json))).toEqual({
      senderName: "Fundación Misión ExampleOrganization",
      replyToConfigured: true
    });

    const getResponse = await worker.fetch(
      new Request("https://example.org/api/settings/email-sender", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(db, { EMAIL_FROM: "legacy-contact-4@example.com" })
    );

    expect(getResponse.status).toBe(200);
    await expect(getResponse.json()).resolves.toMatchObject({
      emailSender: {
        senderName: "Fundación Misión ExampleOrganization",
        senderAddress: "legacy-contact-4@example.com",
        replyToAddress: "legacy-contact-7@example.com"
      }
    });
  });

  it("allows an owner to clear Reply-To so replies use the active sender address", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    db.settings.push(
      { key: "email_sender_name", value: "ExamplePerson5" },
      { key: "email_reply_to", value: "legacy-contact-7@example.com" }
    );

    const response = await worker.fetch(
      new Request("https://example.org/api/settings/email-sender", {
        method: "PUT",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          senderName: "ExamplePerson5",
          replyToAddress: "   "
        })
      }),
      env(db, { EMAIL_FROM: "legacy-contact-4@example.com" })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      emailSender: {
        senderName: "ExamplePerson5",
        senderAddress: "legacy-contact-4@example.com",
        replyToAddress: ""
      }
    });
    expect(db.settings).toContainEqual(expect.objectContaining({
      key: "email_reply_to",
      value: ""
    }));
  });

  it("preserves Reply-To when an older client updates only the visible sender name", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    db.settings.push({ key: "email_reply_to", value: "legacy-contact-7@example.com" });

    const response = await worker.fetch(
      new Request("https://example.org/api/settings/email-sender", {
        method: "PUT",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ senderName: "ExamplePerson5" })
      }),
      env(db, { EMAIL_FROM: "legacy-contact-4@example.com" })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      emailSender: {
        senderName: "ExamplePerson5",
        replyToAddress: "legacy-contact-7@example.com"
      }
    });
    expect(db.settings).toContainEqual(expect.objectContaining({
      key: "email_reply_to",
      value: "legacy-contact-7@example.com"
    }));
  });

  it.each([
    ["an empty name", "   "],
    ["a C0 control character", "Iglesia\r\nBcc: attacker@example.org"],
    ["a leading C0 control character", "\tIglesia"],
    ["a trailing C0 control character", "Iglesia\r"],
    ["a C1 control character", "Iglesia\u0085Bcc: attacker@example.org"],
    ["a name longer than 80 characters", "A".repeat(81)]
  ])("rejects %s in the visible sender name", async (_description, senderName) => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };

    const response = await worker.fetch(
      new Request("https://example.org/api/settings/email-sender", {
        method: "PUT",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ senderName })
      }),
      env(db, { EMAIL_FROM: "legacy-contact-4@example.com" })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid_email_sender"
    });
    expect(db.settings).toHaveLength(0);
  });

  it.each([
    ["an invalid address", "not-an-email"],
    ["multiple addresses", "one@example.org, two@example.org"],
    ["a header injection attempt", "replies@example.org\r\nBcc: attacker@example.org"],
    ["an address longer than 254 characters", `${"a".repeat(243)}@example.org`],
    ["a non-string value", ["replies@example.org"]]
  ])("rejects %s in Reply-To", async (_description, replyToAddress) => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };

    const response = await worker.fetch(
      new Request("https://example.org/api/settings/email-sender", {
        method: "PUT",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          senderName: "ExamplePerson5",
          replyToAddress
        })
      }),
      env(db, { EMAIL_FROM: "legacy-contact-4@example.com" })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid_email_sender"
    });
    expect(db.settings).toHaveLength(0);
  });

  it("uses the branding fallback and keeps the endpoint owner-only", async () => {
    const db = new InMemoryD1();
    db.settings.push({ key: "branding_display_name", value: "Iglesia Central" });
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };

    const ownerResponse = await worker.fetch(
      new Request("https://example.org/api/settings/email-sender", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(db, { EMAIL_FROM: "  legacy-contact-4@example.com  " })
    );

    await expect(ownerResponse.json()).resolves.toMatchObject({
      emailSender: {
        senderName: "Iglesia Central",
        senderAddress: "legacy-contact-4@example.com",
        replyToAddress: ""
      }
    });

    db.sessionUser = { id: "user_admin", email: "admin@example.org", name: "Admin", role: "ADMIN" };
    const adminResponse = await worker.fetch(
      new Request("https://example.org/api/settings/email-sender", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(db)
    );

    expect(adminResponse.status).toBe(403);
  });
});

describe("alert email setting", () => {
  it("lets owners configure and read back the operational alert recipient", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };

    const putResponse = await worker.fetch(
      new Request("https://example.org/api/settings/alert-email", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ alertEmail: "owner@example.org" })
      }),
      env(db)
    );

    expect(putResponse.status).toBe(200);
    await expect(putResponse.json()).resolves.toMatchObject({ ok: true, alertEmail: "owner@example.org" });
    expect(db.settings).toContainEqual(expect.objectContaining({ key: "alert_email", value: "owner@example.org", updated_by: "user_owner" }));
    // The audit records THAT the recipient changed, but never the address itself — the
    // audit trail is readable by lower roles, so the OWNER-only value must not ride in.
    const audit = db.audits.find((row) => row.action === "ALERT_EMAIL_UPDATED");
    expect(audit).toMatchObject({
      entity_type: "app_setting",
      entity_id: "alert_email",
      summary: "Correo de alertas configurado",
      metadata_json: JSON.stringify({ enabled: true })
    });

    const getResponse = await worker.fetch(
      new Request("https://example.org/api/settings/alert-email", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(db)
    );

    expect(getResponse.status).toBe(200);
    await expect(getResponse.json()).resolves.toMatchObject({ alertEmail: "owner@example.org" });
  });

  it("lets owners configure multiple operational alert recipients separated by commas", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };

    const response = await worker.fetch(
      new Request("https://example.org/api/settings/alert-email", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ alertEmail: "owner@example.org, admin@example.org" })
      }),
      env(db)
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, alertEmail: "owner@example.org, admin@example.org" });
    expect(db.settings).toContainEqual(expect.objectContaining({ key: "alert_email", value: "owner@example.org, admin@example.org", updated_by: "user_owner" }));
  });

  it("rejects malformed operational alert recipient lists", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };

    const response = await worker.fetch(
      new Request("https://example.org/api/settings/alert-email", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ alertEmail: "owner@example.org, correo-invalido" })
      }),
      env(db)
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_alert_email" });
  });

  it("redacts a legacy alert-email address from the audit trail for lower roles", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_viewer", email: "viewer@example.org", name: "Viewer", role: "VIEWER" };
    // A row written before the redaction shipped still carries the address in both the
    // summary and metadata; the read path must scrub it for everyone.
    db.audits.push({
      id: "audit_alert_legacy",
      actor_type: "USER",
      actor_id: "user_owner",
      action: "ALERT_EMAIL_UPDATED",
      entity_type: "app_setting",
      entity_id: "alert_email",
      summary: "Correo de alertas configurado a owner@example.org",
      metadata_json: JSON.stringify({ alertEmail: "owner@example.org" }),
      actor_ip: null,
      actor_context: null,
      created_at: "2026-06-26T01:46:47.015Z"
    });

    const scopedResponse = await worker.fetch(
      new Request("https://example.org/api/audit?entityType=app_setting&entityId=alert_email", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(db)
    );
    expect(scopedResponse.status).toBe(200);
    const scopedBody = (await scopedResponse.json()) as { audit: Array<{ summary?: string; metadata_json?: string }> };
    expect(JSON.stringify(scopedBody.audit)).not.toContain("owner@example.org");
    expect(scopedBody.audit[0]).toMatchObject({
      summary: "Correo de alertas actualizado",
      metadata_json: "{}"
    });

    // The general (keyset-paginated) audit trail is the primary VIEWER surface and must
    // scrub the legacy address too.
    const generalResponse = await worker.fetch(
      new Request("https://example.org/api/audit", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(db)
    );
    expect(generalResponse.status).toBe(200);
    const generalBody = (await generalResponse.json()) as { audit: Array<Record<string, unknown>> };
    expect(JSON.stringify(generalBody.audit)).not.toContain("owner@example.org");
  });

  it("allows clearing the alert email to disable alerting", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };
    db.settings.push({ key: "alert_email", value: "owner@example.org", updated_by: "user_owner" });

    const response = await worker.fetch(
      new Request("https://example.org/api/settings/alert-email", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ alertEmail: "" })
      }),
      env(db)
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, alertEmail: "" });
  });

  it("rejects a malformed alert email", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_owner", email: "owner@example.org", name: "Owner", role: "OWNER" };

    const response = await worker.fetch(
      new Request("https://example.org/api/settings/alert-email", {
        method: "PUT",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ alertEmail: "correo-invalido" })
      }),
      env(db)
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_alert_email" });
  });

  it("rejects non-owners", async () => {
    const db = new InMemoryD1();
    db.sessionUser = { id: "user_admin", email: "admin@example.org", name: "Admin", role: "ADMIN" };

    const response = await worker.fetch(
      new Request("https://example.org/api/settings/alert-email", {
        headers: { Authorization: "Bearer test-token" }
      }),
      env(db)
    );

    expect(response.status).toBe(403);
  });
});
