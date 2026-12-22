# What a consuming app implements

The contract between a consuming app and metered, for an app that wants its
copies debited from its client's credits and to show the balance, and for
an app that requires a region for some of its calls. Nothing here changes
the AI calls themselves but their path prefix (see
[`apps/gateway/README.md`](../apps/gateway/README.md)). Decisions:
[ADR 0004](adr/0004-metering-by-opaque-refs-at-real-cost.md),
[ADR 0012](adr/0012-usage-ref-format.md),
[ADR 0018](adr/0018-credits-priced-from-real-cost.md),
[ADR 0019](adr/0019-consumption-reported-to-the-gateway.md),
[ADR 0020](adr/0020-the-admin-holds-the-credit-ledger.md),
[ADR 0032](adr/0032-the-gateway-refuses-calls-under-the-threshold-on-a-live-balance.md),
[ADR 0037](adr/0037-the-region-chosen-per-call-and-enforced-by-the-gateway.md),
[ADR 0039](adr/0039-every-completed-call-debited-at-the-next-ledger-sync.md).

The schemas and the signer are in `packages/protocol` (Apache-2.0),
published as `@iamlucasb/metered-protocol` on GitHub Packages
([its README](../packages/protocol/README.md)): `consumption-api.ts` and
`signed-request.ts`. Its [changelog](../packages/protocol/CHANGELOG.md)
says which gateway version each header and error type needs. Examples use
fictitious values.

## 1. Tag every AI call

Each call of a copy carries `X-Copy-Ref` and `X-Attempt-Ref`: opaque random
ids of 16 to 64 characters of `A-Z a-z 0-9 _ -`, both or neither. A retry of
the copy is a new attempt ref. Calls tied to no copy carry neither: they go
under `internal`.

**Every call that completes is debited**, `internal` ones included, at the
admin's next sync (about every 30 seconds): a copy's calls of every attempt
under their copy ref, an app's `internal` calls together, each rounded once.
A call that fails (status 400 or above, a timeout, a cut) is never debited;
a `200` the app then throws away (invalid JSON, an answer cut at its token
limit) is. A copy retried, abandoned, deleted or redone pays the calls it
completed, whether or not it is reported (section 4).

## 2. Keys

- **The app key** (`mtr_…`), one per app and environment, from the admin
  (its client's page, « Apps », « Ajouter une app » or « Générer une clé d'app »). The app sends it as `Authorization: Bearer <key>` on
  every request to the gateway, AI calls included.
- **A signing key pair**, Ed25519, made by the app: the private key stays
  in the app's secrets; the public key (base64url SPKI DER) is registered
  by the operator in the admin (its client's page, « Apps », « Ajouter une
  app » or « Ajouter une clé de signature »). For a pair:

  ```ts
  import { generateRequestSigningKeys } from "@iamlucasb/metered-protocol";
  const { privateKey, publicKey } = generateRequestSigningKeys();
  ```

  Rotation: register the new public key, switch the app to the new private
  key, revoke the old one. Two keys may be active at once.

## 3. Sign every consumption request

Requests to `/v1/consumptions`, `/v1/balance` and `/v1/statement` carry the
app key and an HTTP Message Signature
([RFC 9421](https://www.rfc-editor.org/rfc/rfc9421)), with a content digest
([RFC 9530](https://www.rfc-editor.org/rfc/rfc9530)), in exactly this
shape:

```
Content-Digest: sha-256=:<base64 SHA-256 of the body, empty for a GET>:
Signature-Input: sig1=("@method" "@authority" "@path" "@query" "content-digest");created=<unix seconds>;expires=<created + 60>;nonce="<22 to 64 base64url chars>";keyid="<app name>";alg="ed25519";tag="metered-consumption"
Signature: sig1=:<base64 Ed25519 signature of the signature base>:
```

The key id is the app's name, the one its app key was made for (`admin` is
never an app's name). `@authority` is the gateway's host and port as the
app calls it, such as `metered-gateway:8080`; the tag names the
consumption API (ADR 0026). The signature is valid 60 seconds (5 seconds
of clock skew), and each nonce is accepted once, even after the gateway
restarts: a retry is signed again. The signer of `packages/protocol`
does it all:

```ts
import { readRequestSigner } from "@iamlucasb/metered-protocol";

const signer = readRequestSigner(
  process.env.METERED_SIGNING_KEY,
  "sample-app-prod",
);
const url = `${gatewayUrl}/v1/consumptions`;
const body = new TextEncoder().encode(JSON.stringify(report));
await fetch(url, {
  method: "POST",
  headers: {
    authorization: `Bearer ${appKey}`,
    "content-type": "application/json",
    "idempotency-key": report.copyRef,
    ...signer.sign({ method: "POST", url, body }),
  },
  body,
});
```

A request without a valid app key gets `401 invalid_app_key`; without a
valid signature by one of the app's keys, `401 unsigned_request`. Errors are
JSON: `{"error": {"type": "…", "message": "…"}}`, with the type in the
`X-Metered-Error` header and a request id in `X-Metered-Request-Id`: give
the operator that id, it is in the gateway's logs. Every error the gateway
answers itself carries both headers, on AI calls too; a provider's error
never does. `readMeteredError` of the package tells them apart.

## 4. Report each finished copy

When a copy is finished (in the same step as the app's own state change,
through an outbox that retries). The report does not debit: the copy's
calls are debited as they end (section 1). It gives the copy its receipt
and its statement line (section 6):

```
POST /v1/consumptions
Idempotency-Key: <copyRef>

{ "copyRef": "…", "attemptRef": "<the last attempt's ref>", "finishedAt": "2030-01-15T10:00:00Z" }
```

- **Nothing else** in the body: no label, no cost, no learner, no file
  (`400 invalid_consumption_report`). `finishedAt` is UTC, with a `Z`.
- **`Idempotency-Key` is the copy ref** (`400 invalid_idempotency_key`
  otherwise). A copy is reported once.
- **`201`** with the receipt `{ copyRef, attemptRef, finishedAt,
  reportedAt }`. Sending the same report again gets the same `201` and the
  same receipt: retry freely on a timeout or a `5xx`.
- **`409 idempotency_key_reused`**: the copy was reported already with
  another attempt or time. Do not retry; it is a bug in the app.
- **`422 attempt_without_calls`**: the gateway has no call of that attempt
  (a wrong attempt ref, or calls sent on a direct route). Nothing is
  recorded; do not retry the same report.
- A copy with calls of unknown cost (a model missing from the operator's
  price list) waits in the admin: its statement line stays `null` until the
  operator decides.
- Report after the last call of the attempt has ended. A call that ends
  later, a correction redone under the same copy ref included, is debited
  too, at the next sync, and added to the copy's statement line.

## 5. Read the balance

The gateway is the authority on credits (ADR 0032): before each AI call it
computes the client's **live balance**, the last state the admin sent it
less the cost of the client's calls ended since, and refuses the call when
that balance is **strictly under the client's blocking threshold**.

The live balance counts **every** call as soon as it ends, `internal` ones
included, as its debit will (ADR 0039): the next state, which holds that
debit, leaves the balance where it was. It goes back up only by the calls
that failed, counted until that state and never debited, by the calls whose
cost is not known, counted until then at a reserved cost (ADR 0042), and by
a grant, an adjustment or a refund.

### On every AI call

Every response the gateway relays from a provider, an error included,
carries the live balance in headers; the body is the provider's, unchanged:

```
X-Metered-Balance: 12345
X-Metered-Threshold: -500
X-Metered-Version: 42
X-Metered-As-Of: 2030-01-15T10:30:00.000Z
```

The balance and threshold are hundredths of a credit; the version is the
client state's the balance starts from, received by the gateway at
`As-Of`. The balance is counted as the response starts: the call answered
is not deducted yet. `readBalanceHeaders` of the package reads them.

A new call is refused, before it reaches the provider, with a metered error
(`X-Metered-Error`):

- **`402 credits_exhausted`**: the live balance is under the threshold. The
  body holds the numbers:

  ```json
  {
    "error": {
      "type": "credits_exhausted",
      "message": "The client's credits are under its threshold.",
      "balanceHundredths": -510,
      "thresholdHundredths": -500,
      "version": 42
    }
  }
  ```

  Every new call of the client's apps is refused, `internal` calls
  included, whether or not the copy made calls before: stop starting
  copies, show the balance, and resume a stopped copy later at its step,
  with the same attempt ref. Calls already in flight finish normally, so a
  client may end under its threshold by the cost of its calls in flight.
  Calls pass again once the operator's grant, adjustment or new threshold
  reaches the gateway; do not retry in a loop.
- **`503 balance_unknown`**: the gateway has no state of the app's client
  yet (the admin has not synced, or the client has no price). Retry later.
- **`403 app_not_attached`**: the app is attached to no client in the
  admin. The operator's setting; do not retry.

Consumption reports and the reads of the balance and statement are never
refused for credits: report the copies that finished.

### When the app makes no calls

```
GET /v1/balance
```

`200` with the same live balance as the headers, and whether the app is
blocked:

```json
{
  "app": "sample-app-prod",
  "balanceHundredths": 12345,
  "lowBalanceThresholdHundredths": 5000,
  "asOf": "2030-01-15T10:30:00.000Z",
  "pendingReports": 1,
  "thresholdHundredths": -500,
  "version": 42,
  "blocked": false
}
```

- Amounts are integer **hundredths of a credit** (12345 = 123,45 credits);
  the balance and the threshold may be negative.
- `blocked` is true when `balanceHundredths` is under
  `thresholdHundredths`: the app's AI calls get `402`.
- `asOf` is when the gateway received the client state the balance starts
  from (normally under a minute after the admin's last change);
  `pendingReports` counts the copies reported whose statement line the
  admin has not filled yet.
- `lowBalanceThresholdHundredths` is the alert threshold: low-balance and
  zero-balance mails go to the client from metered (ADR 0021); the app does
  not send its own.
- **`503 balance_unknown`** and **`403 app_not_attached`**: as on AI calls.
- **Keep the last answer**, or the last headers, as the app's local copy,
  and read it again every minute or so while the app makes no calls. Use it
  to show the balance and to warn before a copy starts; the gateway decides.

## 6. Read the statement

```
GET /v1/statement?month=2030-01
```

`200` with the copies the app reported that month (by `reportedAt`, UTC),
oldest first:

```json
{
  "app": "sample-app-prod",
  "month": "2030-01",
  "lines": [
    {
      "copyRef": "…",
      "attemptRef": "…",
      "finishedAt": "2030-01-15T10:00:00.000Z",
      "reportedAt": "2030-01-15T10:00:01.000Z",
      "debitedHundredths": 375,
      "refunded": false
    }
  ],
  "debitedHundredths": 375
}
```

`debitedHundredths` of a line is the copy's debits so far, over every
sync, less those given back, `null` until the admin has filled it; it
grows when later calls of the copy are debited. `refunded` is true when
the operator gave every debit of the copy back (the line then holds their
sum). The month's total deducts refunded copies. The `internal` calls and
the copies never reported are debited, but are not in this statement: the
balance holds them, and the operator's statement lists them. The readable
label of each copy is the app's: metered only knows the refs.

## 7. Ask for a region

A call that must run in a region carries it as the first segment of its
path, before the route: `/<region>/`, a label of 2 to 31 characters of
`a-z 0-9 -` starting with a letter (`regionSchema` of the package). Only
`eu` is defined today:

```
POST /eu/genai/v1beta/models/<model>:generateContent
POST /eu/genai/v1beta/models/<model>:streamGenerateContent?alt=sse
POST /eu/openai/responses
POST /eu/openai/embeddings
POST /eu/v1/ocr
POST /eu/v1/embeddings
```

With a provider SDK, that is the gateway's URL with the prefix as the
SDK's base URL: `{gateway}/eu/openai`, `{gateway}/eu/genai`,
`{gateway}/eu`. A call without a prefix goes where it always went.

- The gateway relays the call to the provider in that region, or refuses
  it before anything is sent: **`400 region_not_served`**, a metered error
  (`X-Metered-Error: region_not_served`), for a region it does not serve
  for that provider or a label it does not know. It never sends the call
  to another region. Do not retry: the answer changes only with the
  operator's configuration. Today only Gemini can be served in `eu`,
  when the operator's Vertex AI configuration has a location in an EU
  member state for it; OpenAI and Mistral are served in no region.
- A first segment that is not a label (`/EU/…`) is not a region prefix:
  the path is no route, **`404 unknown_route`**. A provider the gateway has
  no credentials for answers **`503 provider_not_configured`**, whatever
  the region.
- The choice is per call: calls of the same app and provider may ask for
  different regions, or none.

## Try it locally

With `bun run dev` running, `bun run dev:report` plays an app: it makes two
calls for a new copy, reports it, replays the report, and reads the balance
until the admin has debited the copy, then the statement line.
