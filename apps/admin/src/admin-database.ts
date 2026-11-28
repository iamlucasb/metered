import { Database } from "bun:sqlite";

/**
 * The admin's own SQLite file, in WAL mode: the operator's passkeys,
 * sessions, recovery codes and the audit log, the clients and their credit
 * ledger. Each module creates its own tables. The usage records stay in the
 * gateway's file (ADR 0015).
 */
export function openAdminDatabase(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA foreign_keys = ON");
  return db;
}

/**
 * Brings a module's tables up to date: applies, in order, the steps of
 * `steps` not applied yet, each in its own transaction, and records them in
 * `schema_migrations`. Steps are only ever appended, never edited. Returns
 * how many it applied.
 */
export function migrate(
  db: Database,
  module: string,
  steps: readonly string[],
): number {
  db.run(`CREATE TABLE IF NOT EXISTS schema_migrations (
    module TEXT NOT NULL,
    step INTEGER NOT NULL,
    applied_at TEXT NOT NULL,
    PRIMARY KEY (module, step)
  ) STRICT`);
  const applied =
    db
      .query<{ last: number | null }, [string]>(
        "SELECT MAX(step) AS last FROM schema_migrations WHERE module = ?",
      )
      .get(module)?.last ?? 0;
  const record = db.query(
    "INSERT INTO schema_migrations (module, step, applied_at) VALUES (?, ?, ?)",
  );
  let count = 0;
  steps.forEach((sql, index) => {
    const step = index + 1;
    if (step <= applied) return;
    db.transaction(() => {
      db.run(sql);
      record.run(module, step, new Date().toISOString());
    }).immediate();
    count += 1;
  });
  return count;
}
