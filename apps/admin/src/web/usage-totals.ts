import type { AppModelUsage, Provider } from "@iamlucasb/metered-protocol";

/** Totals of a group of a month's usage rows. */
export type UsageTotals = {
  readonly calls: number;
  readonly callsWithoutPrice: number;
  readonly callsWithUnknownUsage: number;
  readonly failedCalls: number;
  readonly costMicroUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly units: number;
};

const EMPTY: UsageTotals = {
  calls: 0,
  callsWithoutPrice: 0,
  callsWithUnknownUsage: 0,
  failedCalls: 0,
  costMicroUsd: 0,
  inputTokens: 0,
  outputTokens: 0,
  units: 0,
};

function add(total: UsageTotals, row: AppModelUsage): UsageTotals {
  return {
    calls: total.calls + row.calls,
    callsWithoutPrice: total.callsWithoutPrice + row.callsWithoutPrice,
    callsWithUnknownUsage:
      total.callsWithUnknownUsage + row.callsWithUnknownUsage,
    failedCalls: total.failedCalls + row.failedCalls,
    costMicroUsd: total.costMicroUsd + row.costMicroUsd,
    inputTokens: total.inputTokens + row.usage.inputTokens,
    outputTokens: total.outputTokens + row.usage.outputTokens,
    units: total.units + row.usage.units,
  };
}

/** All the rows summed. */
export function totalOf(rows: readonly AppModelUsage[]): UsageTotals {
  return rows.reduce(add, EMPTY);
}

/** The rows summed per key, in the order keys first appear. */
export function totalsBy<K extends string>(
  rows: readonly AppModelUsage[],
  keyOf: (row: AppModelUsage) => K,
): { readonly key: K; readonly totals: UsageTotals }[] {
  const groups = new Map<K, UsageTotals>();
  for (const row of rows) {
    const key = keyOf(row);
    groups.set(key, add(groups.get(key) ?? EMPTY, row));
  }
  return [...groups].map(([key, totals]) => ({ key, totals }));
}

export const PROVIDER_LABELS: Record<Provider, string> = {
  openai: "OpenAI",
  gemini: "Gemini (Vertex AI)",
  mistral: "Mistral",
};
