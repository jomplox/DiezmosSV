import { isValidEmail } from "./email";
import { cdeInvalidationDeadline, isWithinDeadline } from "./legalWindows";

// Which of an operator's actions a CDE allows now, or the first reason it does not. The Worker
// answers with that reason and the panel disables the button by it. This is only the early
// answer: the claims in the database decide, and they also see what is not on the CDE, such as
// an active correction.
//
// Each function's order is the order the operator sees, and it differs by action.

export type ResendRefusal =
  | "document_finalization_pending"
  | "fiscal_outcome_pending_reconciliation"
  | "document_without_seal"
  | "missing_email";
export type RetryRefusal =
  | "fiscal_outcome_pending_reconciliation"
  | "document_correction_required"
  | "document_not_retryable";
export type InvalidateRefusal =
  | "fiscal_outcome_pending_reconciliation"
  | "document_not_accepted"
  | "document_finalization_pending"
  | "outside_legal_window";

export interface DocumentActionFacts {
  status: string;
  transmission_deferred_at?: string | null;
  fiscal_operation_claim_id?: string | null;
  post_accept_finalized_at?: string | null;
  sello_recibido: string | null;
  accepted_at: string | null;
  donor_email: string | null;
}

/**
 * MH was not available, so the scheduled job owns the transmission. The mark stays as history
 * once the CDE moves on, so it only counts while SIGNED.
 */
export function isTransmissionDeferred(document: Pick<DocumentActionFacts, "status" | "transmission_deferred_at">): boolean {
  return document.status === "SIGNED" && Boolean(document.transmission_deferred_at);
}

/** What may be resent: the receipt, final or "en trámite", or the notice of an INVALIDATED CDE. */
export function resendRefusal(document: DocumentActionFacts): ResendRefusal | null {
  if (document.status === "ACCEPTED" && !document.post_accept_finalized_at) return "document_finalization_pending";
  if (document.fiscal_operation_claim_id) return "fiscal_outcome_pending_reconciliation";
  // The final receipt says it has MH's seal. Once MH accepts the CDE it goes out by itself, and
  // an earlier one with no known result would hold it back.
  if (!isTransmissionDeferred(document) && !["ACCEPTED", "INVALIDATED"].includes(document.status)) return "document_without_seal";
  if (!isValidEmail(document.donor_email?.trim() ?? "")) return "missing_email";
  return null;
}

export function retryRefusal(document: DocumentActionFacts): RetryRefusal | null {
  if (document.fiscal_operation_claim_id) return "fiscal_outcome_pending_reconciliation";
  if (document.status === "REJECTED") return "document_correction_required";
  // Only the scheduled job sends a deferred CDE.
  if (isTransmissionDeferred(document) || !["SIGNED", "FAILED", "CONTINGENCY_PENDING"].includes(document.status)) {
    return "document_not_retryable";
  }
  return null;
}

export function invalidateRefusal(document: DocumentActionFacts, now: Date = new Date()): InvalidateRefusal | null {
  if (document.fiscal_operation_claim_id) return "fiscal_outcome_pending_reconciliation";
  if (document.status !== "ACCEPTED" || !document.sello_recibido || !document.accepted_at) return "document_not_accepted";
  if (!document.post_accept_finalized_at) return "document_finalization_pending";
  if (!isWithinDeadline(cdeInvalidationDeadline(document.accepted_at), now)) return "outside_legal_window";
  return null;
}
