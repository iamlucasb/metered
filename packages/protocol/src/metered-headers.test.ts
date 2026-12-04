import { describe, expect, it } from "vitest";
import { METERED_HEADERS, readBalanceHeaders } from "./metered-headers.ts";

const balanceHeaders = {
  "X-Metered-Balance": "-250",
  "X-Metered-Threshold": "-500",
  "X-Metered-Version": "42",
  "X-Metered-As-Of": "2030-01-15T10:30:00.000Z",
};

describe("METERED_HEADERS", () => {
  it("names the headers the gateway adds to its own responses", () => {
    expect(METERED_HEADERS).toEqual({
      balance: "X-Metered-Balance",
      threshold: "X-Metered-Threshold",
      version: "X-Metered-Version",
      asOf: "X-Metered-As-Of",
      error: "X-Metered-Error",
      requestId: "X-Metered-Request-Id",
    });
  });
});

describe("readBalanceHeaders", () => {
  it("reads the live balance a relayed response carries, in hundredths", () => {
    expect(readBalanceHeaders(new Headers(balanceHeaders))).toEqual({
      balanceHundredths: -250,
      thresholdHundredths: -500,
      version: 42,
      asOf: "2030-01-15T10:30:00.000Z",
    });
  });

  it("finds nothing on a response without them, from an older gateway", () => {
    expect(readBalanceHeaders(new Headers())).toBeNull();
  });

  it("finds nothing when one of them is missing", () => {
    for (const name of Object.keys(balanceHeaders)) {
      const headers = new Headers(balanceHeaders);
      headers.delete(name);
      expect(readBalanceHeaders(headers)).toBeNull();
    }
  });

  it.each([
    ["a decimal amount", { "X-Metered-Balance": "12.5" }],
    ["an amount with a unit", { "X-Metered-Balance": "125 credits" }],
    ["a negative version", { "X-Metered-Version": "-1" }],
    ["a local time", { "X-Metered-As-Of": "2030-01-15T11:30:00+01:00" }],
  ])("finds nothing when one is malformed: %s", (_, change) => {
    expect(
      readBalanceHeaders(new Headers({ ...balanceHeaders, ...change })),
    ).toBeNull();
  });
});
