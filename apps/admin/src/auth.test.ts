import type { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openAdminDatabase } from "./admin-database";
import { type AuditLog, createAuditLog } from "./audit-log";
import { type Auth, createAuth, type SignedIn } from "./auth";
import type { SecurityEvent } from "./operator-mails";
import {
  createSoftAuthenticator,
  type SoftAuthenticator,
  type SoftAuthenticatorSettings,
} from "./testing/soft-authenticator";

const ORIGIN = "https://admin.example.test";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let dir: string;
let db: Database;
let auditLog: AuditLog;
let auth: Auth;
let now: number;
let settings: SoftAuthenticatorSettings;
let passkey: SoftAuthenticator;
/** The security mails auth queued, in order. */
let securityMails: SecurityEvent[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "metered-admin-auth-"));
  db = openAdminDatabase(join(dir, "admin.sqlite"));
  now = Date.UTC(2030, 0, 15, 8, 0, 0);
  auditLog = createAuditLog(db, () => now);
  securityMails = [];
  auth = createAuth({
    db,
    origin: ORIGIN,
    auditLog,
    securityMails: { queueSecurityMail: (event) => securityMails.push(event) },
    now: () => now,
  });
  settings = { origin: ORIGIN };
  passkey = createSoftAuthenticator(settings);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function lastAction(): string | undefined {
  return auditLog.entries({ limit: 1 })[0]?.action;
}

type SetUp = SignedIn & { recoveryCodes: string[] };

async function setUp(): Promise<SetUp> {
  const start = await auth.startSetup(auth.issueSetupToken());
  if (start === null) throw new Error("setup refused");
  const done = await auth.finishSetup(
    start.ceremonyId,
    passkey.register(start.options),
    "Laptop",
  );
  if (done === null) throw new Error("setup failed");
  return done;
}

async function signIn(previousToken?: string): Promise<SignedIn | null> {
  const start = await auth.startSignIn();
  return auth.finishSignIn(
    start.ceremonyId,
    passkey.authenticate(start.options),
    previousToken,
  );
}

describe("first-run setup", () => {
  it("enrols the first passkey with a setup token, signs in, and gives recovery codes once", async () => {
    expect(auth.hasOperator()).toBe(false);
    const done = await setUp();
    expect(auth.hasOperator()).toBe(true);
    expect(auth.session(done.token)).not.toBeNull();
    expect(done.recoveryCodes).toHaveLength(10);
    for (const code of done.recoveryCodes) {
      expect(code).toMatch(
        /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/,
      );
    }
    expect(auth.passkeys()).toEqual([
      expect.objectContaining({ id: 1, name: "Laptop" }),
    ]);
    expect(
      auditLog
        .entries()
        .map((entry) => entry.action)
        .reverse(),
    ).toEqual(["setup.token_issued", "setup.completed"]);
  });

  it("asks for a resident passkey that verifies its user, for this site", async () => {
    const start = await auth.startSetup(auth.issueSetupToken());
    expect(start?.options.rp.id).toBe("admin.example.test");
    expect(start?.options.authenticatorSelection).toMatchObject({
      residentKey: "required",
      userVerification: "required",
    });
  });

  it("refuses a wrong setup token", async () => {
    auth.issueSetupToken();
    expect(await auth.startSetup("not-the-token")).toBeNull();
  });

  it("refuses a setup token once used", async () => {
    const token = auth.issueSetupToken();
    const start = await auth.startSetup(token);
    if (start === null) throw new Error("setup refused");
    await auth.finishSetup(
      start.ceremonyId,
      passkey.register(start.options),
      "Laptop",
    );
    expect(await auth.startSetup(token)).toBeNull();
  });

  it("refuses a setup token after 30 minutes", async () => {
    const token = auth.issueSetupToken();
    now += 30 * MINUTE + 1;
    expect(await auth.startSetup(token)).toBeNull();
  });

  it("keeps only the last setup token issued", async () => {
    const first = auth.issueSetupToken();
    auth.issueSetupToken();
    expect(await auth.startSetup(first)).toBeNull();
  });

  it("issues no setup token once an operator exists", async () => {
    await setUp();
    expect(() => auth.issueSetupToken()).toThrow("already set up");
  });

  it("refuses a passkey that did not verify its user", async () => {
    const start = await auth.startSetup(auth.issueSetupToken());
    if (start === null) throw new Error("setup refused");
    settings.userVerified = false;
    expect(
      await auth.finishSetup(
        start.ceremonyId,
        passkey.register(start.options),
        "Laptop",
      ),
    ).toBeNull();
    expect(auth.hasOperator()).toBe(false);
    expect(lastAction()).toBe("setup.failed");
  });

  it("stores neither the setup token, the session token nor the recovery codes", async () => {
    const token = auth.issueSetupToken();
    const start = await auth.startSetup(token);
    if (start === null) throw new Error("setup refused");
    const done = await auth.finishSetup(
      start.ceremonyId,
      passkey.register(start.options),
      "Laptop",
    );
    if (done === null) throw new Error("setup failed");
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    const file = readFileSync(join(dir, "admin.sqlite")).toString("latin1");
    expect(file).not.toContain(token);
    expect(file).not.toContain(done.token);
    for (const code of done.recoveryCodes) {
      expect(file).not.toContain(code);
      expect(file).not.toContain(code.replaceAll("-", ""));
    }
  });
});

describe("sign-in with a passkey", () => {
  beforeEach(async () => {
    await setUp();
  });

  it("signs in with the enrolled passkey: a new 256-bit session token", async () => {
    const signedIn = await signIn();
    expect(signedIn?.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(auth.session(signedIn?.token)).toMatchObject({
      csrfToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    expect(lastAction()).toBe("sign_in.succeeded");
  });

  it("mails the operator on each sign-in, naming the passkey, and never on a refused one", async () => {
    expect(securityMails).toEqual([]);
    await signIn();
    expect(securityMails).toEqual([{ kind: "sign_in", passkeyName: "Laptop" }]);
    const start = await auth.startSignIn();
    await auth.finishSignIn(start.ceremonyId, { id: "not-a-response" });
    expect(securityMails).toHaveLength(1);
  });

  it("asks the passkey to verify its user, for this site", async () => {
    const start = await auth.startSignIn();
    expect(start.options.userVerification).toBe("required");
    expect(start.options.rpId).toBe("admin.example.test");
  });

  it("refuses a passkey it does not know, and logs the failure", async () => {
    const stranger = createSoftAuthenticator({ origin: ORIGIN });
    stranger.register({
      rp: { id: "admin.example.test", name: "elsewhere" },
      user: { id: "dXNlcg", name: "someone", displayName: "someone" },
      challenge: "Y2hhbGxlbmdl",
      pubKeyCredParams: [{ alg: -7, type: "public-key" }],
    });
    const start = await auth.startSignIn();
    expect(
      await auth.finishSignIn(
        start.ceremonyId,
        stranger.authenticate(start.options),
      ),
    ).toBeNull();
    expect(lastAction()).toBe("sign_in.failed");
  });

  it("refuses an assertion made on another site", async () => {
    settings.reportedOrigin = "https://admin.example.invalid";
    expect(await signIn()).toBeNull();
  });

  it("refuses an assertion without user verification", async () => {
    settings.userVerified = false;
    expect(await signIn()).toBeNull();
  });

  it("uses each challenge once", async () => {
    const start = await auth.startSignIn();
    const response = passkey.authenticate(start.options);
    expect(await auth.finishSignIn(start.ceremonyId, response)).not.toBeNull();
    expect(await auth.finishSignIn(start.ceremonyId, response)).toBeNull();
  });

  it("refuses a challenge older than 5 minutes", async () => {
    const start = await auth.startSignIn();
    const response = passkey.authenticate(start.options);
    now += 5 * MINUTE + 1;
    expect(await auth.finishSignIn(start.ceremonyId, response)).toBeNull();
  });

  it("refuses a signature counter that goes back, the sign of a cloned passkey", async () => {
    settings.counter = 7;
    expect(await signIn()).not.toBeNull();
    settings.counter = 3;
    expect(await signIn()).toBeNull();
  });

  it("refuses a response that is not a WebAuthn response", async () => {
    const start = await auth.startSignIn();
    expect(
      await auth.finishSignIn(start.ceremonyId, { id: "x", nonsense: true }),
    ).toBeNull();
  });

  it("ends the session presented at sign-in: the token rotates", async () => {
    const first = await signIn();
    const second = await signIn(first?.token);
    expect(second?.token).not.toBe(first?.token);
    expect(auth.session(first?.token)).toBeNull();
    expect(auth.session(second?.token)).not.toBeNull();
  });
});

describe("sessions", () => {
  let signedIn: SignedIn;

  beforeEach(async () => {
    signedIn = await setUp();
  });

  it("ends a session 12 hours after sign-in, whatever happened since", async () => {
    now += 11 * HOUR;
    const start = await auth.startReauth(signedIn.session);
    const renewed = await auth.finishReauth(
      signedIn.session,
      start.ceremonyId,
      passkey.authenticate(start.options),
    );
    now += HOUR;
    expect(auth.session(renewed?.token)).toBeNull();
  });

  it("knows no session for a missing, malformed or unknown token", () => {
    expect(auth.session(undefined)).toBeNull();
    expect(auth.session("short")).toBeNull();
    expect(auth.session("A".repeat(43))).toBeNull();
  });

  it("signs out: the token no longer opens a session", () => {
    auth.signOut(signedIn.token);
    expect(auth.session(signedIn.token)).toBeNull();
    expect(lastAction()).toBe("sign_out");
  });
});

describe("re-authentication for sensitive operations", () => {
  let signedIn: SignedIn;

  beforeEach(async () => {
    signedIn = await setUp();
  });

  it("counts a passkey check as recent for 15 minutes", () => {
    expect(auth.isRecent(signedIn.session)).toBe(true);
    now += 15 * MINUTE;
    const session = auth.session(signedIn.token);
    if (session === null) throw new Error("no session");
    expect(auth.isRecent(session)).toBe(false);
  });

  it("renews the check with the passkey, and rotates the session token", async () => {
    now += 20 * MINUTE;
    const start = await auth.startReauth(signedIn.session);
    const renewed = await auth.finishReauth(
      signedIn.session,
      start.ceremonyId,
      passkey.authenticate(start.options),
    );
    if (renewed === null) throw new Error("re-authentication failed");
    expect(auth.isRecent(renewed.session)).toBe(true);
    expect(renewed.session.csrfToken).toBe(signedIn.session.csrfToken);
    expect(auth.session(signedIn.token)).toBeNull();
    expect(lastAction()).toBe("reauth.succeeded");
  });

  it("refuses a re-authentication started by another session", async () => {
    const other = await signIn();
    if (other === null) throw new Error("sign-in failed");
    const start = await auth.startReauth(other.session);
    expect(
      await auth.finishReauth(
        signedIn.session,
        start.ceremonyId,
        passkey.authenticate(start.options),
      ),
    ).toBeNull();
    expect(lastAction()).toBe("reauth.failed");
  });
});

describe("recovery codes", () => {
  let done: SetUp;

  beforeEach(async () => {
    done = await setUp();
  });

  it("signs in once with each code, whatever its case and dashes", () => {
    const code = done.recoveryCodes[0] ?? "";
    const typed = code.toLowerCase().replaceAll("-", " ");
    const signedIn = auth.signInWithRecoveryCode(typed);
    expect(auth.session(signedIn?.token)).not.toBeNull();
    expect(auth.recoveryCodesLeft()).toBe(9);
    expect(auth.signInWithRecoveryCode(code)).toBeNull();
    expect(lastAction()).toBe("sign_in.recovery_code_refused");
  });

  it("ends every other session on a recovery, and counts as a recent check", () => {
    const signedIn = auth.signInWithRecoveryCode(done.recoveryCodes[1] ?? "");
    if (signedIn === null) throw new Error("recovery failed");
    expect(auth.session(done.token)).toBeNull();
    expect(auth.isRecent(signedIn.session)).toBe(true);
    expect(
      auditLog
        .entries()
        .find((entry) => entry.action === "sign_in.recovery_code_used")
        ?.details,
    ).toEqual({ codesLeft: 9 });
  });

  it("refuses a code it never gave", () => {
    expect(auth.signInWithRecoveryCode("0000-0000-0000-0000")).toBeNull();
  });

  it("mails the operator when a code is used, with the codes left, and never on a refused one", () => {
    auth.signInWithRecoveryCode("0000-0000-0000-0000");
    expect(securityMails).toEqual([]);
    auth.signInWithRecoveryCode(done.recoveryCodes[0] ?? "");
    expect(securityMails).toEqual([
      { kind: "recovery_code_used", codesLeft: 9 },
    ]);
  });

  it("replaces every code after a recent passkey check", () => {
    const fresh = auth.regenerateRecoveryCodes(done.session);
    expect(fresh).toHaveLength(10);
    expect(auth.signInWithRecoveryCode(done.recoveryCodes[2] ?? "")).toBeNull();
    expect(auth.signInWithRecoveryCode(fresh?.[0] ?? "")).not.toBeNull();
  });

  it("does not replace the codes without a recent passkey check", () => {
    now += 16 * MINUTE;
    expect(auth.regenerateRecoveryCodes(done.session)).toBeNull();
  });
});

describe("passkeys", () => {
  let done: SetUp;

  beforeEach(async () => {
    done = await setUp();
  });

  async function addSecondPasskey(session = done.session) {
    const second = createSoftAuthenticator({ origin: ORIGIN });
    const start = await auth.startAddPasskey(session);
    if (start === null) return { second, added: false };
    const added = await auth.finishAddPasskey(
      session,
      start.ceremonyId,
      second.register(start.options),
      "Phone",
    );
    return { second, added };
  }

  it("adds a second passkey after a recent check, and it signs in", async () => {
    const { second, added } = await addSecondPasskey();
    expect(added).toBe(true);
    expect(auth.passkeys().map((key) => key.name)).toEqual(["Laptop", "Phone"]);
    const start = await auth.startSignIn();
    expect(
      await auth.finishSignIn(
        start.ceremonyId,
        second.authenticate(start.options),
      ),
    ).not.toBeNull();
    expect(lastAction()).toBe("sign_in.succeeded");
  });

  it("mails the operator when a passkey is added, naming it", async () => {
    await addSecondPasskey();
    expect(securityMails).toEqual([
      { kind: "passkey_added", passkeyName: "Phone" },
    ]);
    now += 16 * MINUTE;
    await addSecondPasskey();
    expect(securityMails).toHaveLength(1);
  });

  it("excludes the passkeys already enrolled", async () => {
    const start = await auth.startAddPasskey(done.session);
    expect(start?.options.excludeCredentials).toEqual([
      expect.objectContaining({ id: passkey.credentialId }),
    ]);
  });

  it("adds no passkey without a recent check", async () => {
    now += 16 * MINUTE;
    expect(await auth.startAddPasskey(done.session)).toBeNull();
  });

  it("removes a passkey, and ends the other sessions", async () => {
    await addSecondPasskey();
    const other = await signIn();
    expect(auth.removePasskey(done.session, 1)).toBe(true);
    expect(auth.passkeys().map((key) => key.name)).toEqual(["Phone"]);
    expect(auth.session(other?.token)).toBeNull();
    expect(auth.session(done.token)).not.toBeNull();
    expect(await signIn()).toBeNull();
  });

  it("never removes the last passkey", () => {
    expect(auth.removePasskey(done.session, 1)).toBe(false);
  });
});
