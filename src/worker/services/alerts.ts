import type { Env } from "../types";
import type { Repository } from "../storage/repository";
import { brandingOrigin, loadEmailBranding } from "./branding";
import { operationalAlertHtml } from "./emailHtml";
import { classifyEmailDispatchError, EmailDispatchError, EmailService } from "./email";
import { logOperationalAlert } from "./observability";
import { isValidEmail } from "../../shared/email";

export const ALERT_EMAIL_SETTING_KEY = "alert_email";
// The mail binding takes no signal, and a send that never answers would hold every later sweep of
// the scheduled job. Above the 15 seconds that the HTTP provider gets, so that one ends by itself.
const ALERT_SEND_TIMEOUT_MS = 20_000;

export interface OperationalAlert {
  kind: string;
  title: string;
  detail: string;
  entityType: string;
  entityId: string;
  incidentId: string;
}

type AlertChannel = "email";
type AlertTargetResult = {
  channel: AlertChannel;
  executed: boolean;
  status: "SENT" | "FAILED" | "UNRESOLVED";
  notSent: boolean;
};

export function normalizeAlertRecipients(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const raw = value.trim();
  if (!raw) {
    return "";
  }
  const recipients = parseAlertRecipients(raw);
  return recipients ? recipients.join(", ") : null;
}

/**
 * True when some recipient was certainly not sent the alert, so calling again later with the same
 * incident can still send it. An alert that the provider may have is never sent again.
 */
export async function sendOperationalAlert(env: Env, repo: Repository, alert: OperationalAlert): Promise<boolean> {
  const incidentId = alert.incidentId.trim();
  if (!incidentId) {
    return false;
  }
  logOperationalAlert(env, alert.kind, alert.entityType);
  const safeAlert = sanitizeOperationalAlert(alert);
  const displayAlert = sanitizeOperationalAlertIdentity(safeAlert);

  let recipients: string[] = [];
  try {
    recipients = parseAlertRecipients(await repo.getSetting(ALERT_EMAIL_SETTING_KEY)) ?? [];
  } catch {
    await recordChannelResult(repo, safeAlert, incidentId, "email", "FAILED");
    return true;
  }

  const targets: Array<Promise<AlertTargetResult>> = [];
  if (recipients.length > 0) {
    const emailContext = (async () => {
      const branding = await loadEmailBranding(repo, env);
      return {
        html: operationalAlertHtml(displayAlert, originUrl(env), branding),
        email: new EmailService(env, undefined, branding)
      };
    })();
    // Each target awaits it, but not one whose claim already failed.
    emailContext.catch(() => undefined);
    for (const recipient of recipients) {
      targets.push(dispatchTarget(
        repo,
        safeAlert,
        incidentId,
        "email",
        `email:${recipient.toLowerCase()}`,
        async (beforeProviderDispatch) => {
          const context = await emailContext;
          await context.email.sendOperationalAlert({
            to: recipient,
            subject: safeAlert.title,
            text: safeAlert.detail,
            html: context.html
          }, beforeProviderDispatch);
        }
      ));
    }
  }

  const settled = await Promise.allSettled(targets);
  const results = settled.map<AlertTargetResult>((result) =>
    result.status === "fulfilled"
      ? result.value
      : { channel: "email", executed: false, status: "FAILED", notSent: false }
  );
  if (results.some((result) => result.executed)) {
    const status = results.every((result) => result.status === "SENT")
      ? "SENT"
      : "FAILED";
    await recordChannelResult(repo, safeAlert, incidentId, "email", status);
  }
  return results.some((result) => result.notSent);
}

async function dispatchTarget(
  repo: Repository,
  alert: OperationalAlert,
  incidentId: string,
  channel: AlertChannel,
  targetKey: string,
  dispatch: (beforeProviderDispatch: () => Promise<void>) => Promise<void>
): Promise<AlertTargetResult> {
  let claim;
  try {
    claim = await repo.claimOperationalAlertDelivery({
      kind: alert.kind,
      entityType: alert.entityType,
      entityId: alert.entityId,
      incidentId,
      channel,
      targetKey
    });
  } catch {
    return { channel, executed: false, status: "FAILED", notSent: true };
  }
  if (claim.kind === "already_sent") {
    return { channel, executed: false, status: "SENT", notSent: false };
  }
  if (claim.kind !== "claimed") {
    const notSent = claim.kind === "in_progress" && !claim.dispatchStarted;
    return { channel, executed: false, status: "UNRESOLVED", notSent };
  }

  // Tries the write twice, because a claim left PENDING after its dispatch is never sent again.
  const record = async (outcome: Parameters<Repository["finalizeOperationalAlertDelivery"]>[2]) => {
    const write = () => repo.finalizeOperationalAlertDelivery(claim.id, claim.claimToken, outcome);
    try {
      await write().catch(write);
    } catch {
      // A post-dispatch PENDING claim is intentionally fail-closed. Its durable
      // dispatch marker prevents a duplicate alert if finalization also failed.
    }
  };

  let providerDispatchStarted = false;
  try {
    await dispatchWithinLimit(dispatch, async () => {
      const marked = await repo.markOperationalAlertDispatchStarted(
        claim.id,
        claim.claimToken
      );
      if (!marked) {
        throw new Error("La reserva de alerta perdió propiedad antes del envío");
      }
      providerDispatchStarted = true;
    });
  } catch (error) {
    const failure = classifyEmailDispatchError(error, providerDispatchStarted);
    await record({
      status: "FAILED",
      outcomeClass: failure.outcomeClass,
      failureCode: failure.code,
      retrySafe: failure.retrySafe
    });
    return { channel, executed: true, status: "FAILED", notSent: failure.retrySafe };
  }
  // Outside the try: once the provider accepted the alert, nothing may record it as failed.
  await record({ status: "SENT" });
  return { channel, executed: true, status: "SENT", notSent: false };
}

// Counts from the moment the dispatch is marked, so an alert that is given up on always has an
// unknown outcome: the provider may have it, and it is not sent again.
async function dispatchWithinLimit(
  dispatch: (beforeProviderDispatch: () => Promise<void>) => Promise<void>,
  beforeProviderDispatch: () => Promise<void>
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let giveUp: () => void;
  const limit = new Promise<never>((_resolve, reject) => {
    giveUp = () => reject(new EmailDispatchError(
      "El proveedor de correo no respondió a tiempo.",
      "EMAIL_SEND_TIMEOUT",
      "UNKNOWN",
      false
    ));
  });
  try {
    await Promise.race([
      dispatch(async () => {
        await beforeProviderDispatch();
        timer = setTimeout(giveUp, ALERT_SEND_TIMEOUT_MS);
      }),
      limit
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function recordChannelResult(
  repo: Repository,
  alert: OperationalAlert,
  incidentId: string,
  channel: AlertChannel,
  status: "SENT" | "FAILED"
): Promise<void> {
  try {
    await repo.createAudit({
      action: `ALERT_${status}:${alert.kind}`,
      entityType: alert.entityType,
      entityId: alert.entityId,
      summary: status === "SENT"
        ? alert.title
        : `No se pudo entregar la alerta por ${channel}.`,
      metadata: { incidentId, channel }
    });
  } catch {
    // Alerting must never break the operation that triggered it. If D1 is also
    // unavailable there is nowhere durable to record this secondary failure.
  }
}

function sanitizeOperationalAlert(alert: OperationalAlert): OperationalAlert {
  return {
    ...alert,
    title: sanitizeAlertText(alert.title, "Alerta operativa", 180),
    detail: sanitizeAlertText(
      alert.detail,
      "Revise el panel de administración para consultar el incidente.",
      1_000
    )
  };
}

function sanitizeOperationalAlertIdentity(alert: OperationalAlert): OperationalAlert {
  return {
    ...alert,
    entityType: sanitizeAlertText(alert.entityType, "entidad", 80),
    entityId: sanitizeAlertText(alert.entityId, "identificador protegido", 180)
  };
}

function sanitizeAlertText(value: string, fallback: string, maxChars: number): string {
  const redacted = value
    .replace(/authorization\s*:\s*bearer\s+\S+/gi, "Authorization: [REDACTADO]")
    .replace(/\bbearer\s+\S+/gi, "Bearer [REDACTADO]")
    .replace(/\bhttps?:\/\/[^\s<>"']+/gi, "[URL]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[CORREO]")
    .replace(/\b(?:sk|pk|api|token)[-_][A-Za-z0-9_-]{8,}\b/gi, "[SECRETO]")
    .trim();
  return (redacted || fallback).slice(0, maxChars);
}

// Operational alerts must land inside the Access-protected admin path now that the
// public origin belongs to the donor wizard.
function originUrl(env: Env): string {
  return `${brandingOrigin(env).replace(/\/+$/, "")}/admin`;
}

function parseAlertRecipients(value: string | null | undefined): string[] | null {
  const raw = value?.trim() ?? "";
  if (!raw) {
    return [];
  }
  const parts = raw.split(",");
  const recipients = parts.map((part) => part.trim());
  if (recipients.some((recipient) => !recipient || !isValidEmail(recipient))) {
    return null;
  }
  return recipients;
}
