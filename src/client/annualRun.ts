import { useEffect, useState } from "react";
import { elSalvadorDateParts } from "../shared/elSalvadorCalendar";
import { encodePreviewCursor, PREVIEW_CURSOR_HEADER } from "../shared/previewCursor";
import { StaleAccountStateError } from "./accountState";
import { isApiError, type JsonRequestOptions } from "./adminRequest";
import { SALVADORAN_LANE, UNITED_STATES_LANE, type AnnualLane, type AnnualSendResult } from "./annualLanes";
import type { AnnualCertificatePreview, AnnualCertificatePreviewDonor } from "./App";
import type { StripeAnnualStatementPreview, StripeAnnualStatementPreviewDonor } from "./types";

const SEARCH_SETTLES_AFTER_MS = 300;

interface AnnualPreview<Donor> {
  year: number;
  donors: Donor[];
  hasMore: boolean;
  nextCursor: string | null;
}

// What a run needs from the admin client, as it stands in one render.
export interface AnnualRunContext {
  request<T>(path: string, options?: JsonRequestOptions): Promise<T>;
  // App's runAction: marks `name` busy and reports a failure. `commit` applies an answer only
  // while the account and `isCurrent` still hold, and says whether it did.
  runAction(
    name: string,
    action: (control: { commit(operation: () => void): boolean }) => Promise<void>,
    isCurrent: () => boolean
  ): Promise<void>;
  confirm(question: string): boolean;
  notify(text: string): void;
  // For what the operator must act on: it stays until dismissed.
  notifyFailure(text: string): void;
}

export interface AnnualRunView<Preview> {
  year: string;
  search: string;
  preview: Preview | null;
  bulkTraversalStarted: boolean;
  bulkHasMore: boolean;
}

export interface AnnualView {
  salvadoran: AnnualRunView<AnnualCertificatePreview>;
  unitedStates: AnnualRunView<StripeAnnualStatementPreview>;
  // Changes when a year changes or a search settles: the previews on screen need a reload.
  settled: string;
}

// Applies a reloaded preview if it is still the one on screen. Returns the failure to report,
// null when the load succeeded or no longer matters.
export type LandPreview = () => { reason: unknown } | null;

export interface AnnualRun<Donor> {
  changeYear(year: string): void;
  changeSearch(search: string): void;
  loadMore(): Promise<void>;
  sendBatch(): Promise<void>;
  sendDonor(donor: Donor): Promise<void>;
  restartBatches(): void;
  // Asks for the preview's first page again. Never rejects: Exportar loads both lanes along with
  // other data and applies all of it at once. Loads nothing while the search is settling, or while
  // this lane sends or pages with a preview on screen.
  reload(): Promise<LandPreview>;
}

// The Salvadoran and U.S. annual runs: preview, paging, search, batches and single sends. One
// lock serves both, so the admin client never has two sends or pages in flight.
export function createAnnualRuns(onChange: (view: AnnualView) => void) {
  const lock = createLock();
  const salvadoran = createLaneRun<AnnualCertificatePreviewDonor, AnnualCertificatePreview>(SALVADORAN_LANE, lock, changed);
  const unitedStates = createLaneRun<StripeAnnualStatementPreviewDonor, StripeAnnualStatementPreview>(UNITED_STATES_LANE, lock, changed);

  function view(): AnnualView {
    return {
      salvadoran: salvadoran.view(),
      unitedStates: unitedStates.view(),
      settled: JSON.stringify([salvadoran.settled(), unitedStates.settled()])
    };
  }

  function changed() {
    onChange(view());
  }

  return {
    view,
    // Names the previews a reload would fetch now. A year change inside the search's pause and
    // the search settling right after give the same key, so they need one reload between them.
    reloadKey: () => JSON.stringify([salvadoran.reloadKey(), unitedStates.reloadKey()]),
    // Forgets everything, for a change of account. Whatever is in flight lands nowhere.
    reset() {
      lock.clear();
      salvadoran.reset();
      unitedStates.reset();
      changed();
    },
    in: (context: AnnualRunContext) => ({
      salvadoran: salvadoran.in(context),
      unitedStates: unitedStates.in(context)
    })
  };
}

export function useAnnualRuns(context: AnnualRunContext) {
  const [view, setView] = useState<AnnualView | null>(null);
  const [runs] = useState(() => createAnnualRuns(setView));
  useEffect(() => () => runs.reset(), [runs]);
  return { ...runs, ...runs.in(context), view: view ?? runs.view() };
}

// The Worker refuses a send before any e-mail leaves, and names the refusal. Its general failure,
// an answer that is not its own and no answer at all can each come after one left.
function mayHaveSent(error: unknown): boolean {
  if (error instanceof StaleAccountStateError) return false;
  if (!isApiError(error)) return true;
  return error.status >= 500 && [undefined, "internal_error"].includes(error.details.error as string | undefined);
}

interface Claim {
  lane: string;
}

function createLock() {
  let holder: Claim | null = null;
  return {
    claim(lane: string): Claim | null {
      if (holder) return null;
      holder = { lane };
      return holder;
    },
    holds: (claim: Claim) => holder === claim,
    heldBy: (lane: string) => holder?.lane === lane,
    release(claim: Claim) {
      if (holder === claim) holder = null;
    },
    clear() {
      holder = null;
    }
  };
}

function createLaneRun<Donor extends { donorName: string }, Preview extends AnnualPreview<Donor>>(
  lane: AnnualLane<Donor>,
  lock: ReturnType<typeof createLock>,
  changed: () => void
) {
  const thisYear = () => String(elSalvadorDateParts(new Date().toISOString()).year);
  const firstBatch = (year: string) => ({ year, cursor: null as string | null, started: false, hasMore: false });

  // `position` is where the preview on screen stands and `batch` where the batches do. Each is
  // replaced, never changed, so an answer is stale once the object it was asked from is gone.
  let position = { year: thisYear(), search: "", cursor: null as string | null };
  let batch = firstBatch(position.year);
  let preview: Preview | null = null;
  let search = "";
  let settledSearch = "";
  let searchRevision = 0;
  let settledRevision = 0;
  let settling: ReturnType<typeof setTimeout> | undefined;

  function replacePreview(year: string, nextSearch: string) {
    position = { year, search: nextSearch, cursor: null };
    preview = null;
  }

  // Asks again from the first page and leaves the current rows on screen meanwhile.
  function startOver() {
    position = { ...position, cursor: null };
    return position;
  }

  function land(asked: typeof position, page: Preview, append: boolean) {
    if (position !== asked) return;
    // Two loads can be asked from one position. After the first one lands, the other still may
    // unless the cursor moved.
    if (page.nextCursor !== asked.cursor) position = { ...asked, cursor: page.nextCursor };
    preview = append && preview?.year === page.year ? { ...page, donors: [...preview.donors, ...page.donors] } : page;
    changed();
  }

  function settleSearch() {
    settledSearch = search.trim();
    settledRevision = searchRevision;
    changed();
  }

  return {
    view: (): AnnualRunView<Preview> => ({
      year: position.year,
      search,
      preview,
      bulkTraversalStarted: batch.started,
      bulkHasMore: batch.hasMore
    }),
    settled: () => [position.year, settledSearch, settledRevision],
    reloadKey: () => [position.year, settledSearch, searchRevision],
    reset() {
      clearTimeout(settling);
      searchRevision += 1;
      settledRevision = searchRevision;
      search = "";
      settledSearch = "";
      replacePreview(thisYear(), "");
      batch = firstBatch(position.year);
    },

    in({ request, runAction, confirm, notify, notifyFailure }: AnnualRunContext): AnnualRun<Donor> {
      function load(asked: typeof position): Promise<Preview> {
        const query = asked.search ? `&q=${encodeURIComponent(asked.search)}` : "";
        // The cursor is a donor key, usually an e-mail, so it rides a header instead of the URL.
        const headers = asked.cursor ? { [PREVIEW_CURSOR_HEADER]: encodePreviewCursor(asked.cursor) } : undefined;
        return request<Preview>(`${lane.path}?year=${asked.year}${query}`, { headers });
      }

      async function send(
        year: string,
        body: { after?: string; donor?: string },
        unconfirmed: string | undefined
      ): Promise<AnnualSendResult> {
        try {
          return await request<AnnualSendResult>(`${lane.path}/send?year=${year}`, { method: "POST", body });
        } catch (error) {
          throw unconfirmed && mayHaveSent(error) ? new Error(unconfirmed) : error;
        }
      }

      // The claim is taken before the question and held until `work` ends, including the reload
      // after a send. That is what stops a second click from e-mailing a donor twice.
      async function whileClaimed(
        name: string,
        question: string | null,
        isCurrent: () => boolean,
        work: (commit: (operation: () => void) => boolean) => Promise<void>
      ) {
        const claim = lock.claim(lane.busyName);
        if (!claim) return;
        try {
          if (question !== null && !confirm(question)) return;
          await runAction(`${lane.busyName}-${name}`, (control) => work(control.commit), () => isCurrent() && lock.holds(claim));
        } finally {
          lock.release(claim);
        }
      }

      return {
        changeYear(year) {
          replacePreview(year, position.search);
          batch = firstBatch(year);
          changed();
        },

        changeSearch(value) {
          search = value;
          searchRevision += 1;
          replacePreview(position.year, value.trim());
          clearTimeout(settling);
          settling = setTimeout(settleSearch, SEARCH_SETTLES_AFTER_MS);
          changed();
        },

        async loadMore() {
          const asked = position;
          if (!preview?.hasMore || !asked.cursor) return;
          await whileClaimed("preview-more", null, () => position === asked, async (commit) => {
            const page = await load(asked);
            commit(() => land(asked, page, true));
          });
        },

        async sendBatch() {
          const asked = batch;
          if (asked.started && (!asked.hasMore || !asked.cursor)) {
            notifyFailure(lane.batchesOver);
            return;
          }
          await whileClaimed("send", lane.batchQuestion, () => batch === asked, async (commit) => {
            const result = await send(asked.year, asked.cursor ? { after: asked.cursor } : {}, lane.batchUnconfirmed);
            commit(() => {
              batch = { year: asked.year, cursor: result.nextCursor, started: true, hasMore: result.hasMore };
              changed();
              const show = result.failed + result.review + (result.held ?? 0) > 0 ? notifyFailure : notify;
              show(lane.batchSent(result));
            });
          });
        },

        async sendDonor(donor) {
          let asked = position;
          if (!preview) return;
          const refusal = lane.refusal(donor);
          if (refusal !== null) {
            if (refusal) notifyFailure(refusal);
            return;
          }
          if (asked.year !== String(preview.year)) return;
          const key = lane.donorKey(donor);
          const question = lane.donorQuestion(preview.year, donor.donorName);
          await whileClaimed(`send-${key}`, question, () => position === asked, async (commit) => {
            const result = await send(asked.year, { donor: key }, lane.donorUnconfirmed?.(asked.year, donor.donorName));
            const sent = commit(() => {
              const show = result.sent > 0 ? notify : notifyFailure;
              show(lane.donorSent(result, donor.donorName));
              asked = startOver();
            });
            if (!sent) return;
            const page = await load(asked);
            commit(() => land(asked, page, false));
          });
        },

        restartBatches() {
          batch = firstBatch(position.year);
          changed();
          notify(lane.batchesRestarted);
        },

        reload() {
          if (position.search !== settledSearch || (preview && lock.heldBy(lane.busyName))) {
            return Promise.resolve(() => null);
          }
          const asked = preview ? startOver() : position;
          return load(asked).then(
            (page) => () => {
              land(asked, page, false);
              return null;
            },
            (reason: unknown) => () => (position === asked ? { reason } : null)
          );
        }
      };
    }
  };
}
