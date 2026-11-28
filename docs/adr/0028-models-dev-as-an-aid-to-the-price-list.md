---

## status: accepted

# models.dev as an aid to the price list, never its reference

ADR 0011 has the operator fill the price list by hand from the providers'
official pages, and forbids any script or community list. Keeping a dozen
models in sync by hand is slow, and a price change goes unseen until the
monthly check against the invoices. [models.dev](https://models.dev) is an
open catalog of model prices (MIT), kept in a public git repository and
updated within days of most provider changes, but with known gaps: no
reviewer is required before a price change is merged and deployed, some
prices lagged the providers by weeks, some regional or dated prices are
missing, and OCR has no price per page. So it can help the operator, but
it cannot be trusted to bill.

This replaces the "no community price list" part of ADR 0011. Its other
rules hold: one versioned list in integer micro-dollars, an official
`source` and `checkedOn` per entry, and the monthly check against the
invoices.

## Decision

- **The operator's list stays the reference.** The gateway prices every
  call with the active version of the operator's list, never with
  models.dev. Nothing changes a price by itself: an import makes a draft,
  a check raises an alert, and only the operator's approval makes a new
  version.
- **Pinned by commit.** An import reads models.dev at one full git commit
  (40 hexadecimal digits) of `anomalyco/models.dev`: one model file per
  model, `providers/<provider>/models/<model>.toml`, from
  `raw.githubusercontent.com`. `api.json` is built at deploy time and is not
  in the repository, so it cannot be pinned. The latest commit comes from
  `api.github.com`, unauthenticated: one call a day is far below its limit,
  and a refusal (403, 429) is an alert, never a change. Each file is read
  over https, with no redirect followed, a 256 KiB cap and a 10-second
  timeout, parsed by Bun's TOML parser (data only, nothing runs) and
  checked with Zod. A cost it does not understand fails the import.
- **Only the operator's models.** An import drafts the models of the
  active list, plus the models the operator adds
  (`provider/model@region`). It resolves the catalog's rules for the
  entry's `region` and the import day: context overrides become tiers,
  regional multipliers apply, standard service tier. What it cannot
  resolve or the list cannot hold (an unknown region, cache storage, web
  search, a price that depends on another criterion) is named in the
  draft, never guessed. A price change the catalog announces with a date is
  shown with that date. The OpenAI, Mistral and Gemini catalogs used are
  `openai`, `mistral` and `google-vertex`.
- **A draft, a diff, an approval.** The draft is compared with the active
  list field by field (new, changed, missing from the catalog). The
  operator approves it with a passkey check younger than 15 minutes; the
  admin then gives it a new version (`YYYY-MM-DD.N`), records it in the
  audit log, and activates it on the gateway through the internal API. A
  draft made against a list that is no longer active cannot be approved.
- **The operator's own prices win.** "Fixer ce prix moi-même" keeps a
  price per model and field, with its official page, the day it was read
  and a note. It replaces the catalog's value on every import, survives
  them all, and is never raised by the daily check. A price taken from the
  catalog stays `toConfirm` until the operator has checked it on the
  official page and set it himself.
- **The official page, then the invoice, settle a dispute.** An imported
  entry keeps the official page as its `source`; models.dev is named only
  as the list's `importedFrom` commit, with its MIT notice in the admin.
  The monthly check against the invoices (`usage:summary`) stays the final
  check.
- **A daily check that only alerts.** Once a day the admin compares the
  active list with the latest commit of models.dev, for the entries'
  regions and today's date, and raises an "À traiter" item (and a mail to
  the operator, when mail is set up and the differences changed) for each
  price that differs and each dated change announced. A check that cannot
  run is an item too.
- **The gateway keeps the lists it receives.** The file at
  `PRICE_LIST_PATH` is mounted read-only, so the gateway keeps every list
  in its SQLite file and prices with the latest one received, switched
  live. At start it records its file when the file's version is new (a new
  file and a restart win; the same file never undoes an approval). A
  version never takes other prices: the gateway refuses it (409), and does
  not start on a file that reuses one. Each activation is logged by the
  gateway (`price list activated`, origin `file` or `internal-api`) and by
  the admin's audit log.

## Schema

The price list keeps its first form, so existing files stay valid, and
grows four optional fields:

- `tiers`: the prices of a whole call above `aboveInputTokens` input
  tokens; the highest tier below the call's input applies.
- `region`: the region the prices hold for (`global`, `eu`…), the route
  the gateway uses for the provider. The gateway has one route per
  provider, so it prices by model; the region drives the import.
- `batch`: batch API prices, for reference: the gateway relays no batch
  call.
- `importedFrom` on the list: `{ catalog: "models.dev", commit }`.

## Considered options

- **Read `models.dev/api.json` live.** Not pinned (it follows the head of
  the repository), 7 to 13 MB, and its stable v1 has no regional or dated
  prices.
- **The `@opencode-ai/models` snapshot from npm.** Pinned by lockfile, but
  a new dependency, updated once a day without review, for data the raw
  files give at a commit.
- **Apply models.dev automatically.** Its known errors (a doubled price,
  promotions taken as list prices) would be billed before anyone saw them.

## Consequences

- The admin reaches two hosts outside the private network,
  `raw.githubusercontent.com` and `api.github.com`, over https; the threat
  model lists them. A development mirror (`MODELS_DEV_MIRROR_URL`) is
  accepted on localhost only.
- A model the operator approves is priced, and so callable under ADR 0024,
  as soon as the approval reaches the gateway; no restart.
- The gateway's file is now the first list and a way back: a new version
  in the file wins at the next start.
- Prices per page (OCR) and anything models.dev lacks are set by the
  operator alone.
