import { useEffect, useRef, useState } from "react";
import { StaleAccountStateError } from "./accountState";
import { type AdminRequest, isSessionExpired } from "./adminRequest";
import type { Branding } from "./branding";
import {
  createStripeSettingsRequestGate,
  reconcileEmailTemplateDraft,
  reconcileStripeOrganizationDraft,
  resolveStripeOrganizationHydration,
  STRIPE_ORGANIZATION_PENDING_WRITE_TTL_MS,
  type StripeOrganizationConfiguration,
  stripeOrganizationDirtyPatch,
  type StripeOrganizationPendingWrite,
  stripeOrganizationPendingWrite
} from "./credentialSettings";
import { cloneEmailTemplates, type CredentialFormInput, CredentialsPanel, scopedEmailTemplates } from "./credentialsPanel";
import { environmentLabel } from "./displayText";
import { createLoadOrder } from "./loadOrder";
import type {
  AlertEmailState,
  CredentialStatus,
  EmailSenderState,
  EmailTemplateScope,
  EmailTemplateSettings,
  EmailTemplateValue,
  EmissionEnvironmentState,
  StripeAcknowledgmentReconciliationItem,
  StripeSettingsState,
  WompiNotificationSettings
} from "./types";

interface CredentialsSectionProps {
  // The section stays mounted while the owner is signed in, so what they typed survives a
  // visit to another section. It loads and shows only while active. Signing out unmounts
  // it, which is what clears it for the next account.
  active: boolean;
  request: AdminRequest;
  // Both also show outside this section, so App keeps them and hears about each change.
  emissionEnvironment: EmissionEnvironmentState | null;
  branding: Branding;
  onEmissionEnvironment: (state: EmissionEnvironmentState) => void;
  onBranding: (branding: Branding) => void;
  onNotice: (message: string) => void;
  onFailureNotice: (message: string) => void;
  onError: (error: unknown) => void;
}

// What can be saved at the same time. One save holds its own buttons and no others.
type SettingsAction =
  | "credentials"
  | "credential-writer"
  | "stripe-settings"
  | "emission-environment"
  | "email-templates"
  | "email-sender"
  | "wompi-notifications"
  | "alert-email";

const NO_WOMPI_NOTIFICATIONS: WompiNotificationSettings = {
  emailsNotificacion: "",
  telefonosNotificacion: "",
  notificarTransaccionCliente: false
};

interface StripeSettingsRefresh {
  settings: StripeSettingsState;
  baseline: StripeOrganizationConfiguration | null;
  commit: (operation: () => void) => boolean;
}

export function CredentialsSection({
  active,
  request,
  emissionEnvironment,
  branding,
  onEmissionEnvironment,
  onBranding,
  onNotice,
  onFailureNotice,
  onError
}: CredentialsSectionProps) {
  const [busyActions, setBusyActions] = useState<ReadonlySet<SettingsAction>>(() => new Set());
  const [credentials, setCredentials] = useState<CredentialStatus | null>(null);
  const [stripeSettings, setStripeSettings] = useState<StripeSettingsState | null>(null);
  const [stripeRotationStatusStale, setStripeRotationStatusStale] = useState(false);
  const [stripeAcknowledgmentReconciliation, setStripeAcknowledgmentReconciliation] =
    useState<StripeAcknowledgmentReconciliationItem[]>([]);
  const [emailTemplates, setEmailTemplates] = useState<EmailTemplateSettings | null>(null);
  const [emailTemplateDraft, setEmailTemplateDraft] = useState<Record<string, EmailTemplateValue>>({});
  const [emailSender, setEmailSender] = useState<EmailSenderState | null>(null);
  const [emailSenderDraft, setEmailSenderDraft] = useState("");
  const [emailReplyToDraft, setEmailReplyToDraft] = useState("");
  const [wompiNotifications, setWompiNotifications] = useState<WompiNotificationSettings | null>(null);
  const [wompiNotificationsDraft, setWompiNotificationsDraft] = useState(NO_WOMPI_NOTIFICATIONS);
  const [alertEmail, setAlertEmail] = useState<string | null>(null);
  const [alertEmailDraft, setAlertEmailDraft] = useState("");
  const [credentialInput, setCredentialInput] = useState<CredentialFormInput>(emptyCredentialInput("test"));
  const [loadFailed, setLoadFailed] = useState(false);
  const loadOrder = useRef(createLoadOrder());
  // Guardar la organización de Stripe publica una versión nueva del Worker, así que
  // durante la ventana de propagación un GET /api/settings/stripe puede atenderlo un
  // isolate con el env anterior. Este registro guarda lo último que este cliente escribió
  // con éxito, con su hora, para que ninguna rehidratación revierta el campo recién
  // guardado mientras dura esa ventana.
  const stripeOrganizationPendingWriteRef = useRef<StripeOrganizationPendingWrite | null>(null);
  const stripeOrganizationPendingExpiryTimerRef = useRef<number | null>(null);
  const stripeOrganizationBaselineRef = useRef<StripeOrganizationConfiguration | null>(null);
  const stripeOrganizationLatestServerRef = useRef<StripeOrganizationConfiguration | null>(null);
  const stripeSettingsRequestsRef = useRef(createStripeSettingsRequestGate());

  useEffect(() => () => {
    stripeSettingsRequestsRef.current.invalidate();
    if (stripeOrganizationPendingExpiryTimerRef.current !== null) {
      window.clearTimeout(stripeOrganizationPendingExpiryTimerRef.current);
      stripeOrganizationPendingExpiryTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    const allowed = emissionEnvironment?.allowedEnvironments[0];
    if (!allowed) return;
    const credentialEnvironment = allowed === "01" ? "production" : "test";
    setCredentialInput((current) =>
      current.environment === credentialEnvironment ? current : {
        ...emptyCredentialInput(credentialEnvironment),
        ...preservedStripeOrganizationInput(current)
      }
    );
  }, [emissionEnvironment]);

  async function fetchStripeSettings(): Promise<StripeSettingsRefresh> {
    const stripeSettingsRequest = stripeSettingsRequestsRef.current.start();
    const baseline = stripeOrganizationBaselineRef.current;
    const result = await request.json<{ stripe: StripeSettingsState }>("/api/settings/stripe");
    return {
      settings: result.stripe,
      baseline,
      commit: stripeSettingsRequest.commit
    };
  }

  async function load() {
    const { land, fills, predatesSave, reportsFailure } = loadOrder.current.start();
    setLoadFailed(false);
    try {
      const [credentialResult, stripeRefresh, acknowledgmentResult, environmentResult, emailTemplateResult, emailSenderResult, wompiNotificationResult, alertEmailResult] = await Promise.all([
        request.json<{ credentials: CredentialStatus }>("/api/credentials"),
        fetchStripeSettings(),
        request.json<{ acknowledgments: StripeAcknowledgmentReconciliationItem[] }>("/api/settings/stripe/acknowledgments"),
        request.json<{ emissionEnvironment: EmissionEnvironmentState }>("/api/settings/emission-environment"),
        request.json<{ emailTemplates: EmailTemplateSettings }>("/api/settings/email-templates"),
        request.json<{ emailSender: EmailSenderState }>("/api/settings/email-sender"),
        request.json<{ wompiNotifications: WompiNotificationSettings }>("/api/settings/wompi-notifications"),
        request.json<AlertEmailState>("/api/settings/alert-email")
      ]);
      if (!land()) return;
      setCredentials(credentialResult.credentials);
      // The Stripe gate is stricter: it takes only the newest answer, because an edit is
      // compared with the organization that was on screen when that answer was asked for.
      if (applyStripeSettingsRefresh(stripeRefresh)) {
        setStripeRotationStatusStale(false);
      }
      setStripeAcknowledgmentReconciliation(acknowledgmentResult.acknowledgments);
      onEmissionEnvironment(environmentResult.emissionEnvironment);
      setEmailTemplates((current) => ({
        ...emailTemplateResult.emailTemplates,
        templates: Object.fromEntries(
          Object.entries(emailTemplateResult.emailTemplates.templates).map(([type, loaded]) => [
            type,
            predatesSave(`${type}.subject`) ? current?.templates[type] ?? loaded : loaded
          ])
        )
      }));
      setEmailTemplateDraft((current) => Object.fromEntries(
        Object.entries(emailTemplateResult.emailTemplates.templates).map(([type, saved]) => [
          type,
          {
            subject: fills(`${type}.subject`) ? saved.subject : current[type].subject,
            body: fills(`${type}.body`) ? saved.body : current[type].body
          }
        ])
      ));
      showEmailSender(emailSenderResult.emailSender, (field) => !predatesSave(field), fills);
      const savedWompi = wompiNotificationResult.wompiNotifications;
      if (!predatesSave("emailsNotificacion")) setWompiNotifications(savedWompi);
      setWompiNotificationsDraft((current) => ({
        emailsNotificacion: fills("emailsNotificacion") ? savedWompi.emailsNotificacion : current.emailsNotificacion,
        telefonosNotificacion: fills("telefonosNotificacion") ? savedWompi.telefonosNotificacion : current.telefonosNotificacion,
        notificarTransaccionCliente: fills("notificarTransaccionCliente")
          ? savedWompi.notificarTransaccionCliente
          : current.notificarTransaccionCliente
      }));
      if (!predatesSave("alertEmail")) setAlertEmail(alertEmailResult.alertEmail);
      if (fills("alertEmail")) setAlertEmailDraft(alertEmailResult.alertEmail);
    } catch (error) {
      if (!reportsFailure()) return;
      setLoadFailed(true);
      onError(error);
    }
  }

  useEffect(() => {
    if (!active) return;
    void load();
    return () => {
      loadOrder.current.leave();
    };
  }, [active]);

  // A save goes on after the owner leaves the section, and its notice still shows. After a
  // change of account `request` rejects, so nothing below it runs for the next one.
  async function runAction(name: SettingsAction, action: () => Promise<void>) {
    setBusyActions((current) => new Set(current).add(name));
    try {
      await action();
    } catch (error) {
      onError(error);
    } finally {
      setBusyActions((current) => {
        const next = new Set(current);
        next.delete(name);
        return next;
      });
    }
  }

  async function updateCredentials() {
    await runAction("credentials", async () => {
      const result = await request.json<{ updated: string[]; deleted: string[] }>("/api/credentials", { method: "POST", body: credentialInput });
      const [credentialResult, showReread] = await Promise.all([
        request.json<{ credentials: CredentialStatus }>("/api/credentials"),
        rereadEmailSender()
      ]);
      onNotice(`Secretos actualizados: ${result.updated.length}`);
      setCredentialInput((current) => ({
        ...emptyCredentialInput(current.environment),
        ...preservedStripeOrganizationInput(current)
      }));
      setCredentials(credentialResult.credentials);
      showReread();
    });
  }

  // The change is already stored, so a refresh that fails says so instead of failing the save.
  async function refreshStripeStatus(failureNotice: string): Promise<boolean> {
    let results: [{ credentials: CredentialStatus }, StripeSettingsRefresh];
    try {
      results = await Promise.all([
        request.json<{ credentials: CredentialStatus }>("/api/credentials"),
        fetchStripeSettings()
      ]);
    } catch (error) {
      if (isSessionExpired(error) || error instanceof StaleAccountStateError) throw error;
      onFailureNotice(failureNotice);
      return false;
    }
    const [credentialResult, stripeRefresh] = results;
    setCredentials(credentialResult.credentials);
    if (applyStripeSettingsRefresh(stripeRefresh)) {
      setStripeRotationStatusStale(false);
    }
    return true;
  }

  async function updateStripeCredentials() {
    await runAction("stripe-settings", async () => {
      const organization = stripeOrganizationFromCredentialInput(credentialInput);
      const organizationBaseline = stripeOrganizationBaselineRef.current;
      if (!organizationBaseline) {
        onFailureNotice("Actualice la configuración de Stripe antes de guardar cambios.");
        return;
      }
      const organizationPatch = stripeOrganizationDirtyPatch(organization, organizationBaseline);
      const body = {
        restrictedKey: credentialInput.stripeRestrictedKey,
        publishableKey: credentialInput.stripePublishableKey,
        paymentMethodConfigurationId: credentialInput.stripePaymentMethodConfigurationId,
        billingPortalConfigurationId: credentialInput.stripeBillingPortalConfigurationId,
        ...organizationPatch
      };
      const result = await request.json<{ updated: string[] }>("/api/settings/stripe", { method: "POST", body });
      stripeSettingsRequestsRef.current.invalidate();
      const pendingWrite = stripeOrganizationPendingWrite(organizationPatch, result.updated, Date.now());
      if (pendingWrite) {
        stripeOrganizationPendingWriteRef.current = {
          values: {
            ...stripeOrganizationPendingWriteRef.current?.values,
            ...pendingWrite.values
          },
          savedAt: pendingWrite.savedAt
        };
        stripeOrganizationBaselineRef.current = {
          ...organizationBaseline,
          ...pendingWrite.values
        };
        scheduleStripeOrganizationPendingExpiry();
      }
      setCredentialInput((current) => ({
        ...current,
        ...emptyStripeWriteOnlyInput()
      }));
      onNotice(`Configuración de Stripe actualizada: ${result.updated.length}`);
      await refreshStripeStatus("Configuración de Stripe guardada, pero no se pudo actualizar el estado mostrado.");
    });
  }

  async function stageStripeWebhookSecret() {
    await runAction("stripe-settings", async () => {
      await request.json("/api/settings/stripe/webhook-secret/stage", {
        method: "POST",
        body: { webhookSecretNext: credentialInput.stripeWebhookSecretNext }
      });
      stripeSettingsRequestsRef.current.invalidate();
      setCredentialInput((current) => ({ ...current, stripeWebhookSecretNext: "" }));
      onNotice("Secreto siguiente preparado");
      if (!(await refreshStripeStatus("Secreto siguiente preparado, pero no se pudo actualizar el estado mostrado."))) {
        setStripeRotationStatusStale(true);
      }
    });
  }

  async function promoteStripeWebhookSecret() {
    await runAction("stripe-settings", async () => {
      await request.json("/api/settings/stripe/webhook-secret/promote", { method: "POST" });
      stripeSettingsRequestsRef.current.invalidate();
      setStripeRotationStatusStale(true);
      onNotice("Secreto preparado promovido");
      await refreshStripeStatus("Secreto promovido, pero el estado mostrado requiere conciliación.");
    });
  }

  async function cancelStripeWebhookSecret() {
    await runAction("stripe-settings", async () => {
      await request.json("/api/settings/stripe/webhook-secret/cancel", { method: "POST" });
      stripeSettingsRequestsRef.current.invalidate();
      setStripeRotationStatusStale(true);
      onNotice("Secreto preparado cancelado");
      await refreshStripeStatus("Secreto cancelado, pero el estado mostrado requiere conciliación.");
    });
  }

  async function reconcileStripeAcknowledgment(
    id: string,
    resolution: "CONFIRMED_SENT" | "CONFIRMED_NOT_SENT"
  ) {
    await runAction("stripe-settings", async () => {
      await request.json(`/api/settings/stripe/acknowledgments/${id}/reconcile`, {
        method: "POST",
        body: { resolution }
      });
      const result = await request.json<{
        acknowledgments: StripeAcknowledgmentReconciliationItem[];
      }>("/api/settings/stripe/acknowledgments");
      setStripeAcknowledgmentReconciliation(result.acknowledgments);
      onNotice(resolution === "CONFIRMED_SENT"
        ? "Constancia confirmada como enviada"
        : "Constancia habilitada para reintento seguro");
    });
  }

  async function updateEmissionEnvironment(environment: EmissionEnvironmentState["environment"]) {
    if (emissionEnvironment?.environment === environment && emissionEnvironment.source === "setting") {
      return;
    }
    await runAction("emission-environment", async () => {
      const result = await request.json<{ emissionEnvironment: EmissionEnvironmentState }>("/api/settings/emission-environment", {
        method: "PUT",
        body: { environment }
      });
      onEmissionEnvironment(result.emissionEnvironment);
      onNotice(`Ambiente de emisión cambiado a ${environmentLabel(environment)}`);
    });
  }

  function scheduleStripeOrganizationPendingExpiry() {
    if (stripeOrganizationPendingExpiryTimerRef.current !== null) {
      window.clearTimeout(stripeOrganizationPendingExpiryTimerRef.current);
      stripeOrganizationPendingExpiryTimerRef.current = null;
    }
    const pendingWrite = stripeOrganizationPendingWriteRef.current;
    if (!pendingWrite) return;
    const delay = Math.max(
      0,
      pendingWrite.savedAt + STRIPE_ORGANIZATION_PENDING_WRITE_TTL_MS - Date.now() + 1
    );
    stripeOrganizationPendingExpiryTimerRef.current = window.setTimeout(() => {
      stripeOrganizationPendingExpiryTimerRef.current = null;
      if (stripeOrganizationPendingWriteRef.current !== pendingWrite) {
        scheduleStripeOrganizationPendingExpiry();
        return;
      }
      const latestServerConfiguration = stripeOrganizationLatestServerRef.current;
      if (latestServerConfiguration) {
        const baseline = stripeOrganizationBaselineRef.current ?? latestServerConfiguration;
        const resolved = resolveStripeOrganizationHydration(latestServerConfiguration, pendingWrite, Date.now());
        if (resolved.pendingWrite) {
          scheduleStripeOrganizationPendingExpiry();
          return;
        }
        stripeOrganizationPendingWriteRef.current = null;
        stripeOrganizationBaselineRef.current = resolved.configuration;
        setCredentialInput((current) => {
          const currentOrganization = stripeOrganizationFromCredentialInput(current);
          const reconciled = reconcileStripeOrganizationDraft(currentOrganization, baseline, resolved.configuration);
          return { ...current, ...stripeOrganizationCredentialInput(reconciled) };
        });
      }
      void fetchStripeSettings()
        .then((refresh) => {
          applyStripeSettingsRefresh(refresh);
        })
        .catch((error) => {
          if (!(error instanceof StaleAccountStateError)) setStripeRotationStatusStale(true);
        });
    }, delay);
  }

  function applyStripeSettingsRefresh(refresh: StripeSettingsRefresh): boolean {
    return refresh.commit(() => {
      const { settings } = refresh;
      setStripeSettings(settings);
      stripeOrganizationLatestServerRef.current = settings.configuration;
      const resolved = resolveStripeOrganizationHydration(settings.configuration, stripeOrganizationPendingWriteRef.current, Date.now());
      stripeOrganizationPendingWriteRef.current = resolved.pendingWrite;
      // Before the first answer the fields start empty, so anything in them was typed.
      const baseline = refresh.baseline ?? stripeOrganizationBaselineRef.current
        ?? stripeOrganizationFromCredentialInput(emptyCredentialInput("test"));
      setCredentialInput((current) => {
        const currentOrganization = stripeOrganizationFromCredentialInput(current);
        const reconciled = reconcileStripeOrganizationDraft(currentOrganization, baseline, resolved.configuration);
        return {
          ...current,
          ...stripeOrganizationCredentialInput(reconciled)
        };
      });
      stripeOrganizationBaselineRef.current = resolved.configuration;
      scheduleStripeOrganizationPendingExpiry();
    });
  }

  function showEmailSender(
    sender: EmailSenderState,
    lands: (field: keyof EmailSenderState) => boolean,
    fills: (field: keyof EmailSenderState) => boolean
  ) {
    const older = (["senderName", "senderAddress", "replyToAddress"] as const).filter((field) => !lands(field));
    setEmailSender((current) => current
      ? { ...sender, ...Object.fromEntries(older.map((field) => [field, current[field]])) }
      : sender);
    if (fills("senderName")) setEmailSenderDraft(sender.senderName);
    if (fills("replyToAddress")) setEmailReplyToDraft(sender.replyToAddress);
  }

  // The sender falls back to the stored secrets and the organization name, so a save of either
  // asks for it again.
  async function rereadEmailSender(): Promise<() => void> {
    const { lands, fills } = loadOrder.current.reread();
    const { emailSender: sender } = await request.json<{ emailSender: EmailSenderState }>("/api/settings/email-sender");
    return () => showEmailSender(sender, lands, fills);
  }

  async function updateAlertEmail() {
    await runAction("alert-email", async () => {
      const result = await request.json<AlertEmailState>("/api/settings/alert-email", {
        method: "PUT",
        body: { alertEmail: alertEmailDraft.trim() }
      });
      loadOrder.current.saved("alertEmail");
      setAlertEmail(result.alertEmail);
      setAlertEmailDraft(result.alertEmail);
      onNotice(result.alertEmail ? "Correos de alertas actualizados" : "Alertas operativas desactivadas");
    });
  }

  async function updateEmailTemplates(scope: EmailTemplateScope) {
    await runAction("email-templates", async () => {
      // Cada botón anuncia un país y debe escribir solo ese país. El servidor fusiona el
      // grupo enviado sobre lo que tiene guardado en ese instante; completar aquí el otro
      // grupo con la copia cargada al abrir el panel revertiría lo que otro propietario
      // guardó mientras tanto.
      const baseline = cloneEmailTemplates(emailTemplates?.templates ?? {});
      const requestDraft = cloneEmailTemplates(emailTemplateDraft);
      const submittedTemplates = scopedEmailTemplates(emailTemplates, requestDraft, scope);
      const result = await request.json<{ emailTemplates: EmailTemplateSettings }>("/api/settings/email-templates", {
        method: "PUT",
        body: { scope, templates: submittedTemplates }
      });
      for (const type of Object.keys(submittedTemplates)) {
        loadOrder.current.saved(`${type}.subject`);
        loadOrder.current.saved(`${type}.body`);
      }
      setEmailTemplates(result.emailTemplates);
      setEmailTemplateDraft((current) => reconcileEmailTemplateDraft(
        current,
        requestDraft,
        result.emailTemplates.templates,
        baseline,
        Object.keys(submittedTemplates)
      ));
      onNotice(scope === "US_STRIPE"
        ? "Plantillas de EE. UU. actualizadas"
        : "Plantillas de El Salvador actualizadas");
    });
  }

  async function updateEmailSender() {
    await runAction("email-sender", async () => {
      // The address in the answer is not saved here: it is a read, as old as this request.
      const { lands } = loadOrder.current.reread();
      const result = await request.json<{ emailSender: EmailSenderState }>("/api/settings/email-sender", {
        method: "PUT",
        body: {
          senderName: emailSenderDraft,
          replyToAddress: emailReplyToDraft
        }
      });
      loadOrder.current.saved("senderName");
      loadOrder.current.saved("replyToAddress");
      showEmailSender(result.emailSender, (field) => field !== "senderAddress" || lands(field), () => true);
      onNotice("Configuración del remitente actualizada");
    });
  }

  async function updateWompiNotifications() {
    await runAction("wompi-notifications", async () => {
      const result = await request.json<{ wompiNotifications: WompiNotificationSettings }>(
        "/api/settings/wompi-notifications",
        {
          method: "PUT",
          body: wompiNotificationsDraft
        }
      );
      for (const field of Object.keys(NO_WOMPI_NOTIFICATIONS)) loadOrder.current.saved(field);
      setWompiNotifications(result.wompiNotifications);
      setWompiNotificationsDraft(result.wompiNotifications);
      onNotice("Notificaciones de Wompi actualizadas");
    });
  }

  async function bootstrapCredentialWriter(cloudflareToken: string): Promise<boolean> {
    let saved = false;
    await runAction("credential-writer", async () => {
      const result = await request.json<{ updated: string[]; credentials: CredentialStatus }>("/api/credentials/writer-token", {
        method: "POST",
        body: { token: cloudflareToken }
      });
      setCredentials(result.credentials);
      onNotice("Guardado de credenciales habilitado");
      saved = true;
    });
    return saved;
  }

  async function saveBranding(next: Branding) {
    onBranding(next);
    try {
      const showReread = await rereadEmailSender();
      showReread();
    } catch (error) {
      onError(error);
    }
  }

  if (!active) return null;
  return (
    <CredentialsPanel
      status={credentials}
      stripeSettings={stripeSettings}
      stripeRotationStatusStale={stripeRotationStatusStale}
      stripeAcknowledgmentReconciliation={stripeAcknowledgmentReconciliation}
      emissionEnvironment={emissionEnvironment}
      loadFailed={loadFailed}
      emailTemplates={emailTemplates}
      emailTemplateDraft={emailTemplateDraft}
      emailSender={emailSender}
      emailSenderDraft={emailSenderDraft}
      emailReplyToDraft={emailReplyToDraft}
      wompiNotifications={wompiNotifications}
      wompiNotificationsDraft={wompiNotificationsDraft}
      alertEmail={alertEmail}
      alertEmailDraft={alertEmailDraft}
      branding={branding}
      request={request}
      input={credentialInput}
      busy={busyActions.has("credentials")}
      emissionBusy={busyActions.has("emission-environment")}
      templateBusy={busyActions.has("email-templates")}
      emailSenderBusy={busyActions.has("email-sender")}
      wompiNotificationsBusy={busyActions.has("wompi-notifications")}
      alertEmailBusy={busyActions.has("alert-email")}
      writerBusy={busyActions.has("credential-writer")}
      stripeBusy={busyActions.has("stripe-settings")}
      onChange={setCredentialInput}
      onSubmit={updateCredentials}
      onStripeSubmit={updateStripeCredentials}
      onStripeWebhookStage={stageStripeWebhookSecret}
      onStripeWebhookPromote={promoteStripeWebhookSecret}
      onStripeWebhookCancel={cancelStripeWebhookSecret}
      onStripeAcknowledgmentReconcile={reconcileStripeAcknowledgment}
      onEmailTemplateChange={(type, patch) => {
        for (const field of Object.keys(patch) as Array<keyof EmailTemplateValue>) {
          loadOrder.current.edited(`${type}.${field}`, patch[field] === emailTemplates?.templates[type]?.[field]);
        }
        setEmailTemplateDraft((current) => ({
          ...current,
          [type]: {
            subject: current[type]?.subject ?? "",
            body: current[type]?.body ?? "",
            ...patch
          }
        }));
      }}
      onEmailTemplateSubmit={updateEmailTemplates}
      onEmailSenderChange={(value) => {
        loadOrder.current.edited("senderName", value === (emailSender?.senderName ?? ""));
        setEmailSenderDraft(value);
      }}
      onEmailReplyToChange={(value) => {
        loadOrder.current.edited("replyToAddress", value === (emailSender?.replyToAddress ?? ""));
        setEmailReplyToDraft(value);
      }}
      onEmailSenderSubmit={updateEmailSender}
      onWompiNotificationsChange={(next) => {
        for (const field of Object.keys(next) as Array<keyof WompiNotificationSettings>) {
          if (next[field] !== wompiNotificationsDraft[field]) loadOrder.current.edited(field, next[field] === (wompiNotifications ?? NO_WOMPI_NOTIFICATIONS)[field]);
        }
        setWompiNotificationsDraft(next);
      }}
      onWompiNotificationsSubmit={updateWompiNotifications}
      onEmissionEnvironmentChange={updateEmissionEnvironment}
      onAlertEmailChange={(value) => {
        loadOrder.current.edited("alertEmail", value === (alertEmail ?? ""));
        setAlertEmailDraft(value);
      }}
      onAlertEmailSubmit={updateAlertEmail}
      onBrandingSave={(next) => void saveBranding(next)}
      onBootstrapWriter={bootstrapCredentialWriter}
      onError={onError}
      onRefresh={load}
    />
  );
}

function emptyCredentialInput(environment: CredentialFormInput["environment"]): CredentialFormInput {
  return {
    environment,
    mhUser: "",
    mhPassword: "",
    certificateXml: "",
    certificateFileName: "",
    certificatePassword: "",
    emisorConfigJson: "",
    wompiSecret: "",
    emailApiKey: "",
    emailFrom: "",
    ...emptyStripeCredentialInput()
  };
}

function emptyStripeCredentialInput(): Pick<
  CredentialFormInput,
  | "stripeRestrictedKey"
  | "stripePublishableKey"
  | "stripeWebhookSecretNext"
  | "stripePaymentMethodConfigurationId"
  | "stripeBillingPortalConfigurationId"
  | "stripeLegalName"
  | "stripeEin"
  | "stripeTimeZone"
  | "stripeOrganizationPhone"
  | "stripeOrganizationWebsite"
  | "stripeOrganizationMailingAddress"
  | "stripeSignerName"
  | "stripeSignerTitle"
> {
  return {
    ...emptyStripeWriteOnlyInput(),
    ...stripeOrganizationCredentialInput()
  };
}

function emptyStripeWriteOnlyInput(): Pick<
  CredentialFormInput,
  | "stripeRestrictedKey"
  | "stripePublishableKey"
  | "stripeWebhookSecretNext"
  | "stripePaymentMethodConfigurationId"
  | "stripeBillingPortalConfigurationId"
> {
  return {
    stripeRestrictedKey: "",
    stripePublishableKey: "",
    stripeWebhookSecretNext: "",
    stripePaymentMethodConfigurationId: "",
    stripeBillingPortalConfigurationId: ""
  };
}

// Los ocho campos de la organización de Stripe se precargan del servidor. Un reinicio
// ajeno a Stripe debe conservar cualquier edición local para que el parche posterior
// pueda compararla con la última línea base aceptada del servidor.
function preservedStripeOrganizationInput(
  current: CredentialFormInput
): ReturnType<typeof stripeOrganizationCredentialInput> {
  return {
    stripeLegalName: current.stripeLegalName,
    stripeEin: current.stripeEin,
    stripeTimeZone: current.stripeTimeZone,
    stripeOrganizationPhone: current.stripeOrganizationPhone,
    stripeOrganizationWebsite: current.stripeOrganizationWebsite,
    stripeOrganizationMailingAddress: current.stripeOrganizationMailingAddress,
    stripeSignerName: current.stripeSignerName,
    stripeSignerTitle: current.stripeSignerTitle
  };
}

function stripeOrganizationFromCredentialInput(
  input: CredentialFormInput
): StripeOrganizationConfiguration {
  return {
    legalName: input.stripeLegalName,
    ein: input.stripeEin,
    timeZone: input.stripeTimeZone,
    organizationPhone: input.stripeOrganizationPhone,
    organizationWebsite: input.stripeOrganizationWebsite,
    organizationMailingAddress: input.stripeOrganizationMailingAddress,
    signerName: input.stripeSignerName,
    signerTitle: input.stripeSignerTitle
  };
}

function stripeOrganizationCredentialInput(
  configuration?: StripeSettingsState["configuration"]
): Pick<
  CredentialFormInput,
  | "stripeLegalName"
  | "stripeEin"
  | "stripeTimeZone"
  | "stripeOrganizationPhone"
  | "stripeOrganizationWebsite"
  | "stripeOrganizationMailingAddress"
  | "stripeSignerName"
  | "stripeSignerTitle"
> {
  return {
    stripeLegalName: configuration?.legalName ?? "",
    stripeEin: configuration?.ein ?? "",
    stripeTimeZone: configuration?.timeZone ?? "",
    stripeOrganizationPhone: configuration?.organizationPhone ?? "",
    stripeOrganizationWebsite: configuration?.organizationWebsite ?? "",
    stripeOrganizationMailingAddress: configuration?.organizationMailingAddress ?? "",
    stripeSignerName: configuration?.signerName ?? "",
    stripeSignerTitle: configuration?.signerTitle ?? ""
  };
}
