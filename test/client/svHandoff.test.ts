import { describe, expect, it } from "vitest";
import {
  giftReceived,
  SV_HANDOFF_START,
  svHandoffReducer,
  type GiftIntent,
  type SvHandoff,
  type SvHandoffEvent
} from "../../src/client/svHandoff";

const gift = (n: number, amount: string): GiftIntent => ({
  intentId: `di_${n}`,
  urlEnlace: `https://wompi.example/${n}`,
  urlEnlaceLargo: `https://wompi.example/${n}/largo`,
  paymentProvider: "WOMPI",
  n1coAvailable: true,
  amount,
  giftType: "DIEZMO",
  sentForm: `form ${n}`
});
const first = gift(1, "100");
const second = gift(2, "250");
const third = gift(3, "75");
const n1coTab = { name: "n1co", url: "https://n1co.example/1" } as const;

const after = (...events: SvHandoffEvent[]): SvHandoff => events.reduce(svHandoffReducer, SV_HANDOFF_START);
const opened = (of: GiftIntent): SvHandoffEvent => ({ type: "opened", gift: of });
// `formNow` is what the form on screen would send at that moment, or null when it would send nothing.
const confirmed = (of?: GiftIntent, formNow: string | null = null): SvHandoffEvent => ({ type: "confirmed", gift: of, formNow });
const left: SvHandoffEvent = { type: "left" };
const closed: SvHandoffEvent = { type: "wompiClosed" };
const timeRanOut: SvHandoffEvent = { type: "timeRanOut" };

describe("Wompi's form on Paso 3", () => {
  it("verifies after Wompi closes, with the same gift and form still open for the bank's 3DS challenge", () => {
    const open = after(opened(first), { type: "wompiLoaded" }, { type: "wompiResized", height: 700 });
    expect(open.wompiForm).toBe("ready");
    expect(svHandoffReducer(open, closed)).toEqual({ ...open, wompiForm: "verifying" });
  });

  it("goes on verifying when the 3DS challenge loads pages in the frame", () => {
    expect(after(opened(first), closed, { type: "wompiLoaded" }).wompiForm).toBe("verifying");
  });

  it("takes the form away once the time runs out, and still thanks for a gift confirmed after that", () => {
    const ended = after(opened(first), closed, timeRanOut);
    expect(ended.stage).toBe("closed");
    expect(svHandoffReducer(ended, confirmed(first))).toMatchObject({ stage: "thanks", confirmedGifts: [first] });
  });

  it("changes nothing when the time runs out on any other screen", () => {
    const gone = after(opened(first), left);
    expect(svHandoffReducer(gone, timeRanOut)).toEqual(gone);
    const thanked = after(opened(first), confirmed(first));
    expect(svHandoffReducer(thanked, timeRanOut)).toEqual(thanked);
  });
});

describe("n1co on Paso 3", () => {
  const asked: SvHandoffEvent = { type: "n1coAsked" };
  const ready: SvHandoffEvent = { type: "n1coReady", intentId: "di_1", url: n1coTab.url };
  const failed: SvHandoffEvent = { type: "n1coFailed", intentId: "di_1", message: "Intente de nuevo." };

  it("opens n1co's page behind its own loader", () => {
    expect(after(opened(first), asked).n1coRedirecting).toBe(true);
    const open = after(opened(first), asked, ready);
    expect(open).toMatchObject({ n1coRedirecting: false, n1coEmbedUrl: n1coTab.url, n1coFrameLoaded: false });
    expect(svHandoffReducer(open, { type: "n1coLoaded" }).n1coFrameLoaded).toBe(true);
  });

  it("keeps Wompi's form after a failure, and forgets the failure on the next try", () => {
    const open = after(opened(first), asked, failed);
    expect(open).toMatchObject({ stage: "widget", n1coRedirecting: false, n1coEmbedUrl: null, n1coError: "Intente de nuevo." });
    expect(svHandoffReducer(open, asked).n1coError).toBe("");
  });

  it.each([["link", ready], ["failure", failed]])("leaves the next gift alone when the %s of the one before arrives", (_, late) => {
    const next = after(opened(first), asked, left, opened(second), asked);
    expect(svHandoffReducer(next, late)).toEqual(next);
  });
});

describe("moving from one gift to the next", () => {
  const usedUp: SvHandoffEvent[] = [
    opened(first), { type: "wompiResized", height: 700 }, closed,
    { type: "n1coAsked" }, { type: "n1coFailed", intentId: "di_1", message: "x" },
    { type: "n1coReady", intentId: "di_1", url: n1coTab.url }, { type: "n1coLoaded" }, { type: "tabOpened", tab: n1coTab }
  ];

  it("carries nothing of the gift left behind into the next Paso 3", () => {
    expect(after(...usedUp).providerTab).toEqual(n1coTab);
    expect(after(...usedUp, left)).toEqual(after(opened(first), left));
    expect(after(...usedUp, opened(second))).toEqual(after(opened(first), opened(second)));
  });
});

describe("a confirmed gift", () => {
  it("takes the page to the thanks from its own Paso 3", () => {
    expect(after(opened(first), confirmed(first))).toMatchObject({ stage: "thanks", confirmedGifts: [first] });
  });

  it.each([
    ["the step the donor went back to", [left]],
    ["the form they filled in for another gift and then put back as it was", [left, opened(second), left]],
    ["another gift's Paso 3 that has closed over the same form", [left, opened({ ...second, sentForm: first.sentForm }), timeRanOut]]
  ])("takes the page to the thanks from %s", (_, moves) => {
    expect(after(opened(first), ...moves, confirmed(first, first.sentForm))).toMatchObject({ stage: "thanks", confirmedGifts: [first] });
  });

  it.each([
    ["a step the donor is filling in", [left], "form 2"],
    ["a screen that sends no gift of this door", [left], null],
    ["the form open for another gift, even the same one again", [left, opened(second)], first.sentForm],
    ["another gift's Paso 3 that has closed", [left, opened(second), timeRanOut], second.sentForm]
  ])("is told without replacing %s", (_, moves, formNow) => {
    const shown = after(opened(first), ...moves);
    const told = svHandoffReducer(shown, confirmed(first, formNow));
    expect(told).toEqual({ ...shown, confirmedGifts: [first], awaitedGifts: shown.awaitedGifts.filter((other) => other !== first) });
  });

  it("goes on being told when the donor leaves the next form or opens a third", () => {
    const told = after(opened(first), opened(second), confirmed(first));
    expect(svHandoffReducer(told, left)).toMatchObject({ stage: "form", confirmedGifts: [first] });
    expect(svHandoffReducer(told, opened(third))).toMatchObject({ stage: "widget", confirmedGifts: [first] });
  });

  it("is told together with the ones before it, in the order they were confirmed", () => {
    expect(after(opened(first), opened(second), confirmed(first), confirmed(second)))
      .toMatchObject({ stage: "thanks", confirmedGifts: [first, second] });
    expect(after(opened(first), opened(second), confirmed(second), confirmed(first)))
      .toMatchObject({ stage: "thanks", confirmedGifts: [second, first] });
  });

  it("is the last one opened when the gracias page confirms it, and nothing if none was", () => {
    expect(after(opened(first), opened(second), confirmed())).toMatchObject({ stage: "thanks", confirmedGifts: [second] });
    expect(after(confirmed())).toEqual(SV_HANDOFF_START);
  });

  it("is told once however many answers confirm it", () => {
    const thanked = after(opened(first), confirmed(first));
    expect(svHandoffReducer(thanked, confirmed({ ...first }))).toEqual(thanked);
    const toldAboveTheNext = after(opened(first), opened(second), confirmed(first), left);
    expect(svHandoffReducer(toldAboveTheNext, confirmed({ ...first }))).toEqual(toldAboveTheNext);
  });
});

describe("the gifts to go on asking about", () => {
  const expired = (of: GiftIntent): SvHandoffEvent => ({ type: "expired", intentId: of.intentId });

  it("are all those opened, on their Paso 3 and after it, until each is confirmed", () => {
    expect(after(opened(first)).awaitedGifts).toEqual([first]);
    expect(after(opened(first), timeRanOut).awaitedGifts).toEqual([first]);
    const both = after(opened(first), left, opened(second), left);
    expect(both.awaitedGifts).toEqual([first, second]);
    expect(svHandoffReducer(both, confirmed(first)).awaitedGifts).toEqual([second]);
    expect(svHandoffReducer(both, confirmed(second)).awaitedGifts).toEqual([first]);
  });

  it("leave out one whose links have expired, which a later answer still confirms", () => {
    const over = after(opened(first), left, opened(second), left, expired(first));
    expect(over.awaitedGifts).toEqual([second]);
    expect(svHandoffReducer(over, confirmed(first)).confirmedGifts).toEqual([first]);
  });
});

describe("giftReceived", () => {
  it.each([
    [{ status: "LINK_CREATED", paid: true }, true],
    [{ status: "COMPLETED", paid: false }, true],
    [{ status: "LINK_CREATED", paid: false }, false]
  ])("reads %o as %s", (status, received) => {
    expect(giftReceived(status)).toBe(received);
  });
});
