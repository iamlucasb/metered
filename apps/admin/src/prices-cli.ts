import { join } from "node:path";
import { readRequestSigner } from "@iamlucasb/metered-protocol";
import { openKnownAdminDatabase } from "./admin-migrations";
import { createAuditLog } from "./audit-log";
import { loadConfig } from "./config";
import { createGatewayClient, GatewayUnavailableError } from "./gateway-client";
import { createModelsDevSource } from "./prices/models-dev";
import { createPriceBook } from "./prices/price-book";
import { runPricesImport } from "./prices/prices-command";

// `bun run prices:import --commit <sha>`: run next to the admin, on the same
// data volume (`DATA_DIR`), with the admin's settings. It reads the active
// list from the gateway and models.dev at the commit, and records a draft
// the operator approves in the admin.

let config: ReturnType<typeof loadConfig>;
let db: ReturnType<typeof openKnownAdminDatabase>;
try {
  config = loadConfig(process.env);
  db = openKnownAdminDatabase(join(config.dataDir, "admin.sqlite"));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Invalid settings.");
  process.exit(1);
}
const book = createPriceBook({
  db,
  auditLog: createAuditLog(db),
  gateway: createGatewayClient({
    baseUrl: config.gatewayUrl,
    signer: readRequestSigner(config.signingKey),
  }),
  catalog: createModelsDevSource(config.modelsDev),
  mailer: null,
});
try {
  const result = await runPricesImport(process.argv.slice(2), book);
  (result.exitCode === 0 ? console.log : console.error)(result.output);
  process.exitCode = result.exitCode;
} catch (error) {
  console.error(
    error instanceof GatewayUnavailableError
      ? `The gateway could not be read (${error.message}): nothing was drafted.`
      : "The import failed: nothing was drafted.",
  );
  process.exitCode = 1;
} finally {
  db.close();
}
