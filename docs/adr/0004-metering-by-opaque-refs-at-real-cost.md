---

## status: accepted, amended by ADR 0039

# Metering by opaque refs, at real cost, in integers

A consuming app bills its own client per copy, at the real AI cost of the
copy's **last attempt**: earlier failed or retried attempts are the
operator's cost, not the client's. Since ADR 0039, every completed call is
debited, whichever attempt made it; only the calls that failed stay the
operator's cost. So the gateway meters each call against
two opaque refs the app sends in headers, `X-Copy-Ref` and `X-Attempt-Ref`,
and prices it with its own versioned price list (ADR 0011), which the
consuming app can read too. A compromised app can then declare an attempt
billable, but never invent its amount.

Rules that follow:

- **Opaque refs.** A copy ref and an attempt ref are random identifiers
  chosen by the app, with no readable link to a person, a course or a file.
  The readable label of a copy stays in the app.
- **Real cost, from the provider's own usage.** Tokens (input, cached input,
  cache writes, output) and units (OCR pages) come from the provider's
  response; the cost is computed with the price list version in force, and
  every usage record keeps that version so a cost can be recomputed.
- **The price list is instance configuration.** The schema is in
  `packages/protocol`; the prices themselves are loaded at start from the
  operator's file, never committed here (ADR 0011).
- **Integers only.** Costs are stored in integer micro-units of the price
  list currency (USD today). Credits, computed later by the admin, are
  integer hundredths of a credit: `credits = cost / cost_per_credit`, rounded
  to the hundredth, divisible (no rounding up, no minimum). No floating point
  is stored.
- **The app keeps the timing.** It decides when an attempt is finished and
  billable; the admin sums the usage records of that attempt. Until the admin
  exists, the app keeps measuring cost locally, and both measures run side
  by side for a while before the gateway's becomes the source.

Settled since: resumed work, the results a retry reuses from an earlier
attempt (OCR pages already read), counts toward the copy: every completed
call is debited (ADR 0039).

Settled in phase 1: the ref format, calls without a copy and missing or
malformed refs (ADR 0012); the price list schema, now in
`packages/protocol` (ADR 0011).

Settled in phase 2: the currency and the rounding of credits, with a fixed
exchange rate and a cost multiple and credit price per client instead of a
cost per credit (ADR 0018); how the app declares an attempt billable, a
consumption report to the gateway (ADR 0019).
