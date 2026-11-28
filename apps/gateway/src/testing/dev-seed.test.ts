import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readPriceList } from "../pricing";
import { openStore, type Store } from "../store";
import { seedDevUsage } from "./dev-seed";

const EXAMPLE_PRICES = new URL(
  "../../prices/price-list.example.json",
  import.meta.url,
).pathname;
const NOW = Date.UTC(2030, 2, 20, 12, 0, 0);

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "metered-seed-"));
  store = openStore(join(dir, "gateway.sqlite"));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("dev seed", () => {
  it("records three months of fictitious usage, with unpriced and failed calls", () => {
    const written = seedDevUsage(store, readPriceList(EXAMPLE_PRICES), NOW);
    expect(written).toBeGreaterThan(500);
    const months = store.usageMonths();
    expect(months.map((month) => month.month)).toEqual([
      "2030-03",
      "2030-02",
      "2030-01",
    ]);
    const total = (key: "callsWithoutPrice" | "failedCalls") =>
      months.reduce((sum, month) => sum + month[key], 0);
    expect(total("callsWithoutPrice")).toBeGreaterThan(0);
    expect(total("failedCalls")).toBeGreaterThan(0);
    expect(store.listAppKeys().map((key) => key.app)).toEqual([
      "sample-app-preprod",
      "sample-app-prod",
    ]);
  });

  it("records nothing after now", () => {
    seedDevUsage(store, readPriceList(EXAMPLE_PRICES), NOW);
    const last = store.copyUsage({ limit: 1 }).copies[0];
    expect(Date.parse(last?.lastCallAt ?? "")).toBeLessThanOrEqual(NOW);
  });
});
