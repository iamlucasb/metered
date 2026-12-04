import { describe, expect, it } from "vitest";
import { priceListSchema } from "./price-list.ts";

// Fictitious prices: they only exercise the schema.
const textModel = {
  provider: "openai",
  model: "text-model-a",
  aliases: ["text-model-a-2030-01-01"],
  toConfirm: true,
  source: "https://provider.example/pricing",
  checkedOn: "2030-01-01",
  perMillionTokens: { input: 1.5, cachedInput: 0.15, output: 6 },
};
const ocrModel = {
  provider: "mistral",
  model: "ocr-model-a",
  toConfirm: false,
  source: "https://provider.example/ocr/pricing",
  checkedOn: "2030-02-28",
  perUnit: { unit: "page", price: 0.002 },
};

function priceList(models: unknown[]) {
  return { version: "2030-01-01.1", currency: "USD", models };
}

describe("priceListSchema", () => {
  it("accepts token prices and unit prices, in USD", () => {
    expect(
      priceListSchema.safeParse(priceList([textModel, ocrModel])).success,
    ).toBe(true);
  });

  it("refuses another currency", () => {
    expect(
      priceListSchema.safeParse({ ...priceList([textModel]), currency: "EUR" })
        .success,
    ).toBe(false);
  });

  it("refuses a price finer than a micro-dollar", () => {
    const tooFine = {
      ...textModel,
      perMillionTokens: { input: 0.0000001, output: 1 },
    };
    expect(priceListSchema.safeParse(priceList([tooFine])).success).toBe(false);
  });

  it("refuses a negative price", () => {
    const negative = { ...ocrModel, perUnit: { unit: "page", price: -1 } };
    expect(priceListSchema.safeParse(priceList([negative])).success).toBe(
      false,
    );
  });

  it("refuses a model without any price", () => {
    const { perUnit: _price, ...unpriced } = ocrModel;
    expect(priceListSchema.safeParse(priceList([unpriced])).success).toBe(
      false,
    );
  });

  it("refuses a model id listed twice for one provider, aliases included", () => {
    const twice = { ...textModel, model: "text-model-a-2030-01-01" };
    expect(
      priceListSchema.safeParse(priceList([textModel, twice])).success,
    ).toBe(false);
  });

  it("refuses an unknown field, so a typo never prices at zero", () => {
    const typo = { ...textModel, perMillionTokens: { inptu: 1, output: 1 } };
    expect(priceListSchema.safeParse(priceList([typo])).success).toBe(false);
  });

  it("refuses a price without the page it was read from", () => {
    const { source: _source, ...unsourced } = textModel;
    expect(priceListSchema.safeParse(priceList([unsourced])).success).toBe(
      false,
    );
  });

  it("refuses a source that is not an https address", () => {
    const local = { ...textModel, source: "copied from a spreadsheet" };
    expect(priceListSchema.safeParse(priceList([local])).success).toBe(false);
  });

  it("refuses a price without the date it was checked", () => {
    const { checkedOn: _date, ...undated } = textModel;
    expect(priceListSchema.safeParse(priceList([undated])).success).toBe(false);
  });

  it.each(["2030-1-5", "05/01/2030", "2030-02-30"])(
    "refuses the check date %s",
    (checkedOn) => {
      const wrong = { ...textModel, checkedOn };
      expect(priceListSchema.safeParse(priceList([wrong])).success).toBe(false);
    },
  );

  it("accepts a list of the first schema unchanged", () => {
    const parsed = priceListSchema.parse(priceList([textModel, ocrModel]));
    expect(parsed.models[0]).toEqual(textModel);
  });

  it("accepts prices above an input size, the region they hold for and batch prices", () => {
    const tiered = {
      ...textModel,
      region: "eu",
      tiers: [
        {
          aboveInputTokens: 200_000,
          perMillionTokens: { input: 3, cachedInput: 0.3, output: 9 },
        },
      ],
      batch: { perMillionTokens: { input: 0.75, output: 3 } },
    };
    expect(priceListSchema.safeParse(priceList([tiered])).success).toBe(true);
  });

  it("refuses a tier without a token price to start from", () => {
    const tierOnly = {
      ...ocrModel,
      tiers: [
        { aboveInputTokens: 1000, perMillionTokens: { input: 1, output: 1 } },
      ],
    };
    expect(priceListSchema.safeParse(priceList([tierOnly])).success).toBe(
      false,
    );
  });

  it("refuses two tiers at the same input size", () => {
    const tier = {
      aboveInputTokens: 200_000,
      perMillionTokens: { input: 3, output: 9 },
    };
    const twice = { ...textModel, tiers: [tier, tier] };
    expect(priceListSchema.safeParse(priceList([twice])).success).toBe(false);
  });

  it.each(["EU", "", "europe west"])("refuses the region %j", (region) => {
    const wrong = { ...textModel, region };
    expect(priceListSchema.safeParse(priceList([wrong])).success).toBe(false);
  });

  it("names the catalog commit a list was imported from", () => {
    const imported = {
      ...priceList([textModel]),
      importedFrom: {
        catalog: "models.dev",
        commit: "0123456789abcdef0123456789abcdef01234567",
      },
    };
    expect(priceListSchema.safeParse(imported).success).toBe(true);
    const shortCommit = {
      ...imported,
      importedFrom: { catalog: "models.dev", commit: "0123456" },
    };
    expect(priceListSchema.safeParse(shortCommit).success).toBe(false);
  });
});
