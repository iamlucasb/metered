import { join } from "node:path";
import { openKnownAdminDatabase } from "./admin-migrations";
import { createAuditLog } from "./audit-log";
import { createAuth } from "./auth";
import { loadConfig } from "./config";
import { runSetupCommand } from "./setup-command";

// `bun run admin:setup`: run next to the admin, on the same data volume
// (`DATA_DIR`), with the admin's settings.

let config: ReturnType<typeof loadConfig>;
let db: ReturnType<typeof openKnownAdminDatabase>;
try {
  config = loadConfig(process.env);
  db = openKnownAdminDatabase(join(config.dataDir, "admin.sqlite"));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Invalid settings.");
  process.exit(1);
}
const auditLog = createAuditLog(db);
const result = runSetupCommand(
  createAuth({ db, origin: config.origin, auditLog }),
);
db.close();
(result.exitCode === 0 ? console.log : console.error)(result.output);
process.exit(result.exitCode);
