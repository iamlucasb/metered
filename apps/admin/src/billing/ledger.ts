import type { Database } from "bun:sqlite";
import type {
  ConsumptionDebits,
  ConsumptionReportRecord,
  CreditBalances,
} from "@iamlucasb/metered-protocol";
import type { AuditLog } from "../audit-log";
import { migrateBilling } from "./billing-schema";
import type { Clients } from "./clients";
import { debitOf, eurosOfCredits, eurosOfUsd } from "./credit-math";

export type MovementKind =
  | "grant"
  | "debit"
  | "refund"
  | "adjustment"
  | "credit_note";

/** One movement of a client's credits: positive enters, negative leaves. */
export type Movement = {
  readonly id: number;
  readonly kind: MovementKind;
  readonly hundredths: number;
  /** When it counts: a debit counts when its copy was reported. */
  readonly at: string;
  readonly recordedAt: string;
  readonly note: string | null;
  readonly invoiceNumber: string | null;
  readonly creditNoteNumber: string | null;
  /** A debit's report, or the report of the debit a refund gives back. */
  readonly reportId: number | null;
  readonly app: string | null;
  readonly copyRef: string | null;
  readonly attemptRef: string | null;
  readonly costMicroUsd: number | null;
  /** A refund: the debit it gives back. */
  readonly refundedMovementId: number | null;
  /** A debit: it was given back. */
  readonly refunded: boolean;
  /** The client's balance right after this movement. */
  readonly balanceAfter: number;
};

/** A reference to an invoice issued in the e-invoicing platform (ADR 0020). */
export type InvoiceInput = {
  readonly number: string;
  /** `YYYY-MM-DD`. */
  readonly issuedOn: string;
  readonly amountCents: number;
  readonly creditsHundredths: number;
};
export type Invoice = InvoiceInput & {
  readonly id: number;
  readonly paidOn: string | null;
  readonly recordedAt: string;
  /** What the credit notes against it cancel of its amount (ADR 0029). */
  readonly cancelledCents: number;
  /** What the credit notes against it took back of its credits. */
  readonly cancelledCreditsHundredths: number;
  /** What is left to pay: nothing once paid or cancelled in full. */
  readonly dueCents: number;
  readonly creditNoteNumbers: readonly string[];
};

/**
 * A credit note of the platform: credits taken out, paid back in money or
 * against the invoice it cancels, in full or in part (ADR 0029).
 */
export type CreditNoteInput = InvoiceInput & {
  readonly note: string;
  /** The invoice it cancels, in full or in part. */
  readonly invoiceId?: number;
};
export type CreditNote = Omit<CreditNoteInput, "invoiceId"> & {
  readonly id: number;
  readonly recordedAt: string;
  readonly invoiceId: number | null;
  readonly invoiceNumber: string | null;
};

/** Where a copy's debit is in a client's ledger, and how much it took. */
export type CopyDebit = {
  readonly clientId: number;
  readonly movementId: number;
  readonly debitedHundredths: number;
  readonly refunded: boolean;
};

/** A line of a client's statement: one debited copy. */
export type StatementLine = {
  readonly movementId: number;
  readonly at: string;
  readonly app: string;
  readonly copyRef: string;
  readonly attemptRef: string;
  readonly finishedAt: string;
  readonly costMicroUsd: number;
  readonly calls: number;
  readonly callsWithUnknownCost: number;
  readonly microEurPerUsd: number;
  readonly costMicroEur: number;
  readonly costMultipleThousandths: number;
  readonly creditPriceMicroEur: number;
  readonly debitedHundredths: number;
  /** What the debited credits are worth at the client's credit price. */
  readonly valueMicroEur: number;
  readonly refunded: boolean;
};

/** A client's debits over a month, refunds of the month deducted. */
export type ClientMonthTotal = {
  readonly clientId: number;
  readonly debitedHundredths: number;
  readonly valueMicroEur: number;
  /** Copies debited and not given back. */
  readonly copies: number;
};

/** A client's day: the balance at its end, and the credits its copies consumed. */
export type BalanceDay = {
  /** `YYYY-MM-DD`, UTC, the day the movements count (`at`). */
  readonly day: string;
  readonly balanceHundredths: number;
  /** Debits less refunds: negative when more was given back than taken. */
  readonly consumedHundredths: number;
};

/** Reports that cannot be debited yet, and why. */
/**
 * A report of the gateway that disagrees with the one the ledger holds under
 * its id or its copy: another app, copy, attempt or cost. It is not debited.
 */
export type ReportConflict = {
  /** The gateway's id of the report. */
  readonly reportId: number;
  readonly app: string;
  readonly copyRef: string;
  readonly detectedAt: string;
};

export type WaitingReports = {
  readonly app: string;
  readonly clientId: number | null;
  readonly reports: number;
  /**
   * No client has the app; no rate or client price was in force then; or
   * some of its calls have no cost (a model missing from the price list),
   * so the operator decides whether to debit the known cost.
   */
  readonly reason: "no_client" | "no_pricing" | "unknown_cost";
};

export type BalanceAlertKind = "low_balance" | "zero_balance";

/** Where a balance crossing its threshold or zero is announced. */
export type BalanceAlerts = {
  /** Called inside the ledger's write transaction. */
  enqueue(
    clientId: number,
    kind: BalanceAlertKind,
    balanceHundredths: number,
  ): void;
};

/**
 * A client's credit ledger (ADR 0020): append-only movements in hundredths
 * of a credit, the balance their sum. Each write takes the database's write
 * lock, carries an idempotency key, goes to the audit log, and checks
 * whether the balance crossed the client's threshold or zero.
 */
export type Ledger = {
  balance(clientId: number): number;
  /** Every day with movements, oldest first: the balance over time. */
  dailyBalances(clientId: number): BalanceDay[];
  /** Newest first; `before`: only movements with a smaller id. */
  movements(
    clientId: number,
    page?: { readonly before?: number; readonly limit?: number },
  ): Movement[];
  invoices(clientId: number): Invoice[];
  /** Records the invoice and grants its credits, once per number. */
  recordInvoice(
    clientId: number,
    invoice: InvoiceInput,
  ):
    | { readonly kind: "recorded"; readonly invoiceId: number }
    | { readonly kind: "duplicate" }
    | { readonly kind: "unknown_client" }
    | { readonly kind: "over_limit" };
  markInvoicePaid(
    invoiceId: number,
    paidOn: string,
  ): "marked" | "already_paid" | "unknown";
  /** The invoices of every client still due, oldest first. */
  unpaidInvoices(): (Invoice & { readonly clientId: number })[];
  creditNotes(clientId: number): CreditNote[];
  /**
   * Takes the credits out, once per number; the note is required. Against an
   * invoice, it cancels that much of it, never more than is left of its
   * amount or its credits.
   */
  recordCreditNote(
    clientId: number,
    creditNote: CreditNoteInput,
  ): {
    readonly kind:
      | "recorded"
      | "duplicate"
      | "unknown_client"
      | "over_limit"
      | "unknown_invoice"
      | "over_invoice";
  };
  /** An adjustment is already recorded under this form's key. */
  hasAdjustment(idempotencyKey: string): boolean;
  /** A signed change with a required note, once per idempotency key. */
  adjust(
    clientId: number,
    adjustment: {
      readonly hundredths: number;
      readonly note: string;
      readonly idempotencyKey: string;
    },
  ): {
    readonly kind: "recorded" | "replayed" | "unknown_client" | "over_limit";
  };
  /** Gives a copy's debit back in full, once; the note is required. */
  refund(
    clientId: number,
    debitMovementId: number,
    note: string,
  ): { readonly kind: "recorded" | "not_a_debit" | "already_refunded" };
  /** A copy's debit, if its report was debited. */
  debitOfCopy(app: string, copyRef: string): CopyDebit | null;
  /** The id of the last consumption report the admin holds. */
  reportCursor(): number;
  /**
   * Keeps the gateway's new reports. A report already held is left as is;
   * one that disagrees with a report held under its id or its copy is kept
   * apart as a conflict, never debited. Counts the new ones of each.
   */
  recordReports(reports: readonly ConsumptionReportRecord[]): {
    readonly recorded: number;
    readonly conflicts: number;
  };
  /** The conflicts found, oldest first. */
  reportConflicts(): ReportConflict[];
  /**
   * Debits every report that can be: its app has a client, a price was in
   * force, and its cost is known in full or accepted as known.
   */
  debitPendingReports(): { readonly debited: number };
  /**
   * The operator accepts to debit the known cost of a client's waiting
   * reports whose cost is incomplete; returns how many.
   */
  acceptKnownCost(clientId: number): number;
  waitingReports(): WaitingReports[];
  /** The debits the gateway has not got in their current state. */
  unpushedDebits(): ConsumptionDebits["debits"];
  markDebitsPushed(debits: ConsumptionDebits["debits"]): void;
  /** Every app with a client, and that client's balance and threshold. */
  appBalances(): CreditBalances["balances"];
  /** A client's debited copies of a month (`YYYY-MM`, UTC), oldest first. */
  statement(clientId: number, month: string): StatementLine[];
  monthTotals(month: string): ClientMonthTotal[];
};

type MovementRow = {
  id: number;
  client_id: number;
  kind: MovementKind;
  hundredths: number;
  at: string;
  recorded_at: string;
  note: string | null;
  invoice_number: string | null;
  credit_note_number: string | null;
  report_id: number | null;
  app: string | null;
  copy_ref: string | null;
  attempt_ref: string | null;
  cost_micro_usd: number | null;
  refunded_movement_id: number | null;
  refunded: number;
  balance_after: number;
};

type ReportRow = {
  id: number;
  app: string;
  copy_ref: string;
  attempt_ref: string;
  finished_at: string;
  reported_at: string;
  cost_micro_usd: number;
  calls: number;
  calls_with_unknown_cost: number;
  known_cost_accepted_at: string | null;
};

/** A report whose cost the gateway does not know in full, not accepted yet. */
const UNKNOWN_COST = `(r.calls = 0 OR r.calls_with_unknown_cost > 0)
  AND r.known_cost_accepted_at IS NULL`;

/** The default ceiling of a grant, an adjustment or a credit note: 10 000 credits. */
const DEFAULT_MAX_MOVEMENT_HUNDREDTHS = 1_000_000;

/** The movement as written: what every kind needs, and what some add. */
type NewMovement = {
  readonly clientId: number;
  readonly kind: MovementKind;
  readonly hundredths: number;
  readonly at: string;
  readonly idempotencyKey: string;
  readonly note?: string;
  readonly invoiceId?: number;
  readonly creditNoteId?: number;
  readonly reportId?: number;
  readonly refundedMovementId?: number;
  readonly microEurPerUsd?: number;
  readonly costMultipleThousandths?: number;
  readonly creditPriceMicroEur?: number;
};

const MOVEMENT_SELECT = `
SELECT m.id, m.client_id, m.kind, m.hundredths, m.at, m.recorded_at, m.note,
  i.number AS invoice_number, n.number AS credit_note_number,
  r.id AS report_id, r.app, r.copy_ref, r.attempt_ref, r.cost_micro_usd,
  m.refunded_movement_id,
  EXISTS (SELECT 1 FROM ledger_movements g WHERE g.refunded_movement_id = m.id)
    AS refunded,
  (SELECT SUM(b.hundredths) FROM ledger_movements b
   WHERE b.client_id = m.client_id AND b.id <= m.id) AS balance_after
FROM ledger_movements m
LEFT JOIN invoices i ON i.id = m.invoice_id
LEFT JOIN credit_notes n ON n.id = m.credit_note_id
LEFT JOIN ledger_movements d ON d.id = m.refunded_movement_id
LEFT JOIN consumption_reports r ON r.id = COALESCE(m.report_id, d.report_id)`;

function movementOf(row: MovementRow): Movement {
  return {
    id: row.id,
    kind: row.kind,
    hundredths: row.hundredths,
    at: row.at,
    recordedAt: row.recorded_at,
    note: row.note,
    invoiceNumber: row.invoice_number,
    creditNoteNumber: row.credit_note_number,
    reportId: row.report_id,
    app: row.app,
    copyRef: row.copy_ref,
    attemptRef: row.attempt_ref,
    costMicroUsd: row.cost_micro_usd,
    refundedMovementId: row.refunded_movement_id,
    refunded: row.refunded === 1,
    balanceAfter: row.balance_after,
  };
}

type InvoiceRow = {
  id: number;
  client_id: number;
  number: string;
  issued_on: string;
  amount_cents: number;
  credits_hundredths: number;
  paid_on: string | null;
  recorded_at: string;
  cancelled_cents: number;
  cancelled_credits: number;
  credit_note_numbers: string | null;
};

/** An invoice with what its credit notes cancel; callers add WHERE and GROUP BY. */
const INVOICE_SELECT = `
SELECT i.id, i.client_id, i.number, i.issued_on, i.amount_cents,
  i.credits_hundredths, i.paid_on, i.recorded_at,
  COALESCE(SUM(n.amount_cents), 0) AS cancelled_cents,
  COALESCE(SUM(n.credits_hundredths), 0) AS cancelled_credits,
  GROUP_CONCAT(n.number, char(10)) AS credit_note_numbers
FROM invoices i
LEFT JOIN credit_notes n ON n.invoice_id = i.id`;

function invoiceOf(row: InvoiceRow): Invoice {
  return {
    id: row.id,
    number: row.number,
    issuedOn: row.issued_on,
    amountCents: row.amount_cents,
    creditsHundredths: row.credits_hundredths,
    paidOn: row.paid_on,
    recordedAt: row.recorded_at,
    cancelledCents: row.cancelled_cents,
    cancelledCreditsHundredths: row.cancelled_credits,
    dueCents:
      row.paid_on === null
        ? Math.max(0, row.amount_cents - row.cancelled_cents)
        : 0,
    creditNoteNumbers:
      row.credit_note_numbers === null
        ? []
        : row.credit_note_numbers.split("\n").sort(),
  };
}

function requireNote(note: string): string {
  const trimmed = note.trim();
  if (trimmed === "") throw new Error("a note is required");
  return trimmed;
}

export function createLedger(dependencies: {
  readonly db: Database;
  readonly auditLog: AuditLog;
  readonly clients: Pick<Clients, "get" | "pricingAt">;
  readonly balanceAlerts: BalanceAlerts;
  /** The most credits, in hundredths, one grant, adjustment or credit note may move. */
  readonly maxMovementHundredths?: number;
  readonly now?: () => number;
}): Ledger {
  const { db, auditLog, clients, balanceAlerts } = dependencies;
  const maxMovement =
    dependencies.maxMovementHundredths ?? DEFAULT_MAX_MOVEMENT_HUNDREDTHS;
  const overLimit = (hundredths: number) => Math.abs(hundredths) > maxMovement;
  const now = dependencies.now ?? Date.now;
  migrateBilling(db);
  const isoNow = () => new Date(now()).toISOString();

  const balanceOf = db.query<{ balance: number }, [number]>(
    "SELECT COALESCE(SUM(hundredths), 0) AS balance FROM ledger_movements WHERE client_id = ?",
  );
  const balance = (clientId: number) => balanceOf.get(clientId)?.balance ?? 0;
  const keyTaken = db.query<{ id: number }, [string]>(
    "SELECT id FROM ledger_movements WHERE idempotency_key = ?",
  );
  const insertMovement = db.query<
    { id: number },
    Record<string, string | number | null>
  >(
    `INSERT INTO ledger_movements (client_id, kind, hundredths, at,
       recorded_at, idempotency_key, note, invoice_id, credit_note_id,
       report_id, refunded_movement_id, micro_eur_per_usd,
       cost_multiple_thousandths, credit_price_micro_eur)
     VALUES ($client_id, $kind, $hundredths, $at, $recorded_at,
       $idempotency_key, $note, $invoice_id, $credit_note_id, $report_id,
       $refunded_movement_id, $micro_eur_per_usd, $cost_multiple_thousandths,
       $credit_price_micro_eur)
     RETURNING id`,
  );

  const invoicesOf = db.query<InvoiceRow, [number]>(
    `${INVOICE_SELECT} WHERE i.client_id = ?
     GROUP BY i.id ORDER BY i.issued_on DESC, i.id DESC`,
  );
  const invoiceById = db.query<InvoiceRow, [number]>(
    `${INVOICE_SELECT} WHERE i.id = ? GROUP BY i.id`,
  );
  const dueInvoices = db.query<InvoiceRow, []>(
    `${INVOICE_SELECT} WHERE i.paid_on IS NULL
     GROUP BY i.id HAVING i.amount_cents > cancelled_cents
     ORDER BY i.issued_on, i.id`,
  );

  /**
   * Writes a movement inside the caller's transaction and announces a
   * crossing: under the threshold (above zero), or to zero or below.
   */
  function write(movement: NewMovement): number {
    const before = balance(movement.clientId);
    const row = insertMovement.get({
      client_id: movement.clientId,
      kind: movement.kind,
      hundredths: movement.hundredths,
      at: movement.at,
      recorded_at: isoNow(),
      idempotency_key: movement.idempotencyKey,
      note: movement.note ?? null,
      invoice_id: movement.invoiceId ?? null,
      credit_note_id: movement.creditNoteId ?? null,
      report_id: movement.reportId ?? null,
      refunded_movement_id: movement.refundedMovementId ?? null,
      micro_eur_per_usd: movement.microEurPerUsd ?? null,
      cost_multiple_thousandths: movement.costMultipleThousandths ?? null,
      credit_price_micro_eur: movement.creditPriceMicroEur ?? null,
    });
    if (row === null) throw new Error("the movement was not stored");
    const after = before + movement.hundredths;
    const threshold =
      clients.get(movement.clientId)?.lowBalanceThresholdHundredths ?? 0;
    if (before > 0 && after <= 0) {
      balanceAlerts.enqueue(movement.clientId, "zero_balance", after);
    } else if (before >= threshold && after < threshold && after > 0) {
      balanceAlerts.enqueue(movement.clientId, "low_balance", after);
    }
    return row.id;
  }

  const recordInvoice = db.transaction(
    (clientId: number, invoice: InvoiceInput) => {
      if (clients.get(clientId) === null) {
        return { kind: "unknown_client" } as const;
      }
      if (overLimit(invoice.creditsHundredths)) {
        return { kind: "over_limit" } as const;
      }
      const known = db
        .query<{ id: number }, [string]>(
          "SELECT id FROM invoices WHERE number = ?",
        )
        .get(invoice.number);
      if (known !== null) return { kind: "duplicate" } as const;
      const row = db
        .query<
          { id: number },
          [number, string, string, number, number, string]
        >(
          `INSERT INTO invoices (client_id, number, issued_on, amount_cents,
             credits_hundredths, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .get(
          clientId,
          invoice.number,
          invoice.issuedOn,
          invoice.amountCents,
          invoice.creditsHundredths,
          isoNow(),
        );
      if (row === null) throw new Error("the invoice was not stored");
      const movementId = write({
        clientId,
        kind: "grant",
        hundredths: invoice.creditsHundredths,
        at: isoNow(),
        idempotencyKey: `grant:invoice:${invoice.number}`,
        invoiceId: row.id,
      });
      auditLog.append("operator", "invoice.recorded", {
        clientId,
        invoiceId: row.id,
        number: invoice.number,
        amountCents: invoice.amountCents,
        creditsHundredths: invoice.creditsHundredths,
        movementId,
      });
      return { kind: "recorded", invoiceId: row.id } as const;
    },
  );

  const markInvoicePaid = db.transaction(
    (invoiceId: number, paidOn: string) => {
      const invoice = db
        .query<
          { number: string; client_id: number; paid_on: string | null },
          [number]
        >("SELECT number, client_id, paid_on FROM invoices WHERE id = ?")
        .get(invoiceId);
      if (invoice === null) return "unknown" as const;
      if (invoice.paid_on !== null) return "already_paid" as const;
      db.query("UPDATE invoices SET paid_on = ? WHERE id = ?").run(
        paidOn,
        invoiceId,
      );
      auditLog.append("operator", "invoice.paid", {
        clientId: invoice.client_id,
        invoiceId,
        number: invoice.number,
        paidOn,
      });
      return "marked" as const;
    },
  );

  const recordCreditNote = db.transaction(
    (clientId: number, creditNote: CreditNoteInput) => {
      const note = requireNote(creditNote.note);
      if (clients.get(clientId) === null) {
        return { kind: "unknown_client" } as const;
      }
      if (overLimit(creditNote.creditsHundredths)) {
        return { kind: "over_limit" } as const;
      }
      const known = db
        .query<{ id: number }, [string]>(
          "SELECT id FROM credit_notes WHERE number = ?",
        )
        .get(creditNote.number);
      if (known !== null) return { kind: "duplicate" } as const;
      const invoiceId = creditNote.invoiceId ?? null;
      const invoice =
        invoiceId === null ? null : (invoiceById.get(invoiceId) ?? null);
      if (invoiceId !== null) {
        if (invoice === null || invoice.client_id !== clientId) {
          return { kind: "unknown_invoice" } as const;
        }
        if (
          invoice.cancelled_cents + creditNote.amountCents >
            invoice.amount_cents ||
          invoice.cancelled_credits + creditNote.creditsHundredths >
            invoice.credits_hundredths
        ) {
          return { kind: "over_invoice" } as const;
        }
      }
      const row = db
        .query<
          { id: number },
          [number, string, string, number, number, string, number | null]
        >(
          `INSERT INTO credit_notes (client_id, number, issued_on, amount_cents,
             credits_hundredths, recorded_at, invoice_id)
           VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .get(
          clientId,
          creditNote.number,
          creditNote.issuedOn,
          creditNote.amountCents,
          creditNote.creditsHundredths,
          isoNow(),
          invoiceId,
        );
      if (row === null) throw new Error("the credit note was not stored");
      const movementId = write({
        clientId,
        kind: "credit_note",
        hundredths: -creditNote.creditsHundredths,
        at: isoNow(),
        idempotencyKey: `credit-note:${creditNote.number}`,
        creditNoteId: row.id,
        note,
      });
      auditLog.append("operator", "credit_note.recorded", {
        clientId,
        creditNoteId: row.id,
        number: creditNote.number,
        amountCents: creditNote.amountCents,
        creditsHundredths: creditNote.creditsHundredths,
        movementId,
        ...(invoice !== null && { invoiceId: invoice.id }),
      });
      if (
        invoice !== null &&
        invoice.cancelled_cents + creditNote.amountCents >= invoice.amount_cents
      ) {
        auditLog.append("operator", "invoice.cancelled", {
          clientId,
          invoiceId: invoice.id,
          number: invoice.number,
          creditNote: creditNote.number,
        });
      }
      return { kind: "recorded" } as const;
    },
  );

  const adjust = db.transaction(
    (
      clientId: number,
      adjustment: { hundredths: number; note: string; idempotencyKey: string },
    ) => {
      const note = requireNote(adjustment.note);
      if (clients.get(clientId) === null) {
        return { kind: "unknown_client" } as const;
      }
      if (overLimit(adjustment.hundredths)) {
        return { kind: "over_limit" } as const;
      }
      const key = `adjustment:${adjustment.idempotencyKey}`;
      if (keyTaken.get(key) !== null) return { kind: "replayed" } as const;
      const movementId = write({
        clientId,
        kind: "adjustment",
        hundredths: adjustment.hundredths,
        at: isoNow(),
        idempotencyKey: key,
        note,
      });
      auditLog.append("operator", "ledger.adjusted", {
        clientId,
        movementId,
        hundredths: adjustment.hundredths,
      });
      return { kind: "recorded" } as const;
    },
  );

  const refund = db.transaction(
    (clientId: number, debitMovementId: number, noteText: string) => {
      const note = requireNote(noteText);
      const debit = db
        .query<
          {
            kind: MovementKind;
            hundredths: number;
            report_id: number | null;
            micro_eur_per_usd: number | null;
            cost_multiple_thousandths: number | null;
            credit_price_micro_eur: number | null;
          },
          [number, number]
        >(
          `SELECT kind, hundredths, report_id, micro_eur_per_usd,
             cost_multiple_thousandths, credit_price_micro_eur
           FROM ledger_movements WHERE id = ? AND client_id = ?`,
        )
        .get(debitMovementId, clientId);
      if (debit === null || debit.kind !== "debit") {
        return { kind: "not_a_debit" } as const;
      }
      const key = `refund:${debitMovementId}`;
      if (keyTaken.get(key) !== null) {
        return { kind: "already_refunded" } as const;
      }
      const movementId = write({
        clientId,
        kind: "refund",
        hundredths: -debit.hundredths,
        at: isoNow(),
        idempotencyKey: key,
        note,
        refundedMovementId: debitMovementId,
        ...(debit.micro_eur_per_usd !== null && {
          microEurPerUsd: debit.micro_eur_per_usd,
        }),
        ...(debit.cost_multiple_thousandths !== null && {
          costMultipleThousandths: debit.cost_multiple_thousandths,
        }),
        ...(debit.credit_price_micro_eur !== null && {
          creditPriceMicroEur: debit.credit_price_micro_eur,
        }),
      });
      auditLog.append("operator", "ledger.refunded", {
        clientId,
        movementId,
        debitMovementId,
        hundredths: -debit.hundredths,
      });
      return { kind: "recorded" } as const;
    },
  );

  const insertReport = db.query(
    `INSERT OR IGNORE INTO consumption_reports (id, app, copy_ref, attempt_ref,
       finished_at, reported_at, cost_micro_usd, calls, calls_with_unknown_cost)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const heldReportById = db.query<ReportRow, [number]>(
    "SELECT * FROM consumption_reports WHERE id = ?",
  );
  const heldReportOfCopy = db.query<ReportRow, [string, string]>(
    "SELECT * FROM consumption_reports WHERE app = ? AND copy_ref = ?",
  );
  const insertConflict = db.query(
    `INSERT OR IGNORE INTO report_conflicts (report_id, app, copy_ref,
       detected_at) VALUES (?, ?, ?, ?)`,
  );
  const recordReports = db.transaction(
    (reports: readonly ConsumptionReportRecord[]) => {
      let recorded = 0;
      let conflicts = 0;
      for (const report of reports) {
        const held =
          heldReportById.get(report.id) ??
          heldReportOfCopy.get(report.app, report.copyRef);
        if (held !== null) {
          const same =
            held.app === report.app &&
            held.copy_ref === report.copyRef &&
            held.attempt_ref === report.attemptRef &&
            held.cost_micro_usd === report.costMicroUsd;
          if (!same) {
            conflicts += insertConflict.run(
              report.id,
              report.app,
              report.copyRef,
              isoNow(),
            ).changes;
          }
          continue;
        }
        recorded += 1;
        insertReport.run(
          report.id,
          report.app,
          report.copyRef,
          report.attemptRef,
          report.finishedAt,
          report.reportedAt,
          report.costMicroUsd,
          report.calls,
          report.callsWithUnknownCost,
        );
      }
      return { recorded, conflicts };
    },
  );

  const pendingReports = db.query<ReportRow & { client_id: number }, []>(
    `SELECT r.*, a.client_id FROM consumption_reports r
     JOIN client_apps a ON a.app = r.app
     WHERE NOT EXISTS (SELECT 1 FROM ledger_movements m WHERE m.report_id = r.id)
       AND NOT (${UNKNOWN_COST})
     ORDER BY r.id`,
  );
  const acceptKnownCost = db.transaction((clientId: number) => {
    const accepted = db
      .query(
        `UPDATE consumption_reports AS r SET known_cost_accepted_at = ?
         WHERE r.app IN (SELECT app FROM client_apps WHERE client_id = ?)
           AND ${UNKNOWN_COST}
           AND NOT EXISTS
             (SELECT 1 FROM ledger_movements m WHERE m.report_id = r.id)`,
      )
      .run(isoNow(), clientId).changes;
    if (accepted > 0) {
      auditLog.append("operator", "ledger.known_cost_accepted", {
        clientId,
        reports: accepted,
      });
    }
    return accepted;
  });
  const debitReport = db.transaction(
    (report: ReportRow & { client_id: number }) => {
      const pricing = clients.pricingAt(report.client_id, report.reported_at);
      if (pricing === null) return false;
      const key = `debit:${report.app}:${report.copy_ref}`;
      if (keyTaken.get(key) !== null) return false;
      const hundredths = -debitOf(report.cost_micro_usd, pricing);
      const movementId = write({
        clientId: report.client_id,
        kind: "debit",
        hundredths,
        at: report.reported_at,
        idempotencyKey: key,
        reportId: report.id,
        ...pricing,
      });
      auditLog.append("system", "ledger.debited", {
        clientId: report.client_id,
        app: report.app,
        reportId: report.id,
        movementId,
        hundredths,
      });
      return true;
    },
  );

  const debitState = (debitedHundredths: number, refunded: boolean) =>
    `${debitedHundredths}:${refunded ? 1 : 0}`;

  return {
    balance,
    movements(clientId, { before, limit = 200 } = {}) {
      return db
        .query<MovementRow, [number, number | null, number]>(
          `${MOVEMENT_SELECT}
           WHERE m.client_id = ?1 AND (?2 IS NULL OR m.id < ?2)
           ORDER BY m.id DESC LIMIT ?3`,
        )
        .all(clientId, before ?? null, limit)
        .map(movementOf);
    },
    invoices(clientId) {
      return invoicesOf.all(clientId).map(invoiceOf);
    },
    recordInvoice: (clientId, invoice) =>
      recordInvoice.immediate(clientId, invoice),
    markInvoicePaid: (invoiceId, paidOn) =>
      markInvoicePaid.immediate(invoiceId, paidOn),
    unpaidInvoices() {
      return dueInvoices.all().map((row) => ({
        ...invoiceOf(row),
        clientId: row.client_id,
      }));
    },
    creditNotes(clientId) {
      return db
        .query<
          {
            id: number;
            number: string;
            issued_on: string;
            amount_cents: number;
            credits_hundredths: number;
            recorded_at: string;
            note: string | null;
            invoice_id: number | null;
            invoice_number: string | null;
          },
          [number]
        >(
          `SELECT n.id, n.number, n.issued_on, n.amount_cents,
             n.credits_hundredths, n.recorded_at, m.note, n.invoice_id,
             i.number AS invoice_number
           FROM credit_notes n
           LEFT JOIN ledger_movements m ON m.credit_note_id = n.id
           LEFT JOIN invoices i ON i.id = n.invoice_id
           WHERE n.client_id = ? ORDER BY n.issued_on DESC, n.id DESC`,
        )
        .all(clientId)
        .map((row) => ({
          id: row.id,
          number: row.number,
          issuedOn: row.issued_on,
          amountCents: row.amount_cents,
          creditsHundredths: row.credits_hundredths,
          note: row.note ?? "",
          recordedAt: row.recorded_at,
          invoiceId: row.invoice_id,
          invoiceNumber: row.invoice_number,
        }));
    },
    recordCreditNote: (clientId, creditNote) =>
      recordCreditNote.immediate(clientId, creditNote),
    hasAdjustment: (idempotencyKey) =>
      keyTaken.get(`adjustment:${idempotencyKey}`) !== null,
    adjust: (clientId, adjustment) => adjust.immediate(clientId, adjustment),
    refund: (clientId, debitMovementId, note) =>
      refund.immediate(clientId, debitMovementId, note),
    debitOfCopy(app, copyRef) {
      const row = db
        .query<
          {
            client_id: number;
            id: number;
            hundredths: number;
            refunded: number;
          },
          [string, string]
        >(
          `SELECT m.client_id, m.id, m.hundredths,
             EXISTS (SELECT 1 FROM ledger_movements g
                     WHERE g.refunded_movement_id = m.id) AS refunded
           FROM consumption_reports r
           JOIN ledger_movements m ON m.report_id = r.id
           WHERE r.app = ? AND r.copy_ref = ?`,
        )
        .get(app, copyRef);
      return row === null
        ? null
        : {
            clientId: row.client_id,
            movementId: row.id,
            debitedHundredths: -row.hundredths,
            refunded: row.refunded === 1,
          };
    },
    reportCursor() {
      return (
        db
          .query<{ last: number | null }, []>(
            "SELECT MAX(id) AS last FROM consumption_reports",
          )
          .get()?.last ?? 0
      );
    },
    recordReports: (reports) => recordReports.immediate(reports),
    reportConflicts() {
      return db
        .query<
          {
            report_id: number;
            app: string;
            copy_ref: string;
            detected_at: string;
          },
          []
        >("SELECT * FROM report_conflicts ORDER BY detected_at, report_id")
        .all()
        .map((row) => ({
          reportId: row.report_id,
          app: row.app,
          copyRef: row.copy_ref,
          detectedAt: row.detected_at,
        }));
    },
    debitPendingReports() {
      let debited = 0;
      for (const report of pendingReports.all()) {
        if (debitReport.immediate(report)) debited += 1;
      }
      return { debited };
    },
    acceptKnownCost: (clientId) => acceptKnownCost.immediate(clientId),
    waitingReports() {
      const waiting = new Map<string, WaitingReports>();
      for (const row of db
        .query<
          {
            app: string;
            reported_at: string;
            client_id: number | null;
            unknown_cost: number;
          },
          []
        >(
          `SELECT r.app, r.reported_at, a.client_id,
             (${UNKNOWN_COST}) AS unknown_cost
           FROM consumption_reports r
           LEFT JOIN client_apps a ON a.app = r.app
           WHERE NOT EXISTS
             (SELECT 1 FROM ledger_movements m WHERE m.report_id = r.id)
           ORDER BY r.app, r.id`,
        )
        .all()) {
        const reason =
          row.client_id === null
            ? "no_client"
            : clients.pricingAt(row.client_id, row.reported_at) === null
              ? "no_pricing"
              : row.unknown_cost === 1
                ? "unknown_cost"
                : null;
        if (reason === null) continue;
        const key = `${row.app}\n${reason}`;
        const known = waiting.get(key);
        waiting.set(key, {
          app: row.app,
          clientId: row.client_id,
          reports: (known?.reports ?? 0) + 1,
          reason,
        });
      }
      return [...waiting.values()];
    },
    unpushedDebits() {
      return db
        .query<
          {
            report_id: number;
            hundredths: number;
            refunded: number;
            pushed_state: string | null;
          },
          []
        >(
          `SELECT r.id AS report_id, m.hundredths, r.pushed_state,
             EXISTS (SELECT 1 FROM ledger_movements g
                     WHERE g.refunded_movement_id = m.id) AS refunded
           FROM consumption_reports r
           JOIN ledger_movements m ON m.report_id = r.id
           ORDER BY r.id`,
        )
        .all()
        .filter(
          (row) =>
            row.pushed_state !==
            debitState(-row.hundredths, row.refunded === 1),
        )
        .map((row) => ({
          reportId: row.report_id,
          debitedHundredths: -row.hundredths,
          refunded: row.refunded === 1,
        }));
    },
    markDebitsPushed(debits) {
      const mark = db.query(
        "UPDATE consumption_reports SET pushed_state = ? WHERE id = ?",
      );
      db.transaction(() => {
        for (const debit of debits) {
          mark.run(
            debitState(debit.debitedHundredths, debit.refunded),
            debit.reportId,
          );
        }
      }).immediate();
    },
    appBalances() {
      return db
        .query<
          {
            app: string;
            balance: number;
            low_balance_threshold_hundredths: number;
          },
          []
        >(
          `SELECT a.app, c.low_balance_threshold_hundredths,
             COALESCE((SELECT SUM(hundredths) FROM ledger_movements m
                       WHERE m.client_id = c.id), 0) AS balance
           FROM client_apps a JOIN clients c ON c.id = a.client_id
           ORDER BY a.app`,
        )
        .all()
        .map((row) => ({
          app: row.app,
          balanceHundredths: row.balance,
          lowBalanceThresholdHundredths: row.low_balance_threshold_hundredths,
        }));
    },
    dailyBalances(clientId) {
      let balanceHundredths = 0;
      return db
        .query<{ day: string; change: number; consumed: number }, [number]>(
          `SELECT substr(at, 1, 10) AS day, SUM(hundredths) AS change,
             -SUM(CASE WHEN kind IN ('debit', 'refund') THEN hundredths
               ELSE 0 END) AS consumed
           FROM ledger_movements WHERE client_id = ?
           GROUP BY day ORDER BY day`,
        )
        .all(clientId)
        .map((row) => {
          balanceHundredths += row.change;
          return {
            day: row.day,
            balanceHundredths,
            consumedHundredths: row.consumed,
          };
        });
    },
    statement(clientId, month) {
      return db
        .query<
          ReportRow & {
            movement_id: number;
            at: string;
            hundredths: number;
            micro_eur_per_usd: number;
            cost_multiple_thousandths: number;
            credit_price_micro_eur: number;
            refunded: number;
          },
          [number, string]
        >(
          `SELECT m.id AS movement_id, m.at, m.hundredths, m.micro_eur_per_usd,
             m.cost_multiple_thousandths, m.credit_price_micro_eur, r.*,
             EXISTS (SELECT 1 FROM ledger_movements g
                     WHERE g.refunded_movement_id = m.id) AS refunded
           FROM ledger_movements m
           JOIN consumption_reports r ON r.id = m.report_id
           WHERE m.client_id = ? AND m.kind = 'debit'
             AND substr(m.at, 1, 7) = ?
           ORDER BY m.at, m.id`,
        )
        .all(clientId, month)
        .map((row) => ({
          movementId: row.movement_id,
          at: row.at,
          app: row.app,
          copyRef: row.copy_ref,
          attemptRef: row.attempt_ref,
          finishedAt: row.finished_at,
          costMicroUsd: row.cost_micro_usd,
          calls: row.calls,
          callsWithUnknownCost: row.calls_with_unknown_cost,
          microEurPerUsd: row.micro_eur_per_usd,
          costMicroEur: eurosOfUsd(row.cost_micro_usd, row.micro_eur_per_usd),
          costMultipleThousandths: row.cost_multiple_thousandths,
          creditPriceMicroEur: row.credit_price_micro_eur,
          debitedHundredths: -row.hundredths,
          valueMicroEur: eurosOfCredits(
            -row.hundredths,
            row.credit_price_micro_eur,
          ),
          refunded: row.refunded === 1,
        }));
    },
    monthTotals(month) {
      const totals = new Map<number, ClientMonthTotal>();
      for (const row of db
        .query<
          {
            client_id: number;
            kind: MovementKind;
            hundredths: number;
            credit_price_micro_eur: number;
          },
          [string]
        >(
          `SELECT client_id, kind, hundredths, credit_price_micro_eur
           FROM ledger_movements
           WHERE kind IN ('debit', 'refund') AND substr(at, 1, 7) = ?
           ORDER BY client_id, id`,
        )
        .all(month)) {
        const known = totals.get(row.client_id) ?? {
          clientId: row.client_id,
          debitedHundredths: 0,
          valueMicroEur: 0,
          copies: 0,
        };
        totals.set(row.client_id, {
          clientId: row.client_id,
          debitedHundredths: known.debitedHundredths - row.hundredths,
          valueMicroEur:
            known.valueMicroEur -
            eurosOfCredits(row.hundredths, row.credit_price_micro_eur),
          copies: known.copies + (row.kind === "debit" ? 1 : -1),
        });
      }
      return [...totals.values()];
    },
  };
}
