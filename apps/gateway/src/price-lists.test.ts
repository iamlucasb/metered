import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PriceList, priceListSchema } from "@iamlucasb/metered-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPriceLists } from "./price-lists";
import { NO_USAGE } from "./pricing";

// Fictitious prices: one model, its input price per million tokens varies.
function listOf(version: string, input: number): PriceList {
  return priceListSchema.parse({
    version,
    currency: "USD",
    models: [
      {
        provider: "openai",
        model: "text-model-a",
        toConfirm: false,
        source: "https://provider.example/pricing",
        checkedOn: "2030-01-01",
        perMillionTokens: { input, output: 0 },
      },
    ],
  });
}

const MILLION_INPUT = { ...NO_USAGE, inputTokens: 1_000_000 };

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "metered-price-lists-"));
  path = join(dir, "gateway.sqlite");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("openPriceLists", () => {
  it("activates the file's list on a first start", () => {
    const { priceLists, file } = openPriceLists(path, listOf("file-1", 1));
    expect(file).toBe("activated");
    expect(priceLists.active().version).toBe("file-1");
    expect(priceLists.pricer.version).toBe("file-1");
    priceLists.close();
  });

  it("activates a list from the admin at once, and keeps it across a restart with the same file", () => {
    const first = openPriceLists(path, listOf("file-1", 1)).priceLists;
    expect(first.activate(listOf("admin-1", 2))).toBe("activated");
    expect(first.pricer.costOf("openai", "text-model-a", MILLION_INPUT)).toBe(
      2_000_000,
    );
    first.close();

    const restarted = openPriceLists(path, listOf("file-1", 1));
    expect(restarted.file).toBe("known");
    expect(restarted.priceLists.active().version).toBe("admin-1");
    expect(restarted.priceLists.pricer.version).toBe("admin-1");
    restarted.priceLists.close();
  });

  it("activates a file with a new version over a list from the admin", () => {
    const first = openPriceLists(path, listOf("file-1", 1)).priceLists;
    first.activate(listOf("admin-1", 2));
    first.close();

    const restarted = openPriceLists(path, listOf("file-2", 3));
    expect(restarted.file).toBe("activated");
    expect(restarted.priceLists.active().version).toBe("file-2");
    restarted.priceLists.close();
  });

  it("never takes other prices under a version it holds", () => {
    const { priceLists } = openPriceLists(path, listOf("file-1", 1));
    priceLists.activate(listOf("admin-1", 2));
    expect(priceLists.activate(listOf("admin-1", 5))).toBe("conflict");
    expect(priceLists.activate(listOf("file-1", 5))).toBe("conflict");
    expect(priceLists.active().version).toBe("admin-1");
    priceLists.close();
  });

  it("activates again a version it holds with the same prices, to go back to it", () => {
    const { priceLists } = openPriceLists(path, listOf("file-1", 1));
    priceLists.activate(listOf("admin-1", 2));
    expect(priceLists.activate(listOf("file-1", 1))).toBe("activated");
    expect(priceLists.active().version).toBe("file-1");
    priceLists.close();
  });

  it("refuses to start on a file whose version it holds with other prices", () => {
    openPriceLists(path, listOf("file-1", 1)).priceLists.close();
    expect(() => openPriceLists(path, listOf("file-1", 9))).toThrow(
      "version file-1",
    );
  });
});
