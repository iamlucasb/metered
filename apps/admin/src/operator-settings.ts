import type { Database } from "bun:sqlite";
import { migrate } from "./admin-database";
import type { AuditLog } from "./audit-log";

/**
 * The operator's settings of « Réglages » that are not billing versions:
 * the name that signs the mails to clients. Each change is journaled.
 */
export type OperatorSettings = {
  /** The name that signs the mails to clients; null until it is set. */
  operatorName(): string | null;
  /** An empty name takes the signature off. */
  setOperatorName(name: string): void;
};

export function createOperatorSettings(dependencies: {
  readonly db: Database;
  readonly auditLog: AuditLog;
  readonly now?: () => number;
}): OperatorSettings {
  const { db, auditLog } = dependencies;
  const now = dependencies.now ?? Date.now;
  migrate(db, "operator-settings", [
    `CREATE TABLE operator_settings (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  set_at TEXT NOT NULL
) STRICT`,
  ]);
  const read = db.query<{ value: string }, [string]>(
    "SELECT value FROM operator_settings WHERE name = ?",
  );
  const write = db.query(
    `INSERT INTO operator_settings (name, value, set_at) VALUES (?, ?, ?)
     ON CONFLICT (name) DO UPDATE SET value = excluded.value,
       set_at = excluded.set_at`,
  );
  const setOperatorName = db.transaction((name: string) => {
    write.run("operator_name", name, new Date(now()).toISOString());
    auditLog.append("operator", "settings.operator_name_set", { name });
  });
  return {
    operatorName() {
      const value = read.get("operator_name")?.value ?? "";
      return value === "" ? null : value;
    },
    setOperatorName: (name) => setOperatorName.immediate(name.trim()),
  };
}
