import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_APP_KEY_LIMITS } from "@metered/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NO_USAGE } from "./pricing";
import { openStore } from "./store";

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
