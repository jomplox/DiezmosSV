import type { Repository } from "../storage/repository";
import type { DteDocumentRecord, Env } from "../types";
import { loadEmailBranding } from "./branding";
import {
  classifyEmailDispatchError,
  emailDeliveryAuditEvidence,
  EmailService,
  receiptEmailType,
  type EmailDeliveryResult,
  type EmailDispatchError
} from "./email";
import { EMAIL_TEMPLATES_SETTING_KEY, parseEmailTemplates } from "./emailTemplates";
import { campaignEmailTemplates } from "./giftPurpose";

export type ReceiptDelivery =
  | { outcome: "sent"; evidence: ReturnType<typeof emailDeliveryAuditEvidence> }
  | { outcome: "failed"; failure: EmailDispatchError }
  // The receipt no longer fits the CDE, which now has `status`. Nothing was sent, and the claim is gone.
  | { outcome: "superseded"; status: string | undefined };

/**
 * Sends a CDE's receipt under a delivery claim the caller has won, and settles that claim.
 * `notice` sends that notice about the CDE in place of its receipt.
 *
 * `beforeDispatch` is the caller's last word before the provider. What it throws reaches the
 * caller as thrown and leaves the claim pending and unmarked, so a later run can take it over.
 *
 * A database failure while settling is thrown too. After the provider accepted the e-mail that
 * leaves the claim pending and marked, which no run takes over: the e-mail is not sent twice.
 */
export async function deliverReceipt(
  env: Env,
  repo: Repository,
  { document, toEmail, claim, notice, beforeDispatch }: {
    document: DteDocumentRecord;
    toEmail: string;
    claim: { id: string; claimToken: string; idempotencyKey: string };
    notice?: "dteInvalidation";
    beforeDispatch?: () => Promise<void>;
  }
): Promise<ReceiptDelivery> {
  const emailType = notice ?? receiptEmailType(document);
  let stage: "preparing" | "checking" | "superseded" | "dispatched" = "preparing";
  let currentStatus: string | undefined;
  let response: EmailDeliveryResult;
  try {
    let templates = parseEmailTemplates(await repo.getSetting(EMAIL_TEMPLATES_SETTING_KEY));
    if (!notice) {
      const intent = await repo.getCompletedIntentForDocument(document.id);
      templates = campaignEmailTemplates(env, intent?.gift_purpose, templates);
    }
    const branding = await loadEmailBranding(repo, env);
    const email = new EmailService(env, templates, branding);
    response = await email[notice ? "sendInvalidationNotice" : "sendReceipt"](
      document,
      toEmail,
      claim.idempotencyKey,
      async () => {
        // The caller's check goes ahead of the mark: a marked claim is never taken over.
        stage = "checking";
        await beforeDispatch?.();
        stage = "preparing";
        if (!(await repo.markEmailDeliveryDispatchStarted(claim.id, claim.claimToken))) {
          throw new Error("La reserva de correo perdió propiedad antes del envío");
        }
        // The scheduled job may have finished the CDE while this e-mail was being prepared;
        // "en trámite" must not reach the donor after the final receipt. Nor may the receipt of
        // a finished CDE, which only a resend sends, once it is invalidated or MH is being asked.
        const finished = Boolean(document.post_accept_finalized_at);
        if (!notice && (emailType === "dteReceiptTransitorio" || finished)) {
          const current = await repo.getDteDocument(document.id);
          if (
            !current ||
            receiptEmailType(current) !== emailType ||
            (finished && (current.status !== "ACCEPTED" || current.fiscal_operation_claim_id))
          ) {
            stage = "superseded";
            currentStatus = current?.status;
            throw new Error("El comprobante ya no corresponde al estado del CDE");
          }
        }
        stage = "dispatched";
      }
    );
  } catch (error) {
    // TypeScript does not see the callback's assignments.
    const reached = stage as "preparing" | "checking" | "superseded" | "dispatched";
    if (reached === "checking") {
      throw error;
    }
    if (reached === "superseded") {
      await repo.discardUnsentEmailDelivery(claim.id, claim.claimToken);
      return { outcome: "superseded", status: currentStatus };
    }
    const failure = classifyEmailDispatchError(error, reached === "dispatched");
    await repo.finalizeEmailDeliveryClaim(claim.id, claim.claimToken, {
      status: "FAILED",
      providerResponse: failure.providerResponse,
      emailType,
      documentStatusAtSend: document.status,
      outcomeClass: failure.outcomeClass,
      failureCode: failure.code,
      retrySafe: failure.retrySafe
    });
    return { outcome: "failed", failure };
  }

  // Outside the try: once the provider accepted the e-mail, nothing may record it as failed.
  await repo.finalizeEmailDeliveryClaim(claim.id, claim.claimToken, { status: "SENT", ...response });
  return { outcome: "sent", evidence: emailDeliveryAuditEvidence(response) };
}
