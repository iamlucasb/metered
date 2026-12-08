---

## status: accepted, amended by ADR 0039

# The gateway refuses calls under the client's threshold, on a live balance

Until now, blocking stayed in the consuming app: the gateway served the
balance the admin last computed and never refused a call for it
(ADR 0019, ADR 0020, ADR 0021). An app with a bug, or a stolen app key,
could then spend past a client's credits for as long as nobody looked.
The operator wants metered to be the authority: once a client is past its
threshold, its apps can no longer spend, whatever they do. The gateway
holds each client's state, versioned (ADR 0031); this decides what it does
with it.

## Decision

- **A live balance, computed before each call**, from the gateway's own
  file, never by asking the admin: the last client state the gateway
  received, less the cost of the client's apps' calls recorded since it
  received it, converted to credits at the client rate. A call is recorded
  when it ends: only ended calls count, at their real cost, every attempt
  and `internal` call included; nothing is reserved for calls in flight.
  The sum is converted once and rounded up to the hundredth, so the live
  balance never errs in the client's favour.
- **No free call.** A call recorded without a cost (unknown usage,
  ADR 0022, or a model without a price) counts at its key's reserved cost
  (ADR 0024), the worst case the operator set per key, never 0: cutting
  calls cannot spend past the threshold.
- **Strictly under the threshold, every new call is refused**:
  `402 credits_exhausted`, with the live balance, the threshold and the
  version of the state (numbers only, ADR 0005), on every call of the
  client's app keys: a copy seen before or not (the app resumes it later at
  its step, with the same attempt ref), and `internal` calls. Calls in
  flight finish normally. The check comes after the request's shape and
  the operations the key allows, before its concurrency and safety caps:
  nothing reaches the provider. Consumption reports and the reads of the
  balance and statement are never refused for credits.
- **No state, no call (fail closed).** Without a state of the app's
  client, a call is refused with `503 balance_unknown`; an app the admin
  attaches to no client, with `403 app_not_attached`. Until the admin's
  per-app balances (ADR 0019) are retired, they tell the two apart: an app
  they leave out, once the admin has sent them, is attached to no client.
  A client without a rate has no state (ADR 0031): its apps get `503`.
- **One client per app.** The client whose state names the app; while an
  app moves to another client, two states may name it for a moment, and
  the one received last is its client's, its calls counted for that client
  only: any state sent after the move reflects it. "Last" is told by the
  last usage record written before each state, then by time.
- **The live balance on every relayed response**, a provider's error
  included, in headers only, the body unchanged (ADR 0003):
  `X-Metered-Balance` and `X-Metered-Threshold` (hundredths),
  `X-Metered-Version`, and `X-Metered-As-Of`, when the gateway received
  the state. It is computed as the response starts: the calls ended
  meanwhile are deducted, not the one answered. The provider's own
  `X-Metered-*` headers never reach the app (ADR 0022's allow-list).
- **`GET /v1/balance` answers the same live balance**, with `blocked`, the
  reports not debited yet, and the low-balance threshold of the admin's
  per-app balances (0 while it sent none for the app). A consuming app
  reads it when it makes no calls, for instance every minute.

This replaces "blocking stays in the app" of ADR 0019 (the app keeps the
blocking threshold; the gateway never uses the balance to refuse a call),
and the balance the apps read from ADR 0020's ledger through ADR 0019 is
now the live one. ADR 0021 stands: an unpaid invoice still never takes
credits back; a client is refused only once its credits are spent.

## Accepted overshoot

A call's real cost is only known when it ends. Calls that run at the same
time (parallel calls of one copy, several copies at once) all start against
the same balance, so a client may end under its threshold by at most the
cost of its calls in flight, bounded by its keys' concurrency limit and
safety caps. The threshold is an overdraft meant to absorb it.

## Considered options

- **A reserved cost per call in flight**, as the safety caps do. It would
  bound the overshoot more tightly, but adds a setting to tune per client
  for little gain; the threshold absorbs the overshoot.
- **Asking the admin before each call.** Always exact, but the admin down
  would stop every call, and the gateway would call the admin, a new
  direction (ADR 0019).
- **Keeping blocking in the app.** No refusal to explain, but a bug or a
  stolen key spends past the credits.
- **The model's highest price for a call of unknown usage.** It needs the
  call's counters, which are what is missing; the key's reserved cost is
  already the operator's worst case for one call.
- **Refusing at the threshold.** Consuming apps already block strictly
  under it; one rule on both sides.
- **Counting the calls since a time.** A clock set back would count calls
  twice or not at all; the state keeps the last usage record written
  before it, and the calls after it count.

## Consequences

- A consuming app handles `402 credits_exhausted` (stop new copies, show
  the balance), `503 balance_unknown` (retry later) and
  `403 app_not_attached` (the operator's setting); it reads the
  `X-Metered-*` headers to keep its balance current
  ([`docs/consuming-apps.md`](../consuming-apps.md)).
- A new app, or a new gateway, has no call until the admin has sent its
  client's state: the client needs a price, an exchange rate and the app.
- The live balance goes down with every call between two states, and back
  up when a new state arrives: the calls never debited (earlier attempts,
  `internal` calls, copies never reported, ADR 0019) count only until the
  next state. It is a guard; the ledger stays the bill.
- The admin down, the gateway keeps the last states: calls go on and the
  live balance only goes down; a blocked client stays blocked until the
  admin is back and a grant, an adjustment or a new threshold is confirmed.
- The gateway's file keeps, with each state, the last usage record written
  before it; usage records and the states' apps get an index by app, so
  the check before each call searches indexes only (a test reads its query
  plan).
- No running counter: the check sums the client's calls since its last
  confirmed state at each call, so its cost grows with those calls. The
  admin's sync (every 30 seconds, and after each change) normally keeps
  them few: each sync that debits copies confirms a new state. A long
  admin outage, with apps still calling, is the case to watch (runbook,
  "Refused calls"): the sum stays an index range, but a longer one at
  each call until the admin is back.
- A leaked app key alone now reads its client's balance from the headers
  of any call it makes: numbers only, no name; it could already spend.

## Open questions

- Retiring the admin's per-app balances (`/v1/credit-balances`): the
  low-balance threshold, and which apps are attached to a client without a
  state, would have to move into the client state first.

Settled since: a call is recorded as started before it is sent, but the
live balance still counts it only once it ends; a call a stopped gateway
never ended counts, as interrupted, at its key's reserved cost
(ADR 0034). Every completed call is now debited, and the client state names
the last usage record its balance debited: the live balance deducts the
calls after it, each copy's completed calls rounded half up as their
debit, the rest rounded up together, so it no longer goes back up when the
state arrives, but by the failed calls (ADR 0039).
