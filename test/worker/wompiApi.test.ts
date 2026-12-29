import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { logWorkerError } from "../../src/worker/services/observability";
import { WompiApiError, WompiApiService } from "../../src/worker/services/wompiApi";
import { CHECKOUT_WINDOW_MINUTES, WOMPI_INTERFAZ_MAX_MINUTES, WOMPI_INTERFAZ_MIN_MINUTES } from "../../src/shared/checkout";
import { Repository } from "../../src/worker/storage/repository";
import type { DonationIntentRecord, Env } from "../../src/worker/types";
import { bytesToBase64, hexFromBytes, utf8Bytes } from "../../src/worker/utils/encoding";
import { migratedDatabase } from "./support/migratedDatabase";
import { insertRow } from "./support/rows";
import { SqliteD1, sqliteD1 } from "./support/sqliteD1";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

let signingCertificateXml: string;

beforeAll(async () => {
  signingCertificateXml = await generatedCertificateXml("test-certificate-password");
});

// The cards-only forma de pago every create/deactivate body must carry. The
// permitir/permite prefixes are intentionally inconsistent — they mirror the
// Wompi swagger EnlaceFormaPago schema exactly and must not be "corrected".
const CARDS_ONLY_FORMA_PAGO = {
  permitirTarjetaCreditoDebido: true,
  permitirPagoConPuntoAgricola: false,
  permitirPagoEnCuotasAgricola: false,
  permitirPagoEnBitcoin: false,
  permitePagoQuickPay: false,
  permitePagoNequi: false
};

const WOMPI_CONFIGURATION_ERROR = "No se pudo preparar la configuración de Wompi";
const INTERNAL_CONFIGURATION_TEXT = [
  "EMISOR_CONFIG_JSON",
  "MH_CERT_XML",
  "MH_CERT_PASSWORD",
  "MH_USER_TEST",
  "MH_PASSWORD_TEST",
  "MH_AUTH_URL_TEST",
  "MH_RECEPCION_URL_TEST",
  "MH_ANULACION_URL_TEST",
  "El certificado del Ministerio de Hacienda",
  "La contraseña de la llave privada",
  "not-a-pkcs8-key",
  "99999999999999"
];

describe("Wompi API service", () => {
  it("mints a single-use payment link with an OAuth token and returns the link fields", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "wompi-access-token", expires_in: 3600, token_type: "Bearer" }))
      .mockResolvedValueOnce(
        jsonResponse({
          idEnlace: 987654,
          urlEnlace: "https://s.wompi.sv/1234567AbC",
          urlEnlaceLargo: "https://pagos.wompi.sv/IntentoPago/Redirect?id=773b3c29-abc"
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    const service = new WompiApiService(realEnv());
    const link = await service.createPaymentLink(intent());

    expect(link).toEqual({
      idEnlace: 987654,
      urlEnlace: "https://s.wompi.sv/1234567AbC",
      urlEnlaceLargo: "https://pagos.wompi.sv/IntentoPago/Redirect?id=773b3c29-abc"
    });

    // Token request: form-encoded client-credentials with audience wompi_api.
    const [tokenUrl, tokenInit] = fetchMock.mock.calls[0];
    expect(tokenUrl).toBe("https://id.wompi.sv/connect/token");
    expect(tokenInit?.method).toBe("POST");
    expect((tokenInit?.headers as Record<string, string>)["Content-Type"]).toBe("application/x-www-form-urlencoded");
    const tokenForm = new URLSearchParams(String(tokenInit?.body));
    expect(tokenForm.get("grant_type")).toBe("client_credentials");
    expect(tokenForm.get("audience")).toBe("wompi_api");
    expect(tokenForm.get("client_id")).toBe("test-client-id");
    expect(tokenForm.get("client_secret")).toBe("test-client-secret");

    // Link request: Bearer header + the documented EnlacePago body.
    const [linkUrl, linkInit] = fetchMock.mock.calls[1];
    expect(linkUrl).toBe("https://api.wompi.sv/EnlacePago");
    expect(linkInit?.method).toBe("POST");
    expect(linkInit?.headers).toMatchObject({
      authorization: "Bearer wompi-access-token",
      "Content-Type": "application/json"
    });
    const body = JSON.parse(String(linkInit?.body)) as {
      identificadorEnlaceComercio: string;
      monto: number;
      nombreProducto: string;
      limitesDeUso: { cantidadMaximaPagosExitosos: number };
      formaPago: Record<string, boolean>;
      configuracion: { urlRedirect: string; urlWebhook: string; esMontoEditable: boolean; esCantidadEditable: boolean; notificarTransaccionCliente: boolean; duracionInterfazIntentoMinutos: number };
      vigencia: { fechaInicio: string; fechaFin: string };
    };
    expect(body).toMatchObject({
      identificadorEnlaceComercio: "di_test",
      monto: 25.5,
      nombreProducto: "Diezmos y Ofrendas",
      limitesDeUso: { cantidadMaximaPagosExitosos: 1 },
      // Cards only: no puntoAgricola, cuotas, bitcoin, quickpay, or nequi.
      formaPago: CARDS_ONLY_FORMA_PAGO,
      configuracion: {
        urlRedirect: "https://app.example.org/donar/gracias",
        urlWebhook: "https://app.example.org/webhooks/wompi",
        // The amount is pinned: the donor cannot edit the monto or quantity on Wompi's sheet.
        esMontoEditable: false,
        esCantidadEditable: false,
        // The default stays off because the application sends the CDE itself.
        notificarTransaccionCliente: false
      }
    });
    expect(new Date(body.vigencia.fechaFin).getTime() - new Date(body.vigencia.fechaInicio).getTime()).toBe(60 * 60 * 1000);
  });

  it("reads the latest Wompi notification settings for every newly minted link", async () => {
    const db = migratedDatabase();
    insertRow(db, "app_settings", { key: "wompi_notification_emails", value: "tesoreria@example.org,avisos@example.org" });
    insertRow(db, "app_settings", { key: "wompi_notification_phones", value: "70000000,+50371234567" });
    insertRow(db, "app_settings", { key: "wompi_notify_donor_email", value: "true" });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "wompi-access-token", expires_in: 3600, token_type: "Bearer" }))
      .mockResolvedValueOnce(jsonResponse({ idEnlace: 1, urlEnlace: "https://s.wompi.sv/AbC123xY-", urlEnlaceLargo: "https://pagos.wompi.sv/L?id=1" }))
      .mockResolvedValueOnce(jsonResponse({ idEnlace: 2, urlEnlace: "https://s.wompi.sv/DeF456zW_", urlEnlaceLargo: "https://pagos.wompi.sv/L?id=2" }));
    vi.stubGlobal("fetch", fetchMock);

    const service = new WompiApiService(realEnv(sqliteD1(db)));
    await service.createPaymentLink(intent({ id: "di_first" }));

    const firstBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as {
      configuracion: {
        emailsNotificacion?: string;
        telefonosNotificacion?: string;
        notificarTransaccionCliente: boolean;
      };
    };
    expect(firstBody.configuracion).toMatchObject({
      emailsNotificacion: "tesoreria@example.org,avisos@example.org",
      telefonosNotificacion: "70000000,+50371234567",
      notificarTransaccionCliente: true
    });

    const repository = new Repository(sqliteD1(db));
    await repository.setSetting("wompi_notification_emails", "contabilidad@example.org");
    await repository.setSetting("wompi_notification_phones", "");
    await repository.setSetting("wompi_notify_donor_email", "false");
    await service.createPaymentLink(intent({ id: "di_second" }));

    const secondBody = JSON.parse(String(fetchMock.mock.calls[2][1]?.body)) as {
      configuracion: {
        emailsNotificacion?: string;
        telefonosNotificacion?: string;
        notificarTransaccionCliente: boolean;
      };
    };
    expect(secondBody.configuracion).toMatchObject({
      emailsNotificacion: "contabilidad@example.org",
      notificarTransaccionCliente: false
    });
    expect(secondBody.configuracion).not.toHaveProperty("telefonosNotificacion");
  });

  // The donor sees this on Wompi's hosted sheet. Links are minted per donation, so the
  // name carries the ministry brand rather than the gift type — diezmo vs ofrenda rides
  // the intent's gift_type onto the CDE apéndice, not the link.
  it.each([["DIEZMO"], ["OFRENDA"], [null]])(
    "names every link with the ministry brand (gift_type %s)",
    async (giftType) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ access_token: "wompi-access-token", expires_in: 3600, token_type: "Bearer" }))
        .mockResolvedValueOnce(jsonResponse({ idEnlace: 1, urlEnlace: "https://s.wompi.sv/AbC123xY-", urlEnlaceLargo: "https://pagos.wompi.sv/L?id=1" }));
      vi.stubGlobal("fetch", fetchMock);

      await new WompiApiService(realEnv()).createPaymentLink(intent({ gift_type: giftType as "DIEZMO" | "OFRENDA" | null }));

      const body = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as { nombreProducto: string };
      expect(body.nombreProducto).toBe("Diezmos y Ofrendas");
    }
  );

  // Production 3DS makes the bank challenge mandatory and a donor may wait on an SMS
  // OTP or switch to a banking app. Wompi's own EnlaceConfiguracion allows a 10-60
  // minute attempt interface; we set it explicitly rather than inheriting an
  // undocumented default, and it must fit inside the link's own vigencia — an
  // interface that outlives its link would strand the donor mid-challenge.
  it("gives the donor Wompi's full attempt window, bounded by the link vigencia", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "wompi-access-token", expires_in: 3600, token_type: "Bearer" }))
      .mockResolvedValueOnce(jsonResponse({ idEnlace: 1, urlEnlace: "https://s.wompi.sv/AbC123xY-", urlEnlaceLargo: "https://pagos.wompi.sv/L?id=1" }));
    vi.stubGlobal("fetch", fetchMock);

    await new WompiApiService(realEnv()).createPaymentLink(intent());

    const body = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as {
      configuracion: { duracionInterfazIntentoMinutos: number };
      vigencia: { fechaInicio: string; fechaFin: string };
    };
    const minutes = body.configuracion.duracionInterfazIntentoMinutos;
    expect(minutes).toBe(CHECKOUT_WINDOW_MINUTES);
    // Wompi's documented bounds for this field.
    expect(minutes).toBeGreaterThanOrEqual(WOMPI_INTERFAZ_MIN_MINUTES);
    expect(minutes).toBeLessThanOrEqual(WOMPI_INTERFAZ_MAX_MINUTES);
    // Never longer than the link it belongs to.
    const vigenciaMs = new Date(body.vigencia.fechaFin).getTime() - new Date(body.vigencia.fechaInicio).getTime();
    expect(minutes * 60_000).toBeLessThanOrEqual(vigenciaMs);
  });

  it("returns a deterministic mock link without any fetch in mock mode", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const service = new WompiApiService(mockEnv());
    const link = await service.createPaymentLink(intent());

    expect(link.urlEnlace).toBe("https://mock.wompi.sv/enlace/di_test");
    expect(link.urlEnlaceLargo).toBe("https://mock.wompi.sv/enlace-largo/di_test");
    expect(link.idEnlace).toBeGreaterThan(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined],
    ["invalid", "not-json"]
  ])("returns a safe typed error for %s issuer configuration before contacting Wompi", async (_label, config) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const env = realEnv();
    env.EMISOR_CONFIG_JSON = config;

    const error = await new WompiApiService(env).createPaymentLink(intent()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WompiApiError);
    expectSafeConfigurationError(error);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", (env: Env) => { delete env.MH_CERT_XML; }],
    ["mismatched", (env: Env) => { env.MH_CERT_XML = signingCertificateXml.replace("10000000000001", "99999999999999"); }],
    ["inactive", (env: Env) => { env.MH_CERT_XML = signingCertificateXml.replace("<activo>true</activo>", "<activo>false</activo>"); }],
    ["unimportable", (env: Env) => { env.MH_CERT_XML = signingCertificateXml.replace(/<privateKey><encodied>[\s\S]*?<\/encodied>/, "<privateKey><encodied>not-a-pkcs8-key</encodied>"); }]
  ])("returns a safe typed error before Wompi when MH signing material is %s", async (_label, makeInvalid) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const env = realEnv();
    makeInvalid(env);

    const error = await new WompiApiService(env).createPaymentLink(intent()).catch((caught: unknown) => caught);
    expectSafeConfigurationError(error);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["certificate password", (env: Env) => { delete env.MH_CERT_PASSWORD; }],
    ["credential user", (env: Env) => { delete env.MH_USER_TEST; }],
    ["credential password", (env: Env) => { delete env.MH_PASSWORD_TEST; }],
    ["authentication endpoint", (env: Env) => { delete env.MH_AUTH_URL_TEST; }],
    ["reception endpoint", (env: Env) => { delete env.MH_RECEPCION_URL_TEST; }],
    ["invalidation endpoint", (env: Env) => { delete env.MH_ANULACION_URL_TEST; }]
  ])("returns a safe typed error before Wompi when the MH TEST %s is missing", async (_label, makeInvalid) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const env = realEnv();
    makeInvalid(env);

    const error = await new WompiApiService(env).createPaymentLink(intent()).catch((caught: unknown) => caught);
    expectSafeConfigurationError(error);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["an insecure authentication endpoint", (env: Env) => { env.MH_AUTH_URL_TEST = "http://apitest.dtes.mh.gob.sv/seguridad/auth"; }],
    ["a cross-lane reception endpoint", (env: Env) => { env.MH_RECEPCION_URL_TEST = "https://api.dtes.mh.gob.sv/fesv/recepciondte"; }],
    ["an invalidation endpoint for another MH service", (env: Env) => { env.MH_ANULACION_URL_TEST = "https://apitest.dtes.mh.gob.sv/fesv/recepciondte"; }]
  ])("fails closed before Wompi when MH TEST has %s", async (_label, makeInvalid) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const env = realEnv();
    makeInvalid(env);

    const error = await new WompiApiService(env).createPaymentLink(intent()).catch((caught: unknown) => caught);
    expectSafeConfigurationError(error);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails fiscal readiness on a hostile optional MH TEST fallback before the first Wompi fetch", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({
        access_token: "wompi-access-token",
        expires_in: 3600,
        token_type: "Bearer"
      }))
      .mockResolvedValueOnce(jsonResponse({
        idEnlace: 1,
        urlEnlace: "https://s.wompi.sv/AbC123xY-",
        urlEnlaceLargo: "https://pagos.wompi.sv/L?id=1"
      }));
    vi.stubGlobal("fetch", fetchMock);
    const env = realEnv();
    env.MH_AUTH_URL_TEST_FALLBACK = "https://credentials.example/collect";

    const error = await new WompiApiService(env).createPaymentLink(intent()).catch((caught: unknown) => caught);

    expectSafeConfigurationError(error);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the production MH credential lane before contacting Wompi in production", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const env = realEnv();
    env.APP_ENV = "production";
    env.MH_USER_PROD = "production-mh-user";
    env.MH_PASSWORD_PROD = "production-mh-password";
    env.MH_AUTH_URL_PROD = "https://api.dtes.mh.gob.sv/seguridad/auth";
    env.MH_RECEPCION_URL_PROD = "https://api.dtes.mh.gob.sv/fesv/recepciondte";
    delete env.MH_USER_PROD;

    const error = await new WompiApiService(env).createPaymentLink(intent()).catch((caught: unknown) => caught);
    expectSafeConfigurationError(error);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not reclassify a notification D1 fault as Wompi configuration", async () => {
    const d1 = new SqliteD1(migratedDatabase());
    const fault = new Error("synthetic D1 notification read fault");
    d1.failOn("FROM app_settings", { error: fault });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const error = await new WompiApiService(realEnv(d1.database)).createPaymentLink(intent()).catch((caught: unknown) => caught);
    expect(error).toBe(fault);
    expect(error).not.toBeInstanceOf(WompiApiError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["555", "1234567", "AbCdEf", "1234567AbC", "1234568xY-", "1234569xY_"])("accepts Wompi's short-link code %s without deriving it from the numeric id", async (shortCode) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "wompi-access-token", expires_in: 3600, token_type: "Bearer" }))
      .mockResolvedValueOnce(jsonResponse({
        idEnlace: 555,
        urlEnlace: `https://s.wompi.sv/${shortCode}`,
        urlEnlaceLargo: "https://pagos.wompi.sv/IntentoPago/Redirect?id=synthetic-link"
      }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(new WompiApiService(realEnv()).createPaymentLink(intent())).resolves.toEqual({
      idEnlace: 555,
      urlEnlace: `https://s.wompi.sv/${shortCode}`,
      urlEnlaceLargo: "https://pagos.wompi.sv/IntentoPago/Redirect?id=synthetic-link"
    });
  });

  const validLinkResponse = {
    idEnlace: 555,
    urlEnlace: "https://s.wompi.sv/1234568xY-",
    urlEnlaceLargo: "https://pagos.wompi.sv/IntentoPago/Redirect?id=synthetic-link"
  };

  it.each([
    ["a null response", null],
    ["a non-object response", []],
    ["a missing link id", { ...validLinkResponse, idEnlace: undefined }],
    ["a string link id", { ...validLinkResponse, idEnlace: "555" }],
    ["a non-positive link id", { ...validLinkResponse, idEnlace: 0 }],
    ["a fractional link id", { ...validLinkResponse, idEnlace: 555.5 }],
    ["an unsafe integer link id", { ...validLinkResponse, idEnlace: Number.MAX_SAFE_INTEGER + 1 }],
    ["a missing short link", { ...validLinkResponse, urlEnlace: undefined }],
    ["a null long link", { ...validLinkResponse, urlEnlaceLargo: null }]
  ])("rejects %s in an otherwise successful Wompi response", async (_label, responseBody) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "wompi-access-token", expires_in: 3600, token_type: "Bearer" }))
      .mockResolvedValueOnce(jsonResponse(responseBody));
    vi.stubGlobal("fetch", fetchMock);

    await expect(new WompiApiService(realEnv()).createPaymentLink(intent())).rejects.toMatchObject({
      name: "WompiApiError",
      message: "Wompi devolvió un enlace de pago inválido"
    });
  });

  it.each([
    ["a malformed short link", { urlEnlace: "not-a-url" }],
    ["an insecure short link", { urlEnlace: "http://s.wompi.sv/AbC123xY-" }],
    ["an unexpected short-link host", { urlEnlace: "https://evil.example/AbC123xY-" }],
    ["a short-link host suffix", { urlEnlace: "https://s.wompi.sv.evil.example/AbC123xY-" }],
    ["a short link without a code", { urlEnlace: "https://s.wompi.sv/" }],
    ["a short link with a nested path", { urlEnlace: "https://s.wompi.sv/abc/def" }],
    ["a short link with an encoded path separator", { urlEnlace: "https://s.wompi.sv/abc%2Fdef" }],
    ["a short link with a query", { urlEnlace: "https://s.wompi.sv/AbC123xY-?next=evil" }],
    ["a short link with a fragment", { urlEnlace: "https://s.wompi.sv/AbC123xY-#fragment" }],
    ["a short link with userinfo", { urlEnlace: "https://user@s.wompi.sv/AbC123xY-" }],
    ["a short link with an alternate port", { urlEnlace: "https://s.wompi.sv:444/AbC123xY-" }],
    ["an unexpected long-link host", { urlEnlaceLargo: "https://evil.example/L?id=synthetic-link" }],
    ["an unexpected long-link path", { urlEnlaceLargo: "https://pagos.wompi.sv/other?id=synthetic-link" }],
    ["a long link without an id", { urlEnlaceLargo: "https://pagos.wompi.sv/L" }],
    ["a long link with an empty id", { urlEnlaceLargo: "https://pagos.wompi.sv/L?id=" }],
    ["a long link with a duplicate id", { urlEnlaceLargo: "https://pagos.wompi.sv/L?id=synthetic-link&id=other" }],
    ["a long link with an unexpected query parameter", { urlEnlaceLargo: "https://pagos.wompi.sv/L?id=synthetic-link&next=evil" }],
    ["a long link with a fragment", { urlEnlaceLargo: "https://pagos.wompi.sv/IntentoPago/Redirect?id=synthetic-link#fragment" }]
  ])("rejects %s from Wompi without returning a provider URL", async (_label, invalidUrl) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "wompi-access-token", expires_in: 3600, token_type: "Bearer" }))
      .mockResolvedValueOnce(jsonResponse({ ...validLinkResponse, ...invalidUrl }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(new WompiApiService(realEnv()).createPaymentLink(intent())).rejects.toMatchObject({
      name: "WompiApiError",
      message: "Wompi devolvió URLs de enlace no permitidas"
    });
  });

  it("throws a typed error with the response text on a non-2xx link response", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "wompi-access-token", expires_in: 3600, token_type: "Bearer" }))
      .mockResolvedValueOnce(new Response("monto inválido", { status: 422 }));
    vi.stubGlobal("fetch", fetchMock);

    const service = new WompiApiService(realEnv());

    const error = await service.createPaymentLink(intent()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WompiApiError);
    expect((error as WompiApiError).message).toContain("422");
    expect((error as WompiApiError).message).toContain("monto inválido");
    expect(error).toMatchObject({ code: "wompi_provider_error", httpStatus: 422 });
    // The secret must never leak into the thrown error.
    expect((error as WompiApiError).message).not.toContain("test-client-secret");
  });

  it("throws a typed error when the token request fails", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response("bad credentials", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    const service = new WompiApiService(realEnv());

    const error = await service.createPaymentLink(intent()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WompiApiError);
    expect((error as WompiApiError).message).toContain("401");
    expect((error as WompiApiError).message).not.toContain("test-client-secret");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ code: "wompi_sign_in_error", httpStatus: 401 });
  });

  it("deactivates a link by PUTting the full body with a past vigencia window", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "wompi-access-token", expires_in: 3600, token_type: "Bearer" }))
      .mockResolvedValueOnce(jsonResponse({ idEnlace: 555, usable: false }));
    vi.stubGlobal("fetch", fetchMock);

    const service = new WompiApiService(realEnv());
    await service.deactivatePaymentLink(intent({ wompi_id_enlace: 555 }));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Token first, then the PUT to the specific link.
    const [linkUrl, linkInit] = fetchMock.mock.calls[1];
    expect(linkUrl).toBe("https://api.wompi.sv/EnlacePago/555");
    expect(linkInit?.method).toBe("PUT");
    expect(linkInit?.headers).toMatchObject({
      authorization: "Bearer wompi-access-token",
      "Content-Type": "application/json"
    });
    const body = JSON.parse(String(linkInit?.body)) as {
      idEnlace: number;
      identificadorEnlaceComercio: string;
      monto: number;
      nombreProducto: string;
      formaPago: Record<string, boolean>;
      configuracion: { urlRedirect: string; urlWebhook: string; esMontoEditable: boolean; esCantidadEditable: boolean; notificarTransaccionCliente: boolean; duracionInterfazIntentoMinutos: number };
      vigencia: { fechaInicio: string; fechaFin: string };
    };
    // Full body: PUT replaces the whole object, so formaPago and configuracion
    // must be present or they null out (Wompi would re-enable every method / re-email).
    expect(body).toMatchObject({
      idEnlace: 555,
      identificadorEnlaceComercio: "di_test",
      monto: 25.5,
      nombreProducto: "Diezmos y Ofrendas",
      formaPago: CARDS_ONLY_FORMA_PAGO,
      configuracion: {
        urlRedirect: "https://app.example.org/donar/gracias",
        urlWebhook: "https://app.example.org/webhooks/wompi",
        esMontoEditable: false,
        esCantidadEditable: false,
        notificarTransaccionCliente: false
      }
    });
    // Vigencia is entirely in the past (deactivates the link) yet spans at least 5 minutes.
    const start = new Date(body.vigencia.fechaInicio).getTime();
    const end = new Date(body.vigencia.fechaFin).getTime();
    expect(end).toBeLessThan(Date.now());
    expect(end - start).toBeGreaterThanOrEqual(5 * 60 * 1000);
  });

  it("mirrors the nombreProducto on deactivation (PUT replaces the whole object)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "wompi-access-token", expires_in: 3600, token_type: "Bearer" }))
      .mockResolvedValueOnce(jsonResponse({ idEnlace: 555, usable: false }));
    vi.stubGlobal("fetch", fetchMock);

    await new WompiApiService(realEnv()).deactivatePaymentLink(intent({ wompi_id_enlace: 555, gift_type: "OFRENDA" }));

    const body = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as { nombreProducto: string };
    // Must equal what create sent for the same intent, or the PUT would rename the link.
    expect(body.nombreProducto).toBe("Diezmos y Ofrendas");
  });

  it("does not call fetch when deactivating in mock mode", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const service = new WompiApiService(mockEnv());
    await service.deactivatePaymentLink(intent({ wompi_id_enlace: 555 }));

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not call fetch when the intent has no wompi_id_enlace", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const service = new WompiApiService(realEnv());
    await service.deactivatePaymentLink(intent({ wompi_id_enlace: null }));

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches a payment link with its successful transactions through authenticated GET", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "wompi-access-token", expires_in: 3600, token_type: "Bearer" }))
      .mockResolvedValueOnce(jsonResponse({
        idAplicativo: "app-1",
        nombreEnlace: "di_test",
        monto: 25.5,
        nombreProducto: "Diezmos y Ofrendas",
        usable: false,
        transaccionCompra: {
          datosAdicionales: {
            Nombre: "Juan",
            Apellidos: "Donante",
            EMail: "juan@example.org",
            Celular: "70000000",
            Direccion: "San Salvador",
            NombreRegion: "San Salvador",
            NombrePais: "El Salvador",
            CodigoPais: "SV",
            CodigoRegion: "06"
          },
          resultadoTransaccion: 0,
          fechaTransaccion: "2026-01-15T10:00:00-06:00",
          montoOriginal: 25.5,
          idTransaccion: "tx-approved",
          esReal: true,
          esAprobada: true,
          codigoAutorizacion: "000001",
          mensaje: null,
          formaPago: 0,
          monto: 25.5,
          idExterno: null
        },
        cantidadIntentoPagoFallidos: 0,
        formaPago: CARDS_ONLY_FORMA_PAGO,
        infoProducto: { descripcionProducto: null, urlImagenProducto: null },
        configuracion: {
          urlRedirect: "https://app.example.org/donar/gracias",
          esMontoEditable: false,
          esCantidadEditable: false,
          cantidadPorDefecto: 1,
          duracionInterfazIntentoMinutos: 60,
          urlRetorno: null,
          emailsNotificacion: null,
          urlWebhook: "https://app.example.org/webhooks/wompi",
          telefonosNotificacion: null,
          notificarTransaccionCliente: false
        },
        cantidadMaximaCuotas: null,
        transacciones: [{
          datosAdicionales: {
            Nombre: "Juan",
            Apellidos: "Donante",
            EMail: "juan@example.org",
            Celular: "70000000",
            Direccion: "San Salvador",
            NombreRegion: "San Salvador",
            NombrePais: "El Salvador",
            CodigoPais: "SV",
            CodigoRegion: "06"
          },
          resultadoTransaccion: 0,
          fechaTransaccion: "2026-01-15T10:00:00-06:00",
          montoOriginal: 25.5,
          idTransaccion: "tx-approved",
          esReal: true,
          esAprobada: true,
          codigoAutorizacion: "000001",
          mensaje: null,
          formaPago: 0,
          monto: 25.5,
          idExterno: null
        }],
        nombreAplicativo: "Misión ExampleOrganization",
        cantidadPagosExitosos: 1,
        imagenes: [],
        vigencia: {
          fechaInicio: "2026-01-15T09:00:00-06:00",
          fechaFin: "2026-01-15T11:00:00-06:00"
        },
        limitesDeUso: {
          cantidadMaximaPagosExitosos: 1,
          cantidadMaximaPagosFallidos: null
        },
        datosAdicionales: null,
        idGrupoTarjetas: null,
        idEnlace: 555,
        urlQrCodeEnlace: "https://api.wompi.sv/EnlacePago/555/qr",
        urlEnlace: "https://s.wompi.sv/1234568xY-",
        estaProductivo: true,
        urlEnlaceLargo: "https://pagos.wompi.sv/IntentoPago/Redirect?id=555"
      }));
    vi.stubGlobal("fetch", fetchMock);

    type PaymentLinkReader = WompiApiService & {
      getPaymentLink(id: number): Promise<{
        idEnlace: number;
        nombreEnlace: string | null;
        transacciones: Array<{ idTransaccion: string | null; esAprobada: boolean }> | null;
      }>;
    };
    const detail = await (new WompiApiService(realEnv()) as PaymentLinkReader).getPaymentLink(555);

    expect(detail).toMatchObject({
      idEnlace: 555,
      nombreEnlace: "di_test",
      transacciones: [{ idTransaccion: "tx-approved", esAprobada: true }]
    });
    const [linkUrl, linkInit] = fetchMock.mock.calls[1];
    expect(linkUrl).toBe("https://api.wompi.sv/EnlacePago/555");
    expect(linkInit?.method).toBe("GET");
    expect(linkInit?.headers).toMatchObject({
      authorization: "Bearer wompi-access-token"
    });
    expect(linkInit?.body).toBeUndefined();
  });

  it("logs Wompi's status for a refused lookup, without the text of its answer", async () => {
    vi.stubGlobal("fetch", vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "wompi-access-token", expires_in: 3600, token_type: "Bearer" }))
      .mockResolvedValueOnce(new Response("límite excedido", { status: 429 })));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const env = realEnv();
    const error = await new WompiApiService(env).getPaymentLink(555).catch((caught: unknown) => caught);
    logWorkerError(env, "wompi_payment_link_reconciliation_failed", error);

    expect(errorSpy).toHaveBeenCalledWith({
      event: "wompi_payment_link_reconciliation_failed",
      app_env: "local",
      error_name: "wompiapierror",
      error_code: "wompi_provider_error",
      http_status: 429
    });
    errorSpy.mockRestore();
  });

  it("throws a typed error with the response text on a non-2xx deactivation response", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "wompi-access-token", expires_in: 3600, token_type: "Bearer" }))
      .mockResolvedValueOnce(new Response("enlace no encontrado", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    const service = new WompiApiService(realEnv());

    const error = await service.deactivatePaymentLink(intent({ wompi_id_enlace: 555 })).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WompiApiError);
    expect((error as WompiApiError).message).toContain("404");
    expect((error as WompiApiError).message).toContain("enlace no encontrado");
    expect(error).toMatchObject({ code: "wompi_provider_error", httpStatus: 404 });
    expect((error as WompiApiError).message).not.toContain("test-client-secret");
  });
});

const TOKEN_CACHE_KEY = "wompi_api_token";

describe("Wompi API OAuth token cache", () => {
  it("reuses a cached token that is not expiring soon, skipping the token fetch", async () => {
    const db = migratedDatabase();
    // A cached token valid for another hour: create must not hit the token URL.
    insertRow(db, "app_settings", {
      key: TOKEN_CACHE_KEY,
      value: JSON.stringify({ token: "cached-token", expiresAt: new Date(Date.now() + 3600_000).toISOString() })
    });
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({ idEnlace: 1, urlEnlace: "https://s.wompi.sv/AbC123xY-", urlEnlaceLargo: "https://pagos.wompi.sv/L?id=1" })
    );
    vi.stubGlobal("fetch", fetchMock);

    await new WompiApiService(realEnv(sqliteD1(db))).createPaymentLink(intent());

    // Only the EnlacePago call — no token request.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [linkUrl, linkInit] = fetchMock.mock.calls[0];
    expect(linkUrl).toBe("https://api.wompi.sv/EnlacePago");
    expect((linkInit?.headers as Record<string, string>).authorization).toBe("Bearer cached-token");
  });

  it("fetches a fresh token on a cache miss and stores it with a 60s safety margin", async () => {
    const db = migratedDatabase();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "fresh-token", expires_in: 3600, token_type: "Bearer" }))
      .mockResolvedValueOnce(
        jsonResponse({ idEnlace: 1, urlEnlace: "https://s.wompi.sv/AbC123xY-", urlEnlaceLargo: "https://pagos.wompi.sv/L?id=1" })
      );
    vi.stubGlobal("fetch", fetchMock);

    const before = Date.now();
    await new WompiApiService(realEnv(sqliteD1(db))).createPaymentLink(intent());
    const after = Date.now();

    // Token fetch happened, then the link call used the fresh token.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe("https://id.wompi.sv/connect/token");

    const cached = JSON.parse(await cachedToken(db)) as { token: string; expiresAt: string };
    expect(cached.token).toBe("fresh-token");
    // expiresAt ≈ now + (expires_in - 60)s.
    const expiresAtMs = new Date(cached.expiresAt).getTime();
    expect(expiresAtMs).toBeGreaterThanOrEqual(before + (3600 - 60) * 1000);
    expect(expiresAtMs).toBeLessThanOrEqual(after + (3600 - 60) * 1000);
  });

  it("refetches when the cached token is expiring within 60 seconds", async () => {
    const db = migratedDatabase();
    // Cached token that expires in 30s — inside the 60s margin, so it must refetch.
    insertRow(db, "app_settings", {
      key: TOKEN_CACHE_KEY,
      value: JSON.stringify({ token: "stale-token", expiresAt: new Date(Date.now() + 30_000).toISOString() })
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "renewed-token", expires_in: 3600, token_type: "Bearer" }))
      .mockResolvedValueOnce(
        jsonResponse({ idEnlace: 1, urlEnlace: "https://s.wompi.sv/AbC123xY-", urlEnlaceLargo: "https://pagos.wompi.sv/L?id=1" })
      );
    vi.stubGlobal("fetch", fetchMock);

    await new WompiApiService(realEnv(sqliteD1(db))).createPaymentLink(intent());

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe("https://id.wompi.sv/connect/token");
    const [, linkInit] = fetchMock.mock.calls[1];
    expect((linkInit?.headers as Record<string, string>).authorization).toBe("Bearer renewed-token");
    expect(await cachedToken(db)).toContain("renewed-token");
  });

  it("invalidates the cache and retries once with a fresh token on a 401 from create", async () => {
    const db = migratedDatabase();
    insertRow(db, "app_settings", {
      key: TOKEN_CACHE_KEY,
      value: JSON.stringify({ token: "revoked-token", expiresAt: new Date(Date.now() + 3600_000).toISOString() })
    });
    const fetchMock = vi
      .fn()
      // First EnlacePago with the (server-side revoked) cached token → 401.
      .mockResolvedValueOnce(new Response("token inválido", { status: 401 }))
      // Retry: fresh token fetch, then a successful create.
      .mockResolvedValueOnce(jsonResponse({ access_token: "retry-token", expires_in: 3600, token_type: "Bearer" }))
      .mockResolvedValueOnce(
        jsonResponse({ idEnlace: 7, urlEnlace: "https://s.wompi.sv/GhI789kL-", urlEnlaceLargo: "https://pagos.wompi.sv/L?id=7" })
      );
    vi.stubGlobal("fetch", fetchMock);

    const link = await new WompiApiService(realEnv(sqliteD1(db))).createPaymentLink(intent());
    expect(link.idEnlace).toBe(7);

    // 3 calls: failed create (cached token), token refetch, successful create.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect((fetchMock.mock.calls[0][1]?.headers as Record<string, string>).authorization).toBe("Bearer revoked-token");
    expect(fetchMock.mock.calls[1][0]).toBe("https://id.wompi.sv/connect/token");
    expect((fetchMock.mock.calls[2][1]?.headers as Record<string, string>).authorization).toBe("Bearer retry-token");
    // The revoked token was replaced in the cache.
    expect(await cachedToken(db)).toContain("retry-token");
  });

  it("does not retry a second time if the fresh token is also rejected with 401", async () => {
    const db = migratedDatabase();
    insertRow(db, "app_settings", {
      key: TOKEN_CACHE_KEY,
      value: JSON.stringify({ token: "revoked-token", expiresAt: new Date(Date.now() + 3600_000).toISOString() })
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("token inválido", { status: 401 }))
      .mockResolvedValueOnce(jsonResponse({ access_token: "retry-token", expires_in: 3600, token_type: "Bearer" }))
      .mockResolvedValueOnce(new Response("token inválido", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    const error = await new WompiApiService(realEnv(sqliteD1(db))).createPaymentLink(intent()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WompiApiError);
    expect((error as WompiApiError).message).toContain("401");
    // No third create attempt: failed create, refetch, failed retry = 3 calls.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

function intent(overrides: Partial<DonationIntentRecord> = {}): DonationIntentRecord {
  return {
    id: "di_test",
    status: "PENDING",
    amount_cents: 2550,
    donor_name: "Juan Donante",
    donor_document_type: "13",
    donor_document: "000000000",
    donor_email: "juan@example.org",
    donor_phone: null,
    direccion_departamento: "06",
    direccion_municipio: "22",
    direccion_distrito: "01",
    direccion_complemento: "San Salvador",
    donor_pais: null,
    gift_type: null,
    wompi_id_enlace: null,
    wompi_url_enlace: null,
    wompi_url_enlace_largo: null,
    document_id: null,
    client_ip: null,
    datos_token_hash: null,
    rate_limit_claim_id: null,
    provider_creation_claim_id: null,
    paid_at: null,
    created_at: "2026-07-05T12:00:00.000Z",
    updated_at: "2026-07-05T12:00:00.000Z",
    expires_at: "2026-07-05T13:00:00.000Z",
    ...overrides
  };
}

async function cachedToken(db: DatabaseSync): Promise<string> {
  return String(await new Repository(sqliteD1(db)).getSetting(TOKEN_CACHE_KEY));
}

function realEnv(database: D1Database = sqliteD1(migratedDatabase())): Env {
  return {
    DB: database,
    ISSUANCE_QUEUE: {} as Queue,
    ASSETS: {} as Fetcher,
    ARCHIVE: {} as R2Bucket,
    APP_ENV: "local",
    MOCK_EXTERNAL_SERVICES: "false",
    APP_ORIGIN: "https://app.example.org",
    WOMPI_CLIENT_ID: "test-client-id",
    WOMPI_CLIENT_SECRET: "test-client-secret",
    EMISOR_CONFIG_JSON: JSON.stringify(emisorConfig()),
    MH_CERT_XML: signingCertificateXml,
    MH_CERT_PASSWORD: "test-certificate-password",
    MH_USER_TEST: "test-mh-user",
    MH_PASSWORD_TEST: "test-mh-password",
    MH_AUTH_URL_TEST: "https://apitest.dtes.mh.gob.sv/seguridad/auth",
    MH_RECEPCION_URL_TEST: "https://apitest.dtes.mh.gob.sv/fesv/recepciondte",
    MH_ANULACION_URL_TEST: "https://apitest.dtes.mh.gob.sv/fesv/anulardte"
  };
}

function mockEnv(): Env {
  return { ...realEnv(), MOCK_EXTERNAL_SERVICES: "true" };
}

function emisorConfig() {
  return {
    tipoDocumento: "36",
    numDocumento: "10000000000001",
    nrc: null,
    nombre: "Iglesia Demo",
    codActividad: "94910",
    descActividad: "Actividades de organizaciones religiosas",
    nombreComercial: "Iglesia Demo",
    direccion: { departamento: "06", municipio: "22", distrito: "01", complemento: "San Salvador, El Salvador" },
    telefono: "70000003",
    correo: "dte@example.org",
    codEstable: "0001",
    codEstableMH: "0001",
    codPuntoVenta: "01",
    codPuntoVentaMH: "0001",
    controlPrefix: "00010001",
    defaultReceptorTipoDocumento: "13",
    defaultCodPais: "SV",
    defaultDonationType: 1,
    defaultUnidadMedida: 99,
    paymentMethodCode: null,
    responsable: { nombre: "Responsable Legal", tipoDocumento: "13", numeroDocumento: "000000000", tipoEstablecimiento: "02" }
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function expectSafeConfigurationError(error: unknown): void {
  expect(error).toBeInstanceOf(WompiApiError);
  const wompiError = error as WompiApiError;
  expect(wompiError.code).toBe("wompi_configuration_error");
  expect(wompiError.cause).toBeInstanceOf(Error);
  const message = wompiError.message;
  expect(message).toBe(WOMPI_CONFIGURATION_ERROR);
  for (const forbidden of INTERNAL_CONFIGURATION_TEXT) {
    expect(message).not.toContain(forbidden);
  }
}

async function generatedCertificateXml(password: string): Promise<string> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-512"
    },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  const spki = new Uint8Array((await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer);
  const passwordHash = hexFromBytes(new Uint8Array(await crypto.subtle.digest("SHA-512", utf8Bytes(password))));
  return `<CertificadoMH><nit>10000000000001</nit><publicKey><encodied>${bytesToBase64(spki)}</encodied></publicKey><privateKey><encodied>${bytesToBase64(pkcs8)}</encodied><clave>${passwordHash}</clave></privateKey><activo>true</activo></CertificadoMH>`;
}
