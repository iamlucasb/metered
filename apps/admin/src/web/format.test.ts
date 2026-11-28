import { describe, expect, it } from "vitest";
import {
  formatCount,
  formatDateTime,
  formatPrice,
  formatUsd,
  formatUsdExact,
  monthLabel,
  monthOf,
} from "./format";

describe("formatUsd", () => {
  it.each([
    [0, "0,0000"],
    [49, "0,0000"],
    [50, "0,0001"],
    [3_750_000, "3,7500"],
    [12_345_678, "12,3457"],
    [1_234_567_890_123, "1\u202f234\u202f567,8901"],
  ])(
    "shows %i micro-dollars as %s dollars, rounded half up to 4 decimals",
    (micro, text) => {
      expect(formatUsd(micro)).toBe(text);
    },
  );

  it("shows the exact amount with six decimals", () => {
    expect(formatUsdExact(12_345_678)).toBe("12,345678");
    expect(formatUsdExact(5)).toBe("0,000005");
  });
});

describe("formatPrice", () => {
  it.each([
    [1, "1"],
    [0.1, "0,1"],
    [0.000001, "0,000001"],
    [12.5, "12,5"],
  ])("shows the price list amount %d as %s", (amount, text) => {
    expect(formatPrice(amount)).toBe(text);
  });
});

describe("formatCount", () => {
  it("groups thousands with a narrow space", () => {
    expect(formatCount(1_234_567)).toBe("1\u202f234\u202f567");
  });
});

describe("dates and months", () => {
  it("shows a time in UTC, to the minute", () => {
    expect(formatDateTime("2030-01-03T10:04:59.999Z")).toBe(
      "2030-01-03 10:04 UTC",
    );
  });

  it("names a month in French", () => {
    expect(monthLabel("2030-01")).toBe("janvier 2030");
  });

  it("finds the UTC month of a time", () => {
    expect(monthOf(Date.UTC(2030, 0, 31, 23, 59))).toBe("2030-01");
  });
});
