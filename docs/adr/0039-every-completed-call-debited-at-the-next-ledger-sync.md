---

## status: accepted, amended by ADR 0042

# Every completed call is debited, at the ledger sync that follows it

Until now a copy was debited once, when its app reported it finished, for
the reported attempt's calls ended before the report (ADR 0019); calls
under the `internal` ref, earlier attempts and copies never reported were
never debited. The gateway's live balance, meanwhile, deducts every call
ended since the last client state (ADR 0032): the calls no debit covered
lowered the balance a consuming app read, the blocking threshold included,
then the next state brought it back up. A consuming app that prepares its
work with calls tied to no copy saw its client's balance drop by their cost
and come back, for calls nobody paid. The operator decided that every AI
call that served is debited.

## Decision

- **What is debited: every completed call.** A call the gateway recorded
  as completed with a status under 400, whatever its copy ref and its
  attempt: a copy's calls of every attempt, and the `internal` calls of
  each app. A call that failed (status 400 or above, a timeout, a call cut
  by the app or the provider, a call a stopped gateway interrupted) is
  never debited: the step that failed is told by HTTP alone, and stays the
  operator's cost, in the margin. A `200` the app then refused (invalid
  JSON, an answer cut at its token limit) is debited: the gateway cannot
  tell it from any other. A copy retried, abandoned, deleted or redone pays
  its completed calls, and only them.
- **When: at each ledger sync.** Every 30 seconds and after each change in
  the admin, the admin reads, through the gateway's internal API
  (ADR 0015), the calls ended in the usage records after the last one it
  read (`GET /v1/usage/ended-calls?after=`), per app and copy ref, and
  writes **one debit per copy ref of each app**, the `internal` calls of an
  app as one: their real cost, priced as ADR 0018 says, **rounded once** to
  the nearest hundredth, half up. A copy is debited over as many syncs as
  its calls span, and the statement sums them.
- **No call debited twice.** The admin reads the usage records by id, each
  read starting where the last one ended, and keeps a read only if it does;
  a debit's idempotency key is `debit:<app>:<copy ref>:<last usage record
  read>`. A call in flight is recorded again, under a new id, when it ends
  (ADR 0034): it is read once, then. A usage record's id is never below its
  time in microseconds, as a report's (ADR 0019): a gateway put back from
  a backup never gives an id the admin has read through.
- **Pricing.** At the version in force when the last of the calls ended, so
  a debit made late, after the admin was down, is priced as it would have
  been on time; at the client rate the client state carries (the exchange
  rate × the multiple ÷ the credit price, six decimals of a hundredth a
  dollar, ADR 0031), the one the gateway counts the live balance with, so
  that both round alike.
- **A live balance that does not bounce back up.** The client state names
  the last usage record its balance has debited (`debitedThroughUsageId`):
  the gateway deducts the calls after it, those ended between the admin's
  read and the state's arrival included, instead of the calls after the
  state's arrival. Of those calls, each copy's completed ones are rounded
  half up, as their debit will be, and the others (failed calls, and calls
  of unknown cost at their key's reserved cost) together, rounded up. At an
  unchanged rate, the state that holds the debits leaves the live balance
  where it was: only the failed calls drop out of it, and a copy whose
  calls a sync splits may move it by a hundredth, each part rounded on its
  own.
- **The report says a copy is finished, and no longer debits.** `POST
  /v1/consumptions` is unchanged for consuming apps: the same body, the
  same receipt, `422` for an attempt without calls. It gives the apps'
  statement its line: the copy's debits so far, over every sync, less those
  given back (all given back: their sum, and `refunded`), sent by the admin
  once none of the copy's calls waits; it may grow at the next syncs. The
  `internal` calls and the copies never reported are in the admin's
  statement only: the apps' statement keeps its shape.
- **What waits, as before.** The calls of an app without a client, those
  without a price in force when they ended, and those of a copy some of
  whose completed calls have no cost (a model missing from the price list,
  usage the gateway could not read): never a silent partial debit; the
  operator accepts their known cost (« Débiter au coût connu ») or leaves
  them waiting.
- **Refunds** give back one debit, as before: a copy debited over three
  syncs has three debits to give back.
- **The cutover.** The first sync of an admin with this decision reads the
  gateway's last usage record and starts after it. The reports the admin
  holds then, those of that sync included, are debited by report one last
  time, by the rules of ADR 0019, waiting included; the calls before it are
  never debited by this rule: a copy in progress at the deployment pays
  only its calls after it. Deploy the gateway first, in a quiet moment.

This replaces, of ADR 0018, « rounded once per copy » (now once per copy
ref and sync) and the version in force when the report came; of ADR 0019,
« What a debit covers » (once per copy at its report, the reported attempt
only, the calls ended before the report, copies never reported and
`internal` calls never debited) and « a debit is written once per report »
on the gateway; of ADR 0020, the debit as « a copy, when its app reports
it finished » and its key `debit:<app>:<copyRef>`; of ADR 0032, the calls
never debited counting only until the next state, and the sum converted
once.

## Considered options

- **Debiting only the `internal` calls at each sync, the copies at their
  report.** It ends the bounce of `internal` calls only: a retried copy
  resumes from steps paid under an earlier attempt ref, never debited, and
  an abandoned copy's calls would still bounce.
- **The app tells which calls served.** A finer line between a step that
  served and one the app threw away, but a protocol change, and the app
  would declare what it pays (ADR 0004: the app says which copy, never how
  much).
- **One debit per call.** Each call rounded on its own: a copy's debit
  would depend on how the app splits its work (ADR 0018), and the ledger
  would grow by a movement per call.
- **One debit per client and sync.** Fewer movements, but the statement
  could no longer show each copy's cost and credits.
- **Reading the calls since a time.** A clock set back would read calls
  twice or not at all; ids only go up.
- **A debit computed from the three numbers, as before.** Exact to the
  last digit, but the gateway counts with the client rate: a debit could
  round a hundredth away from what the live balance deducted, and the
  balance would move when the state came.

## Consequences

- Consuming apps change nothing: the balance they read, in headers or from
  `/v1/balance`, no longer goes back up when a client state arrives, but by
  the failed calls; a statement line's debit may grow after its report.
- The admin keeps, per sync, each app's copies' calls read (counters, cost,
  the last one's time, refs: no content, ADR 0005), and the ledger grows by
  a debit per copy ref and sync with calls, each in the audit log.
- The client state changes, and gets a new version, at each sync that read
  calls of the client's apps, failed ones included.
- The margin keeps the failed calls, the waiting ones and the roundings;
  an app's `internal` calls of one sync worth under half a hundredth are
  debited 0.
- The internal API grows: the read of the ended calls, and the state's
  last debited record. A gateway with this decision works with an admin
  without it; an admin with it needs that gateway. An admin without it must
  never open a file an admin with it has used: it debits by report the
  copies already debited by their calls (runbook, "Going back to the
  previous version").
- The gateway takes the admin's debits of a report as they change: it no
  longer refuses another amount, nor a debit after a refund.

## Open questions

- A « Rembourser la copie » action, giving back every debit of a copy at
  once.
- Whether the apps' statement should list the `internal` calls and the
  copies never reported: a change of its shape, so of the protocol.
