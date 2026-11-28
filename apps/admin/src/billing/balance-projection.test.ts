import { describe, expect, it } from "vitest";
import { projectBalance } from "./balance-projection";

describe("projectBalance", () => {
  it("dates the zero at the pace of the last 30 days' consumption", () => {
    const projection = projectBalance(
      [
        // Older than 30 days: not part of the pace.
        {
          day: "2030-01-01",
          balanceHundredths: 50_000,
          consumedHundredths: 9_000,
        },
        {
          day: "2030-02-10",
          balanceHundredths: 47_000,
          consumedHundredths: 3_000,
        },
        {
          day: "2030-03-01",
          balanceHundredths: 44_000,
          consumedHundredths: 3_500,
        },
        {
          day: "2030-03-02",
          balanceHundredths: 44_500,
          consumedHundredths: -500,
        },
      ],
      "2030-03-02",
    );
    // 6 000 credits in 30 days: 200 a day; 445 credits last 222 days.
    expect(projection).toEqual({
      kind: "zero_on",
      day: "2030-10-10",
      consumedHundredths: 6_000,
      balanceHundredths: 44_500,
    });
  });

  it("has no zero to date without consumption, or once the balance is spent", () => {
    expect(
      projectBalance(
        [
          {
            day: "2030-01-01",
            balanceHundredths: 10_000,
            consumedHundredths: 500,
          },
        ],
        "2030-03-01",
      ),
    ).toEqual({ kind: "no_consumption", balanceHundredths: 10_000 });
    expect(
      projectBalance(
        [{ day: "2030-02-25", balanceHundredths: 0, consumedHundredths: 500 }],
        "2030-03-01",
      ),
    ).toEqual({ kind: "spent", balanceHundredths: 0 });
    expect(projectBalance([], "2030-03-01")).toEqual({
      kind: "no_consumption",
      balanceHundredths: 0,
    });
  });
});
