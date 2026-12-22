import type { Database } from "bun:sqlite";
import { migrate } from "./admin-database";
import type { AuditLog } from "./audit-log";

/**
 * The operator's settings of « Réglages » that are not billing versions:
 * the name that signs the mails to clients, and whether invoice reminders
 * go out. Each change is journaled.
 */
export type OperatorSettings = {
  /** The name that signs the mails to clients; null until it is set. */
  operatorName(): string | null;
  /** An empty name takes the signature off. */
  setOperatorName(name: string): void;
  /** Whether unpaid invoices are reminded (ADR 0041); on until turned off. */
  invoiceRemindersOn(): boolean;
  setInvoiceReminders(on: boolean): void;
};

export const OPERATOR_SETTINGS_MIGRATIONS: readonly string[] = [
  `CREATE TABLE operator_settings (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  set_at TEXT NOT NULL
) STRICT`,
];

export function createOperatorSettings(dependencies: {
  readonly db: Database;
  readonly auditLog: AuditLog;
  readonly now?: () => number;
}): OperatorSettings {
  const { db, auditLog } = dependencies;
  const now = dependencies.now ?? Date.now;
  migrate(db, "operator-settings", OPERATOR_SETTINGS_MIGRATIONS);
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
  const setInvoiceReminders = db.transaction((on: boolean) => {
    write.run(
      "invoice_reminders",
      on ? "on" : "off",
      new Date(now()).toISOString(),
    );
    auditLog.append("operator", "settings.invoice_reminders_set", {
      invoiceReminders: on,
    });
  });
  return {
    operatorName() {
      const value = read.get("operator_name")?.value ?? "";
      return value === "" ? null : value;
    },
    setOperatorName: (name) => setOperatorName.immediate(name.trim()),
    invoiceRemindersOn: () => read.get("invoice_reminders")?.value !== "off",
    setInvoiceReminders: (on) => setInvoiceReminders.immediate(on),
  };
}
