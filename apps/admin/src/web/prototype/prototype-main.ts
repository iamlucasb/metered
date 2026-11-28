import { Database } from "bun:sqlite";
import { createAuditLog } from "../../audit-log";
import { type Auth, createAuth, type Session } from "../../auth";
import { createAdminApp } from "../admin-app";
import {
  createPrototypeGateway,
  PROTO_PASSKEYS,
  PROTO_RECOVERY_CODES_LEFT,
  PROTOTYPE_NOW,
  seedAuditLog,
} from "./prototype-data";

// `bun run prototype`: the admin with four style variants, fictitious data
// and NO SIGN-IN.
//
// ############################################################################
// #  PROTOTYPE ONLY, branch prototype/admin-styles, never merged to main.     #
// #  The passkey sign-in is BYPASSED: every request is a signed-in operator.  #
// #  Listens on 127.0.0.1 only. Everything is in memory: nothing is kept.     #
// ############################################################################

process.env["METERED_PROTOTYPE"] = "1";
if (process.env.NODE_ENV === "production") {
  console.error("The prototype never runs with NODE_ENV=production.");
  process.exit(1);
}

const port = Number(process.env["PROTOTYPE_PORT"]) || 4321;
const origin = `http://localhost:${port}`;
const db = new Database(":memory:", { strict: true });
let clock = PROTOTYPE_NOW;
const auditLog = createAuditLog(db, () => clock);
seedAuditLog(auditLog, (time) => {
  clock = time;
});
clock = PROTOTYPE_NOW;

const realAuth = createAuth({ db, origin, auditLog, now: () => clock });
const prototypeSession: Session = {
  id: 1,
  createdAt: PROTOTYPE_NOW - 120_000,
  verifiedAt: PROTOTYPE_NOW - 60_000,
  csrfToken: "prototype-not-a-secret",
};
// PROTOTYPE BYPASS: a session for everyone, a recent passkey check, stub
// passkeys. Never do this outside this branch.
const auth: Auth = {
  ...realAuth,
  hasOperator: () => true,
  session: () => prototypeSession,
  isRecent: () => true,
  passkeys: () => [...PROTO_PASSKEYS],
  recoveryCodesLeft: () => PROTO_RECOVERY_CODES_LEFT,
  signOut: () => {},
};

const app = createAdminApp({
  auth,
  auditLog,
  gateway: createPrototypeGateway(),
  origin,
  now: () => PROTOTYPE_NOW,
});

Bun.serve({ port, hostname: "127.0.0.1", fetch: app.fetch });

console.log(
  [
    "",
    "  metered admin, PROTOTYPE (passkey sign-in bypassed, fictitious data)",
    "",
    `  ${origin}/?variant=A   A · Sobre`,
    `  ${origin}/?variant=B   B · Console`,
    `  ${origin}/?variant=C   C · Finance`,
    `  ${origin}/?variant=D   D · Cartes`,
    "",
    "  ← → or the bottom bar switch variants. Ctrl+C to stop.",
    "",
  ].join("\n"),
);
