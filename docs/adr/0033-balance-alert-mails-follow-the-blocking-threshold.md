---

## status: accepted

# Balance alert mails follow the blocking threshold

ADR 0021 alerts a client when a ledger movement takes its balance under its
low-balance threshold, then to zero. It was written while blocking stayed in
the consuming app. Now each client has a blocking threshold, possibly
negative, and the gateway refuses its apps' calls under it, on a live
balance it counts itself (ADR 0031, ADR 0032): "zero" no longer says when
calls stop, and nothing tells the client when they start again. And the
ledger's balance no longer says it either: a copy the gateway stops in the
middle is never reported, so its calls are never debited; they only lower
the live balance, until the next state. A consuming app sends no credit mail of its own: the
admin knows the balance, the thresholds, the client and its invoices, and
mails alone.

## Decision

- **Three balance alerts**, each to the client's billing address with a copy
  to the operator, as every reminder (ADR 0021):
  - **low balance**: the balance falls under the client's low-balance
    threshold while still at or above its blocking threshold, to warn
    before calls stop;
  - **threshold reached**: the balance falls under the blocking threshold,
    strictly; the gateway refuses the client's calls until credits are
    added;
  - **credits restored**: after a threshold reached, the balance is back at
    or above the blocking threshold; calls are accepted again. If it is
    still under the low-balance threshold, the mail says so.
- **A level per client, checked at each sync.** After the admin has sent
  the clients' states (every 30 seconds, and right after each change), it
  reads each client's live balance and places it on one of three levels: blocked (under the blocking
  threshold), low (under the low-balance threshold), or clear. A mail goes
  only when the level changes: clear to low sends a low balance; clear or
  low to blocked, a threshold reached; blocked to low or clear, a credits
  restored; low to clear sends nothing and re-arms the low balance. So each
  alert goes once per crossing, and a threshold changed by the operator
  counts like a movement.
- **On the gateway's live balance**, as it checks the client's calls
  (ADR 0032): the gateway's internal API serves each client's live
  balance, its blocking threshold, whether its calls are refused, and the
  version of the state it starts from (`GET /v1/client-live-balances`,
  signed by the admin, numbers only). The admin takes it only for the
  version the gateway confirmed (ADR 0031), never for a state still
  pending or refused, with the client's low-balance threshold. A mail then
  says what the gateway does: it refuses the calls when the threshold
  reached goes, debited or not, and accepts them when the credits restored
  goes.
- **The first level is recorded without a mail**: a new client, or every
  client when this version starts, gets its level silently; only later
  crossings send.
- **Queued with the level, in one transaction**, then sent like any
  reminder (ADR 0021): a mail server down delays them, loses none.
- **No copy data**: the client's name, balances and thresholds only. A
  negative balance is written as an overrun ("un dépassement de 2,00
  crédits"), never with a minus sign.

This replaces the "Balance alerts" of ADR 0021; its invoice reminders, the
queue, the SMTP settings and "no copy data" stand. The alerts already queued
under ADR 0021 (`low_balance`, `zero_balance`) are still sent; no new
`zero_balance` is queued.

## Considered options

- **Detecting in the gateway**, which counts the live balance before each
  call. It holds no client name nor address and no SMTP settings, and
  never calls the admin (ADR 0019); it would need all three.
- **Detecting on each ledger movement**, as ADR 0021 did. A threshold
  changed by the operator would cross nothing, the mail would go before
  the gateway applies the change, and a client stopped by calls never
  reported would never get the threshold reached.
- **On the balance of the state the gateway confirmed.** It follows the
  ledger only: the same client stopped by calls never reported would get
  no mail.
- **Adding the live balance to the read of the client states.** That read
  compares the states field by field with the admin's; a separate read
  keeps it as sent.
- **A mail when copies wait for credits.** The admin never knows a copy
  before its report; a consuming app shows its waiting copies itself.
- **At most one mail an hour per kind.** The levels already send once per
  crossing. The live balance only goes down between two states, and a new
  state starts it again from the ledger's: a level changes back only with
  a new state, as the gateway's refusals do.

## Consequences

- The admin's file keeps each client's last level; the reminders accept two
  new kinds, `threshold_reached` and `credits_restored`, and a balance
  alert keeps the thresholds it crossed, so its mail says them even if the
  operator changes them before it goes.
- The ledger no longer announces crossings; the sync does, after sending
  the clients' states.
- The gateway's internal API gets one read more, `GET
  /v1/client-live-balances`: the admin's signing key now also reads each
  client's live balance, numbers only (threat model).
- A crossing is seen at the next sync, 30 seconds at most after the call
  that made it; the gateway refuses the calls from the first one.
