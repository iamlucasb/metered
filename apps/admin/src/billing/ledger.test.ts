import type { Database } from "bun:sqlite";
import type {
  ConsumptionReportRecord,
  CopyCalls,
} from "@iamlucasb/metered-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, openAdminDatabase } from "../admin-database";
import { type AuditLog, createAuditLog } from "../audit-log";
import { BILLING_MIGRATIONS } from "./billing-schema";
import { type Clients, createClients } from "./clients";
import { BALANCE_SQL, createLedger, type Ledger } from "./ledger";

const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2030, 0, 1, 9, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

let db: Database;
let auditLog: AuditLog;
let clients: Clients;
let ledger: Ledger;
let now: number;
let nextReport: number;

beforeEach(() => {
  db = openAdminDatabase(":memory:");
  now = START;
  nextReport = 1;
  auditLog = createAuditLog(db, () => now);
  clients = createClients({ db, auditLog, now: () => now });
  ledger = createLedger({
    db,
    auditLog,
    clients,
    maxMovementHundredths: 100_000,
    now: () => now,
  });
  clients.create({
    name: "Atelier Exemple",
    billingEmail: "billing@client.example",
    notes: "",
    lowBalanceThresholdHundredths: 1_000,
    blockingThresholdHundredths: 0,
    active: true,
  });
  // Fictitious: 0.80 EUR per USD, × 2.5, 0.50 EUR a credit.
  clients.setExchangeRate(800_000);
  clients.setPrice(1, {
    costMultipleThousandths: 2_500,
    creditPriceMicroEur: 500_000,
  });
  clients.attachApp(1, "sample-app-prod");
});

afterEach(() => db.close());

function report(
  fields: Partial<ConsumptionReportRecord> = {},
): ConsumptionReportRecord {
  const id = fields.id ?? nextReport;
  nextReport = id + 1;
  return {
    id,
    app: "sample-app-prod",
    copyRef: `copy-ref-0000000000${String(id).padStart(4, "0")}`,
    attemptRef: "attempt-ref-000000002",
    finishedAt: iso(now),
    reportedAt: iso(now),
    costMicroUsd: 1_250_000,
    calls: 3,
    callsWithUnknownCost: 0,
    ...fields,
  };
}

const COPY_A = "copy-ref-0000000000000a";
const COPY_B = "copy-ref-0000000000000b";

function copyCalls(fields: Partial<CopyCalls> = {}): CopyCalls {
  return {
    app: "sample-app-prod",
    copyRef: COPY_A,
    completedCalls: 2,
    costMicroUsd: 1_250_000,
    completedCallsWithUnknownCost: 0,
    failedCalls: 0,
    lastEndedAt: iso(now),
    ...fields,
  };
}

/** A sync's read of the calls ended through `through`, after the last one. */
function pull(through: number, copies: CopyCalls[]) {
  return ledger.recordEndedCalls({
    after: ledger.callCursor() ?? 0,
    throughUsageId: through,
    copies,
  });
}

function grant(credits: number, number = "INV-2030-0001") {
  return ledger.recordInvoice(1, {
    number,
    issuedOn: "2030-01-01",
    amountCents: credits * 50,
    creditsHundredths: credits * 100,
  });
}

describe("balance", () => {
  it("is the sum of the movements, never a stored counter", () => {
    expect(ledger.balance(1)).toBe(0);
    grant(100);
    ledger.adjust(1, {
      hundredths: -250,
      note: "Duplicate test copy",
      idempotencyKey: "form-0001",
    });
    expect(ledger.balance(1)).toBe(9_750);
    expect(
      ledger.movements(1).map((m) => [m.kind, m.hundredths, m.balanceAfter]),
    ).toEqual([
      ["adjustment", -250, 9_750],
      ["grant", 10_000, 10_000],
    ]);
    expect(
      ledger.movements(1, { before: 2 }).map((m) => m.balanceAfter),
    ).toEqual([10_000]);
  });

  it("gives the balance at the end of each day with movements, and the credits consumed that day", () => {
    grant(100);
    ledger.recordReports([
      report({ reportedAt: iso(START + DAY) }),
      report({ reportedAt: iso(START + DAY + 60_000) }),
    ]);
    now = START + 2 * DAY;
    ledger.debitPendingReports();
    const debit = ledger.movements(1).find((m) => m.kind === "debit");
    ledger.refund(1, debit?.id ?? 0, "The copy was processed twice");
    ledger.adjust(1, {
      hundredths: -100,
      note: "Correction",
      idempotencyKey: "form-0002",
    });
    expect(ledger.dailyBalances(1)).toEqual([
      { day: "2030-01-01", balanceHundredths: 10_000, consumedHundredths: 0 },
      {
        day: "2030-01-02",
        balanceHundredths: 9_000,
        consumedHundredths: 1_000,
      },
      { day: "2030-01-03", balanceHundredths: 9_400, consumedHundredths: -500 },
    ]);
    expect(ledger.dailyBalances(2)).toEqual([]);
  });

  // Every page reads each client's balance for the sidebar, and each debit
  // adds a movement: the sum must come from an index alone.
  it("is summed from an index, without reading the movements", () => {
    const plan = db
      .query<{ detail: string }, [number]>(`EXPLAIN QUERY PLAN ${BALANCE_SQL}`)
      .all(1)
      .map((row) => row.detail);
    expect(plan).toEqual([
      expect.stringMatching(/^SEARCH ledger_movements USING COVERING INDEX /),
    ]);
  });

  it("refuses any change or removal of a movement", () => {
    grant(100);
    expect(() => db.run("UPDATE ledger_movements SET hundredths = 1")).toThrow(
      "append-only",
    );
    expect(() => db.run("DELETE FROM ledger_movements")).toThrow("append-only");
  });
});

describe("invoices", () => {
  it("grants the invoice's credits once, under its number", () => {
    expect(grant(100)).toEqual({ kind: "recorded", invoiceId: 1 });
    expect(grant(100)).toEqual({ kind: "duplicate" });
    expect(ledger.balance(1)).toBe(10_000);
    expect(ledger.invoices(1)).toEqual([
      {
        id: 1,
        number: "INV-2030-0001",
        issuedOn: "2030-01-01",
        amountCents: 5_000,
        creditsHundredths: 10_000,
        paidOn: null,
        recordedAt: iso(START),
        cancelledCents: 0,
        cancelledCreditsHundredths: 0,
        dueCents: 5_000,
        creditNoteNumbers: [],
      },
    ]);
    expect(auditLog.entries()[0]).toMatchObject({
      actor: "operator",
      action: "invoice.recorded",
      details: { clientId: 1, invoiceId: 1, creditsHundredths: 10_000 },
    });
  });

  it("marks an invoice paid once, and keeps its other fields", () => {
    grant(100);
    expect(ledger.markInvoicePaid(1, "2030-01-20")).toBe("marked");
    expect(ledger.markInvoicePaid(1, "2030-01-21")).toBe("already_paid");
    expect(ledger.markInvoicePaid(9, "2030-01-21")).toBe("unknown");
    expect(ledger.invoices(1)[0]?.paidOn).toBe("2030-01-20");
    expect(() => db.run("UPDATE invoices SET amount_cents = 1")).toThrow(
      "marked paid",
    );
  });

  it("refuses an invoice for an unknown client", () => {
    expect(
      ledger.recordInvoice(9, {
        number: "INV-X",
        issuedOn: "2030-01-01",
        amountCents: 1,
        creditsHundredths: 1,
      }),
    ).toEqual({ kind: "unknown_client" });
  });
});

describe("ceiling per movement", () => {
  it("refuses an invoice, an adjustment or a credit note above the ceiling, either way", () => {
    expect(
      ledger.recordInvoice(1, {
        number: "INV-BIG",
        issuedOn: "2030-01-01",
        amountCents: 1,
        creditsHundredths: 100_001,
      }),
    ).toEqual({ kind: "over_limit" });
    expect(
      ledger.adjust(1, {
        hundredths: -100_001,
        note: "Typo",
        idempotencyKey: "form-big",
      }),
    ).toEqual({ kind: "over_limit" });
    expect(
      ledger.recordCreditNote(1, {
        number: "CN-BIG",
        issuedOn: "2030-01-01",
        amountCents: 1,
        creditsHundredths: 100_001,
        note: "Typo",
      }),
    ).toEqual({ kind: "over_limit" });
    expect(ledger.movements(1)).toEqual([]);
    expect(ledger.invoices(1)).toEqual([]);
    expect(grant(1_000)).toEqual({ kind: "recorded", invoiceId: 1 });
  });
});

describe("adjustments, refunds and credit notes", () => {
  it("records an adjustment once per idempotency key", () => {
    const adjustment = {
      hundredths: 500,
      note: "Goodwill gesture",
      idempotencyKey: "form-0002",
    };
    expect(ledger.adjust(1, adjustment)).toEqual({ kind: "recorded" });
    expect(ledger.adjust(1, adjustment)).toEqual({ kind: "replayed" });
    expect(ledger.balance(1)).toBe(500);
    expect(ledger.movements(1)[0]?.note).toBe("Goodwill gesture");
  });

  it("needs a note for an adjustment", () => {
    expect(() =>
      ledger.adjust(1, { hundredths: 1, note: " ", idempotencyKey: "k" }),
    ).toThrow("note");
  });

  it("gives a copy's debit back once, exactly, with its note", () => {
    grant(100);
    ledger.recordReports([report()]);
    ledger.debitPendingReports();
    const debit = ledger.movements(1).find((m) => m.kind === "debit");
    expect(debit?.hundredths).toBe(-500);
    expect(
      ledger.refund(1, debit?.id ?? 0, "The copy was processed twice"),
    ).toEqual({ kind: "recorded" });
    expect(ledger.refund(1, debit?.id ?? 0, "Again")).toEqual({
      kind: "already_refunded",
    });
    expect(ledger.balance(1)).toBe(10_000);
    const grantId = ledger.movements(1).find((m) => m.kind === "grant")?.id;
    expect(ledger.refund(1, grantId ?? 0, "Not a copy")).toEqual({
      kind: "not_a_debit",
    });
    const [refund] = ledger.movements(1);
    expect(refund).toMatchObject({
      kind: "refund",
      hundredths: 500,
      copyRef: debit?.copyRef,
      note: "The copy was processed twice",
    });
  });

  it("takes credits out against a credit note, once per number", () => {
    grant(100);
    const note = {
      number: "CN-2030-0001",
      issuedOn: "2030-02-01",
      amountCents: 1_000,
      creditsHundredths: 2_000,
      note: "Unused credits paid back at the end of the contract",
    };
    expect(ledger.recordCreditNote(1, note)).toEqual({ kind: "recorded" });
    expect(ledger.recordCreditNote(1, note)).toEqual({ kind: "duplicate" });
    expect(ledger.balance(1)).toBe(8_000);
    expect(ledger.creditNotes(1)).toMatchObject([
      { number: "CN-2030-0001", creditsHundredths: 2_000 },
    ]);
  });
});

describe("invoices cancelled by a credit note", () => {
  const cancelling = (fields: {
    number: string;
    amountCents: number;
    creditsHundredths: number;
    invoiceId?: number;
  }) =>
    ledger.recordCreditNote(1, {
      issuedOn: "2030-01-05",
      note: "Invoice recorded by mistake",
      invoiceId: 1,
      ...fields,
    });

  it("cancels an invoice in full: no longer due, its credits taken back through the ledger", () => {
    grant(100);
    expect(
      cancelling({
        number: "CN-2030-0001",
        amountCents: 5_000,
        creditsHundredths: 10_000,
      }),
    ).toEqual({ kind: "recorded" });
    expect(ledger.balance(1)).toBe(0);
    expect(ledger.invoices(1)[0]).toMatchObject({
      number: "INV-2030-0001",
      paidOn: null,
      cancelledCents: 5_000,
      dueCents: 0,
      creditNoteNumbers: ["CN-2030-0001"],
    });
    expect(ledger.unpaidInvoices()).toEqual([]);
    expect(ledger.movements(1).map((m) => [m.kind, m.hundredths])).toEqual([
      ["credit_note", -10_000],
      ["grant", 10_000],
    ]);
    expect(ledger.creditNotes(1)[0]).toMatchObject({
      invoiceNumber: "INV-2030-0001",
    });
    expect(
      auditLog
        .entries()
        .map(({ action, details: { invoiceId } }) => [action, invoiceId])
        .filter(([, invoiceId]) => invoiceId !== undefined),
    ).toEqual([
      ["invoice.cancelled", 1],
      ["credit_note.recorded", 1],
      ["invoice.recorded", 1],
    ]);
  });

  it("cancels part of an invoice: what is left stays due", () => {
    grant(100);
    cancelling({
      number: "CN-2030-0001",
      amountCents: 2_000,
      creditsHundredths: 4_000,
    });
    expect(ledger.balance(1)).toBe(6_000);
    expect(ledger.unpaidInvoices()).toMatchObject([
      { number: "INV-2030-0001", cancelledCents: 2_000, dueCents: 3_000 },
    ]);
    expect(
      auditLog.entries().some((e) => e.action === "invoice.cancelled"),
    ).toBe(false);
  });

  it("refuses a credit note beyond what is left of the invoice, or for another client's invoice", () => {
    grant(100);
    cancelling({
      number: "CN-2030-0001",
      amountCents: 4_000,
      creditsHundredths: 1_000,
    });
    expect(
      cancelling({
        number: "CN-2030-0002",
        amountCents: 1_001,
        creditsHundredths: 1_000,
      }),
    ).toEqual({ kind: "over_invoice" });
    expect(
      cancelling({
        number: "CN-2030-0003",
        amountCents: 1_000,
        creditsHundredths: 9_001,
      }),
    ).toEqual({ kind: "over_invoice" });
    expect(
      cancelling({
        number: "CN-2030-0004",
        amountCents: 1,
        creditsHundredths: 1,
        invoiceId: 9,
      }),
    ).toEqual({ kind: "unknown_invoice" });
    expect(ledger.balance(1)).toBe(9_000);
  });
});

describe("debits of consumption reports", () => {
  it("debits each reported copy once, at the pricing in force when it was reported", () => {
    grant(100);
    ledger.recordReports([report({ reportedAt: iso(START + DAY) })]);
    now = START + 2 * DAY;
    clients.setExchangeRate(1_000_000);
    ledger.recordReports([report({ id: 1 })]);
    expect(ledger.debitPendingReports()).toEqual({ debited: 1 });
    expect(ledger.debitPendingReports()).toEqual({ debited: 0 });
    // 1.25 USD × 0.80 × 2.5 ÷ 0.50 = 5 credits, the rate of the report's day.
    expect(ledger.balance(1)).toBe(10_000 - 500);
    expect(auditLog.entries()[0]).toMatchObject({
      actor: "system",
      action: "ledger.debited",
      details: { clientId: 1, app: "sample-app-prod", hundredths: -500 },
    });
  });

  it("keeps the reports of an app without a client, or without a price in force, until they can be debited", () => {
    ledger.recordReports([
      report({ app: "other-app" }),
      report({ reportedAt: iso(START - DAY) }),
    ]);
    expect(ledger.debitPendingReports()).toEqual({ debited: 0 });
    expect(ledger.waitingDebits()).toEqual([
      { app: "other-app", clientId: null, copies: 1, reason: "no_client" },
      {
        app: "sample-app-prod",
        clientId: 1,
        copies: 1,
        reason: "no_pricing",
      },
    ]);
    clients.attachApp(1, "other-app");
    expect(ledger.debitPendingReports()).toEqual({ debited: 1 });
  });

  it("holds a report with calls of unknown cost until the operator accepts its known cost", () => {
    ledger.recordReports([
      report({ calls: 3, callsWithUnknownCost: 1 }),
      report({ calls: 2, callsWithUnknownCost: 2, costMicroUsd: 0 }),
      report(),
    ]);
    expect(ledger.debitPendingReports()).toEqual({ debited: 1 });
    expect(ledger.waitingDebits()).toEqual([
      {
        app: "sample-app-prod",
        clientId: 1,
        copies: 2,
        reason: "unknown_cost",
      },
    ]);
    expect(ledger.acceptKnownCost(1)).toBe(2);
    expect(auditLog.entries()[0]).toMatchObject({
      actor: "operator",
      action: "ledger.known_cost_accepted",
      details: { clientId: 1, copies: 2 },
    });
    expect(ledger.debitPendingReports()).toEqual({ debited: 2 });
    expect(ledger.waitingDebits()).toEqual([]);
    expect(ledger.balance(1)).toBe(-1_000);
    expect(ledger.acceptKnownCost(1)).toBe(0);
  });

  it("keeps a report that disagrees with one it holds as a conflict, never debited", () => {
    grant(100);
    expect(ledger.recordReports([report({ id: 1 })])).toEqual({
      recorded: 1,
      conflicts: 0,
    });
    // The same report again, its time read again: nothing new.
    expect(
      ledger.recordReports([report({ id: 1, reportedAt: iso(now + 1) })]),
    ).toEqual({ recorded: 0, conflicts: 0 });
    // Its id given to another copy, as by a gateway restored from a backup.
    const reused = report({
      id: 1,
      copyRef: "copy-ref-restored-000001",
      costMicroUsd: 99,
    });
    // A copy it holds, under another id with another attempt.
    const reattempted = report({
      id: 7,
      copyRef: "copy-ref-00000000000001",
      attemptRef: "attempt-ref-000000009",
    });
    expect(ledger.recordReports([reused, reattempted])).toEqual({
      recorded: 0,
      conflicts: 2,
    });
    expect(ledger.recordReports([reused])).toEqual({
      recorded: 0,
      conflicts: 0,
    });
    expect(ledger.reportConflicts()).toEqual([
      {
        reportId: 1,
        app: "sample-app-prod",
        copyRef: "copy-ref-restored-000001",
        detectedAt: iso(now),
      },
      {
        reportId: 7,
        app: "sample-app-prod",
        copyRef: "copy-ref-00000000000001",
        detectedAt: iso(now),
      },
    ]);
    expect(ledger.debitPendingReports()).toEqual({ debited: 1 });
    expect(ledger.balance(1)).toBe(10_000 - 500);
  });

  it("moves the report cursor to the last report it holds", () => {
    expect(ledger.reportCursor()).toBe(0);
    ledger.recordReports([report(), report()]);
    expect(ledger.reportCursor()).toBe(2);
  });

  it("hands the debits not sent to the gateway yet, then again after a refund", () => {
    ledger.recordReports([report(), report()]);
    ledger.debitPendingReports();
    const debits = ledger.unpushedDebits();
    expect(debits).toEqual([
      { reportId: 1, debitedHundredths: 500, refunded: false },
      { reportId: 2, debitedHundredths: 500, refunded: false },
    ]);
    ledger.markDebitsPushed(debits);
    expect(ledger.unpushedDebits()).toEqual([]);
    const debit = ledger.movements(1).find((m) => m.kind === "debit");
    ledger.refund(1, debit?.id ?? 0, "Wrong copy");
    expect(ledger.unpushedDebits()).toEqual([
      {
        reportId: debit?.reportId ?? 0,
        debitedHundredths: 500,
        refunded: true,
      },
    ]);
  });

  it("gives every app the balance of its client", () => {
    grant(100);
    clients.attachApp(1, "sample-app-preprod");
    expect(ledger.appBalances()).toEqual([
      {
        app: "sample-app-preprod",
        balanceHundredths: 10_000,
        lowBalanceThresholdHundredths: 1_000,
      },
      {
        app: "sample-app-prod",
        balanceHundredths: 10_000,
        lowBalanceThresholdHundredths: 1_000,
      },
    ]);
  });
});

describe("debits of the calls (ADR 0039)", () => {
  it("starts at the gateway's last usage record: its earlier calls never debited, the reports held then debited once by report, the later ones never", () => {
    grant(100);
    ledger.recordReports([report()]);
    expect(ledger.callCursor()).toBeNull();
    ledger.startDebitingCalls(100);
    expect(ledger.callCursor()).toBe(100);
    expect(auditLog.entries()[0]).toMatchObject({
      actor: "system",
      action: "ledger.calls_debited_from",
      details: { throughUsageId: 100, lastReportId: 1 },
    });
    // Once only.
    ledger.startDebitingCalls(200);
    expect(ledger.callCursor()).toBe(100);
    ledger.recordReports([report()]);
    expect(ledger.debitPendingReports()).toEqual({ debited: 1 });
    expect(ledger.debitPendingReports()).toEqual({ debited: 0 });
    expect(ledger.waitingDebits()).toEqual([]);
    expect(ledger.balance(1)).toBe(10_000 - 500);
  });

  it("debits each copy's calls ended since the last sync once, whatever the attempt, and an app's internal calls as one debit, each rounded once", () => {
    grant(100);
    ledger.startDebitingCalls(100);
    // 1.25 USD × 0.80 × 2.5 ÷ 0.50 = 5 credits; 0.0251 USD: 0.1004 → 0.10.
    expect(
      pull(200, [
        copyCalls(),
        copyCalls({ copyRef: "internal", costMicroUsd: 25_100 }),
      ]),
    ).toEqual({ recorded: 2 });
    expect(ledger.debitPendingCalls()).toEqual({ debited: 2 });
    expect(ledger.debitPendingCalls()).toEqual({ debited: 0 });
    expect(ledger.balance(1)).toBe(10_000 - 500 - 10);
    expect(auditLog.entries()[0]).toMatchObject({
      actor: "system",
      action: "ledger.debited",
      details: {
        clientId: 1,
        app: "sample-app-prod",
        copyRef: "internal",
        throughUsageId: 200,
        hundredths: -10,
      },
    });
    // The same read again, or one that does not follow the last: nothing.
    expect(
      ledger.recordEndedCalls({
        after: 100,
        throughUsageId: 200,
        copies: [copyCalls()],
      }),
    ).toEqual({ recorded: 0 });
    expect(
      ledger.recordEndedCalls({
        after: 150,
        throughUsageId: 300,
        copies: [copyCalls()],
      }),
    ).toEqual({ recorded: 0 });
    expect(ledger.debitPendingCalls()).toEqual({ debited: 0 });
    // The copy's later calls, at the next sync: a debit of their own.
    pull(300, [copyCalls({ costMicroUsd: 250_000 })]);
    expect(ledger.debitPendingCalls()).toEqual({ debited: 1 });
    expect(ledger.balance(1)).toBe(10_000 - 500 - 10 - 100);
    expect(ledger.callCursor()).toBe(300);
  });

  it("never debits failed calls: a copy whose calls all failed has no debit and waits for none", () => {
    ledger.startDebitingCalls(100);
    pull(200, [
      copyCalls({ completedCalls: 0, costMicroUsd: 0, failedCalls: 3 }),
    ]);
    expect(ledger.debitPendingCalls()).toEqual({ debited: 0 });
    expect(ledger.waitingDebits()).toEqual([]);
    expect(ledger.movements(1)).toEqual([]);
  });

  it("keeps the calls of an app without a client, without a price at their time, or of unknown cost, until they can be debited", () => {
    ledger.startDebitingCalls(100);
    pull(200, [
      copyCalls({ app: "other-app" }),
      copyCalls({ lastEndedAt: iso(START - DAY) }),
      copyCalls({ copyRef: COPY_B, completedCallsWithUnknownCost: 1 }),
    ]);
    expect(ledger.debitPendingCalls()).toEqual({ debited: 0 });
    expect(ledger.waitingDebits()).toEqual([
      { app: "other-app", clientId: null, copies: 1, reason: "no_client" },
      { app: "sample-app-prod", clientId: 1, copies: 1, reason: "no_pricing" },
      {
        app: "sample-app-prod",
        clientId: 1,
        copies: 1,
        reason: "unknown_cost",
      },
    ]);
    clients.attachApp(1, "other-app");
    expect(ledger.acceptKnownCost(1)).toBe(1);
    expect(ledger.debitPendingCalls()).toEqual({ debited: 2 });
    expect(ledger.waitingDebits()).toEqual([
      { app: "sample-app-prod", clientId: 1, copies: 1, reason: "no_pricing" },
    ]);
  });

  it("tells the known cost of a client's waiting calls, rounded as their debit will be, and nothing once they are debited", () => {
    grant(100);
    expect(ledger.waitingHundredths(1)).toBe(0);
    ledger.startDebitingCalls(100);
    // 0.0251 USD: 0.1004 credit → 0.10, twice; nothing without a client or
    // a price at their time, which no debit can price.
    pull(200, [
      copyCalls({ costMicroUsd: 25_100, completedCallsWithUnknownCost: 1 }),
      copyCalls({
        copyRef: COPY_B,
        costMicroUsd: 25_100,
        completedCallsWithUnknownCost: 2,
      }),
      copyCalls({ app: "other-app", completedCallsWithUnknownCost: 1 }),
      copyCalls({ copyRef: "internal", lastEndedAt: iso(START - DAY) }),
    ]);
    ledger.debitPendingCalls();
    expect(ledger.waitingHundredths(1)).toBe(20);
    expect(ledger.balance(1)).toBe(10_000);
    ledger.acceptKnownCost(1);
    expect(ledger.waitingHundredths(1)).toBe(20);
    ledger.debitPendingCalls();
    expect(ledger.waitingHundredths(1)).toBe(0);
    expect(ledger.balance(1)).toBe(10_000 - 20);
  });

  it("tells the known cost of the copies reported before the start and still waiting, never of a later report, whose calls are debited", () => {
    grant(100);
    // Two copies at 0.0251 USD: 0.1004 credit → 0.10 each; one known in
    // full; one without a client, one without a price when reported.
    ledger.recordReports([
      report({ costMicroUsd: 25_100, callsWithUnknownCost: 1 }),
      report({ costMicroUsd: 25_100, callsWithUnknownCost: 1 }),
      report(),
      report({ app: "other-app", callsWithUnknownCost: 1 }),
      report({ reportedAt: iso(START - DAY), callsWithUnknownCost: 1 }),
    ]);
    ledger.startDebitingCalls(100);
    ledger.recordReports([report({ callsWithUnknownCost: 1 })]);
    ledger.debitPendingReports();
    expect(ledger.balance(1)).toBe(10_000 - 500);
    expect(ledger.waitingHundredths(1)).toBe(20);
    // A new price leaves what waits at the price of its report's time.
    now = START + DAY;
    clients.setPrice(1, {
      costMultipleThousandths: 5_000,
      creditPriceMicroEur: 500_000,
    });
    expect(ledger.waitingHundredths(1)).toBe(20);
    ledger.acceptKnownCost(1);
    expect(ledger.waitingHundredths(1)).toBe(20);
    ledger.debitPendingReports();
    expect(ledger.waitingHundredths(1)).toBe(0);
    expect(ledger.balance(1)).toBe(10_000 - 500 - 20);
    // Given back, a debit does not wait again.
    ledger.refund(1, ledger.movements(1)[0]?.id ?? 0, "Not the client's");
    expect(ledger.waitingHundredths(1)).toBe(0);
  });

  it("names, for each client, the last usage record its balance has debited: the cutover's, then the last read with calls of its apps", () => {
    expect(ledger.debitedThroughUsageId(1)).toBeNull();
    ledger.startDebitingCalls(100);
    expect(ledger.debitedThroughUsageId(1)).toBe(100);
    pull(200, [
      copyCalls({ completedCalls: 0, costMicroUsd: 0, failedCalls: 1 }),
    ]);
    pull(300, [copyCalls({ app: "other-app" })]);
    expect(ledger.debitedThroughUsageId(1)).toBe(200);
  });

  it("hands each reported copy's debits so far to the gateway, again as they grow or are given back, once none of its calls waits", () => {
    grant(100);
    ledger.recordReports([report({ copyRef: COPY_A })]);
    ledger.startDebitingCalls(100);
    // Reported before the cutover: debited by report.
    ledger.debitPendingReports();
    ledger.recordReports([
      report({ copyRef: COPY_B }),
      report({ copyRef: "copy-ref-00000000000000c" }),
    ]);
    pull(200, [
      copyCalls({ copyRef: COPY_B }),
      copyCalls({
        copyRef: "copy-ref-00000000000000c",
        completedCallsWithUnknownCost: 1,
      }),
    ]);
    ledger.debitPendingCalls();
    const debits = ledger.unpushedDebits();
    expect(debits).toEqual([
      { reportId: 1, debitedHundredths: 500, refunded: false },
      { reportId: 2, debitedHundredths: 500, refunded: false },
    ]);
    ledger.markDebitsPushed(debits);
    expect(ledger.unpushedDebits()).toEqual([]);
    // Copy A redone after the cutover, copy B's later calls: their sums.
    pull(300, [
      copyCalls({ copyRef: COPY_A, costMicroUsd: 250_000 }),
      copyCalls({ copyRef: COPY_B, costMicroUsd: 250_000 }),
    ]);
    ledger.debitPendingCalls();
    expect(ledger.unpushedDebits()).toEqual([
      { reportId: 1, debitedHundredths: 600, refunded: false },
      { reportId: 2, debitedHundredths: 600, refunded: false },
    ]);
    ledger.markDebitsPushed(ledger.unpushedDebits());
    // One of copy B's debits given back: the rest stays.
    const [lastDebit] = ledger.movements(1).filter((m) => m.kind === "debit");
    ledger.refund(1, lastDebit?.id ?? 0, "Processed twice");
    expect(ledger.unpushedDebits()).toEqual([
      { reportId: 2, debitedHundredths: 500, refunded: false },
    ]);
    // The waiting copy, once its known cost is accepted.
    ledger.acceptKnownCost(1);
    ledger.debitPendingCalls();
    expect(ledger.unpushedDebits()).toEqual([
      { reportId: 2, debitedHundredths: 500, refunded: false },
      { reportId: 3, debitedHundredths: 500, refunded: false },
    ]);
  });

  it("says a copy's debits all given back with their sum, as a refund by report did", () => {
    grant(100);
    ledger.startDebitingCalls(100);
    ledger.recordReports([report({ copyRef: COPY_A })]);
    pull(200, [copyCalls()]);
    ledger.debitPendingCalls();
    const [debit] = ledger.movements(1).filter((m) => m.kind === "debit");
    expect(debit).toMatchObject({
      app: "sample-app-prod",
      copyRef: COPY_A,
      attemptRef: null,
      costMicroUsd: 1_250_000,
    });
    ledger.refund(1, debit?.id ?? 0, "Wrong copy");
    expect(ledger.unpushedDebits()).toEqual([
      { reportId: 1, debitedHundredths: 500, refunded: true },
    ]);
    expect(ledger.debitOfCopy("sample-app-prod", COPY_A)).toEqual({
      clientId: 1,
      movementId: debit?.id,
      debitedHundredths: 500,
      refunded: true,
    });
  });

  it("opens a file written before it, once, its debits by report kept", () => {
    const old = openAdminDatabase(":memory:");
    migrate(old, "billing", BILLING_MIGRATIONS.slice(0, -1));
    old.run(`INSERT INTO clients (id, name, billing_email, notes, active,
      low_balance_threshold_hundredths, created_at)
      VALUES (1, 'Atelier Exemple', 'billing@client.example', '', 1, 0,
        '2030-01-01T09:00:00.000Z')`);
    old.run(`INSERT INTO client_apps VALUES (
      'sample-app-prod', 1, '2030-01-01T09:00:00.000Z')`);
    old.run(`INSERT INTO consumption_reports (id, app, copy_ref, attempt_ref,
      finished_at, reported_at, cost_micro_usd, calls,
      calls_with_unknown_cost) VALUES (1, 'sample-app-prod', '${COPY_A}',
      'attempt-ref-000000002', '2030-01-02T09:00:00.000Z',
      '2030-01-02T09:00:01.000Z', 1250000, 2, 0)`);
    old.run(`INSERT INTO ledger_movements (client_id, kind, hundredths, at,
      recorded_at, idempotency_key, report_id, micro_eur_per_usd,
      cost_multiple_thousandths, credit_price_micro_eur)
      VALUES (1, 'debit', -500, '2030-01-02T09:00:01.000Z',
        '2030-01-02T09:00:02.000Z', 'debit:sample-app-prod:${COPY_A}', 1,
        800000, 2500, 500000)`);
    const reopened = createLedger({
      db: old,
      auditLog: createAuditLog(old, () => now),
      clients: createClients({ db: old, auditLog, now: () => now }),
      now: () => now,
    });
    expect(migrate(old, "billing", BILLING_MIGRATIONS)).toBe(0);
    expect(reopened.callCursor()).toBeNull();
    expect(reopened.statement(1, "2030-01")).toMatchObject([
      {
        kind: "copy",
        copyRef: COPY_A,
        attemptRef: "attempt-ref-000000002",
        debitedHundredths: 500,
      },
    ]);
    expect(reopened.unpushedDebits()).toEqual([
      { reportId: 1, debitedHundredths: 500, refunded: false },
    ]);
    old.close();
  });
});

describe("statement", () => {
  it("lists a copy debited over several syncs as one line, its refunded debits apart, and each sync's internal calls as their own line", () => {
    grant(100);
    ledger.recordReports([report({ copyRef: COPY_A })]);
    ledger.startDebitingCalls(100);
    pull(200, [
      copyCalls({ copyRef: COPY_A, completedCalls: 1, costMicroUsd: 250_000 }),
      copyCalls({ copyRef: COPY_B }),
      copyCalls({ copyRef: "internal", costMicroUsd: 250_000 }),
    ]);
    pull(300, [
      copyCalls({ copyRef: COPY_A, completedCalls: 3, costMicroUsd: 500_000 }),
      copyCalls({ copyRef: "internal", costMicroUsd: 250_000 }),
    ]);
    ledger.debitPendingCalls();
    const debitOfB = ledger
      .movements(1)
      .find((m) => m.kind === "debit" && m.copyRef === COPY_B);
    ledger.refund(1, debitOfB?.id ?? 0, "Wrong copy");
    const lines = ledger.statement(1, "2030-01");
    expect(
      lines.map((line) => [
        line.kind,
        line.copyRef,
        line.attemptRef,
        line.calls,
        line.costMicroUsd,
        line.debitedHundredths,
        line.refunded,
      ]),
    ).toEqual([
      ["copy", COPY_A, "attempt-ref-000000002", 4, 750_000, 300, false],
      ["copy", COPY_B, null, 2, 1_250_000, 500, true],
      ["internal", "internal", null, 2, 250_000, 100, false],
      ["internal", "internal", null, 2, 250_000, 100, false],
    ]);
    expect(lines[0]).toMatchObject({
      costMicroEur: 600_000,
      valueMicroEur: 1_500_000,
      finishedAt: iso(START),
    });
    expect(ledger.monthTotals("2030-01")).toEqual([
      {
        clientId: 1,
        debitedHundredths: 500,
        valueMicroEur: 2_500_000,
        copies: 1,
      },
    ]);
    expect(ledger.debitOfCopy("sample-app-prod", COPY_A)).toMatchObject({
      debitedHundredths: 300,
      refunded: false,
    });
  });

  it("lists the month's debits per copy, with the cost in euros and the credits", () => {
    ledger.recordReports([report({ calls: 4, callsWithUnknownCost: 1 })]);
    ledger.acceptKnownCost(1);
    ledger.debitPendingReports();
    expect(ledger.statement(1, "2030-01")).toEqual([
      {
        kind: "copy",
        movementId: 1,
        at: iso(START),
        app: "sample-app-prod",
        copyRef: "copy-ref-00000000000001",
        attemptRef: "attempt-ref-000000002",
        finishedAt: iso(START),
        costMicroUsd: 1_250_000,
        calls: 4,
        callsWithUnknownCost: 1,
        microEurPerUsd: 800_000,
        costMicroEur: 1_000_000,
        costMultipleThousandths: 2_500,
        creditPriceMicroEur: 500_000,
        debitedHundredths: 500,
        valueMicroEur: 2_500_000,
        refunded: false,
      },
    ]);
    expect(ledger.statement(1, "2030-02")).toEqual([]);
  });

  it("totals each client's month: credits debited net of refunds, their value, their cost", () => {
    ledger.recordReports([report(), report()]);
    ledger.debitPendingReports();
    const debit = ledger.movements(1).find((m) => m.kind === "debit");
    ledger.refund(1, debit?.id ?? 0, "Wrong copy");
    expect(ledger.monthTotals("2030-01")).toEqual([
      {
        clientId: 1,
        debitedHundredths: 500,
        valueMicroEur: 2_500_000,
        copies: 1,
      },
    ]);
  });
});
