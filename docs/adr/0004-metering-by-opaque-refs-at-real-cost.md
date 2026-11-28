---

## status: accepted

# Metering by opaque refs, at real cost, in integers

A consuming app bills its own client per copy, at the real AI cost of the
copy's **last attempt**: earlier failed or retried attempts are the
operator's cost, not the client's. So the gateway meters each call against
two opaque refs the app sends in headers, `X-Copy-Ref` and `X-Attempt-Ref`,
and prices it with the price list of `@iamlucasb/ai-run-core`, the same one
the consuming app uses to measure its own cost today. A compromised app can
then declare an attempt billable, but never invent its amount.

Rules that follow:

- **Opaque refs.** A copy ref and an attempt ref are random identifiers
  chosen by the app, with no readable link to a person, a course or a file.
  The readable label of a copy stays in the app.
- **Real cost, from the provider's own usage.** Tokens (input, cached input,
  cache writes, output) and units (OCR pages) come from the provider's
  response; the cost is computed with the price list version in force, and
  every usage record keeps that version so a cost can be recomputed.
- **The price list is instance configuration.** The schema comes from
  `ai-run-core`; the prices themselves are loaded at start from the
  operator's configuration, never committed here.
- **Integers only.** Costs are stored in integer micro-units of the price
  list currency (USD today). Credits, computed later by the admin, are
  integer hundredths of a credit: `credits = cost / cost_per_credit`, rounded
  to the hundredth, divisible (no rounding up, no minimum). No floating point
  is stored.
- **The app keeps the timing.** It decides when an attempt is finished and
  billable; the admin sums the usage records of that attempt. Until the admin
  exists, the app keeps measuring cost locally, and both measures run side
  by side for a while before the gateway's becomes the source.

## Open questions

- **Currency.** Providers bill in USD; client statements are in another
  currency. Which exchange rate (fixed, monthly, or the provider invoice's)?
- **Rounding.** Proposed: nearest hundredth, half up, computed in integers.
  Not confirmed.
- **Resumed work.** When a retry reuses results of an earlier attempt (OCR
  pages already read), do those count toward the copy or stay the
  operator's cost?
- **Calls without a copy.** Calls not tied to a copy (for example preparing
  reference material) carry an internal usage ref instead; its exact form
  is not set.
- **Missing or malformed refs.** What the gateway does with a call that
  carries no ref, or a ref outside an expected format (refuse it, or record
  it unattributed), and what that format is, are not set.
- **Depending on `ai-run-core`.** The package is private and published to a
  restricted registry, while this repository is public: CI and contributors
  cannot install it. Publish it (or its price list schema) publicly, or copy
  the schema into `packages/protocol`?
