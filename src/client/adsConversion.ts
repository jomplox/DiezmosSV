// Tells Google Ads that a gift was received, for a deployment that measures its ads
// against gifts. The deployment names its conversion in the private deploy config
// (VITE_GOOGLE_ADS_DONATION_SEND_TO, "AW-<id>/<label>"); without it this does nothing.
//
// The Google tag itself is the deployment's to serve (for example Cloudflare's Google
// tag gateway). These commands wait in dataLayer until it loads and go nowhere if it
// never does. There is deliberately no gtag("config"): it would wake every destination
// on the tag, an Analytics property among them, while send_to alone reaches the
// conversion. Without it the tag doesn't keep an ad's click ID either, so keepAdClick
// does that for ads that link straight here.

const SEND_TO_PATTERN = /^AW-[0-9]{6,15}\/[A-Za-z0-9_-]{8,64}$/;

// No ad storage in the EEA, the UK and Switzerland without consent; elsewhere, ad
// measurement only, never personalization or Analytics.
const CONSENT_REQUIRED_REGIONS = [
  "AT", "BE", "BG", "CH", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR", "GB", "GR", "HR", "HU",
  "IE", "IS", "IT", "LI", "LT", "LU", "LV", "MT", "NL", "NO", "PL", "PT", "RO", "SE", "SI", "SK"
];

// Where and how gtag keeps an ad click: GCL.<seconds since 1970>.<gclid>, sent with every
// conversion the tag reports. Ads counts a conversion for 90 days after the click.
const CLICK_COOKIE = "_gcl_aw";
const CLICK_ID_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;
const CLICK_COOKIE_MAX_AGE_SECONDS = 90 * 24 * 60 * 60;

const reported = new Set<string>();

// An ad that links straight to this app carries its click ID only in the address, and the
// gift is confirmed on another page. Keep the ID in gtag's cookie, so that conversion can
// name the click, but only once the deployment's Cloudflare edge (/cdn-cgi/trace) places
// the visitor outside the consent regions: no answer, no cookie.
export async function keepAdClick(): Promise<void> {
  if (!configuredSendTo()) {
    return;
  }
  const clickId = new URLSearchParams(window.location.search).get("gclid") ?? "";
  if (!CLICK_ID_PATTERN.test(clickId)) {
    return;
  }
  const clickedAt = Math.floor(Date.now() / 1000);

  let country: string | undefined;
  try {
    const response = await fetch("/cdn-cgi/trace", { credentials: "omit", cache: "no-store" });
    if (response.ok) {
      country = /^loc=([A-Z]{2})$/m.exec(await response.text())?.[1];
    }
  } catch {
    return;
  }
  // XX: Cloudflare couldn't place the visitor.
  if (!country || country === "XX" || CONSENT_REQUIRED_REGIONS.includes(country)) {
    return;
  }

  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie =
    `${CLICK_COOKIE}=GCL.${clickedAt}.${clickId}; Path=/; Max-Age=${CLICK_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax${secure}`;
}

export interface ReceivedGift {
  // The gift in U.S. dollars.
  amount: number;
  // What identifies this gift on the server (an intent ID, a Stripe session ID). It can
  // open the gift's own pages, so only a hash of it leaves the browser.
  reference: string;
}

export async function reportDonationConversion(gift: ReceivedGift): Promise<void> {
  const sendTo = configuredSendTo();
  if (!sendTo || !(gift.amount > 0) || !gift.reference || reported.has(gift.reference)) {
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

function configuredSendTo(): string | null {
  const sendTo = import.meta.env.VITE_GOOGLE_ADS_DONATION_SEND_TO?.trim() ?? "";
  return SEND_TO_PATTERN.test(sendTo) ? sendTo : null;
}

async function hashedReference(reference: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(reference));
  return Array.from(new Uint8Array(digest).slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
