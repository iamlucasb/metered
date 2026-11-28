---

## status: accepted

# Our own price list, costs in integer micro-dollars

ADR 0004 planned to price calls with the price list schema of a private
package of the first consuming app. This repository is public, so CI and
contributors could not install it. The gateway now owns its **price list**:
the schema lives in `packages/protocol` (Apache-2.0, so a consuming app can
read the same file), and the gateway computes the **cost** itself. Running
both measures side by side for a while, the app's own estimate against the
gateway's cost, is intended before the gateway's becomes the source.

Rules that follow:

- **One file, versioned.** A price list is a JSON file with a `version`, the
  currency (`USD` only) and, per provider model, a price per million tokens
  (input, cached input, cache write, output) or per unit (an OCR page), and a
  `toConfirm` flag for a price not checked yet against the provider's list.
  Bump the version on any change.
- **The operator's file, not the repository's.** The gateway reads the file
  at `PRICE_LIST_PATH` at start and refuses to start on an invalid one. The
  repository only ships `apps/gateway/prices/price-list.example.json`, with
  fictitious prices and example model ids (ADR 0009).
- **Integers.** Prices have at most six decimals and become integer
  micro-dollars on load. A cost is computed in integers: tokens times
  micro-dollars per million, summed, divided by a million, rounded to the
  nearest micro-dollar (half up), plus units times micro-dollars per unit.
  It is stored as an integer of micro-dollars, never a float.
- **Recomputable.** Each usage record keeps the raw counters (input, cached
  input, cache write and output tokens, units) and the price list version,
  so a cost can be recomputed with another list.
- **A missing price is not an error.** A call to a model missing from the
  list is relayed and recorded with its counters and no cost, and the
  gateway logs a "price missing" line (metadata only).
- **USD only.** The gateway never converts to credits or another currency:
  that is the admin's job, later (ADR 0004).

## Consequences

- The operator keeps the price list in sync with the providers; models are
  matched by the id the provider reports in its response (OpenAI and
  Mistral) or by the model of the path (Gemini), so dated snapshot ids are
  listed as `aliases`.
- Tiered prices (a higher price above a prompt size) and per-request fees
  are not modelled. A model that needs them is priced at its base rate until
  the schema grows.
