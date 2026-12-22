import {
  type AppKeyListing,
  type AppSigningKeyListing,
  DEFAULT_APP_KEY_LIMITS,
} from "@iamlucasb/metered-protocol";
import { describe, expect, it } from "vitest";
import type { ClientRecord } from "./clients";
import {
  appsOverview,
  type ClientReadinessInput,
  clientReadiness,
  clientStanding,
  type ReadinessKey,
  type ReadinessStatus,
} from "./readiness";

const client: ClientRecord = {
  id: 1,
  name: "Atelier Exemple",
  billingEmail: "billing@client.example",
  notes: "",
  lowBalanceThresholdHundredths: 1_000,
  blockingThresholdHundredths: 0,
  active: true,
  apps: ["sample-app-prod"],
  createdAt: "2030-01-01T09:00:00.000Z",
};

function appKey(
  id: number,
  app: string,
  revokedAt: string | null = null,
): AppKeyListing {
  return {
    id,
    app,
    createdAt: "2030-01-01T09:00:00.000Z",
    revokedAt,
    limits: revokedAt === null ? DEFAULT_APP_KEY_LIMITS : null,
    spend:
      revokedAt === null ? { lastDayMicroUsd: 0, last30DaysMicroUsd: 0 } : null,
  };
}

function signingKey(
  id: number,
  app: string,
  revokedAt: string | null = null,
): AppSigningKeyListing {
  return {
    id,
    app,
    publicKey: "MCowBQYDK2VwAyEAexampleexampleexampleexampleexampleexa",
    createdAt: "2030-01-01T09:00:00.000Z",
    revokedAt,
  };
}

const ready: ClientReadinessInput = {
  client,
  balanceHundredths: 5_000,
  waitingHundredths: 0,
  exchangeRateSet: true,
  tariffSet: true,
  stateStatus: { kind: "confirmed", version: 3 },
  keys: {
    appKeys: [appKey(1, "sample-app-prod")],
    signingKeys: [signingKey(1, "sample-app-prod")],
  },
};

const statusOf = (input: ClientReadinessInput) =>
  Object.fromEntries(
    clientReadiness(input).map((item) => [item.key, item.status]),
  ) as Record<ReadinessKey, ReadinessStatus>;

describe("clientReadiness", () => {
  it("is all ok for a ready client", () => {
    expect(clientReadiness(ready)).toEqual([
      { key: "exchange_rate", status: "ok" },
      { key: "tariff", status: "ok" },
      { key: "app", status: "ok" },
      { key: "gateway_state", status: "ok" },
      { key: "balance", status: "ok" },
    ]);
    expect(clientStanding(ready)).toBe("active");
  });

  it("names each missing item of a new client", () => {
    const fresh: ClientReadinessInput = {
      client: { ...client, apps: [] },
      balanceHundredths: 0,
      waitingHundredths: 0,
      exchangeRateSet: false,
      tariffSet: false,
      stateStatus: { kind: "unpriced" },
      keys: { appKeys: [], signingKeys: [] },
    };
    expect(statusOf(fresh)).toEqual({
      exchange_rate: "missing",
      tariff: "missing",
      app: "missing",
      gateway_state: "missing",
      balance: "ok",
    });
    expect(clientStanding(fresh)).toBe("not_ready");
  });

  it("wants one attached app with both an active app key and an active signing key", () => {
    const split = {
      ...ready,
      client: { ...client, apps: ["sample-app-prod", "sample-app-preprod"] },
      keys: {
        appKeys: [appKey(1, "sample-app-prod")],
        signingKeys: [
          signingKey(1, "sample-app-preprod"),
          signingKey(2, "sample-app-prod", "2030-01-02T09:00:00.000Z"),
        ],
      },
    };
    expect(statusOf(split).app).toBe("missing");
    // Keys of an app of another client do not count.
    const elsewhere = {
      ...ready,
      client: { ...client, apps: [] },
    };
    expect(statusOf(elsewhere).app).toBe("missing");
  });

  it("does not know about the apps when the gateway could not be read", () => {
    const unread = { ...ready, keys: null };
    expect(statusOf(unread).app).toBe("unknown");
    expect(clientStanding(unread)).toBe("active");
  });

  it("calls a client whose new state the gateway has not confirmed yet pending, not ready nor active", () => {
    const pending: ClientReadinessInput = {
      ...ready,
      stateStatus: { kind: "pending", version: 4 },
    };
    expect(statusOf(pending).gateway_state).toBe("pending");
    expect(clientStanding(pending)).toBe("pending");
    // Something else missing wins: the client is not ready.
    expect(clientStanding({ ...pending, tariffSet: false })).toBe("not_ready");
    for (const stateStatus of [
      { kind: "under_floor", version: 4 },
      { kind: "needs_restart", version: 4, gatewayVersion: 9 },
    ] as const) {
      expect(statusOf({ ...ready, stateStatus }).gateway_state).toBe("missing");
    }
  });

  it("calls a client under its blocking threshold blocked, as the gateway does", () => {
    const atThreshold = {
      ...ready,
      client: { ...client, blockingThresholdHundredths: -500 },
      balanceHundredths: -500,
    };
    expect(statusOf(atThreshold).balance).toBe("ok");
    const under = { ...atThreshold, balanceHundredths: -501 };
    expect(statusOf(under).balance).toBe("missing");
    expect(clientStanding(under)).toBe("blocked");
  });

  it("calls a client under its alert threshold low, as the balance alerts do", () => {
    const low = { ...ready, balanceHundredths: 999 };
    expect(clientStanding(low)).toBe("low");
    expect(clientStanding({ ...ready, balanceHundredths: 1_000 })).toBe(
      "active",
    );
    // Blocked wins over low; low over a pending state.
    expect(clientStanding({ ...low, balanceHundredths: -1 })).toBe("blocked");
    expect(
      clientStanding({
        ...low,
        stateStatus: { kind: "pending", version: 4 },
      }),
    ).toBe("low");
  });

  it("counts the known cost of waiting calls, as the gateway does", () => {
    const waiting = { ...ready, balanceHundredths: 1_000 };
    expect(clientStanding({ ...waiting, waitingHundredths: 1 })).toBe("low");
    expect(clientStanding({ ...waiting, waitingHundredths: 1_001 })).toBe(
      "blocked",
    );
  });

  it("calls an inactive client inactive, whatever it lacks", () => {
    expect(
      clientStanding({ ...ready, client: { ...client, active: false } }),
    ).toBe("inactive");
  });
});

describe("appsOverview", () => {
  it("lists every app known to the gateway or to a client, its client, keys, last call and readiness", () => {
    const rows = appsOverview({
      clients: [{ ...client, apps: ["sample-app-prod", "sample-app-new"] }],
      appKeys: [
        appKey(1, "sample-app-prod"),
        appKey(2, "sample-app-prod", "2030-01-05T09:00:00.000Z"),
        appKey(3, "sample-app-prod"),
        appKey(4, "sample-app-loose"),
      ],
      signingKeys: [signingKey(1, "sample-app-prod")],
      lastCalls: new Map([["sample-app-prod", "2030-01-14T10:00:00.000Z"]]),
    });
    expect(rows).toEqual([
      {
        app: "sample-app-loose",
        client: null,
        activeAppKeys: 1,
        activeSigningKeys: 0,
        lastCallAt: null,
        ready: false,
      },
      {
        app: "sample-app-new",
        client: { id: 1, name: "Atelier Exemple" },
        activeAppKeys: 0,
        activeSigningKeys: 0,
        lastCallAt: null,
        ready: false,
      },
      {
        app: "sample-app-prod",
        client: { id: 1, name: "Atelier Exemple" },
        activeAppKeys: 2,
        activeSigningKeys: 1,
        lastCallAt: "2030-01-14T10:00:00.000Z",
        ready: true,
      },
    ]);
  });

  it("keeps an app whose keys are all revoked, with none active", () => {
    const rows = appsOverview({
      clients: [],
      appKeys: [appKey(1, "sample-app-old", "2030-01-05T09:00:00.000Z")],
      signingKeys: [],
      lastCalls: new Map(),
    });
    expect(rows).toMatchObject([
      { app: "sample-app-old", activeAppKeys: 0, ready: false },
    ]);
  });
});
