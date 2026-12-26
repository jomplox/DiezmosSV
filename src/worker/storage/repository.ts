import type { Ambiente, ContingencyBatchLineRecord, ContingencyBatchRecord, DonationIntentRecord, DteDocumentRecord, FiscalCorrectionRecord, WompiDocumentIdentifiers, WompiEventRecord, WompiIssuanceFailureItem, WompiIssuanceRetrySnapshot, WompiPaymentLink, WompiWebhook } from "../types";
import type { AuditRequestContext } from "../services/requestContext";
import type { ContactSourceRow } from "../services/contacts";
import {
  createAudit as createAuditRepository,
  createAuditIfAbsent as createAuditIfAbsentRepository,
  ensurePostAcceptAudit as ensurePostAcceptAuditRepository,
  getLatestRetentionExportCompletionAudit as getLatestRetentionExportCompletionAuditRepository,
  listAudit as listAuditRepository,
  listAuditPage as listAuditPageRepository,
  type RetentionExportCompletionAudit
} from "./repository/audit";
import {
  getOpenContingency as getOpenContingencyRepository,
  listContingencyBatchLines as listContingencyBatchLinesRepository,
  listContingencyBatches as listContingencyBatchesRepository,
  listContingencyDocuments as listContingencyDocumentsRepository,
  listContingencyPeriods as listContingencyPeriodsRepository,
  listDteEventsByType as listDteEventsByTypeRepository
} from "./repository/contingency";
import {
  countUsers as countUsersRepository,
  createInitialOwner as createInitialOwnerRepository,
  createLoginStepUpChallenge as createLoginStepUpChallengeRepository,
  createPasswordResetToken as createPasswordResetTokenRepository,
  createSessionIfCredentialsCurrent as createSessionIfCredentialsCurrentRepository,
  createUser as createUserRepository,
  consumeLoginStepUpChallenge as consumeLoginStepUpChallengeRepository,
  deleteExpiredLoginStepUpChallenges as deleteExpiredLoginStepUpChallengesRepository,
  getActivePasswordResetUser as getActivePasswordResetUserRepository,
  getSessionUser as getSessionUserRepository,
  getUserForLogin as getUserForLoginRepository,
  getUserRole as getUserRoleRepository,
  invalidatePasswordResetToken as invalidatePasswordResetTokenRepository,
  invalidateLoginStepUpChallenge as invalidateLoginStepUpChallengeRepository,
  incrementLoginStepUpFailure as incrementLoginStepUpFailureRepository,
  listUsers as listUsersRepository,
  resetPasswordWithToken as resetPasswordWithTokenRepository,
  revokeSession as revokeSessionRepository,
  setUserPassword as setUserPasswordRepository,
  updateUser as updateUserRepository,
  updateUserPasswordHashIfCurrent as updateUserPasswordHashIfCurrentRepository
} from "./repository/identity";
import {
  claimProviderCreationBudget as claimProviderCreationBudgetRepository,
  claimDonationDatosRateLimit as claimDonationDatosRateLimitRepository,
  claimDonationIntentRateLimit as claimDonationIntentRateLimitRepository,
  claimStripePortalRateLimit as claimStripePortalRateLimitRepository,
  claimStripeProviderRecoveryRead as claimStripeProviderRecoveryReadRepository,
  claimLoginAttempt as claimLoginAttemptRepository,
  claimLoginGuess as claimLoginGuessRepository,
  claimPasswordResetBudgets as claimPasswordResetBudgetsRepository,
  deleteExpiredLoginRateLimits as deleteExpiredLoginRateLimitsRepository,
  deleteExpiredSecurityRateLimitClaims as deleteExpiredSecurityRateLimitClaimsRepository,
  finalizeStripeProviderRecoveryRead as finalizeStripeProviderRecoveryReadRepository,
  recordLoginFailure as recordLoginFailureRepository,
  releaseLoginGuess as releaseLoginGuessRepository,
  releaseUnusedProviderCreationClaim as releaseUnusedProviderCreationClaimRepository,
  releaseUnusedDonationIntentRateLimitClaim as releaseUnusedDonationIntentRateLimitClaimRepository
} from "./repository/rateLimits";
import {
  INTENT_EXPIRY_SWEEP_LIMIT as DONATION_INTENT_EXPIRY_SWEEP_LIMIT,
  INTENT_RECONCILIATION_SWEEP_LIMIT as DONATION_INTENT_RECONCILIATION_SWEEP_LIMIT,
  applyIntentDatosWithCapability as applyIntentDatosWithCapabilityRepository,
  attachIntentLink as attachIntentLinkRepository,
  attachIntentN1coLink as attachIntentN1coLinkRepository,
  completeIntentForPostAcceptOwner as completeIntentForPostAcceptOwnerRepository,
  createDonationIntent as createDonationIntentRepository,
  expireDonationIntentsByIds as expireDonationIntentsByIdsRepository,
  getCompletedIntentForDocument as getCompletedIntentForDocumentRepository,
  getDonationIntent as getDonationIntentRepository,
  hasAuditAction as hasAuditActionRepository,
  listIntentsForWompiReconciliation as listIntentsForWompiReconciliationRepository,
  listIntentsExpiringBefore as listIntentsExpiringBeforeRepository,
  markIntentCompleted as markIntentCompletedRepository,
  markIntentPaid as markIntentPaidRepository,
  touchIntentWompiReconciliationCheck as touchIntentWompiReconciliationCheckRepository,
  listIntentsForN1coReconciliation as listIntentsForN1coReconciliationRepository,
  markN1coIntentPaid as markN1coIntentPaidRepository,
  observeN1coPaid as observeN1coPaidRepository,
  switchIntentToN1co as switchIntentToN1coRepository,
  prepareIntentN1coLink as prepareIntentN1coLinkRepository,
  claimN1coCheck as claimN1coCheckRepository,
  type CreateDonationIntentInput,
  type IntentDatosInput
} from "./repository/donationIntents";
import {
  adoptLegacyStripeCheckout as adoptLegacyStripeCheckoutRepository,
  applyStripeRefund as applyStripeRefundRepository,
  attachStripeCheckoutSession as attachStripeCheckoutSessionRepository,
  claimNextStripeAcknowledgment as claimNextStripeAcknowledgmentRepository,
  claimStripeAdoptionIntroduction as claimStripeAdoptionIntroductionRepository,
  claimStripeWebhookEvent as claimStripeWebhookEventRepository,
  failStripeCheckoutCreation as failStripeCheckoutCreationRepository,
  finalizeStripeAcknowledgment as finalizeStripeAcknowledgmentRepository,
  finalizeStripeWebhookEvent as finalizeStripeWebhookEventRepository,
  getStripeAcknowledgmentEvidenceSource as getStripeAcknowledgmentEvidenceSourceRepository,
  getStripeAcknowledgmentForGiftEvidence as getStripeAcknowledgmentForGiftEvidenceRepository,
  getLatestStripeWebhookHealth as getLatestStripeWebhookHealthRepository,
  hasRecentStripeWebhookSecretVerification as hasRecentStripeWebhookSecretVerificationRepository,
  getStripeCheckoutById as getStripeCheckoutByIdRepository,
  getStripeCheckoutByRequestId as getStripeCheckoutByRequestIdRepository,
  getStripeCheckoutBySessionId as getStripeCheckoutBySessionIdRepository,
  getStripeGiftBySourceId as getStripeGiftBySourceIdRepository,
  markStripeAcknowledgmentDispatchStarted as markStripeAcknowledgmentDispatchStartedRepository,
  markStripeInvoiceSettlementRecorded as markStripeInvoiceSettlementRecordedRepository,
  listStripeAcknowledgmentReconciliation as listStripeAcknowledgmentReconciliationRepository,
  reclaimStripeCheckoutCreation as reclaimStripeCheckoutCreationRepository,
  reconcileStripeAcknowledgment as reconcileStripeAcknowledgmentRepository,
  recordStripeGiftAndAcknowledgment as recordStripeGiftAndAcknowledgmentRepository,
  recordSuppressedStripeInvoiceGift as recordSuppressedStripeInvoiceGiftRepository,
  hasValidStripePortalCapability as hasValidStripePortalCapabilityRepository,
  issueStripePortalEmailLink as issueStripePortalEmailLinkRepository,
  getStripeCheckoutByPortalEmailLink as getStripeCheckoutByPortalEmailLinkRepository,
  ruleOutStripeCheckoutSession as ruleOutStripeCheckoutSessionRepository,
  rotateStripePortalCapability as rotateStripePortalCapabilityRepository,
  reserveStripeCheckout as reserveStripeCheckoutRepository,
  saveStripeAcknowledgmentSnapshot as saveStripeAcknowledgmentSnapshotRepository,
  stageStripeInvoicePaid as stageStripeInvoicePaidRepository,
  stageStripeInvoicePayment as stageStripeInvoicePaymentRepository,
  updateStripeCheckoutFromEvent as updateStripeCheckoutFromEventRepository,
  updateStripeCheckoutFromInvoice as updateStripeCheckoutFromInvoiceRepository,
  updateStripeSubscriptionStatus as updateStripeSubscriptionStatusRepository,
  type StripeAcknowledgmentClaim,
  type StripeAcknowledgmentReconciliationRecord,
  type StripeCheckoutRecord,
  type StripeGiftRecord,
  type StripeWebhookHealthRecord
} from "./repository/stripeDonations";
import {
  fillStripeGiftsFromCharges as fillStripeGiftsFromChargesRepository,
  getStripeChargeEvidence as getStripeChargeEvidenceRepository,
  recordStripePaymentMethodForCheckout as recordStripePaymentMethodForCheckoutRepository,
  recordStripePaymentMethodForInvoiceByPaymentIntent as recordStripePaymentMethodForInvoiceByPaymentIntentRepository,
  recordStripeWebhookPaymentMethodEvidence as recordStripeWebhookPaymentMethodEvidenceRepository,
  type StripeChargeEvidence
} from "./repository/stripeGiftEvidence";
import {
  claimStripeAnnualStatementDelivery as claimStripeAnnualStatementDeliveryRepository,
  finalizeStripeAnnualStatementDelivery as finalizeStripeAnnualStatementDeliveryRepository,
  listStripeAnnualStatementDonorGifts as listStripeAnnualStatementDonorGiftsRepository,
  listStripeAnnualStatementDonorTargets as listStripeAnnualStatementDonorTargetsRepository,
  markStripeAnnualStatementDispatchStarted as markStripeAnnualStatementDispatchStartedRepository,
  reserveStripeAnnualStatementDelivery as reserveStripeAnnualStatementDeliveryRepository,
  type StripeAnnualStatementDeliveryRecord,
  type StripeAnnualStatementDonorTarget,
  type StripeAnnualStatementGift
} from "./repository/stripeAnnualStatements";
import {
  claimEmailDelivery as claimEmailDeliveryRepository,
  claimManualEmailDelivery as claimManualEmailDeliveryRepository,
  claimOperationalAlertDelivery as claimOperationalAlertDeliveryRepository,
  finalizeEmailDeliveryClaim as finalizeEmailDeliveryClaimRepository,
  discardUnsentEmailDelivery as discardUnsentEmailDeliveryRepository,
  finalizeOperationalAlertDelivery as finalizeOperationalAlertDeliveryRepository,
  getLatestReceiptEmailDelivery as getLatestReceiptEmailDeliveryRepository,
  listOwedInvalidationNotices as listOwedInvalidationNoticesRepository,
  markEmailDeliveryDispatchStarted as markEmailDeliveryDispatchStartedRepository,
  markOperationalAlertDispatchStarted as markOperationalAlertDispatchStartedRepository,
  type EmailDeliveryOutcomeClass,
  type ManualEmailDeliveryClaim,
  type OperationalAlertDeliveryClaim,
  type ReceiptEmailDeliveryState
} from "./repository/deliveries";
import {
  getSetting,
  saveScopedEmailTemplates as saveScopedEmailTemplatesRepository,
  setSetting
} from "./repository/settings";
import {
  earliestDteDocumentCreatedAt as earliestDteDocumentCreatedAtRepository,
  listDonationIntentsForAnalytics as listDonationIntentsForAnalyticsRepository,
  listEmailDeliveriesForAnalytics as listEmailDeliveriesForAnalyticsRepository,
  listDocumentsForAnalytics as listDocumentsForAnalyticsRepository,
  listStripeGiftsForAnalytics as listStripeGiftsForAnalyticsRepository,
  sumGivingByChannel as sumGivingByChannelRepository,
  type GivingChannelTotals
} from "./repository/analyticsReads";
import {
  RETENTION_PAGE_SIZE,
  countAuditEntries as countAuditEntriesRepository,
  countAuditEntriesSince as countAuditEntriesSinceRepository,
  listAcceptedDocumentsInYear as listAcceptedDocumentsInYearRepository,
  listAcceptedDteDocumentsForExport as listAcceptedDteDocumentsForExportRepository,
  listAcceptedWompiContactRows as listAcceptedWompiContactRowsRepository,
  listAnnualCertificateDonorDocuments as listAnnualCertificateDonorDocumentsRepository,
  listAnnualCertificateDonorTargets as listAnnualCertificateDonorTargetsRepository,
  captureStripeRetentionFence as captureStripeRetentionFenceRepository,
  listAllRowsPaged as listAllRowsPagedRepository,
  listDocumentSequencesPaged as listDocumentSequencesPagedRepository,
  listRowsCreatedBetween as listRowsCreatedBetweenRepository,
  listStalledApprovedWompiEvents as listStalledApprovedWompiEventsRepository,
  type AnnualCertificateDonorTarget,
  type DocumentSequenceRetentionCursor,
  type RetentionCursor,
  type RetentionSnapshotTable,
  type RetentionTable,
  type StripeRetentionCursor,
  type StripeRetentionFence
} from "./repository/retentionReads";
import {
  listDonors as listDonorsRepository,
  type DonorExplorerFilters,
  type DonorExplorerPage
} from "./repository/donors";
import {
  listDonations as listDonationsRepository,
  type DonationLedgerFilters,
  type DonationLedgerPage
} from "./repository/donationsLedger";
import {
  auditDeadLetter as auditDeadLetterRepository,
  claimCorrectedWompiEventIssuance as claimCorrectedWompiEventIssuanceRepository,
  claimInitialWompiIssuanceAttempt as claimInitialWompiIssuanceAttemptRepository,
  claimStalledWompiIssuanceAttempt as claimStalledWompiIssuanceAttemptRepository,
  claimWompiEventIssuance as claimWompiEventIssuanceRepository,
  claimWompiIssuanceRetry as claimWompiIssuanceRetryRepository,
  createWompiAttemptAudit as createWompiAttemptAuditRepository,
  getWompiEventById as getWompiEventByIdRepository,
  getWompiEventByPaymentLinkId as getWompiEventByPaymentLinkIdRepository,
  getWompiEventByTransaction as getWompiEventByTransactionRepository,
  getWompiIssuanceFailureById as getWompiIssuanceFailureByIdRepository,
  getWompiIssuanceRetrySnapshotById as getWompiIssuanceRetrySnapshotByIdRepository,
  insertWompiEvent as insertWompiEventRepository,
  listWompiIssuanceFailures as listWompiIssuanceFailuresRepository,
  markWompiIssuanceDeadLettered as markWompiIssuanceDeadLetteredRepository,
  markWompiIssuanceIgnored as markWompiIssuanceIgnoredRepository,
  markWompiIssuanceProcessing as markWompiIssuanceProcessingRepository,
  recordWompiIssuanceFailure as recordWompiIssuanceFailureRepository,
  releaseWompiEventIssuance as releaseWompiEventIssuanceRepository,
  reserveWompiDocumentIdentifiers as reserveWompiDocumentIdentifiersRepository,
  type DeadLetterTarget,
  type WompiEventInsertResult
} from "./repository/wompiIssuance";
import {
  claimDocumentInvalidation as claimDocumentInvalidationRepository,
  claimDocumentPostAcceptFinalization as claimDocumentPostAcceptFinalizationRepository,
  claimDocumentTransmission as claimDocumentTransmissionRepository,
  completeDocumentInvalidation as completeDocumentInvalidationRepository,
  completeDocumentTransmission as completeDocumentTransmissionRepository,
  createAndAttachDocumentInvalidationEvent as createAndAttachDocumentInvalidationEventRepository,
  createClaimedWompiDteDocument as createClaimedWompiDteDocumentRepository,
  createDteDocument as createDteDocumentRepository,
  findLiveDteDocumentByPaymentReference as findLiveDteDocumentByPaymentReferenceRepository,
  getDteDocument as getDteDocumentRepository,
  getDteDocumentByWompiEvent as getDteDocumentByWompiEventRepository,
  hasHandledEmail as hasHandledEmailRepository,
  hasSentEmail as hasSentEmailRepository,
  indexDteDocument as indexDteDocumentRepository,
  indexDteDocumentById as indexDteDocumentByIdRepository,
  listAcceptedWompiDocumentsMissingFinalization as listAcceptedWompiDocumentsMissingFinalizationRepository,
  listDeferredTransmissionDocuments as listDeferredTransmissionDocumentsRepository,
  listDteDocuments as listDteDocumentsRepository,
  listOldFiscalClaims as listOldFiscalClaimsRepository,
  listUnfinalizedCdes as listUnfinalizedCdesRepository,
  listPendingPostAcceptFinalizations as listPendingPostAcceptFinalizationsRepository,
  markDocumentFailed as markDocumentFailedRepository,
  markDocumentPostAcceptEmailDispatchStarted as markDocumentPostAcceptEmailDispatchStartedRepository,
  markDocumentPostAcceptFinalized as markDocumentPostAcceptFinalizedRepository,
  markDocumentTransmissionDeferred as markDocumentTransmissionDeferredRepository,
  markWompiDocumentCreated as markWompiDocumentCreatedRepository,
  markWompiEventProcessed as markWompiEventProcessedRepository,
  nextControlSequence as nextControlSequenceRepository,
  quarantineWompiIntentBinding as quarantineWompiIntentBindingRepository,
  releaseDocumentFiscalOperation as releaseDocumentFiscalOperationRepository,
  releaseDocumentInvalidationBeforeDispatch as releaseDocumentInvalidationBeforeDispatchRepository,
  releaseDocumentPostAcceptFinalization as releaseDocumentPostAcceptFinalizationRepository,
  updateClaimedDocumentSigned as updateClaimedDocumentSignedRepository,
  updateDocumentDonorEmail as updateDocumentDonorEmailRepository,
  updateDocumentSigned as updateDocumentSignedRepository,
  type DteDocumentHost,
  type DteDocumentListPage,
  type OldFiscalClaim
} from "./repository/dteDocuments";

import {
  claimDocumentFiscalCorrection as claimDocumentFiscalCorrectionRepository,
  claimFiscalCorrectionProcessing as claimFiscalCorrectionProcessingRepository,
  claimWompiFiscalCorrection as claimWompiFiscalCorrectionRepository,
  claimWompiFiscalCorrectionDocument as claimWompiFiscalCorrectionDocumentRepository,
  clearFiscalCorrectionMhDispatchStarted as clearFiscalCorrectionMhDispatchStartedRepository,
  createFiscalCorrectionAudit as createFiscalCorrectionAuditRepository,
  deferFiscalCorrectionTransmission as deferFiscalCorrectionTransmissionRepository,
  finalizeDirectFiscalCorrectionGenerationDisabled as finalizeDirectFiscalCorrectionGenerationDisabledRepository,
  finalizeFiscalCorrection as finalizeFiscalCorrectionRepository,
  finalizeWompiFiscalCorrectionFailure as finalizeWompiFiscalCorrectionFailureRepository,
  getActiveFiscalCorrectionForTarget as getActiveFiscalCorrectionForTargetRepository,
  getFailedWompiFiscalCorrectionForDocument as getFailedWompiFiscalCorrectionForDocumentRepository,
  getFiscalCorrection as getFiscalCorrectionRepository,
  getFiscalCorrectionByRequestId as getFiscalCorrectionByRequestIdRepository,
  listRecoverableFiscalCorrections as listRecoverableFiscalCorrectionsRepository,
  markFiscalCorrectionMhDispatchStarted as markFiscalCorrectionMhDispatchStartedRepository,
  prepareClaimedFiscalCorrectionDocument as prepareClaimedFiscalCorrectionDocumentRepository,
  reconcileFiscalCorrectionAudits as reconcileFiscalCorrectionAuditsRepository,
  recoverFiscalCorrectionProcessingClaim as recoverFiscalCorrectionProcessingClaimRepository,
  renewFiscalCorrectionDocumentSigningLease as renewFiscalCorrectionDocumentSigningLeaseRepository,
  reserveFiscalCorrectionDocumentIdentifiers as reserveFiscalCorrectionDocumentIdentifiersRepository,
  type DocumentFiscalCorrectionClaimInput,
  type FailedWompiFiscalCorrectionSummary,
  type FiscalCorrectionAuditTransition,
  type FiscalCorrectionClaimResult,
  type FiscalCorrectionMhDispatchInput,
  type FiscalCorrectionOutcome,
  type WompiFiscalCorrectionClaimInput
} from "./repository/fiscalCorrections";

export type {
  DocumentFiscalCorrectionClaimInput,
  FailedWompiFiscalCorrectionSummary,
  FiscalCorrectionAuditTransition,
  FiscalCorrectionClaimResult,
  FiscalCorrectionDocumentEvidence,
  FiscalCorrectionMhDispatchInput,
  FiscalCorrectionOutcome,
  WompiFiscalCorrectionClaimInput
} from "./repository/fiscalCorrections";

export { legacyIssuanceAttemptId } from "./repository/wompiIssuance";
export { INTENT_EXPIRY_SWEEP_LIMIT } from "./repository/donationIntents";
export { INTENT_RECONCILIATION_SWEEP_LIMIT } from "./repository/donationIntents";
export { EmailTemplateSnapshotConflictError } from "./repository/settings";
export {
  OwnerTargetProtectedError,
  UserMutationConflictError
} from "./repository/identity";
export type {
  EmailDeliveryOutcomeClass,
  ManualEmailDeliveryClaim,
  OperationalAlertDeliveryClaim,
  ReceiptEmailDeliveryState
} from "./repository/deliveries";
export type { DteDocumentListPage } from "./repository/dteDocuments";
export type {
  StripeAcknowledgmentClaim,
  StripeCheckoutRecord,
  StripeDonorAddress,
  StripeGiftFrequency,
  StripeGiftType,
  StripeGiftRecord
} from "./repository/stripeDonations";
export type {
  StripeAnnualStatementDeliveryRecord,
  StripeAnnualStatementDonorTarget,
  StripeAnnualStatementGift
} from "./repository/stripeAnnualStatements";
export {
  RETENTION_PAGE_SIZE,
  RETENTION_SNAPSHOT_TABLES,
  RETENTION_WINDOWED_TABLES,
  STRIPE_RETENTION_SNAPSHOT_TABLES
} from "./repository/retentionReads";
export type {
  AnnualCertificateDonorTarget,
  DocumentSequenceRetentionCursor,
  RetentionCursor,
  RetentionSnapshotTable,
  RetentionTable,
  StripeRetentionFence,
  StripeRetentionSnapshotTable,
  StripeRetentionCursor
} from "./repository/retentionReads";
export type {
  DonorExplorerFilters,
  DonorExplorerPage,
  DonorExplorerRow
} from "./repository/donors";

export class Repository {
  // Optional per-request actor context. When handleApi/webhook build the Repository
  // with a request, every createAudit call inherits the caller's IP and cf context
  // without touching a single call site. Cron/queue handlers omit it, so their
  // SYSTEM audits stay NULL — which is exactly what we want (no request => no actor).
  constructor(
    private readonly db: D1Database,
    private readonly auditContext?: AuditRequestContext
  ) {}

  async getSetting(key: string): Promise<string | null> {
    return getSetting(this.db, key);
  }

  async setSetting(key: string, value: string, updatedBy?: string | null): Promise<void> {
    return setSetting(this.db, key, value, updatedBy);
  }

  async saveScopedEmailTemplates(
    input: Parameters<typeof saveScopedEmailTemplatesRepository>[2]
  ): Promise<string> {
    return saveScopedEmailTemplatesRepository(this.db, this.auditContext, input);
  }

  async reserveStripeCheckout(
    input: Parameters<typeof reserveStripeCheckoutRepository>[1]
  ): ReturnType<typeof reserveStripeCheckoutRepository> {
    return reserveStripeCheckoutRepository(this.db, input);
  }

  async getStripeCheckoutByRequestId(requestId: string): Promise<StripeCheckoutRecord | null> {
    return getStripeCheckoutByRequestIdRepository(this.db, requestId);
  }

  async getStripeCheckoutBySessionId(sessionId: string): Promise<StripeCheckoutRecord | null> {
    return getStripeCheckoutBySessionIdRepository(this.db, sessionId);
  }

  async getStripeCheckoutById(id: string): Promise<StripeCheckoutRecord | null> {
    return getStripeCheckoutByIdRepository(this.db, id);
  }

  async rotateStripePortalCapability(
    input: Parameters<typeof rotateStripePortalCapabilityRepository>[1]
  ): Promise<boolean> {
    return rotateStripePortalCapabilityRepository(this.db, input);
  }

  async hasValidStripePortalCapability(
    input: Parameters<typeof hasValidStripePortalCapabilityRepository>[1]
  ): Promise<boolean> {
    return hasValidStripePortalCapabilityRepository(this.db, input);
  }

  async issueStripePortalEmailLink(
    input: Parameters<typeof issueStripePortalEmailLinkRepository>[1]
  ): Promise<boolean> {
    return issueStripePortalEmailLinkRepository(this.db, input);
  }

  async getStripeCheckoutByPortalEmailLink(
    input: Parameters<typeof getStripeCheckoutByPortalEmailLinkRepository>[1]
  ): Promise<StripeCheckoutRecord | null> {
    return getStripeCheckoutByPortalEmailLinkRepository(this.db, input);
  }

  async attachStripeCheckoutSession(
    input: Parameters<typeof attachStripeCheckoutSessionRepository>[1]
  ): Promise<StripeCheckoutRecord | null> {
    return attachStripeCheckoutSessionRepository(this.db, input);
  }

  async failStripeCheckoutCreation(
    input: Parameters<typeof failStripeCheckoutCreationRepository>[1]
  ): Promise<boolean> {
    return failStripeCheckoutCreationRepository(this.db, input);
  }

  async ruleOutStripeCheckoutSession(
    lookedUp: Parameters<typeof ruleOutStripeCheckoutSessionRepository>[1]
  ): Promise<StripeCheckoutRecord | null> {
    return ruleOutStripeCheckoutSessionRepository(this.db, lookedUp);
  }

  async reclaimStripeCheckoutCreation(
    input: Parameters<typeof reclaimStripeCheckoutCreationRepository>[1]
  ): Promise<StripeCheckoutRecord | null> {
    return reclaimStripeCheckoutCreationRepository(this.db, input);
  }

  async updateStripeCheckoutFromEvent(
    input: Parameters<typeof updateStripeCheckoutFromEventRepository>[1]
  ): Promise<StripeCheckoutRecord | null> {
    return updateStripeCheckoutFromEventRepository(this.db, input);
  }

  async updateStripeSubscriptionStatus(
    input: Parameters<typeof updateStripeSubscriptionStatusRepository>[1]
  ): Promise<StripeCheckoutRecord | null> {
    return updateStripeSubscriptionStatusRepository(this.db, input);
  }

  async updateStripeCheckoutFromInvoice(
    input: Parameters<typeof updateStripeCheckoutFromInvoiceRepository>[1]
  ): Promise<StripeCheckoutRecord | null> {
    return updateStripeCheckoutFromInvoiceRepository(this.db, input);
  }

  async claimStripeWebhookEvent(
    input: Parameters<typeof claimStripeWebhookEventRepository>[1]
  ): ReturnType<typeof claimStripeWebhookEventRepository> {
    return claimStripeWebhookEventRepository(this.db, input);
  }

  async finalizeStripeWebhookEvent(
    input: Parameters<typeof finalizeStripeWebhookEventRepository>[1]
  ): Promise<boolean> {
    return finalizeStripeWebhookEventRepository(this.db, input);
  }

  async getLatestStripeWebhookHealth(): Promise<StripeWebhookHealthRecord | null> {
    return getLatestStripeWebhookHealthRepository(this.db);
  }

  async hasRecentStripeWebhookSecretVerification(
    input: Parameters<typeof hasRecentStripeWebhookSecretVerificationRepository>[1]
  ): Promise<boolean> {
    return hasRecentStripeWebhookSecretVerificationRepository(this.db, input);
  }

  async recordStripeGiftAndAcknowledgment(
    input: Parameters<typeof recordStripeGiftAndAcknowledgmentRepository>[1]
  ): Promise<{ inserted: boolean; record: StripeGiftRecord; acknowledgmentId: string }> {
    return recordStripeGiftAndAcknowledgmentRepository(this.db, input);
  }

  async recordStripePaymentMethodForCheckout(
    input: Parameters<typeof recordStripePaymentMethodForCheckoutRepository>[1]
  ) {
    return recordStripePaymentMethodForCheckoutRepository(this.db, input);
  }

  async recordStripeWebhookPaymentMethodEvidence(
    input: Parameters<typeof recordStripeWebhookPaymentMethodEvidenceRepository>[1]
  ) {
    return recordStripeWebhookPaymentMethodEvidenceRepository(this.db, input);
  }

  async getStripeChargeEvidence(paymentIntentId: string): Promise<StripeChargeEvidence | null> {
    return getStripeChargeEvidenceRepository(this.db, paymentIntentId);
  }

  async fillStripeGiftFromCharge(input: { paymentIntentId: string; now: string }): Promise<void> {
    return fillStripeGiftsFromChargesRepository(this.db, input);
  }

  async recordStripePaymentMethodForInvoiceByPaymentIntent(
    input: Parameters<typeof recordStripePaymentMethodForInvoiceByPaymentIntentRepository>[1]
  ) {
    return recordStripePaymentMethodForInvoiceByPaymentIntentRepository(this.db, input);
  }

  async applyStripeRefund(
    input: Parameters<typeof applyStripeRefundRepository>[1]
  ): Promise<StripeGiftRecord | null> {
    return applyStripeRefundRepository(this.db, input);
  }

  async stageStripeInvoicePaid(input: Parameters<typeof stageStripeInvoicePaidRepository>[1]) {
    return stageStripeInvoicePaidRepository(this.db, input);
  }

  async stageStripeInvoicePayment(input: Parameters<typeof stageStripeInvoicePaymentRepository>[1]) {
    return stageStripeInvoicePaymentRepository(this.db, input);
  }

  async markStripeInvoiceSettlementRecorded(
    input: Parameters<typeof markStripeInvoiceSettlementRecordedRepository>[1]
  ): Promise<void> {
    return markStripeInvoiceSettlementRecordedRepository(this.db, input);
  }

  async getStripeGiftBySourceId(sourceId: string): Promise<StripeGiftRecord | null> {
    return getStripeGiftBySourceIdRepository(this.db, sourceId);
  }

  async claimNextStripeAcknowledgment(
    input: Parameters<typeof claimNextStripeAcknowledgmentRepository>[1]
  ): Promise<StripeAcknowledgmentClaim | null> {
    return claimNextStripeAcknowledgmentRepository(this.db, input);
  }

  async markStripeAcknowledgmentDispatchStarted(
    input: Parameters<typeof markStripeAcknowledgmentDispatchStartedRepository>[1]
  ): Promise<boolean> {
    return markStripeAcknowledgmentDispatchStartedRepository(this.db, input);
  }

  async finalizeStripeAcknowledgment(
    input: Parameters<typeof finalizeStripeAcknowledgmentRepository>[1]
  ): Promise<boolean> {
    return finalizeStripeAcknowledgmentRepository(this.db, input);
  }

  async adoptLegacyStripeCheckout(
    input: Parameters<typeof adoptLegacyStripeCheckoutRepository>[1]
  ): Promise<StripeCheckoutRecord | null> {
    return adoptLegacyStripeCheckoutRepository(this.db, input);
  }

  async recordSuppressedStripeInvoiceGift(
    input: Parameters<typeof recordSuppressedStripeInvoiceGiftRepository>[1]
  ): ReturnType<typeof recordSuppressedStripeInvoiceGiftRepository> {
    return recordSuppressedStripeInvoiceGiftRepository(this.db, input);
  }

  async claimStripeAdoptionIntroduction(
    input: Parameters<typeof claimStripeAdoptionIntroductionRepository>[1]
  ): Promise<boolean> {
    return claimStripeAdoptionIntroductionRepository(this.db, input);
  }

  async getStripeAcknowledgmentEvidenceSource(
    id: string
  ): ReturnType<typeof getStripeAcknowledgmentEvidenceSourceRepository> {
    return getStripeAcknowledgmentEvidenceSourceRepository(this.db, id);
  }

  async getStripeAcknowledgmentForGiftEvidence(
    giftId: string,
    refundedAmountCents: number
  ): Promise<{ id: string } | null> {
    return getStripeAcknowledgmentForGiftEvidenceRepository(this.db, giftId, refundedAmountCents);
  }

  async saveStripeAcknowledgmentSnapshot(
    input: Parameters<typeof saveStripeAcknowledgmentSnapshotRepository>[1]
  ): Promise<boolean> {
    return saveStripeAcknowledgmentSnapshotRepository(this.db, input);
  }

  async listStripeAcknowledgmentReconciliation(): Promise<StripeAcknowledgmentReconciliationRecord[]> {
    return listStripeAcknowledgmentReconciliationRepository(this.db);
  }

  async reconcileStripeAcknowledgment(
    input: Parameters<typeof reconcileStripeAcknowledgmentRepository>[1]
  ): Promise<boolean> {
    return reconcileStripeAcknowledgmentRepository(this.db, input);
  }

  async listStripeAnnualStatementDonorTargets(
    range: { startIso: string; endIso: string },
    options: Parameters<typeof listStripeAnnualStatementDonorTargetsRepository>[2]
  ): Promise<StripeAnnualStatementDonorTarget[]> {
    return listStripeAnnualStatementDonorTargetsRepository(this.db, range, options);
  }

  async listStripeAnnualStatementDonorGifts(
    range: { startIso: string; endIso: string },
    livemode: boolean,
    donorKey: string
  ): Promise<StripeAnnualStatementGift[]> {
    return listStripeAnnualStatementDonorGiftsRepository(this.db, range, livemode, donorKey);
  }

  async reserveStripeAnnualStatementDelivery(
    input: Parameters<typeof reserveStripeAnnualStatementDeliveryRepository>[1]
  ): Promise<StripeAnnualStatementDeliveryRecord> {
    return reserveStripeAnnualStatementDeliveryRepository(this.db, input);
  }

  async claimStripeAnnualStatementDelivery(
    input: Parameters<typeof claimStripeAnnualStatementDeliveryRepository>[1]
  ): Promise<StripeAnnualStatementDeliveryRecord | null> {
    return claimStripeAnnualStatementDeliveryRepository(this.db, input);
  }

  async markStripeAnnualStatementDispatchStarted(
    input: Parameters<typeof markStripeAnnualStatementDispatchStartedRepository>[1]
  ): Promise<boolean> {
    return markStripeAnnualStatementDispatchStartedRepository(this.db, input);
  }

  async finalizeStripeAnnualStatementDelivery(
    input: Parameters<typeof finalizeStripeAnnualStatementDeliveryRepository>[1]
  ): Promise<boolean> {
    return finalizeStripeAnnualStatementDeliveryRepository(this.db, input);
  }

  async insertWompiEvent(payload: WompiWebhook, rawBody: string, headers: Record<string, string>, environment: Ambiente): Promise<WompiEventInsertResult> {
    return insertWompiEventRepository(this.db, this, payload, rawBody, headers, environment);
  }

  async getWompiEventById(id: string): Promise<WompiEventRecord | null> {
    return getWompiEventByIdRepository(this.db, id);
  }

  async getWompiEventByTransaction(transactionId: string): Promise<WompiEventRecord | null> {
    return getWompiEventByTransactionRepository(this.db, transactionId);
  }

  async getWompiEventByPaymentLinkId(paymentLinkId: number): Promise<WompiEventRecord | null> {
    return getWompiEventByPaymentLinkIdRepository(this.db, paymentLinkId);
  }

  async claimWompiFiscalCorrection(
    input: WompiFiscalCorrectionClaimInput
  ): Promise<FiscalCorrectionClaimResult> {
    return claimWompiFiscalCorrectionRepository(
      this.db,
      this.auditContext,
      this,
      input
    );
  }

  // dte_documents.wompi_event_id is a unique foreign key when present, so matching
  // it to a WOMPI_EVENT correction identifies the exact durable event/document pair.
  async claimDocumentFiscalCorrection(
    input: DocumentFiscalCorrectionClaimInput
  ): Promise<FiscalCorrectionClaimResult> {
    return claimDocumentFiscalCorrectionRepository(
      this.db,
      this.auditContext,
      this,
      input
    );
  }

  async getFiscalCorrection(id: string): Promise<FiscalCorrectionRecord | null> {
    return getFiscalCorrectionRepository(this.db, id);
  }

  async getFiscalCorrectionByRequestId(
    requestId: string
  ): Promise<FiscalCorrectionRecord | null> {
    return getFiscalCorrectionByRequestIdRepository(this.db, requestId);
  }





  async createFiscalCorrectionAudit(
    correction: FiscalCorrectionRecord,
    transition: FiscalCorrectionAuditTransition,
    actor?: { type: "SYSTEM" | "USER"; id?: string | null }
  ): Promise<boolean> {
    return createFiscalCorrectionAuditRepository(
      this.db,
      this.auditContext,
      correction,
      transition,
      actor
    );
  }

  async reconcileFiscalCorrectionAudits(
    correction: FiscalCorrectionRecord
  ): Promise<void> {
    return reconcileFiscalCorrectionAuditsRepository(
      this.db,
      this.auditContext,
      correction
    );
  }

  async getActiveFiscalCorrectionForTarget(
    targetKind: FiscalCorrectionRecord["target_kind"],
    targetId: string
  ): Promise<Pick<FiscalCorrectionRecord, "id" | "status"> | null> {
    return getActiveFiscalCorrectionForTargetRepository(
      this.db,
      targetKind,
      targetId
    );
  }

  async claimFiscalCorrectionProcessing(input: {
    id: string;
    processingClaimId: string;
    issuanceAttemptId?: string;
    fiscalClaimId?: string;
  }): Promise<"claimed" | "busy" | "terminal"> {
    return claimFiscalCorrectionProcessingRepository(
      this.db,
      this.auditContext,
      this,
      input
    );
  }

  async markFiscalCorrectionMhDispatchStarted(
    input: FiscalCorrectionMhDispatchInput
  ): Promise<boolean> {
    return markFiscalCorrectionMhDispatchStartedRepository(this.db, input);
  }

  async clearFiscalCorrectionMhDispatchStarted(id: string, claimId: string): Promise<boolean> {
    return clearFiscalCorrectionMhDispatchStartedRepository(
      this.db,
      id,
      claimId
    );
  }

  async reserveFiscalCorrectionDocumentIdentifiers(input: {
    correctionId: string;
    documentId: string;
    processingClaimId: string;
    fiscalClaimId: string;
    environment: Ambiente;
    controlPrefix: string;
    fecEmi: string;
    codigoGeneracion: string;
  }): Promise<WompiDocumentIdentifiers | null> {
    return reserveFiscalCorrectionDocumentIdentifiersRepository(this.db, input);
  }

  async renewFiscalCorrectionDocumentSigningLease(input: {
    correctionId: string;
    documentId: string;
    processingClaimId: string;
    fiscalClaimId: string;
    codigoGeneracion: string;
    numeroControl: string;
  }): Promise<boolean> {
    return renewFiscalCorrectionDocumentSigningLeaseRepository(this.db, input);
  }

  async prepareClaimedFiscalCorrectionDocument(input: {
    correctionId: string;
    documentId: string;
    processingClaimId: string;
    claimId: string;
    codigoGeneracion: string;
    numeroControl: string;
    plainJson: Record<string, unknown>;
    signedJws: string;
    donorName: string | null;
    donorEmail: string | null;
  }): Promise<boolean> {
    return prepareClaimedFiscalCorrectionDocumentRepository(
      this.db,
      this,
      input
    );
  }

  async finalizeDirectFiscalCorrectionGenerationDisabled(
    id: string,
    processingClaimId: string
  ): Promise<boolean> {
    return finalizeDirectFiscalCorrectionGenerationDisabledRepository(
      this.db,
      this.auditContext,
      this,
      id,
      processingClaimId
    );
  }

  async finalizeFiscalCorrection(
    id: string,
    claimId: string,
    outcome: FiscalCorrectionOutcome
  ): Promise<boolean> {
    return finalizeFiscalCorrectionRepository(
      this.db,
      this.auditContext,
      this,
      id,
      claimId,
      outcome
    );
  }

  async deferFiscalCorrectionTransmission(input: {
    correction: FiscalCorrectionRecord;
    documentId: string;
    documentClaimId: string;
    reason: string;
  }): Promise<boolean> {
    return deferFiscalCorrectionTransmissionRepository(this.db, this.auditContext, input);
  }

  async claimWompiFiscalCorrectionDocument(input: {
    correctionId: string;
    processingClaimId: string;
    issuanceAttemptId: string;
    documentId: string;
  }): Promise<boolean> {
    return claimWompiFiscalCorrectionDocumentRepository(this.db, input);
  }

  async finalizeWompiFiscalCorrectionFailure(
    id: string,
    claimId: string,
    outcome: Pick<FiscalCorrectionOutcome, "failureCode" | "failureMessage">
  ): Promise<boolean> {
    return finalizeWompiFiscalCorrectionFailureRepository(
      this.db,
      this.auditContext,
      this,
      id,
      claimId,
      outcome
    );
  }

  async listRecoverableFiscalCorrections(
    staleBefore: string,
    limit = 100
  ): Promise<FiscalCorrectionRecord[]> {
    return listRecoverableFiscalCorrectionsRepository(
      this.db,
      staleBefore,
      limit
    );
  }

  async recoverFiscalCorrectionProcessingClaim(input: {
    id: string;
    currentProcessingClaimId: string;
    nextProcessingClaimId: string;
    staleBefore: string;
  }): Promise<FiscalCorrectionRecord | null> {
    return recoverFiscalCorrectionProcessingClaimRepository(
      this.db,
      this.auditContext,
      this,
      input
    );
  }



  async claimWompiEventIssuance(id: string, claimId: string): Promise<boolean> {
    return claimWompiEventIssuanceRepository(this.db, id, claimId);
  }

  async claimCorrectedWompiEventIssuance(input: {
    id: string;
    claimId: string;
    correctionId: string;
    processingClaimId: string;
    issuanceAttemptId: string;
  }): Promise<boolean> {
    return claimCorrectedWompiEventIssuanceRepository(this.db, input);
  }

  async releaseWompiEventIssuance(id: string, claimId: string): Promise<boolean> {
    return releaseWompiEventIssuanceRepository(this.db, id, claimId);
  }

  async listWompiIssuanceFailures(limit = 100): Promise<WompiIssuanceFailureItem[]> {
    return listWompiIssuanceFailuresRepository(this.db, limit);
  }

  async getWompiIssuanceFailureById(wompiEventId: string): Promise<WompiIssuanceFailureItem | null> {
    return getWompiIssuanceFailureByIdRepository(this.db, wompiEventId);
  }

  async getWompiIssuanceRetrySnapshotById(
    wompiEventId: string
  ): Promise<WompiIssuanceRetrySnapshot | null> {
    return getWompiIssuanceRetrySnapshotByIdRepository(this.db, wompiEventId);
  }

  async claimInitialWompiIssuanceAttempt(wompiEventId: string): Promise<string | null> {
    return claimInitialWompiIssuanceAttemptRepository(this.db, wompiEventId);
  }

  async claimWompiIssuanceRetry(
    wompiEventId: string,
    actorId: string,
    observed: WompiIssuanceRetrySnapshot
  ): Promise<string | null> {
    return claimWompiIssuanceRetryRepository(
      this.db,
      this.auditContext,
      wompiEventId,
      actorId,
      observed
    );
  }

  async claimStalledWompiIssuanceAttempt(
    wompiEventId: string,
    currentAttemptId: string | null,
    staleBefore: string
  ): Promise<string | null> {
    return claimStalledWompiIssuanceAttemptRepository(
      this.db,
      wompiEventId,
      currentAttemptId,
      staleBefore
    );
  }

  async createWompiAttemptAudit(input: {
    wompiEventId: string;
    attemptId: string;
    action: string;
    summary: string;
    metadata?: unknown;
  }): Promise<boolean> {
    return createWompiAttemptAuditRepository(this.db, input);
  }

  async reserveWompiDocumentIdentifiers(
    wompiEventId: string,
    environment: Ambiente,
    controlPrefix: string,
    fecEmi: string
  ): Promise<WompiDocumentIdentifiers> {
    return reserveWompiDocumentIdentifiersRepository(
      this.db,
      this,
      wompiEventId,
      environment,
      controlPrefix,
      fecEmi
    );
  }

  async markWompiIssuanceProcessing(
    wompiEventId: string,
    attemptId: string,
    legacyMessage = false
  ): Promise<boolean> {
    return markWompiIssuanceProcessingRepository(
      this.db,
      wompiEventId,
      attemptId,
      legacyMessage
    );
  }

  async recordWompiIssuanceFailure(
    wompiEventId: string,
    attemptId: string,
    evidence: { code: string; message: string }
  ): Promise<boolean> {
    return recordWompiIssuanceFailureRepository(
      this.db,
      wompiEventId,
      attemptId,
      evidence
    );
  }

  async markWompiIssuanceDeadLettered(
    wompiEventId: string,
    attemptId: string,
    legacyMessage = false
  ): Promise<DeadLetterTarget | null> {
    return markWompiIssuanceDeadLetteredRepository(
      this.db,
      wompiEventId,
      attemptId,
      legacyMessage
    );
  }

  async auditDeadLetter(entityType: string, entityId: string, attemptId: string): Promise<boolean> {
    return auditDeadLetterRepository(this.db, entityType, entityId, attemptId);
  }

  async markWompiIssuanceIgnored(wompiEventId: string): Promise<void> {
    return markWompiIssuanceIgnoredRepository(this.db, wompiEventId);
  }

  async createDonationIntent(input: CreateDonationIntentInput): Promise<DonationIntentRecord> {
    return createDonationIntentRepository(this.db, this, input);
  }

  async getDonationIntent(id: string): Promise<DonationIntentRecord | null> {
    return getDonationIntentRepository(this.db, id);
  }

  async attachIntentLink(id: string, link: WompiPaymentLink): Promise<void> {
    return attachIntentLinkRepository(this.db, id, link);
  }

  async attachIntentN1coLink(
    id: string,
    link: { orderId: number; orderCode: string; paymentLinkUrl: string },
    now: string
  ): Promise<boolean> {
    return attachIntentN1coLinkRepository(this.db, id, link, now);
  }

  async prepareIntentN1coLink(
    id: string,
    link: { orderId: number; orderCode: string; paymentLinkUrl: string },
    now: string
  ): Promise<boolean> {
    return prepareIntentN1coLinkRepository(this.db, id, link, now);
  }

  async applyIntentDatosWithCapability(
    id: string,
    datosTokenHash: string,
    data: IntentDatosInput
  ): Promise<{ id: string; urlEnlace: string; urlEnlaceLargo: string } | null> {
    return applyIntentDatosWithCapabilityRepository(this.db, id, datosTokenHash, data);
  }

  async markIntentCompleted(id: string, documentId: string): Promise<boolean> {
    return markIntentCompletedRepository(this.db, id, documentId);
  }

  async completeIntentForPostAcceptOwner(
    id: string,
    documentId: string,
    claimId: string
  ): Promise<boolean> {
    return completeIntentForPostAcceptOwnerRepository(this.db, id, documentId, claimId);
  }

  async markIntentPaid(
    id: string,
    expectedLinkId: number,
    donorPhone: string | null = null,
    direccionComplemento: string | null = null
  ): Promise<void> {
    return markIntentPaidRepository(this.db, id, expectedLinkId, donorPhone, direccionComplemento);
  }

  async switchIntentToN1co(
    id: string,
    link: { orderId: number; orderCode: string; paymentLinkUrl: string },
    now: string
  ): Promise<DonationIntentRecord | null> {
    return switchIntentToN1coRepository(this.db, id, link, now);
  }

  async markN1coIntentPaid(id: string, expectedOrderId: number, donorPhone: string | null, now: string): Promise<void> {
    return markN1coIntentPaidRepository(this.db, id, expectedOrderId, donorPhone, now);
  }

  async observeN1coPaid(id: string, expectedOrderId: number, now: string): Promise<string | null> {
    return observeN1coPaidRepository(this.db, id, expectedOrderId, now);
  }

  async listIntentsForN1coReconciliation(
    createdAfter: string,
    checkedBefore: string,
    limit = DONATION_INTENT_RECONCILIATION_SWEEP_LIMIT
  ): Promise<DonationIntentRecord[]> {
    return listIntentsForN1coReconciliationRepository(this.db, createdAfter, checkedBefore, limit);
  }

  async claimN1coCheck(id: string, checkedAt: string, checkedBefore: string): Promise<boolean> {
    return claimN1coCheckRepository(this.db, id, checkedAt, checkedBefore);
  }

  async listIntentsForWompiReconciliation(
    createdAfter: string,
    checkedBefore: string,
    limit = DONATION_INTENT_RECONCILIATION_SWEEP_LIMIT
  ): Promise<Array<Pick<DonationIntentRecord, "id" | "wompi_id_enlace" | "amount_cents" | "status" | "gift_type" | "updated_at">>> {
    return listIntentsForWompiReconciliationRepository(
      this.db,
      createdAfter,
      checkedBefore,
      limit
    );
  }

  async touchIntentWompiReconciliationCheck(
    id: string,
    expectedLinkId: number,
    observedUpdatedAt: string,
    checkedAt: string
  ): Promise<boolean> {
    return touchIntentWompiReconciliationCheckRepository(
      this.db,
      id,
      expectedLinkId,
      observedUpdatedAt,
      checkedAt
    );
  }

  async listIntentsExpiringBefore(
    nowIso: string,
    limit = DONATION_INTENT_EXPIRY_SWEEP_LIMIT
  ): Promise<Array<Pick<DonationIntentRecord, "id" | "wompi_id_enlace" | "amount_cents" | "status" | "gift_type">>> {
    return listIntentsExpiringBeforeRepository(this.db, nowIso, limit);
  }

  async expireDonationIntentsByIds(ids: string[], updatedAt: string): Promise<void> {
    return expireDonationIntentsByIdsRepository(this.db, ids, updatedAt);
  }

  async getCompletedIntentForDocument(documentId: string): Promise<{ id: string; gift_purpose: string | null } | null> {
    return getCompletedIntentForDocumentRepository(this.db, documentId);
  }

  async hasAuditAction(action: string, entityType: string, entityId: string): Promise<boolean> {
    return hasAuditActionRepository(this.db, action, entityType, entityId);
  }

  async nextControlSequence(environment: Ambiente, controlPrefix: string, fecEmi: string): Promise<number> {
    return nextControlSequenceRepository(this.db, environment, controlPrefix, fecEmi);
  }

  async createDteDocument(input: {
    wompiEventId?: string | null;
    environment: Ambiente;
    codigoGeneracion: string;
    numeroControl: string;
    plainJson: Record<string, unknown>;
    donorEmail: string | null;
    donorName: string | null;
    amountCents: number;
    issuedAt: string;
    status?: string;
    contingencyPeriodId?: string | null;
  }): Promise<DteDocumentRecord> {
    return createDteDocumentRepository(this.db, this as unknown as DteDocumentHost, input);
  }

  async findLiveDteDocumentByPaymentReference(
    environment: Ambiente,
    descDocumento: string,
    detalleDocumento: string
  ): Promise<Pick<DteDocumentRecord, "id" | "numero_control" | "status"> | null> {
    return findLiveDteDocumentByPaymentReferenceRepository(this.db, environment, descDocumento, detalleDocumento);
  }

  async createClaimedWompiDteDocument(input: {
    wompiEventId: string;
    issuanceClaimId: string;
    environment: Ambiente;
    codigoGeneracion: string;
    numeroControl: string;
    plainJson: Record<string, unknown>;
    donorEmail: string | null;
    donorName: string | null;
    amountCents: number;
    issuedAt: string;
  }): Promise<DteDocumentRecord | null> {
    return createClaimedWompiDteDocumentRepository(
      this.db,
      this as unknown as DteDocumentHost,
      input
    );
  }

  async markWompiDocumentCreated(wompiEventId: string, documentId: string): Promise<void> {
    return markWompiDocumentCreatedRepository(this.db, wompiEventId, documentId);
  }

  async markWompiEventProcessed(id: string): Promise<void> {
    return markWompiEventProcessedRepository(this.db, id);
  }

  async quarantineWompiIntentBinding(input: {
    wompiEventId: string;
    intentId: string;
    reason: string;
    expectedLinkId: number | null;
    payloadLinkId: number | null;
  }): Promise<void> {
    return quarantineWompiIntentBindingRepository(this.db, input);
  }

  async getDteDocument(id: string): Promise<DteDocumentRecord | null> {
    return getDteDocumentRepository(this.db, id);
  }

  async getDteDocumentByWompiEvent(id: string): Promise<DteDocumentRecord | null> {
    return getDteDocumentByWompiEventRepository(this.db, id);
  }

  async getLatestReceiptEmailDelivery(documentId: string): Promise<ReceiptEmailDeliveryState | null> {
    return getLatestReceiptEmailDeliveryRepository(this.db, documentId);
  }

  async getFailedWompiFiscalCorrectionForDocument(
    documentId: string
  ): Promise<FailedWompiFiscalCorrectionSummary | null> {
    return getFailedWompiFiscalCorrectionForDocumentRepository(this.db, documentId);
  }

  async listDteDocuments(params: {
    status?: string | null;
    attention?: "failures" | null;
    q?: string | null;
    limit?: number;
    cursor?: string | null;
  } = {}): Promise<DteDocumentListPage> {
    return listDteDocumentsRepository(this.db, params);
  }

  async listDonors(filters: DonorExplorerFilters): Promise<DonorExplorerPage> {
    return listDonorsRepository(this.db, filters);
  }

  async listDonations(filters: DonationLedgerFilters): Promise<DonationLedgerPage> {
    return listDonationsRepository(this.db, filters);
  }

  // Earliest issued document's created_at, used by the backups panel to bound the
  // expected month range when the archive predates (or is emptier than) the DB.
  // Returns null when there are no documents at all.
  async earliestDteDocumentCreatedAt(): Promise<string | null> {
    return earliestDteDocumentCreatedAtRepository(this.db);
  }

  async listAcceptedDteDocumentsForExport(): Promise<DteDocumentRecord[]> {
    return listAcceptedDteDocumentsForExportRepository(this.db);
  }

  async listAcceptedDocumentsInYear(
    range: { startIso: string; endIso: string },
    cursor: { issuedAt: string; id: string } | null,
    limit = RETENTION_PAGE_SIZE
  ): Promise<DteDocumentRecord[]> {
    return listAcceptedDocumentsInYearRepository(this.db, range, cursor, limit);
  }

  async listAnnualCertificateDonorTargets(
    range: { startIso: string; endIso: string },
    options: {
      afterGroupKey: string | null;
      limit: number;
      search: string | null;
      unsentEmailOnly: boolean;
      year: number;
      groupKey?: string | null;
    }
  ): Promise<AnnualCertificateDonorTarget[]> {
    return listAnnualCertificateDonorTargetsRepository(this.db, range, options);
  }

  async listAnnualCertificateDonorDocuments(
    range: { startIso: string; endIso: string },
    groupKey: string,
    limit: number
  ): Promise<DteDocumentRecord[]> {
    return listAnnualCertificateDonorDocumentsRepository(this.db, range, groupKey, limit);
  }

  async listAcceptedWompiContactRows(
    environment: Ambiente,
    cursor: { issuedAt: string; id: string } | null,
    limit = RETENTION_PAGE_SIZE,
    window?: { startIso: string; endIso: string }
  ): Promise<ContactSourceRow[]> {
    return listAcceptedWompiContactRowsRepository(
      this.db,
      environment,
      cursor,
      limit,
      window
    );
  }

  // ----- Analítica -----
  //
  // Lectores paginados por keyset (mismo estilo que aggregateAnnualDonors) que
  // alimentan las funciones puras de src/worker/services/analytics.ts. Los de
  // documentos filtran por environment y por el rango [startIso, endIso) y traen ambos
  // carriles: el de Wompi y los CDE emitidos a mano (sin wompi_event_id).

  // Documentos emitidos en el rango, de ambos carriles (Wompi y emitidos a mano), con la
  // geografía y el tipo de regalo del intent correlacionado (LEFT JOIN por document_id)
  // proyectados a cada fila para que la función pura no tenga que unir en memoria; un
  // CDE emitido a mano no tiene intent y los lleva en null. Filtra por issued_at y
  // pagina por (issued_at, id).
  async listDocumentsForAnalytics(
    range: { startIso: string; endIso: string },
    environment: Ambiente,
    cursor: { issuedAt: string; id: string } | null,
    limit = RETENTION_PAGE_SIZE
  ): Promise<
    Array<
      Pick<
        DteDocumentRecord,
        "id" | "wompi_event_id" | "environment" | "status" | "donor_email" | "donor_name" | "amount_cents" | "issued_at" | "accepted_at" | "transmission_deferred_at"
      > & { donor_document_key: string | null; direccion_departamento: string | null; direccion_municipio: string | null; donor_pais: string | null; gift_type: string | null }
    >
  > {
    return listDocumentsForAnalyticsRepository(this.db, range, environment, cursor, limit);
  }

  // Intents del carril Wompi creados en el rango, correlacionados a su ambiente vía el
  // documento emitido (intents COMPLETED) o, para los no completados, por el ambiente
  // activo (los intents no guardan environment). Aquí filtramos por environment del
  // documento cuando existe; los intents sin documento se atribuyen a `environment`
  // pasado por el endpoint (el ambiente activo de emisión). Pagina por (created_at, id).
  async listDonationIntentsForAnalytics(
    range: { startIso: string; endIso: string },
    environment: Ambiente,
    cursor: { createdAt: string; id: string } | null,
    limit = RETENTION_PAGE_SIZE
  ): Promise<
    Array<
      Pick<DonationIntentRecord, "id" | "status" | "document_id" | "donor_document" | "gift_type" | "created_at" | "paid_at"> & { direccion_departamento: string | null; donor_pais: string | null }
    >
  > {
    return listDonationIntentsForAnalyticsRepository(this.db, range, environment, cursor, limit);
  }

  // Entregas de correo en el rango, adjuntas a documentos del ambiente pedido (ambos
  // carriles). Pagina por (created_at, id).
  async listEmailDeliveriesForAnalytics(
    range: { startIso: string; endIso: string },
    environment: Ambiente,
    cursor: { createdAt: string; id: string } | null,
    limit = RETENTION_PAGE_SIZE
  ): Promise<Array<{ id: string; document_id: string; status: string; created_at: string }>> {
    return listEmailDeliveriesForAnalyticsRepository(this.db, range, environment, cursor, limit);
  }

  async listStripeGiftsForAnalytics(
    range: { startIso: string; endIso: string },
    cursor: { settledAt: string; id: string } | null,
    limit = RETENTION_PAGE_SIZE
  ): Promise<
    Array<{ id: string; donor_email: string | null; donor_name: string | null; amount_cents: number; settled_at: string; gift_type: string; country: string | null }>
  > {
    return listStripeGiftsForAnalyticsRepository(this.db, range, cursor, limit);
  }

  async sumGivingByChannel(
    range: { startIso: string; endIso: string },
    environment: Ambiente,
    includeStripe: boolean
  ): Promise<GivingChannelTotals> {
    return sumGivingByChannelRepository(this.db, range, environment, includeStripe);
  }

  async updateDocumentSigned(id: string, signedJws: string, expectedStatus: string): Promise<boolean> {
    return updateDocumentSignedRepository(this.db, id, signedJws, expectedStatus);
  }

  async updateClaimedDocumentSigned(
    id: string,
    signedJws: string,
    expectedStatus: string,
    claimId: string
  ): Promise<boolean> {
    return updateClaimedDocumentSignedRepository(
      this.db,
      id,
      signedJws,
      expectedStatus,
      claimId
    );
  }

  async claimDocumentTransmission(id: string, expectedStatus: string, signedJws: string, claimId: string): Promise<boolean> {
    return claimDocumentTransmissionRepository(
      this.db,
      id,
      expectedStatus,
      signedJws,
      claimId
    );
  }

  async claimDocumentInvalidation(id: string, claimId: string): Promise<boolean> {
    return claimDocumentInvalidationRepository(this.db, id, claimId);
  }

  async createAndAttachDocumentInvalidationEvent(input: {
    documentId: string;
    claimId: string;
    environment: Ambiente;
    codigoGeneracion: string;
    plainJson: Record<string, unknown>;
    signedJws: string;
    legalDeadlineAt: string;
    createdBy: string;
  }): Promise<string> {
    return createAndAttachDocumentInvalidationEventRepository(this.db, input);
  }

  async releaseDocumentInvalidationBeforeDispatch(
    documentId: string,
    claimId: string,
    eventId: string,
    reason: string
  ): Promise<boolean> {
    return releaseDocumentInvalidationBeforeDispatchRepository(
      this.db,
      documentId,
      claimId,
      eventId,
      reason
    );
  }

  async completeDocumentInvalidation(input: {
    documentId: string;
    claimId: string;
    eventId: string;
    accepted: boolean;
    sello: string | null;
    mhEstado: string;
    observaciones: string[];
    acceptedAt: string | null;
    actorId: string;
    raw: unknown;
  }): ReturnType<typeof completeDocumentInvalidationRepository> {
    return completeDocumentInvalidationRepository(this.db, input);
  }

  async completeDocumentTransmission(
    id: string,
    claimId: string,
    result: { status: "ACCEPTED" | "REJECTED"; sello: string | null; mhEstado: string; observaciones: string[]; acceptedAt: string | null }
  ): Promise<boolean> {
    return completeDocumentTransmissionRepository(this.db, id, claimId, result);
  }

  async markDocumentFailed(
    id: string,
    claimId: string | null,
    result: { mhEstado: string; observaciones: string[] }
  ): Promise<boolean> {
    return markDocumentFailedRepository(this.db, id, claimId, result);
  }

  async releaseDocumentFiscalOperation(id: string, claimId: string): Promise<boolean> {
    return releaseDocumentFiscalOperationRepository(this.db, id, claimId);
  }

  async markDocumentTransmissionDeferred(id: string, claimId: string, reason: string): Promise<boolean> {
    return markDocumentTransmissionDeferredRepository(this.db, id, claimId, reason);
  }

  async listDeferredTransmissionDocuments(limit = 100): Promise<DteDocumentRecord[]> {
    return listDeferredTransmissionDocumentsRepository(this.db, limit);
  }

  async listOldFiscalClaims(environment: Ambiente): Promise<OldFiscalClaim[]> {
    return listOldFiscalClaimsRepository(this.db, environment);
  }

  async listUnfinalizedCdes(environment: Ambiente): Promise<DteDocumentRecord[]> {
    return listUnfinalizedCdesRepository(this.db, environment);
  }

  async listAcceptedWompiDocumentsMissingFinalization(limit = 100): Promise<DteDocumentRecord[]> {
    return listAcceptedWompiDocumentsMissingFinalizationRepository(this.db, limit);
  }

  async listPendingPostAcceptFinalizations(limit = 100): Promise<DteDocumentRecord[]> {
    return listPendingPostAcceptFinalizationsRepository(this.db, limit);
  }

  async claimDocumentPostAcceptFinalization(id: string, claimId: string): Promise<boolean> {
    return claimDocumentPostAcceptFinalizationRepository(this.db, id, claimId);
  }

  async markDocumentPostAcceptEmailDispatchStarted(id: string, claimId: string): Promise<boolean> {
    return markDocumentPostAcceptEmailDispatchStartedRepository(this.db, id, claimId);
  }

  async releaseDocumentPostAcceptFinalization(id: string, claimId: string): Promise<boolean> {
    return releaseDocumentPostAcceptFinalizationRepository(this.db, id, claimId);
  }

  async markDocumentPostAcceptFinalized(id: string, claimId: string): Promise<boolean> {
    return markDocumentPostAcceptFinalizedRepository(this.db, id, claimId);
  }

  async hasSentEmail(documentId: string, emailType: string): Promise<boolean> {
    return hasSentEmailRepository(this.db, documentId, emailType);
  }

  async hasHandledEmail(documentId: string, emailType: string, documentStatusAtSend: string): Promise<boolean> {
    return hasHandledEmailRepository(this.db, documentId, emailType, documentStatusAtSend);
  }

  async updateDocumentDonorEmail(id: string, email: string): Promise<boolean> {
    void this.indexDteDocumentById;
    return updateDocumentDonorEmailRepository(
      this.db,
      this as unknown as DteDocumentHost,
      id,
      email
    );
  }

  private async indexDteDocumentById(id: string): Promise<void> {
    void this.indexDteDocument;
    return indexDteDocumentByIdRepository(this as unknown as DteDocumentHost, id);
  }

  private async indexDteDocument(record: DteDocumentRecord): Promise<void> {
    return indexDteDocumentRepository(this.db, record);
  }
  async createAudit(input: {
    actorType?: "SYSTEM" | "USER";
    actorId?: string | null;
    action: string;
    entityType: string;
    entityId: string;
    summary: string;
    metadata?: unknown;
    // Explicit overrides win over the request-scoped context injected at construction;
    // callers rarely need them since handleApi/webhook inject the context once.
    actorIp?: string | null;
    actorContext?: unknown;
    rateLimitClaimId?: string | null;
  }): Promise<void> {
    return createAuditRepository(this.db, this.auditContext, input);
  }

  async getLatestRetentionExportCompletionAudit(
    month: string
  ): Promise<RetentionExportCompletionAudit | null> {
    return getLatestRetentionExportCompletionAuditRepository(this.db, month);
  }

  async ensurePostAcceptAudit(input: {
    auditId: string;
    documentId: string;
    claimId: string;
    action: string;
    entityType: string;
    entityId: string;
    summary: string;
    metadata?: unknown;
  }): Promise<boolean> {
    return ensurePostAcceptAuditRepository(
      this.db,
      this.auditContext,
      input
    );
  }

  async createAuditIfAbsent(input: {
    actorType?: "SYSTEM" | "USER";
    actorId?: string | null;
    action: string;
    entityType: string;
    entityId: string;
    summary: string;
    metadata?: unknown;
    actorIp?: string | null;
    actorContext?: unknown;
  }): Promise<boolean> {
    return createAuditIfAbsentRepository(
      this.db,
      this.auditContext,
      input
    );
  }

  async listAudit(entityType?: string, entityId?: string): Promise<Array<Record<string, unknown>>> {
    return listAuditRepository(this.db, entityType, entityId);
  }

  async listAuditPage(cursor: { createdAt: string; id: string } | null, limit: number): Promise<Array<Record<string, unknown>>> {
    return listAuditPageRepository(this.db, cursor, limit);
  }

  // Lectura histórica: la emisión en contingencia se eliminó (el Anexo del evento
  // de contingencia, campo 35, excluye el tipo 15/CDE), y la migración 0014 cierra
  // los periodos que quedaron abiertos — esto existe para la vista de historial.
  async getOpenContingency(environment?: Ambiente): Promise<Record<string, unknown> | null> {
    return getOpenContingencyRepository(this.db, environment);
  }

  async listContingencyPeriods(limit = 20): Promise<Array<Record<string, unknown>>> {
    return listContingencyPeriodsRepository(this.db, limit);
  }

  async listContingencyDocuments(periodId: string): Promise<DteDocumentRecord[]> {
    return listContingencyDocumentsRepository(this.db, periodId);
  }

  async listContingencyBatches(periodId?: string): Promise<ContingencyBatchRecord[]> {
    return listContingencyBatchesRepository(this.db, periodId);
  }

  async listContingencyBatchLines(input: { periodId?: string; batchId?: string } = {}): Promise<ContingencyBatchLineRecord[]> {
    return listContingencyBatchLinesRepository(this.db, input);
  }

  async listDteEventsByType(eventType: "INVALIDACION" | "CONTINGENCIA", limit = 20): Promise<Array<Record<string, unknown>>> {
    return listDteEventsByTypeRepository(this.db, eventType, limit);
  }

  // Claim one receipt type before contacting the external provider. A current
  // PENDING claim and SENT evidence both block a competing delivery. Only a FAILED
  // outcome explicitly proven retry-safe, or a stale pre-dispatch PENDING claim,
  // reuses the same row and provider identity. Legacy and post-dispatch PENDING rows
  // remain blocked for manual review because provider acceptance is unknown.
  async claimEmailDelivery(input: {
    documentId: string;
    toEmail: string;
    emailType: string;
    documentStatusAtSend: string;
  }): Promise<{ id: string; idempotencyKey: string; claimToken: string } | null> {
    return claimEmailDeliveryRepository(this.db, input);
  }

  // One resendRequestId represents one deliberate operator action. Repeated HTTP
  // requests reuse its row and provider identity; a new operator action uses a new
  // request ID. Only proven NOT_SENT failures or stale pre-dispatch work can reclaim
  // the row. SENT is a successful duplicate, while ambiguous work requires review.
  async claimManualEmailDelivery(input: {
    documentId: string;
    toEmail: string;
    emailType: string;
    documentStatusAtSend: string;
    resendRequestId: string;
  }): Promise<ManualEmailDeliveryClaim> {
    return claimManualEmailDeliveryRepository(this.db, input);
  }

  async listOwedInvalidationNotices(
    options: Parameters<typeof listOwedInvalidationNoticesRepository>[1]
  ): ReturnType<typeof listOwedInvalidationNoticesRepository> {
    return listOwedInvalidationNoticesRepository(this.db, options);
  }

  async markEmailDeliveryDispatchStarted(id: string, claimToken: string): Promise<boolean> {
    return markEmailDeliveryDispatchStartedRepository(this.db, id, claimToken);
  }

  async discardUnsentEmailDelivery(id: string, claimToken: string): Promise<void> {
    return discardUnsentEmailDeliveryRepository(this.db, id, claimToken);
  }

  // Finalize the exact PENDING row won above. This deliberately updates instead of
  // appending a second delivery row, keeping the claim and its outcome one evidence
  // record even when the provider fails.
  async finalizeEmailDeliveryClaim(
    id: string,
    claimToken: string,
    input: {
      status: "SENT" | "FAILED";
      providerResponse?: unknown;
      emailType: string;
      documentStatusAtSend: string;
      templateVersion?: string | null;
      pdfRendererVersion?: string | null;
      pdfSha256?: string | null;
      dteJsonSha256?: string | null;
      providerDeliveryId?: string | null;
      outcomeClass?: EmailDeliveryOutcomeClass | null;
      failureCode?: string | null;
      retrySafe?: boolean;
    }
  ): Promise<void> {
    return finalizeEmailDeliveryClaimRepository(this.db, id, claimToken, input);
  }

  // Rol del usuario objetivo para los guards de gestión de usuarios (un ADMIN nunca
  // toca a un OWNER). Null cuando el usuario no existe.
  async getUserRole(id: string): Promise<string | null> {
    return getUserRoleRepository(this.db, id);
  }

  async listUsers(): Promise<Array<Record<string, unknown>>> {
    return listUsersRepository(this.db);
  }

  async countUsers(): Promise<number> {
    return countUsersRepository(this.db);
  }

  async createInitialOwner(input: { email: string; name: string; passwordHash: string; passwordSalt: string }): Promise<Record<string, unknown> | null> {
    return createInitialOwnerRepository(this.db, input);
  }

  async createUser(input: { email: string; name: string; role: string; passwordHash: string; passwordSalt: string }): Promise<Record<string, unknown>> {
    return createUserRepository(this.db, input);
  }

  async getUserForLogin(email: string): Promise<Record<string, string> | null> {
    return getUserForLoginRepository(this.db, email);
  }

  async claimDonationIntentRateLimit(
    keyHash: string,
    clientIp: string,
    now: string,
    cutoff: string,
    expiresAt: string,
    limit: number
  ): Promise<string | null> {
    return claimDonationIntentRateLimitRepository(
      this.db,
      keyHash,
      clientIp,
      now,
      cutoff,
      expiresAt,
      limit
    );
  }

  async claimProviderCreationBudget(
    input: Parameters<typeof claimProviderCreationBudgetRepository>[1]
  ): ReturnType<typeof claimProviderCreationBudgetRepository> {
    return claimProviderCreationBudgetRepository(this.db, input);
  }

  async releaseUnusedProviderCreationClaim(id: string): Promise<void> {
    return releaseUnusedProviderCreationClaimRepository(this.db, id);
  }

  async releaseUnusedDonationIntentRateLimitClaim(id: string): Promise<void> {
    return releaseUnusedDonationIntentRateLimitClaimRepository(this.db, id);
  }

  async claimStripeProviderRecoveryRead(
    input: Parameters<typeof claimStripeProviderRecoveryReadRepository>[1]
  ) {
    return claimStripeProviderRecoveryReadRepository(this.db, input);
  }

  async finalizeStripeProviderRecoveryRead(
    input: Parameters<typeof finalizeStripeProviderRecoveryReadRepository>[1]
  ): Promise<void> {
    return finalizeStripeProviderRecoveryReadRepository(this.db, input);
  }

  async claimDonationDatosRateLimit(
    keyHash: string,
    now: string,
    cutoff: string,
    expiresAt: string,
    limit: number
  ): Promise<string | null> {
    return claimDonationDatosRateLimitRepository(
      this.db,
      keyHash,
      now,
      cutoff,
      expiresAt,
      limit
    );
  }

  async claimStripePortalRateLimit(
    input: Parameters<typeof claimStripePortalRateLimitRepository>[1]
  ): Promise<string | null> {
    return claimStripePortalRateLimitRepository(this.db, input);
  }

  async claimPasswordResetBudgets(
    pairKeyHash: string,
    accountKeyHash: string,
    accountId: string,
    now: string,
    cutoff: string,
    expiresAt: string,
    pairLimit: number,
    accountLimit: number
  ): Promise<string | null> {
    return claimPasswordResetBudgetsRepository(
      this.db,
      pairKeyHash,
      accountKeyHash,
      accountId,
      now,
      cutoff,
      expiresAt,
      pairLimit,
      accountLimit
    );
  }

  async claimLoginAttempt(
    keyHash: string,
    now: string,
    cutoff: string,
    expiresAt: string,
    limit: number
  ): Promise<boolean> {
    return claimLoginAttemptRepository(
      this.db,
      keyHash,
      now,
      cutoff,
      expiresAt,
      limit
    );
  }

  async claimLoginGuess(
    input: Parameters<typeof claimLoginGuessRepository>[1]
  ): Promise<{ id: string; accountFailures: number } | null> {
    return claimLoginGuessRepository(this.db, input);
  }

  async releaseLoginGuess(id: string): Promise<void> {
    return releaseLoginGuessRepository(this.db, id);
  }

  async recordLoginFailure(guess: { id: string; email: string; summary: string }): Promise<void> {
    return recordLoginFailureRepository(this.db, this.auditContext, guess);
  }

  async deleteExpiredLoginRateLimits(now: string): Promise<void> {
    return deleteExpiredLoginRateLimitsRepository(this.db, now);
  }

  async deleteExpiredSecurityRateLimitClaims(now: string): Promise<void> {
    return deleteExpiredSecurityRateLimitClaimsRepository(this.db, now);
  }

  async createSessionIfCredentialsCurrent(input: {
    userId: string;
    expectedPasswordHash: string;
    expectedPasswordSalt: string;
    expectedEmail: string;
    expectedAuthGeneration: number;
    tokenHash: string;
    expiresAt: string;
  }): Promise<boolean> {
    return createSessionIfCredentialsCurrentRepository(this.db, input);
  }

  async createLoginStepUpChallenge(
    input: Parameters<typeof createLoginStepUpChallengeRepository>[1]
  ): Promise<string | null> {
    return createLoginStepUpChallengeRepository(this.db, input);
  }

  async consumeLoginStepUpChallenge(
    input: Parameters<typeof consumeLoginStepUpChallengeRepository>[1]
  ): ReturnType<typeof consumeLoginStepUpChallengeRepository> {
    return consumeLoginStepUpChallengeRepository(this.db, input);
  }

  async incrementLoginStepUpFailure(
    input: Parameters<typeof incrementLoginStepUpFailureRepository>[1]
  ): Promise<boolean> {
    return incrementLoginStepUpFailureRepository(this.db, input);
  }

  async invalidateLoginStepUpChallenge(
    challengeId: string,
    continuationTokenHash: string,
    invalidatedAt: string
  ): Promise<void> {
    return invalidateLoginStepUpChallengeRepository(
      this.db,
      challengeId,
      continuationTokenHash,
      invalidatedAt
    );
  }

  async deleteExpiredLoginStepUpChallenges(now: string): Promise<void> {
    return deleteExpiredLoginStepUpChallengesRepository(this.db, now);
  }

  async getSessionUser(tokenHash: string): Promise<Record<string, string> | null> {
    return getSessionUserRepository(this.db, tokenHash);
  }

  async revokeSession(tokenHash: string): Promise<void> {
    return revokeSessionRepository(this.db, tokenHash);
  }

  async updateUser(
    id: string,
    input: { role?: string; disabled?: boolean; name?: string; email?: string },
    allowOwnerTarget = false
  ): Promise<Record<string, unknown>> {
    return updateUserRepository(this.db, this, id, input, allowOwnerTarget);
  }

  async listStalledApprovedWompiEvents(cutoffIso: string): Promise<Array<Record<string, unknown>>> {
    return listStalledApprovedWompiEventsRepository(this.db, cutoffIso);
  }

  async countAuditEntries(action: string, entityId: string): Promise<number> {
    return countAuditEntriesRepository(this.db, action, entityId);
  }

  async claimOperationalAlertDelivery(input: {
    kind: string;
    entityType: string;
    entityId: string;
    incidentId: string;
    channel: "email";
    targetKey: string;
  }): Promise<OperationalAlertDeliveryClaim> {
    return claimOperationalAlertDeliveryRepository(this.db, input);
  }

  async markOperationalAlertDispatchStarted(
    id: string,
    claimToken: string
  ): Promise<boolean> {
    return markOperationalAlertDispatchStartedRepository(this.db, id, claimToken);
  }

  async finalizeOperationalAlertDelivery(
    id: string,
    claimToken: string,
    input: {
      status: "SENT" | "FAILED";
      outcomeClass?: EmailDeliveryOutcomeClass | null;
      failureCode?: string | null;
      retrySafe?: boolean;
    }
  ): Promise<void> {
    return finalizeOperationalAlertDeliveryRepository(this.db, id, claimToken, input);
  }

  async countAuditEntriesSince(action: string, entityId: string, sinceIso: string): Promise<number> {
    return countAuditEntriesSinceRepository(this.db, action, entityId, sinceIso);
  }

  async listRowsCreatedBetween(
    table: RetentionTable,
    range: { startIso: string; endIso: string },
    cursor: RetentionCursor | null,
    limit = RETENTION_PAGE_SIZE
  ): Promise<Array<Record<string, unknown>>> {
    return listRowsCreatedBetweenRepository(this.db, table, range, cursor, limit);
  }

  async captureStripeRetentionFence(): Promise<StripeRetentionFence> {
    return captureStripeRetentionFenceRepository(this.db);
  }

  async listAllRowsPaged(
    table: RetentionSnapshotTable,
    cursor: RetentionCursor | StripeRetentionCursor | null,
    limit = RETENTION_PAGE_SIZE,
    stripeFence?: StripeRetentionFence
  ): Promise<Array<Record<string, unknown>>> {
    return listAllRowsPagedRepository(this.db, table, cursor, limit, stripeFence);
  }

  async listDocumentSequencesPaged(
    cursor: DocumentSequenceRetentionCursor | null,
    limit = RETENTION_PAGE_SIZE
  ): Promise<Array<Record<string, unknown>>> {
    return listDocumentSequencesPagedRepository(this.db, cursor, limit);
  }

  async createPasswordResetToken(
    userId: string,
    tokenHash: string,
    expiresAt: string,
    expectedEmail: string,
    expectedAuthGeneration: number,
    expectedPasswordHash: string,
    expectedPasswordSalt: string
  ): Promise<string | null> {
    return createPasswordResetTokenRepository(
      this.db,
      userId,
      tokenHash,
      expiresAt,
      expectedEmail,
      expectedAuthGeneration,
      expectedPasswordHash,
      expectedPasswordSalt
    );
  }

  async invalidatePasswordResetToken(id: string): Promise<void> {
    return invalidatePasswordResetTokenRepository(this.db, id);
  }

  async getActivePasswordResetUser(tokenHash: string): Promise<Record<string, string> | null> {
    return getActivePasswordResetUserRepository(this.db, tokenHash);
  }

  async resetPasswordWithToken(
    userId: string,
    tokenHash: string,
    passwordHash: string,
    passwordSalt: string
  ): Promise<boolean> {
    return resetPasswordWithTokenRepository(
      this.db,
      userId,
      tokenHash,
      passwordHash,
      passwordSalt
    );
  }

  async setUserPassword(
    userId: string,
    passwordHash: string,
    passwordSalt: string,
    allowOwnerTarget = false
  ): Promise<boolean> {
    return setUserPasswordRepository(
      this.db,
      this,
      userId,
      passwordHash,
      passwordSalt,
      allowOwnerTarget
    );
  }

  // Opportunistic PBKDF2 rehash on successful login. Unlike setUserPassword this does
  // NOT revoke sessions — the credential is unchanged, only its stored encoding. The
  // update is compare-and-swap guarded so a stale login cannot overwrite a concurrent
  // password reset/change that landed after verification.
  async updateUserPasswordHashIfCurrent(
    userId: string,
    currentPasswordHash: string,
    currentPasswordSalt: string,
    passwordHash: string,
    passwordSalt: string
  ): Promise<boolean> {
    return updateUserPasswordHashIfCurrentRepository(
      this.db,
      userId,
      currentPasswordHash,
      currentPasswordSalt,
      passwordHash,
      passwordSalt
    );
  }
}
