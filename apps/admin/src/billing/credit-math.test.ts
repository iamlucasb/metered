import { describe, expect, it } from "vitest";
import {
  clientRateOf,
  creditsOfAmount,
  debitOf,
  eurosOfCredits,
  eurosOfUsd,
} from "./credit-math";

// Fictitious rates and prices: 0.80 EUR per USD, a multiple of 2.5, a credit
// at 0.50 EUR.
const PRICING = {
  microEurPerUsd: 800_000,
  costMultipleThousandths: 2_500,
  creditPriceMicroEur: 500_000,
};

describe("debitOf", () => {
  it("prices a copy at its real cost × rate × multiple ÷ credit price, in hundredths", () => {
    // 1.25 USD → 1.00 EUR → × 2.5 = 2.50 EUR → ÷ 0.50 EUR = 5 credits.
    expect(debitOf(1_250_000, PRICING)).toBe(500);
  });

  it("rounds to the nearest hundredth, half up, once", () => {
    const even = {
      microEurPerUsd: 1_000_000,
      costMultipleThousandths: 1_000,
      creditPriceMicroEur: 1_000_000,
    };
    // 0.235 credit → 0.24; 0.2349… → 0.23; 0.2350001 → 0.24.
    expect(debitOf(235_000, even)).toBe(24);
    expect(debitOf(234_999, even)).toBe(23);
    expect(debitOf(225_000, even)).toBe(23);
    expect(debitOf(4_999, even)).toBe(0);
    expect(debitOf(5_000, even)).toBe(1);
  });

  it("is divisible: no minimum, nothing for nothing", () => {
    expect(debitOf(0, PRICING)).toBe(0);
    // 0.001 USD → 0.0008 EUR × 2.5 = 0.002 EUR ÷ 0.50 = 0.004 credit → 0.
    expect(debitOf(1_000, PRICING)).toBe(0);
    // 0.005 USD → 0.02 credit.
    expect(debitOf(5_000, PRICING)).toBe(2);
  });

  it("stays exact on large amounts, beyond 2^53 in the intermediate product", () => {
    // 10 000 USD × 0.80 × 2.5 ÷ 0.50 = 40 000 credits.
    expect(debitOf(10_000_000_000, PRICING)).toBe(4_000_000);
  });

  it("prices at the client rate the gateway counts the live balance with, so both round alike (ADR 0039)", () => {
    const pricing = {
      microEurPerUsd: 923_456,
      costMultipleThousandths: 1_234,
      creditPriceMicroEur: 7_000_000,
    };
    // 16.279210 hundredths a dollar (16.2792100571… unrounded): 2.917832
    // USD is 47.4999… hundredths, 47, where the unrounded rate gives 47.50001.
    expect(clientRateOf(pricing)).toBe(16_279_210);
    expect(debitOf(2_917_832, pricing)).toBe(47);
  });

  it("makes a reference copy one credit, and a shorter copy its share, with fictitious settings", () => {
    // A 15-page copy: OCR at 0.001 USD a page and its correction at
    // 0.035 USD, 0.05 USD in all; 0.80 EUR a dollar, a credit at 1.00 EUR:
    // a multiple of 1.00 ÷ (0.05 × 0.80) = 25 makes it one credit.
    const pricing = {
      microEurPerUsd: 800_000,
      costMultipleThousandths: 25_000,
      creditPriceMicroEur: 1_000_000,
    };
    expect(debitOf(15 * 1_000 + 35_000, pricing)).toBe(100);
    // A 12-page copy, its correction shorter in proportion: 0.80 credit.
    expect(debitOf(12 * 1_000 + 28_000, pricing)).toBe(80);
  });

  it("takes a multiple with decimals", () => {
    // 1 USD × 0.80 × 1.125 ÷ 0.50 = 1.80 credits.
    expect(
      debitOf(1_000_000, { ...PRICING, costMultipleThousandths: 1_125 }),
    ).toBe(180);
  });
});

describe("eurosOfUsd", () => {
  it("converts micro-dollars to micro-euros at the rate, half up", () => {
    expect(eurosOfUsd(1_250_000, 800_000)).toBe(1_000_000);
    expect(eurosOfUsd(3, 500_000)).toBe(2);
    expect(eurosOfUsd(1, 400_000)).toBe(0);
  });
});

describe("eurosOfCredits", () => {
  it("values hundredths of a credit at its price, in micro-euros", () => {
    expect(eurosOfCredits(500, 500_000)).toBe(2_500_000);
    expect(eurosOfCredits(-150, 1_000_000)).toBe(-1_500_000);
    expect(eurosOfCredits(1, 333_333)).toBe(3_333);
  });
});

describe("clientRateOf", () => {
  it("gives the hundredths of a credit a million dollars of real cost is worth", () => {
    // 1 USD → 0.80 EUR × 2.5 = 2.00 EUR ÷ 0.50 EUR = 4 credits = 400 hundredths.
    expect(clientRateOf(PRICING)).toBe(400_000_000);
  });

  it("keeps six decimals of a hundredth a dollar, half up, and never 0", () => {
    // 1 USD → 0.923456 EUR × 1.234 ÷ 7.00 EUR = 0.1627921… credit.
    expect(
      clientRateOf({
        microEurPerUsd: 923_456,
        costMultipleThousandths: 1_234,
        creditPriceMicroEur: 7_000_000,
      }),
    ).toBe(16_279_210);
    expect(
      clientRateOf({
        microEurPerUsd: 1,
        costMultipleThousandths: 1,
        creditPriceMicroEur: 1_000_000_000_000,
      }),
    ).toBe(1);
  });
});

describe("creditsOfAmount", () => {
  it("grants an invoice's amount before tax ÷ the credit price, in hundredths", () => {
    // 50,00 € HT at 0,50 € a credit: 100 credits.
    expect(creditsOfAmount(5_000, 500_000)).toBe(10_000);
  });

  it("rounds to the nearest hundredth of a credit, half up", () => {
    // 10,00 € at 0,30 € a credit: 33,333… credits.
    expect(creditsOfAmount(1_000, 300_000)).toBe(3_333);
    // 1,00 € at 0,80 € a credit: 1,25 credits exactly.
    expect(creditsOfAmount(100, 800_000)).toBe(125);
    // 0,01 € at 0,08 € a credit: 0,125 credit, half up to 0,13.
    expect(creditsOfAmount(1, 80_000)).toBe(13);
  });
});
