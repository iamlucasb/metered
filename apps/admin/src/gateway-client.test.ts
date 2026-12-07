import {
  generateRequestSigningKeys,
  readRequestSigner,
} from "@iamlucasb/metered-protocol";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createGatewayClient,
  type GatewayClient,
  GatewayUnavailableError,
} from "./gateway-client";
import {
  createFakeGateway,
  FAKE_MONTH_USAGE,
  FAKE_PRICE_LIST,
  FAKE_SUMMARY,
  FAKE_USAGE_DAYS,
  type FakeGateway,
} from "./testing/fake-gateway";

const keys = generateRequestSigningKeys();

let gateway: FakeGateway;
let client: GatewayClient;

beforeEach(() => {
  gateway = createFakeGateway(keys.publicKey);
  client = createGatewayClient({
    baseUrl: "http://gateway.example:8081",
    signer: readRequestSigner(keys.privateKey),
    fetch: gateway.fetch,
  });
});

describe("gateway client", () => {
  it("reads a month's usage with signed requests", async () => {
    expect(await client.monthUsage("2030-01")).toEqual(FAKE_MONTH_USAGE);
  });

  it("reads a month's totals per day", async () => {
    expect(await client.usageDays("2030-01")).toEqual(FAKE_USAGE_DAYS);
  });

  it("reads the price list", async () => {
    expect(await client.priceList()).toEqual(FAKE_PRICE_LIST);
  });

  it("activates an approved price list, and says when its version is taken", async () => {
    const approved = { ...FAKE_PRICE_LIST, version: "example-2030-02" };
    expect(await client.activatePriceList(approved)).toBe("activated");
    expect((await client.priceList()).version).toBe("example-2030-02");
    const other = {
      ...approved,
      models: approved.models.map((model) => ({ ...model, toConfirm: true })),
    };
    expect(await client.activatePriceList(other)).toBe("conflict");
    expect(await client.priceList()).toEqual(approved);
  });

  it("reads the monthly summary as text", async () => {
    expect(await client.usageSummary("2030-01")).toBe(FAKE_SUMMARY);
  });

  it("searches copies by part of their ref", async () => {
    const list = await client.copyUsage({ ref: "6d4a1e9" });
    expect(list.copies.map((copy) => copy.app)).toEqual(["sample-app-preprod"]);
  });

  it("creates a key and returns it once", async () => {
    const created = await client.createAppKey("sample-app-prod");
    expect(created).toMatchObject({ id: 2, app: "sample-app-prod" });
    expect(created.key).toMatch(/^mtr_/);
    expect((await client.appKeys()).map((key) => key.app)).toEqual([
      "sample-app-preprod",
      "sample-app-prod",
    ]);
  });

  it("revokes a key, and says when no active key has the id", async () => {
    expect(await client.revokeAppKey(1)).toBe(true);
    expect(await client.revokeAppKey(1)).toBe(false);
  });

  it("is refused when its signing key is not the one the gateway knows", async () => {
    const stranger = createGatewayClient({
      baseUrl: "http://gateway.example:8081",
      signer: readRequestSigner(generateRequestSigningKeys().privateKey),
      fetch: gateway.fetch,
    });
    await expect(stranger.appKeys()).rejects.toThrow(GatewayUnavailableError);
  });

  it("reports a gateway that is down or unreachable", async () => {
    gateway.failWith = 502;
    await expect(client.usageMonths()).rejects.toThrow(GatewayUnavailableError);
    const unreachable = createGatewayClient({
      baseUrl: "http://gateway.example:8081",
      signer: readRequestSigner(keys.privateKey),
      fetch: () => Promise.reject(new TypeError("fetch failed")),
    });
    await expect(unreachable.usageMonths()).rejects.toThrow(
      GatewayUnavailableError,
    );
  });

  it("refuses an answer that does not match the contract", async () => {
    const odd = createGatewayClient({
      baseUrl: "http://gateway.example:8081",
      signer: readRequestSigner(keys.privateKey),
      fetch: async () => Response.json([{ month: "January" }]),
    });
    await expect(odd.usageMonths()).rejects.toThrow(GatewayUnavailableError);
  });
});

describe("gateway client: consumption and signing keys", () => {
  it("reads the consumption reports after a cursor", async () => {
    gateway.reports.push({
      id: 1,
      app: "sample-app-prod",
      copyRef: "copy-ref-0000000000000001",
      attemptRef: "attempt-ref-000000001",
      finishedAt: "2030-01-15T09:00:00.000Z",
      reportedAt: "2030-01-15T09:00:01.000Z",
      costMicroUsd: 1_000,
      calls: 1,
      callsWithUnknownCost: 0,
    });
    expect((await client.consumptionReports(0)).reports).toHaveLength(1);
    expect(await client.consumptionReports(1)).toEqual({
      reports: [],
      more: false,
    });
  });

  it("reads the calls ended after a usage record per copy, or where to start", async () => {
    gateway.calls.push(
      {
        id: 7,
        app: "sample-app-prod",
        copyRef: "internal",
        costMicroUsd: 1_000,
        endedAt: "2030-01-15T10:00:00.000Z",
      },
      {
        id: 9,
        app: "sample-app-prod",
        copyRef: "internal",
        costMicroUsd: null,
        failed: true,
        endedAt: "2030-01-15T10:01:00.000Z",
      },
    );
    expect(await client.endedCalls(null)).toEqual({
      throughUsageId: 9,
      copies: [],
      more: false,
    });
    expect(await client.endedCalls(7)).toEqual({
      throughUsageId: 9,
      copies: [
        {
          app: "sample-app-prod",
          copyRef: "internal",
          completedCalls: 0,
          costMicroUsd: 0,
          completedCallsWithUnknownCost: 0,
          failedCalls: 1,
          lastEndedAt: "2030-01-15T10:01:00.000Z",
        },
      ],
      more: false,
    });
  });

  it("sends debits and balances", async () => {
    expect(
      await client.recordConsumptionDebits([
        { reportId: 1, debitedHundredths: 5, refunded: false },
      ]),
    ).toEqual({ recorded: 1, refused: 0 });
    expect(
      await client.replaceCreditBalances({
        asOf: "2030-01-15T09:00:00.000Z",
        balances: [],
      }),
    ).toBe("replaced");
    expect(gateway.balances?.asOf).toBe("2030-01-15T09:00:00.000Z");
    expect(
      await client.replaceCreditBalances({
        asOf: "2030-01-15T08:00:00.000Z",
        balances: [],
      }),
    ).toBe("stale");
    expect(gateway.balances?.asOf).toBe("2030-01-15T09:00:00.000Z");
  });

  it("reads each client's live balance, signed", async () => {
    await client.sendClientState({
      clientId: 1,
      version: 2,
      balanceHundredths: 10_000,
      blockingThresholdHundredths: 0,
      rateHundredthsPerMillionUsd: 400_000_000,
      apps: ["sample-app-prod"],
    });
    gateway.clientSpentHundredths.set(1, 10_100);
    expect(await client.clientLiveBalances()).toEqual([
      {
        clientId: 1,
        version: 2,
        balanceHundredths: -100,
        thresholdHundredths: 0,
        blocked: true,
        asOf: "2030-01-15T12:00:00.000Z",
      },
    ]);
  });

  it("reads the alerts the gateway counted since it started, signed", async () => {
    gateway.alerts = {
      runId: "run-0000000000000001",
      startedAt: "2030-01-15T08:00:00.000Z",
      counts: [{ kind: "call_refused", reason: "invalid_app_key", count: 7 }],
    };
    expect(await client.gatewayAlerts()).toEqual(gateway.alerts);
  });

  it("sends client states, and reads why the gateway refuses one", async () => {
    const state = {
      clientId: 1,
      version: 2,
      balanceHundredths: 10_000,
      blockingThresholdHundredths: 0,
      rateHundredthsPerMillionUsd: 400_000_000,
      apps: ["sample-app-prod"],
    };
    expect(await client.sendClientState(state)).toEqual({ kind: "accepted" });
    expect(await client.clientStates()).toEqual([state]);
    expect(await client.sendClientState({ ...state, version: 1 })).toEqual({
      kind: "stale",
      held: state,
    });
    expect(
      await client.sendClientState({ ...state, version: 2 + 1_001 }),
    ).toEqual({ kind: "too_far", held: state });
    expect(
      await client.sendClientState({
        ...state,
        version: 3,
        blockingThresholdHundredths: -5_001,
      }),
    ).toEqual({ kind: "under_floor" });
    gateway.failWith = 503;
    await expect(client.sendClientState(state)).rejects.toThrow(
      GatewayUnavailableError,
    );
  });

  it("registers, lists and revokes an app's signing key", async () => {
    const publicKey = generateRequestSigningKeys().publicKey;
    expect(await client.addAppSigningKey("sample-app-prod", publicKey)).toEqual(
      { id: 1 },
    );
    expect(await client.addAppSigningKey("sample-app-prod", "x")).toBeNull();
    expect(await client.appSigningKeys()).toMatchObject([
      { id: 1, app: "sample-app-prod", publicKey },
    ]);
    expect(await client.revokeAppSigningKey(1)).toBe(true);
    expect(await client.revokeAppSigningKey(1)).toBe(false);
  });
});
