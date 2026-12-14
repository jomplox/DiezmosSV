import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

const SEND_TO = "AW-123456789/AbCdEfGhIj_kl-mn";
const STRIPE_SESSION = "cs_live_capability_fixture";

type DataLayerWindow = { location: Pick<Location, "origin" | "pathname" | "search">; dataLayer?: unknown[] };

async function freshReporter() {
  vi.resetModules();
  return (await import("../../src/client/adsConversion")).reportDonationConversion;
}

function stubResultPage(): DataLayerWindow {
  const windowStub: DataLayerWindow = {
    location: {
      origin: "https://donaciones.example.org",
      pathname: "/donar/stripe/resultado",
      search: `?session_id=${STRIPE_SESSION}`
    }
  };
  vi.stubGlobal("window", windowStub);
  return windowStub;
}

// gtag.js reads only Arguments objects from dataLayer; an array is silently ignored.
function commands(windowStub: DataLayerWindow): unknown[][] {
  return (windowStub.dataLayer ?? []).map((entry) => {
    expect(Object.prototype.toString.call(entry)).toBe("[object Arguments]");
    return Array.from(entry as ArrayLike<unknown>);
  });
}

describe("Google Ads donation conversion", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("queues one conversion per gift, behind consent defaults, with the capability kept off the hit", async () => {
    vi.stubEnv("VITE_GOOGLE_ADS_DONATION_SEND_TO", SEND_TO);
    const windowStub = stubResultPage();
    const report = await freshReporter();

    await report({ amount: 100, reference: STRIPE_SESSION });
    await report({ amount: 100, reference: STRIPE_SESSION });

    const queued = commands(windowStub);
    const conversions = queued.filter(([kind, name]) => kind === "event" && name === "conversion");
    expect(conversions).toEqual([[
      "event",
      "conversion",
      {
        send_to: SEND_TO,
        value: 100,
        currency: "USD",
        transaction_id: createHash("sha256").update(STRIPE_SESSION).digest("hex").slice(0, 32),
        page_location: "https://donaciones.example.org/donar/stripe/resultado"
      }
    ]]);
    expect(JSON.stringify(queued)).not.toContain(STRIPE_SESSION);

    const conversionAt = queued.indexOf(conversions[0]);
    const euDefaultAt = queued.findIndex(([kind, mode, state]) =>
      kind === "consent"
      && mode === "default"
      && (state as { region?: string[]; ad_storage?: string }).ad_storage === "denied"
      && (state as { region?: string[] }).region?.includes("ES"));
    expect(euDefaultAt).toBeGreaterThanOrEqual(0);
    expect(euDefaultAt).toBeLessThan(conversionAt);
    expect(queued.some(([kind]) => kind === "config")).toBe(false);
  });

  it.each([
    ["no configured target", "", 50],
    ["an Analytics measurement ID", "G-ABCDEFGHIJ", 50],
    ["a target without its label", "AW-123456789/", 50],
    ["a zero gift", SEND_TO, 0],
    ["an unreadable amount", SEND_TO, Number.NaN]
  ])("stays silent with %s", async (_case, sendTo, amount) => {
    vi.stubEnv("VITE_GOOGLE_ADS_DONATION_SEND_TO", sendTo);
    const windowStub = stubResultPage();
    const report = await freshReporter();

    await report({ amount, reference: STRIPE_SESSION });

    expect(windowStub.dataLayer ?? []).toEqual([]);
  });
});
