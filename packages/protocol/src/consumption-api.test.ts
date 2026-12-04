import { describe, expect, it } from "vitest";
import {
  consumptionReportSchema,
  creditBalanceSchema,
} from "./consumption-api.ts";

const report = {
  copyRef: "c8f2b6d4a1e94f0b9a7d3c5e2f1a0b9c",
  attemptRef: "Zx3_kQ-9mP2rT7vW",
  finishedAt: "2030-01-15T10:00:00Z",
};

describe("consumption report", () => {
  it("holds a copy ref, an attempt ref and a UTC time", () => {
    expect(consumptionReportSchema.parse(report)).toEqual(report);
    expect(
      consumptionReportSchema.safeParse({
        ...report,
        finishedAt: "2030-01-15T10:00:00.123Z",
      }).success,
    ).toBe(true);
  });

  it("refuses anything else: a label, a cost, the internal ref, a local time", () => {
    for (const value of [
      { ...report, label: "Copy of a learner" },
      { ...report, measuredCost: 12 },
      { ...report, copyRef: "internal" },
      { ...report, finishedAt: "2030-01-15T11:00:00+01:00" },
      { ...report, finishedAt: "15/01/2030" },
      { copyRef: report.copyRef, finishedAt: report.finishedAt },
    ]) {
      expect(consumptionReportSchema.safeParse(value).success).toBe(false);
    }
  });
});

const balance = {
  app: "sample-app-prod",
  balanceHundredths: 12345,
  lowBalanceThresholdHundredths: 5000,
  asOf: "2030-01-15T10:30:00.000Z",
  pendingReports: 1,
  thresholdHundredths: -500,
  version: 41,
  blocked: false,
};

describe("credit balance", () => {
  it("reads the live balance, the threshold, the client state's version and whether the app is blocked", () => {
    expect(creditBalanceSchema.parse(balance)).toEqual(balance);
    const blocked = {
      ...balance,
      balanceHundredths: -510,
      version: 42,
      blocked: true,
    };
    expect(creditBalanceSchema.parse(blocked)).toEqual(blocked);
  });

  it("refuses the balance of a gateway that does not refuse calls on it", () => {
    const { thresholdHundredths, version, blocked, ...older } = balance;
    expect(creditBalanceSchema.safeParse(older).success).toBe(false);
  });

  it("refuses a decimal amount, a negative version or anything else", () => {
    for (const value of [
      { ...balance, thresholdHundredths: -5.5 },
      { ...balance, version: -1 },
      { ...balance, blocked: "yes" },
      { ...balance, client: "A client's name" },
    ]) {
      expect(creditBalanceSchema.safeParse(value).success).toBe(false);
    }
  });
});
