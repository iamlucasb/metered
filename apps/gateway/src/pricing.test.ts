import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { priceListSchema } from "@iamlucasb/metered-protocol";
import { describe, expect, it } from "vitest";
import {
  createActivePricer,
  createPricer,
  NO_USAGE,
  readPriceList,
  type Usage,
} from "./pricing";

// Fictitious prices, chosen to make the worked examples easy to check.
const pricer = createPricer(
  priceListSchema.parse({
    version: "test-1",
    currency: "USD",
    models: [
      {
        provider: "openai",
        model: "text-model-a",
        aliases: ["text-model-a-2030-01-01"],
        toConfirm: true,
        source: "https://provider.example/pricing",
        checkedOn: "2030-01-01",
        perMillionTokens: { input: 1.5, cachedInput: 0.15, output: 6 },
      },
      {
        provider: "gemini",
        model: "vision-model-a",
        toConfirm: true,
        source: "https://provider.example/pricing",
        checkedOn: "2030-01-01",
        perMillionTokens: { input: 0.4, output: 2.5 },
      },
      {
        provider: "openai",
        model: "cache-model-a",
        toConfirm: true,
        source: "https://provider.example/pricing",
        checkedOn: "2030-01-01",
        perMillionTokens: { input: 2, cacheWrite: 2.5, output: 8 },
      },
      {
        provider: "mistral",
        model: "ocr-model-a",
        toConfirm: true,
        source: "https://provider.example/pricing",
        checkedOn: "2030-01-01",
        perUnit: { unit: "page", price: 0.002 },
      },
      {
        provider: "openai",
        model: "long-prompt-model-a",
        toConfirm: true,
        source: "https://provider.example/pricing",
        checkedOn: "2030-01-01",
        perMillionTokens: { input: 1.5, cachedInput: 0.15, output: 6 },
        tiers: [
          {
            aboveInputTokens: 500_000,
            perMillionTokens: { input: 4, output: 12 },
          },
          {
            aboveInputTokens: 200_000,
            perMillionTokens: { input: 3, cachedInput: 0.3, output: 9 },
          },
        ],
        batch: { perMillionTokens: { input: 0.75, output: 3 } },
      },
    ],
  }),
);

function usage(counters: Partial<Usage>): Usage {
  return { ...NO_USAGE, ...counters };
}

describe("createPricer", () => {
  it("keeps the price list version", () => {
    expect(pricer.version).toBe("test-1");
  });

  it("prices uncached input, cached input and output in micro-dollars", () => {
    // 800k × $1.50/M + 200k × $0.15/M + 10k × $6/M = $1.29
    const cost = pricer.costOf(
      "openai",
      "text-model-a",
      usage({
        inputTokens: 1_000_000,
        cachedInputTokens: 200_000,
        outputTokens: 10_000,
      }),
    );
    expect(cost).toBe(1_290_000);
  });

  it("prices cached input as input when the list has no cached price", () => {
    // 1000 × $0.40/M + 100 × $2.50/M = 400 µ$ + 250 µ$
    const cost = pricer.costOf(
      "gemini",
      "vision-model-a",
      usage({ inputTokens: 1000, cachedInputTokens: 500, outputTokens: 100 }),
    );
    expect(cost).toBe(650);
  });

  it("prices cache writes apart", () => {
    // 1000 uncached × $2/M + 1000 written × $2.50/M = 2000 µ$ + 2500 µ$
    const cost = pricer.costOf(
      "openai",
      "cache-model-a",
      usage({ inputTokens: 2000, cacheWriteTokens: 1000 }),
    );
    expect(cost).toBe(4500);
  });

  it("rounds the token cost to the nearest micro-dollar, half up", () => {
    // 1 × $1.50/M = 1.5 µ$
    expect(
      pricer.costOf("openai", "text-model-a", usage({ inputTokens: 1 })),
    ).toBe(2);
    // 1 × $0.40/M = 0.4 µ$
    expect(
      pricer.costOf("gemini", "vision-model-a", usage({ inputTokens: 1 })),
    ).toBe(0);
  });

  it("prices pages by the unit", () => {
    // 3 × $0.002
    expect(pricer.costOf("mistral", "ocr-model-a", usage({ units: 3 }))).toBe(
      6000,
    );
  });

  it("finds a model by one of its aliases", () => {
    expect(
      pricer.costOf(
        "openai",
        "text-model-a-2030-01-01",
        usage({ outputTokens: 1_000_000 }),
      ),
    ).toBe(6_000_000);
  });

  it("has no cost for a model missing from the list", () => {
    expect(
      pricer.costOf("openai", "unknown-model", usage({ inputTokens: 10 })),
    ).toBeNull();
  });

  it("has no cost for a model priced under another provider", () => {
    expect(
      pricer.costOf("mistral", "text-model-a", usage({ inputTokens: 10 })),
    ).toBeNull();
  });

  it("costs nothing when nothing was used, whatever the model", () => {
    expect(pricer.costOf("openai", null, NO_USAGE)).toBe(0);
  });

  it("prices a whole call above an input size at its tier", () => {
    // 200k uncached × $3/M + 50k cached × $0.30/M + 1k × $9/M
    // = 600,000 µ$ + 15,000 µ$ + 9,000 µ$
    const cost = pricer.costOf(
      "openai",
      "long-prompt-model-a",
      usage({
        inputTokens: 250_000,
        cachedInputTokens: 50_000,
        outputTokens: 1000,
      }),
    );
    expect(cost).toBe(624_000);
  });

  it("keeps the base price for a call at the tier's input size", () => {
    // 200k × $1.50/M + 1k × $6/M = 300,000 µ$ + 6,000 µ$
    const cost = pricer.costOf(
      "openai",
      "long-prompt-model-a",
      usage({ inputTokens: 200_000, outputTokens: 1000 }),
    );
    expect(cost).toBe(306_000);
  });

  it("picks the highest tier below the call's input, in any order", () => {
    // 600k × $4/M + 1k × $12/M, cached tokens absent from the tier: as input
    const cost = pricer.costOf(
      "openai",
      "long-prompt-model-a",
      usage({ inputTokens: 600_000, outputTokens: 1000 }),
    );
    expect(cost).toBe(2_412_000);
  });

  it("keeps integers exact for very large counters", () => {
    // 4 billion × $6/M = $24,000
    expect(
      pricer.costOf(
        "openai",
        "text-model-a",
        usage({ outputTokens: 4_000_000_000 }),
      ),
    ).toBe(24_000_000_000);
  });
});

describe("createActivePricer", () => {
  const listOf = (version: string, input: number) =>
    priceListSchema.parse({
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

  it("prices with the list activated last, under its version", () => {
    const active = createActivePricer(listOf("test-1", 1));
    const million = usage({ inputTokens: 1_000_000 });
    expect(active.costOf("openai", "text-model-a", million)).toBe(1_000_000);
    active.activate({ ...listOf("test-empty", 2), models: [] });
    expect(active.hasPrice("openai", "text-model-a")).toBe(false);
    active.activate(listOf("test-2", 2));
    expect(active.hasPrice("openai", "text-model-a")).toBe(true);
    expect(active.version).toBe("test-2");
    expect(active.priceList.version).toBe("test-2");
    expect(active.costOf("openai", "text-model-a", million)).toBe(2_000_000);
  });
});

describe("readPriceList", () => {
  it("reads the example price list of the repository", () => {
    const list = readPriceList(
      new URL("../prices/price-list.example.json", import.meta.url).pathname,
    );
    expect(list.models.every((price) => price.toConfirm)).toBe(true);
  });

  it("refuses an invalid file, naming the problem", () => {
    const dir = mkdtempSync(join(tmpdir(), "metered-prices-"));
    const path = join(dir, "price-list.json");
    writeFileSync(path, JSON.stringify({ version: "x", currency: "EUR" }));
    expect(() => readPriceList(path)).toThrow("currency");
    rmSync(dir, { recursive: true });
  });

  it("refuses a file that is not JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "metered-prices-"));
    const path = join(dir, "price-list.json");
    writeFileSync(path, "{");
    expect(() => readPriceList(path)).toThrow("not valid JSON");
    rmSync(dir, { recursive: true });
  });
});
