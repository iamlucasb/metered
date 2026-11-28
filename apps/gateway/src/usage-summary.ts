import type { Usage } from "./pricing";
import type { ModelUsageTotal, Store } from "./store";

const USAGE = [
  "Usage:",
  "  bun run usage:summary --month YYYY-MM   the month's usage and cost, per provider and model",
].join("\n");

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

const HEADER = [
  "provider",
  "model",
  "calls",
  "calls without price",
  "calls with unknown usage",
  "input tokens",
  "cached input tokens",
  "cache write tokens",
  "output tokens",
  "units",
  "cost USD",
].join("\t");

export type UsageSummaryResult = { exitCode: 0 | 1; output: string };

/** Integer micro-dollars as dollars with six decimals, without floats. */
function dollars(microUsd: number): string {
  const whole = Math.floor(microUsd / 1_000_000);
  const fraction = String(microUsd % 1_000_000).padStart(6, "0");
  return `${whole}.${fraction}`;
}

function sum(
  totals: readonly ModelUsageTotal[],
): Omit<ModelUsageTotal, "provider" | "model"> {
  const add = (pick: (usage: Usage) => number) =>
    totals.reduce((total, row) => total + pick(row.usage), 0);
  return {
    calls: totals.reduce((total, row) => total + row.calls, 0),
    callsWithoutPrice: totals.reduce(
      (total, row) => total + row.callsWithoutPrice,
      0,
    ),
    callsWithUnknownUsage: totals.reduce(
      (total, row) => total + row.callsWithUnknownUsage,
      0,
    ),
    usage: {
      inputTokens: add((usage) => usage.inputTokens),
      cachedInputTokens: add((usage) => usage.cachedInputTokens),
      cacheWriteTokens: add((usage) => usage.cacheWriteTokens),
      outputTokens: add((usage) => usage.outputTokens),
      units: add((usage) => usage.units),
    },
    costMicroUsd: totals.reduce((total, row) => total + row.costMicroUsd, 0),
  };
}

function line(
  provider: string,
  model: string,
  total: Omit<ModelUsageTotal, "provider" | "model">,
): string {
  return [
    provider,
    model,
    total.calls,
    total.callsWithoutPrice,
    total.callsWithUnknownUsage,
    total.usage.inputTokens,
    total.usage.cachedInputTokens,
    total.usage.cacheWriteTokens,
    total.usage.outputTokens,
    total.usage.units,
    dollars(total.costMicroUsd),
  ].join("\t");
}

/**
 * `usage:summary --month YYYY-MM`: the month's usage records summed per
 * provider and model, then per provider and for the month, as tab-separated
 * lines to set against the providers' invoices. Counters and costs only:
 * no ref, no app.
 */
export function runUsageSummary(
  args: readonly string[],
  store: Pick<Store, "monthUsage">,
): UsageSummaryResult {
  const [flag, month] = args;
  if (flag !== "--month" || month === undefined || !MONTH.test(month)) {
    return { exitCode: 1, output: USAGE };
  }
  const { models, priceListVersions } = store.monthUsage(month);
  if (models.length === 0) {
    return { exitCode: 0, output: `No calls in ${month}.` };
  }
  const lines = [
    `Usage in ${month} (UTC). Costs in USD; calls without a price or with unknown usage are left out of the cost.`,
    HEADER,
    ...models.map((row) => line(row.provider, row.model ?? "(unknown)", row)),
  ];
  const providers = [...new Set(models.map((row) => row.provider))];
  for (const provider of providers) {
    lines.push(
      line(
        provider,
        "all models",
        sum(models.filter((row) => row.provider === provider)),
      ),
    );
  }
  const monthTotal = sum(models);
  lines.push(line("all", "all models", monthTotal));
  const unknown = monthTotal.callsWithUnknownUsage;
  if (unknown > 0) {
    lines.push(
      `${unknown} ${unknown === 1 ? "call" : "calls"} with unknown usage: the provider may have billed more than the cost shown.`,
    );
  }
  lines.push(`Price list versions: ${priceListVersions.join(", ")}`);
  return { exitCode: 0, output: lines.join("\n") };
}
