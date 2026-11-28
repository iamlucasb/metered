import { join } from "node:path";
import { readRequestSigner } from "@metered/protocol";
import { openAdminDatabase } from "./admin-database";
import { createAuditLog } from "./audit-log";
import { createAuth } from "./auth";
import { loadConfig } from "./config";
import { createGatewayClient } from "./gateway-client";
import { createAdminApp, MAX_REQUEST_BODY_BYTES } from "./web/admin-app";

// The admin process: checks its settings, opens its own SQLite file on its
// data volume, and serves the operator's interface. Any setup error stops it
// at once. Logs are JSON lines: no session token, no key, no content.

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
const app = createAdminApp({
  auth,
  auditLog,
  gateway: createGatewayClient({
    baseUrl: config.gatewayUrl,
    signer: readRequestSigner(config.signingKey),
  }),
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
});

async function shutdown(signal: string) {
  log({ level: "info", msg: "admin stopping", signal });
  await server.stop();
  db.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
