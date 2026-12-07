import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_APP_KEY_LIMITS,
  INTERNAL_USAGE_REF,
} from "@iamlucasb/metered-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NO_USAGE } from "./pricing";
import {
  type CallOutcome,
  CLIENT_SPEND_SQL,
  CLIENT_STATE_OF_APP_SQL,
  ENDED_CALLS_SQL,
  MONTH_SQL,
  openStore,
} from "./store";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "metered-store-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const COPY_REF = "c8f2b6d4a1e94f0b9a7d3c5e2f1a0b9c";

describe("a usage store written before unknown usage was recorded", () => {
  it("opens, keeps its records as read, and records unknown usage", () => {
    const path = join(dir, "gateway.sqlite");
    const old = new Database(path, { create: true, strict: true });
    old.run(`CREATE TABLE usage_records (
      id INTEGER PRIMARY KEY, at TEXT NOT NULL, app TEXT NOT NULL,
      key_id INTEGER NOT NULL, copy_ref TEXT NOT NULL,
      attempt_ref TEXT NOT NULL, provider TEXT NOT NULL,
      operation TEXT NOT NULL, model TEXT, status INTEGER NOT NULL,
      outcome TEXT NOT NULL, duration_ms INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL, cached_input_tokens INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
      units INTEGER NOT NULL, cost_micro_usd INTEGER,
      price_list_version TEXT NOT NULL) STRICT`);
    old.run(
      `INSERT INTO usage_records VALUES (1, '2030-01-01T00:00:00.000Z',
        'sample-app', 1, ?1, ?1, 'openai', 'responses', 'text-model-a', 200,
        'completed', 10, 5, 0, 0, 1, 0, 9, 'test-1')`,
      [COPY_REF],
    );
    old.close();

    const store = openStore(path);
    store.recordUsage({
      at: "2030-01-02T00:00:00.000Z",
      app: "sample-app",
      keyId: 1,
      copyRef: COPY_REF,
      attemptRef: COPY_REF,
      provider: "openai",
      operation: "responses",
      model: "text-model-a",
      status: 200,
      outcome: "aborted",
      durationMs: 10,
      usage: NO_USAGE,
      usageUnknown: true,
      costMicroUsd: null,
      priceListVersion: "test-1",
    });
    expect(store.usageRecords().map((record) => record.usageUnknown)).toEqual([
      false,
      true,
    ]);
    expect(store.usageMonths()).toEqual([
      expect.objectContaining({
        month: "2030-01",
        calls: 2,
        callsWithoutPrice: 0,
        callsWithUnknownUsage: 1,
        costMicroUsd: 9,
      }),
    ]);
    store.close();
  });
});

function call(at: string, keyId: number, costMicroUsd: number | null) {
  return {
    at,
    app: "sample-app",
    keyId,
    copyRef: COPY_REF,
    attemptRef: COPY_REF,
    provider: "openai" as const,
    operation: "responses",
    model: "text-model-a",
    status: 200,
    outcome: "completed" as const,
    durationMs: 10,
    usage: NO_USAGE,
    usageUnknown: costMicroUsd === null,
    costMicroUsd,
    priceListVersion: "test-1",
  };
}

describe("app key limits", () => {
  it("gives a key the default limits until it is given its own", () => {
    const store = openStore(join(dir, "gateway.sqlite"));
    const { id } = store.addAppKey("sample-app");
    expect(store.appKeyLimits(id)).toEqual(DEFAULT_APP_KEY_LIMITS);
    const limits = {
      ...DEFAULT_APP_KEY_LIMITS,
      safetyCapPerDayMicroUsd: 5_000_000,
      operations: ["openai/responses" as const],
      models: ["openai/text-model-a"],
      allowUnpricedModels: true,
    };
    expect(store.setAppKeyLimits(id, limits)).toBe(true);
    expect(store.appKeyLimits(id)).toEqual(limits);
    store.close();
  });

  it("sets no limits on a revoked or unknown key", () => {
    const store = openStore(join(dir, "gateway.sqlite"));
    const { id } = store.addAppKey("sample-app");
    store.revokeAppKey(id);
    expect(store.setAppKeyLimits(id, DEFAULT_APP_KEY_LIMITS)).toBe(false);
    expect(store.setAppKeyLimits(999, DEFAULT_APP_KEY_LIMITS)).toBe(false);
    store.close();
  });

  it("sums a key's spend over the last 24 hours and the last 30 days, a call of unknown cost at the reserved cost", () => {
    const store = openStore(join(dir, "gateway.sqlite"));
    store.recordUsage(call("2030-01-15T11:00:00.000Z", 1, 300));
    store.recordUsage(call("2030-01-15T10:00:00.000Z", 1, null));
    store.recordUsage(call("2030-01-14T11:00:00.000Z", 1, 20));
    store.recordUsage(call("2029-12-15T11:00:00.000Z", 1, 4000));
    store.recordUsage(call("2030-01-15T11:00:00.000Z", 2, 50_000));
    expect(
      store.keySpend(1, Date.parse("2030-01-15T12:00:00.000Z"), 1000),
    ).toEqual({ lastDayMicroUsd: 1300, last30DaysMicroUsd: 1320 });
    store.close();
  });
});

describe("a store written before the live balance", () => {
  it("counts, for a client state it held, only the calls ended after it was received", () => {
    const path = join(dir, "gateway.sqlite");
    const old = openStore(path);
    old.recordUsage(call("2030-01-15T09:00:00.000Z", 1, 1_000_000));
    old.recordUsage(call("2030-01-15T11:00:00.000Z", 1, 2_000_000));
    old.close();
    // The state as a store before the live balance held it.
    const db = new Database(path, { strict: true });
    db.run("DROP TABLE client_states");
    db.run(`CREATE TABLE client_states (
      client_id INTEGER PRIMARY KEY, version INTEGER NOT NULL,
      balance_hundredths INTEGER NOT NULL,
      blocking_threshold_hundredths INTEGER NOT NULL,
      rate_hundredths_per_million_usd INTEGER NOT NULL,
      received_at TEXT NOT NULL) STRICT`);
    db.run(`INSERT INTO client_states VALUES
      (1, 3, 10000, 0, 2300000000, '2030-01-15T10:00:00.000Z')`);
    db.run("INSERT INTO client_state_apps VALUES (1, 'sample-app')");
    db.close();

    const store = openStore(path);
    expect(store.clientSpend("sample-app")).toEqual({
      kind: "state",
      state: {
        clientId: 1,
        version: 3,
        balanceHundredths: 10_000,
        blockingThresholdHundredths: 0,
        rateHundredthsPerMillionUsd: 2_300_000_000,
        apps: ["sample-app"],
      },
      receivedAt: "2030-01-15T10:00:00.000Z",
      spentMicroUsd: 2_000_000,
      copiesMicroUsd: [2_000_000],
    });
    store.close();
  });
});

describe("client spend", () => {
  const RULES = { thresholdFloorHundredths: -5_000, maxVersionStep: 1_000 };
  const state = (clientId: number, version: number, apps: string[]) => ({
    clientId,
    version,
    balanceHundredths: 10_000,
    blockingThresholdHundredths: 0,
    rateHundredthsPerMillionUsd: 2_300_000_000,
    apps,
  });

  it("counts a moving app's calls for the client whose state named it last, not for both, whatever the clock", () => {
    const store = openStore(join(dir, "gateway.sqlite"));
    store.acceptClientState(
      state(1, 1, ["sample-app", "moving-app"]),
      RULES,
      "2030-01-15T10:00:00.000Z",
    );
    store.recordUsage({
      ...call("2030-01-15T10:01:00.000Z", 1, 1_000),
      app: "moving-app",
    });
    // The new client's state comes later, under a clock set back.
    store.acceptClientState(
      state(2, 1, ["moving-app"]),
      RULES,
      "2030-01-15T09:00:00.000Z",
    );
    store.recordUsage({
      ...call("2030-01-15T10:02:00.000Z", 1, 2_000),
      app: "moving-app",
    });
    expect(store.clientSpend("moving-app")).toMatchObject({
      state: { clientId: 2 },
      spentMicroUsd: 2_000,
    });
    expect(store.clientSpend("sample-app")).toMatchObject({
      state: { clientId: 1 },
      spentMicroUsd: 0,
    });
    store.close();
  });
});

describe("calls in flight on record", () => {
  const RULES = { thresholdFloorHundredths: -5_000, maxVersionStep: 1_000 };
  const state = (version: number) => ({
    clientId: 1,
    version,
    balanceHundredths: 10_000,
    blockingThresholdHundredths: 0,
    rateHundredthsPerMillionUsd: 2_300_000_000,
    apps: ["sample-app"],
  });
  const start = (at: string) => ({
    at,
    app: "sample-app",
    keyId: 1,
    copyRef: COPY_REF,
    attemptRef: COPY_REF,
    provider: "openai" as const,
    operation: "responses",
    model: "text-model-a",
    priceListVersion: "test-1",
  });

  it("keeps a started call as unknown usage, not failed, counted at the reserved cost against its key's caps", () => {
    const store = openStore(join(dir, "gateway.sqlite"));
    store.recordCallStart(start("2030-01-15T11:00:00.000Z"));
    expect(store.usageRecords()).toEqual([
      {
        ...start("2030-01-15T11:00:00.000Z"),
        status: 0,
        outcome: "started",
        durationMs: 0,
        usage: NO_USAGE,
        usageUnknown: true,
        costMicroUsd: null,
      },
    ]);
    expect(
      store.keySpend(1, Date.parse("2030-01-15T12:00:00.000Z"), 1000),
    ).toEqual({ lastDayMicroUsd: 1000, last30DaysMicroUsd: 1000 });
    expect(store.usageMonths()).toEqual([
      expect.objectContaining({
        calls: 1,
        callsWithUnknownUsage: 1,
        failedCalls: 0,
      }),
    ]);
    store.close();
  });

  it("replaces a started call with its record when it ends, counted in the live balance once it ends only, even across a state received meanwhile", () => {
    const store = openStore(join(dir, "gateway.sqlite"));
    store.acceptClientState(state(1), RULES, "2030-01-15T10:00:00.000Z");
    const started = store.recordCallStart(start("2030-01-15T10:01:00.000Z"));
    expect(store.clientSpend("sample-app")).toMatchObject({
      spentMicroUsd: 0,
    });
    store.acceptClientState(state(2), RULES, "2030-01-15T10:02:00.000Z");
    store.recordUsage(call("2030-01-15T10:03:00.000Z", 1, 4_000), started);
    expect(store.usageRecords()).toEqual([
      call("2030-01-15T10:03:00.000Z", 1, 4_000),
    ]);
    expect(store.clientSpend("sample-app")).toMatchObject({
      state: { version: 2 },
      spentMicroUsd: 4_000,
    });
    store.close();
  });

  it("ends the calls a stopped gateway left started as interrupted, dated when found, at an unknown cost, counted at the reserved cost in the live balance and both caps", () => {
    const path = join(dir, "gateway.sqlite");
    const stopped = openStore(path);
    stopped.recordCallStart(start("2030-01-15T10:01:00.000Z"));
    stopped.recordCallStart(start("2030-01-20T10:01:00.000Z"));
    // A state received while the calls were in flight, before the stop.
    stopped.acceptClientState(state(1), RULES, "2030-01-20T10:02:00.000Z");
    stopped.close();

    // Found when the gateway starts again, more than 30 days later.
    const store = openStore(path);
    expect(store.endInterruptedCalls("2030-03-01T00:00:00.000Z")).toEqual({
      calls: 2,
      oldestStartedAt: "2030-01-15T10:01:00.000Z",
    });
    expect(store.usageRecords()).toEqual([
      expect.objectContaining({
        at: "2030-03-01T00:00:00.000Z",
        outcome: "interrupted",
        usageUnknown: true,
        costMicroUsd: null,
      }),
      expect.objectContaining({
        at: "2030-03-01T00:00:00.000Z",
        outcome: "interrupted",
      }),
    ]);
    expect(
      store.keySpend(1, Date.parse("2030-03-01T01:00:00.000Z"), 1_000),
    ).toEqual({ lastDayMicroUsd: 2_000, last30DaysMicroUsd: 2_000 });
    expect(store.clientSpend("sample-app")).toMatchObject({
      spentMicroUsd: 2 * DEFAULT_APP_KEY_LIMITS.reservedCostPerCallMicroUsd,
    });
    expect(store.endInterruptedCalls("2030-03-01T00:00:01.000Z")).toEqual({
      calls: 0,
      oldestStartedAt: null,
    });
    store.close();
  });
});

describe("the live balance's queries", () => {
  // They run before every call; with the admin's sync interrupted, the calls
  // since the last state pile up: each step must be an index search.
  it("search indexes, scanning no table, on a store written before those indexes", () => {
    const path = join(dir, "gateway.sqlite");
    openStore(path).close();
    const old = new Database(path, { strict: true });
    old.run("DROP INDEX usage_records_by_app");
    old.run("DROP INDEX IF EXISTS client_state_apps_by_app");
    old.close();
    openStore(path).close();

    const db = new Database(path, { strict: true });
    const plan = (sql: string, ...params: (string | number)[]) =>
      db
        .query<{ detail: string }, (string | number)[]>(
          `EXPLAIN QUERY PLAN ${sql}`,
        )
        .all(...params)
        .map((row) => row.detail);
    const spend = plan(CLIENT_SPEND_SQL, 1, 0, 1_000_000);
    expect(spend).toContain(
      "SEARCH u USING INDEX usage_records_by_app (app=? AND rowid>?)",
    );
    const state = plan(CLIENT_STATE_OF_APP_SQL, "sample-app");
    for (const detail of [...spend, ...state]) {
      expect(detail).not.toMatch(/^SCAN /);
    }
    db.close();
  });
});

describe("a month's usage", () => {
  it("counts the calls of the month only, from its first millisecond to its last, December included", () => {
    const store = openStore(join(dir, "gateway.sqlite"));
    for (const at of [
      "2029-12-31T23:59:59.999Z",
      "2030-01-01T00:00:00.000Z",
      "2030-01-31T23:59:59.999Z",
      "2030-02-01T00:00:00.000Z",
      "2030-12-31T23:59:59.999Z",
      "2031-01-01T00:00:00.000Z",
    ]) {
      store.recordUsage({ ...call(at, 1, 1_000), copyRef: `copy-${at}` });
    }
    for (const [month, days] of [
      ["2030-01", ["2030-01-01", "2030-01-31"]],
      ["2030-12", ["2030-12-31"]],
      ["2029-12", ["2029-12-31"]],
    ] as const) {
      expect(store.monthUsage(month).models[0]?.calls).toBe(days.length);
      expect(store.monthUsage(month).priceListVersions).toEqual(["test-1"]);
      expect(store.monthUsageByApp(month)[0]?.calls).toBe(days.length);
      expect(store.usageDays(month).map((day) => day.day)).toEqual(days);
      expect(store.copyUsage({ month, limit: 10 }).copies).toHaveLength(
        days.length,
      );
    }
    expect(store.monthUsage("2030-03").models).toEqual([]);
    expect(store.usageDays("2030-03")).toEqual([]);
    expect(store.copyUsage({ limit: 10 }).copies).toHaveLength(6);
    expect(
      store.copyUsage({ month: "2030-01", ref: "copy-2030-01-31", limit: 10 })
        .copies,
    ).toEqual([
      expect.objectContaining({ copyRef: "copy-2030-01-31T23:59:59.999Z" }),
    ]);
    store.close();
  });

  // The admin's pages read a month at a time: with years of records, each
  // read must search the month's records through the time index, not scan
  // the table.
  it("is read through the time index, scanning no table", () => {
    const path = join(dir, "gateway.sqlite");
    openStore(path).close();
    const db = new Database(path, { strict: true });
    for (const [name, sql] of Object.entries(MONTH_SQL)) {
      const params = Math.max(
        ...[...sql.matchAll(/\?(\d)/g)].map((match) => Number(match[1])),
      );
      const plan = db
        .query<{ detail: string }, (string | number | null)[]>(
          `EXPLAIN QUERY PLAN ${sql}`,
        )
        .all(...["2030-01", "2030-02", null, 10].slice(0, params))
        .map((row) => row.detail);
      expect(plan, name).toContain(
        "SEARCH usage_records USING INDEX usage_records_by_time (at>? AND at<?)",
      );
      for (const detail of plan) expect(detail, name).not.toMatch(/^SCAN /);
    }
    db.close();
  });
});

describe("signature nonces", () => {
  it("claims a nonce once, across reopenings, and forgets it once expired", () => {
    const path = join(dir, "gateway.sqlite");
    const first = openStore(path);
    expect(first.claimSignatureNonce("nonce-a", 1060, 1000)).toBe(true);
    expect(first.claimSignatureNonce("nonce-a", 1060, 1000)).toBe(false);
    first.close();
    const reopened = openStore(path);
    expect(reopened.claimSignatureNonce("nonce-a", 1060, 1001)).toBe(false);
    expect(reopened.claimSignatureNonce("nonce-b", 1130, 1070)).toBe(true);
    expect(reopened.claimSignatureNonce("nonce-a", 1130, 1070)).toBe(true);
    reopened.close();
  });
});

describe("consumption report ids", () => {
  const T0 = Date.parse("2030-01-15T10:00:00.000Z");
  const at = (ms: number) => new Date(ms).toISOString();

  /** A call of the attempt, so that it can be reported. */
  function reportable(
    store: ReturnType<typeof openStore>,
    copyRef: string,
    attemptRef: string,
  ) {
    store.recordUsage({
      at: "2030-01-15T09:00:00.000Z",
      app: "sample-app",
      keyId: 1,
      copyRef,
      attemptRef,
      provider: "openai",
      operation: "responses",
      model: "text-model-a",
      status: 200,
      outcome: "completed",
      durationMs: 10,
      usage: { ...NO_USAGE, inputTokens: 10 },
      usageUnknown: false,
      costMicroUsd: 5,
      priceListVersion: "test-1",
    });
  }

  function report(
    store: ReturnType<typeof openStore>,
    copyRef: string,
    reportedAtMs: number,
  ): number {
    reportable(store, copyRef, copyRef);
    const result = store.recordConsumptionReport(
      "sample-app",
      {
        copyRef,
        attemptRef: copyRef,
        finishedAt: "2030-01-15T09:30:00.000Z",
      },
      at(reportedAtMs),
    );
    expect(result.kind).toBe("recorded");
    const page = store.consumptionReports({ after: 0, limit: 1000 });
    const row = page.reports.find((r) => r.copyRef === copyRef);
    if (row === undefined) throw new Error("report not listed");
    return row.id;
  }

  it("never gives an id twice, even to a store restored from an earlier backup", () => {
    const path = join(dir, "gateway.sqlite");
    const live = openStore(path);
    report(live, "copy_ref_example_00000001", T0);
    const backup = join(dir, "backup.sqlite");
    new Database(path).run(`VACUUM INTO '${backup}'`);
    const lost = report(live, "copy_ref_example_00000002", T0 + 60_000);
    live.close();

    const restored = openStore(backup);
    const next = report(restored, "copy_ref_example_00000003", T0 + 120_000);
    expect(next).toBeGreaterThan(lost);
    restored.close();
  });

  it("keeps ids increasing when the clock goes back", () => {
    const store = openStore(join(dir, "gateway.sqlite"));
    const first = report(store, "copy_ref_example_00000001", T0);
    const second = report(store, "copy_ref_example_00000002", T0 - 3_600_000);
    expect(second).toBe(first + 1);
    store.close();
  });
});

describe("usage record ids", () => {
  const microsOf = (at: string) => Date.parse(at) * 1000;
  const ids = (store: ReturnType<typeof openStore>) =>
    store.endedCalls({ after: 0, limit: 1000 }).throughUsageId;

  it("are never below the time their record was written, in microseconds, nor given twice to a store restored from an earlier backup", () => {
    const path = join(dir, "gateway.sqlite");
    const live = openStore(path);
    live.recordUsage(call("2030-01-15T10:00:00.000Z", 1, 1_000));
    expect(ids(live)).toBe(microsOf("2030-01-15T10:00:00.000Z"));
    const backup = join(dir, "backup.sqlite");
    new Database(path).run(`VACUUM INTO '${backup}'`);
    live.recordUsage(call("2030-01-15T10:01:00.000Z", 1, 1_000));
    const lost = ids(live);
    live.close();

    // The admin has debited through `lost`; the restored store must not
    // give that id, or one under it, to a new call.
    const restored = openStore(backup);
    restored.recordUsage(call("2030-01-15T10:02:00.000Z", 1, 1_000));
    expect(ids(restored)).toBeGreaterThan(lost);
    restored.close();
  });

  it("keep increasing when the clock goes back, and for the calls a stopped gateway left started", () => {
    const store = openStore(join(dir, "gateway.sqlite"));
    store.recordUsage(call("2030-01-15T10:00:00.000Z", 1, 1_000));
    const first = ids(store);
    store.recordUsage(call("2030-01-15T09:00:00.000Z", 1, 1_000));
    expect(ids(store)).toBe(first + 1);
    store.recordCallStart({
      ...call("2030-01-15T08:00:00.000Z", 1, null),
    });
    store.endInterruptedCalls("2030-01-15T07:00:00.000Z");
    expect(ids(store)).toBe(first + 3);
    store.close();
  });
});

describe("ended calls", () => {
  const ended = (
    copyRef: string,
    costMicroUsd: number | null,
    fields: { status?: number; outcome?: CallOutcome; app?: string } = {},
  ) => ({
    ...call("2030-01-15T10:00:00.000Z", 1, costMicroUsd),
    copyRef,
    attemptRef: copyRef,
    ...fields,
  });
  const OTHER_REF = "d9e3c7f5b2fa5a1cab8e4d6f3a2b1cad";

  it("totals the calls ended after a record per app and copy ref: completed under 400 apart, failed ones counted, started ones left for when they end", () => {
    const store = openStore(join(dir, "gateway.sqlite"));
    store.recordUsage(ended(COPY_REF, 1_000));
    const after = store.endedCalls({ after: 0, limit: 1000 }).throughUsageId;
    // Another attempt of the same copy: the same copy ref, counted together.
    store.recordUsage({ ...ended(COPY_REF, 2_000), attemptRef: OTHER_REF });
    store.recordUsage(ended(COPY_REF, 50, { status: 429 }));
    store.recordUsage(ended(COPY_REF, null, { outcome: "timeout" }));
    store.recordUsage(ended(COPY_REF, null, { outcome: "aborted" }));
    store.recordUsage({
      ...ended(INTERNAL_USAGE_REF, 300),
      at: "2030-01-15T10:05:00.000Z",
    });
    store.recordUsage(ended(INTERNAL_USAGE_REF, null));
    store.recordUsage(ended(OTHER_REF, 4_000, { app: "other-app" }));
    const started = store.recordCallStart(ended(COPY_REF, null));
    const page = store.endedCalls({ after, limit: 1000 });
    expect(page).toEqual({
      throughUsageId: started,
      more: false,
      copies: [
        {
          app: "other-app",
          copyRef: OTHER_REF,
          completedCalls: 1,
          costMicroUsd: 4_000,
          completedCallsWithUnknownCost: 0,
          failedCalls: 0,
          lastEndedAt: "2030-01-15T10:00:00.000Z",
        },
        {
          app: "sample-app",
          copyRef: COPY_REF,
          completedCalls: 1,
          costMicroUsd: 2_000,
          completedCallsWithUnknownCost: 0,
          failedCalls: 3,
          lastEndedAt: "2030-01-15T10:00:00.000Z",
        },
        {
          app: "sample-app",
          copyRef: INTERNAL_USAGE_REF,
          completedCalls: 2,
          costMicroUsd: 300,
          completedCallsWithUnknownCost: 1,
          failedCalls: 0,
          lastEndedAt: "2030-01-15T10:05:00.000Z",
        },
      ],
    });
    // The call in flight ends: under a new id, after the page.
    store.recordUsage(ended(COPY_REF, 700), started);
    expect(
      store.endedCalls({ after: page.throughUsageId, limit: 1000 }).copies,
    ).toEqual([
      expect.objectContaining({ copyRef: COPY_REF, completedCalls: 1 }),
    ]);
    store.close();
  });

  it("pages by records, each page after the last record of the one before, no call in two pages", () => {
    const store = openStore(join(dir, "gateway.sqlite"));
    for (let i = 0; i < 5; i += 1) store.recordUsage(ended(COPY_REF, 100));
    const first = store.endedCalls({ after: 0, limit: 2 });
    expect(first).toMatchObject({
      more: true,
      copies: [{ completedCalls: 2, costMicroUsd: 200 }],
    });
    const second = store.endedCalls({ after: first.throughUsageId, limit: 2 });
    const third = store.endedCalls({ after: second.throughUsageId, limit: 2 });
    expect(second).toMatchObject({
      more: true,
      copies: [{ completedCalls: 2 }],
    });
    expect(third).toMatchObject({
      more: false,
      copies: [{ completedCalls: 1 }],
    });
    expect(store.endedCalls({ after: third.throughUsageId, limit: 2 })).toEqual(
      { throughUsageId: third.throughUsageId, copies: [], more: false },
    );
    store.close();
  });

  it("starts a first reader at the last record, with no call", () => {
    const store = openStore(join(dir, "gateway.sqlite"));
    expect(store.lastUsageId()).toBe(0);
    store.recordUsage(ended(COPY_REF, 100));
    const last = store.endedCalls({ after: 0, limit: 10 }).throughUsageId;
    expect(store.lastUsageId()).toBe(last);
    store.close();
  });

  it("reads them through the primary key, scanning no table", () => {
    const store = openStore(join(dir, "gateway.sqlite"));
    store.close();
    const db = new Database(join(dir, "gateway.sqlite"), { strict: true });
    const plan = db
      .query<{ detail: string }, [number, number]>(
        `EXPLAIN QUERY PLAN ${ENDED_CALLS_SQL}`,
      )
      .all(0, 10)
      .map((row) => row.detail);
    expect(plan).toContain(
      "SEARCH r USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)",
    );
    for (const detail of plan) expect(detail).not.toMatch(/^SCAN /);
    db.close();
  });
});

describe("a client state that names the calls its balance debited", () => {
  const RULES = { thresholdFloorHundredths: -5_000, maxVersionStep: 1_000 };
  const state = {
    clientId: 1,
    version: 1,
    balanceHundredths: 10_000,
    blockingThresholdHundredths: 0,
    rateHundredthsPerMillionUsd: 2_300_000_000,
    apps: ["sample-app"],
  };

  it("counts the calls after that record, those ended before the state came included, and splits off per copy the calls a debit will cover", () => {
    const store = openStore(join(dir, "gateway.sqlite"));
    store.recordUsage(call("2030-01-15T10:00:00.000Z", 1, 1_000));
    const debited = store.lastUsageId();
    // Ended after the admin read the calls, before its state came.
    store.recordUsage(call("2030-01-15T10:01:00.000Z", 1, 2_000));
    store.recordUsage({
      ...call("2030-01-15T10:01:00.000Z", 1, 500),
      copyRef: INTERNAL_USAGE_REF,
      attemptRef: INTERNAL_USAGE_REF,
    });
    store.recordUsage({
      ...call("2030-01-15T10:01:00.000Z", 1, 40),
      status: 500,
    });
    store.acceptClientState(
      { ...state, debitedThroughUsageId: debited },
      RULES,
      "2030-01-15T10:02:00.000Z",
    );
    expect(store.clientSpend("sample-app")).toMatchObject({
      state: { debitedThroughUsageId: debited },
      spentMicroUsd: 2_540,
      copiesMicroUsd: [2_000, 500],
    });
    expect(store.clientStates()).toEqual([
      { ...state, debitedThroughUsageId: debited },
    ]);
    store.close();
  });

  it("is served without it when the admin did not name one", () => {
    const store = openStore(join(dir, "gateway.sqlite"));
    store.acceptClientState(state, RULES, "2030-01-15T10:02:00.000Z");
    expect(store.clientStates()).toEqual([state]);
    store.close();
  });

  it("opens a store written before it, its states as they were, then keeps it", () => {
    const path = join(dir, "gateway.sqlite");
    const old = openStore(path);
    old.acceptClientState(state, RULES, "2030-01-15T10:00:00.000Z");
    old.close();
    const db = new Database(path, { strict: true });
    db.run("ALTER TABLE client_states DROP COLUMN debited_through_usage_id");
    db.close();
    const store = openStore(path);
    expect(store.clientStates()).toEqual([state]);
    store.acceptClientState(
      { ...state, version: 2, debitedThroughUsageId: 7 },
      RULES,
      "2030-01-15T10:01:00.000Z",
    );
    expect(store.clientStates()).toEqual([
      { ...state, version: 2, debitedThroughUsageId: 7 },
    ]);
    store.close();
    // Opened again: nothing to add.
    openStore(path).close();
  });
});

describe("the admin's debits of the reports", () => {
  it("takes the copy's debits so far, as they change, a refund included and undone by a later debit", () => {
    const store = openStore(join(dir, "gateway.sqlite"));
    store.recordUsage(call("2030-01-15T10:00:00.000Z", 1, 1_000));
    store.recordConsumptionReport(
      "sample-app",
      {
        copyRef: COPY_REF,
        attemptRef: COPY_REF,
        finishedAt: "2030-01-15T10:00:00.000Z",
      },
      "2030-01-15T10:00:01.000Z",
    );
    const [report] = store.consumptionReports({ after: 0, limit: 10 }).reports;
    const reportId = report?.id ?? 0;
    const lineOf = () => store.statement("sample-app", "2030-01").lines[0];
    expect(
      store.recordConsumptionDebits([
        { reportId, debitedHundredths: 100, refunded: false },
      ]),
    ).toEqual({ recorded: 1, refused: 0 });
    expect(
      store.recordConsumptionDebits([
        { reportId, debitedHundredths: 100, refunded: true },
      ]),
    ).toEqual({ recorded: 1, refused: 0 });
    expect(lineOf()).toMatchObject({ debitedHundredths: 100, refunded: true });
    // The copy redone: its new calls debited, the refund stays given.
    store.recordConsumptionDebits([
      { reportId, debitedHundredths: 40, refunded: false },
    ]);
    expect(lineOf()).toMatchObject({ debitedHundredths: 40, refunded: false });
    expect(
      store.recordConsumptionDebits([
        { reportId: reportId + 1, debitedHundredths: 1, refunded: false },
      ]),
    ).toEqual({ recorded: 0, refused: 0 });
    store.close();
  });
});
