import { join } from "node:path";
import { readRequestSigner } from "@iamlucasb/metered-protocol";
import { createAcknowledgements } from "./acknowledgements";
import { openKnownAdminDatabase } from "./admin-migrations";
import { createAuditLog } from "./audit-log";
import { createAuth } from "./auth";
import { createClientStates } from "./billing/client-states";
import { createClients } from "./billing/clients";
import { createEcbSource } from "./billing/ecb";
import { createExchangeRateFeed } from "./billing/exchange-rate-feed";
import { createLedger } from "./billing/ledger";
import { createLedgerSync } from "./billing/ledger-sync";
import { createSmtpMailer } from "./billing/mailer";
import { createReminders } from "./billing/reminders";
import { loadConfig } from "./config";
import { createGatewayClient, GatewayUnavailableError } from "./gateway-client";
import { createOperatorMails } from "./operator-mails";
import { createOperatorSettings } from "./operator-settings";
import { createModelsDevSource } from "./prices/models-dev";
import { createPriceBook } from "./prices/price-book";
import { createAdminApp, MAX_REQUEST_BODY_BYTES } from "./web/admin-app";
import { setDisplayTimeZone } from "./web/format";

// The admin process: checks its settings, opens its own SQLite file on its
// data volume, and serves the operator's interface. Every 30 seconds it
// pulls the gateway's consumption reports into the ledger, sends back the
// balances and the clients' states, and sends the reminders due; it reads
// the gateway's alerts and sends the operator's mails (ADR 0040); once a day
// it reads the ECB's USD rate (ADR 0036) and checks the price list against
// models.dev, an alert only. Any setup error stops it at once.
// Logs are JSON lines: no session token, no key, no content.

type LogLine = {
  readonly level: "info" | "error";
  readonly msg: string;
} & Readonly<Record<string, string | number | boolean | null>>;

const log = (line: LogLine) => console.log(JSON.stringify(line));

function setUp() {
  try {
    const config = loadConfig(process.env);
    const db = openKnownAdminDatabase(join(config.dataDir, "admin.sqlite"));
    return { config, db };
  } catch (error) {
    // Setup errors name variables or schema steps, never a value.
    log({
      level: "error",
      msg: "admin not started",
      reason: error instanceof Error ? error.message : "unknown",
    });
    process.exit(1);
  }
}

const { config, db } = setUp();
setDisplayTimeZone(config.timeZone);
const auditLog = createAuditLog(db);
/** The gateway's status, or the kind of error: never a value or a mail. */
const reason = (error: unknown) =>
  error instanceof GatewayUnavailableError
    ? error.message
    : error instanceof Error
      ? error.name
      : "unknown";

const mailer = config.mail === null ? null : createSmtpMailer(config.mail);
const operatorMails = createOperatorMails({ db, mailer, log });
/** Sends the operator's mails due; a failure is logged per mail. */
async function deliverOperatorMails() {
  try {
    await operatorMails.deliver();
  } catch (error) {
    log({
      level: "error",
      msg: "operator mails failed",
      reason: reason(error),
    });
  }
}
const auth = createAuth({
  db,
  origin: config.origin,
  auditLog,
  // A security mail goes out at once, once the sign-in is committed.
  securityMails: {
    queueSecurityMail(event) {
      operatorMails.queueSecurityMail(event);
      setTimeout(() => void deliverOperatorMails(), 0);
    },
  },
});
const gateway = createGatewayClient({
  baseUrl: config.gatewayUrl,
  signer: readRequestSigner(config.signingKey),
});
const clients = createClients({ db, auditLog });
const operatorSettings = createOperatorSettings({ db, auditLog });
const reminders = createReminders({
  db,
  auditLog,
  clients,
  mailer,
  log,
  signature: () => operatorSettings.operatorName(),
  invoiceRemindersOn: () => operatorSettings.invoiceRemindersOn(),
});
const ledger = createLedger({
  db,
  auditLog,
  clients,
  maxMovementHundredths: config.maxMovementHundredths,
});
const clientStates = createClientStates({
  db,
  clients,
  ledger,
  gateway,
  auditLog,
});
const exchangeRates = createExchangeRateFeed({
  db,
  clients,
  auditLog,
  source: createEcbSource({ url: config.exchangeRate.ecbUrl }),
  maxChangePercent: config.exchangeRate.maxChangePercent,
  staleAfterDays: config.exchangeRate.staleAfterDays,
  log,
});
const sync = createLedgerSync({ gateway, ledger, clientStates, reminders });
const prices = createPriceBook({
  db,
  auditLog,
  gateway,
  catalog: createModelsDevSource(config.modelsDev),
  mailer,
  log,
});

/** Pulls and debits the reports, sends the balances, then the reminders. */
async function billingTick(scheduleReminders: boolean) {
  try {
    const outcome = await sync.run();
    if (outcome.conflicts > 0) {
      // The gateway sent reports that disagree with the ledger's under
      // their id or copy: one store restored from a backup, most likely.
      // They are not debited; the overview lists them.
      log({
        level: "error",
        msg: "gateway reports in conflict",
        conflicts: outcome.conflicts,
      });
    }
    if (outcome.clientStates.refused > 0) {
      // A threshold under the gateway's floor, or versions the admin cannot
      // follow (one side restored from a backup): the client pages say which.
      log({
        level: "error",
        msg: "client states refused by the gateway",
        refused: outcome.clientStates.refused,
      });
    }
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
  try {
    operatorMails.recordGatewayAlerts(await gateway.gatewayAlerts());
  } catch (error) {
    log({
      level: "error",
      msg: "gateway alerts not read",
      reason: reason(error),
    });
  }
  await deliverOperatorMails();
}
const BILLING_TICK_MS = 30_000;
const billingTimer = setInterval(() => void billingTick(true), BILLING_TICK_MS);
void billingTick(true);

/**
 * The daily ECB rate, in the automatic mode: a new rate changes every
 * client's state, so the gateway gets them at once. A failed read is tried
 * again at the next tick.
 */
async function exchangeRateTick() {
  try {
    const check = await exchangeRates.updateIfDue();
    if (check?.outcome === "updated") void billingTick(false);
  } catch (error) {
    log({
      level: "error",
      msg: "exchange rate check failed",
      reason: reason(error),
    });
  }
}
const EXCHANGE_RATE_TICK_MS = 60 * 60 * 1000;
const exchangeRateTimer = setInterval(
  () => void exchangeRateTick(),
  EXCHANGE_RATE_TICK_MS,
);
void exchangeRateTick();

/** The daily check of the price list against models.dev: it only alerts. */
async function priceCheckTick() {
  try {
    const check = await prices.checkDriftIfDue();
    if (check?.outcome === "failed") {
      log({ level: "error", msg: "price check failed", reason: check.reason });
    } else if (check !== null) {
      log({
        level: "info",
        msg: "price check done",
        commit: check.commit,
        findings: check.findings.length,
      });
    }
  } catch (error) {
    log({ level: "error", msg: "price check failed", reason: reason(error) });
  }
}
const PRICE_CHECK_TICK_MS = 60 * 60 * 1000;
const priceCheckTimer = setInterval(
  () => void priceCheckTick(),
  PRICE_CHECK_TICK_MS,
);
void priceCheckTick();

const app = createAdminApp({
  auth,
  auditLog,
  prices,
  acknowledgements: createAcknowledgements({ db, auditLog }),
  operatorSettings,
  gateway,
  billing: {
    clients,
    ledger,
    reminders,
    clientStates,
    exchangeRates,
    updateExchangeRateSoon: () => void exchangeRateTick(),
    thresholdFloorHundredths: config.thresholdFloorHundredths,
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
  clearInterval(priceCheckTimer);
  clearInterval(exchangeRateTimer);
  await server.stop();
  db.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
