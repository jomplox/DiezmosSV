// Every state of a CDE that matters to an operator's three actions, and how each one ends.
// The Worker's routes, the panel and the browser are all checked against this one table, so an
// action the panel offers and the Worker refuses (or the reverse) fails one of them.
//
// The answers of an action are in the order the Worker gives them: where two apply, the row
// states the one the operator sees.

export type Answer =
  | "allowed"
  | "document_correction_required"
  | "document_finalization_pending"
  | "document_not_accepted"
  | "document_not_retryable"
  | "document_without_seal"
  | "fiscal_outcome_pending_reconciliation"
  | "missing_email"
  | "outside_legal_window";

export interface DocumentActionState {
  state: string;
  document: {
    status: string;
    sello_recibido: string | null;
    accepted_at: string | null;
    post_accept_finalized_at: string | null;
    transmission_deferred_at: string | null;
    fiscal_operation_claim_id: string | null;
    donor_email: string | null;
  };
  resend: Answer;
  retry: Answer;
  invalidate: Answer;
}

const ACCEPTED_AT = "2026-07-01T15:00:00.000Z";
/** Ten working days into August, at the end of the day in El Salvador. */
export const LAST_MOMENT = "2026-08-15T05:59:59.000Z";
export const AFTER_WINDOW = "2026-08-15T06:00:00.000Z";
export const IN_WINDOW = "2026-08-09T16:00:00.000Z";

const unsent = {
  sello_recibido: null, accepted_at: null, post_accept_finalized_at: null,
  transmission_deferred_at: null, fiscal_operation_claim_id: null, donor_email: "donor@example.org"
};
const accepted = {
  ...unsent, status: "ACCEPTED", sello_recibido: "2026FACADE0000000000000000000000000000QE", accepted_at: ACCEPTED_AT, post_accept_finalized_at: ACCEPTED_AT
};
const deferred = { transmission_deferred_at: ACCEPTED_AT };
const claimed = { fiscal_operation_claim_id: "fiscal_1" };
const finalizing = { post_accept_finalized_at: null };

const answers = (resend: Answer, retry: Answer, invalidate: Answer) => ({ resend, retry, invalidate });
const NOT_ACCEPTED = "document_not_accepted";
const NOT_RETRYABLE = "document_not_retryable";
const FINALIZING = "document_finalization_pending";
const CLAIMED = "fiscal_outcome_pending_reconciliation";
const WITHOUT_SEAL = "document_without_seal";
const EXPIRED = "outside_legal_window";
const allClaimed = answers(CLAIMED, CLAIMED, CLAIMED);

/** What each state answers while the CDE of an accepted one can still be invalidated. */
export const DOCUMENT_ACTION_STATES: DocumentActionState[] = [
  { state: "pending", document: { ...unsent, status: "PENDING" }, ...answers(WITHOUT_SEAL, NOT_RETRYABLE, NOT_ACCEPTED) },
  { state: "pending, claimed", document: { ...unsent, ...claimed, status: "PENDING" }, ...allClaimed },
  { state: "signed", document: { ...unsent, status: "SIGNED" }, ...answers(WITHOUT_SEAL, "allowed", NOT_ACCEPTED) },
  { state: "signed, claimed", document: { ...unsent, ...claimed, status: "SIGNED" }, ...allClaimed },
  { state: "deferred", document: { ...unsent, ...deferred, status: "SIGNED" }, ...answers("allowed", NOT_RETRYABLE, NOT_ACCEPTED) },
  { state: "deferred, claimed", document: { ...unsent, ...deferred, ...claimed, status: "SIGNED" }, ...allClaimed },
  { state: "transmitted", document: { ...unsent, status: "TRANSMITTED" }, ...answers(WITHOUT_SEAL, NOT_RETRYABLE, NOT_ACCEPTED) },
  { state: "in contingency", document: { ...unsent, status: "CONTINGENCY_PENDING" }, ...answers(WITHOUT_SEAL, "allowed", NOT_ACCEPTED) },
  { state: "in contingency, claimed", document: { ...unsent, ...claimed, status: "CONTINGENCY_PENDING" }, ...allClaimed },
  { state: "rejected", document: { ...unsent, status: "REJECTED" }, ...answers(WITHOUT_SEAL, "document_correction_required", NOT_ACCEPTED) },
  { state: "rejected after being deferred", document: { ...unsent, ...deferred, status: "REJECTED" }, ...answers(WITHOUT_SEAL, "document_correction_required", NOT_ACCEPTED) },
  { state: "rejected, claimed", document: { ...unsent, ...claimed, status: "REJECTED" }, ...allClaimed },
  { state: "failed", document: { ...unsent, status: "FAILED" }, ...answers(WITHOUT_SEAL, "allowed", NOT_ACCEPTED) },
  { state: "failed after being deferred", document: { ...unsent, ...deferred, status: "FAILED" }, ...answers(WITHOUT_SEAL, "allowed", NOT_ACCEPTED) },
  { state: "failed without a donor e-mail", document: { ...unsent, status: "FAILED", donor_email: null }, ...answers(WITHOUT_SEAL, "allowed", NOT_ACCEPTED) },
  { state: "failed, claimed", document: { ...unsent, ...claimed, status: "FAILED" }, ...allClaimed },
  { state: "accepted", document: accepted, ...answers("allowed", NOT_RETRYABLE, "allowed") },
  { state: "accepted after being deferred", document: { ...accepted, ...deferred }, ...answers("allowed", NOT_RETRYABLE, "allowed") },
  { state: "accepted, finalizing", document: { ...accepted, ...finalizing }, ...answers(FINALIZING, NOT_RETRYABLE, FINALIZING) },
  { state: "accepted, claimed", document: { ...accepted, ...claimed }, ...allClaimed },
  { state: "accepted without a donor e-mail", document: { ...accepted, donor_email: null }, ...answers("missing_email", NOT_RETRYABLE, "allowed") },
  { state: "accepted without a seal", document: { ...accepted, sello_recibido: null }, ...answers("allowed", NOT_RETRYABLE, NOT_ACCEPTED) },
  { state: "accepted without a date", document: { ...accepted, accepted_at: null }, ...answers("allowed", NOT_RETRYABLE, NOT_ACCEPTED) },
  { state: "invalidated", document: { ...accepted, status: "INVALIDATED" }, ...answers("allowed", NOT_RETRYABLE, NOT_ACCEPTED) },
  { state: "invalidated without a donor e-mail", document: { ...accepted, status: "INVALIDATED", donor_email: null }, ...answers("missing_email", NOT_RETRYABLE, NOT_ACCEPTED) },
  { state: "invalidated, claimed", document: { ...accepted, ...claimed, status: "INVALIDATED" }, ...allClaimed }
];

/** Pairs of facts the Worker never writes together. They show which answer comes first. */
export const UNREACHABLE_STATES: DocumentActionState[] = [
  { state: "accepted, claimed while finalizing", document: { ...accepted, ...finalizing, ...claimed }, ...answers(FINALIZING, CLAIMED, CLAIMED) },
  { state: "accepted without a seal, finalizing", document: { ...accepted, ...finalizing, sello_recibido: null }, ...answers(FINALIZING, NOT_RETRYABLE, NOT_ACCEPTED) }
];

/** What changes once the legal window has closed. */
export const EXPIRED_STATES: DocumentActionState[] = [
  { state: "accepted", document: accepted, ...answers("allowed", NOT_RETRYABLE, EXPIRED) },
  { state: "accepted, finalizing", document: { ...accepted, ...finalizing }, ...answers(FINALIZING, NOT_RETRYABLE, FINALIZING) },
  { state: "accepted, claimed", document: { ...accepted, ...claimed }, ...allClaimed },
  { state: "accepted without a seal", document: { ...accepted, sello_recibido: null }, ...answers("allowed", NOT_RETRYABLE, NOT_ACCEPTED) }
];
