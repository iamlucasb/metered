import type { ModelPrice, TokenPrices } from "@iamlucasb/metered-protocol";

/**
 * A price field of a model, flat: `input`, `cachedInput`, `cacheWrite`,
 * `output` (USD per million tokens), `page` (USD per page), the same token
 * fields of a tier as `tiers.<input size>.<field>` and of the batch API as
 * `batch.<field>`. Imports, diffs and the operator's own prices all speak in
 * these fields.
 */
export type PriceField = string;

/** Prices per field, in integer micro-dollars (ADR 0004). */
export type PriceFields = ReadonlyMap<PriceField, number>;

const TOKEN_FIELDS = ["input", "cachedInput", "cacheWrite", "output"] as const;
type TokenField = (typeof TOKEN_FIELDS)[number];

/** Every field a price may hold. */
export const PRICE_FIELD =
  /^(?:(?:tiers\.[1-9]\d{0,9}\.|batch\.)?(?:input|cachedInput|cacheWrite|output)|page)$/;

const MICRO = 1_000_000;

/** USD with at most six decimals, as integer micro-dollars. */
export const microOf = (usd: number) => Math.round(usd * MICRO);
const usdOf = (micro: number) => micro / MICRO;

function addTokenPrices(
  fields: Map<PriceField, number>,
  prefix: string,
  prices: TokenPrices | undefined,
) {
  for (const field of TOKEN_FIELDS) {
    const value = prices?.[field];
    if (value !== undefined) fields.set(`${prefix}${field}`, microOf(value));
  }
}

/** The price fields of a price list entry. */
export function priceFieldsOf(price: ModelPrice): Map<PriceField, number> {
  const fields = new Map<PriceField, number>();
  addTokenPrices(fields, "", price.perMillionTokens);
  for (const tier of price.tiers ?? []) {
    addTokenPrices(
      fields,
      `tiers.${tier.aboveInputTokens}.`,
      tier.perMillionTokens,
    );
  }
  if (price.perUnit !== undefined) {
    fields.set("page", microOf(price.perUnit.price));
  }
  addTokenPrices(fields, "batch.", price.batch?.perMillionTokens);
  return fields;
}

/** Token prices from fields; null without both an input and an output. */
function tokenPricesOf(
  fields: PriceFields,
  prefix: string,
): TokenPrices | null {
  const value = (field: TokenField) => fields.get(`${prefix}${field}`);
  const input = value("input");
  const output = value("output");
  if (input === undefined || output === undefined) return null;
  const cachedInput = value("cachedInput");
  const cacheWrite = value("cacheWrite");
  return {
    input: usdOf(input),
    ...(cachedInput !== undefined && { cachedInput: usdOf(cachedInput) }),
    ...(cacheWrite !== undefined && { cacheWrite: usdOf(cacheWrite) }),
    output: usdOf(output),
  };
}

/** The prices part of an entry, from fields. */
export type PriceParts = Pick<
  ModelPrice,
  "perMillionTokens" | "tiers" | "perUnit" | "batch"
>;

/**
 * The prices of an entry from its fields; null when they do not make one:
 * a token price needs an input and an output, a tier a base token price.
 */
export function pricePartsOf(fields: PriceFields): PriceParts | null {
  const base = tokenPricesOf(fields, "");
  const tierSizes = [
    ...new Set(
      [...fields.keys()]
        .map((field) => /^tiers\.(\d+)\./.exec(field)?.[1])
        .filter((size) => size !== undefined)
        .map(Number),
    ),
  ].sort((a, b) => a - b);
  const tiers = tierSizes.map((size) => ({
    aboveInputTokens: size,
    perMillionTokens: tokenPricesOf(fields, `tiers.${size}.`),
  }));
  const page = fields.get("page");
  const batch = tokenPricesOf(fields, "batch.");
  if (base === null && page === undefined) return null;
  if (tiers.length > 0 && base === null) return null;
  if (tiers.some((tier) => tier.perMillionTokens === null)) return null;
  return {
    ...(base !== null && { perMillionTokens: base }),
    ...(tiers.length > 0 && {
      tiers: tiers.map((tier) => ({
        aboveInputTokens: tier.aboveInputTokens,
        perMillionTokens: tier.perMillionTokens as TokenPrices,
      })),
    }),
    ...(page !== undefined && {
      perUnit: { unit: "page", price: usdOf(page) },
    }),
    ...(batch !== null && { batch: { perMillionTokens: batch } }),
  };
}

/**
 * What a model's prices lack to make an entry, in French, such as
 * `le prix de sortie`; empty when they make one.
 */
export function missingPrices(fields: PriceFields): string[] {
  if (pricePartsOf(fields) !== null) return [];
  if (fields.size === 0) {
    return ["tout prix : entrée et sortie par token, ou un prix par page"];
  }
  const missing: string[] = [];
  const lacks = (prefix: string, after: string) => {
    if (!fields.has(`${prefix}input`)) missing.push(`le prix d'entrée${after}`);
    if (!fields.has(`${prefix}output`))
      missing.push(`le prix de sortie${after}`);
  };
  lacks("", "");
  const sizes = new Set(
    [...fields.keys()]
      .map((field) => /^tiers\.(\d+)\./.exec(field)?.[1])
      .filter((size) => size !== undefined),
  );
  for (const size of sizes) {
    lacks(
      `tiers.${size}.`,
      ` au-delà de ${Number(size).toLocaleString("fr-FR")} tokens`,
    );
  }
  return missing;
}

const TOKEN_LABELS: Record<TokenField, string> = {
  input: "entrée",
  cachedInput: "entrée en cache",
  cacheWrite: "écriture en cache",
  output: "sortie",
};

/** A field as the operator reads it, in French. */
export function priceFieldLabel(field: PriceField): string {
  if (field === "page") return "par page";
  const tier = /^tiers\.(\d+)\.(\w+)$/.exec(field);
  if (tier !== null) {
    const size = Number(tier[1]).toLocaleString("fr-FR");
    return `${TOKEN_LABELS[tier[2] as TokenField]} au-delà de ${size} tokens`;
  }
  const batch = /^batch\.(\w+)$/.exec(field);
  if (batch !== null) return `${TOKEN_LABELS[batch[1] as TokenField]} (batch)`;
  return TOKEN_LABELS[field as TokenField] ?? field;
}
