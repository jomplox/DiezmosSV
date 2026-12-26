import type { Repository } from "../storage/repository";
import type { DteDocumentRecord, Env } from "../types";
import { ALERT_EMAIL_SETTING_KEY, normalizeAlertRecipients, sendOperationalAlert } from "./alerts";
import type { EmailDispatchError } from "./email";
import { logWorkerError } from "./observability";
import { deliverReceipt } from "./receiptDelivery";

// The notice that a CDE was invalidated. The issuer owes it to the donor, so it is saved as a
// pending delivery together with the invalidation. The request that invalidated the CDE tries
// first; the scheduled job takes what never started or provably was not sent.
//
// A notice the Worker stops trying waits for a person. Its closed delivery is the lasting sign:
// Fallos and the CDE's page show it until a notice is on record as sent. Where an address is set
// for alerts, the scheduled job also sees to it that one alert goes out.

const RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;

type Claim = { id: string; idempotencyKey: string; claimToken: string };
type Actor = { actorType: "USER"; actorId: string } | { actorType: "SYSTEM" };

/**
 * The first attempt, for the operator who invalidated the CDE. It never throws: MH already
 * accepted the invalidation, and nothing about its notice may make that look like a failure.
 */
export async function sendInvalidationNotice(
  env: Env,
  repo: Repository,
  { documentId, claim, actorId }: { documentId: string; claim: Claim | null; actorId: string }
): Promise<{ emailSent: boolean; emailError?: string }> {
  const actor = { actorType: "USER", actorId } as const;
  try {
    const document = await repo.getDteDocument(documentId);
    if (document && !document.donor_email) {
      return { emailSent: false };
    }
    if (document?.donor_email && claim) {
      const failure = await attempt(env, repo, document, document.donor_email, claim, actor);
      if (!failure) {
        return { emailSent: true };
      }
      if (failure.retrySafe) {
        await auditFailure(env, repo, document, actor, failure.outcomeClass, failure.code);
        return {
          emailSent: false,
          emailError: "el aviso al donante no salió. El sistema lo reintentará durante 24 horas; no lo envíe por su cuenta."
        };
      }
      await leaveToPerson(env, repo, document, actor, claim.id, failure.outcomeClass, failure.code);
      return { emailSent: false, emailError: `${PERSON_NEEDED[failure.outcomeClass]}.` };
    }
  } catch (error) {
    logWorkerError(env, "invalidation_notice_failed", error);
  }
  return { emailSent: false, emailError: "no se pudo confirmar el aviso al donante. El sistema lo revisará; no lo envíe por su cuenta." };
}

/** The scheduled job's part: settles what earlier attempts left owed, a few notices per run. */
export async function retryInvalidationNotices(env: Env, repo: Repository): Promise<void> {
  const alerts = Boolean(normalizeAlertRecipients(await repo.getSetting(ALERT_EMAIL_SETTING_KEY)));
  for (const owed of await repo.listOwedInvalidationNotices({ alerts })) {
    try {
      await settle(env, repo, owed);
    } catch (error) {
      logWorkerError(env, "invalidation_notice_retry_failed", error);
    }
  }
}

async function settle(
  env: Env,
  repo: Repository,
  owed: Awaited<ReturnType<Repository["listOwedInvalidationNotices"]>>[number]
): Promise<void> {
  const document = await repo.getDteDocument(owed.document_id);
  if (!document) {
    return;
  }
  const actor = { actorType: "SYSTEM" } as const;
  if (owed.status === "FAILED" && !owed.retry_safe) {
    // Closed already, and nobody was told. An alert that ended unconfirmed is never sent again
    // under its own incident, so the next one gets another.
    const incidentId = owed.unconfirmed_alerts ? `${owed.id}:${owed.unconfirmed_alerts + 1}` : owed.id;
    await alertPerson(env, repo, document, incidentId, owed.outcome_class ?? "UNKNOWN");
    return;
  }
  type Unfinished = { id: string; claimToken: string };
  const close = (claim: Unfinished, outcomeClass: "UNKNOWN" | "NOT_SENT", failureCode: string, retrySafe: boolean) =>
    repo.finalizeEmailDeliveryClaim(claim.id, claim.claimToken, {
      status: "FAILED",
      providerResponse: { code: failureCode },
      emailType: "dteInvalidation",
      documentStatusAtSend: document.status,
      outcomeClass,
      failureCode,
      retrySafe
    });
  const giveUp = async (claim: Unfinished, outcomeClass: "UNKNOWN" | "NOT_SENT", failureCode: string) => {
    await close(claim, outcomeClass, failureCode, false);
    await leaveToPerson(env, repo, document, actor, claim.id, outcomeClass, failureCode);
  };

  const pending = owed.status === "PENDING" ? { id: owed.id, claimToken: owed.claim_token } : null;
  if (pending && owed.provider_dispatch_started_at) {
    // It was handed to the provider and nobody recorded the answer. It may have arrived.
    if (owed.already_sent) {
      // The donor was told, so nobody needs to act.
      await close(pending, "UNKNOWN", "EMAIL_RESULT_NOT_RECORDED", false);
    } else {
      await giveUp(pending, "UNKNOWN", "EMAIL_RESULT_NOT_RECORDED");
    }
    return;
  }
  // An operator's resend that stopped before the provider, and that this job may not send.
  // Left pending it would refuse every later resend.
  const release = async () => {
    if (pending) await close(pending, "NOT_SENT", "EMAIL_PRE_DISPATCH_FAILED", true);
  };
  if (owed.already_sent || !document.donor_email) {
    await release();
    return;
  }
  const claim = await repo.claimEmailDelivery({
    documentId: document.id,
    toEmail: document.donor_email,
    emailType: "dteInvalidation",
    documentStatusAtSend: document.status
  });
  if (!claim) {
    await release();
    return;
  }
  if (Date.parse(owed.created_at) < Date.now() - RETRY_WINDOW_MS) {
    await giveUp(claim, "NOT_SENT", "EMAIL_RETRY_WINDOW_CLOSED");
    return;
  }
  const failure = await attempt(env, repo, document, document.donor_email, claim, actor);
  if (failure && !failure.retrySafe) {
    await leaveToPerson(env, repo, document, actor, claim.id, failure.outcomeClass, failure.code);
  }
}

/** Sends the notice under a claim already won. Returns why it was not sent, or null. */
async function attempt(
  env: Env,
  repo: Repository,
  document: DteDocumentRecord,
  toEmail: string,
  claim: Claim,
  actor: Actor
): Promise<EmailDispatchError | null> {
  const delivery = await deliverReceipt(env, repo, { document, toEmail, claim, notice: "dteInvalidation" });
  if (delivery.outcome === "failed") {
    return delivery.failure;
  }
  if (delivery.outcome === "sent") {
    try {
      await repo.createAudit({
        ...actor,
        action: "EMAIL_INVALIDATION_SENT",
        entityType: "dte_document",
        entityId: document.id,
        summary: "Aviso de invalidación enviado al correo registrado.",
        metadata: delivery.evidence
      });
    } catch (error) {
      // The SENT delivery is the evidence. A lost audit does not make the notice a failure.
      logWorkerError(env, "invalidation_notice_audit_failed", error);
    }
  }
  return null;
}

const PERSON_NEEDED = {
  UNKNOWN: "no se pudo confirmar si el aviso llegó al donante. Revise la entrega con el proveedor de correo antes de enviarlo otra vez",
  NOT_DELIVERED: "el aviso no pudo entregarse a ese correo. Avise al donante por otro medio",
  NOT_SENT: "el aviso al donante no pudo enviarse en 24 horas y el sistema dejó de intentarlo. Envíelo una sola vez con Reenviar aviso"
};

/** For a delivery just closed. If this stops halfway, the scheduled job sends the alert. */
async function leaveToPerson(
  env: Env,
  repo: Repository,
  document: DteDocumentRecord,
  actor: Actor,
  deliveryId: string,
  outcomeClass: keyof typeof PERSON_NEEDED,
  failureCode: string
): Promise<void> {
  await auditFailure(env, repo, document, actor, outcomeClass, failureCode);
  await alertPerson(env, repo, document, deliveryId, outcomeClass);
}

async function alertPerson(
  env: Env,
  repo: Repository,
  document: DteDocumentRecord,
  incidentId: string,
  outcomeClass: keyof typeof PERSON_NEEDED
): Promise<void> {
  await sendOperationalAlert(env, repo, {
    kind: "EMAIL_FAILED",
    title: "Aviso de invalidación pendiente de revisión",
    detail: `La invalidación del CDE ${document.numero_control} fue aceptada, pero ${PERSON_NEEDED[outcomeClass]}.`,
    entityType: "dte_document",
    entityId: document.id,
    incidentId
  });
}

async function auditFailure(
  env: Env,
  repo: Repository,
  document: DteDocumentRecord,
  actor: Actor,
  outcomeClass: string,
  failureCode: string
): Promise<void> {
  try {
    await repo.createAudit({
      ...actor,
      action: "EMAIL_INVALIDATION_FAILED",
      entityType: "dte_document",
      entityId: document.id,
      summary: "No se pudo enviar el aviso de invalidación.",
      metadata: { outcomeClass, failureCode }
    });
  } catch (error) {
    logWorkerError(env, "invalidation_notice_audit_failed", error);
  }
}
