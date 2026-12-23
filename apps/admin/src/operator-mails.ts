import type { Database } from "bun:sqlite";
import type {
  GatewayAlertCount,
  GatewayAlerts,
} from "@iamlucasb/metered-protocol";
import { migrate } from "./admin-database";
import { MailError, type Mailer } from "./billing/mailer";
import { formatCount, formatCountOf, formatDateTime } from "./web/format";
import { PROVIDER_LABELS } from "./web/usage-totals";

/** A sign-in event the operator is mailed about (ADR 0040). */
export type SecurityEvent =
  | { readonly kind: "sign_in"; readonly passkeyName: string }
  | { readonly kind: "passkey_added"; readonly passkeyName: string }
  | { readonly kind: "recovery_code_used"; readonly codesLeft: number };

const SECURITY_KINDS = [
  "sign_in",
  "passkey_added",
  "recovery_code_used",
] as const;

const ALERT_KINDS = [
  "safety_cap_reached",
  "usage_unknown",
  "price_missing",
  "calls_interrupted",
  "refusals_in_bulk",
] as const;

export type OperatorMailKind =
  | (typeof SECURITY_KINDS)[number]
  | (typeof ALERT_KINDS)[number];

export type OperatorMailLogLine = {
  readonly level: "error";
  readonly msg: "mail not sent";
  readonly operatorMailId: number;
  readonly kind: OperatorMailKind;
  /** A code (an SMTP status, a network error), never the mail or the server's words. */
  readonly reason: string;
};

/**
 * The mails the admin sends the operator alone (ADR 0040): a security mail
 * on each sign-in, passkey added and recovery code used, and the gateway's
 * alerts: a safety cap reached, calls of unknown usage, calls without a
 * price, calls interrupted, and refusals in bulk. Each is queued in the
 * admin's file, then sent: a mail server that is down delays them and loses
 * none. A kind's first mail goes at once; what follows within its period (15
 * minutes for security, an hour for alerts) waits for its end, summed in one
 * mail. Mails hold counts, times, codes, apps, keys, models and passkey
 * names: never a copy ref or anything of a copy. Without an SMTP server,
 * nothing is queued.
 */
export type OperatorMails = {
  /** Queues the mail of a sign-in event, in the caller's transaction if any. */
  queueSecurityMail(event: SecurityEvent): void;
  /**
   * Queues the alerts the gateway counted since its last read: those of a
   * new run of the gateway from zero. Refusals are mailed in bulk only:
   * more than 50 within 5 minutes, per metered error type.
   */
  recordGatewayAlerts(alerts: GatewayAlerts): void;
  /** Sends the mails due; one refused stays queued for next time. */
  deliver(): Promise<{ readonly sent: number; readonly failed: number }>;
};

const MINUTE = 60_000;

const PERIOD_MS: Readonly<Record<OperatorMailKind, number>> = {
  sign_in: 15 * MINUTE,
  passkey_added: 15 * MINUTE,
  recovery_code_used: 15 * MINUTE,
  safety_cap_reached: 60 * MINUTE,
  usage_unknown: 60 * MINUTE,
  price_missing: 60 * MINUTE,
  calls_interrupted: 60 * MINUTE,
  refusals_in_bulk: 60 * MINUTE,
};

/** More calls refused than this within the window are refusals in bulk. */
const BULK_REFUSALS = 50;
const BULK_WINDOW_MS = 5 * MINUTE;

/** The most lines of a mail; the others are counted together. */
const MAX_ENTRIES = 50;

/**
 * What a line of a mail says: times, passkey names, apps, keys, models,
 * codes and numbers only (ADR 0005).
 */
type LabelName =
  | "at"
  | "passkeyName"
  | "codesLeft"
  | "app"
  | "keyId"
  | "window"
  | "provider"
  | "operation"
  | "model"
  | "outcome"
  | "oldestStartedAt"
  | "reason";
type Labels = Readonly<Partial<Record<LabelName, string | number | null>>>;
type Entry = { readonly labels: Labels; readonly count: number };
/** What a queued mail holds until it is sent. */
type Facts = { readonly entries: readonly Entry[]; readonly others: number };

export const OPERATOR_MAILS_MIGRATIONS: readonly string[] = [
  `CREATE TABLE operator_mails (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN (${[...SECURITY_KINDS, ...ALERT_KINDS]
    .map((kind) => `'${kind}'`)
    .join(", ")})),
  facts TEXT NOT NULL,
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  send_after TEXT NOT NULL,
  -- Set as it goes out: what comes meanwhile waits for the next mail.
  sent_at TEXT,
  -- 1 while it goes out: still 1 at start, the admin stopped mid-send.
  sending INTEGER NOT NULL DEFAULT 0 CHECK (sending IN (0, 1)),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
) STRICT;
CREATE UNIQUE INDEX operator_mails_one_queued_per_kind
  ON operator_mails (kind) WHERE sent_at IS NULL;
CREATE INDEX operator_mails_by_kind ON operator_mails (kind, sent_at);
CREATE TABLE gateway_alert_reads (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  run_id TEXT NOT NULL,
  counts TEXT NOT NULL,
  read_at TEXT NOT NULL
) STRICT;
CREATE TABLE call_refusals (
  id INTEGER PRIMARY KEY,
  read_at TEXT NOT NULL,
  reason TEXT NOT NULL,
  count INTEGER NOT NULL CHECK (count > 0),
  mailed INTEGER NOT NULL DEFAULT 0 CHECK (mailed IN (0, 1))
) STRICT;
CREATE INDEX call_refusals_by_time ON call_refusals (read_at);`,
];

type MailRow = {
  id: number;
  kind: OperatorMailKind;
  facts: string;
  first_at: string;
  last_at: string;
  send_after: string;
  sent_at: string | null;
  attempts: number;
};

const keyOf = (labels: Labels) => JSON.stringify(labels);

/** `entries` added to `facts`: the same labels summed, past the most lines in `others`. */
function merged(facts: Facts, entries: readonly Entry[]): Facts {
  const lines = new Map(facts.entries.map((e) => [keyOf(e.labels), e]));
  let others = facts.others;
  for (const entry of entries) {
    const key = keyOf(entry.labels);
    const held = lines.get(key);
    if (held !== undefined) {
      lines.set(key, { ...held, count: held.count + entry.count });
    } else if (lines.size < MAX_ENTRIES) {
      lines.set(key, entry);
    } else {
      others += entry.count;
    }
  }
  return { entries: [...lines.values()], others };
}

const NO_FACTS: Facts = { entries: [], others: 0 };

/** Two mails' facts as one. */
function combined(first: Facts, second: Facts): Facts {
  const facts = merged(first, second.entries);
  return { ...facts, others: facts.others + second.others };
}

/** The labels of a gateway alert count: all but its kind and count. */
function labelsOf(alert: GatewayAlertCount): Labels {
  const { kind: _kind, count: _count, ...labels } = alert;
  return labels;
}

/** What tells one gateway alert count from another: all but its count. */
function alertKey(alert: GatewayAlertCount): string {
  const { count: _count, ...key } = alert;
  return JSON.stringify(key);
}

const text = (value: string | number | null | undefined) =>
  value === null || value === undefined ? "" : String(value);

const providerOf = (labels: Labels) =>
  PROVIDER_LABELS[labels.provider as keyof typeof PROVIDER_LABELS] ??
  text(labels.provider);

const calls = (count: number) => formatCountOf(count, "appel", "appels");

/** The subject, the opening, one line per entry and the advice of a mail. */
type Wording = {
  readonly subject: (total: number) => string;
  readonly opening: (total: number) => string;
  readonly line: (entry: Entry) => string;
  readonly advice: string;
};

const SECURITY_ADVICE =
  "Renouvelez ensuite les codes de secours dans « Sécurité », et lisez le « Journal ».";

const WORDING: Readonly<Record<OperatorMailKind, Wording>> = {
  sign_in: {
    subject: (n) =>
      n === 1
        ? "metered : connexion à l'admin"
        : `metered : ${formatCount(n)} connexions à l'admin`,
    opening: (n) =>
      n === 1
        ? "Une connexion à l'admin a réussi :"
        : `${formatCount(n)} connexions à l'admin ont réussi :`,
    line: ({ labels }) =>
      `- ${formatDateTime(text(labels.at))}, passkey « ${text(labels.passkeyName)} »`,
    advice: `Si ce n'est pas vous, retirez dans « Sécurité » la passkey qui a servi : les autres sessions prennent fin. ${SECURITY_ADVICE}`,
  },
  passkey_added: {
    subject: (n) =>
      n === 1
        ? "metered : passkey ajoutée"
        : `metered : ${formatCount(n)} passkeys ajoutées`,
    opening: (n) =>
      n === 1
        ? "Une passkey a été ajoutée à l'admin :"
        : `${formatCount(n)} passkeys ont été ajoutées à l'admin :`,
    line: ({ labels }) =>
      `- ${formatDateTime(text(labels.at))}, passkey « ${text(labels.passkeyName)} »`,
    advice: `Si ce n'est pas vous, retirez-la dans « Sécurité » : les autres sessions prennent fin. ${SECURITY_ADVICE}`,
  },
  recovery_code_used: {
    subject: (n) =>
      n === 1
        ? "metered : code de secours utilisé"
        : `metered : ${formatCount(n)} codes de secours utilisés`,
    opening: (n) =>
      n === 1
        ? "Un code de secours a servi à se connecter à l'admin, et a fermé les autres sessions :"
        : `${formatCount(n)} codes de secours ont servi à se connecter à l'admin, chacun fermant les autres sessions :`,
    line: ({ labels }) =>
      `- ${formatDateTime(text(labels.at))}, ${formatCountOf(Number(labels.codesLeft), "code restant", "codes restants")}`,
    advice: `Si ce n'est pas vous, retirez dans « Sécurité » les passkeys que vous ne connaissez pas. ${SECURITY_ADVICE}`,
  },
  safety_cap_reached: {
    subject: () => "metered : plafond de sécurité atteint",
    opening: () =>
      "Des appels ont été refusés : leur clé d'app a atteint son plafond de sécurité.",
    line: ({ labels, count }) =>
      `- ${text(labels.app)} (clé n° ${text(labels.keyId)}), plafond sur ${labels.window === "24h" ? "24 h" : "30 jours"} : ${formatCountOf(count, "appel refusé", "appels refusés")}`,
    advice:
      "Une boucle qui s'emballe, une clé volée ou un plafond trop bas : voyez la clé dans « Apps ».",
  },
  usage_unknown: {
    subject: () => "metered : appels à usage inconnu",
    opening: () =>
      "La passerelle n'a pas pu lire l'usage complet de ces appels ; le fournisseur a pu les facturer. Leur coût est inconnu, jamais nul :",
    line: ({ labels, count }) =>
      `- ${providerOf(labels)} ${text(labels.operation)}, ${labels.model === null ? "modèle non nommé" : text(labels.model)}, ${text(labels.outcome)} : ${calls(count)}`,
    advice: "Ils comptent au coût réservé sur les plafonds des clés.",
  },
  price_missing: {
    subject: () => "metered : appels sans prix",
    opening: () =>
      "Ces appels ont été enregistrés sans coût : leur modèle n'est pas dans la grille de prix.",
    line: ({ labels, count }) =>
      labels.model === null
        ? `- ${providerOf(labels)}, modèle non nommé : ${calls(count)}`
        : `- ${providerOf(labels)} ${text(labels.model)} : ${calls(count)}`,
    advice: "Ajoutez son prix dans « Grille de prix ».",
  },
  calls_interrupted: {
    subject: () => "metered : appels interrompus",
    opening: () =>
      "La passerelle s'est arrêtée avec des appels en cours : ils restent à usage inconnu, comptés au coût réservé.",
    line: ({ labels, count }) => {
      const started = text(labels.oldestStartedAt);
      if (started === "") return `- ${calls(count)}`;
      return count === 1
        ? `- 1 appel, commencé le ${formatDateTime(started)}`
        : `- ${calls(count)}, le plus ancien commencé le ${formatDateTime(started)}`;
    },
    advice:
      "Un plantage ou la limite de mémoire, le plus souvent : voyez les journaux et les événements du conteneur.",
  },
  refusals_in_bulk: {
    subject: () => "metered : appels refusés en nombre",
    opening: () =>
      `La passerelle a refusé plus de ${BULK_REFUSALS} appels en ${BULK_WINDOW_MS / MINUTE} minutes, par type d'erreur :`,
    line: ({ labels, count }) => `- ${text(labels.reason)} : ${calls(count)}`,
    advice:
      "Une app mal réglée, un client bloqué (credits_exhausted), ou quelqu'un qui essaie des clés (invalid_app_key) : lisez les lignes « call refused » des journaux de la passerelle.",
  },
};

const isSecurity = (kind: OperatorMailKind) =>
  (SECURITY_KINDS as readonly string[]).includes(kind);

function mailOf(row: MailRow): { subject: string; text: string } {
  const facts = JSON.parse(row.facts) as Facts;
  const wording = WORDING[row.kind];
  const total =
    facts.entries.reduce((sum, entry) => sum + entry.count, 0) + facts.others;
  const when =
    row.first_at === row.last_at
      ? `Constaté le ${formatDateTime(row.first_at)}.`
      : `Constaté entre le ${formatDateTime(row.first_at)} et le ${formatDateTime(row.last_at)}.`;
  return {
    subject: wording.subject(total),
    text: [
      wording.opening(total),
      ...facts.entries.map(wording.line),
      ...(facts.others > 0
        ? [`- et ${formatCount(facts.others)} de plus`]
        : []),
      "",
      ...(isSecurity(row.kind) ? [] : [when, ""]),
      wording.advice,
    ].join("\n"),
  };
}

export function createOperatorMails(dependencies: {
  readonly db: Database;
  /** Null: no SMTP server set; nothing is queued. */
  readonly mailer: Mailer | null;
  readonly log: (line: OperatorMailLogLine) => void;
  readonly now?: () => number;
}): OperatorMails {
  const { db, mailer, log } = dependencies;
  const now = dependencies.now ?? Date.now;
  migrate(db, "operator_mails", OPERATOR_MAILS_MIGRATIONS);
  const isoAt = (ms: number) => new Date(ms).toISOString();

  const queuedOf = db.query<MailRow, [string]>(
    "SELECT * FROM operator_mails WHERE kind = ? AND sent_at IS NULL",
  );
  const lastSentOf = db.query<{ sent_at: string | null }, [string]>(
    "SELECT MAX(sent_at) AS sent_at FROM operator_mails WHERE kind = ?",
  );

  /** Adds `entries` to the kind's queued mail, or queues one. */
  function queue(kind: OperatorMailKind, entries: readonly Entry[]) {
    if (entries.length === 0) return;
    const at = isoAt(now());
    const queued = queuedOf.get(kind);
    if (queued !== null) {
      db.query(
        "UPDATE operator_mails SET facts = ?, last_at = ? WHERE id = ?",
      ).run(
        JSON.stringify(merged(JSON.parse(queued.facts) as Facts, entries)),
        at,
        queued.id,
      );
      return;
    }
    // The first mail of a period goes at once; the next waits for its end.
    const lastSent = lastSentOf.get(kind)?.sent_at ?? null;
    const sendAfter =
      lastSent === null
        ? at
        : isoAt(Math.max(now(), Date.parse(lastSent) + PERIOD_MS[kind]));
    db.query(
      `INSERT INTO operator_mails (kind, facts, first_at, last_at, send_after)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(kind, JSON.stringify(merged(NO_FACTS, entries)), at, at, sendAfter);
  }

  const readCursor = db.query<{ run_id: string; counts: string }, []>(
    "SELECT run_id, counts FROM gateway_alert_reads WHERE id = 1",
  );
  const saveCursor = db.query(
    `INSERT INTO gateway_alert_reads (id, run_id, counts, read_at)
     VALUES (1, ?1, ?2, ?3)
     ON CONFLICT (id) DO UPDATE SET run_id = ?1, counts = ?2, read_at = ?3`,
  );

  /** Folds the refusals of the window not mailed yet into a mail, when in bulk. */
  function checkRefusals() {
    const windowStart = isoAt(now() - BULK_WINDOW_MS);
    db.query("DELETE FROM call_refusals WHERE read_at < ?").run(windowStart);
    const total =
      db
        .query<{ n: number | null }, [string]>(
          "SELECT SUM(count) AS n FROM call_refusals WHERE read_at >= ?",
        )
        .get(windowStart)?.n ?? 0;
    if (total <= BULK_REFUSALS) return;
    const fresh = db
      .query<{ reason: string; count: number }, [string]>(
        `SELECT reason, SUM(count) AS count FROM call_refusals
         WHERE read_at >= ? AND mailed = 0 GROUP BY reason ORDER BY MIN(id)`,
      )
      .all(windowStart);
    queue(
      "refusals_in_bulk",
      fresh.map((row) => ({
        labels: { reason: row.reason },
        count: row.count,
      })),
    );
    db.query(
      "UPDATE call_refusals SET mailed = 1 WHERE read_at >= ? AND mailed = 0",
    ).run(windowStart);
  }

  const recordGatewayAlerts = db.transaction((alerts: GatewayAlerts) => {
    const held = readCursor.get();
    const before = new Map<string, number>();
    if (held !== null && held.run_id === alerts.runId) {
      for (const count of JSON.parse(held.counts) as GatewayAlertCount[]) {
        before.set(alertKey(count), count.count);
      }
    }
    const at = isoAt(now());
    saveCursor.run(alerts.runId, JSON.stringify(alerts.counts), at);
    if (mailer === null) return;
    const byKind = new Map<OperatorMailKind, Entry[]>();
    for (const alert of alerts.counts) {
      const fresh = alert.count - (before.get(alertKey(alert)) ?? 0);
      if (fresh <= 0) continue;
      if (alert.kind === "call_refused") {
        db.query(
          "INSERT INTO call_refusals (read_at, reason, count) VALUES (?, ?, ?)",
        ).run(at, alert.reason, fresh);
        continue;
      }
      byKind.set(alert.kind, [
        ...(byKind.get(alert.kind) ?? []),
        { labels: labelsOf(alert), count: fresh },
      ]);
    }
    for (const [kind, entries] of byKind) queue(kind, entries);
    checkRefusals();
  });

  const due = db.query<MailRow, [string]>(
    `SELECT * FROM operator_mails WHERE sent_at IS NULL AND send_after <= ?
     ORDER BY id`,
  );

  /**
   * A mail is marked sent before it goes out, so what comes meanwhile
   * waits for the next one; refused, it is queued again.
   */
  const putBack = db.transaction((row: MailRow, reason: string) => {
    const other = queuedOf.get(row.kind);
    if (other === null) {
      db.query(
        `UPDATE operator_mails SET sent_at = NULL, sending = 0,
           attempts = attempts + 1, last_error = ? WHERE id = ?`,
      ).run(reason, row.id);
      return;
    }
    // What came while it was going out is queued already: one mail for both.
    const facts = combined(
      JSON.parse(row.facts) as Facts,
      JSON.parse(other.facts) as Facts,
    );
    db.query(
      `UPDATE operator_mails SET facts = ?, first_at = ?, send_after = ?,
         attempts = ?, last_error = ? WHERE id = ?`,
    ).run(
      JSON.stringify(facts),
      row.first_at,
      isoAt(now()),
      row.attempts + 1,
      reason,
      other.id,
    );
    db.query("DELETE FROM operator_mails WHERE id = ?").run(row.id);
  });

  // A mail the admin stopped sending: queued again, maybe sent twice.
  for (const row of db
    .query<MailRow, []>("SELECT * FROM operator_mails WHERE sending = 1")
    .all()) {
    putBack(row, "interrupted");
  }

  async function deliverDue() {
    if (mailer === null) return { sent: 0, failed: 0 };
    let sent = 0;
    let failed = 0;
    for (const row of due.all(isoAt(now()))) {
      db.query(
        "UPDATE operator_mails SET sent_at = ?, sending = 1 WHERE id = ?",
      ).run(isoAt(now()), row.id);
      try {
        await mailer.send({ to: mailer.operatorEmail, ...mailOf(row) });
      } catch (error) {
        const reason = error instanceof MailError ? error.reason : "unknown";
        failed += 1;
        putBack(row, reason);
        log({
          level: "error",
          msg: "mail not sent",
          operatorMailId: row.id,
          kind: row.kind,
          reason,
        });
        continue;
      }
      sent += 1;
      db.query(
        `UPDATE operator_mails SET sending = 0, attempts = attempts + 1,
           last_error = NULL WHERE id = ?`,
      ).run(row.id);
    }
    return { sent, failed };
  }

  // One delivery at a time: a second one waits for the first.
  let delivering: Promise<unknown> = Promise.resolve();

  return {
    queueSecurityMail(event) {
      if (mailer === null) return;
      const at = isoAt(now());
      queue(event.kind, [
        {
          labels:
            event.kind === "recovery_code_used"
              ? { at, codesLeft: event.codesLeft }
              : { at, passkeyName: event.passkeyName },
          count: 1,
        },
      ]);
    },
    recordGatewayAlerts: (alerts) => recordGatewayAlerts.immediate(alerts),
    deliver() {
      const run = delivering.then(deliverDue, deliverDue);
      delivering = run.catch(() => {});
      return run;
    },
  };
}
