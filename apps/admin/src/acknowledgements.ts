import type { Database } from "bun:sqlite";
import { migrate } from "./admin-database";
import type { AuditLog } from "./audit-log";

/**
 * What the operator marked as seen under « À traiter »: a topic, such as the
 * calls of unknown usage of a month, and how many calls it counted then. The
 * topic shows again once it counts more. Each mark is journaled.
 */
export type Acknowledgements = {
  acknowledge(topic: string, calls: number): void;
  /** The calls of the topic when it was last marked seen; 0 if never. */
  acknowledgedCalls(topic: string): number;
};

/**
 * A topic: `failed:YYYY-MM`, `unknown-usage:YYYY-MM` or
 * `no-price:provider/model:YYYY-MM`.
 */
export const ACKNOWLEDGEMENT_TOPIC =
  /^(?:failed|unknown-usage|no-price:(?:openai|gemini|mistral)\/[A-Za-z0-9._:-]{1,128}):\d{4}-(?:0[1-9]|1[0-2])$/;

export const ACKNOWLEDGEMENTS_MIGRATIONS: readonly string[] = [
  `CREATE TABLE acknowledgements (
  topic TEXT PRIMARY KEY,
  calls INTEGER NOT NULL CHECK (calls >= 0),
  acknowledged_at TEXT NOT NULL
) STRICT`,
];

export function createAcknowledgements(dependencies: {
  readonly db: Database;
  readonly auditLog: AuditLog;
  readonly now?: () => number;
}): Acknowledgements {
  const { db, auditLog } = dependencies;
  const now = dependencies.now ?? Date.now;
  migrate(db, "acknowledgements", ACKNOWLEDGEMENTS_MIGRATIONS);
  const upsert = db.query(
    `INSERT INTO acknowledgements (topic, calls, acknowledged_at)
     VALUES (?, ?, ?)
     ON CONFLICT (topic) DO UPDATE SET calls = excluded.calls,
       acknowledged_at = excluded.acknowledged_at`,
  );
  const read = db.query<{ calls: number }, [string]>(
    "SELECT calls FROM acknowledgements WHERE topic = ?",
  );
  const acknowledge = db.transaction((topic: string, calls: number) => {
    upsert.run(topic, calls, new Date(now()).toISOString());
    auditLog.append("operator", "attention.acknowledged", { topic, calls });
  });
  return {
    acknowledge: (topic, calls) => acknowledge.immediate(topic, calls),
    acknowledgedCalls: (topic) => read.get(topic)?.calls ?? 0,
  };
}
