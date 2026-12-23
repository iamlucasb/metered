import type { Database } from "bun:sqlite";
import {
  type ConsumptionDebits,
  type ConsumptionReportRecord,
  type CopyCalls,
  type CreditBalances,
  INTERNAL_USAGE_REF,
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
  /**
   * When it counts: a debit, when the last of its calls ended (ADR 0039),
   * or, debited by report before, when its copy was reported.
   */
  readonly at: string;
  readonly recordedAt: string;
  readonly note: string | null;
  readonly invoiceNumber: string | null;
  readonly creditNoteNumber: string | null;
  /**
   * A debit by report (before ADR 0039), or the report of the debit a
   * refund gives back.
   */
  readonly reportId: number | null;
  readonly app: string | null;
  /** The copy ref of a debit's calls, `internal` for those of no copy. */
  readonly copyRef: string | null;
  /** The reported attempt of a debit by report; null otherwise. */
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

/**
 * Where a copy's debits are in a client's ledger, and what they took: less
 * those given back, or, all given back, their sum.
 */
export type CopyDebit = {
  readonly clientId: number;
  /** Its last debit. */
  readonly movementId: number;
  readonly debitedHundredths: number;
  /** Every debit of the copy was given back. */
  readonly refunded: boolean;
};

/**
 * A line of a client's statement: a copy's debits of the month, over every
 * sync, those given back on a line of their own; or an app's internal calls
 * of one sync, « Appels hors copie » (ADR 0039).
 */
export type StatementLine = {
  readonly kind: "copy" | "internal";
  /** Its last debit. */
  readonly movementId: number;
  /** When its last debit counts. */
  readonly at: string;
  readonly app: string;
  readonly copyRef: string;
  /** The last attempt the app reported; null for a copy never reported. */
  readonly attemptRef: string | null;
  readonly finishedAt: string | null;
  readonly costMicroUsd: number;
  readonly calls: number;
  readonly callsWithUnknownCost: number;
  /** The pricing of its last debit. */
  readonly microEurPerUsd: number;
  /** Each debit's cost at its own rate, summed. */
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
  /** Copies with a debit not given back; internal calls are no copy. */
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

/**
 * Copies whose calls, or reports, cannot be debited yet, and why: copies
 * read in one sync, or reported before ADR 0039.
 */
export type WaitingDebits = {
  readonly app: string;
  readonly clientId: number | null;
  readonly copies: number;
  /**
   * No client has the app; no rate or client price was in force then; or
   * some of its calls have no cost (a model missing from the price list),
   * so the operator decides whether to debit the known cost.
   */
  readonly reason: "no_client" | "no_pricing" | "unknown_cost";
};

/**
 * A client's credit ledger (ADR 0020): append-only movements in hundredths
 * of a credit, the balance their sum. Each write takes the database's write
 * lock, carries an idempotency key and goes to the audit log. Balance
 * alerts follow the states the gateway holds, not the ledger (ADR 0033).
 */
export type Ledger = {
  balance(clientId: number): number;
  /** Every day with movements, oldest first: the balance over time. */
  dailyBalances(clientId: number): BalanceDay[];
  /** Newest first; `before`: only movements with a smaller id. */
  movements(
    clientId: number,
    page?: {
      readonly before?: number;
      readonly limit?: number;
      /** Only the movements of this kind. */
      readonly kind?: MovementKind;
    },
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
  /** A copy's debits, if it has any. */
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
   * Debits every report held before the admin started debiting calls
   * (ADR 0039) that can be: its app has a client, a price was in force,
   * and its cost is known in full or accepted as known. A later report
   * debits nothing: its copy's calls are.
   */
  debitPendingReports(): { readonly debited: number };
  /**
   * The last usage record whose ended calls the ledger holds: where the next
   * sync reads on; null until it starts debiting calls.
   */
  callCursor(): number | null;
  /**
   * Starts debiting calls (ADR 0039), once: from the usage record after
   * `throughUsageId`, the gateway's last; the reports held then are the
   * last debited by report.
   */
  startDebitingCalls(throughUsageId: number): void;
  /**
   * Keeps a sync's read of the calls ended after `after`, through
   * `throughUsageId`, when it follows the last one read; otherwise nothing,
   * so that no call is debited twice. Counts the copies kept.
   */
  recordEndedCalls(page: {
    readonly after: number;
    readonly throughUsageId: number;
    readonly copies: readonly CopyCalls[];
  }): { readonly recorded: number };
  /**
   * Debits each copy's completed calls read in a sync, once, rounded once:
   * those whose app has a client, with a price in force when the last of
   * them ended, and a cost known in full or accepted as known.
   */
  debitPendingCalls(): { readonly debited: number };
  /**
   * The last usage record whose calls the client's balance has debited:
   * that of the last sync that read calls of its apps, or of the start;
   * null until the ledger starts debiting calls.
   */
  debitedThroughUsageId(clientId: number): number | null;
  /**
   * The operator accepts to debit the known cost of a client's waiting
   * copies whose cost is incomplete; returns how many.
   */
  acceptKnownCost(clientId: number): number;
  waitingDebits(): WaitingDebits[];
  /**
   * The known cost of the client's copies not debited yet, by call or by
   * report (ADR 0039), in hundredths, each priced and rounded as its debit
   * will be (ADR 0042): what the balance sent to the gateway leaves out,
   * since the gateway no longer counts their calls. Without a price in
   * force at its time, a copy is worth no credits.
   */
  waitingHundredths(clientId: number): number;
  /**
   * What the gateway has not got of each reported copy's debits so far:
   * those of a copy reported before ADR 0039 once it is debited, those of
   * a later one once none of its calls waits.
   */
  unpushedDebits(): ConsumptionDebits["debits"];
  markDebitsPushed(debits: ConsumptionDebits["debits"]): void;
  /** Every app with a client, and that client's balance and threshold. */
  appBalances(): CreditBalances["balances"];
  /**
   * A client's debits of a month (`YYYY-MM`, UTC), per copy and per sync's
   * internal calls, oldest first.
   */
  statement(clientId: number, month: string): StatementLine[];
  monthTotals(month: string): ClientMonthTotal[];
};

/** A client's balance: exported for the test of its query plan. */
export const BALANCE_SQL =
  "SELECT COALESCE(SUM(hundredths), 0) AS balance FROM ledger_movements WHERE client_id = ?";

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

/** A copy's calls of a sync with a cost not known in full, not accepted yet. */
const CALLS_OF_UNKNOWN_COST = `(g.calls_with_unknown_cost > 0
  AND g.known_cost_accepted_at IS NULL)`;

type CopyCallsRow = {
  id: number;
  through_usage_id: number;
  app: string;
  copy_ref: string;
  calls: number;
  cost_micro_usd: number;
  calls_with_unknown_cost: number;
  last_ended_at: string;
};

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
  readonly copyCallsId?: number;
  readonly refundedMovementId?: number;
  readonly microEurPerUsd?: number;
  readonly costMultipleThousandths?: number;
  readonly creditPriceMicroEur?: number;
};

const MOVEMENT_SELECT = `
SELECT m.id, m.client_id, m.kind, m.hundredths, m.at, m.recorded_at, m.note,
  i.number AS invoice_number, n.number AS credit_note_number,
  r.id AS report_id, COALESCE(r.app, g.app) AS app,
  COALESCE(r.copy_ref, g.copy_ref) AS copy_ref, r.attempt_ref,
  COALESCE(r.cost_micro_usd, g.cost_micro_usd) AS cost_micro_usd,
  m.refunded_movement_id,
  EXISTS (SELECT 1 FROM ledger_movements g WHERE g.refunded_movement_id = m.id)
    AS refunded,
  (SELECT SUM(b.hundredths) FROM ledger_movements b
   WHERE b.client_id = m.client_id AND b.id <= m.id) AS balance_after
FROM ledger_movements m
LEFT JOIN invoices i ON i.id = m.invoice_id
LEFT JOIN credit_notes n ON n.id = m.credit_note_id
LEFT JOIN ledger_movements d ON d.id = m.refunded_movement_id
LEFT JOIN consumption_reports r ON r.id = COALESCE(m.report_id, d.report_id)
LEFT JOIN copy_calls g ON g.id = COALESCE(m.copy_calls_id, d.copy_calls_id)`;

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
  /** The most credits, in hundredths, one grant, adjustment or credit note may move. */
  readonly maxMovementHundredths?: number;
  readonly now?: () => number;
}): Ledger {
  const { db, auditLog, clients } = dependencies;
  const maxMovement =
    dependencies.maxMovementHundredths ?? DEFAULT_MAX_MOVEMENT_HUNDREDTHS;
  const overLimit = (hundredths: number) => Math.abs(hundredths) > maxMovement;
  const now = dependencies.now ?? Date.now;
  migrateBilling(db);
  const isoNow = () => new Date(now()).toISOString();

  const balanceOf = db.query<{ balance: number }, [number]>(BALANCE_SQL);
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
       report_id, copy_calls_id, refunded_movement_id, micro_eur_per_usd,
       cost_multiple_thousandths, credit_price_micro_eur)
     VALUES ($client_id, $kind, $hundredths, $at, $recorded_at,
       $idempotency_key, $note, $invoice_id, $credit_note_id, $report_id,
       $copy_calls_id, $refunded_movement_id, $micro_eur_per_usd,
       $cost_multiple_thousandths, $credit_price_micro_eur)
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

  /** Writes a movement inside the caller's transaction. */
  function write(movement: NewMovement): number {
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
      copy_calls_id: movement.copyCallsId ?? null,
      refunded_movement_id: movement.refundedMovementId ?? null,
      micro_eur_per_usd: movement.microEurPerUsd ?? null,
      cost_multiple_thousandths: movement.costMultipleThousandths ?? null,
      credit_price_micro_eur: movement.creditPriceMicroEur ?? null,
    });
    if (row === null) throw new Error("the movement was not stored");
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

  const cutover = db.query<
    { through_usage_id: number; last_report_id: number },
    []
  >(
    `SELECT through_usage_id, last_report_id FROM call_pulls
     WHERE after_usage_id IS NULL`,
  );
  /** The last report debited by report: every one until the cutover. */
  const lastReportByReport = () =>
    cutover.get()?.last_report_id ?? Number.MAX_SAFE_INTEGER;
  const pendingReports = db.query<ReportRow & { client_id: number }, [number]>(
    `SELECT r.*, a.client_id FROM consumption_reports r
     JOIN client_apps a ON a.app = r.app
     WHERE r.id <= ?
       AND NOT EXISTS (SELECT 1 FROM ledger_movements m WHERE m.report_id = r.id)
       AND NOT (${UNKNOWN_COST})
     ORDER BY r.id`,
  );
  const acceptKnownCost = db.transaction((clientId: number) => {
    const reports = db
      .query(
        `UPDATE consumption_reports AS r SET known_cost_accepted_at = ?
         WHERE r.app IN (SELECT app FROM client_apps WHERE client_id = ?)
           AND ${UNKNOWN_COST}
           AND NOT EXISTS
             (SELECT 1 FROM ledger_movements m WHERE m.report_id = r.id)`,
      )
      .run(isoNow(), clientId).changes;
    const copies = db
      .query(
        `UPDATE copy_calls AS g SET known_cost_accepted_at = ?
         WHERE g.pending = 1
           AND g.app IN (SELECT app FROM client_apps WHERE client_id = ?)
           AND ${CALLS_OF_UNKNOWN_COST}`,
      )
      .run(isoNow(), clientId).changes;
    const accepted = reports + copies;
    if (accepted > 0) {
      auditLog.append("operator", "ledger.known_cost_accepted", {
        clientId,
        copies: accepted,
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

  const callCursor = db.query<{ last: number | null }, []>(
    "SELECT MAX(through_usage_id) AS last FROM call_pulls",
  );
  const startDebitingCalls = db.transaction((throughUsageId: number) => {
    if (cutover.get() !== null) return;
    const lastReportId =
      db
        .query<{ last: number | null }, []>(
          "SELECT MAX(id) AS last FROM consumption_reports",
        )
        .get()?.last ?? 0;
    db.query(
      `INSERT INTO call_pulls (through_usage_id, after_usage_id,
         last_report_id, pulled_at) VALUES (?, NULL, ?, ?)`,
    ).run(throughUsageId, lastReportId, isoNow());
    auditLog.append("system", "ledger.calls_debited_from", {
      throughUsageId,
      lastReportId,
    });
  });
  const insertCopyCalls = db.query(
    `INSERT INTO copy_calls (through_usage_id, app, copy_ref, calls,
       cost_micro_usd, calls_with_unknown_cost, failed_calls, last_ended_at,
       pending) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const recordEndedCalls = db.transaction(
    (page: {
      after: number;
      throughUsageId: number;
      copies: readonly CopyCalls[];
    }) => {
      // Each read follows the last one, so that ranges never overlap.
      if (
        callCursor.get()?.last !== page.after ||
        page.throughUsageId <= page.after
      ) {
        return { recorded: 0 };
      }
      db.query(
        `INSERT INTO call_pulls (through_usage_id, after_usage_id, pulled_at)
         VALUES (?, ?, ?)`,
      ).run(page.throughUsageId, page.after, isoNow());
      for (const copy of page.copies) {
        insertCopyCalls.run(
          page.throughUsageId,
          copy.app,
          copy.copyRef,
          copy.completedCalls,
          copy.costMicroUsd,
          copy.completedCallsWithUnknownCost,
          copy.failedCalls,
          copy.lastEndedAt,
          copy.completedCalls > 0 ? 1 : 0,
        );
      }
      return { recorded: page.copies.length };
    },
  );
  const pendingCopyCalls = db.query<CopyCallsRow & { client_id: number }, []>(
    `SELECT g.*, a.client_id FROM copy_calls g
     JOIN client_apps a ON a.app = g.app
     WHERE g.pending = 1 AND NOT ${CALLS_OF_UNKNOWN_COST}
     ORDER BY g.id`,
  );
  /** A client's copies not debited yet, each at the time it is priced at. */
  const waitingCosts = db.query<
    { cost_micro_usd: number; at: string },
    [number, number]
  >(
    `SELECT g.cost_micro_usd, g.last_ended_at AS at FROM copy_calls g
     JOIN client_apps a ON a.app = g.app
     WHERE g.pending = 1 AND a.client_id = ?1
     UNION ALL
     SELECT r.cost_micro_usd, r.reported_at FROM consumption_reports r
     JOIN client_apps a ON a.app = r.app
     WHERE r.id <= ?2 AND a.client_id = ?1
       AND NOT EXISTS (SELECT 1 FROM ledger_movements m WHERE m.report_id = r.id)`,
  );
  const settleCopyCalls = db.query(
    "UPDATE copy_calls SET pending = 0 WHERE id = ?",
  );
  const debitCopyCalls = db.transaction(
    (copy: CopyCallsRow & { client_id: number }) => {
      const pricing = clients.pricingAt(copy.client_id, copy.last_ended_at);
      if (pricing === null) return false;
      const key = `debit:${copy.app}:${copy.copy_ref}:${copy.through_usage_id}`;
      if (keyTaken.get(key) !== null) return false;
      const hundredths = -debitOf(copy.cost_micro_usd, pricing);
      const movementId = write({
        clientId: copy.client_id,
        kind: "debit",
        hundredths,
        at: copy.last_ended_at,
        idempotencyKey: key,
        copyCallsId: copy.id,
        ...pricing,
      });
      settleCopyCalls.run(copy.id);
      auditLog.append("system", "ledger.debited", {
        clientId: copy.client_id,
        app: copy.app,
        copyRef: copy.copy_ref,
        throughUsageId: copy.through_usage_id,
        movementId,
        hundredths,
      });
      return true;
    },
  );
  const debitedThrough = db.query<{ last: number | null }, [number]>(
    `SELECT MAX(through) AS last FROM (
       SELECT through_usage_id AS through FROM call_pulls
       WHERE after_usage_id IS NULL
       UNION ALL
       SELECT MAX(g.through_usage_id) FROM copy_calls g
       JOIN client_apps a ON a.app = g.app WHERE a.client_id = ?)`,
  );

  /**
   * A copy's debits and refunds, as its statement line, the gateway and
   * the usage page tell them: all given back, their sum, refunded; else
   * what is left.
   */
  const copyDebitOf = (sums: {
    debits: number;
    debitedHundredths: number;
    refunds: number;
    givenBackHundredths: number;
  }) => {
    const refunded = sums.debits > 0 && sums.refunds === sums.debits;
    return {
      debitedHundredths: refunded
        ? sums.debitedHundredths
        : sums.debitedHundredths - sums.givenBackHundredths,
      refunded,
    };
  };

  const debitState = (debitedHundredths: number, refunded: boolean) =>
    `${debitedHundredths}:${refunded ? 1 : 0}`;

  return {
    balance,
    movements(clientId, { before, limit = 200, kind } = {}) {
      return db
        .query<
          MovementRow,
          [number, number | null, number, MovementKind | null]
        >(
          `${MOVEMENT_SELECT}
           WHERE m.client_id = ?1 AND (?2 IS NULL OR m.id < ?2)
             AND (?4 IS NULL OR m.kind = ?4)
           ORDER BY m.id DESC LIMIT ?3`,
        )
        .all(clientId, before ?? null, limit, kind ?? null)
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
      const debits = db
        .query<
          { client_id: number; id: number; hundredths: number; given: number },
          [string, string]
        >(
          `SELECT m.client_id, m.id, m.hundredths,
             COALESCE((SELECT f.hundredths FROM ledger_movements f
                       WHERE f.refunded_movement_id = m.id), 0) AS given
           FROM consumption_reports r
           JOIN ledger_movements m ON m.report_id = r.id
           WHERE r.app = ?1 AND r.copy_ref = ?2
           UNION ALL
           SELECT m.client_id, m.id, m.hundredths,
             COALESCE((SELECT f.hundredths FROM ledger_movements f
                       WHERE f.refunded_movement_id = m.id), 0) AS given
           FROM copy_calls g
           JOIN ledger_movements m ON m.copy_calls_id = g.id
           WHERE g.app = ?1 AND g.copy_ref = ?2
           ORDER BY 2`,
        )
        .all(app, copyRef);
      const last = debits.at(-1);
      if (last === undefined) return null;
      return {
        clientId: last.client_id,
        movementId: last.id,
        ...copyDebitOf({
          debits: debits.length,
          debitedHundredths: debits.reduce((sum, d) => sum - d.hundredths, 0),
          refunds: debits.filter((d) => d.given !== 0).length,
          givenBackHundredths: debits.reduce((sum, d) => sum + d.given, 0),
        }),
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
      for (const report of pendingReports.all(lastReportByReport())) {
        if (debitReport.immediate(report)) debited += 1;
      }
      return { debited };
    },
    callCursor: () => callCursor.get()?.last ?? null,
    startDebitingCalls: (throughUsageId) =>
      startDebitingCalls.immediate(throughUsageId),
    recordEndedCalls: (page) => recordEndedCalls.immediate(page),
    debitPendingCalls() {
      let debited = 0;
      for (const copy of pendingCopyCalls.all()) {
        if (debitCopyCalls.immediate(copy)) debited += 1;
      }
      return { debited };
    },
    debitedThroughUsageId: (clientId) =>
      debitedThrough.get(clientId)?.last ?? null,
    acceptKnownCost: (clientId) => acceptKnownCost.immediate(clientId),
    waitingDebits() {
      const waiting = new Map<string, WaitingDebits>();
      const rows = [
        ...db
          .query<
            {
              app: string;
              at: string;
              client_id: number | null;
              unknown_cost: number;
            },
            [number]
          >(
            `SELECT r.app, r.reported_at AS at, a.client_id,
               (${UNKNOWN_COST}) AS unknown_cost
             FROM consumption_reports r
             LEFT JOIN client_apps a ON a.app = r.app
             WHERE r.id <= ? AND NOT EXISTS
               (SELECT 1 FROM ledger_movements m WHERE m.report_id = r.id)
             ORDER BY r.app, r.id`,
          )
          .all(lastReportByReport()),
        ...db
          .query<
            {
              app: string;
              at: string;
              client_id: number | null;
              unknown_cost: number;
            },
            []
          >(
            `SELECT g.app, g.last_ended_at AS at, a.client_id,
               ${CALLS_OF_UNKNOWN_COST} AS unknown_cost
             FROM copy_calls g
             LEFT JOIN client_apps a ON a.app = g.app
             WHERE g.pending = 1
             ORDER BY g.app, g.id`,
          )
          .all(),
      ];
      for (const row of rows) {
        const reason =
          row.client_id === null
            ? "no_client"
            : clients.pricingAt(row.client_id, row.at) === null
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
          copies: (known?.copies ?? 0) + 1,
          reason,
        });
      }
      return [...waiting.values()];
    },
    waitingHundredths(clientId) {
      return waitingCosts
        .all(clientId, lastReportByReport())
        .reduce((sum, copy) => {
          const pricing = clients.pricingAt(clientId, copy.at);
          return pricing === null
            ? sum
            : sum + debitOf(copy.cost_micro_usd, pricing);
        }, 0);
    },
    unpushedDebits() {
      const byReport = lastReportByReport();
      return db
        .query<
          {
            report_id: number;
            pushed_state: string | null;
            debits: number;
            debited: number;
            refunds: number;
            given_back: number;
            waiting: number;
          },
          []
        >(
          // Each report's copy: its debit by report, and its calls' debits.
          `WITH copy_debits AS (
             SELECT m.report_id, m.id, m.hundredths FROM ledger_movements m
             WHERE m.report_id IS NOT NULL
             UNION ALL
             SELECT r.id, m.id, m.hundredths FROM consumption_reports r
             JOIN copy_calls g ON g.app = r.app AND g.copy_ref = r.copy_ref
             JOIN ledger_movements m ON m.copy_calls_id = g.id)
           SELECT r.id AS report_id, r.pushed_state,
             COUNT(d.id) AS debits,
             COALESCE(SUM(-d.hundredths), 0) AS debited,
             COUNT(f.id) AS refunds,
             COALESCE(SUM(f.hundredths), 0) AS given_back,
             EXISTS (SELECT 1 FROM copy_calls w
                     WHERE w.app = r.app AND w.copy_ref = r.copy_ref
                       AND w.pending = 1) AS waiting
           FROM consumption_reports r
           LEFT JOIN copy_debits d ON d.report_id = r.id
           LEFT JOIN ledger_movements f ON f.refunded_movement_id = d.id
           GROUP BY r.id ORDER BY r.id`,
        )
        .all()
        .filter((row) =>
          row.report_id <= byReport ? row.debits > 0 : row.waiting === 0,
        )
        .map((row) => ({
          reportId: row.report_id,
          ...copyDebitOf({
            debits: row.debits,
            debitedHundredths: row.debited,
            refunds: row.refunds,
            givenBackHundredths: row.given_back,
          }),
          pushedState: row.pushed_state,
        }))
        .filter(
          (row) =>
            row.pushedState !== debitState(row.debitedHundredths, row.refunded),
        )
        .map(({ reportId, debitedHundredths, refunded }) => ({
          reportId,
          debitedHundredths,
          refunded,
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
      const lines = new Map<string, StatementLine>();
      for (const row of db
        .query<
          {
            movement_id: number;
            at: string;
            hundredths: number;
            micro_eur_per_usd: number;
            cost_multiple_thousandths: number;
            credit_price_micro_eur: number;
            app: string;
            copy_ref: string;
            attempt_ref: string | null;
            finished_at: string | null;
            cost_micro_usd: number;
            calls: number;
            calls_with_unknown_cost: number;
            refunded: number;
          },
          [number, string]
        >(
          `SELECT m.id AS movement_id, m.at, m.hundredths, m.micro_eur_per_usd,
             m.cost_multiple_thousandths, m.credit_price_micro_eur,
             COALESCE(r.app, g.app) AS app,
             COALESCE(r.copy_ref, g.copy_ref) AS copy_ref,
             COALESCE(r.attempt_ref, c.attempt_ref) AS attempt_ref,
             COALESCE(r.finished_at, c.finished_at) AS finished_at,
             COALESCE(r.cost_micro_usd, g.cost_micro_usd) AS cost_micro_usd,
             COALESCE(r.calls, g.calls) AS calls,
             COALESCE(r.calls_with_unknown_cost, g.calls_with_unknown_cost)
               AS calls_with_unknown_cost,
             EXISTS (SELECT 1 FROM ledger_movements f
                     WHERE f.refunded_movement_id = m.id) AS refunded
           FROM ledger_movements m
           LEFT JOIN consumption_reports r ON r.id = m.report_id
           LEFT JOIN copy_calls g ON g.id = m.copy_calls_id
           LEFT JOIN consumption_reports c
             ON c.app = g.app AND c.copy_ref = g.copy_ref
           WHERE m.client_id = ? AND m.kind = 'debit'
             AND substr(m.at, 1, 7) = ?
           ORDER BY m.at, m.id`,
        )
        .all(clientId, month)) {
        const internal = row.copy_ref === INTERNAL_USAGE_REF;
        // A copy's debits of the month on one line, those given back on
        // another; each sync's internal calls on their own.
        const key = internal
          ? `movement ${row.movement_id}`
          : `${row.app}\n${row.copy_ref}\n${row.refunded}`;
        const debited = -row.hundredths;
        const known = lines.get(key);
        lines.set(key, {
          kind: internal ? "internal" : "copy",
          movementId: row.movement_id,
          at: row.at,
          app: row.app,
          copyRef: row.copy_ref,
          attemptRef: row.attempt_ref,
          finishedAt: row.finished_at,
          costMicroUsd: (known?.costMicroUsd ?? 0) + row.cost_micro_usd,
          calls: (known?.calls ?? 0) + row.calls,
          callsWithUnknownCost:
            (known?.callsWithUnknownCost ?? 0) + row.calls_with_unknown_cost,
          microEurPerUsd: row.micro_eur_per_usd,
          costMicroEur:
            (known?.costMicroEur ?? 0) +
            eurosOfUsd(row.cost_micro_usd, row.micro_eur_per_usd),
          costMultipleThousandths: row.cost_multiple_thousandths,
          creditPriceMicroEur: row.credit_price_micro_eur,
          debitedHundredths: (known?.debitedHundredths ?? 0) + debited,
          valueMicroEur:
            (known?.valueMicroEur ?? 0) +
            eurosOfCredits(debited, row.credit_price_micro_eur),
          refunded: row.refunded === 1,
        });
      }
      return [...lines.values()];
    },
    monthTotals(month) {
      const totals = new Map<number, ClientMonthTotal>();
      for (const row of db
        .query<
          {
            client_id: number;
            hundredths: number;
            credit_price_micro_eur: number;
          },
          [string]
        >(
          `SELECT client_id, hundredths, credit_price_micro_eur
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
          ...known,
          debitedHundredths: known.debitedHundredths - row.hundredths,
          valueMicroEur:
            known.valueMicroEur -
            eurosOfCredits(row.hundredths, row.credit_price_micro_eur),
        });
      }
      // The copies with a debit of the month not given back.
      for (const row of db
        .query<{ client_id: number; copies: number }, [string, string]>(
          `SELECT m.client_id,
             COUNT(DISTINCT COALESCE(r.app, g.app) || char(10)
               || COALESCE(r.copy_ref, g.copy_ref)) AS copies
           FROM ledger_movements m
           LEFT JOIN consumption_reports r ON r.id = m.report_id
           LEFT JOIN copy_calls g ON g.id = m.copy_calls_id
           WHERE m.kind = 'debit' AND substr(m.at, 1, 7) = ?
             AND COALESCE(r.copy_ref, g.copy_ref) <> ?
             AND NOT EXISTS (SELECT 1 FROM ledger_movements f
                             WHERE f.refunded_movement_id = m.id)
           GROUP BY m.client_id`,
        )
        .all(month, INTERNAL_USAGE_REF)) {
        const known = totals.get(row.client_id);
        if (known !== undefined) {
          totals.set(row.client_id, { ...known, copies: row.copies });
        }
      }
      return [...totals.values()];
    },
  };
}
