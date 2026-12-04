# What a consuming app implements

The contract between a consuming app and metered, for an app that wants its
copies debited from its client's credits and to show the balance. Nothing
here changes the AI calls themselves (see
[`apps/gateway/README.md`](../apps/gateway/README.md)). Decisions:
[ADR 0004](adr/0004-metering-by-opaque-refs-at-real-cost.md),
[ADR 0012](adr/0012-usage-ref-format.md),
[ADR 0018](adr/0018-credits-priced-from-real-cost.md),
[ADR 0019](adr/0019-consumption-reported-to-the-gateway.md),
[ADR 0020](adr/0020-the-admin-holds-the-credit-ledger.md).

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
under `internal` and are never debited.

## 2. Keys

- **The app key** (`mtr_…`), one per app and environment, from the admin
  (« Clés d'app »). The app sends it as `Authorization: Bearer <key>` on
  every request to the gateway, AI calls included.
- **A signing key pair**, Ed25519, made by the app: the private key stays
  in the app's secrets; the public key (base64url SPKI DER) is registered
  by the operator in the admin (« Clés d'app », « Clés de signature des
  apps »). For a pair:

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

When a copy is finished and billable (in the same step as the app's own
state change, through an outbox that retries):

```
POST /v1/consumptions
Idempotency-Key: <copyRef>

{ "copyRef": "…", "attemptRef": "<the last attempt's ref>", "finishedAt": "2030-01-15T10:00:00Z" }
```

- **Nothing else** in the body: no label, no cost, no learner, no file
  (`400 invalid_consumption_report`). `finishedAt` is UTC, with a `Z`.
- **`Idempotency-Key` is the copy ref** (`400 invalid_idempotency_key`
  otherwise). A copy is debited once.
- **`201`** with the receipt `{ copyRef, attemptRef, finishedAt,
  reportedAt }`. Sending the same report again gets the same `201` and the
  same receipt: retry freely on a timeout or a `5xx`.
- **`409 idempotency_key_reused`**: the copy was reported already with
  another attempt or time. Do not retry; it is a bug in the app.
- **`422 attempt_without_calls`**: the gateway has no call of that attempt
  (a wrong attempt ref, or calls sent on a direct route). Nothing is
  recorded; do not retry the same report.
- A copy with calls of unknown cost (a model missing from the operator's
  price list) is recorded but waits in the admin: its statement line stays
  `null` until the operator decides.
- The debit is the real cost of the **reported attempt's calls ended before
  the report**, priced by the operator. Earlier attempts and copies never
  reported (failed in the app) are not debited.
- Report after the last call of the attempt has ended: a call still running
  is not counted.

## 5. Read the balance

```
GET /v1/balance
```

`200` with:

```json
{
  "app": "sample-app-prod",
  "balanceHundredths": 12345,
  "lowBalanceThresholdHundredths": 5000,
  "asOf": "2030-01-15T10:30:00.000Z",
  "pendingReports": 1
}
```

- Amounts are integer **hundredths of a credit** (12345 = 123,45 credits);
  the balance may be negative.
- It is the client's balance as the admin last computed it (`asOf`,
  normally under a minute old). Copies reported since are not deducted yet:
  `pendingReports` counts them.
- **`503 balance_unknown`** until the admin has sent a first balance for the
  app (the app is not attached to a client yet, or the admin has not
  synced).
- **Keep the last answer** as the app's local copy, with its `asOf`, and
  use it when the gateway does not answer.
- **Blocking stays in the app.** metered never refuses a call or a report
  for a low balance; the app decides its own blocking threshold (refusing
  new copies below it), shows its own banner, and may deduct its own pending
  copies from the cached balance. Low-balance and zero-balance mails go to
  the client from metered (ADR 0021): the app does not send its own.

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

`debitedHundredths` of a line is `null` until the admin has debited it;
`refunded` is true when the operator gave the debit back. The month's
total deducts refunded copies. The readable label of each copy is the
app's: metered only knows the refs.

## Try it locally

With `bun run dev` running, `bun run dev:report` plays an app: it makes two
calls for a new copy, reports it, replays the report, and reads the balance
until the admin has debited the copy, then the statement line.
