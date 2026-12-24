import type {
  FiscalCorrectionStatus,
  FiscalReceptorCorrection
} from "../shared/fiscalCorrection";

export interface DteDocument {
  id: string;
  wompi_event_id: string | null;
  tipo_dte: "15";
  environment: "00" | "01";
  codigo_generacion: string;
  numero_control: string;
  status: string;
  plain_json: string;
  signed_jws: string | null;
  sello_recibido: string | null;
  mh_estado: string | null;
  mh_observaciones_json: string;
  donor_email: string | null;
  donor_name: string | null;
  amount_cents: number;
  issued_at: string;
  accepted_at: string | null;
  contingency_period_id: string | null;
  // Deferred-transmission marker: deferred = SIGNED + this timestamp (kept after
  // resolution as historical evidence). The UI renders it as "En trámite".
  transmission_deferred_at: string | null;
  // Non-null means an MH-facing call has an ambiguous external outcome. Automatic
  // retry/invalidation remains blocked until deployment-operator reconciliation.
  fiscal_operation_claim_id?: string | null;
  fiscal_operation_claimed_at?: string | null;
  fiscal_operation_kind?: "TRANSMISSION" | "INVALIDATION" | null;
  fiscal_operation_event_id?: string | null;
  post_accept_finalized_at?: string | null;
  post_accept_finalization_claim_id?: string | null;
  post_accept_finalization_claimed_at?: string | null;
  post_accept_email_dispatch_started_at?: string | null;
  receipt_email_status?: "PENDING" | "SENT" | "FAILED" | null;
  receipt_email_outcome_class?: "NOT_SENT" | "NOT_DELIVERED" | "UNKNOWN" | null;
  receipt_email_failure_code?: string | null;
  receipt_email_retry_safe?: 0 | 1 | null;
  receipt_email_requires_review?: 0 | 1 | null;
  // Set while the notice of this CDE's invalidation waits for a person.
  invalidation_notice_review?: "NOT_SENT" | "NOT_DELIVERED" | "UNKNOWN" | null;
  created_at: string;
  updated_at: string;
  // Set by the document detail fetch when a completed donation intent produced this
  // CDE (donor data came from the validated /donar form, not the raw webhook).
  donorDataVerified?: boolean;
}

export interface ReceiptEmailDeliveryState {
  status: "PENDING" | "SENT" | "FAILED";
  outcomeClass: "NOT_SENT" | "NOT_DELIVERED" | "UNKNOWN" | null;
  failureCode: string | null;
  retrySafe: boolean;
  requiresReview: boolean;
  attemptNo: number;
  occurredAt: string;
}

export interface FiscalReconciliationState {
  id: string;
  status: "FAILED";
  failureCode: string | null;
  failureMessage: string | null;
}

// One row of the admin "Donaciones" ledger: a gift received through either door.
// SV rows carry their CDE; US rows carry the Stripe gift's refund state and its
// acknowledgment delivery.
export interface DonationLedgerRow {
  id: string;
  lane: "SV" | "US";
  receivedAt: string;
  amountCents: number;
  refundedAmountCents: number;
  frequency: "ONCE" | "MONTHLY";
  giftType: "DIEZMO" | "OFRENDA" | null;
  donorName: string | null;
  donorEmail: string | null;
  documentId: string | null;
  numeroControl: string | null;
  documentStatus: string | null;
  giftStatus: "PAID" | "PARTIALLY_REFUNDED" | "REFUNDED" | null;
  acknowledgmentStatus: "PENDING" | "PROCESSING" | "SENT" | "FAILED" | "REVIEW" | "SUPPRESSED" | null;
}

export interface DonationLedgerPage {
  donations: DonationLedgerRow[];
  hasMore: boolean;
  nextCursor: string | null;
  limit: number;
}

export interface DocumentListPage {
  documents: DteDocument[];
  hasMore: boolean;
  nextCursor: string | null;
  limit: number;
}

type WompiIssuanceStatus =
  | "PROCESSING"
  | "FAILED"
  | "DEAD_LETTERED"
  | "RETRY_QUEUED"
  | "DOCUMENT_CREATED"
  | "IGNORED";

export interface WompiIssuanceFailureItem {
  id: string;
  environment: "00" | "01";
  amount_cents: number;
  donor_name: string | null;
  donor_email: string | null;
  received_at: string;
  processed_at: string | null;
  issuance_status: WompiIssuanceStatus | null;
  issuance_attempt_count: number;
  issuance_error_code: string | null;
  issuance_error_message: string | null;
  issuance_last_attempt_at: string | null;
  issuance_failed_at: string | null;
  issuance_dead_lettered_at: string | null;
  reserved_numero_control: string | null;
  correction_available: boolean | null;
}

export interface FiscalCorrectionData {
  receptor: FiscalReceptorCorrection;
  targetStatus: string;
  failureReason: string;
  correctable: boolean;
  guidance: string | null;
  activeCorrection: {
    id: string;
    status: FiscalCorrectionStatus;
  } | null;
}

export interface FiscalCorrectionProtectedContext {
  amountLabel: string;
  environmentLabel: string;
  issuerLabel: string;
}

export interface User {
  id: string;
  email: string;
  name: string;
  role: "VIEWER" | "OPERATOR" | "ADMIN" | "OWNER";
  disabled_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface AuditRow {
  id: string;
  actor_type: string;
  actor_id: string | null;
  action: string;
  entity_type: string;
  entity_id: string;
  summary: string;
  metadata_json: string;
  created_at: string;
  // Actor identity resolved server-side via LEFT JOIN users ON actor_id. NULL for
  // SYSTEM rows and for USER rows whose account was later deleted.
  actor_name?: string | null;
  actor_email?: string | null;
  // Request context captured at audit time (predates migration 0013 => NULL on old rows).
  actor_ip?: string | null;
  // JSON blob: { country, city, region, timezone, asn, asOrganization, colo, httpProtocol, tlsVersion, userAgent }.
  actor_context?: string | null;
}

export interface AuditActorContext {
  country?: string;
  city?: string;
  region?: string;
  timezone?: string;
  asn?: number;
  asOrganization?: string;
  colo?: string;
  httpProtocol?: string;
  tlsVersion?: string;
  userAgent?: string;
}

export interface CredentialStatusItem {
  name: string;
  label: string;
  configured: boolean;
  displayValue?: string;
  protected?: boolean;
}

export interface CredentialStatusGroup {
  label: string;
  ready: boolean;
  items: CredentialStatusItem[];
}

export interface CredentialStatus {
  target: {
    appEnv: string;
    scriptName: string | null;
    writerConfigured: boolean;
    writerMissing: string[];
  };
  groups: Record<string, CredentialStatusGroup>;
  certificateExpiresAt: string | null;
  stripeOperational: StripeOperationalStatus;
}

export interface StripeOperationalStatus {
  appEnv: string;
  mode: "Simulado" | "Pruebas" | "Producción";
  mockMode: boolean;
  localProxyConfigured: boolean;
}

export interface StripeSettingsState {
  credentials: CredentialStatusGroup;
  operational: StripeOperationalStatus;
  configuration: {
    legalName: string;
    ein: string;
    timeZone: string;
    organizationPhone: string;
    organizationWebsite: string;
    organizationMailingAddress: string;
    signerName: string;
    signerTitle: string;
  };
  webhookHealth: {
    state: "none" | "observed";
    label?: string;
    lastReceivedAt?: string;
    eventType?: string;
    processingStatus?: "PROCESSING" | "PROCESSED" | "FAILED";
    livemodeMatches?: boolean;
    verifiedByProcessedEvent?: boolean;
  };
}

export interface StripeAcknowledgmentReconciliationItem {
  id: string;
  revision: number;
  kind: "ORIGINAL" | "PARTIAL_REFUND" | "FULL_REFUND";
  status: "FAILED" | "REVIEW";
  grossAmountCents: number;
  refundedAmountCents: number;
  netAmountCents: number;
  failureCode: string;
  createdAt: string;
  updatedAt: string;
}

export interface EmissionEnvironmentState {
  environment: "00" | "01";
  source: "setting" | "deployment_default";
  appEnv: string;
  locked: true;
  allowedEnvironments: Array<"00" | "01">;
}

export interface StripeAnnualStatementPreviewDonor {
  donorKey: string;
  donorName: string;
  donorEmail: string | null;
  hasEmail: boolean;
  count: number;
  grossTotalLabel: string;
  refundedTotalLabel: string;
  netTotalLabel: string;
}

export interface StripeAnnualStatementPreview {
  year: number;
  livemode: boolean;
  timeZone: string;
  donors: StripeAnnualStatementPreviewDonor[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface StripeAnnualStatementSendResult {
  year: number;
  livemode: boolean;
  mode: "bulk" | "single";
  processed: number;
  sent: number;
  skipped: number;
  failed: number;
  review: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface EmailTemplateValue {
  subject: string;
  body: string;
}

export type EmailTemplateScope = "SV_CDE" | "US_STRIPE";

interface EmailTemplateDefinition {
  type: string;
  scope: EmailTemplateScope;
  label: string;
  description: string;
  defaultSubject: string;
  defaultBody: string;
  placeholders: string[];
}

export interface EmailTemplateSettings {
  definitions: EmailTemplateDefinition[];
  placeholders: string[];
  templates: Record<string, EmailTemplateValue>;
}

export interface EmailSenderState {
  senderName: string;
  senderAddress: string;
  replyToAddress: string;
}

export interface WompiNotificationSettings {
  emailsNotificacion: string;
  telefonosNotificacion: string;
  notificarTransaccionCliente: boolean;
}

export interface AlertEmailState {
  alertEmail: string;
}

type BackupMonthStatus = "archivado" | "faltante" | "en_curso";

export interface BackupMonth {
  month: string;
  status: BackupMonthStatus;
  exportedAt: string | null;
  totalRows: number | null;
  tables: string[];
}

export interface BackupsGrid {
  months: BackupMonth[];
}

interface BackupVerifyFile {
  table: string;
  ok: boolean;
  expected: string;
  actual: string;
}

export interface BackupVerifyResult {
  ok: boolean;
  files: BackupVerifyFile[];
}

// ----- Analítica (carril Wompi) -----
// Mirror of the /api/analytics response. Amounts are integer cents; the client formats.

export interface AnalyticsMonthlyPoint {
  key: string;
  totalCents: number;
  count: number;
  averageCents: number;
}

interface AnalyticsWeeklyPoint {
  key: string;
  totalCents: number;
  count: number;
}

interface AnalyticsGiftSplitPoint {
  key: string;
  diezmoCents: number;
  ofrendaCents: number;
  otherCents: number;
}

interface AnalyticsDonorMixPoint {
  key: string;
  newDonors: number;
  returningDonors: number;
}

export interface AnalyticsYoyPoint {
  month: string;
  currentCents: number;
  priorCents: number;
}

interface AnalyticsTopDonor {
  donorName: string;
  donorEmail: string | null;
  count: number;
  totalCents: number;
}

interface AnalyticsGeoBucket {
  code: string;
  label: string;
  count: number;
  totalCents: number;
}

export interface AnalyticsFunnel {
  created: number;
  datos: number;
  paid: number;
  completed: number;
  datosDropPct: number;
  paidDropPct: number;
  completedDropPct: number;
  medianMinutesToPay: number;
}

interface AnalyticsMhHealth {
  medianLatencySeconds: number;
  p90LatencySeconds: number;
  weeklyRejections: Array<{ key: string; count: number }>;
  weeklyDeferred: Array<{ key: string; count: number }>;
}

interface AnalyticsEmailWeeklyPoint {
  key: string;
  sent: number;
  failed: number;
}

export interface AnalyticsCohortRow {
  cohort: string;
  size: number;
  retention: number[];
}

interface AnalyticsLapsedDonor {
  donorName: string;
  donorEmail: string | null;
  totalCents: number;
  lastGiftAt: string;
}

export interface AnalyticsHeatmapCell {
  day: number;
  hour: number;
  count: number;
}

interface AnalyticsProjection {
  currentMonthKey: string;
  currentMonthCents: number;
  movingAverageCents: number;
  // Null until the month has enough days for a daily rhythm to mean anything.
  runRateCents: number | null;
}

export interface AnalyticsGivingSummary {
  channels: Array<{ channel: "ONLINE" | "STRIPE" | "MANUAL"; totalCents: number; count: number }>;
  totalCents: number;
  count: number;
  previous: { range: { from: string; to: string }; totalCents: number; count: number };
  lastYear: { range: { from: string; to: string }; totalCents: number; count: number };
}

export interface AnalyticsResponse {
  range: { from: string; to: string };
  environment: "00" | "01" | null;
  hasData: boolean;
  donorDetail: boolean;
  giving: {
    monthly: AnalyticsMonthlyPoint[];
    weekly: AnalyticsWeeklyPoint[];
    giftSplit: AnalyticsGiftSplitPoint[];
    donorMix: AnalyticsDonorMixPoint[];
    yoy: AnalyticsYoyPoint[];
    topDonors: AnalyticsTopDonor[];
  };
  geography: {
    departments: AnalyticsGeoBucket[];
    municipalities: AnalyticsGeoBucket[];
    foreign: AnalyticsGeoBucket[];
  };
  funnel: AnalyticsFunnel;
  mhHealth: AnalyticsMhHealth;
  email: { weekly: AnalyticsEmailWeeklyPoint[] };
  cohorts: AnalyticsCohortRow[];
  lapsed: { count: number; donors: AnalyticsLapsedDonor[] };
  heatmap: AnalyticsHeatmapCell[];
  projection: AnalyticsProjection;
  summary: AnalyticsGivingSummary;
}
