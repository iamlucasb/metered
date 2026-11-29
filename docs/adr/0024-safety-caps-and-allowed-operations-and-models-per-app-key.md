---

## status: accepted

# Safety caps, and the operations and models allowed, per app key

An app key is a fixed secret (ADR 0006). Until now a stolen one could call
every operation, with any model, the most expensive included, as long as
the gateway's concurrency limit allowed, with no bound on the amount; and a
model missing from the price list was relayed without a cost. ADR 0006 asks
for a safety cap and the routes allowed per key, and ADR 0023 makes them a
condition of the fixed key.

## Decision

Each app key carries **limits**, checked before a call is sent, which
otherwise goes through unchanged (ADR 0003):

- **Two safety caps**, in integer micro-dollars (ADR 0004): one over the
  last 24 hours, one over the last 30 days, both rolling. A call is refused
  with `429 safety_cap_reached` when the cost of the key's calls in the
  window, plus the **reserved cost** of each of its calls in flight and of
  the new one, would pass the cap. The reserved cost is a worst case set
  per key: the gateway cannot know a call's cost before its response. A
  call recorded without a cost (unknown usage, ADR 0022, or a model
  without a price) counts at the reserved cost too, never 0. The spend is
  summed from the usage records of the key, in the gateway's SQLite file
  (ADR 0007): it holds across restarts and needs no other service.
- **The operations allowed**: what a call asks of its provider, named with
  the provider (`openai/responses`, `gemini/streamGenerateContent`,
  `mistral/ocr`…). Another one is refused with `403
  operation_not_allowed`.
- **The models allowed**, named with their provider (`openai/<model>`): the
  model of the path for Gemini, the `model` field of the body for OpenAI
  and Mistral, which the gateway now reads before sending, as it reads the
  options it refuses (ADR 0022). A body naming no model is refused (`400
  missing_model`); another model, with `403 model_not_allowed`.
- **Unpriced models refused**: a model missing from the price list is
  refused (`403 model_not_priced`) unless the key allows unpriced models,
  for a trial the operator chose. Such a call is then recorded without a
  cost and counts at the reserved cost against the caps.

A key never given limits has the defaults: 20 USD over 24 hours, 200 USD
over 30 days, a reserved cost of 1 USD per call, every operation, every
priced model, unpriced models refused. They bound a runaway loop or a
stolen key for a small instance; the operator sets each key's own when it
is created. The limits are set with `key:limits` or through the internal
API (`GET`/`PUT /v1/app-keys/{id}/limits`), and each change is logged as
`app key limits set` (key id, app, origin, the limits; never a key). Each
refusal at a cap is logged as `safety cap reached` (app, key id, window).

Error messages name the rule, never an amount, a price or another key.

## Considered options

- **A cap on the cost recorded only, without reservation.** Simpler, but
  the calls in flight (32 by default, each up to 6 minutes) would all pass
  a cap reached meanwhile.
- **A worst case computed per call** from the model's price and the
  request's size and output limit. Closer to the real cost, but it reads
  more of the body, depends on each provider's limits and parameters, and
  still cannot bound images or OCR pages. A fixed reserved cost per key is
  simple and errs on the safe side.
- **Counters in memory.** Lost at each restart, and not shared with the
  key command. The usage records already hold every cost.
- **Calendar day and month.** A cap reset at midnight lets a loop spend
  twice the cap around it; rolling windows do not.
- **Allow-lists required on every key.** Safer, but every existing key
  would stop at once; the defaults allow every operation and every priced
  model, and refuse the rest.

## Consequences

- A call the provider runs under a model different from the one requested
  (an alias resolved to a dated snapshot) is priced from the model of the
  response, as before; list the aliases in the price list.
- The cap is a guard against runaway spending, not a billing limit
  (GLOSSARY): a call admitted under the cap may cost more than its reserved
  cost, so the cost over a window may pass the cap by that excess. Set the
  provider-side budgets and limits as well.
- Settles the open question of ADR 0006 on the cap's unit and window, and
  ADR 0011's: a missing price now refuses the call by default.
- The admin shows and sets the limits in « Clés d'app », through the
  internal API: the list of keys carries each active key's limits and its
  spend over both windows, counted as the caps count it, and « À traiter »
  lists a key whose next call would pass a cap. The command sets them too.
