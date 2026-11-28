import { readFileSync } from "node:fs";
import {
  type ModelPrice,
  type PriceList,
  type Provider,
  priceListSchema,
} from "@metered/protocol";

/**
 * What one call used, as the provider reports it. `inputTokens` counts every
 * input token, the cached and cache-written ones included; `outputTokens`
 * counts reasoning (thoughts) included; `units` counts pages of OCR.
 */
export type Usage = {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly units: number;
};

export const NO_USAGE: Usage = {
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  units: 0,
};

/** Turns the usage of a call into its cost, with one price list version. */
export type Pricer = {
  readonly version: string;
  /**
   * The cost in integer micro-dollars, or null when the model is not in the
   * price list (a call that used nothing costs 0 whatever its model). Token
   * costs are rounded to the nearest micro-dollar, half up.
   */
  costOf(provider: Provider, model: string | null, usage: Usage): number | null;
  /** Whether the price list holds the model, by its id or an alias. */
  hasPrice(provider: Provider, model: string): boolean;
};

type MicroPrice = {
  readonly input: bigint;
  readonly cachedInput: bigint;
  readonly cacheWrite: bigint;
  readonly output: bigint;
  readonly unit: bigint;
};

const MICRO = 1_000_000;
const TOKENS_PER_PRICE = 1_000_000n;

/** A USD amount with at most six decimals, as integer micro-dollars. */
function micro(amount: number | undefined): bigint {
  return BigInt(Math.round((amount ?? 0) * MICRO));
}

function microPriceOf(price: ModelPrice): MicroPrice {
  const tokens = price.perMillionTokens;
  const input = micro(tokens?.input);
  return {
    input,
    cachedInput:
      tokens?.cachedInput === undefined ? input : micro(tokens.cachedInput),
    cacheWrite:
      tokens?.cacheWrite === undefined ? input : micro(tokens.cacheWrite),
    output: micro(tokens?.output),
    unit: micro(price.perUnit?.price),
  };
}

function isEmpty(usage: Usage): boolean {
  return (
    usage.inputTokens === 0 &&
    usage.outputTokens === 0 &&
    usage.cacheWriteTokens === 0 &&
    usage.units === 0
  );
}

export function createPricer(list: PriceList): Pricer {
  const prices = new Map<string, MicroPrice>();
  for (const price of list.models) {
    const micro = microPriceOf(price);
    for (const id of [price.model, ...(price.aliases ?? [])]) {
      prices.set(`${price.provider}/${id}`, micro);
    }
  }
  return {
    version: list.version,
    costOf(provider, model, usage) {
      if (isEmpty(usage)) return 0;
      const price =
        model === null ? undefined : prices.get(`${provider}/${model}`);
      if (price === undefined) return null;
      const cached = BigInt(usage.cachedInputTokens);
      const written = BigInt(usage.cacheWriteTokens);
      const uncached = BigInt(usage.inputTokens) - cached - written;
      const tokenMicroTimesMillion =
        (uncached > 0n ? uncached : 0n) * price.input +
        cached * price.cachedInput +
        written * price.cacheWrite +
        BigInt(usage.outputTokens) * price.output;
      const tokenMicro =
        (tokenMicroTimesMillion + TOKENS_PER_PRICE / 2n) / TOKENS_PER_PRICE;
      return Number(tokenMicro + BigInt(usage.units) * price.unit);
    },
    hasPrice(provider, model) {
      return prices.has(`${provider}/${model}`);
    },
  };
}

/**
 * The operator's price list file, checked against the schema: the gateway
 * does not start on an invalid file. A model missing from it is not an
 * error: its calls are refused, unless an app key allows unpriced models,
 * and then recorded without a cost.
 */
export function readPriceList(path: string): PriceList {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const reason =
      error instanceof SyntaxError ? "not valid JSON" : "not readable";
    throw new Error(`Price list (PRICE_LIST_PATH): ${reason}`);
  }
  const parsed = priceListSchema.safeParse(value);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (issue) => `${issue.path.join(".")}: ${issue.message}`,
    );
    throw new Error(
      `Price list (PRICE_LIST_PATH):\n- ${problems.join("\n- ")}`,
    );
  }
  return parsed.data;
}
