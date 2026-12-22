import { describe, expect, it } from "vitest";
import {
  dayIn,
  daysOfMonth,
  formatCents,
  formatCount,
  formatCountOf,
  formatCreditPrice,
  formatCredits,
  formatCreditsOf,
  formatDateTime,
  formatDay,
  formatEuros,
  formatMultiple,
  formatPrice,
  formatRate,
  formatShare,
  formatUsd,
  formatUsdExact,
  formatUsdShort,
  monthLabel,
  monthName,
  monthOf,
  monthsUpTo,
  parseDecimal,
  setDisplayTimeZone,
  shortMonthLabel,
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

  it("shows a cap without trailing zeros", () => {
    expect(formatUsdShort(20_000_000)).toBe("20");
    expect(formatUsdShort(100_000_000)).toBe("100");
    expect(formatUsdShort(2_500_000)).toBe("2,5");
    expect(formatUsdShort(0)).toBe("0");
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

describe("formatCreditsOf", () => {
  it("writes crédit in the singular under 2, as the rest of the interface", () => {
    expect(formatCreditsOf(15)).toBe("0,15 crédit");
    expect(formatCreditsOf(199)).toBe("1,99 crédit");
    expect(formatCreditsOf(200)).toBe("2,00 crédits");
    expect(formatCreditsOf(-15)).toBe("-0,15 crédit");
  });
});

describe("formatCountOf", () => {
  it("puts the noun in the singular under 2, as French has it", () => {
    expect(formatCountOf(0, "appel", "appels")).toBe("0 appel");
    expect(formatCountOf(1, "appel", "appels")).toBe("1 appel");
    expect(formatCountOf(2, "appel", "appels")).toBe("2 appels");
    expect(formatCountOf(1_500, "copie", "copies")).toBe("1\u202f500 copies");
  });
});

describe("formatCount", () => {
  it("groups thousands with a narrow space", () => {
    expect(formatCount(1_234_567)).toBe("1\u202f234\u202f567");
  });
});

describe("dates and months", () => {
  it("shows a time in the operator's time zone, to the minute, as days are shown", () => {
    expect(formatDateTime("2030-01-03T10:04:59.999Z")).toBe("03/01/2030 11:04");
    expect(formatDateTime("2030-07-03T22:30:00.000Z")).toBe("04/07/2030 00:30");
    setDisplayTimeZone("UTC");
    try {
      expect(formatDateTime("2030-07-03T22:30:00.000Z")).toBe(
        "03/07/2030 22:30",
      );
    } finally {
      setDisplayTimeZone("Europe/Paris");
    }
  });

  it("gives the operator's day of a time", () => {
    expect(dayIn(Date.UTC(2030, 6, 3, 22, 30))).toBe("2030-07-04");
  });

  it("names a month in French", () => {
    expect(monthLabel("2030-01")).toBe("janvier 2030");
  });

  it("names a month without its year, as « Consommé en décembre » does", () => {
    expect(monthName("2030-12")).toBe("décembre");
  });

  it("names a month in short, as tabs and chart axes do", () => {
    expect(shortMonthLabel("2030-02")).toBe("févr.");
    expect(shortMonthLabel("2030-06")).toBe("juin");
  });

  it("lists the months up to a month, oldest first, across a year", () => {
    expect(monthsUpTo("2030-02", 4)).toEqual([
      "2029-11",
      "2029-12",
      "2030-01",
      "2030-02",
    ]);
  });

  it("lists every day of a month", () => {
    expect(daysOfMonth("2030-02")).toHaveLength(28);
    expect(daysOfMonth("2032-02").at(-1)).toBe("2032-02-29");
    expect(daysOfMonth("2030-01")[0]).toBe("2030-01-01");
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

  it.each([
    [104_000, "0,104\u00a0€"],
    [500_000, "0,50\u00a0€"],
    [1_000_001, "1,000001\u00a0€"],
  ])(
    "shows a credit price of %i micro-euros as %s, never rounded",
    (microEur, text) => {
      expect(formatCreditPrice(microEur)).toBe(text);
    },
  );

  it("shows cents, a day, a multiple and a rate the French way", () => {
    expect(formatCents(123_456)).toBe(`1${NNBSP}234,56\u00a0€`);
    expect(formatDay("2030-01-10")).toBe("10/01/2030");
    expect(formatMultiple(2_500)).toBe("×\u00a02,5");
    expect(formatMultiple(3_000)).toBe("×\u00a03");
    expect(formatRate(800_000)).toBe("0,80");
    expect(formatRate(912_345)).toBe("0,912345");
  });
});

describe("formatShare", () => {
  it("shows a part of a whole as a percentage with one decimal, rounded half up", () => {
    expect(formatShare(3, 53)).toBe("5,7\u00a0%");
    expect(formatShare(1, 2000)).toBe("0,1\u00a0%");
    expect(formatShare(-1, 4)).toBe("-25,0\u00a0%");
    expect(formatShare(1, 0)).toBe("—");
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
