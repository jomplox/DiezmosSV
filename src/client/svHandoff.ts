// Paso 3 of the El Salvador door: what the donor has in front of them once a gift is
// handed to Wompi or n1co, and what each thing that happens there does to it. The page
// keeps the requests, timers and iframes, and reports what happened. Answers arrive late,
// so each event is judged here against the gift on Paso 3 at that moment.
import type { DonationFormInput } from "./donation";

export interface DonarIntent {
  intentId: string;
  // Null when the gift is above Wompi's tope and the intent was born on n1co.
  urlEnlace: string | null;
  urlEnlaceLargo: string | null;
  paymentProvider?: "WOMPI" | "N1CO";
  // The server offers n1co only when it can both mint the link and verify its webhook.
  n1coAvailable?: boolean;
}

// An intent with the gift it was created for, which outlives what the donor types next.
export type GiftIntent = DonarIntent & Pick<DonationFormInput, "amount" | "giftType">;

export interface SvHandoff {
  // "form" is every step before Paso 3; "closed" is a Paso 3 whose time ran out.
  stage: "form" | "widget" | "closed" | "thanks";
  intent: GiftIntent | null;
  wompiForm: "loading" | "ready" | "verifying";
  // The height Wompi last asked for, or null for the stylesheet's.
  wompiHeight: number | null;
  n1coRedirecting: boolean;
  n1coError: string;
  n1coEmbedUrl: string | null;
  n1coFrameLoaded: boolean;
  // Set once the donor continues in a provider's own tab.
  providerTab: { name: "Wompi" | "n1co"; url: string } | null;
  // The last gift Paso 3 opened. It outlives that Paso 3: the donor may still complete it.
  lastOpened: GiftIntent | null;
  // The gifts the Worker has confirmed since the page opened, in that order.
  confirmedGifts: readonly GiftIntent[];
}

export type SvHandoffEvent =
  | { type: "opened"; gift: GiftIntent }
  | { type: "left" }
  | { type: "wompiLoaded" }
  | { type: "wompiResized"; height: number }
  | { type: "wompiClosed" }
  | { type: "n1coAsked" }
  | { type: "n1coReady"; intentId: string; url: string }
  | { type: "n1coFailed"; intentId: string; message: string }
  | { type: "n1coLoaded" }
  | { type: "tabOpened"; tab: NonNullable<SvHandoff["providerTab"]> }
  | { type: "timeRanOut" }
  // `gift` is omitted by the gracias page, whose message names none.
  // `usFormOpen`: a U.S. provider's form is on screen.
  | { type: "confirmed"; gift?: GiftIntent; usFormOpen: boolean };

const NOTHING_OPEN = {
  stage: "form",
  intent: null,
  wompiForm: "loading",
  wompiHeight: null,
  n1coRedirecting: false,
  n1coError: "",
  n1coEmbedUrl: null,
  n1coFrameLoaded: false,
  providerTab: null
} as const;

export const SV_HANDOFF_START: SvHandoff = { ...NOTHING_OPEN, lastOpened: null, confirmedGifts: [] };

/** Whether an intent's status says the gift was received. Hacienda's acceptance comes later. */
export function giftReceived({ status, paid }: { status: string; paid: boolean }): boolean {
  // COMPLETED is the legacy signal, for an intent accepted before `paid` existed.
  return paid || status === "COMPLETED";
}

const isConfirmed = (state: SvHandoff, { intentId }: GiftIntent) =>
  state.confirmedGifts.some((gift) => gift.intentId === intentId);

/** The gift to go on asking the Worker about, on any step, or null when there is none. */
export function awaitedGift(state: SvHandoff): GiftIntent | null {
  return state.lastOpened && !isConfirmed(state, state.lastOpened) ? state.lastOpened : null;
}

export function svHandoffReducer(state: SvHandoff, event: SvHandoffEvent): SvHandoff {
  const isShown = (intentId: string) => state.intent?.intentId === intentId;
  switch (event.type) {
    case "opened":
      return { ...state, ...NOTHING_OPEN, stage: "widget", intent: event.gift, lastOpened: event.gift };
    case "left":
      return { ...state, ...NOTHING_OPEN };
    case "wompiLoaded":
      // A page the bank's 3DS challenge loads in the frame does not end the verification.
      return state.wompiForm === "verifying" ? state : { ...state, wompiForm: "ready" };
    case "wompiResized":
      return { ...state, wompiHeight: event.height };
    case "wompiClosed":
      // Wompi says this from its back arrow, its final "Cerrar" and the hand-off to 3DS.
      // It never means the gift failed, so everything else stays.
      return { ...state, wompiForm: "verifying" };
    case "n1coAsked":
      return { ...state, n1coRedirecting: true, n1coError: "" };
    case "n1coReady":
      return isShown(event.intentId)
        ? { ...state, n1coRedirecting: false, n1coEmbedUrl: event.url, n1coFrameLoaded: false }
        : state;
    case "n1coFailed":
      return isShown(event.intentId) ? { ...state, n1coRedirecting: false, n1coError: event.message } : state;
    case "n1coLoaded":
      return { ...state, n1coFrameLoaded: true };
    case "tabOpened":
      return { ...state, providerTab: event.tab };
    case "timeRanOut":
      return state.stage === "widget" ? { ...state, stage: "closed" } : state;
    case "confirmed": {
      const gift = event.gift ?? state.lastOpened;
      if (!gift) {
        return state;
      }
      // A confirmed gift is always told to the donor, even if they have left its Paso 3.
      // Only a provider's form open for another gift stays: taking it away could cut that
      // gift short, so the page says it above the form instead.
      const otherFormOpen = !isShown(gift.intentId) && (event.usFormOpen || state.stage === "widget");
      return {
        ...state,
        stage: otherFormOpen ? state.stage : "thanks",
        // Told together: the thanks for one gift never takes the place of another's.
        confirmedGifts: isConfirmed(state, gift) ? state.confirmedGifts : [...state.confirmedGifts, gift]
      };
    }
  }
}
