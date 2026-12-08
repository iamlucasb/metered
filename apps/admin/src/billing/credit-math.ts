// What a copy costs a client in credits, and amounts in euros, computed in
// integers only (ADR 0004, ADR 0018): costs in micro-dollars, the exchange
// rate in micro-euros per dollar, the cost multiple in thousandths, the
// credit price in micro-euros, credits in hundredths. Products go through
// BigInt, so no intermediate value loses a digit.

/** How a client's copies are priced at a given time. */
export type DebitPricing = {
  /** The USD → EUR rate in force: micro-euros per dollar. */
  readonly microEurPerUsd: number;
  /** The client's multiple of real cost, in thousandths (2.5 → 2500). */
  readonly costMultipleThousandths: number;
  /** The price of one credit for the client, in micro-euros. */
  readonly creditPriceMicroEur: number;
};

/** `numerator / denominator`, both non-negative, to the nearest, half up. */
function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (2n * numerator + denominator) / (2n * denominator);
}

/** The same, for a numerator of either sign: half away from zero. */
function roundSigned(numerator: bigint, denominator: bigint): bigint {
  return numerator < 0n
    ? -roundHalfUp(-numerator, denominator)
    : roundHalfUp(numerator, denominator);
}

/**
 * The debit of a copy's calls, in hundredths of a credit: their real cost
 * in dollars × the rate × the multiple ÷ the credit price, rounded once to
 * the nearest hundredth, half up. No minimum: a copy can cost 0. Priced at
 * the client rate (six decimals of a hundredth a dollar), the one the
 * gateway counts the live balance with, so that both round alike and the
 * state that holds the debit leaves the live balance where it was
 * (ADR 0039).
 */
export function debitOf(costMicroUsd: number, pricing: DebitPricing): number {
  // cost (µ$) × rate (hundredths / 10⁶ $) ÷ 10¹² µ$ per 10⁶ $.
  return Number(
    roundHalfUp(
      BigInt(costMicroUsd) * BigInt(clientRateOf(pricing)),
      1_000_000_000_000n,
    ),
  );
}

/**
 * The client rate the gateway turns real costs into credits with
 * (ADR 0031): hundredths of a credit for a million dollars, the same
 * rate × multiple ÷ credit price as {@link debitOf}, half up, at least 1.
 */
export function clientRateOf(pricing: DebitPricing): number {
  // rate (µ€ / 10⁶) × multiple (/ 10³) ÷ price (µ€ / 10⁶) × 100 hundredths
  // × 10⁶ dollars = rate × multiple × 10⁵ / price.
  const numerator =
    BigInt(pricing.microEurPerUsd) *
    BigInt(pricing.costMultipleThousandths) *
    100_000n;
  const rate = roundHalfUp(numerator, BigInt(pricing.creditPriceMicroEur));
  return Number(rate > 0n ? rate : 1n);
}

/** Micro-dollars in micro-euros at a rate, half up. */
export function eurosOfUsd(
  costMicroUsd: number,
  microEurPerUsd: number,
): number {
  return Number(
    roundHalfUp(BigInt(costMicroUsd) * BigInt(microEurPerUsd), 1_000_000n),
  );
}

/** Hundredths of a credit in micro-euros at a credit price, half away from zero. */
export function eurosOfCredits(
  hundredths: number,
  creditPriceMicroEur: number,
): number {
  return Number(
    roundSigned(BigInt(hundredths) * BigInt(creditPriceMicroEur), 100n),
  );
}

/**
 * The credits an invoice grants at a credit price: its amount before tax
 * in cents ÷ the price in micro-euros, in hundredths, half up.
 */
export function creditsOfAmount(
  amountCents: number,
  creditPriceMicroEur: number,
): number {
  // cents × 10⁴ µ€ per cent × 100 hundredths ÷ µ€ a credit.
  return Number(
    roundHalfUp(BigInt(amountCents) * 1_000_000n, BigInt(creditPriceMicroEur)),
  );
}
