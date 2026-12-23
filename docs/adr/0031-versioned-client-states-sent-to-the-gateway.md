---

## status: accepted, amended by ADR 0042

# The admin sends each client's full state to the gateway, versioned

The gateway is to refuse the calls of a client past its threshold, on a
live balance it computes itself: the last state the admin sent, less the
cost of the client's calls since. So it must know each client's balance,
its blocking threshold and the rate that turns a real cost into credits,
and a delayed or replayed send must never bring an old state back. The
`asOf` of ADR 0019's balances cannot ensure that: two clocks may drift,
and two changes may share a second.

## Decision

- **A full client state, never a delta**: the client's balance, its
  **blocking threshold** in hundredths of a credit (it may be negative: an
  overdraft), its **client rate** (hundredths of a credit for a million
  dollars of real cost: the exchange rate × its cost multiple ÷ its credit
  price, as its debits are priced, six decimals of a hundredth a dollar)
  and the apps it pays for, under its version. A lost send is repaired by
  the next one. It goes to the gateway's internal API (ADR 0015), signed by
  the admin; the gateway keeps it next to the client's id, never its name.
- **The version goes up by one at each change of the state.** At each sync
  (every 30 seconds, and right after each change in the admin), the admin
  compares each client's state with its last version; a state that changed
  (a grant, a debit, a refund, an adjustment, a credit note, the threshold,
  the price or the exchange rate, an app attached or detached) gets the
  next version. Each change in the admin asks for a sync at once, so each
  gets its own version; changes made between two syncs, such as the debits
  of one sync, make one version together, not one per copy.
  A client without a price, or without an exchange rate, has no rate and no
  state is sent for it.
- **The gateway keeps the highest version, per client**, as sent. An older
  or equal version is refused (`409 stale_client_state`), with the state
  held, and logged.
- **A change is applied once the gateway confirmed its version.** Until
  the gateway holds the client's current state, the client's page shows it
  pending, and each sync sends it again. Each sync reads first the states
  the gateway holds, so a gateway restored from a backup gets the current
  states back at once. If the admin is down, no change can be made: the
  gateway's state cannot be missing one, and no staleness timeout is needed.
- **A floor on the threshold.** The gateway refuses a state whose threshold
  is under `THRESHOLD_FLOOR_CREDITS` (−50 credits by default), against a
  typo or a leaked admin signing key (`422 threshold_under_floor`, logged);
  the admin refuses such a threshold in its form with its own setting of the
  same name. The safety caps of each key (ADR 0024) stay a second net.
- **A maximum version step.** The gateway refuses a version more than
  `MAX_CLIENT_STATE_VERSION_STEP` (1 000 by default) above the one it holds,
  a first version counting from 0 (`409 version_step_too_large`, logged), so
  a forged huge version cannot lock the admin out.
- **Restarting above the gateway.** When the gateway holds a version the
  admin cannot follow (newer than its own: an admin restored from a backup;
  or too far below: a gateway restored from an old one), the admin stops
  sending that client's state and says so on its page. After checking the
  balances (runbook, "Resynchronising the client states"), the operator
  restarts every client's version one above the gateway's, after a passkey
  check younger than 15 minutes; the restart is in the audit log, and the
  next sync sends every state again. No sync runs during a restart: a send
  accepted between reading the gateway's versions and restarting above them
  would leave the restart behind.

## Considered options

- **Deltas** (each movement sent once): smaller sends, but a lost or doubled
  one leaves the gateway wrong for good.
- **Keeping the `asOf` time.** Clocks drift, two changes may share a
  millisecond, and a restored admin's clock is ahead of its data.
- **One version per movement.** The version would climb with every debited
  copy, and a backlog of reports (after the admin was down) would jump past
  the maximum step.
- **Resending a refused version automatically above the gateway's.** It
  would let a restored admin, or a forged version, overwrite the other side
  without anyone looking; a passkey check and the runbook make it a decision.

## Consequences

- The gateway learns each client's balance, threshold, rate and apps: no
  name, no price, no content. Its internal API logs `client state received`
  and `client state refused` with the client's id, the versions and a
  reason, never the amounts.
- The admin holds a new store, the last version of each client's state and
  what the gateway said of it, in its own file; its balance stays a sum of
  movements (ADR 0020).
- `THRESHOLD_FLOOR_CREDITS` is set on both services; a gateway floor above
  the admin's leaves the states it refuses shown as refused on the client's
  page.
- While an app moves from one client to another, two states may name it
  for a moment; which client its calls count for is settled with the
  gateway's refusals, which read these states.
- The balances of ADR 0019 (per app, compared by `asOf`) are still sent and
  still serve `GET /v1/balance`; refusing calls on the live balance, the
  balance headers and retiring those balances come with the gateway's
  refusals.

## Open questions

- Whether a client marked inactive should still have its state sent, or
  its apps refused at once: for now its state is sent like any other.
- Whether the gateway's floor should come from one shared setting rather
  than two variables kept equal.
