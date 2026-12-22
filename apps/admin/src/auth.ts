import type { Database } from "bun:sqlite";
import {
  createHash,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { z } from "zod";
import { migrate } from "./admin-database";
import type { AuditLog } from "./audit-log";
import type { OperatorMails } from "./operator-mails";

/** A signed-in session of the operator. */
export type Session = {
  readonly id: number;
  /** When the operator signed in: the session ends 12 hours later. */
  readonly createdAt: number;
  /** The last passkey check (or recovery code), for sensitive operations. */
  readonly verifiedAt: number;
  /** What that check was: a passkey, or a recovery code at sign-in. */
  readonly verifiedWith: "passkey" | "recovery_code";
  /** Sent back with every form and request that changes something. */
  readonly csrfToken: string;
};

export type SignedIn = { readonly token: string; readonly session: Session };

/** A WebAuthn ceremony under way: its id comes back with the response. */
export type Ceremony<Options> = {
  readonly ceremonyId: string;
  readonly options: Options;
};

export type PasskeyListing = {
  readonly id: number;
  readonly name: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  /** Synced by its provider (a password manager, a platform keychain). */
  readonly backedUp: boolean;
};

type CreationOptions = PublicKeyCredentialCreationOptionsJSON;
type RequestOptions = PublicKeyCredentialRequestOptionsJSON;

/**
 * The operator's sign-in (ADR 0016): passkeys only, with user verification,
 * for this origin only. A setup token from the server's console enrols the
 * first passkey; recovery codes stand in for a lost passkey. Sessions last 12
 * hours from sign-in; sensitive operations need a passkey check younger than
 * 15 minutes. Every sign-in event goes to the audit log; a sign-in, a
 * passkey added and a recovery code used are mailed to the operator too
 * (ADR 0040). Failures say nothing of their cause to the caller (null),
 * only to the audit log.
 */
export type Auth = {
  hasOperator(): boolean;
  /** A one-time token to enrol the first passkey, valid 30 minutes. */
  issueSetupToken(): string;
  startSetup(setupToken: string): Promise<Ceremony<CreationOptions> | null>;
  /** Shows the recovery codes this once: only their hashes are kept. */
  finishSetup(
    ceremonyId: string,
    response: unknown,
    passkeyName: string,
  ): Promise<(SignedIn & { readonly recoveryCodes: string[] }) | null>;
  startSignIn(): Promise<Ceremony<RequestOptions>>;
  /** `previousToken`: the session the browser held, ended on success. */
  finishSignIn(
    ceremonyId: string,
    response: unknown,
    previousToken?: string,
  ): Promise<SignedIn | null>;
  /** Ends every other session. */
  signInWithRecoveryCode(code: string): SignedIn | null;
  recoveryCodesLeft(): number;
  /** The session of a token, while it lasts. */
  session(token: string | undefined): Session | null;
  /** A passkey check younger than 15 minutes. */
  isRecent(session: Session): boolean;
  startReauth(session: Session): Promise<Ceremony<RequestOptions>>;
  /** A new token for the same session, its check renewed. */
  finishReauth(
    session: Session,
    ceremonyId: string,
    response: unknown,
  ): Promise<SignedIn | null>;
  /** Null without a recent check. */
  startAddPasskey(session: Session): Promise<Ceremony<CreationOptions> | null>;
  finishAddPasskey(
    session: Session,
    ceremonyId: string,
    response: unknown,
    name: string,
  ): Promise<boolean>;
  /** Never the last one; needs a recent check; ends the other sessions. */
  removePasskey(session: Session, passkeyId: number): boolean;
  passkeys(): PasskeyListing[];
  /** Null without a recent check. */
  regenerateRecoveryCodes(session: Session): string[] | null;
  signOut(token: string | undefined): void;
};

export type AuthDependencies = {
  readonly db: Database;
  /** The origin the operator opens, such as `https://admin.example.test`. */
  readonly origin: string;
  readonly auditLog: AuditLog;
  /** Where sign-ins, passkeys added and recovery codes used are mailed; none for the setup command. */
  readonly securityMails?: Pick<OperatorMails, "queueSecurityMail">;
  readonly now?: () => number;
};

const MINUTE = 60_000;
const SESSION_LIFETIME_MS = 12 * 60 * MINUTE;
const RECENT_CHECK_MS = 15 * MINUTE;
const CEREMONY_LIFETIME_MS = 5 * MINUTE;
const SETUP_TOKEN_LIFETIME_MS = 30 * MINUTE;
const RECOVERY_CODE_COUNT = 10;
/** Crockford's base32: no I, L, O or U to misread. */
const RECOVERY_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const MAX_PENDING_CEREMONIES = 32;
const RP_NAME = "metered admin";
const OPERATOR_NAME = "operator";
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS operator (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  user_handle TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS passkeys (
  id INTEGER PRIMARY KEY,
  credential_id TEXT NOT NULL UNIQUE,
  public_key BLOB NOT NULL,
  counter INTEGER NOT NULL,
  transports TEXT NOT NULL,
  aaguid TEXT NOT NULL,
  backed_up INTEGER NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  token_hash BLOB NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  verified_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS recovery_codes (
  id INTEGER PRIMARY KEY,
  code_hash BLOB NOT NULL,
  used_at TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS setup_tokens (
  id INTEGER PRIMARY KEY,
  token_hash BLOB NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at TEXT
) STRICT;
`;

/** The shape of a browser's WebAuthn answers; the library checks the rest. */
const base64url = z
  .string()
  .regex(/^[A-Za-z0-9_-]*$/)
  .max(16_384);
const clientExtensionResults = z.object({}).passthrough();
const registrationResponseSchema = z.object({
  id: base64url,
  rawId: base64url,
  type: z.literal("public-key"),
  response: z.object({
    clientDataJSON: base64url,
    attestationObject: base64url,
    transports: z.array(z.string().max(32)).max(8).optional(),
  }),
  clientExtensionResults,
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
});
const authenticationResponseSchema = z.object({
  id: base64url,
  rawId: base64url,
  type: z.literal("public-key"),
  response: z.object({
    clientDataJSON: base64url,
    authenticatorData: base64url,
    signature: base64url,
    userHandle: base64url.optional(),
  }),
  clientExtensionResults,
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
});

type Purpose = "setup" | "sign-in" | "reauth" | "add-passkey";

type PendingCeremony = {
  readonly purpose: Purpose;
  readonly challenge: string;
  readonly expiresAt: number;
  /** The session that started it, for a re-authentication or a new passkey. */
  readonly sessionId?: number;
  /** The operator's WebAuthn user handle, for the first passkey. */
  readonly userHandle?: string;
};

type PasskeyRow = {
  id: number;
  credential_id: string;
  public_key: Uint8Array;
  counter: number;
  transports: string;
  aaguid: string;
  backed_up: number;
  name: string;
  created_at: string;
  last_used_at: string | null;
};

type SessionRow = {
  id: number;
  token_hash: Uint8Array;
  csrf_token: string;
  created_at: number;
  verified_at: number;
  verified_with: "passkey" | "recovery_code";
};

const sha256 = (value: string) => createHash("sha256").update(value).digest();

const randomToken = () => randomBytes(32).toString("base64url");

/** Equal hashes, compared in constant time. */
function sameHash(stored: Uint8Array, presented: Buffer): boolean {
  const bytes = Buffer.from(stored);
  return bytes.length === presented.length && timingSafeEqual(bytes, presented);
}

/** 16 characters of a 32-letter alphabet: 80 random bits. */
function newRecoveryCode(): string {
  const chars = Array.from(
    { length: 16 },
    () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)],
  );
  return [0, 4, 8, 12].map((at) => chars.slice(at, at + 4).join("")).join("-");
}

/** What the operator typed, as it was hashed: uppercase, no dashes or spaces. */
function normalisedRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, "");
}

function sessionOf(row: SessionRow): Session {
  return {
    id: row.id,
    createdAt: row.created_at,
    verifiedAt: row.verified_at,
    verifiedWith: row.verified_with,
    csrfToken: row.csrf_token,
  };
}

export const AUTH_MIGRATIONS: readonly string[] = [
  // A session opened with a recovery code says so: no passkey was checked.
  `ALTER TABLE sessions ADD COLUMN verified_with TEXT NOT NULL DEFAULT 'passkey'
       CHECK (verified_with IN ('passkey', 'recovery_code'))`,
];

export function createAuth(dependencies: AuthDependencies): Auth {
  const { db, origin, auditLog } = dependencies;
  const now = dependencies.now ?? Date.now;
  const securityMail: OperatorMails["queueSecurityMail"] = (event) =>
    dependencies.securityMails?.queueSecurityMail(event);
  const rpID = new URL(origin).hostname;
  db.run(SCHEMA);
  migrate(db, "auth", AUTH_MIGRATIONS);

  const ceremonies = new Map<string, PendingCeremony>();

  function startCeremony(ceremony: Omit<PendingCeremony, "expiresAt">) {
    for (const [id, pending] of ceremonies) {
      if (pending.expiresAt < now()) ceremonies.delete(id);
    }
    // The oldest pending ceremonies go first when too many are open.
    while (ceremonies.size >= MAX_PENDING_CEREMONIES) {
      const oldest = ceremonies.keys().next().value;
      if (oldest === undefined) break;
      ceremonies.delete(oldest);
    }
    const id = randomBytes(16).toString("base64url");
    ceremonies.set(id, {
      ...ceremony,
      expiresAt: now() + CEREMONY_LIFETIME_MS,
    });
    return id;
  }

  /** The pending ceremony, used up whatever happens next. */
  function takeCeremony(
    id: string,
    purpose: Purpose,
    sessionId?: number,
  ): PendingCeremony | null {
    const ceremony = ceremonies.get(id);
    ceremonies.delete(id);
    if (
      ceremony === undefined ||
      ceremony.purpose !== purpose ||
      ceremony.expiresAt < now() ||
      ceremony.sessionId !== sessionId
    ) {
      return null;
    }
    return ceremony;
  }

  const operatorRow = db.query<{ user_handle: string }, []>(
    "SELECT user_handle FROM operator WHERE id = 1",
  );
  const passkeyRows = db.query<PasskeyRow, []>(
    "SELECT * FROM passkeys ORDER BY id",
  );
  const passkeyByCredential = db.query<PasskeyRow, [string]>(
    "SELECT * FROM passkeys WHERE credential_id = ?",
  );
  /** The name a passkey was stored under, trimmed and cut as it is shown. */
  const passkeyNameOf = (id: number) =>
    db
      .query<{ name: string }, [number]>(
        "SELECT name FROM passkeys WHERE id = ?",
      )
      .get(id)?.name ?? "";

  function createSession(
    verifiedAt: number,
    verifiedWith: Session["verifiedWith"] = "passkey",
  ): SignedIn {
    const token = randomToken();
    const row = db
      .query<SessionRow, [Uint8Array, string, number, number, string]>(
        `INSERT INTO sessions (token_hash, csrf_token, created_at, verified_at,
           verified_with)
         VALUES (?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(sha256(token), randomToken(), now(), verifiedAt, verifiedWith);
    if (row === null) throw new Error("the session was not stored");
    return { token, session: sessionOf(row) };
  }

  function endSession(token: string | undefined): boolean {
    if (token === undefined || !TOKEN.test(token)) return false;
    return (
      db.query("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token))
        .changes === 1
    );
  }

  function storeRecoveryCodes(): string[] {
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
    db.run("DELETE FROM recovery_codes");
    const insert = db.query(
      "INSERT INTO recovery_codes (code_hash) VALUES (?)",
    );
    for (const code of codes) insert.run(sha256(normalisedRecoveryCode(code)));
    return codes;
  }

  function storePasskey(
    info: Awaited<
      ReturnType<typeof verifyRegistrationResponse>
    >["registrationInfo"] &
      object,
    name: string,
  ): number {
    const row = db
      .query<
        { id: number },
        [string, Uint8Array, number, string, string, number, string, string]
      >(
        `INSERT INTO passkeys (credential_id, public_key, counter, transports,
           aaguid, backed_up, name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(
        info.credential.id,
        info.credential.publicKey,
        info.credential.counter,
        JSON.stringify(info.credential.transports ?? []),
        info.aaguid,
        info.credentialBackedUp ? 1 : 0,
        name.trim().slice(0, 64) || "Passkey",
        new Date(now()).toISOString(),
      );
    if (row === null) throw new Error("the passkey was not stored");
    return row.id;
  }

  /** A verified registration, or null. Never throws on a bad response. */
  async function verifiedRegistration(response: unknown, challenge: string) {
    const parsed = registrationResponseSchema.safeParse(response);
    if (!parsed.success) return null;
    try {
      const result = await verifyRegistrationResponse({
        response: parsed.data as RegistrationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
      });
      return result.verified ? result.registrationInfo : null;
    } catch {
      return null;
    }
  }

  /** The passkey of a verified assertion, its counter moved on, or null. */
  async function verifiedAssertion(
    response: unknown,
    challenge: string,
  ): Promise<PasskeyRow | null> {
    const parsed = authenticationResponseSchema.safeParse(response);
    if (!parsed.success) return null;
    const passkey = passkeyByCredential.get(parsed.data.id);
    if (passkey === null) return null;
    try {
      const result = await verifyAuthenticationResponse({
        response: parsed.data as AuthenticationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: {
          id: passkey.credential_id,
          publicKey: new Uint8Array(passkey.public_key),
          counter: passkey.counter,
          transports: JSON.parse(passkey.transports) as string[],
        },
      });
      if (!result.verified) return null;
      db.query(
        "UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?",
      ).run(
        result.authenticationInfo.newCounter,
        new Date(now()).toISOString(),
        passkey.id,
      );
      return passkey;
    } catch {
      return null;
    }
  }

  function registrationOptions(userHandle: string) {
    return generateRegistrationOptions({
      rpName: RP_NAME,
      rpID,
      userName: OPERATOR_NAME,
      userDisplayName: "Operator",
      userID: Buffer.from(userHandle, "base64url"),
      attestationType: "none",
      excludeCredentials: passkeyRows.all().map((row) => ({
        id: row.credential_id,
        transports: JSON.parse(row.transports) as string[],
      })),
      authenticatorSelection: {
        residentKey: "required",
        userVerification: "required",
      },
      // Ed25519, ES256, RS256.
      supportedAlgorithmIDs: [-8, -7, -257],
    });
  }

  function authenticationOptions() {
    return generateAuthenticationOptions({
      rpID,
      userVerification: "required",
    });
  }

  function activeSetupToken(token: string): number | null {
    if (operatorRow.get() !== null) return null;
    const presented = sha256(token);
    let match: number | null = null;
    for (const row of db
      .query<{ id: number; token_hash: Uint8Array }, [number]>(
        "SELECT id, token_hash FROM setup_tokens WHERE used_at IS NULL AND expires_at >= ?",
      )
      .all(now())) {
      if (sameHash(row.token_hash, presented)) match = row.id;
    }
    return match;
  }

  function recoveryCodesLeft(): number {
    return (
      db
        .query<{ n: number }, []>(
          "SELECT COUNT(*) AS n FROM recovery_codes WHERE used_at IS NULL",
        )
        .get()?.n ?? 0
    );
  }

  const isRecent = (session: Session) =>
    now() - session.verifiedAt < RECENT_CHECK_MS;

  /** The session as stored now, if it still lasts and its check is recent. */
  function recentSession(session: Session): Session | null {
    const row = db
      .query<SessionRow, [number]>("SELECT * FROM sessions WHERE id = ?")
      .get(session.id);
    if (row === null) return null;
    const current = sessionOf(row);
    return now() - current.createdAt < SESSION_LIFETIME_MS && isRecent(current)
      ? current
      : null;
  }

  return {
    hasOperator() {
      return operatorRow.get() !== null;
    },

    issueSetupToken() {
      if (operatorRow.get() !== null) {
        throw new Error("The admin is already set up.");
      }
      const token = randomToken();
      db.transaction(() => {
        db.run("DELETE FROM setup_tokens");
        db.query(
          "INSERT INTO setup_tokens (token_hash, expires_at) VALUES (?, ?)",
        ).run(sha256(token), now() + SETUP_TOKEN_LIFETIME_MS);
      })();
      auditLog.append("console", "setup.token_issued", {});
      return token;
    },

    async startSetup(setupToken) {
      if (activeSetupToken(setupToken) === null) return null;
      const userHandle = randomToken();
      const options = await registrationOptions(userHandle);
      return {
        ceremonyId: startCeremony({
          purpose: "setup",
          challenge: options.challenge,
          userHandle,
        }),
        options,
      };
    },

    async finishSetup(ceremonyId, response, passkeyName) {
      const ceremony = takeCeremony(ceremonyId, "setup");
      const info =
        ceremony === null
          ? null
          : await verifiedRegistration(response, ceremony.challenge);
      // The token may have been used or replaced meanwhile.
      const tokenRow = db
        .query<{ id: number }, [number]>(
          "SELECT id FROM setup_tokens WHERE used_at IS NULL AND expires_at >= ?",
        )
        .get(now());
      const userHandle = ceremony?.userHandle;
      if (
        info === null ||
        tokenRow === null ||
        userHandle === undefined ||
        operatorRow.get() !== null
      ) {
        auditLog.append("anonymous", "setup.failed", {});
        return null;
      }
      const done = db.transaction(() => {
        db.query(
          "INSERT INTO operator (id, user_handle, created_at) VALUES (1, ?, ?)",
        ).run(userHandle, new Date(now()).toISOString());
        const passkeyId = storePasskey(info, passkeyName);
        // The setup signs in with it: its first use.
        db.query("UPDATE passkeys SET last_used_at = ? WHERE id = ?").run(
          new Date(now()).toISOString(),
          passkeyId,
        );
        db.query("UPDATE setup_tokens SET used_at = ? WHERE id = ?").run(
          new Date(now()).toISOString(),
          tokenRow.id,
        );
        const recoveryCodes = storeRecoveryCodes();
        auditLog.append("operator", "setup.completed", { passkeyId });
        return { ...createSession(now()), recoveryCodes };
      })();
      return done;
    },

    async startSignIn() {
      const options = await authenticationOptions();
      return {
        ceremonyId: startCeremony({
          purpose: "sign-in",
          challenge: options.challenge,
        }),
        options,
      };
    },

    async finishSignIn(ceremonyId, response, previousToken) {
      const ceremony = takeCeremony(ceremonyId, "sign-in");
      const passkey =
        ceremony === null
          ? null
          : await verifiedAssertion(response, ceremony.challenge);
      if (passkey === null) {
        auditLog.append("anonymous", "sign_in.failed", {});
        return null;
      }
      endSession(previousToken);
      return db.transaction(() => {
        auditLog.append("operator", "sign_in.succeeded", {
          passkeyId: passkey.id,
        });
        securityMail({ kind: "sign_in", passkeyName: passkey.name });
        return createSession(now());
      })();
    },

    signInWithRecoveryCode(code) {
      const presented = sha256(normalisedRecoveryCode(code));
      let match: number | null = null;
      for (const row of db
        .query<{ id: number; code_hash: Uint8Array }, []>(
          "SELECT id, code_hash FROM recovery_codes WHERE used_at IS NULL",
        )
        .all()) {
        if (sameHash(row.code_hash, presented)) match = row.id;
      }
      if (match === null) {
        auditLog.append("anonymous", "sign_in.recovery_code_refused", {});
        return null;
      }
      const codeId = match;
      return db.transaction(() => {
        db.query("UPDATE recovery_codes SET used_at = ? WHERE id = ?").run(
          new Date(now()).toISOString(),
          codeId,
        );
        db.run("DELETE FROM sessions");
        const codesLeft = recoveryCodesLeft();
        auditLog.append("operator", "sign_in.recovery_code_used", {
          codesLeft,
        });
        securityMail({ kind: "recovery_code_used", codesLeft });
        return createSession(now(), "recovery_code");
      })();
    },

    recoveryCodesLeft,

    session(token) {
      if (token === undefined || !TOKEN.test(token)) return null;
      const presented = sha256(token);
      const row = db
        .query<SessionRow, [Uint8Array]>(
          "SELECT * FROM sessions WHERE token_hash = ?",
        )
        .get(presented);
      if (row === null || !sameHash(row.token_hash, presented)) return null;
      if (now() - row.created_at >= SESSION_LIFETIME_MS) {
        db.query("DELETE FROM sessions WHERE id = ?").run(row.id);
        return null;
      }
      return sessionOf(row);
    },

    isRecent,

    async startReauth(session) {
      const options = await authenticationOptions();
      return {
        ceremonyId: startCeremony({
          purpose: "reauth",
          challenge: options.challenge,
          sessionId: session.id,
        }),
        options,
      };
    },

    async finishReauth(session, ceremonyId, response) {
      const ceremony = takeCeremony(ceremonyId, "reauth", session.id);
      const passkey =
        ceremony === null
          ? null
          : await verifiedAssertion(response, ceremony.challenge);
      if (passkey === null) {
        auditLog.append("operator", "reauth.failed", {});
        return null;
      }
      const token = randomToken();
      const row = db
        .query<SessionRow, [Uint8Array, number, number]>(
          "UPDATE sessions SET token_hash = ?, verified_at = ?, verified_with = 'passkey' WHERE id = ? RETURNING *",
        )
        .get(sha256(token), now(), session.id);
      if (row === null) return null;
      auditLog.append("operator", "reauth.succeeded", {
        passkeyId: passkey.id,
      });
      return { token, session: sessionOf(row) };
    },

    async startAddPasskey(session) {
      const current = recentSession(session);
      const operator = operatorRow.get();
      if (current === null || operator === null) return null;
      const options = await registrationOptions(operator.user_handle);
      return {
        ceremonyId: startCeremony({
          purpose: "add-passkey",
          challenge: options.challenge,
          sessionId: current.id,
        }),
        options,
      };
    },

    async finishAddPasskey(session, ceremonyId, response, name) {
      const ceremony = takeCeremony(ceremonyId, "add-passkey", session.id);
      const info =
        ceremony === null || recentSession(session) === null
          ? null
          : await verifiedRegistration(response, ceremony.challenge);
      // The same passkey twice: the authenticator usually refuses it first.
      if (
        info === null ||
        passkeyByCredential.get(info.credential.id) !== null
      ) {
        auditLog.append("operator", "passkey.add_failed", {});
        return false;
      }
      db.transaction(() => {
        const passkeyId = storePasskey(info, name);
        auditLog.append("operator", "passkey.added", { passkeyId });
        securityMail({
          kind: "passkey_added",
          passkeyName: passkeyNameOf(passkeyId),
        });
      })();
      return true;
    },

    removePasskey(session, passkeyId) {
      const current = recentSession(session);
      if (current === null || passkeyRows.all().length <= 1) return false;
      return db.transaction(() => {
        const removed =
          db.query("DELETE FROM passkeys WHERE id = ?").run(passkeyId)
            .changes === 1;
        if (!removed) return false;
        db.query("DELETE FROM sessions WHERE id <> ?").run(current.id);
        auditLog.append("operator", "passkey.removed", { passkeyId });
        return true;
      })();
    },

    passkeys() {
      return passkeyRows.all().map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
        backedUp: row.backed_up === 1,
      }));
    },

    regenerateRecoveryCodes(session) {
      if (recentSession(session) === null) return null;
      return db.transaction(() => {
        const codes = storeRecoveryCodes();
        auditLog.append("operator", "recovery_codes.regenerated", {});
        return codes;
      })();
    },

    signOut(token) {
      if (endSession(token)) auditLog.append("operator", "sign_out", {});
    },
  };
}
