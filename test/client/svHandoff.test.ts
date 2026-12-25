import { describe, expect, it } from "vitest";
import {
  awaitedGift,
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
  giftType: "DIEZMO"
});
const first = gift(1, "100");
const second = gift(2, "250");
const third = gift(3, "75");
const n1coTab = { name: "n1co", url: "https://n1co.example/1" } as const;

const after = (...events: SvHandoffEvent[]): SvHandoff => events.reduce(svHandoffReducer, SV_HANDOFF_START);
const opened = (of: GiftIntent): SvHandoffEvent => ({ type: "opened", gift: of });
const confirmed = (of?: GiftIntent): SvHandoffEvent => ({ type: "confirmed", gift: of });
const left: SvHandoffEvent = { type: "left" };
const changed: SvHandoffEvent = { type: "formChanged" };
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
    expect(after(...usedUp, changed, opened(second))).toEqual(after(opened(second)));
  });
});

describe("a confirmed gift", () => {
  it("takes the page to the thanks from its own Paso 3", () => {
    expect(after(opened(first), confirmed(first))).toMatchObject({ stage: "thanks", confirmedGifts: [first] });
  });

  it.each([
    ["the step the donor went back to", [left]],
    ["the one they opened again and left, still unchanged", [left, opened(second), left]],
    ["another gift's Paso 3 that has closed, opened without a change", [left, opened(second), timeRanOut]]
  ])("takes the page to the thanks from %s", (_, moves) => {
    expect(after(opened(first), ...moves, confirmed(first))).toMatchObject({ stage: "thanks", confirmedGifts: [first] });
  });

  it.each([
    ["a step the donor is filling in", [left, changed]],
    ["the form open for another gift", [left, opened(second)]],
    ["the step they went back to from a gift they had changed", [left, changed, opened(second), left]],
    ["another gift's Paso 3 that has closed", [left, changed, opened(second), timeRanOut]]
  ])("is told without replacing %s", (_, moves) => {
    const shown = after(opened(first), ...moves);
    expect(svHandoffReducer(shown, confirmed(first))).toEqual({ ...shown, confirmedGifts: [first] });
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

describe("the gift to go on asking about", () => {
  it("is the last one opened, on its Paso 3 and after it, until it is confirmed", () => {
    expect(awaitedGift(SV_HANDOFF_START)).toBeNull();
    expect(awaitedGift(after(opened(first)))).toBe(first);
    expect(awaitedGift(after(opened(first), timeRanOut))).toBe(first);
    expect(awaitedGift(after(opened(first), left))).toBe(first);
    expect(awaitedGift(after(opened(first), left, confirmed(first)))).toBeNull();
  });

  it("is still the next one when the one before is confirmed", () => {
    expect(awaitedGift(after(opened(first), opened(second), confirmed(first)))).toBe(second);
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
