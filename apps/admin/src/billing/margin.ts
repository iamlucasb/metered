import type { AppModelUsage } from "@iamlucasb/metered-protocol";
import { eurosOfUsd } from "./credit-math";

/** A client's month: what it cost the operator, what was debited, the gap. */
export type MonthMargin = {
  /** Every call of the client's apps: failed attempts, copies never reported and internal calls included. */
  readonly realCostMicroUsd: number;
  /** Null without an exchange rate. */
  readonly realCostMicroEur: number | null;
  readonly debitedHundredths: number;
  /** The debited credits at the client's credit price. */
  readonly valueMicroEur: number;
  readonly marginMicroEur: number | null;
};

type Debited = {
  readonly debitedHundredths: number;
  readonly valueMicroEur: number;
};

/**
 * The margin of a client over a month (ADR 0018): the credits debited, in
 * euros, less the real cost of every call of the client's apps that month,
 * converted at the rate in force at the end of the month (now, for the month
 * under way).
 */
export function monthMargin(input: {
  readonly month: string;
  readonly apps: readonly string[];
  readonly usageRows: readonly AppModelUsage[];
  readonly debited: Debited | null;
  readonly exchangeRateAt: (at: string) => number | null;
  readonly nowMs: number;
}): MonthMargin {
  const apps = new Set(input.apps);
  return operatorMonthMargin({
    month: input.month,
    costMicroUsd: input.usageRows
      .filter((row) => apps.has(row.app))
      .reduce((sum, row) => sum + row.costMicroUsd, 0),
    debited: input.debited === null ? [] : [input.debited],
    exchangeRateAt: input.exchangeRateAt,
    nowMs: input.nowMs,
  });
}

/**
 * The operator's margin over a month: the credits debited to every client,
 * in euros, less the real cost of every call of the month, those of apps
 * without a client included, at the rate of {@link monthMargin}.
 */
export function operatorMonthMargin(input: {
  readonly month: string;
  readonly costMicroUsd: number;
  readonly debited: readonly Debited[];
  readonly exchangeRateAt: (at: string) => number | null;
  readonly nowMs: number;
}): MonthMargin {
  const [year, month] = input.month.split("-").map(Number);
  const monthEnd = Date.UTC(year ?? 0, month ?? 1, 1) - 1;
  const rate = input.exchangeRateAt(
    new Date(Math.min(monthEnd, input.nowMs)).toISOString(),
  );
  const realCostMicroEur =
    rate === null ? null : eurosOfUsd(input.costMicroUsd, rate);
  const valueMicroEur = input.debited.reduce(
    (sum, d) => sum + d.valueMicroEur,
    0,
  );
  return {
    realCostMicroUsd: input.costMicroUsd,
    realCostMicroEur,
    debitedHundredths: input.debited.reduce(
      (sum, d) => sum + d.debitedHundredths,
      0,
    ),
    valueMicroEur,
    marginMicroEur:
      realCostMicroEur === null ? null : valueMicroEur - realCostMicroEur,
  };
}
