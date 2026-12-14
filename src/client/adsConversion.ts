// Tells Google Ads that a gift was received, for a deployment that measures its ads
// against gifts. The deployment names its conversion in the private deploy config
// (VITE_GOOGLE_ADS_DONATION_SEND_TO, "AW-<id>/<label>"); without it this does nothing.
//
// The Google tag itself is the deployment's to serve (for example Cloudflare's Google
// tag gateway). These commands wait in dataLayer until it loads and go nowhere if it
// never does. There is deliberately no gtag("config"): it would wake every destination
// on the tag, an Analytics property among them, while send_to alone reaches the
// conversion.

const SEND_TO_PATTERN = /^AW-[0-9]{6,15}\/[A-Za-z0-9_-]{8,64}$/;

// No ad storage in the EEA, the UK and Switzerland without consent; elsewhere, ad
// measurement only, never personalization or Analytics.
const CONSENT_REQUIRED_REGIONS = [
  "AT", "BE", "BG", "CH", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR", "GB", "GR", "HR", "HU",
  "IE", "IS", "IT", "LI", "LT", "LU", "LV", "MT", "NL", "NO", "PL", "PT", "RO", "SE", "SI", "SK"
];

const reported = new Set<string>();

export interface ReceivedGift {
  // The gift in U.S. dollars.
  amount: number;
  // What identifies this gift on the server (an intent ID, a Stripe session ID). It can
  // open the gift's own pages, so only a hash of it leaves the browser.
  reference: string;
}

export async function reportDonationConversion(gift: ReceivedGift): Promise<void> {
  const sendTo = import.meta.env.VITE_GOOGLE_ADS_DONATION_SEND_TO?.trim() ?? "";
  if (!SEND_TO_PATTERN.test(sendTo) || !(gift.amount > 0) || !gift.reference || reported.has(gift.reference)) {
    return;
  }
  reported.add(gift.reference);

  let transactionId: string;
  try {
    transactionId = await hashedReference(gift.reference);
  } catch {
    // Without a stable ID, a second tab could count the same gift twice.
    return;
  }

  const page = window as unknown as { dataLayer?: unknown[] };
  const dataLayer = (page.dataLayer ??= []);
  // gtag.js reads Arguments objects from dataLayer and ignores arrays.
  function gtag(..._command: unknown[]): void {
    dataLayer.push(arguments);
  }
  gtag("consent", "default", {
    ad_storage: "denied",
    ad_user_data: "denied",
    ad_personalization: "denied",
    analytics_storage: "denied",
    region: CONSENT_REQUIRED_REGIONS
  });
  gtag("consent", "default", {
    ad_storage: "granted",
    ad_user_data: "granted",
    ad_personalization: "denied",
    analytics_storage: "denied"
  });
  gtag("set", "ads_data_redaction", true);
  gtag("event", "conversion", {
    send_to: sendTo,
    value: Math.round(gift.amount * 100) / 100,
    currency: "USD",
    transaction_id: transactionId,
    // The address without its query: result pages carry the gift's reference there.
    page_location: `${window.location.origin}${window.location.pathname}`
  });
}

async function hashedReference(reference: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(reference));
  return Array.from(new Uint8Array(digest).slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
