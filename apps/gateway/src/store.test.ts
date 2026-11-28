import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
