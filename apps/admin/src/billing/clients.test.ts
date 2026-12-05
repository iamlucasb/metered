import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openAdminDatabase } from "../admin-database";
import { type AuditLog, createAuditLog } from "../audit-log";
import { type ClientInput, type Clients, createClients } from "./clients";

const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2030, 0, 1, 9, 0, 0);

const SAMPLE: ClientInput = {
  name: "Atelier Exemple",
  billingEmail: "billing@client.example",
  notes: "",
  lowBalanceThresholdHundredths: 5_000,
  blockingThresholdHundredths: -500,
  active: true,
};

let db: Database;
let auditLog: AuditLog;
let clients: Clients;
let now: number;

beforeEach(() => {
  db = openAdminDatabase(":memory:");
  now = START;
  auditLog = createAuditLog(db, () => now);
  clients = createClients({ db, auditLog, now: () => now });
});

afterEach(() => db.close());

const actions = () => auditLog.entries().map((entry) => entry.action);

describe("clients", () => {
  it("creates a client and lists it, names unique", () => {
    const created = clients.create(SAMPLE);
    expect(created).toEqual({ kind: "created", id: 1 });
    expect(clients.list()).toEqual([
      {
        id: 1,
        ...SAMPLE,
        apps: [],
        createdAt: "2030-01-01T09:00:00.000Z",
      },
    ]);
    expect(clients.create({ ...SAMPLE, billingEmail: "x@y.example" })).toEqual({
      kind: "name_taken",
    });
    expect(actions()).toEqual(["client.created"]);
  });

  it("updates a client's details", () => {
    clients.create(SAMPLE);
    expect(
      clients.update(1, {
        ...SAMPLE,
        notes: "Paid by transfer",
        active: false,
      }),
    ).toBe("updated");
    expect(clients.get(1)).toMatchObject({
      notes: "Paid by transfer",
      active: false,
    });
    expect(clients.update(2, SAMPLE)).toBe("unknown");
    expect(actions()).toEqual(["client.updated", "client.created"]);
  });

  it("keeps a blocking threshold per client, possibly negative, and journals its changes", () => {
    clients.create(SAMPLE);
    expect(clients.get(1)?.blockingThresholdHundredths).toBe(-500);
    clients.update(1, { ...SAMPLE, blockingThresholdHundredths: 0 });
    expect(clients.get(1)?.blockingThresholdHundredths).toBe(0);
    expect(auditLog.entries()[0]?.details).toMatchObject({
      blockingThresholdHundredths: 0,
    });
  });

  it("gives an app to one client only", () => {
    clients.create(SAMPLE);
    clients.create({ ...SAMPLE, name: "Démo Formation" });
    expect(clients.attachApp(1, "sample-app-prod")).toBe("attached");
    expect(clients.attachApp(2, "sample-app-prod")).toBe("taken");
    expect(clients.attachApp(3, "other-app")).toBe("unknown");
    expect(clients.clientOfApp("sample-app-prod")).toBe(1);
    expect(clients.get(1)?.apps).toEqual(["sample-app-prod"]);
    expect(clients.detachApp(1, "sample-app-prod")).toBe(true);
    expect(clients.clientOfApp("sample-app-prod")).toBeNull();
    expect(clients.attachApp(2, "sample-app-prod")).toBe("attached");
    expect(actions()).toContain("client.app_attached");
    expect(actions()).toContain("client.app_detached");
  });
});

describe("pricing versions", () => {
  beforeEach(() => {
    clients.create(SAMPLE);
  });

  it("prices a time with the client's version and the rate in force then", () => {
    expect(clients.pricingAt(1, new Date(START).toISOString())).toBeNull();
    clients.setExchangeRate(800_000);
    expect(clients.pricingAt(1, new Date(START).toISOString())).toBeNull();
    clients.setPrice(1, {
      costMultipleThousandths: 2_500,
      creditPriceMicroEur: 500_000,
    });
    now = START + 10 * DAY;
    clients.setExchangeRate(900_000);
    clients.setPrice(1, {
      costMultipleThousandths: 4_000,
      creditPriceMicroEur: 2_000_000,
    });
    expect(
      clients.pricingAt(1, new Date(START + 5 * DAY).toISOString()),
    ).toEqual({
      microEurPerUsd: 800_000,
      costMultipleThousandths: 2_500,
      creditPriceMicroEur: 500_000,
    });
    expect(
      clients.pricingAt(1, new Date(START + 10 * DAY).toISOString()),
    ).toEqual({
      microEurPerUsd: 900_000,
      costMultipleThousandths: 4_000,
      creditPriceMicroEur: 2_000_000,
    });
  });

  it("keeps every version, newest first, dated when it was set", () => {
    clients.setExchangeRate(800_000);
    now = START + DAY;
    clients.setExchangeRate(850_000);
    expect(clients.exchangeRates()).toEqual([
      {
        id: 2,
        fromAt: "2030-01-02T09:00:00.000Z",
        microEurPerUsd: 850_000,
        source: "manual",
        rateDate: null,
      },
      {
        id: 1,
        fromAt: "2030-01-01T09:00:00.000Z",
        microEurPerUsd: 800_000,
        source: "manual",
        rateDate: null,
      },
    ]);
    clients.setPrice(1, {
      costMultipleThousandths: 2_500,
      creditPriceMicroEur: 500_000,
    });
    expect(clients.prices(1)).toEqual([
      {
        id: 1,
        fromAt: "2030-01-02T09:00:00.000Z",
        costMultipleThousandths: 2_500,
        creditPriceMicroEur: 500_000,
      },
    ]);
    expect(() =>
      db.run("UPDATE exchange_rates SET micro_eur_per_usd = 1"),
    ).toThrow("append-only");
    expect(actions()).toEqual([
      "client.price_set",
      "exchange_rate.set",
      "exchange_rate.set",
      "client.created",
    ]);
  });

  it("keeps an ECB rate with the ECB's day, in force from when it is recorded", () => {
    clients.setExchangeRate(800_000);
    now = START + DAY;
    clients.setExchangeRate(925_840, { kind: "ecb", rateDate: "2029-12-31" });
    expect(clients.exchangeRates()[0]).toEqual({
      id: 2,
      fromAt: "2030-01-02T09:00:00.000Z",
      microEurPerUsd: 925_840,
      source: "ecb",
      rateDate: "2029-12-31",
    });
    // Not backdated to the ECB's day: copies reported before keep theirs.
    expect(clients.exchangeRateAt("2030-01-02T08:59:59.999Z")).toBe(800_000);
    expect(clients.exchangeRateAt("2030-01-02T09:00:00.000Z")).toBe(925_840);
    const [entry] = auditLog.entries();
    expect(entry?.actor).toBe("system");
    expect(entry?.action).toBe("exchange_rate.set");
    expect(entry?.details).toEqual({
      microEurPerUsd: 925_840,
      source: "ecb",
      rateDate: "2029-12-31",
    });
  });

  it("refuses a price for an unknown client", () => {
    expect(
      clients.setPrice(9, {
        costMultipleThousandths: 1_000,
        creditPriceMicroEur: 1,
      }),
    ).toBe(false);
  });
});
