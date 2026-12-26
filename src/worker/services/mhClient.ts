import { isMockMode, mhEndpoint, requireSecret, resolveMhTestAuthFallbackEndpoint } from "../config";
import type { Ambiente, Env, MhResponse } from "../types";
import { nowIso } from "../utils/dates";
import { bytesToBase64, utf8Bytes } from "../utils/encoding";
import { generationCode } from "../utils/ids";
import { assertDeploymentAllowsAmbiente } from "./environmentPolicy";
import { logMhSignInRefused, type MhSignInAddress } from "./observability";

const MH_REQUEST_TIMEOUT_MS = 60 * 1000;
const MH_REDACTION = "[REDACTED]";
const MH_TOKEN_TYPE = "Bearer";
const MH_REFUSAL_MESSAGE_LENGTH = 200;
const MH_REFUSAL_READ_TIMEOUT_MS = 3 * 1000;
// Shorter than this, the letters of a credential could be part of an ordinary word.
const MH_DISGUISED_ECHO_MIN_LENGTH = 6;
const MH_SIGN_IN_ADDRESS_NAMES: Record<MhSignInAddress, string> = {
  test: "pruebas",
  central: "central",
  production: "producción"
};
const PUBLIC_INDETERMINATE_ESTADOS = new Set([
  "ACEPTADO",
  "NO PROCESADO",
  "PROCESADO",
  "RECIBIDO",
  "RECHAZADO"
]);

export class MhClient {
  constructor(private readonly env: Env) {}

  async transmitDte(input: { ambiente: Ambiente; version: number; tipoDte: string; codigoGeneracion: string; signedJws: string }): Promise<MhResponse> {
    assertDeploymentAllowsAmbiente(this.env, input.ambiente);
    if (isMockMode(this.env)) {
      return mockAccepted(input.codigoGeneracion);
    }
    const token = await this.getPreDispatchToken(input.ambiente);
    const response = await fetchMh(mhEndpoint(this.env, "recepcion", input.ambiente), {
      method: "POST",
      headers: this.jsonHeaders(token),
      body: JSON.stringify({
        ambiente: input.ambiente,
        idEnvio: Date.now(),
        version: input.version,
        tipoDte: input.tipoDte,
        codigoGeneracion: input.codigoGeneracion,
        documento: input.signedJws
      })
    });
    return parseMhResponse(response, this.providerRedactions(input.ambiente, token));
  }

  async transmitInvalidacion(input: { ambiente: Ambiente; version: number; signedJws: string }): Promise<MhResponse> {
    assertDeploymentAllowsAmbiente(this.env, input.ambiente);
    if (isMockMode(this.env)) {
      return mockAccepted(generationCode());
    }
    const token = await this.getPreDispatchToken(input.ambiente);
    const response = await fetchMh(mhEndpoint(this.env, "anulacion", input.ambiente), {
      method: "POST",
      headers: this.jsonHeaders(token),
      body: JSON.stringify({
        ambiente: input.ambiente,
        idEnvio: Date.now(),
        version: input.version,
        documento: input.signedJws
      })
    });
    return parseMhResponse(response, this.providerRedactions(input.ambiente, token));
  }

  // Los métodos de contingencia (evento y lotes) se eliminaron: el Anexo de
  // validaciones del evento de contingencia (campo 35) excluye el tipo 15 (CDE),
  // por lo que este emisor nunca transmite en esa modalidad.

  private async getToken(ambiente: Ambiente): Promise<string> {
    const cached = await this.env.DB.prepare("SELECT token, token_type, expires_at FROM mh_tokens WHERE environment = ?")
      .bind(ambiente)
      .first<{ token: string; token_type: string; expires_at: string }>();
    if (cached && new Date(cached.expires_at).getTime() > Date.now() + 5 * 60 * 1000) {
      return cached.token;
    }

    const refusals: MhSignInRefusal[] = [];
    let token: string;
    try {
      token = await this.signIn(ambiente, refusals);
    } catch (error) {
      for (const { address, status, code } of refusals) {
        logMhSignInRefused(this.env, { address, status, code });
      }
      throw withMhRefusals(error, refusals);
    }
    const expiresAt = new Date(Date.now() + 23 * 60 * 60 * 1000).toISOString();
    await this.env.DB.prepare(
      `INSERT INTO mh_tokens (environment, token, token_type, expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(environment) DO UPDATE SET token = excluded.token, token_type = excluded.token_type, expires_at = excluded.expires_at, updated_at = excluded.updated_at`
    )
      .bind(ambiente, token, MH_TOKEN_TYPE, expiresAt, nowIso())
      .run();
    return token;
  }

  /** Asks MH for a token, and leaves in `refusals` each answer that brought none. */
  private async signIn(ambiente: Ambiente, refusals: MhSignInRefusal[]): Promise<string> {
    const credentials = this.credentials(ambiente);
    const primaryAuthUrl = mhEndpoint(this.env, "auth", ambiente);
    let data = await this.authenticate(ambiente === "01" ? "production" : "test", primaryAuthUrl, credentials, refusals);
    let token = data.body?.token;

    // Some Ministerio de Hacienda test accounts are provisioned through the central auth service while still transmitting to TEST endpoints.
    if (!token && ambiente === "00" && isInvalidCredentials(data)) {
      const fallbackAuthUrl = resolveMhTestAuthFallbackEndpoint(this.env);
      if (fallbackAuthUrl) {
        data = await this.authenticate("central", fallbackAuthUrl, credentials, refusals);
        token = data.body?.token;
      }
    }

    if (!token) {
      throw new Error("La autenticación con el Ministerio de Hacienda no devolvió body.token");
    }
    return token;
  }

  private async getPreDispatchToken(ambiente: Ambiente): Promise<string> {
    try {
      return await this.getToken(ambiente);
    } catch (error) {
      throw new MhPreDispatchError(error instanceof Error ? error.message : String(error), error);
    }
  }

  private async authenticate(
    address: MhSignInAddress,
    url: string,
    credentials: { user: string; password: string },
    refusals: MhSignInRefusal[]
  ): Promise<MhAuthResponse> {
    const form = new URLSearchParams();
    form.set("user", credentials.user);
    form.set("pwd", credentials.password);
    const response = await fetchMh(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": this.env.MH_USER_AGENT ?? "DiezmosSV/1.0"
      },
      body: form
    });
    if (!response.ok) {
      const explained = mhRefusal(address, response.status, await readRefusedAuthResponse(response), credentials);
      if (explained.code || explained.message || refusals.length) refusals.push(explained);
      throw new Error(`Falló la autenticación con el Ministerio de Hacienda (HTTP ${response.status})`);
    }
    const data = await readAuthResponse(response);
    if (!data.body?.token) refusals.push(mhRefusal(address, response.status, data, credentials));
    return data;
  }

  private jsonHeaders(token: string): HeadersInit {
    return {
      Authorization: token,
      "Content-Type": "application/json",
      "User-Agent": this.env.MH_USER_AGENT ?? "DiezmosSV/1.0"
    };
  }

  private credentials(ambiente: Ambiente): { user: string; password: string } {
    if (ambiente === "01") {
      return {
        user: requireSecret(this.env, "MH_USER_PROD"),
        password: requireSecret(this.env, "MH_PASSWORD_PROD")
      };
    }
    return {
      user: requireSecret(this.env, "MH_USER_TEST"),
      password: requireSecret(this.env, "MH_PASSWORD_TEST")
    };
  }

  private providerRedactions(ambiente: Ambiente, authorization: string): string[] {
    const user = ambiente === "01" ? this.env.MH_USER_PROD : this.env.MH_USER_TEST;
    const password = ambiente === "01" ? this.env.MH_PASSWORD_PROD : this.env.MH_PASSWORD_TEST;
    return providerRedactions(user, password, authorization);
  }
}

async function fetchMh(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(MH_REQUEST_TIMEOUT_MS)
    });
  } catch (error) {
    const name = error && typeof error === "object" && "name" in error
      ? String(error.name)
      : "";
    if (name === "AbortError" || name === "TimeoutError") {
      throw new MhUnavailableError("Ministerio de Hacienda no disponible: tiempo de espera agotado");
    }
    throw error;
  }
}

interface MhAuthResponse {
  body?: {
    codigoMsg?: string;
    descripcionMsg?: string;
    token?: string;
  };
  tokenType?: string;
}

async function readAuthResponse(response: Response): Promise<MhAuthResponse> {
  return parseAuthResponse(await response.text());
}

function parseAuthResponse(text: string): MhAuthResponse {
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as MhAuthResponse
      : {};
  } catch {
    return {};
  }
}

// The HTTP status already decided this sign-in. Its body only explains why, so a body that
// breaks or does not end counts as empty.
async function readRefusedAuthResponse(response: Response): Promise<MhAuthResponse> {
  const reader = response.body?.getReader();
  if (!reader) return {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<MhAuthResponse>((resolve) => {
    timer = setTimeout(() => {
      resolve({});
      // Frees the connection. The answer above does not wait for it.
      reader.cancel().catch(() => undefined);
    }, MH_REFUSAL_READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([readText(reader).then(parseAuthResponse), timedOut]);
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

async function readText(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    text += decoder.decode(value, { stream: true });
  }
}

interface MhSignInRefusal {
  address: MhSignInAddress;
  status: number;
  code: string | null;
  message: string | null;
}

function mhRefusal(
  address: MhSignInAddress,
  status: number,
  data: MhAuthResponse,
  { user, password }: { user: string; password: string }
): MhSignInRefusal {
  const codigoMsg: unknown = data.body?.codigoMsg;
  const code = typeof codigoMsg === "string" || typeof codigoMsg === "number" ? String(codigoMsg) : "";
  return {
    address,
    status,
    code: /^\d{3}$/.test(code) ? code : null,
    message: safeRefusalMessage(data.body?.descripcionMsg, [user, password])
  };
}

// MH's own words reach the audit and the admin. A message that repeats a credential is
// dropped whole, and what could be a document number or a token is masked in the others.
// Still open, under 20 characters without a space:
// - part of a credential: a cut-off echo, or what is left around digits masked inside it;
// - letters changed: \u00f1, &ntilde;, &quot;, %F1, ñ in two characters or misread, no accents;
// - other encodings: hexadecimal, encoded three times, reversed;
// - a credential with fewer than MH_DISGUISED_ECHO_MIN_LENGTH letters and digits, unless it
//   comes as written or encoded;
// - personal data that is no credential, such as an e-mail address or a number of 7 digits.
function safeRefusalMessage(value: unknown, credentials: string[]): string | null {
  if (typeof value !== "string") return null;
  const echoes = credentials.flatMap((credential) => credentialEchoes(credential.trim()));
  const lowerCase = value.toLowerCase();
  if (echoes.some((echo) => lowerCase.includes(echo.toLowerCase()))) return null;
  const masked = value
    .replace(/[\p{C}\s]+/gu, " ")
    .replace(/\S{20,}|\d[\d .-]{6,}\d/g, MH_REDACTION);
  // Letters and digits alone also show an echo that is escaped or split.
  const letters = lettersAndDigits(masked);
  const disguised = echoes.map(lettersAndDigits)
    .filter((echo) => echo.length >= MH_DISGUISED_ECHO_MIN_LENGTH);
  if (disguised.some((echo) => letters.includes(echo))) return null;
  return masked.slice(0, MH_REFUSAL_MESSAGE_LENGTH).trim() || null;
}

function credentialEchoes(credential: string): string[] {
  if (!credential) return [];
  return [
    ...providerRedactions(credential, undefined, ""),
    encodeURIComponent(encodeURIComponent(credential)),
    bytesToBase64(utf8Bytes(credential))
  ];
}

function lettersAndDigits(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function withMhRefusals(error: unknown, refusals: MhSignInRefusal[]): unknown {
  if (!refusals.some(({ code, message }) => code || message)) return error;
  const answers = refusals.map(({ address, status, code, message }) =>
    `${MH_SIGN_IN_ADDRESS_NAMES[address]} respondió ${[code, message].filter(Boolean).join(" ") || `HTTP ${status}`}`
  );
  const reason = error instanceof Error ? error.message : String(error);
  return new Error(`${reason} (${answers.join("; ")})`, { cause: error });
}

function isInvalidCredentials(data: MhAuthResponse): boolean {
  return data.body?.codigoMsg === "106";
}

async function parseMhResponse(response: Response, redactions: string[]): Promise<MhResponse> {
  const raw = sanitizeProviderValue(await safeJson(response), redactions);
  const body = raw as Record<string, unknown>;
  const estado = String(body.estado ?? body.status ?? "RECIBIDO");
  const rawSeal = typeof body.selloRecibido === "string" ? body.selloRecibido.trim() : "";
  const selloRecibido = rawSeal || null;
  const observaciones = Array.isArray(body.observaciones) ? body.observaciones.map(String) : [];
  const normalizedEstado = estado.trim().toUpperCase();
  const accepted = (normalizedEstado === "PROCESADO" || normalizedEstado === "ACEPTADO") && selloRecibido !== null;
  const rejected = normalizedEstado === "RECHAZADO" && selloRecibido === null;
  if (!response.ok) {
    if (response.status === 408 || response.status === 429 || (response.status >= 500 && response.status < 600)) {
      throw new MhUnavailableError(`Ministerio de Hacienda no disponible: ${response.status}`);
    }
    // A 3xx/4xx transport status is terminal only when MH supplies its exact,
    // internally consistent rejection verdict. Empty, malformed, accepted-on-error,
    // and contradictory bodies leave the already-dispatched fiscal outcome unknown.
    if (!rejected) {
      throw new MhUnavailableError(
        `Ministerio de Hacienda devolvió un resultado no definitivo: ${publicIndeterminateEstado(normalizedEstado)} (HTTP ${response.status})`
      );
    }
  }
  if (!accepted && !rejected) {
    // A successful HTTP transport is not itself a terminal fiscal verdict. Empty,
    // malformed, contradictory, substring-like (for example NO PROCESADO),
    // intermediate, and undocumented 2xx bodies leave the external outcome unknown.
    // A positive verdict without its required seal is equally non-definitive.
    throw new MhUnavailableError(
      `Ministerio de Hacienda devolvió un resultado no definitivo: ${publicIndeterminateEstado(normalizedEstado)}`
    );
  }
  return {
    accepted: response.ok && accepted,
    estado,
    selloRecibido,
    observaciones,
    raw
  };
}

function providerRedactions(
  user: string | undefined,
  password: string | undefined,
  authorization: string
): string[] {
  const values = new Set<string>();
  for (const credential of [user, password]) {
    addProviderRedactionVariants(values, credential);
  }
  addProviderRedactionVariants(values, authorization);
  const transmittedAuthorization = authorization.replace(/^[ \t]+|[ \t]+$/g, "");
  addProviderRedactionVariants(values, transmittedAuthorization);
  const bearer = transmittedAuthorization.match(/^(Bearer)[ \t]+(.+)$/i);
  const bearerCredential = bearer?.[2]?.replace(/^[ \t]+|[ \t]+$/g, "");
  if (bearer && bearerCredential) {
    addProviderRedactionVariants(values, bearerCredential);
    values.add(`${bearer[1]}%20${bearerCredential}`);
    values.add(`${bearer[1]}+${bearerCredential}`);
  }
  return [...values].filter(Boolean).sort((left, right) => right.length - left.length);
}

function addProviderRedactionVariants(values: Set<string>, value: string | undefined): void {
  if (!value) return;
  values.add(value);
  values.add(encodeURIComponent(value));
  values.add(new URLSearchParams({ value }).toString().slice("value=".length));
}

function sanitizeProviderValue(value: unknown, redactions: string[]): unknown {
  if (typeof value === "string") {
    return sanitizeProviderText(value, redactions);
  }
  if (
    (typeof value === "number" && Number.isFinite(value))
    || typeof value === "boolean"
  ) {
    return redactions.includes(String(value)) ? MH_REDACTION : value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeProviderValue(entry, redactions));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        sanitizeProviderText(key, redactions),
        sanitizeProviderValue(entry, redactions)
      ])
    );
  }
  return value;
}

function sanitizeProviderText(value: string, redactions: string[]): string {
  let sanitized = value;
  for (const secret of redactions) {
    sanitized = sanitized.split(secret).join(MH_REDACTION);
  }
  return sanitized;
}

function publicIndeterminateEstado(normalizedEstado: string): string {
  return PUBLIC_INDETERMINATE_ESTADOS.has(normalizedEstado)
    ? normalizedEstado
    : "ESTADO_NO_RECONOCIDO";
}

async function safeJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

function mockAccepted(codigoGeneracion: string): MhResponse {
  const compact = codigoGeneracion.replace(/-/g, "").toUpperCase();
  const sello = `MOCK${compact}${"0".repeat(40)}`.slice(0, 40);
  return {
    accepted: true,
    estado: "PROCESADO",
    selloRecibido: sello,
    observaciones: [],
    raw: { mock: true }
  };
}

export class MhUnavailableError extends Error {
  name = "MhUnavailableError";
}

// Only this error proves that the fiscal POST was never attempted. Once fetch()
// starts, transport failures and retryable HTTP responses are outcome-ambiguous:
// MH may have processed the legal document, so callers must retain their claim.
export class MhPreDispatchError extends Error {
  name = "MhPreDispatchError";

  constructor(message: string, readonly cause: unknown) {
    super(message);
  }
}
