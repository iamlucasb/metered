import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { openAdminDatabase } from "../admin-database";
import { seedDevBilling } from "./dev-seed";

// `bun run dev:seed`, admin half: two fictitious clients in a development
// admin's file (`DATA_DIR`, default `.dev/admin`). Does nothing on a file
// that already holds clients.

const { DATA_DIR } = process.env;
const dataDir = DATA_DIR || ".dev/admin";
mkdirSync(dataDir, { recursive: true });
const db = openAdminDatabase(join(dataDir, "admin.sqlite"));
console.log(
  seedDevBilling(db, Date.now())
    ? `${dataDir}: two fictitious clients written.`
    : `${dataDir}: already seeded, nothing written.`,
);
db.close();
