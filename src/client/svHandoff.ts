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
// `sentForm` is the whole form as it was sent (giftSentBy).
export type GiftIntent = DonarIntent & Pick<DonationFormInput, "amount" | "giftType"> & { sentForm: string };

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
  // The last gift Paso 3 opened.
  lastOpened: GiftIntent | null;
  // The gifts to go on asking the Worker about, on any step: all those Paso 3 has opened, until
  // each is confirmed or its links expire. They outlive that Paso 3: the donor may still
  // complete them.
  awaitedGifts: readonly GiftIntent[];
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
  | { type: "expired"; intentId: string }
  // `gift` is omitted by the gracias page, whose message names none. `formNow` is what the form
  // would send at this moment (giftSentBy), or null when it would send no gift of this door.
  | { type: "confirmed"; gift?: GiftIntent; formNow: string | null };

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

export const SV_HANDOFF_START: SvHandoff = { ...NOTHING_OPEN, lastOpened: null, awaitedGifts: [], confirmedGifts: [] };

/** Whether an intent's status says the gift was received. Hacienda's acceptance comes later. */
export function giftReceived({ status, paid }: { status: string; paid: boolean }): boolean {
  // COMPLETED is the legacy signal, for an intent accepted before `paid` existed.
  return paid || status === "COMPLETED";
}

const isConfirmed = (state: SvHandoff, { intentId }: GiftIntent) =>
  state.confirmedGifts.some((gift) => gift.intentId === intentId);

const awaitedWithout = (state: SvHandoff, intentId: string) =>
  state.awaitedGifts.filter((gift) => gift.intentId !== intentId);

export function svHandoffReducer(state: SvHandoff, event: SvHandoffEvent): SvHandoff {
  const isShown = (intentId: string) => state.intent?.intentId === intentId;
  switch (event.type) {
    case "opened":
      return {
        ...state,
        ...NOTHING_OPEN,
        stage: "widget",
        intent: event.gift,
        lastOpened: event.gift,
        awaitedGifts: [...state.awaitedGifts, event.gift]
      };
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
    case "expired":
      return { ...state, awaitedGifts: awaitedWithout(state, event.intentId) };
    case "confirmed": {
      const gift = event.gift ?? state.lastOpened;
      if (!gift || isConfirmed(state, gift)) {
        return state;
      }
      // A confirmed gift is always told to the donor. The thanks page takes the place of
      // that gift's own Paso 3, and of a form that would send the same gift again: left on
      // screen, one tap would. What the donor has begun for another gift stays, and so
      // does a provider's form open for one, and the page says it above them.
      const formIsStillThisGifts = state.stage !== "widget" && event.formNow === gift.sentForm;
      return {
        ...state,
        stage: isShown(gift.intentId) || formIsStillThisGifts ? "thanks" : state.stage,
        awaitedGifts: awaitedWithout(state, gift.intentId),
        // Told together: the thanks for one gift never takes the place of another's.
        confirmedGifts: [...state.confirmedGifts, gift]
      };
    }
  }
}
