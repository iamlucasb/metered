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
records and manages its app keys, and will hold the clients, the credit
ledger, statements and reminders.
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

**Safety cap**:
The spending limit attached to an app key, a guard against runaway loops,
never a billing limit.
_Avoid_: Budget, quota

**Route**:
The path a consuming app's calls take for one provider family: through the
gateway, or direct to the provider.
_Avoid_: Endpoint, channel

**Direct route**:
A route that bypasses the gateway; its calls are not metered by the gateway.
_Avoid_: Bypass, fallback mode

**Pass-through**:
Relaying a request and its response without changing their bodies.
_Avoid_: Proxying, normalising

## Metering

**Copy**:
The unit of work a consuming app bills its client for, such as one document
it processes.
_Avoid_: Job, task, submission

**Attempt**:
One run of the processing of a copy; a retry is a new attempt, and only the
last attempt is billed.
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

**Usage record**:
What the gateway keeps about one call: time, app, refs, provider, model,
counters, cost, price list version and status, and never any content.
_Avoid_: Log, trace, event

**Unknown usage**:
A call the provider may have billed whose usage the gateway could not read
in full: a success without usage, or a call cut before its end. Its cost is
unknown, never zero.
_Avoid_: Free call, missing usage

**Price list**:
The versioned prices per token and per unit for each provider model, used to
turn a usage record's counters into a cost.
_Avoid_: Rate card, pricing table

**Cost**:
What a call costs the operator at the provider, computed from the price list,
in integer micro-units of the price list currency.
_Avoid_: Price, spend, charge

**Credit**:
The unit a client buys and its copies consume, counted in integer hundredths.
_Avoid_: Token, point

**Cost per credit**:
The cost one credit covers for a given client; the gap between it and the
credit's price is the operator's margin.
_Avoid_: Exchange rate, credit value
