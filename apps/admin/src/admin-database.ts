import { Database } from "bun:sqlite";

/**
 * The admin's own SQLite file, in WAL mode: the operator's passkeys,
 * sessions, recovery codes and the audit log. Each module creates its own
 * tables. The usage records stay in the gateway's file (ADR 0015).
 */
export function openAdminDatabase(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA foreign_keys = ON");
  return db;
}
