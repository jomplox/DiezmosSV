import { Repository } from "../storage/repository";
import type { LoginStepUpCredentialSnapshot } from "../storage/repository/identity";
import type { Env, LoginSessionResponse, LoginStepUpChallengeResponse } from "../types";
import { addDays, addMinutes, nowIso } from "../utils/dates";
import { base64UrlFromBytes, sha256Hex, utf8Bytes } from "../utils/encoding";
import { hashForStorage, publicUser, verifyPassword, type AuthUser } from "./auth";
import { authThrottleExpiresIso, authThrottleSinceIso, rateLimitKey } from "./authThrottle";
import { loadEmailBranding } from "./branding";
import { EmailService } from "./email";
import { DEFAULT_EMAIL_TEMPLATES } from "./emailTemplates";
import type { AuditRequestContext } from "./requestContext";

// The whole sign-in policy. LOGIN_FAILED audit rows are not only a record: they are what
// the failure limits count, by e-mail and caller IP, together with the guesses still being
// checked. So this module takes the caller, not a Repository, and the address it throttles
// by is the one it writes on every row.

/** Attempts one address may make in a window, whatever the account. */
const IP_ATTEMPT_LIMIT = 60;
/**
 * Failures in a window that throttle an account from the address they came from, and that
 * make any other address prove the e-mail too. A stranger failing from elsewhere therefore
 * cannot lock the owner out. A guess counts as a failure until its password proves right.
 */
const FAILURE_LIMIT = 5;
/** Codes an account may be sent in a window. */
const STEP_UP_ISSUANCE_LIMIT = 5;
const STEP_UP_TTL_MINUTES = 10;
const STEP_UP_MAX_WRONG_CODES = 5;
const STEP_UP_CODE_HASH_DOMAIN = "diezmossv-login-step-up-code-v1";
const STEP_UP_CHALLENGE_ID_PATTERN = /^login_mfa_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STEP_UP_CONTINUATION_PATTERN = /^[A-Za-z0-9_-]{43}$/;

type SignedIn = { kind: "signed-in"; session: LoginSessionResponse };
type Refused = { kind: "refused" };

export type SignInOutcome =
  | SignedIn
  | Refused
  | { kind: "throttled" }
  | { kind: "step-up-issued"; challenge: LoginStepUpChallengeResponse }
  /** Over the account's budget of codes, or the code could not be e-mailed. */
  | { kind: "step-up-unavailable" };

/** What the password was checked against, so a session opens only while it still holds. */
type VerifiedCredentials = LoginStepUpCredentialSnapshot & { user: AuthUser };

/** Its message is the LOGIN_FAILED summary. */
class CredentialsRefusedError extends Error {
  constructor() {
    super("Credenciales inválidas");
  }
}

/**
 * Signs in with the e-mail and password as received. A fault while checking the password,
 * opening the session or issuing the step-up counts as a failed attempt too, and is rethrown.
 */
export async function signIn(
  env: Env,
  attempt: { email: string; password: string; caller: AuditRequestContext }
): Promise<SignInOutcome> {
  const { email, password, caller } = attempt;
  const repo = new Repository(env.DB, caller);
  // Failures are counted under this form; the password is checked for the e-mail as sent.
  const countedEmail = String(email ?? "").trim().toLowerCase();
  const startedAt = nowIso();
  const ipKeyHash = await rateLimitKey(caller.ip);
  const accepted = await repo.claimLoginAttempt(
    ipKeyHash,
    startedAt,
    authThrottleSinceIso(),
    authThrottleExpiresIso(),
    IP_ATTEMPT_LIMIT
  );
  if (!accepted) return { kind: "throttled" };
  const guess = await repo.claimLoginGuess({
    email: countedEmail,
    ip: caller.ip,
    emailKeyHash: await rateLimitKey(countedEmail),
    ipKeyHash,
    now: startedAt,
    cutoff: authThrottleSinceIso(),
    expiresAt: authThrottleExpiresIso(),
    limit: FAILURE_LIMIT
  });
  // Both throttles answer before the account is read or a password derived, so a throttled
  // attempt costs the same whether or not the account exists.
  if (!guess) return { kind: "throttled" };

  let session: LoginSessionResponse;
  try {
    const credentials = await verifyCredentials(repo, email, password);
    await repo.releaseLoginGuess(guess.id);
    if (guess.accountFailures >= FAILURE_LIMIT) {
      return await requireStepUp(env, repo, credentials, startedAt);
    }
    session = await openSession(repo, credentials);
  } catch (error) {
    await repo.recordLoginFailure({
      id: guess.id,
      email: countedEmail,
      summary: error instanceof Error ? error.message : String(error)
    });
    if (error instanceof CredentialsRefusedError) return { kind: "refused" };
    throw error;
  }
  await auditUser(repo, "LOGIN", session.user);
  return { kind: "signed-in", session };
}

/**
 * Finishes a sign-in that `signIn` answered with a step-up. A refusal does not say why, and
 * writes no audit row: the challenge itself counts its wrong codes.
 */
export async function completeStepUp(
  env: Env,
  entry: { challengeId: string; continuationToken: string; code: string; caller: AuditRequestContext }
): Promise<SignedIn | Refused> {
  const repo = new Repository(env.DB, entry.caller);
  const challengeId = entry.challengeId.trim();
  const continuationToken = entry.continuationToken.trim();
  if (
    !STEP_UP_CHALLENGE_ID_PATTERN.test(challengeId)
    || !STEP_UP_CONTINUATION_PATTERN.test(continuationToken)
  ) {
    return { kind: "refused" };
  }
  const now = nowIso();
  const continuationTokenHash = await tokenHash(continuationToken);
  const codeHash = await stepUpCodeHash(continuationToken, entry.code.trim());
  const consumed = await repo.consumeLoginStepUpChallenge({
    challengeId,
    continuationTokenHash,
    codeHash,
    now,
    maxWrongAttempts: STEP_UP_MAX_WRONG_CODES
  });
  if (!consumed) {
    await repo.incrementLoginStepUpFailure({
      challengeId,
      continuationTokenHash,
      submittedCodeHash: codeHash,
      now,
      maxWrongAttempts: STEP_UP_MAX_WRONG_CODES
    });
    return { kind: "refused" };
  }
  const row = await repo.getUserForLogin(consumed.expectedEmail);
  if (!row || row.id !== consumed.userId || row.disabled_at) return { kind: "refused" };
  let session: LoginSessionResponse;
  try {
    session = await openSession(repo, { ...consumed, user: publicUser(row) });
  } catch (error) {
    if (error instanceof CredentialsRefusedError) return { kind: "refused" };
    throw error;
  }
  await auditUser(repo, "LOGIN", session.user);
  return { kind: "signed-in", session };
}

async function verifyCredentials(repo: Repository, email: string, password: string): Promise<VerifiedCredentials> {
  const row = await repo.getUserForLogin(email);
  if (!row || row.disabled_at) {
    await verifyPassword(password, null);
    throw new CredentialsRefusedError();
  }
  const verified = await verifyPassword(password, { hash: row.password_hash, salt: row.password_salt });
  if (!verified.valid) throw new CredentialsRefusedError();
  let expectedPasswordHash = row.password_hash;
  let expectedPasswordSalt = row.password_salt;
  if (verified.needsRehash) {
    // Verify-then-upgrade: rehash the just-proven password into the current versioned
    // format. No policy check — an existing password may predate the current policy.
    const upgraded = await hashForStorage(password, { enforcePolicy: false });
    const upgradedCurrentRow = await repo.updateUserPasswordHashIfCurrent(
      row.id,
      row.password_hash,
      row.password_salt,
      upgraded.hash,
      upgraded.salt
    );
    // The password changed after it was verified, for example by a concurrent reset.
    if (!upgradedCurrentRow) throw new CredentialsRefusedError();
    expectedPasswordHash = upgraded.hash;
    expectedPasswordSalt = upgraded.salt;
  }
  return {
    user: publicUser(row),
    userId: row.id,
    expectedPasswordHash,
    expectedPasswordSalt,
    expectedEmail: row.email,
    expectedAuthGeneration: Number(row.auth_generation ?? 0)
  };
}

async function openSession(repo: Repository, credentials: VerifiedCredentials): Promise<LoginSessionResponse> {
  const token = randomToken();
  const expiresAt = addDays(nowIso(), 1);
  const created = await repo.createSessionIfCredentialsCurrent({
    userId: credentials.userId,
    expectedPasswordHash: credentials.expectedPasswordHash,
    expectedPasswordSalt: credentials.expectedPasswordSalt,
    expectedEmail: credentials.expectedEmail,
    expectedAuthGeneration: credentials.expectedAuthGeneration,
    tokenHash: await tokenHash(token),
    expiresAt
  });
  if (!created) throw new CredentialsRefusedError();
  return { user: credentials.user, token, expiresAt };
}

/** E-mails a code, and undoes the challenge when the code cannot be sent. */
async function requireStepUp(
  env: Env,
  repo: Repository,
  credentials: VerifiedCredentials,
  startedAt: string
): Promise<SignInOutcome> {
  const { user } = credentials;
  const withinBudget = await repo.claimLoginAttempt(
    await rateLimitKey(`login-step-up-issuance-v1:${credentials.userId}:${credentials.expectedAuthGeneration}`),
    startedAt,
    authThrottleSinceIso(),
    authThrottleExpiresIso(),
    STEP_UP_ISSUANCE_LIMIT
  );
  if (!withinBudget) return { kind: "step-up-unavailable" };

  const continuationToken = randomToken();
  const code = randomSixDigitCode();
  const expiresAt = addMinutes(nowIso(), STEP_UP_TTL_MINUTES);
  const continuationTokenHash = await tokenHash(continuationToken);
  const challengeId = await repo.createLoginStepUpChallenge({
    userId: credentials.userId,
    expectedEmail: credentials.expectedEmail,
    expectedAuthGeneration: credentials.expectedAuthGeneration,
    expectedPasswordHash: credentials.expectedPasswordHash,
    expectedPasswordSalt: credentials.expectedPasswordSalt,
    continuationTokenHash,
    codeHash: await stepUpCodeHash(continuationToken, code),
    expiresAt
  });
  if (!challengeId) throw new CredentialsRefusedError();

  try {
    const branding = await loadEmailBranding(repo, env);
    await new EmailService(env, DEFAULT_EMAIL_TEMPLATES, branding)
      .sendLoginStepUpCode(user.email, user.name, code, STEP_UP_TTL_MINUTES);
  } catch {
    await repo.invalidateLoginStepUpChallenge(challengeId, continuationTokenHash, nowIso());
    await repo.createAudit({
      action: "LOGIN_MFA_EMAIL_FAILED",
      entityType: "user",
      entityId: user.id,
      summary: "No se pudo enviar el código de verificación"
    });
    return { kind: "step-up-unavailable" };
  }
  await auditUser(repo, "LOGIN_MFA_CHALLENGE_ISSUED", user);
  return { kind: "step-up-issued", challenge: { mfaRequired: true, challengeId, continuationToken, expiresAt } };
}

async function auditUser(repo: Repository, action: string, user: AuthUser): Promise<void> {
  await repo.createAudit({
    actorType: "USER",
    actorId: user.id,
    action,
    entityType: "user",
    entityId: user.id,
    summary: user.email
  });
}

function randomToken(): string {
  return base64UrlFromBytes(crypto.getRandomValues(new Uint8Array(32)));
}

async function tokenHash(token: string): Promise<string> {
  return sha256Hex(utf8Bytes(token));
}

function randomSixDigitCode(): string {
  const range = 1_000_000;
  const unbiasedCeiling = Math.floor(0x1_0000_0000 / range) * range;
  const random = new Uint32Array(1);
  do {
    crypto.getRandomValues(random);
  } while (random[0] >= unbiasedCeiling);
  return String(random[0] % range).padStart(6, "0");
}

async function stepUpCodeHash(continuationToken: string, code: string): Promise<string> {
  return sha256Hex(utf8Bytes(`${STEP_UP_CODE_HASH_DOMAIN}\u0000${continuationToken}\u0000${code}`));
}
