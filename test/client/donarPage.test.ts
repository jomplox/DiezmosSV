import { readFileSync } from "node:fs";
import { CHECKOUT_WINDOW_MINUTES, CHECKOUT_WINDOW_MS } from "../../src/shared/checkout";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DONAR_AMOUNT_CHIPS,
  DONAR_BACK_LABEL,
  DONAR_CONTINUE_LABEL,
  DONAR_DOMESTIC_DEPARTMENTS,
  DONAR_EDIT_LABEL,
  DONAR_FALLBACK_MESSAGE,
  DONAR_FOREIGN_COUNTRIES,
  DONAR_FOREIGN_GEOGRAPHY_CODE,
  DONAR_HERO_PLACEHOLDER,
  DONAR_INTENT_PATH,
  DONAR_POLL_INTERVAL_MS,
  DONAR_POLL_TIMEOUT_MS,
  DONAR_STEP_COUNT_SV,
  DONAR_SUPPORT_EMAIL,
  DONAR_STEP_COUNT_US,
  DONAR_THANK_YOU_BODY,
  DONAR_THANK_YOU_TITLE,
  DONAR_VERIFYING_NOTICE_DELAY_MS,
  DONAR_WIDGET_VERIFYING_MESSAGE,
  DONAR_WOMPI_CHECKOUT_ORIGIN,
  GIVEBUTTER_RENDER_TIMEOUT_MS,
  STRIPE_FREQ_MONTHLY_LABEL,
  STRIPE_FREQ_ONCE_LABEL,
  STRIPE_MONTHLY_LABEL,
  STRIPE_US_COUNTRY_CODE,
  stripeIntro,
  DONAR_CHANGE_DOOR_LABEL,
  DONAR_DOOR_EEUU_DESC,
  DONAR_DOOR_EEUU_LABEL,
  DONAR_DOOR_SV_DESC,
  DONAR_DOOR_SV_LABEL,
  DONAR_GIFT_TYPE_LABEL,
  DONAR_LANDING_HEADING,
  DONAR_LANDING_SUBTITLE,
  donarLandingUnifierChurch,
  DONAR_LANDING_UNIFIER_LEAD,
  DONAR_ROUTE_PARAM,
  donarAmountDisplay,
  donarStepIndicator,
  doorFromSearch,
  routeParamForDoor,
  DONAR_AMOUNT_CHIPS_US,
  DONAR_FREQUENT_COUNTRIES,
  DONAR_STEP_TITLE_DATOS,
  DONAR_STEP_TITLE_ENTREGA,
  clearDonationFieldErrors,
  donationAmountValidationMessage,
  donationFormValidationMessage,
  donationIntentBody,
  donationStep1FieldErrors,
  giftLimitsFrom,
  donationStep1ValidationMessage,
  donationStep2FieldErrors,
  donationStep2ValidationMessage,
  isUsDonation,
  graciasDisplayFromSearch,
  isDonarGraciasPath,
  isDonarPath,
  widgetUrlFrom
} from "../../src/client/donation";

// The donor-facing wizard lives in its own module (src/client/donarPage.tsx);
// App.tsx keeps only the thin path branch that mounts it. Source-contract
// assertions read whichever file now owns the markup.
const appSource = readFileSync(resolve(import.meta.dirname, "../../src/client/App.tsx"), "utf8");
const donationSource = readFileSync(resolve(import.meta.dirname, "../../src/client/donation.ts"), "utf8");
const donarSource = readFileSync(resolve(import.meta.dirname, "../../src/client/donarPage.tsx"), "utf8");
const stripeDonationFormSource = readFileSync(resolve(import.meta.dirname, "../../src/client/stripeDonationForm.tsx"), "utf8");
const stripeResultPageSource = readFileSync(resolve(import.meta.dirname, "../../src/client/stripeResultPage.tsx"), "utf8");
const stripeAcknowledgmentSource = readFileSync(resolve(import.meta.dirname, "../../src/worker/services/stripeAcknowledgment.ts"), "utf8");
const stripeAnnualStatementSource = readFileSync(resolve(import.meta.dirname, "../../src/worker/services/stripeAnnualStatement.ts"), "utf8");
const workerSource = readFileSync(resolve(import.meta.dirname, "../../src/worker/index.ts"), "utf8");
const stylesSource = readFileSync(resolve(import.meta.dirname, "../../src/client/styles.css"), "utf8");
const mainSource = readFileSync(resolve(import.meta.dirname, "../../src/client/main.tsx"), "utf8");

describe("donar page routing", () => {
  it("recognizes the public donation routes (with and without trailing slash)", () => {
    expect(isDonarPath("/")).toBe(true);
    expect(isDonarPath("/donar")).toBe(true);
    expect(isDonarPath("/donar/")).toBe(true);
    expect(isDonarPath("/donar/gracias")).toBe(false);
    expect(isDonarPath("/admin")).toBe(false);
    expect(isDonarPath("/documents")).toBe(false);

    expect(isDonarGraciasPath("/donar/gracias")).toBe(true);
    expect(isDonarGraciasPath("/donar/gracias/")).toBe(true);
    expect(isDonarGraciasPath("/donar")).toBe(false);
  });

  it("branches on pathname in App before any session/token check so /donar renders without a session", () => {
    // The public views must be returned above the `if (!token || !user)` auth gate.
    const donarBranch = appSource.indexOf("isDonarPath(");
    const graciasBranch = appSource.indexOf("isDonarGraciasPath(");
    const authGate = appSource.indexOf("if (!token || !user)");
    expect(donarBranch).toBeGreaterThan(-1);
    expect(graciasBranch).toBeGreaterThan(-1);
    expect(authGate).toBeGreaterThan(-1);
    expect(donarBranch).toBeLessThan(authGate);
    expect(graciasBranch).toBeLessThan(authGate);
    // Renders dedicated standalone components.
    expect(appSource).toContain("<DonarPage");
    expect(appSource).toContain("<DonarGraciasPage");
  });

  it("keeps App.tsx as the thin mount: the wizard lives in the extracted donarPage module", () => {
    // The components are imported from the dedicated module...
    expect(appSource).toContain('from "./donarPage"');
    // ...and no longer defined inline in App.tsx.
    expect(appSource).not.toContain("function DonarPage");
    expect(appSource).not.toContain("function DonarThankYou");
    expect(appSource).not.toContain("function DonarGraciasPage");
    expect(donarSource).toContain("function DonarPage");
    expect(donarSource).toContain("function DonarThankYou");
    expect(donarSource).toContain("function DonarGraciasPage");
  });
});

describe("donar form validation", () => {
  // Name and email are no longer collected on the form — the donor types them on
  // Wompi's hosted sheet — so the validated input carries only documento, teléfono,
  // dirección, and monto.
  const base = {
    amount: "10.00",
    giftType: "DIEZMO" as const,
    donorDocumentType: "13" as const,
    donorDocument: "10000001-9",
    donorName: "",
    foreignResident: false,
    pais: "",
    departamento: "06",
    municipio: "23",
    distrito: "14"
  };

  it("accepts a fully valid DUI donation", () => {
    expect(donationFormValidationMessage(base)).toBe("");
  });

  // Wompi's production sheet forces the donor's address and phone, so /donar stopped
  // asking for either: the form must validate without them, and the intent body must
  // not carry them at all.
  it("validates without an address or phone — Wompi collects both", () => {
    // base no longer carries an address or phone at all — DonationFormInput dropped
    // both, so this is the real shape /donar submits.
    expect(donationFormValidationMessage(base)).toBe("");
    expect(donationStep2ValidationMessage(base)).toBe("");
    expect(donationStep2FieldErrors(base)).toEqual({});
  });

  it("omits address and phone from the intent body", () => {
    expect(donationIntentBody(base)).not.toHaveProperty("complemento");
    expect(donationIntentBody(base)).not.toHaveProperty("donorPhone");
  });

  it("requires the donor to choose diezmo or ofrenda first", () => {
    expect(donationFormValidationMessage({ ...base, giftType: "" })).toBe("Seleccione si es diezmo u ofrenda.");
    expect(donationFormValidationMessage({ ...base, giftType: "OFRENDA" })).toBe("");
  });

  it("validates the empresa NIT format (14 digits) and requires the razón social", () => {
    const nitBase = { ...base, donorDocumentType: "36" as const, donorDocument: "0614-000000-112-1", donorName: "Empresa Ejemplo, S.A. de C.V." };
    expect(donationFormValidationMessage(nitBase)).toBe("");
    // Unhyphenated 14-digit input is also valid (format-only, no check digit).
    expect(donationFormValidationMessage({ ...nitBase, donorDocument: "06140000001121" })).toBe("");
    // Donor-facing copy frames the 36 type as the empresa's NIT.
    expect(donationFormValidationMessage({ ...nitBase, donorDocument: "0614000000112" })).toBe("Ingrese el NIT de la empresa (14 dígitos).");
    // Razón social is required for Empresa (36) only, capped at 200 characters.
    expect(donationFormValidationMessage({ ...nitBase, donorName: "  " })).toBe("Ingrese la razón social.");
    expect(donationFormValidationMessage({ ...nitBase, donorName: "x".repeat(201) })).toBe("La razón social no debe exceder 200 caracteres.");
    // Non-empresa types never require a razón social.
    expect(donationFormValidationMessage({ ...base, donorName: "" })).toBe("");
  });

  // What intake accepts is owned by src/shared/donorIntake.ts. These pin that Paso 2
  // refuses it here, on the document field, instead of after the donor submits.
  it.each(["03", "02"] as const)("refuses a 21-character passport or carnet (%s) on the document field", (donorDocumentType) => {
    const refusal = { donorDocument: "Ingrese su documento (entre 5 y 20 caracteres)." };
    expect(donationStep2FieldErrors({ ...base, donorDocumentType, donorDocument: "X".repeat(20) })).toEqual({});
    expect(donationStep2FieldErrors({ ...base, donorDocumentType, donorDocument: "X".repeat(21) })).toEqual(refusal);
    expect(donationStep2FieldErrors({ ...base, donorDocumentType, donorDocument: "A123" })).toEqual(refusal);
  });

  it("refuses a 21-character Otro document on the document field", () => {
    expect(donationStep2FieldErrors({ ...base, donorDocumentType: "37", donorDocument: "X".repeat(20) })).toEqual({});
    expect(donationStep2FieldErrors({ ...base, donorDocumentType: "37", donorDocument: "X".repeat(21) })).toEqual({
      donorDocument: "El documento no debe exceder 20 caracteres."
    });
  });

  it("requires a país instead of the departamento/municipio/distrito on the foreign path", () => {
    const foreign = { ...base, foreignResident: true, pais: "US", departamento: "", municipio: "", distrito: "" };
    expect(donationFormValidationMessage(foreign)).toBe("");
    expect(donationFormValidationMessage({ ...foreign, pais: "" })).toBe("Seleccione su país de residencia.");
    // The foreign street address rides in on the Wompi webhook and reaches the CDE
    // through the DireccionExtranjera apéndice — /donar no longer asks for it.
  });

  it("requires an amount of at least $1", () => {
    expect(donationFormValidationMessage({ ...base, amount: "" })).toBe("Ingrese un monto válido en dólares.");
    expect(donationFormValidationMessage({ ...base, amount: "0" })).toBe("El monto mínimo de donación es $1.00.");
    expect(donationFormValidationMessage({ ...base, amount: "0.50" })).toBe("El monto mínimo de donación es $1.00.");
  });

  it("validates the DUI check digit only when the document type is DUI (13)", () => {
    expect(donationFormValidationMessage({ ...base, donorDocument: "90000002-0" })).toBe("Revise el número de DUI.");
    // Type "Otro" (37) skips the DUI check-digit rule.
    expect(donationFormValidationMessage({ ...base, donorDocumentType: "37", donorDocument: "PASAPORTE-123" })).toBe("");
  });

  it("requires the document and the geography (name/email/dirección are collected on Wompi)", () => {
    expect(donationFormValidationMessage({ ...base, donorDocumentType: "37", donorDocument: "  " })).toBe("Ingrese su documento.");
    expect(donationFormValidationMessage({ ...base, departamento: "" })).toBe("Seleccione un departamento.");
    expect(donationFormValidationMessage({ ...base, municipio: "" })).toBe("Seleccione un municipio.");
    expect(donationFormValidationMessage({ ...base, distrito: "" })).toBe("Seleccione un distrito.");
  });

  describe("per-step split (wizard)", () => {
    it("step 1 validates only the gift type and the amount", () => {
      expect(donationStep1ValidationMessage({ giftType: "", amount: "10.00" })).toBe("Seleccione si es diezmo u ofrenda.");
      expect(donationStep1ValidationMessage({ giftType: "DIEZMO", amount: "" })).toBe("Ingrese un monto válido en dólares.");
      expect(donationStep1ValidationMessage({ giftType: "DIEZMO", amount: "0.50" })).toBe("El monto mínimo de donación es $1.00.");
      expect(donationStep1ValidationMessage({ giftType: "OFRENDA", amount: "5.00" })).toBe("");
    });

    it("step 1 refuses an amount above the El Salvador maximum", () => {
      expect(donationStep1FieldErrors({ giftType: "DIEZMO", amount: "20000.00" })).toEqual({});
      expect(donationStep1FieldErrors({ giftType: "DIEZMO", amount: "20000.01" })).toEqual({
        amount: "El monto debe estar entre $1.00 y $20,000.00."
      });
    });

    it("step 1 refuses an amount above the maximum the Worker states is active", () => {
      expect(donationStep1FieldErrors({ giftType: "DIEZMO", amount: "1000.00" }, 100_000)).toEqual({});
      expect(donationStep1FieldErrors({ giftType: "DIEZMO", amount: "1000.01" }, 100_000)).toEqual({
        amount: "El monto debe estar entre $1.00 y $1,000.00."
      });
    });

    it("the U.S. Paso 1 refuses an amount above Stripe's maximum when the Worker states one", () => {
      expect(donationAmountValidationMessage("25000.00", 2_500_000)).toBe("");
      expect(donationAmountValidationMessage("25000.01", 2_500_000)).toBe("El monto debe estar entre $1.00 y $25,000.00.");
      expect(donationAmountValidationMessage("0.99", 2_500_000)).toBe("El monto mínimo de donación es $1.00.");
    });

    it("reads the gift limits from the branding payload, or none when they are absent or malformed", () => {
      const giftLimits = { svMaxCents: 100_000, stripeMaxCents: 2_500_000 };
      expect(giftLimitsFrom({ displayName: "Iglesia Central", giftLimits })).toEqual(giftLimits);
      for (const malformed of [null, {}, { giftLimits: null }, { giftLimits: { svMaxCents: 100_000 } }, { giftLimits: { svMaxCents: "100000", stripeMaxCents: 0 } }]) {
        expect(giftLimitsFrom(malformed)).toBeNull();
      }
    });

    it("the U.S. Paso 1 keeps its own amount rule: the El Salvador maximum does not apply", () => {
      expect(donationAmountValidationMessage("20000.01")).toBe("");
      expect(donationAmountValidationMessage("")).toBe("Ingrese un monto válido en dólares.");
      expect(donationAmountValidationMessage("abc")).toBe("Ingrese un monto válido en dólares.");
      // The Worker's U.S. lane refuses a dangling point, so Paso 1 does too.
      expect(donationAmountValidationMessage("50.")).toBe("Ingrese un monto válido en dólares.");
      expect(donationAmountValidationMessage("50.5")).toBe("");
      expect(donationAmountValidationMessage("0.99")).toBe("El monto mínimo de donación es $1.00.");
      expect(donationAmountValidationMessage("1")).toBe("");
      expect(donationAmountValidationMessage("125.00")).toBe("");
    });

    it("step 2 validates identity + geography and ignores the step-1 fields", () => {
      // Amount/giftType are already locked by Paso 1: garbage there must not block Paso 2.
      const step2Valid = { ...base, amount: "", giftType: "" as const };
      expect(donationStep2ValidationMessage(step2Valid)).toBe("");
      expect(donationStep2ValidationMessage({ ...step2Valid, donorDocument: "90000002-0" })).toBe("Revise el número de DUI.");
      expect(donationStep2ValidationMessage({ ...step2Valid, departamento: "" })).toBe("Seleccione un departamento.");
    });

    it("the full validator is exactly step 1 then step 2 (messages and order unchanged)", () => {
      const samples = [
        base,
        { ...base, giftType: "" as const },
        { ...base, amount: "0" },
        { ...base, donorDocument: "90000002-0" },
        { ...base, departamento: "" },
        { ...base, foreignResident: true, pais: "", departamento: "", municipio: "", distrito: "" }
      ];
      for (const sample of samples) {
        expect(donationFormValidationMessage(sample)).toBe(
          donationStep1ValidationMessage(sample) || donationStep2ValidationMessage(sample)
        );
      }
    });
  });
});

describe("donar amount chips", () => {
  it("offers the $50 / $150 / $250 / $500 quick amounts", () => {
    expect(DONAR_AMOUNT_CHIPS).toEqual([50, 150, 250, 500]);
  });

  it("the US door offers accessible round amount anchors", () => {
    expect(DONAR_AMOUNT_CHIPS_US).toEqual([50, 100, 250, 500]);
    expect(donarSource).toContain("usDonation ? DONAR_AMOUNT_CHIPS_US : DONAR_AMOUNT_CHIPS");
  });
});

describe("donar per-field validation", () => {
  const base = {
    amount: "25.00",
    giftType: "DIEZMO" as const,
    donorDocumentType: "13" as const,
    donorDocument: "10000001-9",
    donorName: "",
    foreignResident: false,
    pais: "",
    departamento: "06",
    municipio: "23",
    distrito: "01",
  };

  it("returns EVERY invalid field at once (no one-error-at-a-time whack-a-mole)", () => {
    const errors = donationStep2FieldErrors({
      ...base,
      donorDocument: "90000002-0",
      departamento: "",
      municipio: "",
      distrito: ""
    });
    expect(errors).toEqual({
      donorDocument: "Revise el número de DUI.",
      departamento: "Seleccione un departamento.",
      municipio: "Seleccione un municipio.",
      distrito: "Seleccione un distrito."
    });
  });

  it("reports the empresa NIT and razón social independently", () => {
    const errors = donationStep2FieldErrors({
      ...base,
      donorDocumentType: "36",
      donorDocument: "123",
      donorName: " "
    });
    expect(errors.donorDocument).toBe("Ingrese el NIT de la empresa (14 dígitos).");
    expect(errors.donorName).toBe("Ingrese la razón social.");
  });

  it("gates the foreign path on país and never on the domestic cascade", () => {
    const errors = donationStep2FieldErrors({
      ...base,
      foreignResident: true,
      pais: "",
      departamento: "",
      municipio: "",
      distrito: ""
    });
    expect(errors.pais).toBe("Seleccione su país de residencia.");
    expect(errors.departamento).toBeUndefined();
  });

  it("step 1 reports gift type and amount together", () => {
    expect(donationStep1FieldErrors({ giftType: "", amount: "" })).toEqual({
      giftType: "Seleccione si es diezmo u ofrenda.",
      amount: "Ingrese un monto válido en dólares."
    });
    expect(donationStep1FieldErrors({ giftType: "OFRENDA", amount: "5.00" })).toEqual({});
  });

  it("editing a field clears its own error — and only errors that edit can affect", () => {
    const errors = {
      donorDocument: "Revise el número de DUI.",
      departamento: "Seleccione un departamento."
    };
    // Typing in the document clears only the document message.
    expect(clearDonationFieldErrors(errors, ["donorDocument"])).toEqual({
      departamento: "Seleccione un departamento."
    });
    // Switching the document TYPE re-scopes document + razón rules.
    expect(clearDonationFieldErrors({ ...errors, donorName: "Ingrese la razón social." }, ["donorDocumentType"])).toEqual({
      departamento: "Seleccione un departamento."
    });
    // Toggling extranjero swaps which geography fields exist.
    expect(clearDonationFieldErrors(errors, ["foreignResident"])).toEqual({
      donorDocument: "Revise el número de DUI."
    });
    // Untouched-field edits return the same object (no pointless re-renders).
    expect(clearDonationFieldErrors(errors, ["donorName"])).toBe(errors);
  });

  it("the legacy single-message validators reduce the field maps in the pinned order", () => {
    const sample = { ...base, donorDocument: "90000002-0", departamento: "" };
    expect(donationStep2ValidationMessage(sample)).toBe("Revise el número de DUI.");
  });
});

describe("donar step labels", () => {
  it("labels the working steps under the brand title — entrega framing, never 'pago'", () => {
    expect(DONAR_STEP_TITLE_DATOS).toBe("Sus datos");
    expect(DONAR_STEP_TITLE_ENTREGA).toBe("Su entrega");
    expect(donarSource).toContain("donar-step-label");
    expect(stylesSource).toContain(".donar-step-label");
    // The h1 stays the ceremonial brand title on every step; a brand-demoting
    // compact header was tried and rolled back as a visual regression.
    expect(donarSource).not.toContain("donar-compact-head");
  });

  // Doctrinal guard, not a style preference: a diezmo or ofrenda is voluntary and
  // given expecting nothing in return, so the donor is never "paying" and never a
  // customer buying something. Transactional verbs must not reach donor-facing copy.
  // MH catalog labels (CAT-017 "forma de pago", "Cuentas por pagar del receptor") and
  // Wompi API field names (EnlacePago, formaPago) are external vocabulary and exempt —
  // neither appears in this file. See AGENTS.md → Donor-facing language.
  it("keeps transactional vocabulary out of every donor-facing Stripe and wizard surface", () => {
    // The Worker words its refusals itself and the page shows them as they come.
    const refusals = workerSource.split("const STRIPE_CHECKOUT_REFUSALS")[1].split("\n};")[0];
    const refusalMessages = [...refusals.matchAll(/message: "(.+)"/g)].map(([, message]) => message);
    expect(refusalMessages).toContain(
      "Su entrega no llegó a iniciarse y no se ha recibido nada. Puede comenzar de nuevo."
    );
    const donorFacingSources = [
      ["Stripe refusals", refusalMessages.join("\n")],
      ["donation helpers", donationSource],
      ["donor wizard", donarSource],
      ["Stripe embedded form", stripeDonationFormSource],
      ["Stripe result page", stripeResultPageSource],
      ["Stripe immediate acknowledgment", stripeAcknowledgmentSource],
      ["Stripe annual statement", stripeAnnualStatementSource]
    ] as const;
    const forbiddenTerms = [
      "pagar",
      "pago",
      "comprar",
      "compra",
      "cliente",
      "precio",
      "costo",
      "checkout",
      "carrito",
      "orden"
    ];

    for (const [name, source] of donorFacingSources) {
      // Technical comments may correctly discuss a provider checkout. Strip them
      // so the guard targets executable strings/JSX that can reach a donor.
      let executableSource = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
      if (name === "donation helpers") {
        // The helper also owns provider-only routing identifiers. Remove only the
        // exact technical literals so an accidental donor-visible "checkout" copy
        // elsewhere in the same module still trips this guard.
        for (const literal of [
          "../shared/checkout",
          "/api/donations/stripe/checkout",
          "checkout.stripe.com",
          "checkout.stripe.test",
          '"checkout"'
        ]) {
          executableSource = executableSource.replaceAll(literal, "technical-provider-token");
        }
      }
      for (const forbidden of forbiddenTerms) {
        expect(
          executableSource,
          `${name} contains donor-facing transactional vocabulary: ${forbidden}`
        ).not.toMatch(new RegExp(`\\b${forbidden}\\b`, "iu"));
      }
    }
  });

  it("keeps deployment placeholder organization names out of donor-facing source", () => {
    expect(`${donationSource}\n${donarSource}`).not.toContain("ExampleOrganization");
  });
});

describe("donar frequent countries", () => {
  it("surfaces the diaspora countries in a Frecuentes optgroup above the full CAT-020 list", () => {
    expect(DONAR_FREQUENT_COUNTRIES.map((option) => option.code)).toEqual(["US", "CA", "ES", "GT", "MX", "HN", "IT", "AU"]);
    expect(donarSource).toContain("frequentOptions={DONAR_FREQUENT_COUNTRIES}");
    expect(donarSource).toContain("<optgroup");
  });
});

describe("donar wizard helpers", () => {
  it("labels the steps as 'Paso n de m'", () => {
    expect(donarStepIndicator(1, 3)).toBe("Paso 1 de 3");
    expect(donarStepIndicator(2, 3)).toBe("Paso 2 de 3");
    expect(donarStepIndicator(2, 2)).toBe("Paso 2 de 2");
  });

  it("counts 3 SV steps (monto, datos, entrega) and 2 US steps (monto, Stripe)", () => {
    expect(DONAR_STEP_COUNT_SV).toBe(3);
    expect(DONAR_STEP_COUNT_US).toBe(2);
  });

  it("formats the summary amount as a two-decimal dollar figure", () => {
    expect(donarAmountDisplay("125")).toBe("$125.00");
    expect(donarAmountDisplay("12.5")).toBe("$12.50");
    expect(donarAmountDisplay(" 25.00 ")).toBe("$25.00");
    // Only rendered after Paso 1 validates, but degrade gracefully anyway.
    expect(donarAmountDisplay("")).toBe("$0.00");
  });

  it("pins the wizard chrome labels", () => {
    expect(DONAR_CONTINUE_LABEL).toBe("Continuar");
    expect(DONAR_BACK_LABEL).toBe("← Atrás");
    expect(DONAR_EDIT_LABEL).toBe("Editar");
    expect(DONAR_HERO_PLACEHOLDER).toBe("0.00");
    // US Paso 1 segmented control: Única | Mensual.
    expect(STRIPE_FREQ_ONCE_LABEL).toBe("Única");
    expect(STRIPE_FREQ_MONTHLY_LABEL).toBe("Mensual");
  });
});

describe("donar intent body", () => {
  const base = {
    amount: " 10.00 ",
    giftType: "DIEZMO" as const,
    donorDocumentType: "13" as const,
    donorDocument: "10000001-9",
    donorName: "",
    foreignResident: false,
    pais: "",
    departamento: "06",
    municipio: "23",
    distrito: "14"
  };

  it("sends the donor-chosen geography and omits pais/donorName on the domestic path", () => {
    expect(donationIntentBody(base)).toEqual({
      amount: "10.00",
      giftType: "DIEZMO",
      donorDocumentType: "13",
      donorDocument: "10000001-9",
      donorName: undefined,
      departamento: "06",
      municipio: "23",
      distrito: "14",
      pais: undefined,
    });
  });

  it("omits giftType when none is chosen (legacy / US callers)", () => {
    expect(donationIntentBody({ ...base, giftType: "" }).giftType).toBeUndefined();
  });

  it("includes the razón social only for NIT (36) donors", () => {
    const body = donationIntentBody({ ...base, donorDocumentType: "36", donorDocument: "0614-000000-112-1", donorName: " Empresa Ejemplo, S.A. de C.V. " });
    expect(body.donorName).toBe("Empresa Ejemplo, S.A. de C.V.");
    // A stray razón social on a non-NIT type is never sent.
    expect(donationIntentBody({ ...base, donorName: "Ignorada" }).donorName).toBeUndefined();
  });

  it("sends the 00/00/00 geography plus the CAT-020 país on the foreign path", () => {
    const body = donationIntentBody({ ...base, foreignResident: true, pais: "US", departamento: "", municipio: "", distrito: "" });
    expect(body.departamento).toBe(DONAR_FOREIGN_GEOGRAPHY_CODE);
    expect(body.municipio).toBe(DONAR_FOREIGN_GEOGRAPHY_CODE);
    expect(body.distrito).toBe(DONAR_FOREIGN_GEOGRAPHY_CODE);
    expect(body.pais).toBe("US");
  });

  it("offers every CAT-020 country except El Salvador for the foreign residence select", () => {
    expect(DONAR_FOREIGN_COUNTRIES.length).toBeGreaterThan(100);
    expect(DONAR_FOREIGN_COUNTRIES.some((option) => String(option.code) === "SV")).toBe(false);
    expect(DONAR_FOREIGN_COUNTRIES.some((option) => option.code === "US")).toBe(true);
  });

  it("keeps the 00 pseudo-department out of the domestic departamento choices", () => {
    // "Otro (Para extranjeros)" is reachable only through the extranjero toggle;
    // offering it as a domestic departamento would trip the foreign-path server
    // validation without a país.
    expect(DONAR_DOMESTIC_DEPARTMENTS.some((option) => String(option.code) === DONAR_FOREIGN_GEOGRAPHY_CODE)).toBe(false);
    expect(DONAR_DOMESTIC_DEPARTMENTS.some((option) => option.code === "06")).toBe(true);
  });
});

describe("donar widget handoff", () => {
  it("feeds the widget urlEnlaceLargo with the esWidget flag appended", () => {
    expect(widgetUrlFrom("https://mock.wompi.sv/enlace-largo/abc?x=1")).toBe(
      "https://mock.wompi.sv/enlace-largo/abc?x=1&esWidget=1"
    );
  });

  // The poll must outlast Wompi's checkout, not the other way round: it previously gave
  // up at 3 minutes while Wompi kept the attempt interface open, so a donor still doing
  // the mandatory production 3DS challenge was dropped onto the neutral closing message.
  it("polls every ~5s for exactly as long as Wompi keeps the checkout open", () => {
    expect(DONAR_INTENT_PATH).toBe("/api/donations/intent");
    expect(DONAR_POLL_INTERVAL_MS).toBe(5_000);
    expect(DONAR_POLL_TIMEOUT_MS).toBe(CHECKOUT_WINDOW_MS);
    expect(DONAR_POLL_TIMEOUT_MS).toBe(CHECKOUT_WINDOW_MINUTES * 60_000);
  });

  it("flips to thanks on payment (result.paid) OR the legacy COMPLETED status", () => {
    // The donor's "thanks" must key on PAYMENT, not MH acceptance: the status endpoint
    // now returns { status, paid }, and the poll reacts to paid so the wizard reacts
    // the moment Wompi's webhook stamps paid_at — long before the CDE is accepted.
    // COMPLETED is kept as the legacy signal so an already-accepted intent still lands.
    const pollType = donarSource.indexOf("donarApi<{ status: string; paid: boolean }>");
    expect(pollType).toBeGreaterThan(-1);
    const pollBlock = donarSource.slice(pollType, pollType + 400);
    expect(pollBlock).toContain("result.paid");
    expect(pollBlock).toContain('result.status === "COMPLETED"');
    expect(pollBlock).toContain("confirmGift(");
  });

  it("closes the poll with a neutral message that never implies failure", () => {
    // Entrega framing: these are diezmos y ofrendas, never "pagos".
    expect(DONAR_FALLBACK_MESSAGE).toBe(
      "Si completó su entrega, recibirá su comprobante de donación por correo electrónico. Puede cerrar esta página."
    );
  });
});

describe("donar thank-you page", () => {
  it("reads identificadorEnlaceComercio, idTransaccion, and monto from the query string for display only", () => {
    const display = graciasDisplayFromSearch("?identificadorEnlaceComercio=DI-1&idTransaccion=TX-9&monto=12.34");
    expect(display.identificadorEnlaceComercio).toBe("DI-1");
    expect(display.idTransaccion).toBe("TX-9");
    expect(display.monto).toBe("12.34");
  });

  it("tolerates a missing query string", () => {
    const display = graciasDisplayFromSearch("");
    expect(display.identificadorEnlaceComercio).toBe("");
    expect(display.idTransaccion).toBe("");
    expect(display.monto).toBe("");
  });

  it("uses the webhook-driven thank-you copy with a religious blessing", () => {
    expect(DONAR_THANK_YOU_TITLE).toBe("Dios le bendiga. Su aportación fue recibida.");
    // User-centered wording: "comprobante de donación", no CDE initials, no "pago".
    expect(DONAR_THANK_YOU_BODY).toBe(
      "Recibirá su comprobante de donación por correo electrónico cuando el Ministerio de Hacienda lo confirme."
    );
  });

  it("keeps redirect state neutral until the server confirms payment", () => {
    const graciasStart = donarSource.indexOf("export function DonarGraciasPage");
    expect(graciasStart).toBeGreaterThan(-1);
    const graciasBlock = donarSource.slice(graciasStart);
    expect(graciasBlock).toContain("identificadorEnlaceComercio");
    expect(graciasBlock).toContain("/status");
    expect(graciasBlock).toContain("result.paid");
    expect(graciasBlock).toContain('result.status === "COMPLETED"');
    expect(graciasBlock).toContain('verification === "verified"');
    // The redirect's monto never reaches the screen. Once the server confirms the gift,
    // it is only the value reported to Google Ads.
    expect(graciasBlock.replace(/reportDonationConversion\(\{[^}]*\}\)/, "")).not.toContain("display.monto");
    expect(graciasBlock).not.toContain("<DonarThankYou gift=");
  });
});

describe("donor cold-load paints once", () => {
  // The donor route hides #root until data-donor-ready. That gate waited only on
  // document.fonts.ready, so branding-dependent content still swapped in AFTER the
  // page was visible: the built-in default vector was replaced by the configured
  // donor logo (a real network image), and the support line changed. Two visible reflows
  // on every cold load. The gate must also wait for branding to settle.
  it("waits for branding, not just fonts, before revealing the donor page", () => {
    expect(mainSource).toContain("document.fonts?.ready");
    expect(mainSource).toContain("donorBrandingSettled");
  });

  // A hung /api/branding must never leave the page invisible: donarApi has no timeout,
  // so the reveal carries its own budget and fires regardless.
  it("reveals within a bounded budget even if branding never settles", () => {
    expect(mainSource).toContain("DONOR_REVEAL_BUDGET_MS");
  });

  // Some embedded browsers do not expose the Font Loading API, and a font load can
  // remain pending indefinitely. Neither case may leave the public root hidden.
  it("reveals without the Font Loading API and bounds stalled font loading", () => {
    expect(mainSource).toContain("document.fonts?.ready");
    expect(mainSource).toContain("const fontsGate = Promise.race");
  });

  // Regression: /donar/gracias used to skip /api/branding and visibly render the
  // compiled fallback contact. Both donor routes must settle branding before reveal.
  it("waits for configured branding before revealing the thank-you page", () => {
    const graciasStart = donarSource.indexOf("export function DonarGraciasPage");
    expect(graciasStart).toBeGreaterThan(-1);
    const graciasBlock = donarSource.slice(graciasStart);
    expect(graciasBlock).toContain('/api/branding');
    expect(graciasBlock).toContain("markDonorBrandingSettled");
    expect(mainSource).toContain("isDonarGraciasPath");
    expect(mainSource).not.toContain("const brandingGate = isDonarPath(window.location.pathname)");
  });

});

describe("donar wizard source contract", () => {
  // PRODUCTION BLOCKER regression guard. Wompi posts { message: "close" } for BOTH its
  // back arrow AND the hand-off to the bank's 3DS challenge. Test-mode Wompi has no
  // challenge, so "close" only ever arrived after the donor finished and unmounting the
  // iframe looked correct. In production 3DS is mandatory: the challenge renders INSIDE
  // this iframe, so replacing it with a spinner destroys the challenge mid-flight — the
  // donor is never charged and no CDE is ever issued. The iframe must stay mounted for
  // the whole "widget" stage; the verifying spinner may sit beside it, never instead.
  it("keeps the Wompi iframe mounted while verifying (the 3DS challenge lives in it)", () => {
    expect(donarSource).not.toContain('handoff === "verifying" ? (');
    // Exactly one hand-coded Wompi iframe; Stripe owns the US embed internally.
    // It is rendered unconditionally within the widget stage rather than behind a
    // handoff ternary.
    expect(donarSource.match(/className="donar-hosted-surface donar-embed"/g) ?? []).toHaveLength(1);
  });

  // Wompi posts { message: "close" } at the 3DS HAND-OFF, not at payment. Showing
  // "Verificando su entrega…" the instant it arrives put a spinner over the donor for
  // the entire bank challenge — claiming to verify an entrega they had not yet made,
  // and reading as a hung page (reported from production 2026-07-29). Wompi's own
  // iframe narrates the challenge and then its success screen; our notice must wait
  // until the poll has genuinely failed to settle, where it reassures instead of lying.
  it("delays the verifying notice past several poll cycles instead of firing on close", () => {
    expect(DONAR_VERIFYING_NOTICE_DELAY_MS).toBeGreaterThan(DONAR_POLL_INTERVAL_MS * 3);
    // A donor who finishes must land on thanks without ever seeing the notice, so the
    // delay has to outlast normal webhook + poll latency, while staying well inside
    // the checkout window so a genuinely stuck entrega still gets reassurance.
    expect(DONAR_VERIFYING_NOTICE_DELAY_MS).toBeLessThan(DONAR_POLL_TIMEOUT_MS);
  });

  it("gates the verifying notice on the delay elapsing, not on the close message", () => {
    // The notice renders off its own delayed flag. Rendering it directly off the
    // handoff state is the production bug: close fires at 3DS hand-off.
    expect(donarSource).not.toContain('{handoff === "verifying" && (');
    expect(donarSource).toContain("{verifyingNoticeVisible && (");
    // The delay must be armed from the verifying state and disarmed when it ends,
    // so a donor who returns to a live checkout is not left with a stale timer.
    expect(donarSource).toContain("DONAR_VERIFYING_NOTICE_DELAY_MS");
  });

  it("labels the form fields in usted-form Spanish with the diezmo/ofrenda heading", () => {
    // Religious framing: the heading names the aportación. The SV lane reuses the
    // chooser's globe + official flag artwork; the US lane keeps its inline SVG
    // badge. Both avoid flag emoji, which render as blank boxes or bare letters.
    expect(donarSource).toContain("<SvTitleWorldIcon />");
    expect(donarSource).toContain('<UsFlagIcon className="donar-title-lane-flag" />');
    expect(donarSource).not.toContain("🇸🇻");
    expect(donarSource).not.toContain("Entregue su diezmo u ofrenda");
    expect(donarSource).toContain("Tipo de documento");
    expect(donarSource).toContain("Departamento");
    expect(donarSource).toContain("Municipio");
    expect(donarSource).toContain("Distrito");
    expect(donarSource).toContain("Monto");
    // Dirección and Teléfono are NOT here: Wompi's hosted sheet forces both, so asking
    // again would make the donor type the same address twice.
    expect(donarSource).not.toContain("<span>Dirección</span>");
    expect(donarSource).not.toContain("Teléfono (opcional)");
  });

  it("renders Diezmo|Ofrenda as a segmented radiogroup of real radio inputs", () => {
    expect(donarSource).toContain("DONAR_GIFT_TYPE_LABEL");
    expect(donarSource).toContain("DONAR_GIFT_TYPE_FIELD_LABEL");
    // Segmented control: real radios styled as two inverted halves.
    expect(donarSource).toContain('role="radiogroup"');
    expect(donarSource).toContain('type="radio"');
    expect(donarSource).toContain('name="donar-gift-type"');
    expect(donarSource).toContain('form.giftType === option ? "donar-segment-option active" : "donar-segment-option"');
    expect(DONAR_GIFT_TYPE_LABEL.DIEZMO).toBe("Diezmo");
    expect(DONAR_GIFT_TYPE_LABEL.OFRENDA).toBe("Ofrenda");
  });

  it("presents the wizard in three SV steps with a step indicator and per-step back affordances", () => {
    // "Paso n de m" chrome (Gotham Book gray) at the card top.
    expect(donarSource).toContain("donarStepIndicator(");
    expect(donarSource).toContain("donar-step-indicator");
    // Back affordances: "← Atrás" on later steps; "← Cambiar opción" only on Paso 1.
    expect(donarSource).toContain("DONAR_BACK_LABEL");
    expect(donarSource).toContain("DONAR_CHANGE_DOOR_LABEL");
  });

  it("makes the amount the hero: giant $-prefixed decimal input, no 'Otro monto' field", () => {
    expect(donarSource).toContain("donar-hero-amount");
    expect(donarSource).toContain("DONAR_HERO_PLACEHOLDER");
    expect(donarSource).toContain('inputMode="decimal"');
    // The old afterthought text field is gone everywhere.
    expect(donarSource).not.toContain("Otro monto");
    expect(appSource).not.toContain("Otro monto");
  });

  it("keeps the preset quick-fills as pill chips that fill the hero input", () => {
    expect(donarSource).toContain("DONAR_AMOUNT_CHIPS");
    expect(donarSource).toContain('form.amount === chip.toFixed(2) ? "donar-chip active" : "donar-chip"');
  });

  it("leaves Paso 1 and Paso 2 unfocused while retaining scroll-safe Paso 3 focus", () => {
    const heroFocusCalls = donarSource.match(/heroInputRef\.current\?\.focus\(\)/g) ?? [];
    expect(heroFocusCalls).toHaveLength(1);
    expect(donarSource).not.toContain("step2FirstFieldRef");
    expect(donarSource).toContain("summaryEditRef.current?.focus({ preventScroll: true })");
  });

  it("shows a Paso 3 summary line with an Editar link back to Paso 1", () => {
    expect(donarSource).toContain("donar-summary");
    expect(donarSource).toContain("DONAR_EDIT_LABEL");
    expect(donarSource).toContain("donarAmountDisplay(");
  });

  it("frames the Paso 2 submit around the chosen gift, never a 'pago'", () => {
    // The label names the donor's own diezmo or ofrenda (giftType is always set on
    // the SV door — Diezmo is preselected).
    expect(donarSource).toContain("Continuar con su ofrenda");
    expect(donarSource).toContain("Continuar con su diezmo");
    expect(donarSource).not.toContain('"Donar"');
  });

  it("shows the EE. UU. flow its own inline-SVG flag badge, never the emoji", () => {
    // The US circle flag ships as inline SVG (UsFlagIcon doubles as the small
    // heading badge); the 🇺🇸 emoji is gone for the same cross-platform reason.
    expect(donarSource).toContain('<UsFlagIcon className="donar-flag" />');
    expect(donarSource).not.toContain("🇺🇸");
    // The old textual "— EE. UU." path identifier stays gone.
    expect(donarSource).not.toContain("Diezmos y Ofrendas — EE. UU.");
  });

  it("preselects Diezmo so the SV Paso 1 segmented control starts checked", () => {
    // The gift type defaults to DIEZMO on mount: the donor lands with Diezmo
    // already selected, so the "elija un tipo" validation never fires in normal flow.
    expect(donarSource).toContain('giftType: "DIEZMO"');
    expect(donarSource).not.toContain('giftType: ""');
  });

  it("assures each door's donor of the legal document their path produces on Paso 1", () => {
    // Right under the Paso 1 heading, a Gotham Book gray subtitle names the
    // comprobante that path yields — reassurance of the door they just chose.
    // Formal register mirroring the US lane's "recibo oficial ... (IRS 501c3)".
    expect(donarSource).toContain("Recibirá por correo electrónico un comprobante de donación oficial (DTE), con validez fiscal únicamente en El Salvador.");
    expect(donarSource).toContain("Recibirá un recibo oficial deducible de impuestos (IRS 501c3) en su dirección de correo electrónico.");
    expect(donarSource).toContain("donar-assurance");
  });

  it("no longer collects name or email on the form (both are entered on Wompi's sheet)", () => {
    // Wompi's hosted sheet requires and asks only for name + email, so the form
    // must not render those fields — and must tell the donor what comes next.
    expect(donarSource).not.toContain("Nombre completo");
    expect(donarSource).not.toContain("Correo electrónico");
    // "entrega", never "pagar": a diezmo is a voluntary gift given expecting nothing
    // in return, not a purchase. See AGENTS.md → Donor-facing language.
    expect(donarSource).toContain("Su nombre, correo, teléfono y dirección se ingresan al completar su entrega con Wompi.");
    expect(donarSource).not.toContain("al pagar con Wompi");
  });

  it("wires cascading municipio/distrito selects to the department-scoped catalog helpers", () => {
    expect(donarSource).toContain("getCat013Municipalities(");
    expect(donarSource).toContain("getCat008Districts(");
  });

  it("auto-formats and check-digit-validates the DUI on blur via the shared helpers", () => {
    expect(donarSource).toContain("formatDui(");
    expect(donarSource).toContain("isValidDui(");
    expect(donarSource).toContain("onBlur=");
    // The "Revise el número de DUI." copy lives in donationFormValidationMessage.
    expect(donationFormValidationMessage).toBeTypeOf("function");
  });

  it("offers the five CAT-022 document types with donor-facing labels in the agreed order", () => {
    // Donor-facing labeling: CAT-022 "36" shows as "Empresa" on /donar, NOT "NIT" —
    // many natural persons still hold legacy personal NITs and a literal "NIT"
    // option would bait them into the razón-social requirement. The stored code
    // stays "36"; the admin quick-CDE keeps the raw CAT022_DOCUMENT_TYPES labels.
    // Order: DUI, Empresa, Otro, Pasaporte, Carnet de Residente.
    const donarStart = donarSource.indexOf("function DonarPage");
    expect(donarStart).toBeGreaterThan(-1);
    const pageSource = donarSource.slice(donarStart);
    let previous = -1;
    for (const option of ['value="13">DUI<', 'value="36">Empresa<', 'value="37">Otro<', 'value="03">Pasaporte<', 'value="02">Carnet de Residente<']) {
      const at = pageSource.indexOf(option);
      expect(at, `missing or out of order: ${option}`).toBeGreaterThan(previous);
      previous = at;
    }
    // The bait label never appears on the donor-facing select.
    expect(pageSource).not.toContain('value="36">NIT<');
  });

  it("auto-formats a valid 14-digit NIT on blur, mirroring the DUI blur behavior", () => {
    expect(donarSource).toContain("formatNit(");
    expect(donarSource).toContain("isValidNitFormat(");
  });

  it("presents the empresa field pair: NIT de la empresa + required razón social", () => {
    const pageSource = donarSource.slice(donarSource.indexOf("function DonarPage"));
    // The document input is labeled "NIT de la empresa" while Empresa is selected...
    expect(pageSource).toContain("NIT de la empresa");
    // ...alongside the required razón social, both keyed on the 36 document type.
    expect(pageSource).toContain("Razón social");
    expect(pageSource).toContain('donorDocumentType === "36"');
  });

  it("wires the extranjero toggle above the address block, swapping geography for a país select", () => {
    const pageSource = donarSource.slice(donarSource.indexOf("function DonarPage"));
    expect(pageSource).toContain("Resido en el extranjero");
    // Checked → the país select (CAT-020 minus SV) replaces departamento/municipio/distrito.
    expect(pageSource).toContain("DONAR_FOREIGN_COUNTRIES");
    expect(pageSource).toContain("País");
    expect(pageSource).toContain("foreignResident");
    // The toggle renders BEFORE the address selects in the form markup.
    const toggleAt = pageSource.indexOf("Resido en el extranjero");
    const departamentoAt = pageSource.indexOf("<span>Departamento</span>");
    expect(toggleAt).toBeGreaterThan(-1);
    expect(departamentoAt).toBeGreaterThan(-1);
    expect(toggleAt).toBeLessThan(departamentoAt);
  });

  it("submits the intent body through the shared donationIntentBody helper", () => {
    expect(donarSource).toContain("donationIntentBody(");
  });

  it("disables the submit button while preparing the payment", () => {
    expect(donarSource).toContain("Preparando su entrega…");
  });

  it("validates per step and per FIELD: every invalid control at once, focus on the first", () => {
    expect(donarSource).toContain("donationStep1FieldErrors(");
    expect(donarSource).toContain("donationStep2FieldErrors(");
    expect(donarSource).toContain("focusFirstInvalidField(");
    // Editing a field clears its own inline error (no stale messages).
    expect(donarSource).toContain("clearDonationFieldErrors(");
    // Each message is tied to its control for screen readers.
    expect(donarSource).toContain('role="alert"');
    expect(donarSource).toContain("aria-invalid=");
    expect(donarSource).toContain("aria-describedby=");
  });

  it("renders the Wompi checkout embedded in Paso 3 via a plain iframe", () => {
    // The checkout page (urlEnlaceLargo + esWidget=1) allows cross-origin framing —
    // verified live: no X-Frame-Options, no frame-ancestors — and Wompi's own modal
    // widget iframes the exact same URL with a plain {src, onLoad} iframe. Embedding
    // it directly keeps the donor inside the wizard: no popup, no overlay.
    expect(donarSource).toContain("<iframe");
    expect(donarSource).toContain('className="donar-hosted-surface donar-embed"');
    expect(donarSource).toContain("src={widgetUrlFrom(intent.urlEnlaceLargo ?? \"\")}");
    expect(stylesSource).toContain(".donar-embed");
  });

  it("ships no Wompi script machinery: the embed needs no script, scan, or auto-click", () => {
    // wompi.pagos.js scans for .wompi_button_widget divs exactly once at script
    // evaluation (fragile in an SPA whose div appears on Paso 3), and its
    // button+modal flow needed an auto-click. The inline iframe replaces all of it.
    expect(donarSource).not.toContain("wompi_button_widget");
    expect(donarSource).not.toContain("DONAR_WOMPI_SCRIPT_URL");
    expect(donarSource).not.toContain("autoClickedRef");
  });

  it("preconnects to the checkout host only after the SV/Wompi path is chosen", () => {
    // DNS + TLS to pagos.wompi.sv are warmed after a donor chooses the SV door, so
    // chooser-only visits and the EE. UU./Stripe path do not contact Wompi.
    expect(donarSource).toContain('"preconnect"');
    expect(donarSource).toContain('door !== "sv" || usDonation');
    expect(donarSource).toContain("[door, usDonation]");
    expect(DONAR_WOMPI_CHECKOUT_ORIGIN).toBe("https://pagos.wompi.sv");
  });

  it("never traps a form-forwarded US donor: Atrás and door choices clear the forwarding state", () => {
    // A donor on the SV door who checks extranjero + Estados Unidos is forwarded to
    // the Stripe path. Two escape hatches must exist:
    // 1. Atrás from the takeover returns to the SV datos screen by clearing the país
    //    (datos intact, extranjero still checked, país back to "Seleccione").
    const goBackStart = donarSource.indexOf("function goBack()");
    expect(goBackStart).toBeGreaterThan(-1);
    const goBack = donarSource.slice(goBackStart, donarSource.indexOf("function editAmount"));
    expect(goBack).toContain('update({ pais: "" })');
    // 2. Explicitly choosing a door always beats leftover forwarding state.
    const chooseDoorStart = donarSource.indexOf("const chooseDoor");
    expect(chooseDoorStart).toBeGreaterThan(-1);
    const chooseDoor = donarSource.slice(chooseDoorStart, donarSource.indexOf("setDoor(next)"));
    expect(chooseDoor).toContain('foreignResident: false, pais: ""');
  });

  it("keeps every donor screen at the landing width (no jump between steps)", () => {
    // The two-door landing set the canvas at 560px; the wizard steps used a narrower
    // 480px card, so the width visibly jumped after choosing a door. One width now.
    expect(stylesSource).toContain("width: min(560px, 100%)");
    expect(stylesSource).not.toContain("min(480px");
  });

  it("auto-sizes the embedded checkout from Wompi's sizeUpdate messages", () => {
    // pagos.wompi.sv posts { message: "sizeUpdate", height } to its parent as content
    // grows (their own modal consumes it as height + 35). Driving the iframe height
    // from it removes the inner scrollbar — the page is the only scroller. The origin
    // is validated strictly and the height clamped against bogus values.
    expect(donarSource).toContain('"sizeUpdate"');
    expect(donarSource).toContain("DONAR_WOMPI_CHECKOUT_ORIGIN");
    const listener = donarSource.indexOf('payload?.message === "sizeUpdate"');
    expect(listener).toBeGreaterThan(-1);
    const originCheck = donarSource.lastIndexOf("event.origin !== DONAR_WOMPI_CHECKOUT_ORIGIN", listener);
    expect(originCheck).toBeGreaterThan(-1);
    expect(donarSource).toContain("clampEmbedHeight(");
    const embedRule = stylesSource.match(/\.donar-embed\s*\{[^}]*\}/)?.[0] ?? "";
    expect(embedRule).toContain("transition: none;");
    expect(embedRule).not.toContain("transition: height 120ms cubic-bezier(0.2, 0, 0, 1);");
    // Wompi's own "close" message (their post-payment "Cerrar" AND their back arrow
    // share it) must NOT return to Paso 2 when the webhook is still catching up.
    // Preserve the intent, show a neutral verifying state, and let the existing poll
    // observe paid/COMPLETED. The page's own Atrás control remains the explicit exit.
    expect(donarSource).toContain('"close"');
    const closeBranch = donarSource.indexOf('payload?.message === "close"');
    expect(closeBranch).toBeGreaterThan(-1);
    const closeBlock = donarSource.slice(closeBranch, closeBranch + 1100);
    // An immediate status fetch can still finish the handoff without waiting for the
    // next poll, but a stale unpaid response or transient failure must keep polling.
    expect(closeBlock).toContain(`${"$"}{DONAR_INTENT_PATH}/${"$"}{activeIntent.intentId}/status`);
    expect(closeBlock).toContain('setHandoff("verifying")');
    expect(closeBlock).toContain("confirmGift(activeIntent)");
    expect(closeBlock).not.toContain("setIntent(null)");
    expect(closeBlock).not.toContain('setStage("form")');
    expect(closeBlock).not.toContain("setStep(2)");
    expect(donarSource).toContain('handoff === "verifying"');
    expect(DONAR_WIDGET_VERIFYING_MESSAGE).toBe("Verificando su entrega…");
    // The CSS fallback height remains until the first message arrives; height
    // transitions are disabled under prefers-reduced-motion.
    expect(stylesSource).toContain(".donar-embed");
    const reducedMotion = stylesSource.indexOf("prefers-reduced-motion");
    expect(reducedMotion).toBeGreaterThan(-1);
    expect(stylesSource.slice(reducedMotion)).toMatch(/\.donar-embed\s*\{\s*transition:\s*none;/);
  });

  it("keeps the manual backup button and 'Continúe aquí' link visible", () => {
    // The modal can be closed and reopened, so the manual path stays on screen.
    expect(donarSource).toContain("¿Problemas con el formulario? Continúe aquí");
  });

  it("shows the configured support contact on the donor screens, with a built-in default", () => {
    // The support contact is per-church branding now: DonarSupport renders the FETCHED
    // branding supportEmail, with DONAR_SUPPORT_EMAIL as the client-side default/fallback.
    // It stays a discreet mailto line at the bottom of the donor card.
    expect(donarSource).toContain("DONAR_SUPPORT_EMAIL");
    expect(DONAR_SUPPORT_EMAIL).toBe("legacy-contact-1@example.com");
    expect(donarSource).toContain("mailto:");
    expect(stylesSource).toContain(".donar-support");
    // DonarSupport receives the support email as a prop (from branding state), and the
    // page seeds/falls back to the constant so an unbranded deployment is unchanged.
    const supportComponentAt = donarSource.indexOf("function DonarSupport");
    expect(supportComponentAt).toBeGreaterThan(-1);
    const supportComponent = donarSource.slice(supportComponentAt, supportComponentAt + 400);
    expect(supportComponent).toContain("supportEmail");
    // The fetched branding supportEmail flows into the support state.
    expect(donarSource).toContain("branding.supportEmail");
  });

  it("ships donation styles reusing the auth/card visual language", () => {
    expect(stylesSource).toContain(".donar-");
  });

  it("enforces the postMessage origin on the DONAR_COMPLETED_MESSAGE listener", () => {
    // The gracias page inside the modal iframe is same-origin, so the listener must
    // reject messages whose origin differs from window.location.origin — otherwise the
    // Wompi widget iframe (which holds window.parent) could spoof the thank-you state.
    const listenerStart = donarSource.indexOf("function onMessage(event: MessageEvent)");
    expect(listenerStart).toBeGreaterThan(-1);
    const completedCheck = donarSource.indexOf("DONAR_COMPLETED_MESSAGE", listenerStart);
    expect(completedCheck).toBeGreaterThan(-1);
    const originCheck = donarSource.indexOf("event.origin !== window.location.origin", listenerStart);
    expect(originCheck).toBeGreaterThan(-1);
    // The origin guard must appear before (or with) the message check, inside the listener.
    expect(originCheck).toBeLessThan(completedCheck);
  });

  it("posts the completed message to the same origin, never the wildcard target", () => {
    const senderStart = donarSource.indexOf("window.parent.postMessage(DONAR_COMPLETED_MESSAGE");
    expect(senderStart).toBeGreaterThan(-1);
    const senderCall = donarSource.slice(senderStart, senderStart + 120);
    expect(senderCall).toContain("window.location.origin");
    expect(senderCall).not.toContain('"*"');
  });
});

describe("donar wizard styles contract", () => {
  it("wraps the wizard in a soft-shadowed 16px-radius card", () => {
    const cardRule = stylesSource.match(/\.donar-card\s*\{[^}]*\}/)?.[0] ?? "";
    expect(cardRule).toContain("border-radius: 16px");
    expect(cardRule).toContain("box-shadow");
  });

  it("sizes the hero amount input in the 48-56px Gotham range", () => {
    const heroRule = stylesSource.match(/\.donar-hero-amount input\s*\{[^}]*\}/)?.[0] ?? "";
    expect(heroRule).toMatch(/font-size:\s*(4[89]|5[0-6])px/);
  });

  it("gives the primary button and segmented control 48px+ touch targets", () => {
    const primaryRule = stylesSource.match(/\.donar-card\s+\.primary\s*\{[^}]*\}/)?.[0] ?? "";
    expect(primaryRule).toMatch(/min-height:\s*(4[89]|5[0-6])px/);
    const segmentOption = stylesSource.match(/\.donar-segment-option\s*\{[^}]*\}/)?.[0] ?? "";
    expect(segmentOption).toMatch(/min-height:\s*(4[89]|5[0-6])px/);
  });

  it("inverts the active segment half to black (monochrome, no teal)", () => {
    const activeSegment = stylesSource.match(/\.donar-segment-option\.active\s*\{[^}]*\}/)?.[0] ?? "";
    expect(activeSegment).toMatch(/#000|#111/i);
    expect(activeSegment).not.toContain("#007c75");
  });

  it("respects prefers-reduced-motion on the step transition", () => {
    expect(stylesSource).toContain(".donar-step");
    expect(stylesSource).toMatch(/prefers-reduced-motion[\s\S]{0,800}\.donar-step/);
  });

  it("removes provider-switch transitions and transforms for reduced-motion donors", () => {
    expect(stylesSource).toMatch(
      /prefers-reduced-motion[\s\S]{0,1400}\.donar-provider-choice\s*\{[^}]*transition:\s*none;/
    );
    expect(stylesSource).toMatch(
      /prefers-reduced-motion[\s\S]{0,1800}\.donar-provider-choice:hover,[\s\S]{0,180}\.donar-provider-choice:focus-visible,[\s\S]{0,180}\.donar-provider-choice:active\s*\{[^}]*transform:\s*none;/
    );
  });
});

describe("donar responsive donor layout", () => {
  it("keeps the wide landing mission line balanced without inserting a literal line break", () => {
    const landingBlock = donarSource.slice(
      donarSource.indexOf('<p className="donar-landing-unifier">'),
      donarSource.indexOf('<p className="donar-landing-subtitle">')
    );

    expect(landingBlock).toContain("{DONAR_LANDING_UNIFIER_LEAD}");
    expect(landingBlock).toMatch(
      /<span className="donar-landing-unifier-church">\s*\{donarLandingUnifierChurch\(branding\.organizationName\)\}\s*<DonarFlagBadge country="sv" \/>\.\s*<\/span>/
    );
    expect(landingBlock).not.toContain("<br");
    expect(stylesSource).toMatch(
      /@media \(min-width: 520px\) \{[\s\S]{0,1000}\.donar-landing-unifier-church\s*\{[\s\S]{0,160}display:\s*block;/
    );
  });

  it("uses the digit keypad for a DUI without changing its existing formatter", () => {
    expect(donarSource).toContain('inputMode={form.donorDocumentType === "13" ? "numeric" : undefined}');
    expect(donarSource).toContain("formatDui(");
    expect(donarSource).toContain("isValidDui(");
  });

  it("uses a flat full-bleed shell at 430px while keeping the title balanced", () => {
    expect(stylesSource).toMatch(
      /@media \(max-width: 430px\) \{[\s\S]{0,1000}\.donar-screen\s*\{[\s\S]{0,160}padding:\s*0;[\s\S]{0,160}background:\s*#ffffff;/
    );
    expect(stylesSource).toMatch(
      /@media \(max-width: 430px\) \{[\s\S]{0,1000}\.donar-card\s*\{[\s\S]{0,200}border:\s*0;[\s\S]{0,120}border-radius:\s*0;[\s\S]{0,120}box-shadow:\s*none;/
    );
    expect(stylesSource).toMatch(
      /@media \(max-width: 430px\) \{[\s\S]{0,1000}\.donar-hosted-surface\s*\{[\s\S]{0,160}border:\s*0;[\s\S]{0,120}border-radius:\s*0;/
    );
    expect(stylesSource).toMatch(
      /@media \(max-width: 430px\) \{[\s\S]{0,1000}\.donar-wizard-title\s*\{[\s\S]{0,160}gap:\s*6px;/
    );
    expect(stylesSource).toMatch(
      /@media \(max-width: 430px\) \{[\s\S]{0,1000}\.donar-title-world-icon\s*\{[\s\S]{0,200}width:\s*58px;[\s\S]{0,120}height:\s*36px;[\s\S]{0,120}flex-basis:\s*58px;/
    );
  });
});

describe("Stripe US path constants", () => {
  it("routes only US residents to Stripe (CAT-020 código US)", () => {
    expect(STRIPE_US_COUNTRY_CODE).toBe("US");
  });

  it("pins the Spanish frequency control without redundant Stripe reassurance copy", () => {
    expect(STRIPE_MONTHLY_LABEL).toBe("Frecuencia de la entrega");
    expect(STRIPE_FREQ_ONCE_LABEL).toBe("Única");
    expect(STRIPE_FREQ_MONTHLY_LABEL).toBe("Mensual");
    expect(donarSource).not.toContain(
      "Stripe mostrará en español las opciones disponibles para usted de forma segura."
    );
  });
});

describe("Stripe US-path detection", () => {
  const base = { foreignResident: false, pais: "" };

  it("activates only when the donor is a foreign resident in the US", () => {
    expect(isUsDonation({ foreignResident: true, pais: "US" })).toBe(true);
    // Foreign but not US → stays on the Wompi + CDE path.
    expect(isUsDonation({ foreignResident: true, pais: "MX" })).toBe(false);
    // US selected but extranjero unchecked (impossible via UI, guarded anyway).
    expect(isUsDonation({ foreignResident: false, pais: "US" })).toBe(false);
    expect(isUsDonation(base)).toBe(false);
  });
});

describe("Stripe donar page source contract", () => {
  const pageSource = donarSource.slice(donarSource.indexOf("function DonarPage"));

  it("collapses the SV fiscal fields when the US Stripe path is active", () => {
    // The form branches on isUsDonation(form): documento/razón social/teléfono/
    // dirección must not render for a US resident (only monto, frequency, and handoff).
    expect(pageSource).toContain("isUsDonation(");
  });

  it("shares Paso 1 with the SV door: hero amount + Única|Mensual segmented control", () => {
    // The US door renders the SAME hero amount input and pill chips, with the
    // monthly toggle restyled as the segmented control (real radios).
    expect(pageSource).toContain('name="donar-frequency"');
    expect(pageSource).toContain("STRIPE_FREQ_ONCE_LABEL");
    expect(pageSource).toContain("STRIPE_FREQ_MONTHLY_LABEL");
    // The pinned Spanish label still names the control for screen readers.
    expect(pageSource).toContain("STRIPE_MONTHLY_LABEL");
    expect(STRIPE_MONTHLY_LABEL).toBe("Frecuencia de la entrega");
  });

  it("shows the production 501c3 explanation and mounts the Stripe form in place", () => {
    const intro = stripeIntro("Iglesia Ejemplo Central");
    expect(donarSource).toContain("stripeIntroSegments(branding.organizationName)");
    expect(intro).toContain("Friends of Iglesia Ejemplo Central (501c3)");
    // One legal line: who processes the gift. The beneficiary is named right
    // below it by Stripe's "Donación a {organización}" line, which our worker
    // sets — repeating it here wrapped the disclosure onto three ragged lines.
    expect(intro).toBe("Procesado en EE. UU. por Friends of Iglesia Ejemplo Central (501c3).");
    expect(intro).not.toContain("El Salvador");
    // The legal name and "(501c3)" wrap as one unit, never mid-name.
    expect(pageSource).toContain('<span className="donar-intro-legal">');
    expect(stylesSource).toMatch(/\.donar-intro-legal\s*\{[^}]*display:\s*inline-block;[^}]*max-width:\s*100%/);
    expect(pageSource).toContain("<StripeDonationForm");
    expect(pageSource).toContain("session={stripeSessionAttempt.session}");
  });

  it("uses neutral donor copy when public branding has no configured organization", () => {
    expect(stripeIntro(null)).toBe("Procesado en EE. UU. por una organización estadounidense 501c3.");
    expect(stripeIntro("   ")).toContain("una organización estadounidense 501c3");
    expect(stripeIntro(null)).not.toMatch(/ExampleOrganization|ExamplePerson1/);
  });

  it("mounts Stripe Embedded Checkout without hand-coding an iframe", () => {
    const stripeBlock = pageSource.slice(
      pageSource.indexOf("{/* US Stripe step"),
      pageSource.indexOf("{/* Paso 3", pageSource.indexOf("{/* US Stripe step"))
    );
    expect(stripeBlock).toContain('title="Formulario de donación Givebutter (en inglés)"');
    expect(stripeBlock).not.toContain("payment_method_types");
    expect(stripeBlock).toContain("<StripeDonationForm");
    expect(stripeBlock).not.toContain("donar-stripe-assurance");
  });

  it("delegates payment only to the Givebutter embed and leaks no referrer to it", () => {
    const frame = pageSource.slice(
      pageSource.indexOf('className="donar-givebutter-frame"'),
      pageSource.indexOf("/>", pageSource.indexOf('className="donar-givebutter-frame"'))
    );

    // `payment` sin origen equivale a `payment 'src'`; `payment *` delegaría la Payment
    // Request API a todos los orígenes del árbol de marcos.
    expect(frame).toContain('allow="payment; clipboard-write"');
    expect(frame).not.toContain("payment *");
    // Sin referrerPolicy propio el marco hereda el Referrer-Policy: no-referrer del
    // documento, así que el origen de la página de donación no viaja a Givebutter.
    expect(frame).not.toContain("referrerPolicy");
  });

  it("keeps both US provider controls inside the page's monochrome vocabulary", () => {
    // Anchored to the line start and counted: a later rule whose selector merely ends
    // in .donar-provider-choice must not silently become what these assertions read.
    const choiceRules = [...stylesSource.matchAll(/^\.donar-provider-choice\s*\{[^}]*\}/gm)];
    expect(choiceRules).toHaveLength(1);
    const choiceRule = choiceRules[0][0];
    // The provider switch controls share the frame's 440px column.
    expect(choiceRule).toContain("width: min(100%, 440px);");
    expect(choiceRule).toContain("min-height: 50px;");
    expect(choiceRule).toContain("border: 1px solid #d8d8d8;");
    expect(choiceRule).toContain("background: #ffffff;");
    // The saturated card is gone: no amber border, no gradient, no modifier class.
    expect(`${donarSource}\n${stylesSource}`).not.toContain("donar-provider-choice-givebutter");
    expect(stylesSource).not.toContain("#e5ad0f");
    // The bundled favicon keeps its brand swatch — that mark IS the recognition.
    expect(stylesSource).toMatch(/\.donar-provider-choice img\s*\{[^}]*background:\s*#febf10;/);
    expect(donarSource).toContain("GIVEBUTTER_ICON_DATA_URI");
    // Both provider controls carry a recognizable bundled provider mark.
    expect(donarSource).toContain("donar-provider-stripe-mark");
    expect(stylesSource).toMatch(/\.donar-provider-stripe-mark\s*\{[^}]*background:\s*#635bff;/);
  });

  it("keeps the render budget independent after the frame fires load", () => {
    // A cross-origin iframe fires load for the browser's own error documents, so load
    // must only clear the placeholder — it can neither set nor suppress "delayed".
    expect(donarSource).toContain("onLoad={() => setGivebutterFrameLoaded(true)}");
    expect(donarSource).not.toContain("givebutterFrameStatus");
    const effectStart = donarSource.indexOf("const timeout = window.setTimeout");
    const timerCallback = donarSource.slice(effectStart, donarSource.indexOf("GIVEBUTTER_RENDER_TIMEOUT_MS", effectStart));
    expect(timerCallback).toContain("setGivebutterFrameDelayed(true)");
    expect(timerCallback).not.toContain("givebutterFrameLoaded");
    expect(GIVEBUTTER_RENDER_TIMEOUT_MS).toBe(4_000);
  });

  it("no longer offers the US-path escape hatch back to the SV fiscal form", () => {
    // The donor deliberately chose the EE. UU. door; "← Cambiar opción" is the way
    // back. The forceFiscal escape hatch (and its state) is gone.
    expect(donarSource).not.toContain("forceFiscal");
  });

  it("leaves the Wompi intent path untouched (non-US donors still submit an intent)", () => {
    // The non-US path still posts a donation intent through the shared helpers.
    expect(pageSource).toContain("donationIntentBody(");
    expect(pageSource).toContain("DONAR_INTENT_PATH");
    expect(pageSource).toContain("STRIPE_CHECKOUT_PATH");
  });
});

// n1co is a second-class alternative on the SV door: Wompi's embedded form stays the
// default on Paso 3, and donors already in the n1co ecosystem get a small dock (same
// shape as the U.S. Givebutter dock) that loads n1co's hosted page in its place.
describe("donar n1co alternative", () => {
  const svEntrega = donarSource.slice(
    donarSource.indexOf("{/* Paso 3 — Entrega (SV door)"),
    donarSource.indexOf("function DonarThankYou")
  );
  const n1coDock = svEntrega.slice(svEntrega.indexOf("donar-provider-dock"));

  it("offers the dock only when the server advertises n1co, below the default Wompi form", () => {
    expect(donarSource).toMatch(/interface DonarIntent \{[^}]*n1coAvailable\?: boolean;/);
    expect(svEntrega).toContain("intent.n1coAvailable && !providerTab && !n1coEmbedUrl && (");
    // Wompi's iframe renders first and unconditionally; the dock never replaces it.
    expect(svEntrega.indexOf('className="donar-hosted-surface donar-embed"')).toBeGreaterThan(-1);
    expect(svEntrega.indexOf("donar-provider-dock")).toBeGreaterThan(
      svEntrega.indexOf('className="donar-hosted-surface donar-embed"')
    );
    expect(donarSource.match(/className="donar-hosted-surface donar-embed"/g) ?? []).toHaveLength(1);
  });

  it("hands a gift above Wompi's tope to n1co alone, with no Wompi form to fail on", () => {
    // n1co's page is embedded unprompted: there is no other way on for this gift.
    const autoEmbed = donarSource.slice(donarSource.indexOf('intent?.paymentProvider !== "N1CO"') - 200);
    expect(autoEmbed.slice(0, 600)).toContain("void chooseN1co()");
    expect(donarSource).toMatch(/interface DonarIntent \{[^}]*urlEnlace: string \| null;[^}]*urlEnlaceLargo: string \| null;/);
    expect(donarSource).toMatch(/interface DonarIntent \{[^}]*paymentProvider\?: "WOMPI" \| "N1CO";/);
    const n1coOnly = svEntrega.slice(svEntrega.indexOf('intent.paymentProvider === "N1CO" ? ('));
    expect(n1coOnly.length).toBeLessThan(svEntrega.length);
    const n1coBranch = n1coOnly.slice(0, n1coOnly.indexOf(") : ("));
    expect(n1coBranch).toContain("Por el monto de su entrega, complétela de forma segura con n1co.");
    expect(n1coBranch).not.toContain("<iframe");
    expect(n1coBranch).not.toContain("donar-wompi-hint");
    // The Wompi form lives only in the other branch, and the dock follows both.
    const wompiBranch = n1coOnly.slice(n1coOnly.indexOf(") : ("));
    expect(wompiBranch.indexOf('className="donar-hosted-surface donar-embed"')).toBeGreaterThan(-1);
    expect(wompiBranch.indexOf("intent.n1coAvailable && !providerTab && !n1coEmbedUrl && (")).toBeGreaterThan(
      wompiBranch.indexOf('className="donar-hosted-surface donar-embed"')
    );
  });

  it("names the gift and the n1co account in the dock, with the bundled n1co mark", () => {
    expect(n1coDock).toContain("N1CO_ICON_DATA_URI");
    expect(n1coDock).toContain('"Ofrendar con n1co"');
    expect(n1coDock).toContain('"Diezmar con n1co"');
    expect(n1coDock).toContain("(Con su cuenta n1co)");
    expect(n1coDock).toContain("donar-provider-choice donar-provider-choice-n1co");
    expect(stylesSource).toMatch(/\.donar-provider-choice-n1co img\s*\{[^}]*background:\s*#000000;/);
  });

  it("switches the intent server-side, then embeds n1co's page in place of the Wompi form", () => {
    const chooser = donarSource.slice(donarSource.indexOf("async function chooseN1co"));
    expect(chooser).toContain("`${DONAR_INTENT_PATH}/${encodeURIComponent(intent.intentId)}/n1co`");
    expect(chooser).toContain('method: "POST"');
    expect(chooser.slice(0, chooser.indexOf("} catch (err) {"))).toContain("setN1coEmbedUrl(paymentLinkUrl)");
    // The donor never leaves this page for n1co, and no tab is opened on their behalf.
    expect(donarSource.match(/window\.open\(/g) ?? []).toHaveLength(0);
    expect(donarSource).not.toContain("window.location.assign(paymentLinkUrl)");

    const embedded = svEntrega.slice(svEntrega.indexOf("n1coEmbedUrl ? ("));
    expect(embedded.length).toBeLessThan(svEntrega.length);
    const branch = embedded.slice(0, embedded.indexOf(") : "));
    expect(branch).toContain("<iframe");
    expect(branch).toContain('className="donar-hosted-surface donar-embed donar-n1co-embed"');
    expect(branch).toContain("src={n1coEmbedUrl}");
    expect(branch).toContain('title="Entrega segura con n1co"');
    // Its escape hatch opens n1co in its own tab, and this page then waits for it.
    expect(branch).toContain('href={n1coEmbedUrl} target="_blank" rel="noopener noreferrer"');
    expect(branch).toContain('setProviderTab({ name: "n1co", url: n1coEmbedUrl })');
    expect(branch).toContain("¿Problemas con el formulario? Continúe aquí");
  });

  it("breaks out to the top when n1co's frame returns the donor to this page", () => {
    // n1co's cancelUrl loads the donor page inside the very frame that embedded n1co.
    const breakout = donarSource.slice(donarSource.indexOf("function framedBySelf"));
    expect(breakout.length).toBeLessThan(donarSource.length);
    expect(breakout.slice(0, 600)).toContain("window.parent.location.origin === window.location.origin");
    expect(donarSource).toContain("window.top!.location.replace(window.location.href)");
  });

  it("opens Wompi's escape link in a new tab on desktop and waits here, like n1co", () => {
    // The Wompi form's hatch is the last one; n1co's embed carries its own above it.
    const hint = svEntrega.slice(svEntrega.lastIndexOf("<a", svEntrega.lastIndexOf("¿Problemas con el formulario? Continúe aquí")));
    expect(hint).toMatch(/^<a\s+className="link-button donar-wompi-hint"\s+href=\{intent\.urlEnlace \?\? undefined\}/);
    expect(hint).toContain('target={opensProviderTab ? "_blank" : undefined}');
    expect(hint).toContain('rel={opensProviderTab ? "noopener noreferrer" : undefined}');
    expect(hint).toContain('setProviderTab({ name: "Wompi", url: intent.urlEnlace })');
  });

  it("waits on our page while the donor completes the entrega in the provider's tab", () => {
    const waiting = svEntrega.slice(svEntrega.indexOf("providerTab ? ("));
    expect(waiting.length).toBeLessThan(svEntrega.length);
    const panel = waiting.slice(0, waiting.indexOf(") : "));
    expect(panel).toContain('role="status"');
    expect(panel).toContain("donar-spinner");
    expect(panel).toContain("Complete su entrega en la pestaña de {providerTab.name}. Al finalizar, verá aquí la confirmación.");
    expect(panel).toContain('href={providerTab.url} target="_blank" rel="noopener noreferrer"');
    expect(panel).toContain("¿No ve la pestaña de {providerTab.name}? Ábrala aquí");
    expect(panel).not.toContain("<iframe");
    expect(panel).not.toContain("donar-provider-dock");
  });

  it("treats an entrega Wompi already received as verifying, never as a second gift", () => {
    const chooser = donarSource.slice(donarSource.indexOf("async function chooseN1co"));
    expect(chooser).toContain('err.code === "intent_already_paid"');
    expect(chooser.slice(chooser.indexOf('"intent_already_paid"'))).toMatch(/^[^}]*setHandoff\("verifying"\)/);
  });

  it("disables the dock while the n1co entrega is being prepared and keeps Wompi on failure", () => {
    expect(n1coDock).toContain("disabled={n1coRedirecting}");
    expect(n1coDock).toContain('"Preparando su entrega con n1co…"');
    expect(svEntrega).toContain("{n1coError && <p className=\"auth-notice\" role=\"alert\">{n1coError}</p>}");
  });

  it("keeps the mobile dock in flow so it never covers the Wompi form", () => {
    expect(svEntrega).toContain("donar-wompi-has-provider-dock");
    expect(stylesSource).toMatch(/\.donar-wompi-has-provider-dock \.donar-provider-dock\s*\{[^}]*position:\s*static;/);
  });

  it("shows n1co's hosted page the brand title, never transactional wording", () => {
    const n1coApiSource = readFileSync(resolve(import.meta.dirname, "../../src/worker/services/n1coApi.ts"), "utf8");
    expect(n1coApiSource).toContain('const ORDER_NAME = "Diezmos y Ofrendas";');
  });
});

describe("two-door landing deep-link helpers", () => {
  it("reads ?ruta=sv / ?ruta=eeuu into a door, ignoring anything else", () => {
    expect(doorFromSearch("?ruta=sv")).toBe("sv");
    expect(doorFromSearch("?ruta=eeuu")).toBe("eeuu");
    expect(doorFromSearch("?ruta=SV")).toBeNull();
    expect(doorFromSearch("?ruta=other")).toBeNull();
    expect(doorFromSearch("")).toBeNull();
    // The prefill params the US path also writes never confuse the door read.
    expect(doorFromSearch("?amount=25&frequency=monthly&ruta=eeuu")).toBe("eeuu");
  });

  it("maps a chosen door back to its ?ruta value (null clears it)", () => {
    expect(routeParamForDoor("sv")).toBe("sv");
    expect(routeParamForDoor("eeuu")).toBe("eeuu");
    expect(routeParamForDoor(null)).toBeNull();
    expect(DONAR_ROUTE_PARAM).toBe("ruta");
  });
});

describe("two-door landing copy", () => {
  it("uses the Diezmos y Ofrendas heading and a residence-based subtitle", () => {
    expect(DONAR_LANDING_HEADING).toBe("Diezmos y Ofrendas");
    // Residence-based, not destination-based.
    expect(DONAR_LANDING_SUBTITLE).toBe("Elija según su lugar de residencia.");
  });

  it("pins the two rendered parts of the unifying line that both doors fund the same church", () => {
    // The SV flag (an inline SVG badge) and the closing period are appended in
    // JSX — the emoji rendered as a blank box, leaving an orphaned period.
    expect(DONAR_LANDING_UNIFIER_LEAD).toBe("Todos los diezmos y ofrendas apoyan la obra de");
    expect(donarLandingUnifierChurch("Misión ExampleOrganization")).toBe("Misión ExampleOrganization en El Salvador");
    expect(`${DONAR_LANDING_UNIFIER_LEAD} ${donarLandingUnifierChurch("Misión ExampleOrganization")}`).toBe(
      "Todos los diezmos y ofrendas apoyan la obra de Misión ExampleOrganization en El Salvador"
    );
    expect(donarLandingUnifierChurch(null)).toBe("esta iglesia en El Salvador");
  });

  it("labels the two doors, their tax-receipt descriptors, and the change-option link", () => {
    expect(DONAR_DOOR_SV_LABEL).toBe("El Salvador y el mundo");
    expect(DONAR_DOOR_SV_DESC).toBe("Comprobante de donación DTE salvadoreño");
    expect(DONAR_DOOR_EEUU_LABEL).toBe("EE. UU.");
    expect(DONAR_DOOR_EEUU_DESC).toBe("Recibo oficial deducible de impuestos (IRS 501c3)");
    expect(DONAR_CHANGE_DOOR_LABEL).toContain("Cambiar opción");
  });

  it("does not repeat how Stripe chooses methods on the EE. UU. handoff", () => {
    expect(donarSource).not.toContain(
      "Stripe mostrará en español las opciones disponibles para usted de forma segura."
    );
  });
});

describe("two-door landing source contract", () => {
  // The donor-landing surface begins at the inline icon components (OrganizationLogo,
  // SvWorldIcon, UsFlagIcon) which sit right above DonarPage and are only used there.
  const landingSource = donarSource.slice(donarSource.indexOf("function OrganizationLogo"));

  it("renders the landing heading, subtitle, unifier, and both door labels + descriptors", () => {
    expect(donarSource).toContain("DONAR_LANDING_HEADING");
    expect(donarSource).toContain("DONAR_LANDING_SUBTITLE");
    expect(donarSource).toContain("DONAR_LANDING_UNIFIER_LEAD");
    expect(donarSource).toContain("donarLandingUnifierChurch(branding.organizationName)");
    expect(donarSource).toContain("DONAR_DOOR_SV_LABEL");
    expect(donarSource).toContain("DONAR_DOOR_SV_DESC");
    expect(donarSource).toContain("DONAR_DOOR_EEUU_LABEL");
    expect(donarSource).toContain("DONAR_DOOR_EEUU_DESC");
  });

  it("places the unifying mission sentence before the residence chooser prompt", () => {
    const landingBlock = donarSource.slice(
      donarSource.indexOf("<h1>{DONAR_LANDING_HEADING}</h1>"),
      donarSource.indexOf('<div className="donar-doors">')
    );

    expect(landingBlock.indexOf("DONAR_LANDING_UNIFIER_LEAD")).toBeLessThan(
      landingBlock.indexOf("DONAR_LANDING_SUBTITLE")
    );
  });

  it("draws the SV door as the official flag asset over a globe, US as a circle-flag SVG", () => {
    // The US door keeps its inlined circle-flag SVG (MIT), verbatim.
    expect(landingSource).toContain("<svg");
    expect(landingSource).toContain("#d80027");
    expect(landingSource).toContain('mask id="us-flag-a"');
    // The SV door uses the OFFICIAL flag (flag-icons sv 1:1, full escudo) as a
    // circle-cropped <image> asset — internal SVG ids stay encapsulated.
    expect(donarSource).toContain('from "./assets/sv-flag.svg"');
    expect(landingSource).toContain("href={svFlag}");
    expect(landingSource).toContain("<image");
    expect(landingSource).toContain('clipPath id="sv-flag-circle"');
    // The simplified circle-flags inline paths are gone.
    expect(landingSource).not.toContain('mask id="sv-flag-a"');
    expect(landingSource).not.toContain("#ffda44");
    expect(landingSource).not.toContain("#6da544");
    // The old hand-drawn palette must still be gone.
    expect(landingSource).not.toContain("#0F47AF");
    expect(landingSource).not.toContain("#3C3B6E");
    expect(landingSource).not.toContain("#B22234");
    // The SV door keeps the line-art globe behind the flag.
    expect(landingSource).toContain('stroke="#595959"');
  });

  it("reuses the org logo vector paths on the landing", () => {
    // The landing shows the org logo. Its vector paths come from orgLogo.ts.
    expect(donarSource).toContain("ORG_LOGO_PATHS");
  });

  it("renders uploaded landing logos directly on the clean donor card", () => {
    expect(donarSource).toContain("resolveDonorBranding");
    expect(donarSource).not.toContain("donar-logo-frame");
    expect(stylesSource).toMatch(/\.donar-logo\s*{[^}]*width:\s*min\(300px,\s*76%\);[^}]*max-height:\s*150px;/s);
  });

  it("keeps the two donation paths side by side on mobile", () => {
    const doorsRule = stylesSource.match(/\.donar-doors\s*\{[^}]*\}/)?.[0] ?? "";
    const doorRule = stylesSource.match(/\.donar-door\s*\{[^}]*\}/)?.[0] ?? "";
    const donorWideMediaStart = stylesSource.indexOf("@media (min-width: 520px)", stylesSource.indexOf(".donar-thanks-amount"));
    const wideDonorMediaBlock = stylesSource.slice(
      donorWideMediaStart,
      stylesSource.indexOf(".toast-region")
    );
    const wideDoorsRule = wideDonorMediaBlock.match(/\.donar-doors\s*\{[^}]*\}/)?.[0] ?? "";

    expect(doorsRule).toContain("grid-template-columns: repeat(2, minmax(0, 1fr));");
    expect(doorsRule).toContain("gap: 10px;");
    expect(doorRule).toContain("min-height: 176px;");
    expect(wideDoorsRule).toContain("gap: 14px;");
    expect(wideDoorsRule).not.toContain("grid-template-columns");
  });

  it("emphasizes the residence chooser prompt", () => {
    const subtitleRule = stylesSource.match(/\.donar-landing-subtitle\s*\{[^}]*\}/)?.[0] ?? "";

    expect(subtitleRule).toContain("font-weight: 900;");
  });

  it("routes door 1 to the existing SV fiscal form and door 2 to Stripe Embedded Checkout", () => {
    // A door state gates which view renders. Door 1 keeps the SV form (documento,
    // dirección, extranjero path); door 2 renders Stripe's hosted embed directly.
    expect(landingSource).toMatch(/door === "sv"|door === "eeuu"|setDoor\(/);
    expect(landingSource).toContain("setDoor");
  });

  it("shows the change-option link from either door path", () => {
    expect(donarSource).toContain("DONAR_CHANGE_DOOR_LABEL");
  });

  it("keeps the EE. UU. handoff free of redundant Stripe reassurance copy", () => {
    expect(donarSource).not.toContain("donar-stripe-assurance");
  });

  it("reads the deep-link on mount and writes it back via history.replaceState", () => {
    expect(donarSource).toContain("doorFromSearch(");
    expect(donarSource).toContain("routeParamForDoor(");
    // The door write composes with the URL, never clobbering existing params.
    expect(donarSource).toContain("history.replaceState");
  });
});

describe("Gotham brand webfonts + global stack", () => {
  it("registers @font-face for Book/Medium/Bold/Black with font-display: swap", () => {
    const faces = stylesSource.match(/@font-face\s*\{[^}]*\}/g) ?? [];
    expect(faces.length).toBeGreaterThanOrEqual(4);
    // Every declared face is the Gotham family, self-hosted as woff2, swap display.
    const gothamFaces = faces.filter((face) => /font-family:\s*"Gotham"/.test(face));
    expect(gothamFaces.length).toBeGreaterThanOrEqual(4);
    for (const face of gothamFaces) {
      expect(face).toContain("woff2");
      expect(face).toContain("font-display: swap");
    }
    // The four brand weights: 400 (Book), 500 (Medium), 700 (Bold), 900 (Black).
    for (const weight of ["400", "500", "700", "900"]) {
      expect(gothamFaces.some((face) => face.includes(`font-weight: ${weight}`))).toBe(true);
    }
  });

  it("points each face at a self-hosted woff2 under ./fonts (no external host)", () => {
    const faces = (stylesSource.match(/@font-face\s*\{[^}]*\}/g) ?? []).filter((face) =>
      /font-family:\s*"Gotham"/.test(face)
    );
    for (const face of faces) {
      expect(face).toMatch(/url\(["']?\.\/fonts\/gotham-[a-z]+\.woff2["']?\)/);
      // No CDN / remote font source.
      expect(face).not.toMatch(/https?:/);
    }
  });

  it("sets the global Gotham-first stack on body (covers admin too)", () => {
    const bodyRule = stylesSource.match(/(^|\})\s*body\s*\{[^}]*\}/m)?.[0] ?? "";
    expect(bodyRule).toContain('"Gotham"');
    expect(bodyRule).toContain("-apple-system");
    // Gotham is the first family in the stack.
    expect(bodyRule).toMatch(/font-family:\s*"Gotham"/);
  });
});

describe("monochrome donor-facing restyle", () => {
  // The donor-facing views (/donar + /donar/gracias) drop teal accents for the
  // monochrome Gotham language: black buttons/chips, gray borders. The admin
  // palette is untouched — only its font changes via the global body stack.
  it("styles the donor primary button/active chip in black (#000/#111), not teal", () => {
    const donarPrimary = stylesSource.match(/\.donar-card\s+\.primary\s*\{[^}]*\}/)?.[0] ?? "";
    expect(donarPrimary).toMatch(/#000|#111/i);
    expect(donarPrimary).not.toContain("#007c75");

    const activeChip = stylesSource.match(/\.donar-chip\.active\s*\{[^}]*\}/)?.[0] ?? "";
    // Active chip inverts to black instead of the teal wash.
    expect(activeChip).toMatch(/#000|#111/i);
    expect(activeChip).not.toContain("#007c75");
    expect(activeChip).not.toContain("#edf9f7");
  });

  it("keeps the teal accent out of every donor (.donar-) rule", () => {
    const donarRules = stylesSource.match(/\.donar-[\w-]*[^{]*\{[^}]*\}/g) ?? [];
    expect(donarRules.length).toBeGreaterThan(0);
    for (const rule of donarRules) {
      expect(rule, `teal leaked into: ${rule.slice(0, 40)}`).not.toContain("#007c75");
      expect(rule).not.toContain("#006d66");
    }
  });

  it("keeps the admin accent on non-donor rules, now driven by the white-label variable", () => {
    // The admin keeps its teal accent, but it is now sourced from var(--accent, …) so
    // a single branding setting recolors the whole panel. (The former hardcoded
    // #007c75 was replaced sheet-wide; the donor rules above stay monochrome.)
    const withoutDonar = stylesSource.replace(/\.donar-[\w-]*[^{]*\{[^}]*\}/g, "");
    expect(withoutDonar).toContain("var(--accent, #0f766e)");
  });
});
