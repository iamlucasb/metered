import type { Database } from "bun:sqlite";
import type { AuditLog } from "../audit-log";
import { formatCents, formatCreditsOf, formatDay } from "../web/format";
import { migrateBilling } from "./billing-schema";
import type { Clients } from "./clients";
import { MailError, type Mailer, type OutgoingMail } from "./mailer";

const BALANCE_ALERT_KINDS = [
  "low_balance",
  "threshold_reached",
  "credits_restored",
] as const;

/** A balance crossing a client's thresholds (ADR 0033). */
export type BalanceAlertKind = (typeof BALANCE_ALERT_KINDS)[number];

const isBalanceAlert = (kind: string): kind is BalanceAlertKind =>
  (BALANCE_ALERT_KINDS as readonly string[]).includes(kind);

export type ReminderKind =
  | "invoice_30"
  | "invoice_45"
  | "invoice_60"
  | BalanceAlertKind
  /** At zero or below (ADR 0021): only those queued before ADR 0033. */
  | "zero_balance";

/** A client's balance and blocking threshold, as the gateway holds them. */
export type HeldBalance = {
  readonly clientId: number;
  readonly balanceHundredths: number;
  readonly blockingThresholdHundredths: number;
};

/** A reminder queued or sent: what it was about, never its text. */
export type ReminderListing = {
  readonly id: number;
  readonly kind: ReminderKind;
  readonly invoiceNumber: string | null;
  readonly balanceHundredths: number | null;
  readonly createdAt: string;
  readonly sentAt: string | null;
  readonly attempts: number;
  /** Never sent: its invoice was paid or cancelled before it went out. */
  readonly withdrawn: boolean;
};

export type ReminderLogLine = {
  readonly level: "error";
  readonly msg: "mail not sent";
  readonly reminderId: number | null;
  readonly kind: ReminderKind | "test";
  /** A code (an SMTP status, a network error), never the mail or the server's words. */
  readonly reason: string;
};

/**
 * The mails the admin sends clients (ADR 0021), each copied to the
 * operator: a reminder of an invoice still unpaid 30, 45 and 60 days after
 * its date, unless the operator turned them off (ADR 0041), and an alert
 * when a balance crosses the client's thresholds (ADR 0033). Reminders are queued in the admin's file and sent afterwards,
 * so a mail server that is down delays them and loses none. Mails hold the
 * client's name, the invoice's number, date and amount, balances and
 * thresholds: never a copy ref, an app or anything of a copy.
 */
export type Reminders = {
  /**
   * Places each balance the gateway holds on its level (blocked, low,
   * clear) and queues an alert for each level changed: low balance,
   * threshold reached, credits restored. A client's first level is
   * recorded without one. Returns how many were queued.
   */
  checkBalances(held: readonly HeldBalance[]): number;
  /** Queues the invoice reminders due now, none while turned off; returns how many. */
  schedule(): number;
  /**
   * Sends the queued reminders, after a delivery under way; one refused
   * stays queued for next time.
   */
  deliver(): Promise<{ readonly sent: number; readonly failed: number }>;
  /** A client's reminders, newest first. */
  list(clientId: number): ReminderListing[];
  /** Where mails go out and the operator's copy; null when no SMTP server is set. */
  mailerSettings(): {
    readonly description: string;
    readonly operatorEmail: string;
  } | null;
  /** A mail to the operator, to check the settings. */
  sendTestMail(): Promise<"sent" | "not_configured" | "failed">;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Where a balance stands against its client's thresholds (ADR 0033). */
type BalanceLevel = "clear" | "low" | "blocked";

/** Strictly under the blocking threshold, the gateway refuses the calls. */
function levelFor(balance: HeldBalance, lowThreshold: number): BalanceLevel {
  if (balance.balanceHundredths < balance.blockingThresholdHundredths) {
    return "blocked";
  }
  return balance.balanceHundredths < lowThreshold ? "low" : "clear";
}

/** The alert a change of level sends, from the level before to the one after. */
const ALERT_ON_CHANGE: Record<
  BalanceLevel,
  Record<BalanceLevel, BalanceAlertKind | null>
> = {
  clear: { clear: null, low: "low_balance", blocked: "threshold_reached" },
  low: { clear: null, low: null, blocked: "threshold_reached" },
  blocked: {
    clear: "credits_restored",
    low: "credits_restored",
    blocked: null,
  },
};

/** What the credit notes against invoice `i` cancel of it, in cents (ADR 0029). */
const CANCELLED_CENTS = `(SELECT COALESCE(SUM(n.amount_cents), 0)
  FROM credit_notes n WHERE n.invoice_id = i.id)`;

/** Days after the invoice date, and the reminder each one sends. */
const INVOICE_STEPS: readonly { days: number; kind: ReminderKind }[] = [
  { days: 60, kind: "invoice_60" },
  { days: 45, kind: "invoice_45" },
  { days: 30, kind: "invoice_30" },
];

type QueuedRow = {
  id: number;
  client_id: number;
  kind: ReminderKind;
  invoice_id: number | null;
  balance_hundredths: number | null;
  created_at: string;
  sent_at: string | null;
  attempts: number;
  client_name: string;
  billing_email: string;
  /** The thresholds a balance alert crossed, as they were then. */
  low_threshold_hundredths: number | null;
  blocking_threshold_hundredths: number | null;
  /** The client's low-balance threshold now: for the alerts queued before ADR 0033. */
  client_low_threshold_hundredths: number;
  invoice_number: string | null;
  issued_on: string | null;
  amount_cents: number | null;
  cancelled_cents: number;
};

/** The end of every mail to a client: the operator's name, when it is set. */
function closing(signature: string | null): string[] {
  return signature === null ? ["Cordialement,"] : ["Cordialement,", signature];
}

/** A balance in a client's mail: never negative, what is over is named so. */
function balanceSentence(clientName: string, balance: number): string {
  return balance < 0
    ? `Le solde de crédits de ${clientName} est épuisé, avec un dépassement de ${formatCreditsOf(-balance)}`
    : `Le solde de crédits de ${clientName} est de ${formatCreditsOf(balance)}`;
}

/** Where calls stop, from the blocking threshold, possibly an overdraft. */
function blockingPoint(threshold: number): string {
  if (threshold > 0) return `Sous ${formatCreditsOf(threshold)}`;
  if (threshold === 0) return "Une fois le solde épuisé";
  return `Au-delà d'un dépassement de ${formatCreditsOf(-threshold)}`;
}

/** The blocking threshold the balance is past, after the balance's sentence. */
function pastThreshold(threshold: number): string {
  if (threshold > 0) {
    return `, sous le seuil de blocage de ${formatCreditsOf(threshold)}`;
  }
  if (threshold === 0) return "";
  return `, au-delà du dépassement autorisé de ${formatCreditsOf(-threshold)}`;
}

const RECHARGE =
  "Pour le recharger, répondez à ce message : une nouvelle facture de crédits vous sera adressée.";

/** The subject and paragraphs of a balance alert (ADR 0033). */
function balanceAlertOf(
  kind: BalanceAlertKind,
  clientName: string,
  balance: number,
  lowThreshold: number,
  blockingThreshold: number,
): { subject: string; paragraphs: string[] } {
  const state = balanceSentence(clientName, balance);
  const underLow = `sous le seuil d'alerte de ${formatCreditsOf(lowThreshold)}`;
  if (kind === "low_balance") {
    return {
      subject: `Solde de crédits bas : ${clientName}`,
      paragraphs: [
        `${state}, ${underLow}.`,
        `${blockingPoint(blockingThreshold)}, les appels de ses applications seront refusés jusqu'à ce que des crédits soient ajoutés.`,
        RECHARGE,
      ],
    };
  }
  if (kind === "threshold_reached") {
    return {
      subject: `Seuil de crédits atteint : ${clientName}`,
      paragraphs: [
        `${state}${pastThreshold(blockingThreshold)}.`,
        "Les appels de ses applications sont refusés jusqu'à ce que des crédits soient ajoutés.",
        RECHARGE,
      ],
    };
  }
  return {
    subject: `Crédits rétablis : ${clientName}`,
    paragraphs: [
      `${state} : les appels de ses applications sont de nouveau acceptés.`,
      ...(balance < lowThreshold ? [`Il reste ${underLow}.`, RECHARGE] : []),
    ],
  };
}

function mailOf(
  row: QueuedRow,
  nowMs: number,
  signature: string | null,
): Omit<OutgoingMail, "cc"> {
  const to = row.billing_email;
  if (isBalanceAlert(row.kind)) {
    // A low balance queued before ADR 0033 holds no thresholds: the
    // client's alert threshold now, and a blocking threshold of 0.
    const alert = balanceAlertOf(
      row.kind,
      row.client_name,
      row.balance_hundredths ?? 0,
      row.low_threshold_hundredths ?? row.client_low_threshold_hundredths,
      row.blocking_threshold_hundredths ?? 0,
    );
    return {
      to,
      subject: alert.subject,
      text: [
        "Bonjour,",
        "",
        ...alert.paragraphs.flatMap((paragraph) => [paragraph, ""]),
        ...closing(signature),
      ].join("\n"),
    };
  }
  if (row.kind === "zero_balance") {
    const balance = row.balance_hundredths ?? 0;
    return {
      to,
      subject: `Solde de crédits épuisé : ${row.client_name}`,
      text: [
        "Bonjour,",
        "",
        balance < 0
          ? `${balanceSentence(row.client_name, balance)}, déduit de la prochaine recharge.`
          : `Le solde de crédits de ${row.client_name} est épuisé.`,
        "",
        RECHARGE,
        "",
        ...closing(signature),
      ].join("\n"),
    };
  }
  const issued = row.issued_on ?? "";
  const days = Math.floor((nowMs - Date.parse(`${issued}T00:00:00Z`)) / DAY_MS);
  const amount = row.amount_cents ?? 0;
  // Invoice amounts are recorded before tax.
  const left =
    row.cancelled_cents > 0
      ? ` (reste à régler ${formatCents(amount - row.cancelled_cents)}\u00a0HT après avoir)`
      : "";
  return {
    to,
    subject: `Facture ${row.invoice_number ?? ""} : paiement en attente`,
    text: [
      "Bonjour,",
      "",
      `Sauf erreur de notre part, la facture n° ${row.invoice_number ?? ""} du ${formatDay(issued)}, d'un montant de ${formatCents(amount)}\u00a0HT${left}, n'est pas encore réglée, ${days} jours après sa date.`,
      "",
      "Si le paiement est en cours, merci de ne pas tenir compte de ce message.",
      "",
      ...closing(signature),
    ].join("\n"),
  };
}

export function createReminders(dependencies: {
  readonly db: Database;
  readonly auditLog: AuditLog;
  readonly clients: Pick<Clients, "get">;
  /** Null: no SMTP server set; reminders wait in the queue. */
  readonly mailer: Mailer | null;
  readonly log: (line: ReminderLogLine) => void;
  /** The operator's name that signs the mails; none when it returns null. */
  readonly signature?: () => string | null;
  /**
   * The operator's switch of invoice reminders, on unless it returns false:
   * off, none is queued and those queued are withdrawn; balance alerts go
   * either way.
   */
  readonly invoiceRemindersOn?: () => boolean;
  readonly now?: () => number;
}): Reminders {
  const { db, auditLog, mailer, log } = dependencies;
  const now = dependencies.now ?? Date.now;
  migrateBilling(db);
  const isoNow = () => new Date(now()).toISOString();

  const insert = db.query(
    `INSERT INTO reminders (client_id, kind, invoice_id, balance_hundredths,
       created_at) VALUES (?, ?, ?, ?, ?)`,
  );
  const queued = db.query<QueuedRow, []>(
    `SELECT r.*, c.name AS client_name, c.billing_email,
       c.low_balance_threshold_hundredths AS client_low_threshold_hundredths,
       i.number AS invoice_number,
       i.issued_on, i.amount_cents, ${CANCELLED_CENTS} AS cancelled_cents
     FROM reminders r
     JOIN clients c ON c.id = r.client_id
     LEFT JOIN invoices i ON i.id = r.invoice_id
     WHERE r.sent_at IS NULL AND r.withdrawn_at IS NULL ORDER BY r.id`,
  );
  const invoiceRemindersOn = dependencies.invoiceRemindersOn ?? (() => true);
  /**
   * Queued reminders of invoices paid or cancelled since, or every queued
   * invoice reminder while they are turned off: never sent.
   */
  const notDue = db.query<
    { id: number; client_id: number; kind: ReminderKind; invoice_id: number },
    [number]
  >(
    `SELECT r.id, r.client_id, r.kind, r.invoice_id FROM reminders r
     JOIN invoices i ON i.id = r.invoice_id
     WHERE r.sent_at IS NULL AND r.withdrawn_at IS NULL
       AND (?1 = 0 OR i.paid_on IS NOT NULL
         OR i.amount_cents <= ${CANCELLED_CENTS})`,
  );
  const withdraw = db.transaction(() => {
    for (const row of notDue.all(invoiceRemindersOn() ? 1 : 0)) {
      db.query("UPDATE reminders SET withdrawn_at = ? WHERE id = ?").run(
        isoNow(),
        row.id,
      );
      auditLog.append("system", "reminder.withdrawn", {
        clientId: row.client_id,
        reminderId: row.id,
        kind: row.kind,
        invoiceId: row.invoice_id,
      });
    }
  });

  const schedule = db.transaction(() => {
    let count = 0;
    if (!invoiceRemindersOn()) return count;
    const unpaid = db
      .query<{ id: number; client_id: number; issued_on: string }, []>(
        `SELECT i.id, i.client_id, i.issued_on FROM invoices i
         WHERE i.paid_on IS NULL AND i.amount_cents > ${CANCELLED_CENTS}`,
      )
      .all();
    const sentKinds = db.query<{ kind: ReminderKind }, [number]>(
      "SELECT kind FROM reminders WHERE invoice_id = ?",
    );
    for (const invoice of unpaid) {
      const days = Math.floor(
        (now() - Date.parse(`${invoice.issued_on}T00:00:00Z`)) / DAY_MS,
      );
      // The latest step reached only: after a pause, the missed ones are not sent.
      const step = INVOICE_STEPS.find((candidate) => days >= candidate.days);
      if (step === undefined) continue;
      const kinds = new Set(sentKinds.all(invoice.id).map((row) => row.kind));
      const reached = INVOICE_STEPS.filter((s) => s.days >= step.days);
      if (reached.some((s) => kinds.has(s.kind))) continue;
      insert.run(invoice.client_id, step.kind, invoice.id, null, isoNow());
      count += 1;
    }
    return count;
  });

  const levelOf = db.query<{ level: BalanceLevel }, [number]>(
    "SELECT level FROM balance_levels WHERE client_id = ?",
  );
  const lowThresholdOf = db.query<
    { low_balance_threshold_hundredths: number },
    [number]
  >("SELECT low_balance_threshold_hundredths FROM clients WHERE id = ?");
  const insertAlert = db.query(
    `INSERT INTO reminders (client_id, kind, balance_hundredths,
       low_threshold_hundredths, blocking_threshold_hundredths, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const setLevel = db.query(
    `INSERT INTO balance_levels (client_id, level, changed_at) VALUES (?1, ?2, ?3)
     ON CONFLICT (client_id) DO UPDATE SET level = ?2, changed_at = ?3`,
  );
  const checkBalances = db.transaction((held: readonly HeldBalance[]) => {
    let count = 0;
    for (const balance of held) {
      const client = lowThresholdOf.get(balance.clientId);
      if (client === null) continue;
      const lowThreshold = client.low_balance_threshold_hundredths;
      const level = levelFor(balance, lowThreshold);
      const before = levelOf.get(balance.clientId)?.level ?? null;
      if (before === level) continue;
      const at = isoNow();
      setLevel.run(balance.clientId, level, at);
      // A client's first level is a starting point, not a crossing.
      const kind = before === null ? null : ALERT_ON_CHANGE[before][level];
      if (kind === null) continue;
      insertAlert.run(
        balance.clientId,
        kind,
        balance.balanceHundredths,
        lowThreshold,
        balance.blockingThresholdHundredths,
        at,
      );
      count += 1;
    }
    return count;
  });

  async function deliverQueued() {
    withdraw.immediate();
    if (mailer === null) return { sent: 0, failed: 0 };
    let sent = 0;
    let failed = 0;
    for (const row of queued.all()) {
      try {
        await mailer.send({
          ...mailOf(row, now(), dependencies.signature?.() ?? null),
          cc: mailer.operatorEmail,
        });
      } catch (error) {
        failed += 1;
        db.query(
          "UPDATE reminders SET attempts = attempts + 1, last_error = ? WHERE id = ?",
        ).run(error instanceof MailError ? error.reason : "unknown", row.id);
        log({
          level: "error",
          msg: "mail not sent",
          reminderId: row.id,
          kind: row.kind,
          reason: error instanceof MailError ? error.reason : "unknown",
        });
        continue;
      }
      sent += 1;
      db.transaction(() => {
        db.query(
          "UPDATE reminders SET sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?",
        ).run(isoNow(), row.id);
        auditLog.append("system", "reminder.sent", {
          clientId: row.client_id,
          reminderId: row.id,
          kind: row.kind,
          invoiceId: row.invoice_id,
        });
      }).immediate();
    }
    return { sent, failed };
  }

  // One delivery at a time: a second one, reading the queue while the first
  // is sending, would send the same reminder again.
  let delivering: Promise<unknown> = Promise.resolve();

  return {
    checkBalances: (held) => checkBalances.immediate(held),
    schedule: () => schedule.immediate(),
    deliver() {
      const run = delivering.then(deliverQueued, deliverQueued);
      delivering = run.catch(() => {});
      return run;
    },
    list(clientId) {
      return db
        .query<
          Pick<
            QueuedRow,
            | "id"
            | "kind"
            | "invoice_number"
            | "balance_hundredths"
            | "created_at"
            | "sent_at"
            | "attempts"
          > & { withdrawn_at: string | null },
          [number]
        >(
          `SELECT r.id, r.kind, i.number AS invoice_number,
             r.balance_hundredths, r.created_at, r.sent_at, r.attempts,
             r.withdrawn_at
           FROM reminders r LEFT JOIN invoices i ON i.id = r.invoice_id
           WHERE r.client_id = ? ORDER BY r.id DESC`,
        )
        .all(clientId)
        .map((row) => ({
          id: row.id,
          kind: row.kind,
          invoiceNumber: row.invoice_number,
          balanceHundredths: row.balance_hundredths,
          createdAt: row.created_at,
          sentAt: row.sent_at,
          attempts: row.attempts,
          withdrawn: row.withdrawn_at !== null,
        }));
    },
    mailerSettings: () =>
      mailer === null
        ? null
        : {
            description: mailer.description,
            operatorEmail: mailer.operatorEmail,
          },
    async sendTestMail() {
      if (mailer === null) return "not_configured";
      try {
        await mailer.send({
          to: mailer.operatorEmail,
          subject: "metered : mail de test",
          text: "Ce mail confirme que l'admin de metered sait envoyer ses relances.",
        });
      } catch (error) {
        log({
          level: "error",
          msg: "mail not sent",
          reminderId: null,
          kind: "test",
          reason: error instanceof MailError ? error.reason : "unknown",
        });
        return "failed";
      }
      auditLog.append("operator", "mail.test_sent", {});
      return "sent";
    },
  };
}
