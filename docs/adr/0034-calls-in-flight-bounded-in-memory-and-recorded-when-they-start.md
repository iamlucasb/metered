---

## status: accepted

# Calls in flight: bounded in memory, and recorded when they start

The gateway holds each request body in memory until its call ends, and a
JSON response until it reads its usage. Its defaults let one app key hold
32 calls of 64 MiB at once, 2 GiB, in a container limited to 1 GiB
(`GATEWAY_MEM_LIMIT`): one app key, by a bug or once stolen, could get the
container killed. And the gateway wrote a call's usage record only when the
call ended: every call in flight at the kill, whatever its app, left no
record, though the provider bills it. It was neither metered nor debited,
and it did not count in the live balance (ADR 0032) or against the safety
caps (ADR 0024).

## Decision

- **Lower defaults.** `MAX_BODY_BYTES` is 16 MiB and
  `MAX_CONCURRENT_CALLS_PER_KEY` 8: one key holds at most 128 MiB of
  request bodies, and as much again of JSON responses.
- **A cap on the bytes in flight, the whole gateway together.**
  `MAX_BYTES_IN_FLIGHT` (256 MiB by default, never under
  `MAX_BODY_BYTES`) bounds the request bodies and the JSON responses kept
  to read their usage, of every call in flight, every key together. A call
  takes its bytes as they come and gives them all back when it ends:
  - a request body without room is refused with
    `429 too_many_concurrent_calls`, "Too many bytes in flight on the
    gateway.", before anything reaches the provider;
  - a JSON response without room, or larger than `MAX_BODY_BYTES`, is
    relayed unchanged but not kept: its usage is unknown (ADR 0022),
    counted at the reserved cost, never free;
  - a stream of server-sent events is read one event at a time, each
    event dropped once read; the event under way is kept, in slices of
    1 KiB, only while it stays within `MAX_BODY_BYTES` and the cap has
    room for it, and is never assembled nor parsed beyond. Past either,
    the stream is relayed unchanged but its usage is no longer read: its
    usage is unknown, the counters read until then a lower bound, counted
    at the reserved cost, never free.

  A body goes through a few copies (its chunks, the body, what `fetch`
  sends), so the container's memory limit should hold about three times
  `MAX_BYTES_IN_FLIGHT`, plus the runtime: 256 MiB in 1 GiB.
- **A started record before the call is sent.** Once a call has passed
  every check, just before it reaches the provider, the gateway writes its
  usage record as **started**: its refs, provider, operation and requested
  model, status 0, no counters, unknown usage, no cost. When the call ends,
  however it ends, its final record replaces the started one in one
  transaction, under a new id. A call refused before it is sent has no
  record, as before.
- **What a started record counts for.**
  - Against its key's **safety caps**, at the reserved cost, as any record
    without a cost (ADR 0024); the gateway reserves in memory only the
    calls in flight not recorded yet (still reading their body), so a call
    counts once.
  - Not in the **live balance** while it is in flight: ADR 0032 counts the
    calls ended since the client's state, and a call in flight reserves
    nothing. The final record's new id keeps that rule when a state
    arrives during the call: the call counts once it ends.
  - In the **usage views and consumption reports**, as a call of unknown
    usage, not a failed one: a copy reported while one of its calls is
    still in flight shows a call without a known cost, instead of missing
    it.
- **Interrupted calls.** When the gateway starts, every record still
  started was left by a gateway that stopped before its call ended (a
  crash, a kill, the memory limit): it becomes **interrupted**, under a new
  id, unknown usage, no cost, and **dated when it is found**, at the
  start, not when the call started. It then counts at its key's reserved
  cost in the live balance and in both safety caps' windows from that
  moment, never 0, however long the gateway stayed down; and in the views
  and reports as a call of unknown usage, in the month it was found. The
  gateway logs `calls interrupted` with how many and when the oldest of
  them started (`oldestStartedAt`): an alert (runbook, "Alerts").
- **A record that cannot be written.** If the started record cannot be
  written, the gateway logs `usage record not written` and relays anyway
  (ADR 0007), the call reserved in memory; if the final record cannot be
  written, the started record stays, at the reserved cost.

## Considered options

- **Lower defaults alone.** A count of calls per key does not bound the
  memory of several keys together, nor of a large response.
- **A cap on the calls in flight of the whole gateway.** It bounds the
  count, not the size; bytes are what the memory limit counts.
- **Keeping large JSON responses past the cap.** The usage would be read,
  but the container could still be killed, and with it every call in
  flight.
- **Counting the calls in flight in the live balance at the reserved
  cost.** It would bound ADR 0032's overshoot, but it lowers the balance
  the apps show by a worst case per call in flight, and may refuse a
  client near its threshold for calls that cost far less; ADR 0032 keeps
  the threshold as the overdraft that absorbs the overshoot.
- **Updating the started record in place.** A client state received during
  the call keeps the last record id before it: the call, recorded under its
  start's id, would never count in the live balance.
- **Keeping the start's date on an interrupted call.** A gateway down
  longer than a window would start again with the call outside it: a
  safety cap would no longer count it. The start stays in the log line,
  as the oldest of those found.
- **Marking interrupted calls from the started records' age.** A long call
  (up to `UPSTREAM_TIMEOUT_MS`) is not a stopped one; only a start tells.

## Consequences

- One gateway per file (ADR 0007): a second gateway started on the same
  file while the first still relays would mark its calls interrupted, and
  count them twice (interrupted, then ended), never too little.
- A consuming app sending bodies over 16 MiB gets `413` once upgraded:
  raise `MAX_BODY_BYTES`, and `MAX_BYTES_IN_FLIGHT` and the memory limit
  with it.
- Under load, a call may be refused for the gateway's bytes in flight
  rather than its key's count: the same `429`, retried by the app.
- A usage record may now say `started` (a call in flight) or `interrupted`
  (GLOSSARY); its status is then 0.
