import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AppKeyLimits,
  appKeyLimitsSchema,
  appKeyListingsSchema,
  appSigningKeyListingsSchema,
  type ClientState,
  clientLiveBalancesSchema,
  clientStatesSchema,
  consumptionReportPageSchema,
  copyUsageListSchema,
  createSignedRequestVerifier,
  DEFAULT_APP_KEY_LIMITS,
  endedCallsPageSchema,
  gatewayAlertsSchema,
  generateRequestSigningKeys,
  INTERNAL_API_PATHS,
  monthUsageSchema,
  newAppKeySchema,
  priceListSchema,
  readRequestSigner,
  usageDaysSchema,
  usageMonthsSchema,
} from "@iamlucasb/metered-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LogLine } from "./gateway";
import {
  createGatewayAlertCounter,
  type GatewayAlertCounter,
} from "./gateway-alerts";
import { createInternalApi, type InternalApi } from "./internal-api";
import { openPriceLists, type PriceLists } from "./price-lists";
import { NO_USAGE, type Usage } from "./pricing";
import { openStore, type Store, type UsageRecord } from "./store";
import { TEST_PRICE_LIST } from "./testing/harness";

const COPY_A = "c8f2b6d4a1e94f0b9a7d3c5e2f1a0b9c";
const COPY_B = "Zx3_kQ-9mP2rT7vWaaaa";
const ATTEMPT_1 = "a1a1a1a1a1a1a1a1a1a1";
const ATTEMPT_2 = "a2a2a2a2a2a2a2a2a2a2";

/** A floor of −50 credits, and versions at most 1 000 above the one held. */
const CLIENT_STATE_RULES = {
  thresholdFloorHundredths: -5_000,
  maxVersionStep: 1_000,
};

const keys = generateRequestSigningKeys();
const signer = readRequestSigner(keys.privateKey);

let dir: string;
let store: Store;
let api: InternalApi;
let logs: LogLine[];
let priceLists: PriceLists;
let alerts: GatewayAlertCounter;

function record(
  at: string,
  fields: Partial<Omit<UsageRecord, "usage">> & { usage?: Partial<Usage> },
): UsageRecord {
  return {
    at,
    app: "sample-app",
    keyId: 1,
    copyRef: COPY_A,
    attemptRef: ATTEMPT_1,
    provider: "openai",
    operation: "responses",
    model: "text-model-a",
    status: 200,
    outcome: "completed",
    usageUnknown: false,
    durationMs: 1200,
    costMicroUsd: 1_000,
    priceListVersion: "test-1",
    ...fields,
    usage: { ...NO_USAGE, ...fields.usage },
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "metered-internal-"));
  store = openStore(join(dir, "gateway.sqlite"));
  priceLists = openPriceLists(
    join(dir, "gateway.sqlite"),
    TEST_PRICE_LIST,
  ).priceLists;
  logs = [];
  alerts = createGatewayAlertCounter();
  api = createInternalApi({
    store,
    priceLists,
    alerts,
    verifier: createSignedRequestVerifier(keys.publicKey),
    clientStateRules: CLIENT_STATE_RULES,
    log: (line) => logs.push(line),
  });
  store.recordUsage(
    record("2030-01-03T10:00:00.000Z", {
      usage: { inputTokens: 1000, outputTokens: 50 },
      costMicroUsd: 1_250_000,
    }),
  );
  store.recordUsage(
    record("2030-01-04T10:00:00.000Z", {
      attemptRef: ATTEMPT_2,
      usage: { inputTokens: 500, outputTokens: 25 },
      costMicroUsd: 2_500_000,
    }),
  );
  store.recordUsage(
    record("2030-01-05T10:00:00.000Z", {
      app: "other-app",
      copyRef: COPY_B,
      provider: "mistral",
      operation: "ocr",
      model: "ocr-model-new",
      usage: { units: 2 },
      costMicroUsd: null,
    }),
  );
  store.recordUsage(
    record("2030-01-06T10:00:00.000Z", {
      copyRef: "internal",
      attemptRef: "internal",
      status: 502,
      outcome: "upstream_error",
      costMicroUsd: 0,
    }),
  );
  store.recordUsage(
    record("2030-02-01T00:00:00.000Z", {
      status: 200,
      outcome: "aborted",
      costMicroUsd: 7,
    }),
  );
});

afterEach(() => {
  priceLists.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(
  path: string,
  init: { method?: string; body?: unknown; signed?: boolean } = {},
): Promise<Response> {
  const method = init.method ?? "GET";
  const url = `http://gateway.example${path}`;
  const body =
    init.body === undefined
      ? new Uint8Array()
      : new TextEncoder().encode(JSON.stringify(init.body));
  const headers: Record<string, string> =
    init.signed === false ? {} : signer.sign({ method, url, body });
  if (init.body !== undefined) headers["content-type"] = "application/json";
  return api.fetch(
    new Request(url, {
      method,
      headers,
      ...(method === "GET" ? {} : { body }),
    }),
  );
}

describe("internal API: signatures", () => {
  it("refuses an unsigned request, and logs why without any value", async () => {
    const response = await call(INTERNAL_API_PATHS.appKeys, { signed: false });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { type: "unsigned_request", message: "missing signature" },
    });
    expect(logs).toEqual([
      {
        level: "warn",
        msg: "internal request refused",
        status: 401,
        reason: "missing signature",
      },
    ]);
  });

  it("refuses a request signed with another key", async () => {
    const other = readRequestSigner(generateRequestSigningKeys().privateKey);
    const url = `http://gateway.example${INTERNAL_API_PATHS.appKeys}`;
    const response = await api.fetch(
      new Request(url, {
        headers: other.sign({ method: "GET", url, body: new Uint8Array() }),
      }),
    );
    expect(response.status).toBe(401);
  });

  it("answers 404 on an unknown path, signed or not", async () => {
    expect((await call("/v1/nothing")).status).toBe(404);
    expect((await call("/v1/nothing", { signed: false })).status).toBe(401);
  });
});

describe("internal API: gateway alerts", () => {
  it("answers the alerts counted since the gateway started, under its run's id, signed requests only", async () => {
    alerts.count({ kind: "call_refused", reason: "invalid_app_key" }, 3);
    alerts.count({ kind: "price_missing", provider: "openai", model: null });
    const response = await call(INTERNAL_API_PATHS.gatewayAlerts);
    expect(response.status).toBe(200);
    const read = gatewayAlertsSchema.parse(await response.json());
    expect(read).toEqual({
      runId: alerts.read().runId,
      startedAt: alerts.read().startedAt,
      counts: [
        { kind: "call_refused", reason: "invalid_app_key", count: 3 },
        { kind: "price_missing", provider: "openai", model: null, count: 1 },
      ],
    });
    expect(
      (await call(INTERNAL_API_PATHS.gatewayAlerts, { signed: false })).status,
    ).toBe(401);
  });
});

describe("internal API: rate limit", () => {
  it("refuses requests over the limit of the minute, and logs the first refusal only", async () => {
    let now = Date.UTC(2030, 0, 15, 12, 0, 0);
    api = createInternalApi({
      store,
      priceLists,
      alerts,
      verifier: createSignedRequestVerifier(keys.publicKey),
      clientStateRules: CLIENT_STATE_RULES,
      log: (line) => logs.push(line),
      requestsPerMinute: 3,
      now: () => now,
    });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      statuses.push((await call(INTERNAL_API_PATHS.priceList)).status);
    }
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    expect(logs).toEqual([
      {
        level: "warn",
        msg: "internal request refused",
        status: 429,
        reason: "rate limited",
      },
    ]);
    now += 60_000;
    expect((await call(INTERNAL_API_PATHS.priceList)).status).toBe(200);
  });
});

describe("internal API: usage", () => {
  it("lists the months with calls, newest first, with their totals", async () => {
    const response = await call(INTERNAL_API_PATHS.usageMonths);
    expect(response.status).toBe(200);
    expect(usageMonthsSchema.parse(await response.json())).toEqual([
      {
        month: "2030-02",
        calls: 1,
        callsWithoutPrice: 0,
        callsWithUnknownUsage: 0,
        failedCalls: 1,
        costMicroUsd: 7,
      },
      {
        month: "2030-01",
        calls: 4,
        callsWithoutPrice: 1,
        callsWithUnknownUsage: 0,
        failedCalls: 1,
        costMicroUsd: 3_750_000,
      },
    ]);
  });

  it("totals a month per app, provider and model", async () => {
    const response = await call(
      `${INTERNAL_API_PATHS.monthUsage}?month=2030-01`,
    );
    const usage = monthUsageSchema.parse(await response.json());
    expect(usage.month).toBe("2030-01");
    expect(usage.priceListVersions).toEqual(["test-1"]);
    expect(usage.rows).toEqual([
      {
        app: "other-app",
        provider: "mistral",
        model: "ocr-model-new",
        calls: 1,
        callsWithoutPrice: 1,
        callsWithUnknownUsage: 0,
        failedCalls: 0,
        costMicroUsd: 0,
        usage: { ...NO_USAGE, units: 2 },
      },
      {
        app: "sample-app",
        provider: "openai",
        model: "text-model-a",
        calls: 3,
        callsWithoutPrice: 0,
        callsWithUnknownUsage: 0,
        failedCalls: 1,
        costMicroUsd: 3_750_000,
        usage: { ...NO_USAGE, inputTokens: 1500, outputTokens: 75 },
      },
    ]);
  });

  it("refuses a month that is not YYYY-MM", async () => {
    const response = await call(
      `${INTERNAL_API_PATHS.monthUsage}?month=2030-13`,
    );
    expect(response.status).toBe(400);
  });

  it("totals a month per UTC day, oldest first, days without calls left out", async () => {
    const response = await call(
      `${INTERNAL_API_PATHS.usageDays}?month=2030-01`,
    );
    expect(response.status).toBe(200);
    expect(usageDaysSchema.parse(await response.json())).toEqual([
      {
        day: "2030-01-03",
        calls: 1,
        callsWithoutPrice: 0,
        callsWithUnknownUsage: 0,
        failedCalls: 0,
        costMicroUsd: 1_250_000,
      },
      {
        day: "2030-01-04",
        calls: 1,
        callsWithoutPrice: 0,
        callsWithUnknownUsage: 0,
        failedCalls: 0,
        costMicroUsd: 2_500_000,
      },
      {
        day: "2030-01-05",
        calls: 1,
        callsWithoutPrice: 1,
        callsWithUnknownUsage: 0,
        failedCalls: 0,
        costMicroUsd: 0,
      },
      {
        day: "2030-01-06",
        calls: 1,
        callsWithoutPrice: 0,
        callsWithUnknownUsage: 0,
        failedCalls: 1,
        costMicroUsd: 0,
      },
    ]);
  });

  it("answers the days of a month with counters and costs only, never a ref", async () => {
    const text = await (
      await call(`${INTERNAL_API_PATHS.usageDays}?month=2030-01`)
    ).text();
    expect(text).not.toContain(COPY_A);
    expect(text).not.toContain("sample-app");
    expect(text).not.toContain("text-model-a");
  });

  it("refuses the days of a month that is not YYYY-MM", async () => {
    const response = await call(`${INTERNAL_API_PATHS.usageDays}?month=2030`);
    expect(response.status).toBe(400);
  });

  it("lists a month's copies, newest first, with their attempts and cost", async () => {
    const response = await call(
      `${INTERNAL_API_PATHS.copyUsage}?month=2030-01`,
    );
    const list = copyUsageListSchema.parse(await response.json());
    expect(list.truncated).toBe(false);
    expect(list.copies.map((copy) => copy.copyRef)).toEqual([
      "internal",
      COPY_B,
      COPY_A,
    ]);
    expect(list.copies[2]).toEqual({
      copyRef: COPY_A,
      app: "sample-app",
      attempts: 2,
      calls: 2,
      callsWithoutPrice: 0,
      callsWithUnknownUsage: 0,
      failedCalls: 0,
      costMicroUsd: 3_750_000,
      firstCallAt: "2030-01-03T10:00:00.000Z",
      lastCallAt: "2030-01-04T10:00:00.000Z",
    });
  });

  it("finds copies by part of their ref, in every month", async () => {
    const response = await call(`${INTERNAL_API_PATHS.copyUsage}?ref=6d4a1e9`);
    const list = copyUsageListSchema.parse(await response.json());
    expect(list.copies).toHaveLength(1);
    expect(list.copies[0]).toMatchObject({ copyRef: COPY_A, calls: 3 });
  });

  it("refuses a ref search with characters no ref holds", async () => {
    const response = await call(
      `${INTERNAL_API_PATHS.copyUsage}?ref=${encodeURIComponent("a%")}`,
    );
    expect(response.status).toBe(400);
  });

  it("serves the month summary exactly as `usage:summary` prints it", async () => {
    const response = await call(
      `${INTERNAL_API_PATHS.usageSummary}?month=2030-01`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain(
      "text/tab-separated-values",
    );
    const text = await response.text();
    expect(text).toContain(
      "openai\ttext-model-a\t3\t0\t0\t1500\t0\t0\t75\t0\t3.750000",
    );
    expect(text).toContain("Price list versions: test-1");
    expect(text).not.toContain(COPY_A);
  });
});

describe("internal API: ended calls", () => {
  const read = async (query: string) => {
    const response = await call(`${INTERNAL_API_PATHS.endedCalls}${query}`);
    expect(response.status).toBe(200);
    return endedCallsPageSchema.parse(await response.json());
  };

  it("totals the calls ended after a usage record per app and copy ref, counters and cost only", async () => {
    const page = await read("?after=0");
    expect(page).toEqual({
      throughUsageId: store.lastUsageId(),
      more: false,
      copies: [
        {
          app: "other-app",
          copyRef: COPY_B,
          completedCalls: 1,
          costMicroUsd: 0,
          completedCallsWithUnknownCost: 1,
          failedCalls: 0,
          lastEndedAt: "2030-01-05T10:00:00.000Z",
        },
        {
          app: "sample-app",
          copyRef: COPY_A,
          completedCalls: 2,
          costMicroUsd: 3_750_000,
          completedCallsWithUnknownCost: 0,
          failedCalls: 1,
          lastEndedAt: "2030-02-01T00:00:00.000Z",
        },
        {
          app: "sample-app",
          copyRef: "internal",
          completedCalls: 0,
          costMicroUsd: 0,
          completedCallsWithUnknownCost: 0,
          failedCalls: 1,
          lastEndedAt: "2030-01-06T10:00:00.000Z",
        },
      ],
    });
    expect(await read(`?after=${page.throughUsageId}`)).toEqual({
      throughUsageId: page.throughUsageId,
      copies: [],
      more: false,
    });
  });

  it("starts a first reader at the last record, without any call", async () => {
    expect(await read("")).toEqual({
      throughUsageId: store.lastUsageId(),
      copies: [],
      more: false,
    });
  });

  it("refuses a cursor that is not a whole number", async () => {
    for (const query of ["?after=x", "?after=-1", "?after=1.5"]) {
      const response = await call(`${INTERNAL_API_PATHS.endedCalls}${query}`);
      expect(response.status).toBe(400);
    }
  });
});

describe("internal API: app keys", () => {
  it("creates a key, shows it once, and the gateway knows its app", async () => {
    const response = await call(INTERNAL_API_PATHS.appKeys, {
      method: "POST",
      body: { app: "sample-app-preprod" },
    });
    expect(response.status).toBe(201);
    const created = newAppKeySchema.parse(await response.json());
    expect(created.app).toBe("sample-app-preprod");
    expect(store.appOfKey(created.key)).toEqual({
      keyId: created.id,
      app: "sample-app-preprod",
    });
    const listed = await (await call(INTERNAL_API_PATHS.appKeys)).text();
    expect(appKeyListingsSchema.parse(JSON.parse(listed))).toEqual([
      expect.objectContaining({ id: created.id, revokedAt: null }),
    ]);
    expect(listed).not.toContain(created.key);
  });

  it("refuses an app name that is not a short slug", async () => {
    const response = await call(INTERNAL_API_PATHS.appKeys, {
      method: "POST",
      body: { app: "Some App!" },
    });
    expect(response.status).toBe(400);
  });

  it("revokes a key: the gateway no longer knows it", async () => {
    const { id, key } = store.addAppKey("sample-app");
    const response = await call(INTERNAL_API_PATHS.revokeAppKey(id), {
      method: "POST",
    });
    expect(response.status).toBe(200);
    expect(store.appOfKey(key)).toBeNull();
  });

  it("logs each key added and revoked through the API, without the key", async () => {
    const created = newAppKeySchema.parse(
      await (
        await call(INTERNAL_API_PATHS.appKeys, {
          method: "POST",
          body: { app: "sample-app" },
        })
      ).json(),
    );
    await call(INTERNAL_API_PATHS.revokeAppKey(created.id), {
      method: "POST",
    });
    expect(logs).toEqual([
      {
        level: "info",
        msg: "app key added",
        keyId: created.id,
        app: "sample-app",
        origin: "internal-api",
      },
      {
        level: "info",
        msg: "app key revoked",
        keyId: created.id,
        app: "sample-app",
        origin: "internal-api",
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(created.key);
  });

  it("answers 404 when no active key has the id", async () => {
    const response = await call(INTERNAL_API_PATHS.revokeAppKey(999), {
      method: "POST",
    });
    expect(response.status).toBe(404);
  });

  it("refuses admin as an app name", async () => {
    const response = await call(INTERNAL_API_PATHS.appKeys, {
      method: "POST",
      body: { app: "admin" },
    });
    expect(response.status).toBe(400);
    expect(store.listAppKeys()).toEqual([]);
  });
});

describe("internal API: app key limits", () => {
  const limits: AppKeyLimits = {
    ...DEFAULT_APP_KEY_LIMITS,
    safetyCapPerDayMicroUsd: 5_000_000,
    operations: ["mistral/ocr"],
    models: ["mistral/example-ocr-model"],
  };

  it("serves a key's limits, the defaults until it is given its own", async () => {
    const { id } = store.addAppKey("sample-app");
    const response = await call(INTERNAL_API_PATHS.appKeyLimits(id));
    expect(response.status).toBe(200);
    expect(appKeyLimitsSchema.parse(await response.json())).toEqual(
      DEFAULT_APP_KEY_LIMITS,
    );
  });

  it("replaces a key's limits, and logs them", async () => {
    const { id } = store.addAppKey("sample-app");
    const response = await call(INTERNAL_API_PATHS.appKeyLimits(id), {
      method: "PUT",
      body: limits,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(limits);
    expect(store.appKeyLimits(id)).toEqual(limits);
    expect(logs).toEqual([
      {
        level: "info",
        msg: "app key limits set",
        keyId: id,
        app: "sample-app",
        origin: "internal-api",
        safetyCapPerDayMicroUsd: 5_000_000,
        safetyCapPer30DaysMicroUsd: 200_000_000,
        reservedCostPerCallMicroUsd: 1_000_000,
        operations: "mistral/ocr",
        models: "mistral/example-ocr-model",
        allowUnpricedModels: false,
      },
    ]);
  });

  it("refuses limits that do not follow the schema, changing nothing", async () => {
    const { id } = store.addAppKey("sample-app");
    const { allowUnpricedModels: _missing, ...partial } = limits;
    for (const body of [partial, { ...limits, safetyCapPerDayMicroUsd: 0.5 }]) {
      const response = await call(INTERNAL_API_PATHS.appKeyLimits(id), {
        method: "PUT",
        body,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: {
          type: "invalid_limits",
          message: "Limits do not follow the schema.",
        },
      });
    }
    expect(store.appKeyLimits(id)).toEqual(DEFAULT_APP_KEY_LIMITS);
  });

  it("lists each active key with its limits and what it spent against its caps", async () => {
    const { id: revoked } = store.addAppKey("old-app");
    store.revokeAppKey(revoked);
    const { id } = store.addAppKey("sample-app");
    store.setAppKeyLimits(id, limits);
    const hoursAgo = (hours: number) =>
      new Date(Date.now() - hours * 3_600_000).toISOString();
    store.recordUsage(
      record(hoursAgo(1), { keyId: id, costMicroUsd: 400_000 }),
    );
    // Of unknown cost: counted at the reserved cost, as the caps count it.
    store.recordUsage(record(hoursAgo(48), { keyId: id, costMicroUsd: null }));
    const listed = appKeyListingsSchema.parse(
      await (await call(INTERNAL_API_PATHS.appKeys)).json(),
    );
    expect(listed.find((key) => key.id === id)).toMatchObject({
      limits,
      spend: { lastDayMicroUsd: 400_000, last30DaysMicroUsd: 1_400_000 },
    });
    expect(listed.find((key) => key.id === revoked)).toMatchObject({
      limits: null,
      spend: null,
    });
  });

  it("answers 404 for a revoked or unknown key", async () => {
    const { id } = store.addAppKey("sample-app");
    store.revokeAppKey(id);
    for (const path of [
      INTERNAL_API_PATHS.appKeyLimits(id),
      INTERNAL_API_PATHS.appKeyLimits(999),
    ]) {
      expect((await call(path)).status).toBe(404);
      expect((await call(path, { method: "PUT", body: limits })).status).toBe(
        404,
      );
    }
  });
});

describe("internal API: price list", () => {
  it("serves the price list the gateway prices calls with", async () => {
    const response = await call(INTERNAL_API_PATHS.priceList);
    expect(priceListSchema.parse(await response.json())).toEqual(
      TEST_PRICE_LIST,
    );
  });

  const approved = { ...TEST_PRICE_LIST, version: "approved-2" };

  it("activates a list the admin approved, prices with it at once, and logs it", async () => {
    const response = await call(INTERNAL_API_PATHS.priceList, {
      method: "POST",
      body: approved,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ version: "approved-2" });
    expect(priceLists.pricer.version).toBe("approved-2");
    const served = await call(INTERNAL_API_PATHS.priceList);
    expect(priceListSchema.parse(await served.json()).version).toBe(
      "approved-2",
    );
    expect(logs).toEqual([
      {
        level: "info",
        msg: "price list activated",
        priceListVersion: "approved-2",
        pricesToConfirm: 5,
        origin: "internal-api",
      },
    ]);
  });

  it("refuses other prices under a version the gateway holds", async () => {
    await call(INTERNAL_API_PATHS.priceList, {
      method: "POST",
      body: approved,
    });
    const changed = {
      ...approved,
      models: approved.models.map((model) => ({ ...model, toConfirm: false })),
    };
    const response = await call(INTERNAL_API_PATHS.priceList, {
      method: "POST",
      body: changed,
    });
    expect(response.status).toBe(409);
    expect(priceLists.active()).toEqual(approved);
  });

  it("refuses a list that does not follow the schema", async () => {
    const response = await call(INTERNAL_API_PATHS.priceList, {
      method: "POST",
      body: { ...approved, currency: "EUR" },
    });
    expect(response.status).toBe(400);
    expect(priceLists.pricer.version).toBe(TEST_PRICE_LIST.version);
  });
});

describe("internal API: consumption reports", () => {
  const REPORTED_AT = "2030-01-05T09:00:01.000Z";
  /** The first report's id: its time in microseconds. */
  const FIRST_ID = Date.parse(REPORTED_AT) * 1000;

  function reportCopy(copyRef: string, attemptRef: string) {
    return store.recordConsumptionReport(
      "sample-app",
      { copyRef, attemptRef, finishedAt: "2030-01-05T09:00:00Z" },
      REPORTED_AT,
    );
  }

  it("lists the reports after an id, oldest first, page by page", async () => {
    store.recordUsage(
      record("2030-01-05T08:00:00.000Z", { copyRef: "Zx3_kQ-9mP2rT7vWbbbb" }),
    );
    reportCopy(COPY_A, ATTEMPT_2);
    reportCopy("Zx3_kQ-9mP2rT7vWbbbb", ATTEMPT_1);
    const first = consumptionReportPageSchema.parse(
      await (
        await call(`${INTERNAL_API_PATHS.consumptionReports}?after=0&limit=1`)
      ).json(),
    );
    expect(first.more).toBe(true);
    expect(first.reports).toEqual([
      {
        id: FIRST_ID,
        app: "sample-app",
        copyRef: COPY_A,
        attemptRef: ATTEMPT_2,
        finishedAt: "2030-01-05T09:00:00.000Z",
        reportedAt: "2030-01-05T09:00:01.000Z",
        costMicroUsd: 2_500_000,
        calls: 1,
        callsWithUnknownCost: 0,
      },
    ]);
    const rest = consumptionReportPageSchema.parse(
      await (
        await call(`${INTERNAL_API_PATHS.consumptionReports}?after=${FIRST_ID}`)
      ).json(),
    );
    expect(rest.more).toBe(false);
    expect(rest.reports.map((report) => report.id)).toEqual([FIRST_ID + 1]);
  });

  it("refuses a cursor that is not a number", async () => {
    const response = await call(
      `${INTERNAL_API_PATHS.consumptionReports}?after=x`,
    );
    expect(response.status).toBe(400);
  });

  it("takes the debits of the reports, for the apps' statements", async () => {
    reportCopy(COPY_A, ATTEMPT_2);
    const response = await call(INTERNAL_API_PATHS.consumptionDebits, {
      method: "POST",
      body: {
        debits: [
          { reportId: FIRST_ID, debitedHundredths: 412, refunded: false },
          { reportId: 99, debitedHundredths: 1, refunded: false },
        ],
      },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ recorded: 1, refused: 0 });
    expect(store.statement("sample-app", "2030-01").lines).toMatchObject([
      { copyRef: COPY_A, debitedHundredths: 412 },
    ]);
  });

  it("takes the copy's debits so far as they change, a later debit after a refund included", async () => {
    reportCopy(COPY_A, ATTEMPT_2);
    const send = async (debitedHundredths: number, refunded: boolean) =>
      (
        await call(INTERNAL_API_PATHS.consumptionDebits, {
          method: "POST",
          body: {
            debits: [{ reportId: FIRST_ID, debitedHundredths, refunded }],
          },
        })
      ).json();
    expect(await send(412, false)).toEqual({ recorded: 1, refused: 0 });
    expect(await send(412, false)).toEqual({ recorded: 1, refused: 0 });
    // The copy's later calls debited at the next sync (ADR 0039).
    expect(await send(530, false)).toEqual({ recorded: 1, refused: 0 });
    expect(await send(530, true)).toEqual({ recorded: 1, refused: 0 });
    expect(store.statement("sample-app", "2030-01").lines).toMatchObject([
      { debitedHundredths: 530, refunded: true },
    ]);
    // Redone after its refund: its new calls debited.
    expect(await send(120, false)).toEqual({ recorded: 1, refused: 0 });
    expect(store.statement("sample-app", "2030-01").lines).toMatchObject([
      { debitedHundredths: 120, refunded: false },
    ]);
  });

  it("refuses debits that do not follow the schema", async () => {
    const response = await call(INTERNAL_API_PATHS.consumptionDebits, {
      method: "POST",
      body: { debits: [{ reportId: 1, debitedHundredths: 0.5 }] },
    });
    expect(response.status).toBe(400);
  });

  it("replaces the apps' balances with the admin's", async () => {
    const send = (balances: object[]) =>
      call(INTERNAL_API_PATHS.creditBalances, {
        method: "POST",
        body: { asOf: "2030-01-05T10:00:00.000Z", balances },
      });
    expect(
      (
        await send([
          {
            app: "sample-app",
            balanceHundredths: -150,
            lowBalanceThresholdHundredths: 1_000,
          },
          {
            app: "other-app",
            balanceHundredths: 10,
            lowBalanceThresholdHundredths: 0,
          },
        ])
      ).status,
    ).toBe(200);
    expect(store.creditBalance("sample-app")).toMatchObject({
      balanceHundredths: -150,
      asOf: "2030-01-05T10:00:00.000Z",
    });
    const send2 = (asOf: string, balanceHundredths: number) =>
      call(INTERNAL_API_PATHS.creditBalances, {
        method: "POST",
        body: {
          asOf,
          balances: [
            {
              app: "sample-app",
              balanceHundredths,
              lowBalanceThresholdHundredths: 1_000,
            },
          ],
        },
      });
    expect((await send2("2030-01-05T10:01:00.000Z", 50)).status).toBe(200);
    expect(store.creditBalance("other-app")).toBeNull();
    expect(store.creditBalance("sample-app")?.balanceHundredths).toBe(50);
  });

  it("never lets an older set of balances replace a newer one", async () => {
    const send = (asOf: string, balanceHundredths: number) =>
      call(INTERNAL_API_PATHS.creditBalances, {
        method: "POST",
        body: {
          asOf,
          balances: [
            {
              app: "sample-app",
              balanceHundredths,
              lowBalanceThresholdHundredths: 0,
            },
          ],
        },
      });
    // Two sends race: the newer one lands first, the older one after.
    const [newer, older] = await Promise.all([
      send("2030-01-05T10:00:30.000Z", 200),
      Bun.sleep(1).then(() => send("2030-01-05T10:00:00.000Z", 900)),
    ]);
    expect(newer.status).toBe(200);
    expect(older.status).toBe(409);
    expect(await older.json()).toMatchObject({
      error: { type: "stale_balances" },
    });
    const same = await send("2030-01-05T10:00:30.000Z", 300);
    expect(same.status).toBe(409);
    expect(store.creditBalance("sample-app")).toMatchObject({
      balanceHundredths: 200,
      asOf: "2030-01-05T10:00:30.000Z",
    });
  });

  it("keeps the date of an empty set of balances, so an older one cannot come back", async () => {
    const send = (asOf: string, balances: object[]) =>
      call(INTERNAL_API_PATHS.creditBalances, {
        method: "POST",
        body: { asOf, balances },
      });
    await send("2030-01-05T10:00:00.000Z", [
      {
        app: "sample-app",
        balanceHundredths: 5,
        lowBalanceThresholdHundredths: 0,
      },
    ]);
    expect((await send("2030-01-05T11:00:00.000Z", [])).status).toBe(200);
    expect(store.creditBalance("sample-app")).toBeNull();
    const stale = await send("2030-01-05T10:30:00.000Z", [
      {
        app: "sample-app",
        balanceHundredths: 5,
        lowBalanceThresholdHundredths: 0,
      },
    ]);
    expect(stale.status).toBe(409);
    expect(store.creditBalance("sample-app")).toBeNull();
  });
});

describe("internal API: app signing keys", () => {
  const appKey = generateRequestSigningKeys().publicKey;

  it("registers an app's public key, lists it, and revokes it", async () => {
    const created = await call(INTERNAL_API_PATHS.appSigningKeys, {
      method: "POST",
      body: { app: "sample-app", publicKey: appKey },
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ id: 1, app: "sample-app" });
    expect(store.appSigningKeys("sample-app")).toEqual([appKey]);
    const listed = appSigningKeyListingsSchema.parse(
      await (await call(INTERNAL_API_PATHS.appSigningKeys)).json(),
    );
    expect(listed).toMatchObject([
      { id: 1, app: "sample-app", publicKey: appKey, revokedAt: null },
    ]);
    const revoked = await call(INTERNAL_API_PATHS.revokeAppSigningKey(1), {
      method: "POST",
    });
    expect(revoked.status).toBe(200);
    expect(store.appSigningKeys("sample-app")).toEqual([]);
    const again = await call(INTERNAL_API_PATHS.revokeAppSigningKey(1), {
      method: "POST",
    });
    expect(again.status).toBe(404);
  });

  it("refuses a key that is not an Ed25519 public key", async () => {
    for (const publicKey of [keys.privateKey, "A".repeat(60), "not a key"]) {
      const response = await call(INTERNAL_API_PATHS.appSigningKeys, {
        method: "POST",
        body: { app: "sample-app", publicKey },
      });
      expect(response.status).toBe(400);
    }
    expect(store.listAppSigningKeys()).toEqual([]);
  });
});

describe("internal API: client states", () => {
  const state = (fields: Partial<ClientState> = {}): ClientState => ({
    clientId: 1,
    version: 1,
    balanceHundredths: 10_000,
    blockingThresholdHundredths: -500,
    rateHundredthsPerMillionUsd: 400_000_000,
    apps: ["sample-app"],
    ...fields,
  });
  const send = (body: unknown) =>
    call(INTERNAL_API_PATHS.clientStates, { method: "POST", body });

  it("keeps each client's state, serves them, and logs each one received with its version only", async () => {
    const first = await send(state());
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ clientId: 1, version: 1 });
    await send(state({ clientId: 2, apps: ["other-app"], version: 3 }));
    const held = clientStatesSchema.parse(
      await (await call(INTERNAL_API_PATHS.clientStates)).json(),
    );
    expect(held).toEqual([
      state(),
      state({ clientId: 2, apps: ["other-app"], version: 3 }),
    ]);
    expect(logs).toEqual([
      {
        level: "info",
        msg: "client state received",
        clientId: 1,
        version: 1,
      },
      {
        level: "info",
        msg: "client state received",
        clientId: 2,
        version: 3,
      },
    ]);
  });

  it("keeps the last usage record a state's balance debited, and serves it back", async () => {
    const debited = state({ debitedThroughUsageId: store.lastUsageId() });
    expect((await send(debited)).status).toBe(200);
    expect(
      clientStatesSchema.parse(
        await (await call(INTERNAL_API_PATHS.clientStates)).json(),
      ),
    ).toEqual([debited]);
  });

  it("serves each client's live balance, as counted before each call, numbers only", async () => {
    await send(state());
    await send(state({ clientId: 2, apps: ["other-app"], version: 3 }));
    // 30 dollars at 4 credits a dollar since the state: 120 credits.
    store.recordUsage(
      record("2030-02-02T10:00:00.000Z", { costMicroUsd: 30_000_000 }),
    );
    const answer = await call(INTERNAL_API_PATHS.clientLiveBalances);
    expect(answer.status).toBe(200);
    expect(clientLiveBalancesSchema.parse(await answer.json())).toEqual([
      {
        clientId: 1,
        version: 1,
        balanceHundredths: -2_000,
        thresholdHundredths: -500,
        blocked: true,
        asOf: expect.any(String),
      },
      {
        clientId: 2,
        version: 3,
        balanceHundredths: 10_000,
        thresholdHundredths: -500,
        blocked: false,
        asOf: expect.any(String),
      },
    ]);
    expect(
      (await call(INTERNAL_API_PATHS.clientLiveBalances, { signed: false }))
        .status,
    ).toBe(401);
  });

  it("refuses an older or an equal version, keeps the state held, and answers with it", async () => {
    await send(state({ version: 4, balanceHundredths: 200 }));
    logs.length = 0;
    // A delayed send, then a replay of the same version with another body.
    for (const version of [3, 4]) {
      const refused = await send(state({ version, balanceHundredths: 900 }));
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({
        error: {
          type: "stale_client_state",
          message: "The gateway holds this version or a newer one.",
        },
        held: state({ version: 4, balanceHundredths: 200 }),
      });
    }
    expect(store.clientStates()).toEqual([
      state({ version: 4, balanceHundredths: 200 }),
    ]);
    expect(logs).toEqual([
      {
        level: "warn",
        msg: "client state refused",
        clientId: 1,
        version: 3,
        heldVersion: 4,
        reason: "stale version",
      },
      {
        level: "warn",
        msg: "client state refused",
        clientId: 1,
        version: 4,
        heldVersion: 4,
        reason: "stale version",
      },
    ]);
  });

  it("refuses a version too far above the one held, and logs it, so a forged one cannot lock the admin out", async () => {
    await send(state({ version: 10 }));
    logs.length = 0;
    const forged = await send(state({ version: 10 + 1_001 }));
    expect(forged.status).toBe(409);
    expect(await forged.json()).toEqual({
      error: {
        type: "version_step_too_large",
        message: "The version is too far above the one the gateway holds.",
      },
      held: state({ version: 10 }),
    });
    // A first state counts from 0.
    const first = await send(state({ clientId: 2, version: 1_001 }));
    expect(first.status).toBe(409);
    expect(await first.json()).toMatchObject({ held: null });
    expect(logs).toEqual([
      {
        level: "warn",
        msg: "client state refused",
        clientId: 1,
        version: 1_011,
        heldVersion: 10,
        reason: "version step too large",
      },
      {
        level: "warn",
        msg: "client state refused",
        clientId: 2,
        version: 1_001,
        heldVersion: null,
        reason: "version step too large",
      },
    ]);
    expect((await send(state({ version: 10 + 1_000 }))).status).toBe(200);
    expect(store.clientStates()).toEqual([state({ version: 1_010 })]);
  });

  it("refuses a threshold under the floor, and logs it, keeping the state held", async () => {
    await send(state({ blockingThresholdHundredths: -5_000 }));
    logs.length = 0;
    const refused = await send(
      state({ version: 2, blockingThresholdHundredths: -5_001 }),
    );
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({
      error: {
        type: "threshold_under_floor",
        message: "The threshold is under the gateway's floor.",
      },
      thresholdFloorHundredths: -5_000,
    });
    expect(store.clientStates()).toEqual([
      state({ blockingThresholdHundredths: -5_000 }),
    ]);
    expect(logs).toEqual([
      {
        level: "warn",
        msg: "client state refused",
        clientId: 1,
        version: 2,
        heldVersion: 1,
        reason: "threshold under floor",
      },
    ]);
  });

  it("keeps each state as sent, an app named by two clients included", async () => {
    // An app moving from one client to another, the second state first.
    await send(state({ clientId: 2, apps: ["other-app"] }));
    await send(state({ apps: ["other-app", "sample-app"] }));
    expect(store.clientStates()).toEqual([
      state({ apps: ["other-app", "sample-app"] }),
      state({ clientId: 2, apps: ["other-app"] }),
    ]);
  });

  it("refuses an old state as stale, whatever its threshold", async () => {
    await send(state({ version: 2 }));
    const replayed = await send(
      state({ version: 1, blockingThresholdHundredths: -9_000 }),
    );
    expect(replayed.status).toBe(409);
  });

  it("refuses a state that does not follow the schema", async () => {
    for (const body of [
      { ...state(), rateHundredthsPerMillionUsd: 0 },
      { ...state(), version: 0 },
      { ...state(), balanceHundredths: 1.5 },
      { ...state(), apps: ["admin"] },
      { ...state(), apps: ["sample-app", "sample-app"] },
      { ...state(), note: "anything" },
    ]) {
      expect((await send(body)).status).toBe(400);
    }
    expect(store.clientStates()).toEqual([]);
  });
});
