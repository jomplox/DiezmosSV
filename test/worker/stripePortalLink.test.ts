import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import { EmailService } from "../../src/worker/services/email";
import { deliverNextStripeAcknowledgment } from "../../src/worker/services/stripeAcknowledgment";
import { Repository } from "../../src/worker/storage/repository";
import type { Env } from "../../src/worker/types";
import { env, InMemoryD1 } from "./support/inMemoryD1";
import { migratedDatabase } from "./support/migratedDatabase";
import { sqliteD1 } from "./support/sqliteD1";
import { installWorkerFetchGlobals } from "./support/workerFetchGlobals";

installWorkerFetchGlobals();

const origin = "https://example.org";
const dispatchedAt = "2026-08-10T12:01:00.000Z";
const manageLink = /https:\/\/example\.org\/donar\/stripe\/administrar#acceso=([A-Za-z0-9_-]{43})/;

interface SentAcknowledgment {
  subject: string;
  text: string;
  html: string;
}

describe("Monthly receipt manage link", () => {
  let database: DatabaseSync;
  let repo: Repository;
  let workerEnv: Env;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-10T12:05:00.000Z"));
    database = migratedDatabase();
    repo = new Repository(sqliteD1(database));
    workerEnv = {
      ...env(new InMemoryD1()),
      DB: sqliteD1(database),
      APP_ENV: "local",
      APP_ORIGIN: origin,
      STRIPE_MOCK_MODE: "1"
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    database.close();
  });

  it("gives each monthly receipt a personal 45-day link and stores only its hash", async () => {
    await seedGift(repo, database, { frequency: "MONTHLY" });

    const sent = await dispatchAcknowledgment(workerEnv, repo);
    const token = linkToken(sent);
    const link = `${origin}/donar/stripe/administrar#acceso=${token}`;

    expect(sent.text).toContain(
      "Si desea cambiar su método de entrega o cancelar su entrega mensual, use este botón. " +
      "El enlace es personal y vence el 24 de septiembre de 2026; cada constancia mensual trae uno nuevo."
    );
    expect(sent.text).toContain(`Administrar mi entrega mensual: ${link}`);
    expect(sent.html).toContain(`href="${link}"`);
    expect(sent.html).toContain(">Administrar mi entrega mensual</a>");
    expect(sent.html).toContain(
      `Si el botón no funciona, copie y pegue este enlace en su navegador: ${link}`
    );
    expect(database.prepare(
      "SELECT checkout_id, token_hash, expires_at FROM stripe_portal_email_links"
    ).all()).toEqual([{
      checkout_id: "stripe_checkout_seed",
      token_hash: sha256(token),
      expires_at: "2026-09-24T12:01:00.000Z"
    }]);
    const persisted = JSON.stringify([
      database.prepare("SELECT * FROM stripe_acknowledgment_deliveries").all(),
      database.prepare("SELECT * FROM stripe_portal_email_links").all()
    ]);
    expect(persisted).not.toContain(token);
  });

  it("leaves one-time receipts without a link", async () => {
    await seedGift(repo, database, { frequency: "ONCE" });

    const sent = await dispatchAcknowledgment(workerEnv, repo);

    expect(sent.text).not.toContain("Administrar mi entrega mensual");
    expect(sent.html).not.toContain("Administrar mi entrega mensual");
    expect(sent.html).not.toContain("<!--");
    expect(linkCount(database)).toBe(0);
  });

  it("leaves a cancelled monthly gift's receipt and refund corrections without a link", async () => {
    await seedGift(repo, database, { frequency: "MONTHLY", subscriptionStatus: "CANCELED" });

    const cancelled = await dispatchAcknowledgment(workerEnv, repo);
    expect(cancelled.text).not.toContain("Administrar mi entrega mensual");
    expect(cancelled.html).not.toContain("Administrar mi entrega mensual");
    expect(cancelled.html).not.toContain("<!--");

    database.prepare(
      "UPDATE stripe_checkout_sessions SET subscription_status = 'ACTIVE'"
    ).run();
    await repo.applyStripeRefund({
      stripePaymentIntentId: "pi_seed",
      refundedAmountCents: 500,
      now: "2026-08-11T12:00:00.000Z"
    });
    const correction = await dispatchAcknowledgment(workerEnv, repo, "2026-08-11T12:01:00.000Z");
    expect(correction.subject).toContain("Constancia corregida");
    expect(correction.text).not.toContain("Administrar mi entrega mensual");
    expect(correction.html).not.toContain("Administrar mi entrega mensual");
    expect(linkCount(database)).toBe(0);
  });

  it("opens the gift's portal from the emailed link, also while new gifts are paused", async () => {
    await seedGift(repo, database, { frequency: "MONTHLY" });
    const token = linkToken(await dispatchAcknowledgment(workerEnv, repo));

    const response = await openPortalLink(
      { ...workerEnv, DONATION_INTAKE_DISABLED: "true" },
      { token }
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      url: "https://billing.stripe.test/session/cus_seed"
    });
  });

  it("answers expired, unknown and malformed links alike", async () => {
    await seedGift(repo, database, { frequency: "MONTHLY" });
    const token = linkToken(await dispatchAcknowledgment(workerEnv, repo));
    database.prepare(
      "UPDATE stripe_portal_email_links SET expires_at = '2026-08-10T12:00:00.000Z'"
    ).run();

    for (const body of [{ token }, { token: "A".repeat(43) }, { token: "corto" }, {}]) {
      const response = await openPortalLink(workerEnv, body);
      expect(response.status).toBe(410);
      expect(response.headers.get("cache-control")).toBe("no-store");
      await expect(response.json()).resolves.toMatchObject({
        error: "stripe_portal_link_expired"
      });
    }
    expect(database.prepare(
      "SELECT COUNT(*) AS count FROM stripe_portal_rate_limit_claims"
    ).get()).toEqual({ count: 0 });
  });

  it("tells the donor when the monthly gift was already cancelled", async () => {
    await seedGift(repo, database, { frequency: "MONTHLY" });
    const token = linkToken(await dispatchAcknowledgment(workerEnv, repo));
    database.prepare(
      "UPDATE stripe_checkout_sessions SET subscription_status = 'CANCELED'"
    ).run();

    const response = await openPortalLink(workerEnv, { token });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "stripe_portal_link_canceled",
      message: "Esta entrega mensual ya fue cancelada."
    });
  });

  it("shares the gift's portal budget across caller IPs", async () => {
    await seedGift(repo, database, { frequency: "MONTHLY" });
    const token = linkToken(await dispatchAcknowledgment(workerEnv, repo));

    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await openPortalLink(workerEnv, { token }, `203.0.113.${attempt + 10}`)).status)
        .toBe(200);
    }
    const limited = await openPortalLink(workerEnv, { token }, "203.0.113.99");

    expect(limited.status).toBe(429);
    await expect(limited.json()).resolves.toMatchObject({ error: "too_many_attempts" });
  });

  it("rejects a cross-site or non-JSON request before reading the link", async () => {
    const textResponse = await worker.fetch(new Request(`${origin}/api/donations/stripe/portal/link`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", Origin: origin },
      body: JSON.stringify({ token: "A".repeat(43) })
    }), workerEnv);
    expect(textResponse.status).toBe(415);

    const crossSite = await worker.fetch(new Request(`${origin}/api/donations/stripe/portal/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://attacker.example" },
      body: JSON.stringify({ token: "A".repeat(43) })
    }), workerEnv);
    expect(crossSite.status).toBe(403);
  });

  it("serves the manage page on the canonical origin, also during a shutdown, never framed", async () => {
    const productionEnv = env(new InMemoryD1(), {
      APP_ENV: "production",
      APP_ORIGIN: "https://donations.example.invalid",
      DONATION_INTAKE_DISABLED: "true",
      WOMPI_API_SECRET: "test-wompi-secret",
      ASSETS: {
        fetch: (request: Request) => Promise.resolve(new Response(
          `asset:${new URL(request.url).pathname}`,
          { headers: { "Content-Type": "text/html" } }
        ))
      } as unknown as Fetcher
    });

    const page = await worker.fetch(
      new Request("https://donations.example.invalid/donar/stripe/administrar"),
      productionEnv
    );
    expect(page.status).toBe(200);
    await expect(page.text()).resolves.toBe("asset:/donar/stripe/administrar");
    expect(page.headers.get("X-Frame-Options")).toBe("DENY");

    const elsewhere = await worker.fetch(
      new Request("https://other.example.invalid/donar/stripe/administrar"),
      productionEnv
    );
    expect(elsewhere.status).toBe(302);
    expect(elsewhere.headers.get("Location"))
      .toBe("https://donations.example.invalid/donar/stripe/administrar");
  });

  it("asks Stripe for the configured Spanish portal and returns donors to the U.S. page", async () => {
    await seedGift(repo, database, { frequency: "MONTHLY" });
    const token = "B".repeat(43);
    database.prepare(
      `INSERT INTO stripe_portal_email_links (id, checkout_id, token_hash, expires_at, created_at)
       VALUES ('stripe_portal_link_fixture', 'stripe_checkout_seed', ?, '2099-01-01T00:00:00.000Z', ?)`
    ).run(sha256(token), dispatchedAt);
    let portalParams: URLSearchParams | null = null;
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname !== "/v1/billing_portal/sessions") {
        return new Response("unexpected", { status: 500 });
      }
      portalParams = new URLSearchParams(String(init?.body ?? ""));
      return new Response(JSON.stringify({
        id: "bps_fixture",
        object: "billing_portal.session",
        url: "https://billing.stripe.com/p/session/test_fixture"
      }), { status: 200, headers: { "Content-Type": "application/json", "Request-Id": "req_fixture" } });
    }));

    const response = await openPortalLink(stripeProxyEnv(workerEnv), { token });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      url: "https://billing.stripe.com/p/session/test_fixture"
    });
    expect(Object.fromEntries(portalParams ?? [])).toEqual({
      customer: "cus_seed",
      configuration: "bpc_fixture",
      locale: "es",
      return_url: `${origin}/donar?ruta=eeuu`
    });
  });
});

async function seedGift(
  repo: Repository,
  database: DatabaseSync,
  input: { frequency: "ONCE" | "MONTHLY"; subscriptionStatus?: "ACTIVE" | "CANCELED" }
): Promise<void> {
  const monthly = input.frequency === "MONTHLY";
  await repo.reserveStripeCheckout({
    id: "stripe_checkout_seed",
    requestId: "5f1d6f0e-1c1a-4f0a-9d55-6c1b4c0b7f21",
    requestFingerprint: `${monthly ? "monthly" : "once"}:tithe:2500`,
    frequency: input.frequency,
    giftType: "TITHE",
    amountCents: 2500,
    livemode: false,
    providerCreationClaimId: "provider_claim_seed",
    now: "2026-08-10T12:00:00.000Z"
  });
  database.prepare(
    `UPDATE stripe_checkout_sessions
        SET status = 'COMPLETE', payment_status = 'PAID', stripe_customer_id = 'cus_seed',
            stripe_subscription_id = ?, subscription_status = ?
      WHERE id = 'stripe_checkout_seed'`
  ).run(
    monthly ? "sub_seed" : null,
    monthly ? input.subscriptionStatus ?? "ACTIVE" : null
  );
  await repo.recordStripeGiftAndAcknowledgment({
    giftId: "stripe_gift_seed",
    acknowledgmentId: "stripe_ack_seed",
    sourceType: monthly ? "INVOICE" : "PAYMENT_INTENT",
    sourceId: monthly ? "in_seed" : "pi_seed",
    checkoutId: "stripe_checkout_seed",
    stripePaymentIntentId: "pi_seed",
    stripeInvoiceId: monthly ? "in_seed" : null,
    stripeSubscriptionId: monthly ? "sub_seed" : null,
    frequency: input.frequency,
    giftType: "TITHE",
    amountCents: 2500,
    donorName: "Ana Ejemplo",
    donorEmail: "ana@example.org",
    settledAt: "2026-08-10T12:00:00.000Z",
    now: "2026-08-10T12:00:01.000Z"
  });
}

async function dispatchAcknowledgment(
  workerEnv: Env,
  repo: Repository,
  now = dispatchedAt
): Promise<SentAcknowledgment> {
  let sent: SentAcknowledgment | undefined;
  vi.spyOn(EmailService.prototype, "sendStripeAcknowledgment")
    .mockImplementation(async (input, beforeProviderDispatch) => {
      sent = { subject: input.subject, text: input.text, html: input.html };
      await beforeProviderDispatch?.();
      return { providerResponse: {}, providerDeliveryId: `sha256:${"c".repeat(64)}` };
    });
  await expect(deliverNextStripeAcknowledgment(workerEnv, repo, { now }))
    .resolves.toMatchObject({ outcome: "SENT" });
  if (!sent) throw new Error("No acknowledgment reached the email provider");
  return sent;
}

function linkToken(sent: SentAcknowledgment): string {
  const match = sent.text.match(manageLink);
  if (!match) throw new Error("The acknowledgment carries no manage link");
  return match[1];
}

function openPortalLink(
  workerEnv: Env,
  body: Record<string, unknown>,
  ip = "203.0.113.9"
): Promise<Response> {
  return worker.fetch(new Request(`${origin}/api/donations/stripe/portal/link`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "CF-Connecting-IP": ip },
    body: JSON.stringify(body)
  }), workerEnv);
}

function linkCount(database: DatabaseSync): number {
  return (database.prepare(
    "SELECT COUNT(*) AS count FROM stripe_portal_email_links"
  ).get() as { count: number }).count;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function stripeProxyEnv(workerEnv: Env): Env {
  return {
    ...workerEnv,
    STRIPE_MOCK_MODE: undefined,
    STRIPE_RESTRICTED_KEY: "rk_test_fixture",
    STRIPE_PUBLISHABLE_KEY: "pk_test_fixture",
    STRIPE_WEBHOOK_SECRET: "whsec_fixture",
    STRIPE_PAYMENT_METHOD_CONFIGURATION_ID: "pmc_fixture",
    STRIPE_BILLING_PORTAL_CONFIGURATION_ID: "bpc_fixture",
    STRIPE_US_LEGAL_NAME: "Example Nonprofit",
    STRIPE_US_EIN: "12-3456789",
    STRIPE_US_PHONE: "+1 (555) 010-0200",
    STRIPE_US_WEBSITE: "https://example.org",
    STRIPE_US_MAILING_ADDRESS: "100 Example Street\nExample City, NY 10001, USA",
    STRIPE_US_SIGNER_NAME: "Example Treasurer",
    STRIPE_US_SIGNER_TITLE: "Treasurer",
    STRIPE_API_PROXY_URL: "http://127.0.0.1:8791"
  };
}
