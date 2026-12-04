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
import { createFakeGateway, type FakeGateway } from "../testing/fake-gateway";
import { createClientStates } from "./client-states";
import { createClients } from "./clients";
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
  const clients = createClients({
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

describe("ledger sync", () => {
  it("pulls every new report, debits it, and sends the debits and balances back", async () => {
    gateway.reportPageSize = 2;
    gateway.reports.push(
      report(1),
      report(2),
      report(3),
      report(4, "other-app"),
    );
    expect(await sync.run()).toEqual({
      pulled: 4,
      debited: 3,
      pushedDebits: 3,
      refusedDebits: 0,
      conflicts: 0,
      staleBalances: false,
      clientStates: { sent: 1, confirmed: 1, refused: 0 },
      balanceAlerts: 0,
    });
    expect(ledger.balance(1)).toBe(10_000 - 3 * 500);
    // The client's state, sent after its debits: one version for them all.
    expect(gateway.clientStates).toMatchObject([
      { clientId: 1, version: 1, balanceHundredths: 8_500 },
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
  });

  it("sends only what changed on the next run, and the balances every time", async () => {
    gateway.reports.push(report(1));
    await sync.run();
    gateway.balances = null;
    expect(await sync.run()).toEqual({
      pulled: 0,
      debited: 0,
      pushedDebits: 0,
      refusedDebits: 0,
      conflicts: 0,
      staleBalances: false,
      clientStates: { sent: 0, confirmed: 0, refused: 0 },
      balanceAlerts: 0,
    });
    expect(gateway.debits).toHaveLength(1);
    expect(gateway.balances).not.toBeNull();
  });

  it("queues a balance alert once the gateway holds a state past a threshold", async () => {
    await sync.run();
    // 26 dollars at 4 credits a dollar: 104 credits, 4 under the threshold of 0.
    gateway.reports.push({ ...report(1), costMicroUsd: 26_000_000 });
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
    gateway.reports.push({ ...report(1), costMicroUsd: 26_000_000 });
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
