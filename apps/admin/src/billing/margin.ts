import type { AppModelUsage } from "@metered/protocol";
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
  readonly debited: {
    readonly debitedHundredths: number;
    readonly valueMicroEur: number;
  } | null;
  readonly exchangeRateAt: (at: string) => number | null;
  readonly nowMs: number;
}): MonthMargin {
  const apps = new Set(input.apps);
  const realCostMicroUsd = input.usageRows
    .filter((row) => apps.has(row.app))
    .reduce((sum, row) => sum + row.costMicroUsd, 0);
  const [year, month] = input.month.split("-").map(Number);
  const monthEnd = Date.UTC(year ?? 0, month ?? 1, 1) - 1;
  const rate = input.exchangeRateAt(
    new Date(Math.min(monthEnd, input.nowMs)).toISOString(),
  );
  const realCostMicroEur =
    rate === null ? null : eurosOfUsd(realCostMicroUsd, rate);
  const valueMicroEur = input.debited?.valueMicroEur ?? 0;
  return {
    realCostMicroUsd,
    realCostMicroEur,
    debitedHundredths: input.debited?.debitedHundredths ?? 0,
    valueMicroEur,
    marginMicroEur:
      realCostMicroEur === null ? null : valueMicroEur - realCostMicroEur,
  };
}
