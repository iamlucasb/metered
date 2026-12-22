import type { Database } from "bun:sqlite";
import { ACKNOWLEDGEMENTS_MIGRATIONS } from "./acknowledgements";
import { openAdminDatabase } from "./admin-database";
import { AUTH_MIGRATIONS } from "./auth";
import { BILLING_MIGRATIONS } from "./billing/billing-schema";
import { EXCHANGE_RATE_FEED_MIGRATIONS } from "./billing/exchange-rate-feed";
import { OPERATOR_MAILS_MIGRATIONS } from "./operator-mails";
import { OPERATOR_SETTINGS_MIGRATIONS } from "./operator-settings";
import { PRICES_MIGRATIONS } from "./prices/price-book";

/**
 * The steps of every module's tables, under the module's name in
 * `schema_migrations`: all this version of the admin knows.
 */
const ADMIN_MIGRATIONS: ReadonlyMap<string, readonly string[]> = new Map([
  ["acknowledgements", ACKNOWLEDGEMENTS_MIGRATIONS],
  ["auth", AUTH_MIGRATIONS],
  ["billing", BILLING_MIGRATIONS],
  ["exchange-rate-feed", EXCHANGE_RATE_FEED_MIGRATIONS],
  ["operator_mails", OPERATOR_MAILS_MIGRATIONS],
  ["operator-settings", OPERATOR_SETTINGS_MIGRATIONS],
  ["prices", PRICES_MIGRATIONS],
]);

/**
 * Opens the admin's file for one of its processes; throws, the file left as
 * it was, when a later version of the admin changed its tables. This version
 * would read them by its own rules: an admin before ADR 0039 takes the
 * copies debited by their calls for unpaid, and debits them again.
 */
export function openKnownAdminDatabase(path: string): Database {
  const db = openAdminDatabase(path);
  const unknown = unknownMigrations(db);
  if (unknown.length === 0) return db;
  db.close();
  throw new Error(
    `admin.sqlite was changed by a later version of the admin (unknown schema steps: ${unknown.join(", ")}). Deploy that version again, or restore the admin's backup made before it (docs/runbook.md, "Going back to the previous version").`,
  );
}

function unknownMigrations(db: Database): string[] {
  const table = db
    .query("SELECT 1 FROM sqlite_master WHERE name = 'schema_migrations'")
    .get();
  if (table === null) return [];
  return db
    .query<{ module: string; step: number }, []>(
      "SELECT module, step FROM schema_migrations ORDER BY module, step",
    )
    .all()
    .filter(
      ({ module, step }) => step > (ADMIN_MIGRATIONS.get(module)?.length ?? 0),
    )
    .map(({ module, step }) => `${module} ${step}`);
}
