---

## status: accepted, amended by ADR 0039

# Consumption is reported to the gateway, and the admin pulls it

A consuming app decides when a copy is finished and billable (ADR 0004);
the gateway owns the usage records; the admin owns the credit ledger
(ADR 0020). The app needs to say "this copy is done" and to read its
client's balance. The constraints: the gateway is the only service on the
apps' network (ADR 0006), the admin is on the operator's private network
and on a network shared with the gateway's internal port only, and nothing
the app needs may stop when the admin is down (ADR 0001).

So the app talks to the **gateway**, on its relay port, and the **admin
pulls**:

1. The app sends `POST /v1/consumptions` `{ copyRef, attemptRef,
   finishedAt }` with `Idempotency-Key: <copyRef>`. The gateway records the
   report once per app and copy ref, and **freezes the cost** of the
   reported attempt's calls at that moment. The same report again gets the
   same answer; the same copy with another attempt or time gets `409`; an
   attempt with no call at all gets `422` and is not recorded.
2. Every 30 seconds, and after each change in the admin, the admin reads
   the new reports through the gateway's signed internal API (ADR 0015),
   writes one debit per copy in its ledger, and sends back each report's
   debit and every app's balance.
3. The gateway keeps the last balances and serves `GET /v1/balance` (with
   the time the admin computed it, `asOf`, and the reports not debited yet)
   and `GET /v1/statement?month=` (the month's reports and their debits).
   It never lets a set of balances replace a newer one: balances whose
   `asOf` is not later than the last ones are refused (`409`), so a delayed
   or replayed send cannot bring an old balance back. A debit is written
   once per report: another amount for the same report is refused, and a
   refund is never undone.

Every request of the app carries its app key **and** an Ed25519 signature
by the app's own key, under the app's name as key id (HTTP Message
Signatures, the same strict subset as ADR 0015: 60 seconds, each nonce
once). The gateway holds only the public keys, registered in the admin
(« Clés d'app ») and pushed to the gateway through the internal API. A
leaked app key alone cannot report copies or read balances.

What a debit covers (replaced by ADR 0039: every completed call is
debited at the ledger sync that follows it, the report no longer debits):

- **Once per copy**, when the app reports it finished. The idempotency key
  is the copy ref.
- **The reported attempt only**, the last one (ADR 0004): earlier failed or
  retried attempts stay the operator's cost, visible in the margin.
- **Calls ended before the report.** A call of that attempt that ends after
  the report is not in the debit; it stays the operator's cost.
- **Copies never reported** (failed in the app) are not debited; their cost
  is the operator's. Calls under the `internal` ref are never debited
  either.
- **A report whose app has no client, or that has no price in force at its
  time** (ADR 0018), waits; the admin shows it and debits it once it can,
  at the price of its time.
- **No silent zero.** An attempt without any call is refused at the report
  (`422 attempt_without_calls`): there is nothing to debit, and the most
  likely cause is a wrong attempt ref, which the app must see at once. A
  report with calls whose cost is unknown (a model missing from the price
  list, or usage the gateway could not read, ADR 0022) is recorded but
  **not debited**: the admin shows it as waiting, and
  the operator either completes the price list for the next copies and
  accepts to debit these at their known cost (the unknown part stays the
  operator's), or leaves them waiting. Refusing it instead would leave the
  app retrying a report it cannot fix, since the cost is frozen.

**Report ids never go back.** The admin pulls the reports after the last
id it holds. A report's id is therefore above every id the gateway gave
before, its time in microseconds when that is higher than the last id plus
one: a gateway restored from an earlier backup does not give again an id
the admin already holds for another copy, which the admin would skip. If
the clock goes back, the id is still the last one plus one. As a guard,
the admin reads its last report again at each pull, and keeps apart a
report that disagrees with one it holds under its id or its copy (another
app, copy, attempt or cost): it is never debited, the admin's log says
`gateway reports in conflict` (counts only), and the overview lists it
under « À traiter », for the operator to compare the two stores.

The apps' statement holds the copies and their debits only: grants,
adjustments and credit notes stay in the admin's statement.

The app keeps the blocking threshold (it refuses new copies below it) and a
local copy of the balance. The balance it reads is the admin's last one;
reports since are counted in `pendingReports`, not deducted. The contract
for an app is in [`docs/consuming-apps.md`](../consuming-apps.md).

## Considered options

- **Computing the cost at the debit**, after a delay longer than the
  gateway's timeout, rather than at the report. It would catch a call still
  running at the report, but a debit would move after the app got its
  receipt; the app reports once its attempt has ended, and a late call
  stays the operator's cost.
- **The app reports to the admin.** The admin would have to be reachable
  from the apps' network, or the gateway would forward to it: a new path
  into the admin, and a report would fail whenever the admin is down.
- **The gateway forwards each report to the admin, synchronously.** The
  gateway would call the admin (a new direction, a new key for the
  gateway), and the app's answer would depend on the admin being up.
- **The app sends the cost.** Simpler for the admin, but the app could
  declare any amount (ADR 0004: the app says which attempt, never how
  much).

## Consequences

- The gateway now keeps, per app, the balance the admin last sent. It
  serves it to the app; it still never uses it to refuse a call (ADR 0001).
- A debit reaches the app's balance within about 30 seconds; the admin
  down means the balance does not move, and its `asOf` shows how old it is.
- The internal API grows: consumption reports (read), debits and balances
  (written by the admin), the apps' signing keys.
- The consumption routes answer only with refs, times and amounts; they log
  a `consumption reported` line with the app, the refs and the cost. They
  read at most 16 KiB of body, whatever length the request states.
