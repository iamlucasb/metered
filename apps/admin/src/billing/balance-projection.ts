import type { BalanceDay } from "./ledger";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The days of consumption the pace is taken over. */
export const PACE_DAYS = 30;

/** Where a client's balance heads if its apps keep their recent pace. */
export type BalanceProjection =
  | {
      readonly kind: "threshold_on";
      /**
       * `YYYY-MM-DD`: the day the balance reaches the blocking threshold,
       * roughly; the gateway refuses calls under it (ADR 0032).
       */
      readonly day: string;
      /** Credits consumed over the last {@link PACE_DAYS} days. */
      readonly consumedHundredths: number;
      readonly balanceHundredths: number;
    }
  /** Nothing consumed over the last {@link PACE_DAYS} days. */
  | { readonly kind: "no_consumption"; readonly balanceHundredths: number }
  /** The balance is already under the blocking threshold. */
  | { readonly kind: "blocked"; readonly balanceHundredths: number };

/**
 * Projects the balance down to the blocking threshold at the pace of the last {@link PACE_DAYS} days,
 * today included: the credits consumed then (debits less refunds), spread
 * evenly. Integers only; the day is rounded down.
 */
export function projectBalance(
  history: readonly BalanceDay[],
  today: string,
  blockingThresholdHundredths: number,
): BalanceProjection {
  const balanceHundredths = history.at(-1)?.balanceHundredths ?? 0;
  if (history.length > 0 && balanceHundredths < blockingThresholdHundredths) {
    return { kind: "blocked", balanceHundredths };
  }
  const todayMs = Date.parse(`${today}T00:00:00.000Z`);
  const since = new Date(todayMs - PACE_DAYS * DAY_MS)
    .toISOString()
    .slice(0, 10);
  const consumedHundredths = history
    .filter((day) => day.day > since && day.day <= today)
    .reduce((sum, day) => sum + day.consumedHundredths, 0);
  if (consumedHundredths <= 0) {
    return { kind: "no_consumption", balanceHundredths };
  }
  const days = Math.floor(
    ((balanceHundredths - blockingThresholdHundredths) * PACE_DAYS) /
      consumedHundredths,
  );
  return {
    kind: "threshold_on",
    day: new Date(todayMs + days * DAY_MS).toISOString().slice(0, 10),
    consumedHundredths,
    balanceHundredths,
  };
}
