import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

/**
 * Who did it: the signed-in operator, a command on the server, nobody known,
 * or the admin itself on its own schedule (debits of consumption reports,
 * reminders).
 */
export type AuditActor = "operator" | "console" | "anonymous" | "system";

/** Details of an entry: ids, names and counts, never a secret or a key. */
export type AuditDetails = Readonly<
  Record<string, string | number | boolean | null>
>;

export type AuditEntry = {
  readonly seq: number;
  readonly at: string;
  readonly actor: AuditActor;
  readonly action: string;
  readonly details: AuditDetails;
  readonly hash: string;
};

export type ChainCheck =
  | { readonly ok: true; readonly entries: number }
  /** `brokenAt`: the first entry whose hash or link does not hold. */
  | { readonly ok: false; readonly entries: number; readonly brokenAt: number };

/**
 * The admin's audit log (ADR 0017): append-only, each entry hashed with the
 * hash of the one before, so a change, an insertion or a deletion behind the
 * admin's back breaks the chain from that entry on.
 */
export type AuditLog = {
  append(actor: AuditActor, action: string, details: AuditDetails): void;
  /** Newest first; `before`: only entries older than that sequence number. */
  entries(page?: {
    readonly limit?: number;
    readonly before?: number;
  }): AuditEntry[];
  /** Recomputes the whole chain. */
  verify(): ChainCheck;
  /** The last entry's number and hash, to note down outside the server. */
  head(): { readonly seq: number; readonly hash: string } | null;
};

const GENESIS = "0".repeat(64);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS audit_log (
  seq INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  details TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
) STRICT;
CREATE TRIGGER IF NOT EXISTS audit_log_append_only_update
  BEFORE UPDATE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_append_only_delete
  BEFORE DELETE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
`;

type Row = {
  seq: number;
  at: string;
  actor: AuditActor;
  action: string;
  details: string;
  prev_hash: string;
  hash: string;
};

/** Details as JSON with sorted keys, so the same details hash the same. */
function canonical(details: AuditDetails): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(details).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  );
}

function hashOf(
  prevHash: string,
  entry: Pick<Row, "seq" | "at" | "actor" | "action" | "details">,
): string {
  return createHash("sha256")
    .update(prevHash)
    .update("\n")
    .update(
      JSON.stringify([
        entry.seq,
        entry.at,
        entry.actor,
        entry.action,
        entry.details,
      ]),
    )
    .digest("hex");
}

export function createAuditLog(
  db: Database,
  now: () => number = Date.now,
): AuditLog {
  db.run(SCHEMA);
  const last = db.query<Pick<Row, "seq" | "hash">, []>(
    "SELECT seq, hash FROM audit_log ORDER BY seq DESC LIMIT 1",
  );
  const insert = db.query(
    `INSERT INTO audit_log (seq, at, actor, action, details, prev_hash, hash)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const append = db.transaction(
    (actor: AuditActor, action: string, details: AuditDetails) => {
      const previous = last.get();
      const entry = {
        seq: (previous?.seq ?? 0) + 1,
        at: new Date(now()).toISOString(),
        actor,
        action,
        details: canonical(details),
      };
      const prevHash = previous?.hash ?? GENESIS;
      insert.run(
        entry.seq,
        entry.at,
        entry.actor,
        entry.action,
        entry.details,
        prevHash,
        hashOf(prevHash, entry),
      );
    },
  );

  return {
    append(actor, action, details) {
      append(actor, action, details);
    },
    entries({ limit = 100, before } = {}) {
      return db
        .query<Row, [number | null, number]>(
          `SELECT * FROM audit_log WHERE (?1 IS NULL OR seq < ?1)
           ORDER BY seq DESC LIMIT ?2`,
        )
        .all(before ?? null, limit)
        .map((row) => ({
          seq: row.seq,
          at: row.at,
          actor: row.actor,
          action: row.action,
          details: JSON.parse(row.details) as AuditDetails,
          hash: row.hash,
        }));
    },
    verify() {
      let prevHash = GENESIS;
      let expectedSeq = 1;
      let entries = 0;
      for (const row of db
        .query<Row, []>("SELECT * FROM audit_log ORDER BY seq")
        .iterate()) {
        entries += 1;
        const holds =
          row.seq === expectedSeq &&
          row.prev_hash === prevHash &&
          row.hash === hashOf(prevHash, row);
        if (!holds) {
          // Count the rest, so the page can say how many entries there are.
          const rest = db
            .query<{ n: number }, [number]>(
              "SELECT COUNT(*) AS n FROM audit_log WHERE seq > ?",
            )
            .get(row.seq);
          return {
            ok: false,
            entries: entries + (rest?.n ?? 0),
            brokenAt: row.seq,
          };
        }
        prevHash = row.hash;
        expectedSeq += 1;
      }
      return { ok: true, entries };
    },
    head() {
      return last.get() ?? null;
    },
  };
}
