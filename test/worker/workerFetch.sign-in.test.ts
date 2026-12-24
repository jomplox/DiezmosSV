import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import { AuthService, hashForStorage, hashPassword } from "../../src/worker/services/auth";
import { Repository } from "../../src/worker/storage/repository";
import { sha256Hex, utf8Bytes } from "../../src/worker/utils/encoding";
import { env } from "./support/env";
import { migratedDatabase } from "./support/migratedDatabase";
import { SqliteD1, type StatementMatch } from "./support/sqliteD1";

// Sign-in through the Worker's fetch entry on the real SQL and migrations. Date is faked;
// SQLite's own clock is not, so audit rows the Worker writes are stamped with the real time,
// which is always inside the faked window. A test that needs an old failure seeds its date.

const NOW = "2026-07-04T12:00:00.000Z";
const WINDOW_START = "2026-07-04T11:45:00.000Z";
const WINDOW_END = "2026-07-04T12:15:00.000Z";
const EMAIL = "operator@example.org";
const PASSWORD = "Valid#Pass2026";
const WRONG = "Wrong#Pass2026";
const IP = "198.51.100.90";
const AGENT = "Sign-in test";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

const REFUSED = {
  status: 401,
  headers: JSON_HEADERS,
  body: { error: "auth_error", message: "Credenciales inválidas" }
};
const THROTTLED = {
  status: 429,
  headers: JSON_HEADERS,
  body: { error: "too_many_attempts", message: "Demasiados intentos. Espere 15 minutos e intente de nuevo." }
};
const UNAVAILABLE = {
  status: 503,
  headers: JSON_HEADERS,
  body: {
    error: "login_mfa_unavailable",
    message: "No se pudo enviar el código de verificación. Intente de nuevo en unos minutos."
  }
};
const CODE_REFUSED = {
  status: 400,
  headers: JSON_HEADERS,
  body: {
    error: "invalid_login_mfa_challenge",
    message: "El código no es válido o ya expiró. Inicie sesión nuevamente."
  }
};
const INTERNAL_ERROR = {
  status: 500,
  headers: JSON_HEADERS,
  body: { error: "internal_error", message: "Ocurrió un error interno." }
};
const SIGNED_IN = {
  status: 200,
  headers: JSON_HEADERS,
  body: {
    user: { id: "user_operator", email: EMAIL, name: "Operator", role: "OPERATOR" },
    token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    expiresAt: "2026-07-05T12:00:00.000Z"
  }
};
const CHALLENGED = {
  status: 202,
  headers: JSON_HEADERS,
  body: {
    mfaRequired: true,
    challengeId: expect.stringMatching(/^login_mfa_[0-9a-f-]{36}$/),
    continuationToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    expiresAt: "2026-07-04T12:10:00.000Z"
  }
};

const CREDENTIAL_READ = "FROM users WHERE email = ?";
const SESSION_INSERT = "INSERT INTO sessions";
const GUESS_CLAIM = "RETURNING key_hash";
const GUESS_REMOVAL = "DELETE FROM login_rate_limits WHERE key_hash";

const stored = hashForStorage(PASSWORD, { enforcePolicy: false });

let sqlite: DatabaseSync;
let d1: SqliteD1;
let sent: Array<{ to: string; subject: string; text: string }>;
let deliver: () => Promise<unknown>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
  sqlite = migratedDatabase();
  d1 = new SqliteD1(sqlite);
  sent = [];
  deliver = async () => ({ messageId: "login-step-up-code" });
  const { hash, salt } = await stored;
  sqlite.prepare("UPDATE users SET password_hash = ?, password_salt = ?").run(hash, salt);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  sqlite.close();
});

function runtime() {
  return env(d1.database, {
    MOCK_EXTERNAL_SERVICES: "false",
    EMAIL_FROM: "security@example.org",
    EMAIL: {
      send: async (message: never) => {
        sent.push(message);
        return deliver();
      }
    } as unknown as SendEmail
  });
}

async function post(path: string, body: unknown, headers: Record<string, string | null> = {}) {
  const request = new Request(`https://example.org${path}`, {
    method: "POST",
    headers: Object.entries({
      "Content-Type": "application/json",
      "CF-Connecting-IP": IP,
      "User-Agent": AGENT,
      ...headers
    }).filter((entry): entry is [string, string] => entry[1] !== null),
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
  const response = await worker.fetch(request, runtime());
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: await response.json() as Record<string, any>
  };
}

function signIn(credentials: { email?: unknown; password?: unknown } = {}, ip: string | null = IP) {
  return post("/api/auth/login", { email: EMAIL, password: PASSWORD, ...credentials }, { "CF-Connecting-IP": ip });
}

/** The scheduled cleanup, as it runs every 15 minutes. */
function sweep() {
  return worker.scheduled({ cron: "*/15 * * * *", scheduledTime: Date.now() } as ScheduledEvent, runtime());
}

function enterCode(challenge: Record<string, unknown>, code: string) {
  return post("/api/auth/login/mfa", {
    challengeId: challenge.challengeId,
    continuationToken: challenge.continuationToken,
    code
  });
}

/**
 * Holds every guess at its account read until each of the others is there too or has been
 * answered, then runs `meanwhile`, and only then lets them go on.
 */
async function whileInFlight<T>(guesses: Array<() => ReturnType<typeof signIn>>, meanwhile: () => Promise<T>) {
  let expected = guesses.length;
  let holding = true;
  let allPlaced!: () => void;
  let letGo!: () => void;
  const placed = new Promise<void>((resolve) => { allPlaced = resolve; });
  const released = new Promise<void>((resolve) => { letGo = resolve; });
  const place = () => {
    expected -= 1;
    if (expected === 0) allPlaced();
  };
  d1.pauseBefore(CREDENTIAL_READ, () => {
    if (!holding) return;
    place();
    return released;
  }, { times: Infinity });
  const answers = Promise.all(guesses.map((guess) => guess().finally(place)));
  await placed;
  holding = false;
  const during = await meanwhile();
  letGo();
  return { during, answers: await answers };
}

/** Past the account threshold: signs in with the right password and reads the e-mailed code. */
async function challenged(ip = IP) {
  const { status, body } = await signIn({}, ip);
  expect(status).toBe(202);
  return { challenge: body, code: codeIn(sent.at(-1)!) };
}

function codeIn(message: { text: string }): string {
  return /\b\d{6}\b/.exec(message.text)![0];
}

function otherThan(code: string): string {
  return code === "000000" ? "000001" : "000000";
}

function seedFailures(count: number, { email = EMAIL, ip, at = NOW }: { email?: string; ip?: string | null; at?: string } = {}) {
  for (let index = 0; index < count; index += 1) {
    sqlite.prepare(
      `INSERT INTO audit_logs (id, actor_type, action, entity_type, entity_id, summary, actor_ip, created_at)
       VALUES (?, 'SYSTEM', 'LOGIN_FAILED', 'user', ?, 'seeded', ?, ?)`
    ).run(crypto.randomUUID(), email, ip === undefined ? `203.0.113.${index + 10}` : ip, at);
  }
}

function rows(sql: string): Array<Record<string, unknown>> {
  return sqlite.prepare(sql).all().map((row) => ({ ...row }));
}

/** Every audit row the Worker wrote, whole but for its random id and database timestamp. */
function audits() {
  return rows(
    `SELECT actor_type, actor_id, action, entity_type, entity_id, summary, metadata_json,
            actor_ip, actor_context, rate_limit_claim_id
       FROM audit_logs WHERE summary <> 'seeded' ORDER BY rowid`
  );
}

const budgets = () => rows("SELECT * FROM login_rate_limits ORDER BY rowid");
const sessions = () => rows("SELECT user_id, token_hash, expires_at, created_at, revoked_at FROM sessions ORDER BY rowid");
const challenges = () => rows("SELECT * FROM login_step_up_challenges ORDER BY rowid");

function audited(action: string, fields: Record<string, unknown> = {}) {
  return {
    actor_type: "SYSTEM",
    actor_id: null,
    action,
    entity_type: "user",
    entity_id: "user_operator",
    summary: EMAIL,
    metadata_json: "{}",
    actor_ip: IP,
    actor_context: JSON.stringify({ userAgent: AGENT }),
    rate_limit_claim_id: null,
    ...fields
  };
}

function failure(summary = "Credenciales inválidas", fields: Record<string, unknown> = {}) {
  return audited("LOGIN_FAILED", { entity_id: EMAIL, summary, ...fields });
}

function success(action: string) {
  return audited(action, { actor_type: "USER", actor_id: "user_operator" });
}

async function budget(key: string, count: number) {
  return {
    key_hash: await digest(key),
    window_started_at: NOW,
    attempt_count: count,
    expires_at: WINDOW_END
  };
}

const ISSUANCE_KEY = "login-step-up-issuance-v1:user_operator:0";
const digest = (value: string) => sha256Hex(utf8Bytes(value));

function auditInsert(action: string): StatementMatch {
  return ({ sql, args }) => sql.includes("INSERT INTO audit_logs") && args.includes(action);
}

describe("signing in", () => {
  it("opens a session for the right password", async () => {
    const response = await signIn();

    expect(response).toEqual(SIGNED_IN);
    expect(sessions()).toEqual([{
      user_id: "user_operator",
      token_hash: await digest(response.body.token),
      expires_at: "2026-07-05T12:00:00.000Z",
      created_at: NOW,
      revoked_at: null
    }]);
    expect(audits()).toEqual([success("LOGIN")]);
    expect(budgets()).toEqual([await budget(IP, 1)]);
    expect(challenges()).toEqual([]);
    expect(sent).toEqual([]);
  });

  it.each([
    ["below", 0],
    ["at", 5]
  ])("does the same work for an unknown, a disabled and a wrong-password account %s the account threshold", async (_position, priorFailures) => {
    sqlite.exec(
      `INSERT INTO users (id, email, name, role, password_hash, password_salt, disabled_at)
       SELECT 'user_disabled', 'disabled@example.org', name, role, password_hash, password_salt, '${NOW}' FROM users`
    );
    const derivations = vi.spyOn(crypto.subtle, "deriveBits");
    const work: unknown[] = [];

    for (const [email, password] of [
      ["unknown@example.org", PASSWORD],
      ["disabled@example.org", PASSWORD],
      [EMAIL, WRONG]
    ]) {
      seedFailures(priorFailures, { email });
      d1.statements.length = 0;
      derivations.mockClear();

      expect(await signIn({ email, password })).toEqual(REFUSED);

      expect(audits().at(-1)).toEqual(failure(undefined, { entity_id: email }));
      work.push({ sql: d1.statements.map(({ sql }) => sql), derivations: derivations.mock.calls.length });
    }

    expect(work[0]).toMatchObject({ derivations: 2 });
    expect(work[1]).toEqual(work[0]);
    expect(work[2]).toEqual(work[0]);
    expect(audits()).toHaveLength(3);
    expect(budgets()).toEqual([await budget(IP, 3)]);
    expect(sessions()).toEqual([]);
    expect(challenges()).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("counts a failure under the trimmed, lower-cased e-mail but verifies the one it was sent", async () => {
    expect((await signIn({ email: "OPERATOR@Example.org" })).status).toBe(200);
    // Verification does not trim, so this names no account even with the right password.
    expect(await signIn({ email: "  OPERATOR@Example.org " })).toEqual(REFUSED);
    expect(audits()).toEqual([success("LOGIN"), failure()]);

    seedFailures(4, { ip: IP });
    expect(await signIn({ email: "OPERATOR@Example.org" })).toEqual(THROTTLED);
  });

  // The client always sends both fields as text; these pin what a hand-made request gets.
  it.each([
    ["no e-mail", { email: undefined }, INTERNAL_ERROR, "", "Cannot read properties of undefined (reading 'toLowerCase')"],
    ["a null e-mail", { email: null }, INTERNAL_ERROR, "", "Cannot read properties of null (reading 'toLowerCase')"],
    ["a numeric e-mail", { email: 7 }, INTERNAL_ERROR, "7", "email.toLowerCase is not a function"],
    ["no password", { password: undefined }, REFUSED, EMAIL, "Credenciales inválidas"]
  ])("answers a request with %s and counts it as a failure", async (_label, credentials, answer, entityId, summary) => {
    vi.spyOn(console, "error").mockReturnValue();

    expect(await signIn(credentials)).toEqual(answer);

    expect(audits()).toEqual([failure(summary, { entity_id: entityId })]);
    expect(sessions()).toEqual([]);
  });
});

describe("requests refused before any budget is spent", () => {
  it.each([
    ["a form a cross-site page can post", { "Content-Type": "text/plain;charset=UTF-8" }, 415, "unsupported_media_type"],
    ["a cross-site fetch", { "Sec-Fetch-Site": "cross-site" }, 403, "cross_site_request"],
    ["another origin", { Origin: "https://attacker.example" }, 403, "cross_site_request"]
  ])("refuses %s", async (_label, headers, status, error) => {
    for (const path of ["/api/auth/login", "/api/auth/login/mfa"]) {
      expect(await post(path, { email: EMAIL, password: PASSWORD }, headers)).toMatchObject({ status, body: { error } });
    }
    expect(d1.statements).toEqual([]);
  });

  it.each([
    ["an oversized body", JSON.stringify({ email: "a".repeat(16 * 1024) }), 413, "request_body_too_large"],
    ["malformed JSON", "{", 400, "invalid_json_body"]
  ])("refuses %s", async (_label, body, status, error) => {
    for (const path of ["/api/auth/login", "/api/auth/login/mfa"]) {
      expect(await post(path, body)).toMatchObject({ status, body: { error } });
    }
    expect(d1.statements).toEqual([]);
  });
});

describe("throttles", () => {
  /** A throttled request does no password work and looks no account up. */
  async function expectThrottledBeforePasswordWork(attempt: () => ReturnType<typeof signIn>) {
    const derivations = vi.spyOn(crypto.subtle, "deriveBits");
    const auditsBefore = audits();
    d1.statements.length = 0;

    expect(await attempt()).toEqual(THROTTLED);

    expect(derivations).not.toHaveBeenCalled();
    expect(d1.statements.filter(({ sql }) => sql.includes("users"))).toEqual([]);
    expect(audits()).toEqual(auditsBefore);
    derivations.mockRestore();
  }

  it.each([
    ["one address", IP, IP],
    ["requests with no address", null, "unknown"],
    ["requests with a blank address", " ", "unknown"]
  ])("takes 60 attempts from %s across accounts and throttles the 61st", async (_label, ip, bucket) => {
    sqlite.prepare("INSERT INTO login_rate_limits VALUES (?, ?, 58, ?)").run(await digest(bucket), NOW, WINDOW_END);

    expect(await signIn({ email: "fifty-ninth@example.org" }, ip)).toEqual(REFUSED);
    expect(await signIn({ email: "sixtieth@example.org" }, ip)).toEqual(REFUSED);
    await expectThrottledBeforePasswordWork(() => signIn({}, ip));

    expect(audits().map((row) => row.actor_ip)).toEqual(ip === IP ? [IP, IP] : [null, null]);
    expect(budgets()).toEqual([await budget(bucket, 60)]);
    expect(await signIn({}, "192.0.2.18")).toEqual(SIGNED_IN);
  });

  it("starts a new address window once the last one is 15 minutes old", async () => {
    sqlite.prepare("INSERT INTO login_rate_limits VALUES (?, ?, 60, ?)").run(await digest(IP), WINDOW_START, NOW);

    expect((await signIn()).status).toBe(200);

    expect(budgets()).toEqual([await budget(IP, 1)]);
  });

  it("throttles an account from one address after five failures, and only from that address", async () => {
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect(await signIn({ password: WRONG })).toEqual(REFUSED);
    }
    await expectThrottledBeforePasswordWork(() => signIn());
    await expectThrottledBeforePasswordWork(() => signIn({ email: EMAIL.toUpperCase() }));

    expect(audits()).toEqual(Array(5).fill(failure()));
    expect((await signIn({ email: "someone-else@example.org" })).status).toBe(401);
    expect((await signIn({}, "192.0.2.18")).status).toBe(202);
  });

  it("counts failures with no address together", async () => {
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect(await signIn({ password: WRONG }, null)).toEqual(REFUSED);
    }
    await expectThrottledBeforePasswordWork(() => signIn({}, null));
  });

  it.each([
    ["4 failures", 4, NOW, 200],
    ["5 failures as old as the window", 5, WINDOW_START, 429],
    ["5 failures older than the window", 5, "2026-07-04T11:44:59.999Z", 200]
  ])("weighs %s from the same address", async (_label, count, at, status) => {
    seedFailures(count, { ip: IP, at });

    expect((await signIn()).status).toBe(status);
  });
});

describe("step-up after failures from many addresses", () => {
  it.each([
    ["4 failures", 4, NOW, 200],
    ["5 failures", 5, NOW, 202],
    ["6 failures", 6, NOW, 202],
    ["5 failures as old as the window", 5, WINDOW_START, 202],
    ["5 failures older than the window", 5, "2026-07-04T11:44:59.999Z", 200]
  ])("weighs %s against the account", async (_label, count, at, status) => {
    seedFailures(count, { at });

    expect((await signIn()).status).toBe(status);

    expect(sessions()).toHaveLength(status === 200 ? 1 : 0);
    expect(sent).toHaveLength(status === 200 ? 0 : 1);
  });

  it("e-mails a code and stores only digests of what opens the challenge", async () => {
    seedFailures(5);

    const response = await signIn();

    expect(response).toEqual(CHALLENGED);
    const { challengeId, continuationToken } = response.body;
    const code = codeIn(sent[0]);
    expect(sent).toEqual([expect.objectContaining({
      to: EMAIL,
      subject: expect.stringMatching(/^Código de verificación - /),
      text: expect.stringContaining("Vence en 10 minutos.")
    })]);
    const { hash, salt } = await stored;
    expect(challenges()).toEqual([{
      id: challengeId,
      user_id: "user_operator",
      continuation_token_hash: await digest(continuationToken),
      code_hash: await digest(`diezmossv-login-step-up-code-v1\u0000${continuationToken}\u0000${code}`),
      expected_email: EMAIL,
      expected_auth_generation: 0,
      expected_password_hash: hash,
      expected_password_salt: salt,
      expires_at: "2026-07-04T12:10:00.000Z",
      failed_attempts: 0,
      consumed_at: null,
      invalidated_at: null,
      created_at: expect.any(String)
    }]);
    expect(audits()).toEqual([success("LOGIN_MFA_CHALLENGE_ISSUED")]);
    expect(budgets()).toEqual([await budget(IP, 1), await budget(ISSUANCE_KEY, 1)]);
    expect(sessions()).toEqual([]);
  });

  it("undoes the challenge when the code cannot be sent, and says nothing about why", async () => {
    seedFailures(5);
    deliver = async () => { throw new Error("provider detail"); };

    expect(await signIn()).toEqual(UNAVAILABLE);

    expect(sent).toHaveLength(1);
    expect(challenges()).toEqual([expect.objectContaining({ invalidated_at: NOW, consumed_at: null })]);
    expect(audits()).toEqual([
      audited("LOGIN_MFA_EMAIL_FAILED", { summary: "No se pudo enviar el código de verificación" })
    ]);
    expect(budgets()).toEqual([await budget(IP, 1), await budget(ISSUANCE_KEY, 1)]);
    expect(sessions()).toEqual([]);
  });

  it.each([
    ["sent", 202],
    ["lost", 503]
  ])("issues five challenges per account and window, counting codes that were %s", async (fate, status) => {
    seedFailures(5);
    if (fate === "lost") deliver = async () => { throw new Error("provider detail"); };
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect((await signIn({}, `198.51.100.${attempt}`)).status).toBe(status);
    }
    const auditsBefore = audits();

    expect(await signIn({}, "198.51.100.6")).toEqual(UNAVAILABLE);

    expect(audits()).toEqual(auditsBefore);
    expect(sent).toHaveLength(5);
    expect(challenges()).toHaveLength(5);
    expect(budgets()).toContainEqual(await budget(ISSUANCE_KEY, 5));

    // Changing the account's credentials opens a budget of its own.
    deliver = async () => ({ messageId: "login-step-up-code" });
    sqlite.exec("UPDATE users SET auth_generation = 1");
    expect((await signIn({}, "198.51.100.7")).status).toBe(202);
    expect(budgets()).toContainEqual(await budget("login-step-up-issuance-v1:user_operator:1", 1));
  });
});

describe("entering the step-up code", () => {
  beforeEach(() => seedFailures(5));

  it("opens the session once", async () => {
    const { challenge, code } = await challenged();

    const response = await enterCode(challenge, ` ${code} `);

    expect(response).toEqual(SIGNED_IN);
    expect(sessions()).toEqual([expect.objectContaining({
      user_id: "user_operator",
      token_hash: await digest(response.body.token)
    })]);
    expect(challenges()).toEqual([expect.objectContaining({ consumed_at: NOW, failed_attempts: 0 })]);
    expect(audits()).toEqual([success("LOGIN_MFA_CHALLENGE_ISSUED"), success("LOGIN")]);

    const after = { audits: audits(), challenges: challenges() };
    expect(await enterCode(challenge, code)).toEqual(CODE_REFUSED);
    expect({ audits: audits(), challenges: challenges() }).toEqual(after);
    expect(sessions()).toHaveLength(1);
    expect(budgets()).toEqual([await budget(IP, 1), await budget(ISSUANCE_KEY, 1)]);
  });

  it("takes the right code after four wrong ones", async () => {
    const { challenge, code } = await challenged();
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      expect(await enterCode(challenge, otherThan(code))).toEqual(CODE_REFUSED);
      expect(challenges()).toEqual([expect.objectContaining({ failed_attempts: attempt, consumed_at: null })]);
    }
    // A wrong code is counted on the challenge alone.
    expect(audits()).toEqual([success("LOGIN_MFA_CHALLENGE_ISSUED")]);

    expect((await enterCode(challenge, code)).status).toBe(200);
  });

  it("refuses the right code after five wrong ones, also on another challenge for the account", async () => {
    const first = await challenged("198.51.100.1");
    const second = await challenged("198.51.100.2");
    // Six at once on two challenges: the guesses share one budget of five.
    const guesses = await Promise.all(Array.from({ length: 6 }, (_, index) => {
      const { challenge, code } = index % 2 ? first : second;
      return enterCode(challenge, otherThan(code));
    }));

    expect(guesses).toEqual(Array(6).fill(CODE_REFUSED));
    expect(challenges().reduce((sum, row) => sum + Number(row.failed_attempts), 0)).toBe(5);
    expect(await enterCode(first.challenge, first.code)).toEqual(CODE_REFUSED);
    const third = await challenged("198.51.100.3");
    expect(await enterCode(third.challenge, third.code)).toEqual(CODE_REFUSED);
    expect(sessions()).toEqual([]);

    // Once those challenges expire the account can sign in again.
    vi.setSystemTime(new Date("2026-07-04T12:10:00.000Z"));
    const fourth = await challenged("198.51.100.4");
    expect((await enterCode(fourth.challenge, fourth.code)).status).toBe(200);
  });

  it("gives an account with new credentials a guess budget of its own", async () => {
    const { challenge, code } = await challenged("198.51.100.1");
    for (let attempt = 1; attempt <= 5; attempt += 1) await enterCode(challenge, otherThan(code));
    sqlite.exec("UPDATE users SET auth_generation = 1");

    const next = await challenged("198.51.100.2");

    expect((await enterCode(next.challenge, next.code)).status).toBe(200);
  });

  it("takes a code until, and not at, the challenge's expiry", async () => {
    const first = await challenged();
    const second = await challenged();
    vi.setSystemTime(new Date("2026-07-04T12:09:59.999Z"));
    expect((await enterCode(first.challenge, first.code)).status).toBe(200);
    vi.setSystemTime(new Date("2026-07-04T12:10:00.000Z"));

    expect(await enterCode(second.challenge, second.code)).toEqual(CODE_REFUSED);

    expect(challenges()[1]).toMatchObject({ consumed_at: null, failed_attempts: 0 });
    expect(sessions()).toHaveLength(1);
  });

  it("refuses a challenge undone because its code was not sent", async () => {
    const { challenge, code } = await challenged();
    sqlite.exec(`UPDATE login_step_up_challenges SET invalidated_at = '${NOW}'`);

    expect(await enterCode(challenge, code)).toEqual(CODE_REFUSED);
  });

  it.each([
    ["another continuation token", { continuationToken: "A".repeat(43) }],
    ["another challenge id", { challengeId: "login_mfa_00000000-0000-4000-8000-000000000000" }],
    ["a malformed continuation token", { continuationToken: "short" }],
    ["a malformed challenge id", { challengeId: "login_mfa_1" }],
    ["neither", { challengeId: undefined, continuationToken: undefined }]
  ])("refuses %s without counting a guess", async (_label, replaced) => {
    const { challenge, code } = await challenged();

    expect(await enterCode({ ...challenge, ...replaced }, code)).toEqual(CODE_REFUSED);

    expect(challenges()).toEqual([expect.objectContaining({ failed_attempts: 0, consumed_at: null })]);
  });

  it.each([
    ["e-mail", "email = 'changed@example.org'"],
    ["password hash", "password_hash = 'changed'"],
    ["password salt", "password_salt = 'changed'"],
    ["generation", "auth_generation = 1"],
    ["access", `disabled_at = '${NOW}'`]
  ])("refuses the code once the account's %s changed", async (_label, change) => {
    const { challenge, code } = await challenged();
    sqlite.exec(`UPDATE users SET ${change}`);

    expect(await enterCode(challenge, code)).toEqual(CODE_REFUSED);

    expect(challenges()).toEqual([expect.objectContaining({ consumed_at: null, failed_attempts: 0 })]);
    expect(sessions()).toEqual([]);
  });
});

describe("a fault part-way through", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockReturnValue();
  });

  const LOST = "D1_ERROR: Network connection lost.";
  const issuanceClaim: StatementMatch = ({ sql, args }) => sql.includes("INSERT INTO login_rate_limits") && args[0] === issuanceKeyHash;
  let issuanceKeyHash: string;
  beforeEach(async () => { issuanceKeyHash = await digest(ISSUANCE_KEY); });

  it.each<[string, StatementMatch]>([
    ["the address budget", "INSERT INTO login_rate_limits"],
    ["the address's failure count", "actor_ip IS ?"],
    ["the account's failure count", "entity_type = 'user'"]
  ])("answers 500 and counts no failure when it loses %s", async (_label, match) => {
    d1.failOn(match);

    expect(await signIn()).toEqual(INTERNAL_ERROR);

    expect(audits()).toEqual([]);
    expect(d1.statements.some(({ sql }) => sql.includes("users"))).toBe(false);
  });

  it.each<[string, StatementMatch, { priorFailures: number; challenges: number }]>([
    ["the account", CREDENTIAL_READ, { priorFailures: 0, challenges: 0 }],
    ["the return of a right password's claim", GUESS_REMOVAL, { priorFailures: 0, challenges: 0 }],
    ["the session", SESSION_INSERT, { priorFailures: 0, challenges: 0 }],
    ["the issuance budget", issuanceClaim, { priorFailures: 5, challenges: 0 }],
    ["the challenge", "INSERT INTO login_step_up_challenges", { priorFailures: 5, challenges: 0 }],
    // The code is out by now, so the challenge it opens stays.
    ["the record of the challenge", auditInsert("LOGIN_MFA_CHALLENGE_ISSUED"), { priorFailures: 5, challenges: 1 }]
  ])("answers 500 and counts a failure when it loses %s", async (_label, match, expected) => {
    seedFailures(expected.priorFailures);
    d1.failOn(match);

    expect(await signIn()).toEqual(INTERNAL_ERROR);

    expect(audits()).toEqual([failure(LOST)]);
    expect(sessions()).toEqual([]);
    expect(challenges()).toHaveLength(expected.challenges);
    expect(challenges().every((row) => row.invalidated_at === null)).toBe(true);
    expect(sent).toHaveLength(expected.challenges);
  });

  it("counts a failure when it cannot upgrade an old password hash", async () => {
    const legacy = await hashPassword(PASSWORD, "old-salt", { enforcePolicy: false });
    sqlite.prepare("UPDATE users SET password_hash = ?, password_salt = ?").run(legacy.hash, legacy.salt);
    d1.failOn("UPDATE users");

    expect(await signIn()).toEqual(INTERNAL_ERROR);

    expect(audits()).toEqual([failure(LOST)]);
    expect(sessions()).toEqual([]);
  });

  it("treats lost branding like a code that was not sent", async () => {
    seedFailures(5);
    d1.failOn("FROM app_settings");

    expect(await signIn()).toEqual(UNAVAILABLE);

    expect(sent).toEqual([]);
    expect(challenges()).toEqual([expect.objectContaining({ invalidated_at: NOW })]);
    expect(audits()).toEqual([expect.objectContaining({ action: "LOGIN_MFA_EMAIL_FAILED", actor_ip: IP })]);
  });

  it.each<[string, StatementMatch, string | null]>([
    ["undo the challenge", "SET invalidated_at = ?", null],
    ["record the unsent code", auditInsert("LOGIN_MFA_EMAIL_FAILED"), NOW]
  ])("counts a failure when the code is not sent and it cannot %s", async (_label, match, invalidatedAt) => {
    seedFailures(5);
    deliver = async () => { throw new Error("provider detail"); };
    d1.failOn(match);

    expect(await signIn()).toEqual(INTERNAL_ERROR);

    expect(audits()).toEqual([failure(LOST)]);
    expect(challenges()).toEqual([expect.objectContaining({ invalidated_at: invalidatedAt })]);
  });

  it.each<[string, StatementMatch]>([
    ["record the failure", auditInsert("LOGIN_FAILED")],
    ["remove its claim", GUESS_REMOVAL]
  ])("answers 500 rather than refuse a wrong password when it cannot %s, and counts it once", async (_label, match) => {
    d1.failOn(match);

    expect(await signIn({ password: WRONG })).toEqual(INTERNAL_ERROR);

    // No row says so, but the guess was made and still counts.
    expect(audits()).toEqual([]);
    seedFailures(3, { ip: IP });
    expect(await signIn()).toEqual(SIGNED_IN);
    seedFailures(1, { ip: IP });
    expect(await signIn()).toEqual(THROTTLED);
  });

  it("answers 500, and counts no failure, when only the record of the sign-in is lost", async () => {
    d1.failOn(auditInsert("LOGIN"));

    expect(await signIn()).toEqual(INTERNAL_ERROR);

    expect(audits()).toEqual([]);
    expect(sessions()).toHaveLength(1);
  });

  it.each<[string, StatementMatch, { right: boolean; consumed: string | null; sessions: number }]>([
    ["the challenge", "SET consumed_at = ?", { right: true, consumed: null, sessions: 0 }],
    ["the count of a wrong code", "failed_attempts = failed_attempts + 1", { right: false, consumed: null, sessions: 0 }],
    ["the account", CREDENTIAL_READ, { right: true, consumed: NOW, sessions: 0 }],
    ["the session", SESSION_INSERT, { right: true, consumed: NOW, sessions: 0 }],
    ["the record of the sign-in", auditInsert("LOGIN"), { right: true, consumed: NOW, sessions: 1 }]
  ])("answers a code with 500 when it loses %s", async (_label, match, expected) => {
    seedFailures(5);
    const { challenge, code } = await challenged();
    d1.failOn(match);

    expect(await enterCode(challenge, expected.right ? code : otherThan(code))).toEqual(INTERNAL_ERROR);

    expect(challenges()).toEqual([expect.objectContaining({ consumed_at: expected.consumed, failed_attempts: 0 })]);
    expect(sessions()).toHaveLength(expected.sessions);
    expect(audits()).toEqual([success("LOGIN_MFA_CHALLENGE_ISSUED")]);
  });
});

describe("sign-ins that race", () => {
  it("lets one of two take the last attempt of an address", async () => {
    sqlite.prepare("INSERT INTO login_rate_limits VALUES (?, ?, 59, ?)").run(await digest(IP), NOW, WINDOW_END);

    const answers = await Promise.all([signIn({ password: WRONG }), signIn({ password: WRONG })]);

    // Either may win.
    expect(answers.sort((a, b) => a.status - b.status)).toEqual([REFUSED, THROTTLED]);
    expect(budgets()).toEqual([await budget(IP, 60)]);
  });

  it.each([
    ["4 guesses", 0, 4, 200],
    ["5 guesses", 0, 5, 429],
    ["59 guesses", 0, 59, 429],
    ["2 failures and 2 guesses", 2, 2, 200],
    ["4 failures and 1 guess", 4, 1, 429]
  ])("weighs %s still being checked against the address they came from", async (_label, failures, guesses, status) => {
    seedFailures(failures, { ip: IP });

    const { during, answers } = await whileInFlight(
      Array(guesses).fill(() => signIn({ password: WRONG })),
      () => signIn()
    );

    expect(during.status).toBe(status);
    const taken = Math.min(guesses, 5 - failures);
    expect(answers.sort((a, b) => a.status - b.status)).toEqual([
      ...Array(taken).fill(REFUSED),
      ...Array(guesses - taken).fill(THROTTLED)
    ]);
    expect(audits().filter(({ action }) => action === "LOGIN_FAILED")).toEqual(Array(taken).fill(failure()));
  });

  it.each([
    ["4 guesses", 0, 4, 200],
    ["5 guesses", 0, 5, 202],
    ["59 guesses", 0, 59, 202],
    ["2 failures and 2 guesses", 2, 2, 200],
    ["4 failures and 1 guess", 4, 1, 202]
  ])("weighs %s still being checked, from as many addresses, against the account", async (_label, failures, guesses, status) => {
    seedFailures(failures);

    const { during, answers } = await whileInFlight(
      Array.from({ length: guesses }, (_, index) => () => signIn({ password: WRONG }, `192.0.2.${index + 1}`)),
      () => signIn()
    );

    expect(during.status).toBe(status);
    expect(sessions()).toHaveLength(status === 200 ? 1 : 0);
    // Only the address is throttled, so a stranger cannot lock the owner out.
    expect(answers).toEqual(Array(guesses).fill(REFUSED));
  });

  it("lets no failure land between the account's count and the claim", async () => {
    d1.pauseBefore(GUESS_CLAIM, async () => {
      for (let guess = 1; guess <= 5; guess += 1) {
        expect(await signIn({ password: WRONG }, `192.0.2.${guess}`)).toEqual(REFUSED);
      }
    });

    expect(await signIn()).toEqual(CHALLENGED);

    expect(sessions()).toEqual([]);
  });

  it("keeps guesses at one account out of another's count", async () => {
    const { during } = await whileInFlight(
      Array(5).fill(() => signIn({ email: "someone-else@example.org", password: WRONG })),
      () => signIn()
    );

    expect(during).toEqual(SIGNED_IN);
  });

  it("counts no attempt for a right password", async () => {
    for (let attempt = 1; attempt <= 6; attempt += 1) expect(await signIn()).toEqual(SIGNED_IN);
    seedFailures(5);
    for (let attempt = 1; attempt <= 5; attempt += 1) expect((await signIn()).status).toBe(202);
    expect(await signIn()).toEqual(UNAVAILABLE);

    expect(audits().map(({ action }) => action)).not.toContain("LOGIN_FAILED");
    expect(budgets()).toEqual([await budget(IP, 12), await budget(ISSUANCE_KEY, 5)]);
  });

  it("counts a guess that never finished, for one window and no longer", async () => {
    let reached = 0;
    let allReached!: () => void;
    const placed = new Promise<void>((resolve) => { allReached = resolve; });
    d1.pauseBefore(CREDENTIAL_READ, () => {
      reached += 1;
      if (reached === 5) allReached();
      return new Promise(() => {});
    }, { times: 5 });
    for (let guess = 1; guess <= 5; guess += 1) void signIn();
    await placed;

    expect(await signIn()).toEqual(THROTTLED);
    expect((await signIn({}, "192.0.2.18")).status).toBe(202);
    expect(audits()).toEqual([audited("LOGIN_MFA_CHALLENGE_ISSUED", {
      actor_type: "USER", actor_id: "user_operator", actor_ip: "192.0.2.18"
    })]);

    vi.setSystemTime("2026-07-04T12:14:59.999Z");
    await sweep();
    vi.setSystemTime(WINDOW_END);
    expect(await signIn()).toEqual(THROTTLED);
    vi.setSystemTime("2026-07-04T12:15:00.001Z");
    expect((await signIn()).status).toBe(200);

    await sweep();
    expect(budgets().map((row) => row.key_hash)).toEqual([await digest(IP)]);
  });

  it("weighs the failures it counted before it read the account", async () => {
    d1.pauseBefore(CREDENTIAL_READ, () => seedFailures(5));

    expect((await signIn()).status).toBe(200);
  });

  it("issues at most five challenges to sign-ins from rotating addresses", async () => {
    seedFailures(5);

    const answers = await Promise.all(Array.from({ length: 6 }, (_, index) => signIn({}, `198.51.100.${index}`)));

    expect(answers.map(({ status }) => status).sort()).toEqual([202, 202, 202, 202, 202, 503]);
    expect(answers.find(({ status }) => status === 503)).toEqual(UNAVAILABLE);
    expect(challenges()).toHaveLength(5);
    expect(sent).toHaveLength(5);
    expect(sessions()).toEqual([]);
    const recorded = JSON.stringify(audits());
    for (const { body } of answers) {
      if (body.continuationToken) expect(recorded).not.toContain(body.continuationToken);
    }
    for (const message of sent) expect(recorded).not.toContain(codeIn(message));
  });

  it("refuses a code when the account's e-mail changes just after it was accepted", async () => {
    seedFailures(5);
    const { challenge, code } = await challenged();
    d1.pauseBefore(CREDENTIAL_READ, () => new Repository(d1.database).updateUser("user_operator", { email: "after@example.org" }));

    expect(await enterCode(challenge, code)).toEqual(CODE_REFUSED);

    expect(sessions()).toEqual([]);
  });

  it("opens one session for two entries of the same code", async () => {
    seedFailures(5);
    const { challenge, code } = await challenged();

    const answers = await Promise.all([enterCode(challenge, code), enterCode(challenge, code)]);

    expect(answers.map(({ status }) => status).sort()).toEqual([200, 400]);
    expect(sessions()).toHaveLength(1);
  });

  const NEW_PASSWORD = "Changed#Pass2026";
  const credentialChanges: Array<[string, () => Promise<unknown>]> = [
    ["the operator resets the password", async () => {
      const auth = new AuthService(runtime());
      const reset = await auth.createPasswordResetToken(EMAIL);
      await auth.confirmPasswordReset(reset!.token, NEW_PASSWORD);
    }],
    ["an administrator resets the password", () => new AuthService(runtime()).resetUserPassword("user_operator", NEW_PASSWORD)],
    ["the e-mail changes", () => new Repository(d1.database).updateUser("user_operator", { email: "after@example.org" })],
    ["the account is disabled", () => new Repository(d1.database).updateUser("user_operator", { disabled: true })],
    ["the account is disabled and enabled again", async () => {
      const repo = new Repository(d1.database);
      await repo.updateUser("user_operator", { disabled: true });
      await repo.updateUser("user_operator", { disabled: false });
    }]
  ];

  it.each(credentialChanges)("opens no session, and closes none, when %s after the password was verified", async (_label, change) => {
    seedSessions(8);
    let left: unknown;
    d1.pauseBefore(SESSION_INSERT, async () => {
      await change();
      left = sessions();
    });

    expect(await signIn()).toEqual(REFUSED);

    expect(audits()).toEqual([failure()]);
    expect(sessions()).toEqual(left);
    expect(sessions()).toHaveLength(8);
  });

  it.each(credentialChanges)("issues no challenge when %s after the password was verified", async (_label, change) => {
    seedFailures(5);
    d1.pauseBefore("INSERT INTO login_step_up_challenges", change);

    expect(await signIn()).toEqual(REFUSED);

    expect(audits()).toEqual([failure()]);
    expect(challenges()).toEqual([]);
    expect(sent).toEqual([]);
  });

  it.each(credentialChanges)("opens no session when %s after the code was accepted", async (_label, change) => {
    seedFailures(5);
    const { challenge, code } = await challenged();
    d1.pauseBefore(SESSION_INSERT, change);

    expect(await enterCode(challenge, code)).toEqual(CODE_REFUSED);

    expect(challenges()).toEqual([expect.objectContaining({ consumed_at: NOW })]);
    expect(audits()).toEqual([success("LOGIN_MFA_CHALLENGE_ISSUED")]);
    expect(sessions()).toEqual([]);
  });
});

describe("scheduled cleanup", () => {
  it("deletes what sign-in no longer needs: expired address windows and challenges", async () => {
    vi.setSystemTime("2026-07-04T11:00:00.000Z");
    seedFailures(5);
    await challenged("192.0.2.18");
    vi.setSystemTime(NOW);
    seedFailures(5, { ip: null });
    await challenged();
    const [, live] = challenges();

    await sweep();

    expect(challenges()).toEqual([live]);
    expect(budgets().map((row) => row.key_hash)).toEqual([await digest(ISSUANCE_KEY), await digest(IP)]);
  });
});

describe("open sessions per account", () => {
  it("closes the oldest of eight to open another", async () => {
    seedSessions(8);

    const { body } = await signIn();

    expect(sessions().map((row) => row.token_hash)).toEqual([
      ...Array.from({ length: 7 }, (_, index) => `existing_${index + 1}`),
      await digest(body.token)
    ]);
  });

  it("never holds more than eight when five sign-ins race for the last four", async () => {
    seedSessions(4);
    const held: number[] = [];
    d1.pauseBefore(SESSION_INSERT, () => held.push(sessions().length), { times: 5 });

    const answers = await Promise.all(Array.from({ length: 5 }, () => signIn()));

    expect(answers.every(({ status }) => status === 200)).toBe(true);
    expect(sessions()).toHaveLength(8);
    expect(Math.max(...held)).toBeLessThanOrEqual(8);
  });
});

/** Open sessions, oldest first. */
function seedSessions(count: number): void {
  for (let index = 0; index < count; index += 1) {
    sqlite.prepare(
      "INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, 'user_operator', ?, ?, ?)"
    ).run(`session_${index}`, `existing_${index}`, "2026-07-05T11:00:00.000Z", `2026-07-04T11:0${index}:00.000Z`);
  }
}
