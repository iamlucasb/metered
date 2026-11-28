import { describe, expect, it } from "vitest";
import {
  formatCents,
  formatCount,
  formatCredits,
  formatDateTime,
  formatDay,
  formatEuros,
  formatMultiple,
  formatPrice,
  formatRate,
  formatUsd,
  formatUsdExact,
  monthLabel,
  monthOf,
  parseDecimal,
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

const NNBSP = "\u202f";

describe("money and credits", () => {
  it.each([
    [0, "0,00"],
    [24, "0,24"],
    [123_456, `1${NNBSP}234,56`],
    [-150, "-1,50"],
    [-5, "-0,05"],
  ])("shows %i hundredths as %s credits", (hundredths, text) => {
    expect(formatCredits(hundredths)).toBe(text);
  });

  it.each([
    [0, "0,00\u00a0€"],
    [4_999, "0,00\u00a0€"],
    [5_000, "0,01\u00a0€"],
    [1_234_567_890, `1${NNBSP}234,57\u00a0€`],
    [-2_500_000, "-2,50\u00a0€"],
  ])("shows %i micro-euros as %s, half up", (microEur, text) => {
    expect(formatEuros(microEur)).toBe(text);
  });

  it("shows cents, a day, a multiple and a rate the French way", () => {
    expect(formatCents(123_456)).toBe(`1${NNBSP}234,56\u00a0€`);
    expect(formatDay("2030-01-10")).toBe("10/01/2030");
    expect(formatMultiple(2_500)).toBe("×\u00a02,5");
    expect(formatMultiple(3_000)).toBe("×\u00a03");
    expect(formatRate(800_000)).toBe("0,80");
    expect(formatRate(912_345)).toBe("0,912345");
  });
});

describe("parseDecimal", () => {
  it.each([
    ["12", 2, 1_200],
    ["12,5", 2, 1_250],
    ["12.05", 2, 1_205],
    [" 1 234,56 ", 2, 123_456],
    [`1${NNBSP}234,56`, 2, 123_456],
    ["-3,5", 2, -350],
    ["0,92", 6, 920_000],
    ["2,5", 3, 2_500],
  ])("reads %s with %i decimals as %i", (text, decimals, value) => {
    expect(parseDecimal(text, decimals)).toBe(value);
  });

  it.each([["12,345"], [""], ["abc"], ["1,2,3"], ["1e3"], ["--1"]])(
    "refuses %s",
    (text) => {
      expect(parseDecimal(text, 2)).toBeNull();
    },
  );
});
