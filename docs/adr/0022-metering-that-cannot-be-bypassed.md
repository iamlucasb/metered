---

## status: accepted

# Metering that cannot be bypassed: unknown usage, refused calls, header allow-lists

The cost the gateway records is what clients are billed on (ADR 0004). A
call the provider bills must therefore never be recorded as free, and a
consuming app, by mistake or not, must not be able to send a call whose
usage the gateway cannot read or whose cost the price list does not hold.

## Unknown usage

A call has **unknown usage** when the provider may have billed it but the
gateway could not read all of its usage:

- a success (`2xx`) whose response carried no usage the gateway could read;
- a call cut before its end once the provider had it: by the app going
  away, by the gateway's timeout, or by the provider breaking the
  connection after a success status. Counters read before the cut (a
  Gemini stream reports usage on every chunk) are kept, as a lower bound.

Such a call is recorded with `usage_unknown` set and **no cost** (null),
never 0, and logged as `usage unknown`. Usage totals count these calls
apart from the calls without a price (`callsWithUnknownUsage`); the monthly
summary and the admin's overview show them, and the monthly check against
the invoices explains them. An error response without usage, or a call the
provider never received, still costs 0.

## Calls refused before they are sent

The gateway refuses with a `400`, before anything reaches the provider,
what would hide the usage from the response, run the call where the
gateway cannot meter it, or add a cost its price list does not hold. It
refuses; it never rewrites the request (ADR 0003).

- **Query.** No route takes a query, except `alt=sse` on a Gemini stream,
  which is what the client library sends. Google's system parameters
  (`fields`, `$fields`, `alt`, `prettyPrint`…) strip or re-encode the
  response.
- **Headers.** `X-Goog-FieldMask`, which strips fields, usage included,
  from Google's responses; and a body sent as anything but JSON.
- **Body**, read but never changed: it must be a JSON object. On OpenAI
  Responses: `background` (run and billed after the response), a
  `service_tier` other than `auto` or `default` (priced apart), a stored
  `prompt` (may add tools), and any tool other than `function` and
  `custom` (hosted tools are billed apart). On Gemini: any tool other than
  `functionDeclarations` and `codeExecution` (grounding and search are
  billed apart). On Mistral OCR: annotation formats (priced apart).

What the client library of the consuming apps sends today is accepted
unchanged.

## Headers by allow-list

The provider gets only `content-type`, `accept` and, on OpenAI,
`openai-beta`, with the operator's credentials. The app gets only
`content-type`, `cache-control`, `retry-after`, `retry-after-ms`,
`x-should-retry` and `x-request-id`. Anything else stays at the gateway:
headers that select another project, organisation or method upstream, the
app's user agent, and the operator's organisation, project and rate limits
in the provider's answers.

## Considered options

- **Price the hosted tools and options.** Possible later, by reading the
  tool calls in the response and adding tool prices to the price list;
  until then, refusing them keeps the recorded cost complete.
- **Drop the offending parameters instead of refusing.** That rewrites the
  request (ADR 0003) and hides the problem from the app.
- **Record unreadable usage as 0 and alert.** The bill would still be
  wrong until someone reads the alert.

## Consequences

- A consuming app that starts using a refused option gets a `400` naming
  the rule; enabling it is a decision recorded here, with its price.
- A ledger that debits clients must not debit an attempt whose calls have
  unknown usage as if it were complete.

Settled since: a call is recorded as started before it is sent; one the
gateway never ended (a crash, a kill) is recorded as interrupted when the
gateway starts again, as unknown usage (ADR 0034).
