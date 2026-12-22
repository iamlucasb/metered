---

## status: accepted

# The known cost of waiting calls is kept out of the balance sent to the gateway

ADR 0039 debits each copy's completed calls at the sync that reads them,
but for a copy some of whose calls have no cost (a model missing from the
price list, usage the gateway could not read): the whole copy waits, never
a silent partial debit, until the operator accepts its known cost. The
client state, meanwhile, names the last usage record read, the waiting
calls' included: the gateway stopped counting them, and the balance held no
debit of them. So the live balance went back up by the copy's known cost at
the next sync, and a client under its blocking threshold could be let
through again.

## Decision

- **The balance of the client state is the ledger's, less the known cost of
  the calls read and not debited yet**, each copy's priced and rounded as
  its debit will be (ADR 0018, ADR 0039). The copies reported before calls
  were debited, and still waiting to be debited by report, count too: their
  calls are older than the state's usage record. A sync that leaves calls waiting
  no longer brings the live balance up by their known cost.
- **The ledger is unchanged.** Nothing is debited before the operator
  accepts it: his balance, the movements and the statements show the waiting
  calls apart, as before. Accepting them writes the debit and leaves the
  client state as it was, so the live balance does not move.
- **The unknown part drops out at the state**, as a failed call does: the
  gateway counts a call without a cost at its key's reserved cost (ADR 0032)
  until the state that covers it, and nothing after. The safety caps keep
  counting it (ADR 0024).
- **A client's standing in the admin counts as the gateway does**: blocked
  or low on the ledger's balance less the known cost of its waiting calls.

This amends, of ADR 0031, the balance a client state carries, and, of
ADR 0039, « a live balance that does not bounce back up », which left the
waiting calls out.

## Considered options

- **Debiting the known part at once.** Simpler to follow in the ledger, but
  it is the silent partial debit ADR 0039 refuses.
- **Counting the unknown part too, at the reserved cost.** The admin does
  not receive it, and a few calls worth cents would block a client.
- **Naming an earlier usage record in the state**, so that the gateway goes
  on counting the waiting calls. It would count twice the calls of the
  other copies read since, already debited.

## Consequences

- An instance upgraded with calls waiting sees its clients' live balances
  go down by their known cost at the first sync: they should not have gone
  back up. A client may then be under its blocking threshold.
- Calls left waiting for good stay deducted from the live balance, never
  from the ledger. To close the gap, the operator accepts their known cost,
  and refunds the debit if the client should not pay it.
- The internal API and the gateway do not change.
