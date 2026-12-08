---

## status: accepted, amended by ADR 0036 and ADR 0039

# Credits priced from real cost: a fixed exchange rate, a multiple and a credit price per client

A copy's real cost is in USD micro-dollars (ADR 0011); a client buys
credits in euros. The admin turns one into the other with three numbers,
all set by hand in the admin, all **versioned**: each new value is dated
when it is set, applies to the copies reported from then on, and the
earlier ones are kept. A debit already written keeps the values it was
priced with.

- **Exchange rate.** One USD → EUR rate for the instance, fixed by hand
  (« Réglages »), in integer micro-euros per dollar. No daily feed, no
  provider invoice rate: the operator decides when it moves. Since ADR
  0036, the ECB's daily reference rate updates it, unless the operator
  sets it by hand.
- **Cost multiple, per client.** The real cost in euros is multiplied by
  it (×2.5 is stored as 2500 thousandths).
- **Credit price, per client.** What one credit costs the client, in
  integer micro-euros.

The debit of a copy, in hundredths of a credit:

```
debit = round( cost (USD) × rate × multiple ÷ credit price × 100 )
```

computed in integers (BigInt), and **rounded once per copy**, to the
nearest hundredth, half up (0.235 → 0.24): never per call, never up, no
minimum. A copy can cost 0. Since ADR 0039, once per copy ref and ledger
sync, at the client rate the gateway counts with.

The version in force is the one set at or before the moment the gateway
received the copy's consumption report (ADR 0019), so a debit made late,
after the admin was down, is priced as it would have been on time. Since
ADR 0039, the one in force when the last of the debited calls ended.

**Margin.** For a client and a month: the credits debited, valued at the
client's credit price, less the real cost of every call of the client's
apps that month (failed and earlier attempts, copies never reported and
internal calls included), converted at the rate in force at the end of the
month (now, for the month under way).

## Considered options

- **A cost per credit** (ADR 0004's first idea): one number per client, but
  it mixes the exchange rate with the operator's markup, so a change of the
  rate means editing every client.
- **A rate per month, or the provider invoice's rate.** Closer to what the
  operator pays, but debits would change after the fact, or wait for the
  invoice.
- **Rounding per call.** Many small calls would each round, and a copy's
  debit would depend on how the app splits its work.

## Consequences

- The client's statement shows, per copy, the real cost in euros and the
  credits: the client can see the multiple. The statement export is the
  operator's; what it sends a client is its own choice.
- Settles ADR 0004's open questions on the currency and the rounding of
  credits.
