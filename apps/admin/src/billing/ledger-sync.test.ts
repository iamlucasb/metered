import type { Database } from "bun:sqlite";
import {
  type ConsumptionReportRecord,
  generateRequestSigningKeys,
  readRequestSigner,
} from "@iamlucasb/metered-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openAdminDatabase } from "../admin-database";
import { createAuditLog } from "../audit-log";
import {
  createGatewayClient,
  GatewayUnavailableError,
} from "../gateway-client";
import {
  createFakeGateway,
  type FakeEndedCall,
  type FakeGateway,
} from "../testing/fake-gateway";
import { createClientStates } from "./client-states";
import { type Clients, createClients } from "./clients";
import { createLedger, type Ledger } from "./ledger";
import { createLedgerSync, type LedgerSync } from "./ledger-sync";
import { createReminders, type Reminders } from "./reminders";

const NOW = Date.UTC(2030, 0, 15, 12, 0, 0);
let now: number;

let db: Database;
let gateway: FakeGateway;
let ledger: Ledger;
let sync: LedgerSync;
let reminders: Reminders;
let clients: Clients;

function report(id: number, app = "sample-app-prod"): ConsumptionReportRecord {
  return {
    id,
    app,
    copyRef: `copy-ref-00000000000000${String(id).padStart(2, "0")}`,
    attemptRef: "attempt-ref-000000002",
    finishedAt: "2030-01-15T11:00:00.000Z",
    reportedAt: "2030-01-15T11:00:01.000Z",
    costMicroUsd: 1_250_000,
    calls: 2,
    callsWithUnknownCost: 0,
  };
}

beforeEach(() => {
  now = NOW;
  db = openAdminDatabase(":memory:");
  const keys = generateRequestSigningKeys();
  gateway = createFakeGateway(keys.publicKey);
  const auditLog = createAuditLog(db, () => NOW - 3_600_000);
  nextCallId = 1;
  clients = createClients({
    db,
    auditLog,
    now: () => NOW - 3_600_000,
  });
  clients.create({
    name: "Atelier Exemple",
    billingEmail: "billing@client.example",
    notes: "",
    lowBalanceThresholdHundredths: 1_000,
    blockingThresholdHundredths: 0,
    active: true,
  });
  clients.setExchangeRate(800_000);
  clients.setPrice(1, {
    costMultipleThousandths: 2_500,
    creditPriceMicroEur: 500_000,
  });
  clients.attachApp(1, "sample-app-prod");
  ledger = createLedger({
    db,
    auditLog,
    clients,
    now: () => NOW,
  });
  ledger.recordInvoice(1, {
    number: "INV-2030-0001",
    issuedOn: "2030-01-01",
    amountCents: 5_000,
    creditsHundredths: 10_000,
  });
  const gatewayClient = createGatewayClient({
    baseUrl: "http://gateway.example:8081",
    signer: readRequestSigner(keys.privateKey),
    fetch: gateway.fetch,
  });
  reminders = createReminders({
    db,
    auditLog,
    clients,
    mailer: null,
    log: () => {},
    now: () => now,
  });
  sync = createLedgerSync({
    gateway: gatewayClient,
    ledger,
    reminders,
    clientStates: createClientStates({
      db,
      clients,
      ledger,
      gateway: gatewayClient,
      auditLog,
      now: () => now,
    }),
    now: () => now,
  });
});

afterEach(() => db.close());

const COPY_A = "copy-ref-0000000000000a";
const COPY_B = "copy-ref-0000000000000b";
let nextCallId: number;

/** A call that ended on the gateway, under the next usage record id. */
function endCall(
  fields: Partial<Omit<FakeEndedCall, "id">> = {},
): FakeEndedCall {
  const call: FakeEndedCall = {
    id: nextCallId,
    app: "sample-app-prod",
    copyRef: COPY_A,
    costMicroUsd: 1_250_000,
    endedAt: "2030-01-15T11:30:00.000Z",
    ...fields,
  };
  nextCallId += 1;
  gateway.calls.push(call);
  return call;
}

/** The debits of the ledger, oldest first: copy ref and credits. */
function debits() {
  return ledger
    .movements(1)
    .filter((m) => m.kind === "debit")
    .reverse()
    .map((m) => [m.copyRef, -m.hundredths]);
}

describe("ledger sync", () => {
  it("starts debiting calls at its first run: the reports held then debited by report, the calls before never", async () => {
    gateway.reportPageSize = 2;
    gateway.reports.push(
      report(1),
      report(2),
      report(3),
      report(4, "other-app"),
    );
    endCall();
    expect(await sync.run()).toEqual({
      pulled: 4,
      pulledCopies: 0,
      debited: 3,
      pushedDebits: 3,
      refusedDebits: 0,
      conflicts: 0,
      staleBalances: false,
      clientStates: { sent: 1, confirmed: 1, refused: 0 },
      balanceAlerts: 0,
    });
    expect(ledger.callCursor()).toBe(1);
    expect(ledger.balance(1)).toBe(10_000 - 3 * 500);
    // The client's state, sent after its debits: one version for them all,
    // the gateway's live balance counting the calls after the cutover.
    expect(gateway.clientStates).toEqual([
      expect.objectContaining({
        clientId: 1,
        version: 1,
        balanceHundredths: 8_500,
        debitedThroughUsageId: 1,
      }),
    ]);
    expect(gateway.debits).toEqual([
      [
        { reportId: 1, debitedHundredths: 500, refunded: false },
        { reportId: 2, debitedHundredths: 500, refunded: false },
        { reportId: 3, debitedHundredths: 500, refunded: false },
      ],
    ]);
    expect(gateway.balances).toEqual({
      asOf: "2030-01-15T12:00:00.000Z",
      balances: [
        {
          app: "sample-app-prod",
          balanceHundredths: 8_500,
          lowBalanceThresholdHundredths: 1_000,
        },
      ],
    });
    // A report after the start debits nothing: its copy's calls do.
    gateway.reports.push(report(5));
    expect(await sync.run()).toMatchObject({ pulled: 1, debited: 0 });
    expect(ledger.balance(1)).toBe(8_500);
  });

  it("sends only what changed on the next run, and the balances every time", async () => {
    await sync.run();
    endCall();
    await sync.run();
    gateway.balances = null;
    expect(await sync.run()).toEqual({
      pulled: 0,
      pulledCopies: 0,
      debited: 0,
      pushedDebits: 0,
      refusedDebits: 0,
      conflicts: 0,
      staleBalances: false,
      clientStates: { sent: 0, confirmed: 0, refused: 0 },
      balanceAlerts: 0,
    });
    expect(gateway.balances).not.toBeNull();
  });

  describe("internal calls", () => {
    it("debits an app's internal calls at the next sync in one movement, rounded once, and the state sent holds the debit and names the last call read", async () => {
      clients.attachApp(1, "sample-app-preprod");
      await sync.run();
      // 0.10 USD at 4 credits a dollar: 0.40 credit; twice, 0.80; 0.0005
      // USD: 0.002 credit, nothing alone, but rounded with the others.
      endCall({ copyRef: "internal", costMicroUsd: 100_000 });
      endCall({ copyRef: "internal", costMicroUsd: 100_000 });
      endCall({ copyRef: "internal", costMicroUsd: 1_250 });
      const last = endCall({
        app: "sample-app-preprod",
        copyRef: "internal",
        costMicroUsd: 250_000,
      });
      expect(await sync.run()).toMatchObject({ pulledCopies: 2, debited: 2 });
      expect(debits()).toEqual([
        ["internal", 100],
        ["internal", 81],
      ]);
      // The live balance before the state: the same calls, each app's
      // internal ones rounded together as their debit; it does not move.
      expect(gateway.clientStates).toEqual([
        expect.objectContaining({
          version: 2,
          balanceHundredths: 10_000 - 181,
          debitedThroughUsageId: last.id,
        }),
      ]);
      // Nothing more at the next sync.
      expect(await sync.run()).toMatchObject({ debited: 0 });
      expect(ledger.balance(1)).toBe(10_000 - 181);
    });

    it("lists each sync's internal calls on a line of the statement", async () => {
      await sync.run();
      endCall({ copyRef: "internal", costMicroUsd: 250_000 });
      await sync.run();
      endCall({ copyRef: "internal", costMicroUsd: 500_000 });
      await sync.run();
      expect(
        ledger
          .statement(1, "2030-01")
          .map((line) => [line.kind, line.debitedHundredths]),
      ).toEqual([
        ["internal", 100],
        ["internal", 200],
      ]);
    });
  });

  describe("a copy's calls", () => {
    it("debits them at the next sync, reported or not, each state the one before less the debit, no call twice", async () => {
      await sync.run();
      endCall({ costMicroUsd: 250_000 });
      endCall({ costMicroUsd: 500_000 });
      expect(await sync.run()).toMatchObject({ pulledCopies: 1, debited: 1 });
      expect(gateway.clientStates[0]?.balanceHundredths).toBe(10_000 - 300);
      // Later calls of the same copy, then its report: the new calls only.
      const last = endCall({ costMicroUsd: 1_250_000 });
      gateway.reports.push({ ...report(1), copyRef: COPY_A });
      expect(await sync.run()).toMatchObject({
        pulled: 1,
        pulledCopies: 1,
        debited: 1,
        pushedDebits: 1,
      });
      expect(debits()).toEqual([
        [COPY_A, 300],
        [COPY_A, 500],
      ]);
      expect(gateway.clientStates[0]).toMatchObject({
        balanceHundredths: 10_000 - 800,
        debitedThroughUsageId: last.id,
      });
      // The report's statement line: the copy's debits so far.
      expect(gateway.debits.at(-1)).toEqual([
        { reportId: 1, debitedHundredths: 800, refunded: false },
      ]);
      expect(await sync.run()).toMatchObject({ debited: 0, pushedDebits: 0 });
      expect(ledger.balance(1)).toBe(10_000 - 800);
      expect(ledger.statement(1, "2030-01")).toMatchObject([
        {
          kind: "copy",
          copyRef: COPY_A,
          calls: 3,
          costMicroUsd: 2_000_000,
          debitedHundredths: 800,
        },
      ]);
    });

    it("reads the calls page by page, each page once", async () => {
      gateway.endedCallsPageSize = 2;
      await sync.run();
      for (let i = 0; i < 5; i += 1) endCall({ costMicroUsd: 250_000 });
      expect(await sync.run()).toMatchObject({ pulledCopies: 3, debited: 3 });
      expect(ledger.balance(1)).toBe(10_000 - 500);
      expect(ledger.callCursor()).toBe(5);
    });

    it("leaves the ledger as it was when the gateway cannot be reached, and debits the calls once it can", async () => {
      await sync.run();
      endCall();
      gateway.failWith = 503;
      await expect(sync.run()).rejects.toThrow(GatewayUnavailableError);
      expect(ledger.balance(1)).toBe(10_000);
      gateway.failWith = null;
      await sync.run();
      await sync.run();
      expect(ledger.balance(1)).toBe(9_500);
    });
  });

  describe("failures", () => {
    it("never debits failed calls; debits a completed call whatever the app made of it", async () => {
      await sync.run();
      // A provider error, a timeout, a cut: failed on the gateway.
      endCall({ failed: true });
      endCall({ copyRef: COPY_B, failed: true, costMicroUsd: null });
      // A 200 the app refused (invalid JSON, cut at max_tokens): completed.
      endCall({ copyRef: COPY_B, costMicroUsd: 250_000 });
      expect(await sync.run()).toMatchObject({ pulledCopies: 2, debited: 1 });
      expect(debits()).toEqual([[COPY_B, 100]]);
      expect(ledger.waitingDebits()).toEqual([]);
    });

    it("debits a copy retried, abandoned, deleted or redone its completed calls only, whichever attempt made them", async () => {
      await sync.run();
      // Retried: the first attempt's paid steps, then the step that
      // failed, then the second attempt resuming from them.
      endCall({ costMicroUsd: 250_000 });
      endCall({ failed: true });
      endCall({ costMicroUsd: 500_000 });
      // Abandoned, or deleted, never reported: the calls it used.
      endCall({ copyRef: COPY_B, costMicroUsd: 250_000 });
      await sync.run();
      gateway.reports.push({ ...report(1), copyRef: COPY_A });
      await sync.run();
      // Redone after its report: its new calls, as any other.
      endCall({ costMicroUsd: 250_000 });
      await sync.run();
      expect(debits()).toEqual([
        [COPY_A, 300],
        [COPY_B, 100],
        [COPY_A, 100],
      ]);
      expect(gateway.debits.at(-1)).toEqual([
        { reportId: 1, debitedHundredths: 400, refunded: false },
      ]);
    });
  });

  describe("a call of unknown cost", () => {
    it("keeps the known cost of its copy's other calls out of the balance sent, without a debit, until the operator accepts it", async () => {
      await sync.run();
      // 1 and 2 credits known; a model missing from the price list; another
      // copy of the same sync, known in full: 1 credit.
      endCall({ costMicroUsd: 250_000 });
      endCall({ costMicroUsd: 500_000 });
      endCall({ costMicroUsd: null });
      const last = endCall({ copyRef: COPY_B, costMicroUsd: 250_000 });
      expect(await sync.run()).toMatchObject({ debited: 1 });
      // The gateway deducted 4 credits before this state: it still does.
      expect(gateway.clientStates).toEqual([
        expect.objectContaining({
          version: 2,
          balanceHundredths: 10_000 - 400,
          debitedThroughUsageId: last.id,
        }),
      ]);
      // The ledger holds no partial debit (ADR 0039).
      expect(debits()).toEqual([[COPY_B, 100]]);
      expect(ledger.balance(1)).toBe(10_000 - 100);

      ledger.acceptKnownCost(1);
      // The debit takes over what was kept out: the same state.
      expect(await sync.run()).toMatchObject({
        debited: 1,
        clientStates: { sent: 0 },
      });
      expect(ledger.balance(1)).toBe(10_000 - 400);
    });

    it("keeps out the known cost of a copy reported before calls were debited, and leaves the state as it was once accepted", async () => {
      gateway.reports.push({ ...report(1), callsWithUnknownCost: 1 });
      expect(await sync.run()).toMatchObject({ debited: 0 });
      expect(gateway.clientStates).toEqual([
        expect.objectContaining({
          version: 1,
          balanceHundredths: 10_000 - 500,
        }),
      ]);
      expect(ledger.balance(1)).toBe(10_000);

      ledger.acceptKnownCost(1);
      expect(await sync.run()).toMatchObject({
        debited: 1,
        clientStates: { sent: 0 },
      });
      expect(ledger.balance(1)).toBe(10_000 - 500);
    });

    it("lets the known cost of waiting calls cross the threshold", async () => {
      await sync.run();
      endCall({ costMicroUsd: 26_000_000 });
      endCall({ costMicroUsd: null });
      expect(await sync.run()).toMatchObject({ debited: 0, balanceAlerts: 1 });
      expect(reminders.list(1)).toMatchObject([
        { kind: "threshold_reached", balanceHundredths: -400 },
      ]);
    });
  });

  it("prices a reference copy at one credit and a shorter one at its share, with fictitious settings", async () => {
    // 0.80 EUR a dollar, a credit at 1.00 EUR, a multiple of 25: a 15-page
    // copy at 0.05 USD of real cost (OCR and correction) is one credit.
    clients.setPrice(1, {
      costMultipleThousandths: 25_000,
      creditPriceMicroEur: 1_000_000,
    });
    await sync.run();
    endCall({ costMicroUsd: 15 * 1_000 });
    endCall({ costMicroUsd: 35_000 });
    endCall({ copyRef: COPY_B, costMicroUsd: 12 * 1_000 });
    endCall({ copyRef: COPY_B, costMicroUsd: 28_000 });
    await sync.run();
    expect(debits()).toEqual([
      [COPY_A, 100],
      [COPY_B, 80],
    ]);
  });

  it("queues a balance alert once the gateway holds a state past a threshold", async () => {
    await sync.run();
    // 26 dollars at 4 credits a dollar: 104 credits, 4 under the threshold of 0.
    endCall({ costMicroUsd: 26_000_000 });
    expect(await sync.run()).toMatchObject({
      clientStates: { sent: 1, confirmed: 1, refused: 0 },
      balanceAlerts: 1,
    });
    expect(reminders.list(1)).toMatchObject([
      { kind: "threshold_reached", balanceHundredths: -400, sentAt: null },
    ]);
  });

  it("follows the live balance: calls not yet debited past the threshold send it, a grant restores it", async () => {
    await sync.run();
    // A copy stopped mid-way by the gateway is never reported: its calls
    // stay in the live balance only, 104 credits of them.
    gateway.clientSpentHundredths.set(1, 10_400);
    expect(await sync.run()).toMatchObject({
      clientStates: { sent: 0 },
      balanceAlerts: 1,
    });
    expect(reminders.list(1)).toMatchObject([
      { kind: "threshold_reached", balanceHundredths: -400 },
    ]);
    expect(await sync.run()).toMatchObject({ balanceAlerts: 0 });
    ledger.recordInvoice(1, {
      number: "INV-2030-0002",
      issuedOn: "2030-01-15",
      amountCents: 2_500,
      creditsHundredths: 5_000,
    });
    // The new state starts the live balance again from the ledger's.
    expect(await sync.run()).toMatchObject({
      clientStates: { sent: 1, confirmed: 1 },
      balanceAlerts: 1,
    });
    expect(reminders.list(1)[0]).toMatchObject({
      kind: "credits_restored",
      balanceHundredths: 15_000,
    });
  });

  it("queues no balance alert for a state the gateway has not confirmed", async () => {
    await sync.run();
    endCall({ costMicroUsd: 26_000_000 });
    // A gateway restored from a newer backup: the admin cannot follow it.
    gateway.clientStates = gateway.clientStates.map((state) => ({
      ...state,
      version: 99,
    }));
    expect(await sync.run()).toMatchObject({
      clientStates: { refused: 1 },
      balanceAlerts: 0,
    });
    expect(reminders.list(1)).toEqual([]);
  });

  it("takes a refusal of older balances as a lost race, not an error", async () => {
    await sync.run();
    now -= 60_000;
    const outcome = await sync.run();
    expect(outcome.staleBalances).toBe(true);
    expect(gateway.balances?.asOf).toBe("2030-01-15T12:00:00.000Z");
  });

  it("debits nothing twice when the gateway sends a report again", async () => {
    gateway.reports.push(report(1));
    await sync.run();
    await sync.run();
    expect(ledger.balance(1)).toBe(9_500);
  });

  it("reads its last report again, and debits nothing of a gateway that gave its id to another copy", async () => {
    gateway.reports.push(report(1));
    await sync.run();
    // The gateway, restored from an earlier backup, gives id 1 again.
    gateway.reports.splice(0, 1, {
      ...report(1),
      copyRef: "copy-ref-restored-000001",
    });
    expect(await sync.run()).toMatchObject({ pulled: 0, conflicts: 1 });
    expect(await sync.run()).toMatchObject({ pulled: 0, conflicts: 0 });
    expect(ledger.reportConflicts()).toHaveLength(1);
    expect(ledger.balance(1)).toBe(9_500);
  });

  it("leaves the ledger as it was when the gateway cannot be reached", async () => {
    gateway.reports.push(report(1));
    gateway.failWith = 503;
    await expect(sync.run()).rejects.toThrow(GatewayUnavailableError);
    expect(ledger.balance(1)).toBe(10_000);
    gateway.failWith = null;
    await sync.run();
    expect(ledger.balance(1)).toBe(9_500);
  });

  it("runs once more, not twice at once, when asked during a run", async () => {
    gateway.reports.push(report(1));
    const [first, second, third] = await Promise.all([
      sync.run(),
      sync.run(),
      sync.run(),
    ]);
    expect(first?.debited).toBe(1);
    expect(second).toEqual(third);
    expect(ledger.balance(1)).toBe(9_500);
  });
});
