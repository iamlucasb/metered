import {
  CONSUMPTION_API_PATHS,
  consumptionReceiptSchema,
  creditBalanceSchema,
  DEFAULT_APP_KEY_LIMITS,
  generateRequestSigningKeys,
  readBalanceHeaders,
  readRequestSigner,
  statementSchema,
} from "@iamlucasb/metered-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createConsumptionApi } from "./consumption-api";
import { NO_USAGE } from "./pricing";
import type { UsageRecord } from "./store";
import { fixture, startGateway, type TestGateway } from "./testing/harness";
import { expectMeteredError } from "./testing/metered-error-assertions";

const COPY = "c8f2b6d4a1e94f0b9a7d3c5e2f1a0b9c";
const FIRST_ATTEMPT = "a1a1a1a1a1a1a1a1a1a1";
const LAST_ATTEMPT = "a2a2a2a2a2a2a2a2a2a2";
const REPORT = {
  copyRef: COPY,
  attemptRef: LAST_ATTEMPT,
  finishedAt: "2030-01-15T10:00:00Z",
};

const appKeys = generateRequestSigningKeys();
const appSigner = readRequestSigner(appKeys.privateKey, "sample-app");

let gateway: TestGateway;

function call(at: string, fields: Partial<UsageRecord>): UsageRecord {
  return {
    at,
    app: "sample-app",
    keyId: 1,
    copyRef: COPY,
    attemptRef: LAST_ATTEMPT,
    provider: "openai",
    operation: "responses",
    model: "example-openai-text-model",
    status: 200,
    outcome: "completed",
    durationMs: 900,
    usage: NO_USAGE,
    usageUnknown: false,
    costMicroUsd: 1_000,
    priceListVersion: "test-2030-01-01",
    ...fields,
  };
}

beforeEach(() => {
  gateway = startGateway();
  gateway.store.addAppSigningKey("sample-app", appKeys.publicKey);
  gateway.store.recordUsage(
    call("2030-01-15T09:00:00.000Z", {
      attemptRef: FIRST_ATTEMPT,
      costMicroUsd: 500_000,
    }),
  );
  gateway.store.recordUsage(
    call("2030-01-15T09:50:00.000Z", { costMicroUsd: 1_250_000 }),
  );
  gateway.store.recordUsage(
    call("2030-01-15T09:55:00.000Z", {
      provider: "gemini",
      model: "example-gemini-unpriced-model",
      costMicroUsd: null,
    }),
  );
});

afterEach(() => gateway.stop());

/** A request of the app: its app key and its signature. */
function signedRequest(
  method: "GET" | "POST",
  path: string,
  init: {
    body?: string;
    headers?: Record<string, string>;
    signer?: typeof appSigner | null;
  } = {},
): Promise<Response> {
  const url = `${gateway.url}${path}`;
  const body = new TextEncoder().encode(init.body ?? "");
  const signer = init.signer === undefined ? appSigner : init.signer;
  return fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${gateway.key}`,
      ...(method === "POST" && { "content-type": "application/json" }),
      ...signer?.sign({ method, url, body }),
      ...init.headers,
    },
    ...(method === "POST" && { body }),
  });
}

function report(
  value: object = REPORT,
  headers: Record<string, string> = { "Idempotency-Key": COPY },
) {
  return signedRequest("POST", CONSUMPTION_API_PATHS.consumptions, {
    body: JSON.stringify(value),
    headers,
  });
}

describe("consumption reports", () => {
  it("records a finished copy with the cost of its reported attempt's calls only", async () => {
    const response = await report();
    expect(response.status).toBe(201);
    const receipt = consumptionReceiptSchema.parse(await response.json());
    expect(receipt).toMatchObject({
      copyRef: COPY,
      attemptRef: LAST_ATTEMPT,
      finishedAt: "2030-01-15T10:00:00.000Z",
    });
    const { reports } = gateway.store.consumptionReports({
      after: 0,
      limit: 10,
    });
    // 1.25 USD of the last attempt; the first attempt's 0.50 USD stays out.
    expect(reports).toEqual([
      {
        id: Date.parse(receipt.reportedAt) * 1000,
        app: "sample-app",
        copyRef: COPY,
        attemptRef: LAST_ATTEMPT,
        finishedAt: "2030-01-15T10:00:00.000Z",
        reportedAt: receipt.reportedAt,
        costMicroUsd: 1_250_000,
        calls: 2,
        callsWithUnknownCost: 1,
      },
    ]);
  });

  it("freezes the cost when the report comes: later calls stay out", async () => {
    await report();
    gateway.store.recordUsage(
      call("2030-01-15T10:05:00.000Z", { costMicroUsd: 9_000_000 }),
    );
    await report();
    const { reports } = gateway.store.consumptionReports({
      after: 0,
      limit: 10,
    });
    expect(reports.map((r) => r.costMicroUsd)).toEqual([1_250_000]);
  });

  it("answers a replay with the same status and body, and keeps one report", async () => {
    const first = await report();
    const firstBody = await first.text();
    const replay = await report({
      ...REPORT,
      finishedAt: "2030-01-15T10:00:00.000Z",
    });
    expect(replay.status).toBe(first.status);
    expect(await replay.text()).toBe(firstBody);
    expect(
      gateway.store.consumptionReports({ after: 0, limit: 10 }).reports,
    ).toHaveLength(1);
  });

  it("refuses with 409 the same copy reported with another attempt or time", async () => {
    await report();
    for (const changed of [
      { ...REPORT, attemptRef: FIRST_ATTEMPT },
      { ...REPORT, finishedAt: "2030-01-15T11:00:00Z" },
    ]) {
      const response = await report(changed);
      await expectMeteredError(
        response,
        gateway.logs,
        409,
        "idempotency_key_reused",
      );
    }
  });

  it("refuses with 422 a report of an attempt without any call, and records nothing", async () => {
    const response = await report(
      {
        ...REPORT,
        copyRef: "c0000000000000000000000000000000",
        attemptRef: "a3a3a3a3a3a3a3a3a3a3",
      },
      { "Idempotency-Key": "c0000000000000000000000000000000" },
    );
    await expectMeteredError(
      response,
      gateway.logs,
      422,
      "attempt_without_calls",
    );
    expect(
      gateway.store.consumptionReports({ after: 0, limit: 10 }).reports,
    ).toEqual([]);
  });

  it("refuses a report whose body is larger than its stated length allows, even sent in chunks", async () => {
    const url = `${gateway.url}${CONSUMPTION_API_PATHS.consumptions}`;
    const big = new TextEncoder().encode(
      JSON.stringify({ ...REPORT, padding: "x".repeat(32 * 1024) }),
    );
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${gateway.key}`,
        "content-type": "application/json",
        "Idempotency-Key": COPY,
        ...appSigner.sign({ method: "POST", url, body: big }),
      },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(big);
          controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    await expectMeteredError(response, gateway.logs, 413, "request_too_large");
  });

  it("needs the copy ref as idempotency key", async () => {
    for (const headers of [{}, { "Idempotency-Key": FIRST_ATTEMPT }]) {
      const response = await report(REPORT, headers);
      await expectMeteredError(
        response,
        gateway.logs,
        400,
        "invalid_idempotency_key",
      );
    }
  });

  it("refuses a report with anything but refs and a time, naming no value", async () => {
    const response = await report({ ...REPORT, label: "A learner's copy" });
    const body = await expectMeteredError(
      response,
      gateway.logs,
      400,
      "invalid_consumption_report",
    );
    expect(JSON.stringify(body)).not.toContain("learner");
    expect(JSON.stringify(gateway.logs)).not.toContain("learner");
    expect(
      gateway.store.consumptionReports({ after: 0, limit: 10 }).reports,
    ).toEqual([]);
  });

  it("logs the report with refs and cost only", async () => {
    await report();
    const line = gateway.logs.find((l) => l.msg === "consumption reported");
    expect(line).toEqual({
      level: "info",
      msg: "consumption reported",
      app: "sample-app",
      copyRef: COPY,
      attemptRef: LAST_ATTEMPT,
      costMicroUsd: 1_250_000,
      calls: 2,
      replayed: false,
    });
  });
});

describe("the app's signature", () => {
  it("refuses a request without the app's signature", async () => {
    const response = await signedRequest("GET", CONSUMPTION_API_PATHS.balance, {
      signer: null,
    });
    await expectMeteredError(response, gateway.logs, 401, "unsigned_request");
  });

  it("refuses a signature by another app's key, even a registered one", async () => {
    const other = generateRequestSigningKeys();
    gateway.store.addAppSigningKey("other-app", other.publicKey);
    for (const signer of [
      readRequestSigner(other.privateKey, "other-app"),
      readRequestSigner(other.privateKey, "sample-app"),
    ]) {
      const response = await signedRequest(
        "GET",
        CONSUMPTION_API_PATHS.balance,
        { signer },
      );
      expect(response.status).toBe(401);
    }
  });

  it("refuses a revoked signing key", async () => {
    const [listed] = gateway.store.listAppSigningKeys();
    gateway.store.revokeAppSigningKey(listed?.id ?? 0);
    const response = await report();
    await expectMeteredError(response, gateway.logs, 401, "unsigned_request");
  });

  it("refuses a request replayed to a gateway restarted on the same store, even in the same second", async () => {
    const at = Date.now();
    const url = `${gateway.url}${CONSUMPTION_API_PATHS.balance}`;
    const headers = {
      authorization: `Bearer ${gateway.key}`,
      ...appSigner.sign({ method: "GET", url, body: new Uint8Array() }, at),
    };
    expect((await fetch(url, { headers })).status).toBe(200);
    const restarted = createConsumptionApi({
      store: gateway.store,
      log: () => {},
      now: () => at,
    });
    const replay = await restarted.fetch(new Request(url, { headers }));
    expect(replay.status).toBe(401);
  });

  it("refuses a request without a valid app key, signed or not", async () => {
    const response = await signedRequest("GET", CONSUMPTION_API_PATHS.balance, {
      headers: { authorization: `Bearer mtr_${"x".repeat(43)}` },
    });
    await expectMeteredError(response, gateway.logs, 401, "invalid_app_key");
  });
});

describe("balance", () => {
  const readBalance = async () => {
    const response = await signedRequest("GET", CONSUMPTION_API_PATHS.balance);
    expect(response.status).toBe(200);
    return creditBalanceSchema.parse(await response.json());
  };

  it("answers the live balance: the client state less its apps' calls since, at the client's rate, each copy's calls half up as their debit, the rest rounded up", async () => {
    gateway.store.replaceCreditBalances({
      asOf: "2030-01-15T10:30:00.000Z",
      balances: [
        {
          app: "sample-app",
          balanceHundredths: 12_345,
          lowBalanceThresholdHundredths: 5_000,
        },
      ],
    });
    await report();
    // The calls of the setup ended before this state: it already holds them.
    gateway.sendClientState({
      balanceHundredths: 12_345,
      blockingThresholdHundredths: -500,
    });
    const [held] = gateway.store.clientStates();
    expect(await readBalance()).toEqual({
      app: "sample-app",
      balanceHundredths: 12_345,
      lowBalanceThresholdHundredths: 5_000,
      asOf: expect.any(String),
      pendingReports: 1,
      thresholdHundredths: -500,
      version: held?.version,
      blocked: false,
    });
    // 1.25 USD at 23 credits a dollar: 28.75 credits.
    gateway.store.recordUsage(
      call("2030-01-15T10:40:00.000Z", { costMicroUsd: 1_250_000 }),
    );
    // An internal call counts too: 3 000 µ$ is 6.9 hundredths, debited as
    // 7; a failed call, never debited, 1 µ$ rounded up to 1.
    gateway.store.recordUsage(
      call("2030-01-15T10:41:00.000Z", {
        copyRef: "internal",
        attemptRef: "internal",
        costMicroUsd: 3_000,
      }),
    );
    gateway.store.recordUsage(
      call("2030-01-15T10:41:00.000Z", { status: 500, costMicroUsd: 1 }),
    );
    // Another app's call is another client's.
    gateway.store.recordUsage(
      call("2030-01-15T10:42:00.000Z", {
        app: "other-app",
        costMicroUsd: 9_000_000,
      }),
    );
    expect(await readBalance()).toMatchObject({
      balanceHundredths: 12_345 - 2_875 - 7 - 1,
      thresholdHundredths: -500,
      blocked: false,
    });
  });

  it("answers what the headers of a relayed response carry", async () => {
    gateway.provider.respond = () =>
      new Response(fixture("openai-responses.json"), {
        headers: { "content-type": "application/json" },
      });
    const relayed = await gateway.post("/openai/responses");
    await relayed.arrayBuffer();
    const headers = readBalanceHeaders(relayed.headers);
    const balance = await readBalance();
    expect(headers).toEqual({
      balanceHundredths: expect.any(Number),
      thresholdHundredths: balance.thresholdHundredths,
      version: balance.version,
      asOf: balance.asOf,
    });
    // The call relayed has ended since its headers were sent: 9 470 µ$ at
    // 23 credits a dollar, 21.781 hundredths, rounded up.
    expect(gateway.store.usageRecords().at(-1)?.costMicroUsd).toBe(9_470);
    expect(balance.balanceHundredths).toBe(
      (headers?.balanceHundredths ?? 0) - 22,
    );
  });

  it("counts a call without a cost at its key's reserved cost, never 0", async () => {
    gateway.sendClientState({ balanceHundredths: 10_000 });
    const [listed] = gateway.store.listAppKeys();
    gateway.store.recordUsage(
      call("2030-01-15T10:40:00.000Z", {
        keyId: listed?.id ?? 0,
        usageUnknown: true,
        costMicroUsd: null,
      }),
    );
    // The default reserved cost, 1 USD: 23 credits.
    expect((await readBalance()).balanceHundredths).toBe(10_000 - 2_300);
    gateway.store.setAppKeyLimits(listed?.id ?? 0, {
      ...DEFAULT_APP_KEY_LIMITS,
      reservedCostPerCallMicroUsd: 2_000_000,
    });
    expect((await readBalance()).balanceHundredths).toBe(10_000 - 4_600);
  });

  it("says blocked once the live balance is strictly under the threshold", async () => {
    gateway.sendClientState({
      balanceHundredths: 2_300,
      blockingThresholdHundredths: 0,
    });
    gateway.store.recordUsage(
      call("2030-01-15T10:40:00.000Z", { costMicroUsd: 1_000_000 }),
    );
    expect(await readBalance()).toMatchObject({
      balanceHundredths: 0,
      blocked: false,
    });
    gateway.store.recordUsage(
      call("2030-01-15T10:41:00.000Z", { status: 500, costMicroUsd: 1 }),
    );
    expect(await readBalance()).toMatchObject({
      balanceHundredths: -1,
      blocked: true,
    });
  });

  it("counts an app's calls for the client whose state named it last, while it moves", async () => {
    await Bun.sleep(5);
    gateway.sendClientState({
      clientId: 2,
      balanceHundredths: 700,
      apps: ["sample-app"],
    });
    expect(await readBalance()).toMatchObject({ balanceHundredths: 700 });
    await Bun.sleep(5);
    gateway.sendClientState({ balanceHundredths: 900 });
    expect(await readBalance()).toMatchObject({ balanceHundredths: 900 });
  });
});

describe("balance, without a client state", () => {
  beforeEach(() => {
    gateway.stop();
    gateway = startGateway({ clientState: false });
    gateway.store.addAppSigningKey("sample-app", appKeys.publicKey);
  });

  const balances = (apps: string[]) =>
    gateway.store.replaceCreditBalances({
      asOf: "2030-01-15T10:30:00.000Z",
      balances: apps.map((app) => ({
        app,
        balanceHundredths: 12_345,
        lowBalanceThresholdHundredths: 0,
      })),
    });

  it("answers 503 balance_unknown until the gateway has a state of the app's client", async () => {
    const before = await signedRequest("GET", CONSUMPTION_API_PATHS.balance);
    await expectMeteredError(before, gateway.logs, 503, "balance_unknown");
    // Attached to a client without a state: a client without a rate yet.
    balances(["sample-app"]);
    const attached = await signedRequest("GET", CONSUMPTION_API_PATHS.balance);
    await expectMeteredError(attached, gateway.logs, 503, "balance_unknown");
  });

  it("answers 403 app_not_attached when the admin attaches the app to no client", async () => {
    balances(["other-app"]);
    const response = await signedRequest("GET", CONSUMPTION_API_PATHS.balance);
    expect(
      await expectMeteredError(response, gateway.logs, 403, "app_not_attached"),
    ).toEqual({
      error: {
        type: "app_not_attached",
        message: "This app belongs to no client.",
      },
    });
  });
});

describe("statement", () => {
  it("lists the month's reports, with their debit once the admin sent it", async () => {
    await report();
    const [recorded] = gateway.store.consumptionReports({
      after: 0,
      limit: 1,
    }).reports;
    const month = recorded?.reportedAt.slice(0, 7) ?? "";
    const before = statementSchema.parse(
      await (
        await signedRequest(
          "GET",
          `${CONSUMPTION_API_PATHS.statement}?month=${month}`,
        )
      ).json(),
    );
    expect(before.lines).toMatchObject([
      { copyRef: COPY, debitedHundredths: null, refunded: false },
    ]);
    gateway.store.recordConsumptionDebits([
      { reportId: recorded?.id ?? 0, debitedHundredths: 375, refunded: false },
    ]);
    const after = statementSchema.parse(
      await (
        await signedRequest(
          "GET",
          `${CONSUMPTION_API_PATHS.statement}?month=${month}`,
        )
      ).json(),
    );
    expect(after).toMatchObject({
      app: "sample-app",
      month,
      debitedHundredths: 375,
      lines: [
        {
          copyRef: COPY,
          attemptRef: LAST_ATTEMPT,
          debitedHundredths: 375,
          refunded: false,
        },
      ],
    });
  });

  it("deducts a refunded copy from the month's debits", async () => {
    await report();
    const [recorded] = gateway.store.consumptionReports({
      after: 0,
      limit: 1,
    }).reports;
    gateway.store.recordConsumptionDebits([
      { reportId: recorded?.id ?? 0, debitedHundredths: 375, refunded: true },
    ]);
    const month = recorded?.reportedAt.slice(0, 7) ?? "";
    const statement = statementSchema.parse(
      await (
        await signedRequest(
          "GET",
          `${CONSUMPTION_API_PATHS.statement}?month=${month}`,
        )
      ).json(),
    );
    expect(statement.debitedHundredths).toBe(0);
  });

  it("needs a month", async () => {
    const response = await signedRequest(
      "GET",
      `${CONSUMPTION_API_PATHS.statement}?month=2030-13`,
    );
    await expectMeteredError(response, gateway.logs, 400, "invalid_month");
  });
});
