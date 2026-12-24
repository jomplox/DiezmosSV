import type { Repository } from "../storage/repository";
import type { Ambiente, Env, MhResponse } from "../types";
import { nowIso } from "../utils/dates";
import { MhClient, MhPreDispatchError } from "./mhClient";

export type MhDispatch =
  // MH ruled. The verdict is stored and the claim is gone.
  | { outcome: "accepted" | "rejected"; result: MhResponse }
  // The CDE is not this caller's. `sent` tells whether that showed before MH got it, or only
  // when MH's verdict could not be stored: then the verdict is dropped.
  | { outcome: "claimLost"; sent: boolean }
  // MH never got the CDE. The claim is still held, and the caller must dispose of it.
  | { outcome: "notSent"; error: MhPreDispatchError }
  // MH may have the CDE. The claim stays held, so that nothing sends it again.
  | { outcome: "unknown"; error: unknown };

/**
 * Sends a signed CDE to MH under a claim on its row, and stores the verdict.
 *
 * It takes the claim from `expectedStatus`, unless the caller already holds it. Whatever it
 * throws comes from taking the claim or from `beforeDispatch`, the caller's last word before
 * MH: nothing was sent.
 */
export async function dispatchToMh(
  env: Env,
  repo: Repository,
  { cde, claim, beforeDispatch }: {
    cde: { id: string; ambiente: Ambiente; tipoDte: string; codigoGeneracion: string; signedJws: string };
    claim: { id: string; expectedStatus: string } | { id: string; alreadyHeld: true };
    beforeDispatch?: () => Promise<void>;
  }
): Promise<MhDispatch> {
  const { id, ...transmission } = cde;
  if (
    !("alreadyHeld" in claim)
    && !(await repo.claimDocumentTransmission(id, claim.expectedStatus, cde.signedJws, claim.id))
  ) {
    return { outcome: "claimLost", sent: false };
  }
  await beforeDispatch?.();
  try {
    const result = await new MhClient(env).transmitDte({ ...transmission, version: 2 });
    const stored = await repo.completeDocumentTransmission(id, claim.id, {
      status: result.accepted ? "ACCEPTED" : "REJECTED",
      sello: result.selloRecibido,
      mhEstado: result.estado,
      observaciones: result.observaciones,
      acceptedAt: result.accepted ? nowIso() : null
    });
    return stored
      ? { outcome: result.accepted ? "accepted" : "rejected", result }
      : { outcome: "claimLost", sent: true };
  } catch (error) {
    return error instanceof MhPreDispatchError
      ? { outcome: "notSent", error }
      : { outcome: "unknown", error };
  }
}
