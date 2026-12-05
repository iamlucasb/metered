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
      0,
    );
    // 6 000 credits in 30 days: 200 a day; 445 credits last 222 days.
    expect(projection).toEqual({
      kind: "threshold_on",
      day: "2030-10-10",
      consumedHundredths: 6_000,
      balanceHundredths: 44_500,
    });
  });

  it("dates the day the balance goes under the blocking threshold, an overdraft included", () => {
    const history = [
      {
        day: "2030-03-01",
        balanceHundredths: 1_000,
        consumedHundredths: 3_000,
      },
    ];
    // A credit a day: 10 credits above a threshold of 0 last 10 days; with
    // an overdraft of 20 credits, 30 credits last 30 days.
    expect(projectBalance(history, "2030-03-01", 0)).toMatchObject({
      kind: "threshold_on",
      day: "2030-03-11",
    });
    expect(projectBalance(history, "2030-03-01", -2_000)).toMatchObject({
      kind: "threshold_on",
      day: "2030-03-31",
    });
  });

  it("has no day to date without consumption, or once the balance is under the threshold", () => {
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
        0,
      ),
    ).toEqual({ kind: "no_consumption", balanceHundredths: 10_000 });
    // At the threshold, calls still pass (ADR 0032); under it, they do not.
    expect(
      projectBalance(
        [
          {
            day: "2030-02-25",
            balanceHundredths: -500,
            consumedHundredths: 500,
          },
        ],
        "2030-03-01",
        -500,
      ),
    ).toMatchObject({ kind: "threshold_on", day: "2030-03-01" });
    expect(
      projectBalance(
        [{ day: "2030-02-25", balanceHundredths: -1, consumedHundredths: 500 }],
        "2030-03-01",
        0,
      ),
    ).toEqual({ kind: "blocked", balanceHundredths: -1 });
    expect(projectBalance([], "2030-03-01", 0)).toEqual({
      kind: "no_consumption",
      balanceHundredths: 0,
    });
  });
});
