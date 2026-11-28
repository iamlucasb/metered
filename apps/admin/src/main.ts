import { join } from "node:path";
import { readRequestSigner } from "@metered/protocol";
import { openAdminDatabase } from "./admin-database";
import { createAuditLog } from "./audit-log";
import { createAuth } from "./auth";
import { createClients } from "./billing/clients";
import { createLedger } from "./billing/ledger";
import { createLedgerSync } from "./billing/ledger-sync";
import { createSmtpMailer } from "./billing/mailer";
import { createReminders } from "./billing/reminders";
import { loadConfig } from "./config";
import { createGatewayClient, GatewayUnavailableError } from "./gateway-client";
import { createAdminApp, MAX_REQUEST_BODY_BYTES } from "./web/admin-app";

// The admin process: checks its settings, opens its own SQLite file on its
// data volume, and serves the operator's interface. Every 30 seconds it
// pulls the gateway's consumption reports into the ledger, sends back the
// balances, and sends the reminders due. Any setup error stops it at once.
// Logs are JSON lines: no session token, no key, no content.

type LogLine = {
  readonly level: "info" | "error";
  readonly msg: string;
} & Readonly<Record<string, string | number | boolean | null>>;

const log = (line: LogLine) => console.log(JSON.stringify(line));

function setUp() {
  try {
    const config = loadConfig(process.env);
    const db = openAdminDatabase(join(config.dataDir, "admin.sqlite"));
    return { config, db };
  } catch (error) {
    // Setup errors name variables, never a value.
    log({
      level: "error",
      msg: "admin not started",
      reason: error instanceof Error ? error.message : "unknown",
    });
    process.exit(1);
  }
}

const { config, db } = setUp();
const auditLog = createAuditLog(db);
const auth = createAuth({ db, origin: config.origin, auditLog });
const gateway = createGatewayClient({
  baseUrl: config.gatewayUrl,
  signer: readRequestSigner(config.signingKey),
});
const clients = createClients({ db, auditLog });
const reminders = createReminders({
  db,
  auditLog,
  clients,
  mailer: config.mail === null ? null : createSmtpMailer(config.mail),
  log,
});
const ledger = createLedger({
  db,
  auditLog,
  clients,
  balanceAlerts: reminders,
  maxMovementHundredths: config.maxMovementHundredths,
});
const sync = createLedgerSync({ gateway, ledger });

/** The gateway's status, or the kind of error: never a value or a mail. */
const reason = (error: unknown) =>
  error instanceof GatewayUnavailableError
    ? error.message
    : error instanceof Error
      ? error.name
      : "unknown";

/** Pulls and debits the reports, sends the balances, then the reminders. */
async function billingTick(scheduleReminders: boolean) {
  try {
    const outcome = await sync.run();
    if (outcome.refusedDebits > 0) {
      // The gateway holds other amounts for these reports: a restored
      // backup on one side, most likely. Nothing is overwritten.
      log({
        level: "error",
        msg: "debits refused by the gateway",
        refused: outcome.refusedDebits,
      });
    }
  } catch (error) {
    log({ level: "error", msg: "ledger sync failed", reason: reason(error) });
  }
  try {
    if (scheduleReminders) reminders.schedule();
    await reminders.deliver();
  } catch (error) {
    log({ level: "error", msg: "reminders failed", reason: reason(error) });
  }
}
const BILLING_TICK_MS = 30_000;
const billingTimer = setInterval(() => void billingTick(true), BILLING_TICK_MS);
void billingTick(true);

const app = createAdminApp({
  auth,
  auditLog,
  gateway,
  billing: {
    clients,
    ledger,
    reminders,
    syncSoon: () => void billingTick(false),
  },
  origin: config.origin,
  log,
});

const server = Bun.serve({
  port: config.port,
  hostname: config.host,
  fetch: app.fetch,
  maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
});

log({
  level: "info",
  msg: "admin started",
  port: server.port ?? null,
  setUp: auth.hasOperator(),
  mail: config.mail !== null,
});

async function shutdown(signal: string) {
  log({ level: "info", msg: "admin stopping", signal });
  clearInterval(billingTimer);
  await server.stop();
  db.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
