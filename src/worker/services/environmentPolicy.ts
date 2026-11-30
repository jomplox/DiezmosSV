import type { Ambiente, Env } from "../types";
import {
  getEmisorConfig,
  getMhCertificateXml,
  mhEndpoint,
  requireSecret,
  resolveMhTestAuthFallbackEndpoint
} from "../config";
import { assertMhSigningMaterialReady } from "../domain/signer";

type DeploymentAppEnvironment = "local" | "staging" | "production" | "unknown";

// Quick (manual) CDE creation from the panel. "referenced": production issues one only
// for an OWNER and only against a verifiable payment reference, so no fiscal document
// exists without a payment behind it. The advanced caller-controlled CDE endpoints stay
// governed by directGenerationAllowed and remain closed in production.
export type ManualIssuanceMode = "open" | "referenced" | "disabled";

export interface DeploymentEnvironmentPolicy {
  appEnv: DeploymentAppEnvironment;
  allowedAmbiente: Ambiente | null;
  directGenerationAllowed: boolean;
  manualIssuance: ManualIssuanceMode;
}

export class EnvironmentNotAllowedError extends Error {
  readonly code = "environment_not_allowed";

  constructor(
    readonly requestedAmbiente: Ambiente,
    readonly policy: DeploymentEnvironmentPolicy
  ) {
    super(
      policy.allowedAmbiente
        ? `El despliegue ${policy.appEnv} solo permite el ambiente ${policy.allowedAmbiente}.`
        : "Este despliegue no tiene habilitada la emisión fiscal."
    );
    this.name = "EnvironmentNotAllowedError";
  }
}

export class PaymentCollectionDisabledError extends Error {
  readonly code = "payment_collection_disabled";

  constructor(readonly policy: DeploymentEnvironmentPolicy) {
    super("Este despliegue no tiene habilitada la recolección de pagos.");
    this.name = "PaymentCollectionDisabledError";
  }
}

export function deploymentEnvironmentPolicy(env: Pick<Env, "APP_ENV">): DeploymentEnvironmentPolicy {
  const normalized = typeof env.APP_ENV === "string" ? env.APP_ENV.trim().toLowerCase() : undefined;
  if (normalized === "local") {
    return { appEnv: "local", allowedAmbiente: "00", directGenerationAllowed: true, manualIssuance: "open" };
  }
  if (normalized === "staging") {
    return { appEnv: "staging", allowedAmbiente: "00", directGenerationAllowed: true, manualIssuance: "open" };
  }
  if (normalized === "production") {
    return { appEnv: "production", allowedAmbiente: "01", directGenerationAllowed: false, manualIssuance: "referenced" };
  }
  return { appEnv: "unknown", allowedAmbiente: null, directGenerationAllowed: false, manualIssuance: "disabled" };
}

export function assertDeploymentAllowsAmbiente(env: Pick<Env, "APP_ENV">, ambiente: Ambiente): void {
  const policy = deploymentEnvironmentPolicy(env);
  if (policy.allowedAmbiente !== ambiente) {
    throw new EnvironmentNotAllowedError(ambiente, policy);
  }
}

export function assertDeploymentCanCollectPayments(env: Pick<Env, "APP_ENV">): Ambiente {
  const policy = deploymentEnvironmentPolicy(env);
  if (policy.allowedAmbiente === null) {
    throw new PaymentCollectionDisabledError(policy);
  }
  return policy.allowedAmbiente;
}

export async function assertFiscalCollectionReady(env: Env): Promise<Ambiente> {
  const ambiente = assertDeploymentCanCollectPayments(env);
  const emisor = getEmisorConfig(env);
  const credentialLane = ambiente === "01" ? "PROD" : "TEST";
  requireSecret(env, `MH_USER_${credentialLane}` as keyof Env);
  requireSecret(env, `MH_PASSWORD_${credentialLane}` as keyof Env);
  mhEndpoint(env, "auth", ambiente);
  if (ambiente === "00") {
    resolveMhTestAuthFallbackEndpoint(env);
  }
  mhEndpoint(env, "recepcion", ambiente);
  mhEndpoint(env, "anulacion", ambiente);
  const certificate = await assertMhSigningMaterialReady(
    getMhCertificateXml(env),
    requireSecret(env, "MH_CERT_PASSWORD")
  );
  if (digits(emisor.numDocumento) !== digits(certificate.nit)) {
    throw new Error("El NIT del certificado del Ministerio de Hacienda no coincide con el emisor configurado");
  }
  return ambiente;
}

function digits(value: string): string {
  return value.replace(/\D/g, "");
}
