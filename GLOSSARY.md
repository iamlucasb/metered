# metered

A platform that relays the AI calls of consuming apps to the providers and
meters their real cost per copy, so the operator can bill each client for
what its copies actually cost.

## Parties

**Operator**:
The person or organisation that runs an instance of the platform and pays
the providers.
_Avoid_: Owner, admin (the person)

**Consuming app**:
An application that sends its AI calls through the gateway and bills its
own client per copy. One app has one key per environment.
_Avoid_: Customer, tenant, caller

**Client**:
The organisation an operator bills for the copies of a consuming app.
_Avoid_: Customer, tenant

**Provider**:
An AI vendor the gateway relays calls to: OpenAI, Gemini on Vertex AI, or
Mistral.
_Avoid_: Vendor, upstream, model

## Services

**Gateway**:
The service that authenticates consuming apps, relays their calls to the
providers unchanged, and writes a usage record per call.
_Avoid_: Proxy, router

**Admin**:
The operator's service, on a private network: it reads the gateway's usage
records, manages its app keys, and holds the clients, the credit ledger,
statements and reminders.
_Avoid_: Dashboard, back office

**Internal API**:
The gateway's API for the admin alone, on a port of its own, every request
signed by the admin.
_Avoid_: Admin API, private API

**Audit log**:
The append-only, hash-chained record of what was done in the admin, by
whom and when.
_Avoid_: History, activity log, audit trail

**Sensitive operation**:
An admin action that needs a recent passkey check, such as creating or
revoking an app key.
_Avoid_: Privileged action, protected action

**App key**:
The fixed secret a consuming app presents to the gateway, one per app and
per environment.
_Avoid_: Virtual key, token, API key (that is the provider's)

**App signing key**:
The key pair a consuming app signs its consumption reports and balance
reads with; the gateway holds only its public half.
_Avoid_: App secret, client key

**Safety cap**:
The spending limit attached to an app key, over the last 24 hours and the
last 30 days, a guard against runaway loops and stolen keys, never a
billing limit.
_Avoid_: Budget, quota, spend cap

**Reserved cost**:
The worst-case cost counted against an app key's safety cap for each call
in flight and each call recorded without a cost, set per key.
_Avoid_: Hold, estimate

**Operation**:
What a call asks of its provider, such as `responses` on OpenAI or `ocr` on
Mistral; an app key's limits name it with its provider, `openai/responses`.
_Avoid_: Route (that is the gateway or direct path), endpoint

**Route**:
The path a consuming app's calls take for one provider family: through the
gateway, or direct to the provider.
_Avoid_: Endpoint, channel

**Direct route**:
A route that bypasses the gateway; its calls are not metered by the gateway.
_Avoid_: Bypass, fallback mode

**Region**:
Where a consuming app asks the provider to run one call, such as `eu`: the
gateway relays the call to the provider in that region, or refuses it,
never elsewhere.
_Avoid_: Location (that is the provider's place a region maps to), zone,
residency

**Pass-through**:
Relaying a request and its response without changing their bodies.
_Avoid_: Proxying, normalising

## Metering

**Copy**:
The unit of work a consuming app bills its client for, such as one document
it processes.
_Avoid_: Job, task, submission

**Attempt**:
One run of the processing of a copy; a retry is a new attempt, and the
completed calls of every attempt are billed.
_Avoid_: Try, run, retry

**Copy ref**:
An opaque random identifier of a copy, chosen by the consuming app, with no
readable link to a person or a document.
_Avoid_: Copy id

**Attempt ref**:
An opaque random identifier of an attempt, chosen by the consuming app.
_Avoid_: Attempt id, retry id

**Internal ref**:
The reserved ref a call is metered under when it carries no copy ref and no
attempt ref, because it belongs to no copy.
_Avoid_: Default ref, system ref

**Failed call**:
A call that did not end as a completed response with a status below 400.
_Avoid_: Error, failure

**Metered error**:
An error the gateway answers itself, such as a refused app key or exhausted
credits, never a provider's: its type is in the `X-Metered-Error` header,
and its request id, also in the gateway's log line, in `X-Metered-Request-Id`.
_Avoid_: Gateway error (one type of it), provider error

**Usage record**:
What the gateway keeps about one call: time, app, refs, provider, model,
counters, cost, price list version and status, and never any content.
Written as started before the call is sent, and replaced when it ends.
_Avoid_: Log, trace, event

**Unknown usage**:
A call the provider may have billed whose usage the gateway could not read
in full: a success without usage, or a call cut before its end. Its cost is
unknown, never zero.
_Avoid_: Free call, missing usage

**Interrupted call**:
A call the gateway stopped before it ended, by a crash or a kill: its
usage record, written as started when it was sent, stays as unknown usage,
counted at the reserved cost.
_Avoid_: Lost call, orphan call

**Bytes in flight**:
The request bodies and JSON responses that every call in flight holds in
the gateway's memory together, capped by `MAX_BYTES_IN_FLIGHT`.
_Avoid_: Buffer, memory budget

**Price list**:
The versioned prices per token and per unit for each provider model, used to
turn a usage record's counters into a cost.
_Avoid_: Rate card, pricing table

**Price list version**:
One immutable state of the price list, the one active on the gateway or an
older one; any change of a price makes a new version.
_Avoid_: Revision, release

**Price list draft**:
A proposed next version of the price list, compared with the active one
field by field, that only the operator's approval activates.
_Avoid_: Pending list, candidate

**Own price**:
A price the operator set himself for a model's field, with its official
page: it wins over models.dev on every import.
_Avoid_: Override (in the interface), manual price

**models.dev**:
An open catalog of model prices, read at a pinned commit as an aid to
drafting the price list and to spot a drift, never as the reference.
_Avoid_: Price source, reference prices

**Price drift**:
A price of the active list that differs from models.dev's latest commit,
or a dated change it announces; an alert, never a change.
_Avoid_: Price update, sync

**Cost**:
What a call costs the operator at the provider, computed from the price list,
in integer micro-units of the price list currency.
_Avoid_: Price, spend, charge

**Consumption report**:
What a consuming app sends when a copy is finished: the copy ref, the last
attempt ref and when it finished. It gives the copy its receipt and its
statement line; it does not debit.
_Avoid_: Completion, consumption event, usage report

**Report conflict**:
A consumption report the gateway sends that disagrees with the one the
admin holds under its id or its copy (one store put back from a backup):
kept apart, never debited, until the operator compares the two stores.
_Avoid_: Duplicate report, collision

## Credits

**Credit**:
The unit a client buys and its copies consume, counted in integer hundredths.
_Avoid_: Token, point

**Exchange rate**:
The number of euros per dollar that turns real costs into euros, for the
whole instance, versioned: the ECB's daily reference rate, or one the
operator sets by hand.
_Avoid_: FX rate, conversion rate

**Exchange rate mode**:
Automatic: the admin reads the ECB's reference rate once a day and makes it
the exchange rate when it differs. Manual: the operator's rate stays until
switched back; setting a rate by hand switches to it.
_Avoid_: Auto-update, sync mode

**ECB reference rate**:
The euro's rate for the dollar the European Central Bank publishes each
working day, in dollars per euro, with its day.
_Avoid_: Market rate, spot rate

**Cost multiple**:
What a client's real cost in euros is multiplied by to price its copies,
versioned per client.
_Avoid_: Markup, coefficient

**Credit price**:
What one credit costs a given client, in euros before tax, versioned per
client.
_Avoid_: Credit value, unit price

**Credit ledger**:
The append-only list of a client's movements of credits; its sum is the
balance.
_Avoid_: Wallet, account

**Movement**:
One entry of the credit ledger: a grant, a debit, a refund, an adjustment
or a credit note.
_Avoid_: Transaction, entry, operation

**Grant**:
The credits an invoice gives the client, when its reference is recorded.
_Avoid_: Top-up, recharge, purchase

**Debit**:
The credits taken from the balance, at a ledger sync, for the completed
calls of one copy ref of an app ended since the previous sync, or for the
app's `internal` calls: their cost at the client's price, rounded once. A
copy is debited at as many syncs as its calls span.
_Avoid_: Charge, consumption

**Waiting calls**:
A copy's completed calls the admin has read and not debited yet: their app
has no client, no price was in force when they ended, or some of them have
no cost and the operator has not accepted the known part.
_Avoid_: Pending debits, blocked calls

**Ledger sync**:
The admin's run, every 30 seconds and after each change, that pulls the
gateway's new consumption reports and the calls ended since the previous
run, debits them, and sends back the client states and the apps' debits.
_Avoid_: Billing run, import

**Refund**:
One debit given back to the client in full.
_Avoid_: Reversal, credit (the unit)

**Adjustment**:
A correction of the balance by the operator, either way, with a note.
_Avoid_: Correction, manual entry

**Credit note**:
Credits taken out of the balance against a credit note of the e-invoicing
platform: their price is paid back to the client, or the invoice that
granted them is cancelled, in full or in part.
_Avoid_: Refund (that is a debit given back)

**Balance**:
The sum of a client's movements, never stored.
_Avoid_: Credit count, remaining credits

**Low-balance threshold**:
The balance under which the client and the operator are alerted.
_Avoid_: Limit, floor, blocking threshold

**Blocking threshold**:
The live balance under which, strictly, the gateway refuses every new call
of a client's apps; it may be negative, an overdraft.
_Avoid_: Credit limit, low-balance threshold (that is the alert)

**Threshold floor**:
The lowest blocking threshold a client may be given, the same for every
client of an instance.
_Avoid_: Minimum threshold, overdraft limit

**Client rate**:
What a dollar of real cost is worth in a client's credits: the exchange
rate times its cost multiple, divided by its credit price.
_Avoid_: Conversion rate, FX rate (that is the exchange rate)

**Client state**:
What the admin tells the gateway about a client: its balance less the known
cost of its waiting calls, blocking threshold, client rate and apps, and the
last usage record that balance covers, under a version that goes up at each
change.
_Avoid_: Snapshot, balance update, delta

**Live balance**:
A client's balance as the gateway counts it before each call: its last
client state less the cost of its apps' calls ended after the last one
that state covers, in credits at its client rate.
_Avoid_: Real-time balance, current balance, estimated balance

**Balance headers**:
The `X-Metered-Balance`, `X-Metered-Threshold`, `X-Metered-Version` and
`X-Metered-As-Of` headers the gateway adds to every relayed response: the
client's live balance, never in the body.
_Avoid_: Credit headers, balance metadata

**Pending change**:
A change of a client whose state the gateway has not confirmed yet; it
applies on the gateway only once confirmed.
_Avoid_: Unsynced change, draft

**Ready**:
A client whose apps' calls go through and get debited: an exchange rate
in force, a tariff, an attached app with an active app key and an active
app signing key, its client state confirmed by the gateway, and a balance
not under its blocking threshold. An app is ready when it is attached to a
client and has both keys active.
_Avoid_: Configured, set up, complete

**Standing**:
How the admin names a client, the same in the sidebar, the clients list
and the client's page: active (ready), pending (ready but for a change the
gateway has not confirmed yet), low (under its low-balance threshold, its
calls still pass), not ready (something but the balance missing), blocked
(under its blocking threshold, as the balance alerts and the gateway count
it, ADR 0033), or inactive.
_Avoid_: Status, health

**Invoice reference**:
What the admin keeps of an invoice issued in the e-invoicing platform: its
number, date, amount before tax, the credits it grants, when it was paid, and the
credit notes that cancel it.
_Avoid_: Invoice (metered issues none), bill

**Cancelled invoice**:
An invoice whose whole amount credit notes cancel: no longer due, never
reminded; it is never deleted.
_Avoid_: Deleted invoice, void

**Reminder**:
A mail to a client's billing address, copied to the operator: an invoice
still unpaid 30, 45 or 60 days after its date, unless the operator turned
invoice reminders off, or a balance alert.
_Avoid_: Dunning, notification

**Balance alert**:
A reminder sent when the client's live balance, on the state the gateway
confirmed, crosses a threshold: under the low-balance threshold (low balance), under
the blocking threshold (threshold reached: calls refused), or back at or
above it (credits restored: calls accepted again); once per crossing.
_Avoid_: Credit alert, notification

**Balance level**:
Where a client's balance stands against its thresholds: blocked (under the
blocking threshold), low (under the low-balance threshold) or clear; a
balance alert goes when it changes.
_Avoid_: Balance state, status

**Operator mail**:
A mail the admin sends the operator alone: a security mail (a sign-in, a
passkey added, a recovery code used) or a gateway alert; one per kind and
period at most, what comes within it summed in the next.
_Avoid_: Notification, alert mail

**Gateway alert**:
What the gateway counts for an operator mail: a safety cap reached, a call
of unknown usage, a call without a price, calls interrupted, or a call
refused, mailed as refusals in bulk, more than 50 within 5 minutes.
_Avoid_: Event, incident, warning

**Statement**:
A client's debits of a month, each with its real cost and credits: a line
per copy, its debits summed, and a line per ledger sync for each app's
`internal` calls.
_Avoid_: Report, invoice

**Margin**:
For a client and a month, the debited credits in euros less the real cost
of every call of its apps.
_Avoid_: Profit, markup
