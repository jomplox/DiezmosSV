import type { AnnualCertificatePreviewDonor } from "./App";
import type { StripeAnnualStatementPreviewDonor } from "./types";

// What the Worker answers to a send, in either lane.
export interface AnnualSendResult {
  year: number;
  sent: number;
  skipped: number;
  // U.S. lane only: donors whose earlier send is still open.
  held?: number;
  failed: number;
  // Sends whose outcome the provider did not confirm: a person decides them.
  review: number;
  hasMore: boolean;
  nextCursor: string | null;
}

// What differs between the two giving lanes. How a run behaves is annualRun.ts.
export interface AnnualLane<Donor> {
  path: string;
  // Prefix of the busy names, which also puts the lane in runAction's annual-report domain.
  busyName: "certificates" | "stripe-statements";
  donorKey(donor: Donor): string;
  // Why this donor cannot be sent to, null when they can. An empty reason refuses silently.
  refusal(donor: Donor): string | null;
  batchQuestion: string;
  donorQuestion(year: number, donorName: string): string;
  batchSent(result: AnnualSendResult): string;
  donorSent(result: AnnualSendResult, donorName: string): string;
  // What to say when the Worker did not say how a send ended, so that e-mails may have left.
  // Without them the failure shows as it came.
  batchUnconfirmed?: string;
  donorUnconfirmed?(year: string, donorName: string): string;
  batchesOver: string;
  batchesRestarted: string;
}

export const SALVADORAN_LANE: AnnualLane<AnnualCertificatePreviewDonor> = {
  path: "/api/certificates/annual",
  busyName: "certificates",
  donorKey: (donor) => donor.groupKey,
  refusal: (donor) => {
    if (!donor.hasEmail) {
      return "Este donante no tiene correo registrado, por lo que no se le puede enviar la constancia.";
    }
    return donor.dossierTooLarge ? "Demasiados comprobantes para una sola constancia." : null;
  },
  batchQuestion:
    "Se enviará una tanda de hasta 10 constancias a donantes con correo. Podrá continuar si quedan más. ¿Desea continuar?",
  donorQuestion: (year, donorName) => `Se enviará la constancia del año ${year} a ${donorName}. ¿Desea continuar?`,
  batchSent: (result) =>
    `Constancias ${result.year}: ${result.sent} enviadas, ${result.skipped} omitidas, ${result.failed} fallidas, ${result.review} en revisión.` +
    (result.hasMore ? " Quedan donantes por procesar." : " Recorrido completado."),
  donorSent: (result, donorName) =>
    result.sent > 0
      ? `Constancia ${result.year} enviada a ${donorName}.`
      : result.review > 0
        ? `Constancia ${result.year} de ${donorName} en revisión: no se pudo confirmar el envío.`
        : `No se pudo enviar la constancia a ${donorName}.`,
  batchesOver: "El recorrido actual ya terminó. Inicie uno nuevo para volver a revisar el año.",
  batchesRestarted: "Recorrido de constancias reiniciado."
};

export const UNITED_STATES_LANE: AnnualLane<StripeAnnualStatementPreviewDonor> = {
  path: "/api/statements/stripe/annual",
  busyName: "stripe-statements",
  donorKey: (donor) => donor.donorKey,
  refusal: (donor) => (donor.hasEmail ? null : ""),
  batchQuestion: "Se enviará una tanda de hasta 10 constancias de EE. UU. a donantes con correo. ¿Desea continuar?",
  donorQuestion: (year, donorName) =>
    `Se enviará la constancia de EE. UU. del año ${year} a ${donorName}. ¿Desea continuar?`,
  batchSent: (result) =>
    `Constancias de EE. UU. ${result.year}: ${result.sent} enviadas, ${result.skipped} omitidas, ` +
    (result.held ? `${result.held} con otro envío en curso o sin confirmar, ` : "") +
    `${result.failed} fallidas, ${result.review} en revisión.` +
    (result.review > 0 || result.held
      ? " Los correos en revisión, en curso o sin confirmar pudieron haber llegado: no los envíe por su cuenta; contacte a soporte."
      : ""),
  donorSent: (result, donorName) =>
    result.sent > 0
      ? `Constancia de EE. UU. ${result.year} enviada a ${donorName}.`
      : result.review > 0
        ? `Constancia de EE. UU. ${result.year} de ${donorName} en revisión: no se pudo confirmar el envío y el correo pudo haber llegado. ` +
          "No la envíe por su cuenta; contacte a soporte."
        : result.skipped > 0 || result.held
          // The Worker does not say which of these it was.
          ? `Constancia de EE. UU. ${result.year} de ${donorName} omitida: ya enviada, con otro envío en curso o sin confirmar, ` +
            "o con un fallo anterior sin reintento. El correo pudo haber llegado o no. " +
            "No la envíe por su cuenta; si el donante no la tiene, contacte a soporte."
          : `No se pudo enviar la constancia a ${donorName}.`,
  batchUnconfirmed:
    "No se pudo confirmar la tanda de EE. UU.: algunos correos pudieron haber llegado. " +
    "No los envíe por su cuenta. Repita la tanda: lo que ya salió no se vuelve a enviar.",
  donorUnconfirmed: (year, donorName) =>
    `No se pudo confirmar el envío de la constancia de EE. UU. ${year} a ${donorName}: el correo pudo haber llegado. ` +
    "No la envíe por su cuenta; contacte a soporte.",
  batchesOver: "El recorrido de EE. UU. actual ya terminó. Inicie uno nuevo para volver a revisar el año.",
  batchesRestarted: "Recorrido de constancias de EE. UU. reiniciado."
};
