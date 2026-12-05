---

## status: accepted

# The daily USD → EUR rate from the ECB, with a manual mode

ADR 0018 has the operator set the instance's USD → EUR exchange rate by
hand, with "no daily feed: the operator decides when it moves". For a
single operator this is a chore with little value, and a missing rate
blocks every client: no client state is sent without one (ADR 0031). The
European Central Bank publishes a free euro reference rate for the dollar
each working day, around 16:00 CET, in one small public file, with no key
and no account.

This replaces the "set by hand, no daily feed" part of ADR 0018. Its other
rules hold: one rate for the instance, in integer micro-euros per dollar,
versioned; a version is in force from the moment it is recorded; a debit
keeps the rate in force when the gateway received the copy's report.

## Decision

- **Two modes.** In the **automatic** mode, the admin reads the ECB's
  daily reference rates once a day and records the dollar's rate as a new
  version when it differs from the one in force. In the **manual** mode,
  the operator's rate stays until switched back. Setting a rate by hand
  (« Réglages », a passkey check younger than 15 minutes, the audit log)
  switches to the manual mode, so the next read does not replace it.
  Switching back to automatic reads the ECB at once. A new instance starts
  automatic and reads the ECB at start, so it has a rate without any
  input; an instance that had a rate before this decision keeps it, in the
  manual mode, until the operator switches.
- **The official file, at a fixed URL.**
  `https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml`, over
  https, with no redirect followed, a 16 KiB cap and a 10-second timeout.
  Nothing is sent but the request line: no key, no cookie, no client. A
  local copy (`ECB_RATES_URL`) is accepted on localhost only, for
  development and the stack test.
- **A strict, bounded reading.** The file is tiny and regular: it is
  scanned with bounded patterns, never handed to an XML parser, and checked
  with Zod. It must hold the ECB's envelope, exactly one day (a calendar
  day, no later than tomorrow) and exactly one USD rate, a plain decimal of
  at most six decimals between 0.1 and 10 dollars a euro. Anything else
  fails the read.
- **Integer conversion.** The ECB gives dollars per euro (`1.0801`); the
  admin stores micro-euros per dollar: 10^6 ÷ the rate, computed in
  integers (BigInt) and rounded once, to the nearest micro-euro, half up
  (`1.0801` → 925 840).
- **Dated when recorded, with the ECB's day.** A version from the ECB is
  in force from the moment the admin records it, like any other; the
  ECB's day is kept with it and shown as the rate's date (« BCE, taux du
  … »). Backdating it to the ECB's day would reprice reports already
  received and could slip under a later rate set by hand.
- **Plausibility.** A rate that moves more than
  `EXCHANGE_RATE_MAX_CHANGE_PERCENT` (10 % by default) from the one in
  force is refused, logged (`exchange rate refused`, with both rates) and
  shown under « À traiter »; it is read again a day later. The operator
  checks it and sets the rate by hand if it is right.
- **Failures keep the last rate.** A read that fails (the network, a
  status other than 200, a file too large or not as expected, the timeout)
  is logged (`exchange rate check failed`, with its reason) and tried
  again within the hour. After `EXCHANGE_RATE_STALE_DAYS` (3 by default)
  without an accepted read, « À traiter » says so; the last rate stays in
  force. Weekends and the ECB's holidays are not failures: the file is
  read, and the rate is unchanged.

## Considered options

- **Keep the rate by hand only** (ADR 0018). A chore, and a new instance
  bills nothing until the operator sets it.
- **A commercial or community rates API.** A key, an account or a third
  party between the ECB and the bill, for a rate the ECB gives for free.
- **The ECB's SDMX API or its 90-day history file.** More data than one
  rate a day needs; the daily file is the smallest and the most stable.
- **Apply every rate the ECB gives.** A garbled file or a wrong figure
  would be billed before anyone saw it; the plausibility bound and the
  manual mode keep the operator in charge.

## Consequences

- The admin reaches a third host outside the private network,
  `www.ecb.europa.eu`, over https; the threat model lists it.
- A new rate changes every client's state: the admin sends the states to
  the gateway right after it records one (ADR 0031).
- The audit log records each ECB rate under the `system` actor, with the
  ECB's day, and each change of mode under the operator.
- An instance upgraded from an earlier version stays manual: the operator
  switches to automatic in « Réglages » (runbook, "Upgrading").
