import type { Database } from "bun:sqlite";
import type { ConsumptionReportRecord } from "@iamlucasb/metered-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openAdminDatabase } from "../admin-database";
import { type AuditLog, createAuditLog } from "../audit-log";
import { type Clients, createClients } from "./clients";
import { createLedger, type Ledger } from "./ledger";

const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2030, 0, 1, 9, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

let db: Database;
let auditLog: AuditLog;
let clients: Clients;
let ledger: Ledger;
let alerts: { clientId: number; kind: string; balanceHundredths: number }[];
let now: number;
let nextReport: number;

beforeEach(() => {
  db = openAdminDatabase(":memory:");
  now = START;
  nextReport = 1;
  alerts = [];
  auditLog = createAuditLog(db, () => now);
  clients = createClients({ db, auditLog, now: () => now });
  ledger = createLedger({
    db,
    auditLog,
    clients,
    balanceAlerts: {
      enqueue: (clientId, kind, balanceHundredths) =>
        alerts.push({ clientId, kind, balanceHundredths }),
    },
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
    expect(ledger.waitingReports()).toEqual([
      { app: "other-app", clientId: null, reports: 1, reason: "no_client" },
      {
        app: "sample-app-prod",
        clientId: 1,
        reports: 1,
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
    expect(ledger.waitingReports()).toEqual([
      {
        app: "sample-app-prod",
        clientId: 1,
        reports: 2,
        reason: "unknown_cost",
      },
    ]);
    expect(ledger.acceptKnownCost(1)).toBe(2);
    expect(auditLog.entries()[0]).toMatchObject({
      actor: "operator",
      action: "ledger.known_cost_accepted",
      details: { clientId: 1, reports: 2 },
    });
    expect(ledger.debitPendingReports()).toEqual({ debited: 2 });
    expect(ledger.waitingReports()).toEqual([]);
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

describe("balance alerts", () => {
  it("raises one alert when the balance falls under the threshold, one at zero, once per crossing", () => {
    grant(16);
    const debitCopy = () => {
      ledger.recordReports([report()]);
      ledger.debitPendingReports();
    };
    debitCopy(); // 16 → 11 credits
    expect(alerts).toEqual([]);
    debitCopy(); // 11 → 6: under 10
    debitCopy(); // 6 → 1
    expect(alerts).toEqual([
      { clientId: 1, kind: "low_balance", balanceHundredths: 600 },
    ]);
    debitCopy(); // 1 → −4: zero crossed
    debitCopy(); // −4 → −9
    expect(alerts.map((a) => a.kind)).toEqual(["low_balance", "zero_balance"]);
    grant(100, "INV-2030-0002"); // back up to 91
    debitCopy();
    expect(alerts).toHaveLength(2);
    ledger.adjust(1, {
      hundredths: -9_000,
      note: "Test",
      idempotencyKey: "form-0003",
    }); // 86 → −4: straight through zero
    expect(alerts.map((a) => a.kind)).toEqual([
      "low_balance",
      "zero_balance",
      "zero_balance",
    ]);
  });
});

describe("statement", () => {
  it("lists the month's debits per copy, with the cost in euros and the credits", () => {
    ledger.recordReports([report({ calls: 4, callsWithUnknownCost: 1 })]);
    ledger.acceptKnownCost(1);
    ledger.debitPendingReports();
    expect(ledger.statement(1, "2030-01")).toEqual([
      {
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
