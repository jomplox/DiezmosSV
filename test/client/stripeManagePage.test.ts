import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  STRIPE_MANAGE_PATH,
  isStripeManagePath,
  stripeManageTokenFromHash
} from "../../src/client/donation";
import { StripeManagePage, stripeManageFailure } from "../../src/client/stripeManagePage";

const token = "Abc_def-123".padEnd(43, "x");
const pageSource = readFileSync(resolve(import.meta.dirname, "../../src/client/stripeManagePage.tsx"), "utf8");
const mainSource = readFileSync(resolve(import.meta.dirname, "../../src/client/main.tsx"), "utf8");

describe("monthly gift management page", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("lives at its own donor path and reads the personal token from the fragment only", () => {
    expect(STRIPE_MANAGE_PATH).toBe("/donar/stripe/administrar");
    expect(isStripeManagePath("/donar/stripe/administrar")).toBe(true);
    expect(isStripeManagePath("/donar/stripe/administrar/")).toBe(true);
    expect(isStripeManagePath("/donar/stripe/resultado")).toBe(false);

    expect(stripeManageTokenFromHash(`#acceso=${token}`)).toBe(token);
    expect(stripeManageTokenFromHash("")).toBeNull();
    expect(stripeManageTokenFromHash("#acceso=corto")).toBeNull();
    expect(stripeManageTokenFromHash(`#acceso=${token}x`)).toBeNull();
    expect(stripeManageTokenFromHash(`#otro=${token}`)).toBeNull();
  });

  it("offers the approved management button when the link carries a token", () => {
    stubLocation(`#acceso=${token}`);

    const html = renderToStaticMarkup(createElement(StripeManagePage));

    expect(html).toContain("<h1>Diezmos y Ofrendas</h1>");
    expect(html).toContain("Su entrega mensual");
    expect(html).toContain(
      "Puede cambiar el método de su entrega mensual o cancelarla en la página segura de Stripe."
    );
    expect(html).toContain("Administrar mi entrega mensual</button>");
    expect(html).not.toContain(token);
  });

  it("explains an unusable link without offering the button", () => {
    stubLocation("");

    const html = renderToStaticMarkup(createElement(StripeManagePage));

    expect(html).toContain("Este enlace ya venció. Use el enlace de su constancia mensual más reciente o escríbanos a");
    expect(html).not.toContain("Administrar mi entrega mensual</button>");
  });

  it("maps the Worker's answers to the approved messages", () => {
    expect(stripeManageFailure(410, { error: "stripe_portal_link_expired" })).toEqual({ kind: "expired" });
    expect(stripeManageFailure(409, { error: "stripe_portal_link_canceled" })).toEqual({ kind: "canceled" });
    expect(stripeManageFailure(429, {
      error: "too_many_attempts",
      message: "Demasiados intentos. Espere 15 minutos e intente de nuevo."
    })).toEqual({ kind: "retry", message: "Demasiados intentos. Espere 15 minutos e intente de nuevo." });
  });

  it("reveals the page once fonts and branding settle, like the other donor pages", () => {
    expect(mainSource).toMatch(/!isStripeManagePath\(window\.location\.pathname\)/);
  });

  // A new donor-facing surface gets its own guard (AGENTS.md → Enforcement).
  it("keeps transactional vocabulary out of the page", () => {
    const executableSource = pageSource.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    for (const forbidden of [
      "pagar", "pago", "comprar", "compra", "cliente", "precio", "costo", "checkout", "carrito", "orden"
    ]) {
      expect(executableSource, forbidden).not.toMatch(new RegExp(`\\b${forbidden}\\b`, "iu"));
    }
  });
});

function stubLocation(hash: string): void {
  const location = {
    origin: "https://example.org",
    hostname: "example.org",
    pathname: "/donar/stripe/administrar",
    search: "",
    hash
  };
  vi.stubGlobal("window", { location } as unknown as Window & typeof globalThis);
}
