import type { AppModelUsage } from "@iamlucasb/metered-protocol";
import { describe, expect, it } from "vitest";
import { monthMargin, operatorMonthMargin } from "./margin";

const NO_USAGE = {
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  units: 0,
};

function row(app: string, costMicroUsd: number): AppModelUsage {
  return {
    app,
    provider: "openai",
    model: "example-openai-text-model",
    calls: 1,
    callsWithoutPrice: 0,
    callsWithUnknownUsage: 0,
    failedCalls: 0,
    costMicroUsd,
    usage: NO_USAGE,
  };
}

describe("monthMargin", () => {
  const rows = [
    row("sample-app-prod", 2_000_000),
    row("sample-app-preprod", 500_000),
    row("other-app", 9_000_000),
  ];

  it("sets the credits debited in euros against the real cost of every call of the client's apps", () => {
    const asked: string[] = [];
    const margin = monthMargin({
      month: "2030-01",
      apps: ["sample-app-prod", "sample-app-preprod"],
      usageRows: rows,
      debited: { debitedHundredths: 1_000, valueMicroEur: 5_000_000 },
      exchangeRateAt: (at) => {
        asked.push(at);
        return 800_000;
      },
      nowMs: Date.UTC(2030, 2, 1),
    });
    // 2.50 USD at 0.80 = 2.00 EUR of cost, 5.00 EUR debited.
    expect(margin).toEqual({
      realCostMicroUsd: 2_500_000,
      realCostMicroEur: 2_000_000,
      debitedHundredths: 1_000,
      valueMicroEur: 5_000_000,
      marginMicroEur: 3_000_000,
    });
    // The rate in force at the end of the month.
    expect(asked).toEqual(["2030-01-31T23:59:59.999Z"]);
  });

  it("takes the rate of now for the month under way, and says when there is none", () => {
    const asked: string[] = [];
    const margin = monthMargin({
      month: "2030-01",
      apps: ["sample-app-prod"],
      usageRows: rows,
      debited: null,
      exchangeRateAt: (at) => {
        asked.push(at);
        return null;
      },
      nowMs: Date.UTC(2030, 0, 15, 12),
    });
    expect(asked).toEqual(["2030-01-15T12:00:00.000Z"]);
    expect(margin).toEqual({
      realCostMicroUsd: 2_000_000,
      realCostMicroEur: null,
      debitedHundredths: 0,
      valueMicroEur: 0,
      marginMicroEur: null,
    });
  });
});

describe("operatorMonthMargin", () => {
  it("sets every client's debits against the cost of every call of the month, apps without a client included", () => {
    const asked: string[] = [];
    const margin = operatorMonthMargin({
      month: "2030-01",
      costMicroUsd: 11_500_000,
      debited: [
        { debitedHundredths: 1_000, valueMicroEur: 5_000_000 },
        { debitedHundredths: 3_000, valueMicroEur: 9_000_000 },
      ],
      exchangeRateAt: (at) => {
        asked.push(at);
        return 800_000;
      },
      nowMs: Date.UTC(2030, 2, 1),
    });
    // 11.50 USD at 0.80 = 9.20 EUR of cost, 14.00 EUR debited.
    expect(margin).toEqual({
      realCostMicroUsd: 11_500_000,
      realCostMicroEur: 9_200_000,
      debitedHundredths: 4_000,
      valueMicroEur: 14_000_000,
      marginMicroEur: 4_800_000,
    });
    expect(asked).toEqual(["2030-01-31T23:59:59.999Z"]);
  });
});
