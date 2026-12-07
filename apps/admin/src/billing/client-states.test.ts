import type { Database } from "bun:sqlite";
import {
  type ClientState,
  generateRequestSigningKeys,
  readRequestSigner,
} from "@iamlucasb/metered-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openAdminDatabase } from "../admin-database";
import { type AuditLog, createAuditLog } from "../audit-log";
import {
  createGatewayClient,
  GatewayUnavailableError,
} from "../gateway-client";
import { createFakeGateway, type FakeGateway } from "../testing/fake-gateway";
import { type ClientStates, createClientStates } from "./client-states";
import { type ClientInput, type Clients, createClients } from "./clients";
import { createLedger, type Ledger } from "./ledger";

const NOW = Date.UTC(2030, 0, 15, 12, 0, 0);

// Fictitious: 0.80 EUR per USD, a multiple of 2.5, a credit at 0.50 EUR:
// 4 credits a dollar.
const RATE = 400_000_000;

const CLIENT: ClientInput = {
  name: "Atelier Exemple",
  billingEmail: "billing@client.example",
  notes: "",
  lowBalanceThresholdHundredths: 1_000,
  blockingThresholdHundredths: -500,
  active: true,
};

let db: Database;
let auditLog: AuditLog;
let gateway: FakeGateway;
let clients: Clients;
let ledger: Ledger;
let states: ClientStates;
/** While set, the next read of the gateway's states answers only once it resolves. */
let heldStatesGate: Promise<void> | null;

/** The state the admin should send for client 1, at `version`. */
function expected(
  version: number,
  fields: Partial<ClientState> = {},
): ClientState {
  return {
    clientId: 1,
    version,
    balanceHundredths: 10_000,
    blockingThresholdHundredths: -500,
    rateHundredthsPerMillionUsd: RATE,
    apps: ["sample-app-prod"],
    ...fields,
  };
}

function grant(number: string, creditsHundredths: number) {
  ledger.recordInvoice(1, {
    number,
    issuedOn: "2030-01-15",
    amountCents: 1_000,
    creditsHundredths,
  });
}

beforeEach(() => {
  db = openAdminDatabase(":memory:");
  const keys = generateRequestSigningKeys();
  gateway = createFakeGateway(keys.publicKey);
  auditLog = createAuditLog(db, () => NOW);
  clients = createClients({ db, auditLog, now: () => NOW - 60_000 });
  clients.create(CLIENT);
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
  grant("INV-2030-0001", 10_000);
  heldStatesGate = null;
  states = createClientStates({
    db,
    clients,
    ledger,
    gateway: createGatewayClient({
      baseUrl: "http://gateway.example:8081",
      signer: readRequestSigner(keys.privateKey),
      // The answer is what the gateway held when asked, however late.
      fetch: async (request) => {
        const answer = await gateway.fetch(request);
        const gate = request.method === "GET" ? heldStatesGate : null;
        heldStatesGate = null;
        if (gate !== null) await gate;
        return answer;
      },
    }),
    auditLog,
    now: () => NOW,
  });
});

afterEach(() => db.close());

describe("client states", () => {
  it("sends each client's full state, version 1 first, until the gateway holds it", async () => {
    expect(states.status(1)).toEqual({ kind: "pending", version: null });
    expect(await states.sync()).toEqual({ sent: 1, confirmed: 1, refused: 0 });
    expect(gateway.clientStates).toEqual([expected(1)]);
    expect(states.status(1)).toEqual({ kind: "confirmed", version: 1 });
  });

  it("names the last usage record the balance debited once calls are debited, a new version each time it moves, even for failed calls only", async () => {
    ledger.startDebitingCalls(40);
    await states.sync();
    expect(gateway.clientStates).toEqual([
      expected(1, { debitedThroughUsageId: 40 }),
    ]);
    // A sync that read only failed calls of the client: nothing debited,
    // but the gateway must stop counting them.
    ledger.recordEndedCalls({
      after: 40,
      throughUsageId: 50,
      copies: [
        {
          app: "sample-app-prod",
          copyRef: "internal",
          completedCalls: 0,
          costMicroUsd: 0,
          completedCallsWithUnknownCost: 0,
          failedCalls: 2,
          lastEndedAt: "2030-01-15T11:59:00.000Z",
        },
      ],
    });
    expect(await states.sync()).toEqual({ sent: 1, confirmed: 1, refused: 0 });
    expect(gateway.clientStates).toEqual([
      expected(2, { debitedThroughUsageId: 50 }),
    ]);
    // Another client's calls: nothing to send.
    ledger.recordEndedCalls({
      after: 50,
      throughUsageId: 60,
      copies: [],
    });
    expect(await states.sync()).toEqual({ sent: 0, confirmed: 0, refused: 0 });
  });

  it("lists the states the gateway confirmed, never one still pending", async () => {
    expect(states.confirmed()).toEqual([]);
    await states.sync();
    expect(states.confirmed()).toEqual([expected(1)]);
    gateway.failWith = 503;
    grant("INV-2030-0002", 500);
    await expect(states.sync()).rejects.toThrow(GatewayUnavailableError);
    // The gateway holds version 1 still, but the admin has since given
    // version 2: nothing is listed until the gateway confirms it.
    expect(states.confirmed()).toEqual([]);
    gateway.failWith = null;
    await states.sync();
    expect(states.confirmed()).toEqual([
      expected(2, { balanceHundredths: 10_500 }),
    ]);
  });

  it("goes up by one version at each change, and sends nothing while nothing changes", async () => {
    await states.sync();
    expect(await states.sync()).toEqual({ sent: 0, confirmed: 0, refused: 0 });
    grant("INV-2030-0002", 500);
    await states.sync();
    clients.update(1, { ...CLIENT, blockingThresholdHundredths: -1_000 });
    await states.sync();
    clients.setPrice(1, {
      costMultipleThousandths: 5_000,
      creditPriceMicroEur: 500_000,
    });
    await states.sync();
    expect(gateway.sentClientStates).toEqual([
      expected(1),
      expected(2, { balanceHundredths: 10_500 }),
      expected(3, {
        balanceHundredths: 10_500,
        blockingThresholdHundredths: -1_000,
      }),
      expected(4, {
        balanceHundredths: 10_500,
        blockingThresholdHundredths: -1_000,
        rateHundredthsPerMillionUsd: 2 * RATE,
      }),
    ]);
  });

  it("shows a change as pending, and keeps sending it, until the gateway confirmed its version", async () => {
    await states.sync();
    grant("INV-2030-0002", 500);
    expect(states.status(1)).toEqual({ kind: "pending", version: 1 });
    gateway.failWith = 503;
    await expect(states.sync()).rejects.toThrow(GatewayUnavailableError);
    expect(states.status(1)).toEqual({ kind: "pending", version: 2 });
    await expect(states.sync()).rejects.toThrow(GatewayUnavailableError);
    gateway.failWith = null;
    expect(await states.sync()).toEqual({ sent: 1, confirmed: 1, refused: 0 });
    expect(gateway.clientStates).toEqual([
      expected(2, { balanceHundredths: 10_500 }),
    ]);
    expect(states.status(1)).toEqual({ kind: "confirmed", version: 2 });
  });

  it("sends its state again to a gateway that lost it (restored from a backup)", async () => {
    await states.sync();
    grant("INV-2030-0002", 500);
    await states.sync();
    gateway.clientStates = [expected(1)];
    expect(await states.sync()).toEqual({ sent: 1, confirmed: 1, refused: 0 });
    expect(gateway.clientStates).toEqual([
      expected(2, { balanceHundredths: 10_500 }),
    ]);
  });

  it("takes the gateway holding its very state as a confirmation", async () => {
    gateway.clientStates = [expected(1)];
    expect(await states.sync()).toEqual({ sent: 0, confirmed: 1, refused: 0 });
    expect(states.status(1)).toEqual({ kind: "confirmed", version: 1 });
  });

  it("sends nothing for a client without a price, which has no rate", async () => {
    clients.create({ ...CLIENT, name: "Démo Formation" });
    expect(states.status(2)).toEqual({ kind: "unpriced" });
    await states.sync();
    expect(gateway.sentClientStates.map((s) => s.clientId)).toEqual([1]);
  });

  it("stops sending to a gateway holding newer versions, until the operator restarts above them", async () => {
    // The admin was restored from a backup older than the gateway's state.
    gateway.clientStates = [expected(7, { balanceHundredths: 2_000 })];
    expect(await states.sync()).toEqual({ sent: 0, confirmed: 0, refused: 1 });
    expect(states.status(1)).toEqual({
      kind: "needs_restart",
      version: 1,
      gatewayVersion: 7,
    });
    grant("INV-2030-0002", 500);
    expect(await states.sync()).toEqual({ sent: 0, confirmed: 0, refused: 0 });
    expect(gateway.sentClientStates).toEqual([]);

    expect(await states.restartAboveGateway()).toEqual({ restarted: 1 });
    expect(auditLog.entries()[0]).toMatchObject({
      action: "client_states.restarted",
      details: { clients: 1 },
    });
    expect(await states.sync()).toEqual({ sent: 1, confirmed: 1, refused: 0 });
    expect(gateway.clientStates).toEqual([
      expected(8, { balanceHundredths: 10_500 }),
    ]);
  });

  it("lets no sync run while it restarts, so the restart never starts from versions the gateway left behind", async () => {
    await states.sync();
    let answer = () => {};
    heldStatesGate = new Promise((resolve) => {
      answer = resolve;
    });
    // The operator restarts; the gateway's answer is slow to come back.
    const restarting = states.restartAboveGateway();
    const settled = (run: Promise<unknown>) =>
      Promise.race([run, Bun.sleep(20)]);
    grant("INV-2030-0002", 500);
    const first = states.sync();
    await settled(first);
    grant("INV-2030-0003", 500);
    const second = states.sync();
    await settled(second);
    answer();
    await restarting;
    await first;
    await second;
    await states.sync();
    expect(states.status(1)).toEqual({ kind: "confirmed", version: 3 });
    expect(gateway.clientStates).toEqual([
      expected(3, { balanceHundredths: 11_000 }),
    ]);
  });

  it("stops at a version too far ahead of a gateway restored from an old backup, until the operator restarts above it", async () => {
    gateway.clientStates = [expected(5_000)];
    await states.sync();
    await states.restartAboveGateway();
    await states.sync();
    expect(states.status(1)).toEqual({ kind: "confirmed", version: 5_001 });
    gateway.clientStates = [expected(1)];
    expect(await states.sync()).toEqual({ sent: 1, confirmed: 0, refused: 1 });
    expect(states.status(1)).toEqual({
      kind: "needs_restart",
      version: 5_001,
      gatewayVersion: 1,
    });
    await states.restartAboveGateway();
    expect(await states.sync()).toEqual({ sent: 1, confirmed: 1, refused: 0 });
    expect(gateway.clientStates).toEqual([expected(2)]);
  });

  it("shows a threshold the gateway refuses under its floor, and sends again once it changes", async () => {
    clients.update(1, { ...CLIENT, blockingThresholdHundredths: -5_001 });
    expect(await states.sync()).toEqual({ sent: 1, confirmed: 0, refused: 1 });
    expect(states.status(1)).toEqual({ kind: "under_floor", version: 1 });
    expect(await states.sync()).toEqual({ sent: 0, confirmed: 0, refused: 0 });
    clients.update(1, CLIENT);
    expect(await states.sync()).toEqual({ sent: 1, confirmed: 1, refused: 0 });
    expect(gateway.clientStates).toEqual([expected(2)]);
  });
});
