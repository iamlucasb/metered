# Gateway

Relays a consuming app's AI calls to OpenAI, Gemini on Vertex AI and Mistral
unchanged, streaming included, and writes one usage record per call: app,
copy and attempt refs, provider, model, status, counters and cost in integer
micro-dollars. It keeps no content (ADR 0005).

## Routes

A consuming app points its provider SDKs at the gateway and sends its app
key where the SDK sends a provider key.

| Gateway path                                              | Provider call                                                                                          | App key in       |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------- |
| `POST /openai/responses`                                  | `{OPENAI_BASE_URL}/responses`                                                                          | `Authorization`  |
| `POST /openai/embeddings`                                 | `{OPENAI_BASE_URL}/embeddings`                                                                         | `Authorization`  |
| `POST /genai/v1beta/models/{model}:generateContent`       | Vertex AI `…/projects/{project}/locations/{location}/publishers/google/models/{model}:generateContent` | `x-goog-api-key` |
| `POST /genai/v1beta/models/{model}:streamGenerateContent` | the same, `:streamGenerateContent` (`alt=sse` kept)                                                    | `x-goog-api-key` |
| `POST /v1/ocr`                                            | `{MISTRAL_BASE_URL}/v1/ocr`                                                                            | `Authorization`  |
| `POST /v1/embeddings`                                     | `{MISTRAL_BASE_URL}/v1/embeddings`                                                                     | `Authorization`  |
| `GET /healthz`                                            | none: answers `ok`, without a key                                                                      | none             |

Any other path answers `404`. With the client library of the consuming
apps, switching a provider family to the gateway is a matter of settings:
the family's route set to the gateway, plus the gateway's URL and app key.
See [ADR 0013](../../docs/adr/0013-gemini-api-shape-to-vertex-ai.md) for
the Gemini mapping.

### Regions

Each path above may start with a region, `/<region>/`, such as
`/eu/genai/v1beta/models/{model}:generateContent`, `/eu/openai/responses`
or `/eu/v1/ocr`: the call then goes to the provider's upstream in that
region, or nowhere
([ADR 0037](../../docs/adr/0037-the-region-chosen-per-call-and-enforced-by-the-gateway.md)).
A region is a label of 2 to 31 characters of `a-z 0-9 -`, starting with a
letter; only `eu` is defined today. Without a prefix, a call goes to the
default upstream, as before.

| Provider | Regions served                                                                                                                     |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Gemini   | Those of `VERTEX_REGION_LOCATIONS`; without it, `eu` at `VERTEX_LOCATION` when that location is in the EU (below), none otherwise. |
| OpenAI   | None yet.                                                                                                                          |
| Mistral  | None yet.                                                                                                                          |

A region the gateway does not serve for the path's provider, or an unknown
label, is refused with `400 region_not_served` before anything is sent:
the gateway never relays the call to another region. A first segment that
is not a label (`/EU/…`) is not a prefix, and a prefix before a path that
is not a route answers `404` too. A provider without credentials answers
`503 provider_not_configured`, whatever the region.

A Vertex AI location is in the EU when it is `eu` or a Google Cloud region
in an EU member state: `europe-west1`, `europe-west3`, `europe-west4`,
`europe-west8`, `europe-west9`, `europe-west10`, `europe-west12`,
`europe-north1`, `europe-north2`, `europe-central2` and
`europe-southwest1` (Google Cloud's locations pages, read on 2026-12-05).
`europe-west2` (London) and `europe-west6` (Zurich) are not; nor is a
location missing from the list. The gateway does not start when the `eu`
entry of `VERTEX_REGION_LOCATIONS` is not on it.

Each call may carry `X-Copy-Ref` and `X-Attempt-Ref`: both or neither, 16
to 64 characters of `A-Z a-z 0-9 _ -`
([ADR 0012](../../docs/adr/0012-usage-ref-format.md)). Without them, the
call is metered under the `internal` ref.

A consuming app also reports its finished copies and reads its client's
credit balance on this port
([ADR 0019](../../docs/adr/0019-consumption-reported-to-the-gateway.md));
each of these requests needs the app key and a signature by the app's own
Ed25519 key. The contract is in
[`docs/consuming-apps.md`](../../docs/consuming-apps.md).

| Gateway path               | What                                                                                                                       |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/consumptions`    | A finished copy, `Idempotency-Key: <copyRef>`: its receipt and statement line; it debits nothing.                          |
| `GET /v1/balance`          | The client's live balance, threshold, state version and its date, whether the app is blocked, the reports not debited yet. |
| `GET /v1/statement?month=` | The copies reported that month and their debits so far.                                                                    |

Before each AI call, the gateway computes the client's live balance: the
last state the admin sent for the client, less the cost of its apps' calls
ended after the last one that state debited, at its client rate, each
copy's completed calls rounded as their debit will be, a call without a
cost at its key's reserved cost
([ADR 0032](../../docs/adr/0032-the-gateway-refuses-calls-under-the-threshold-on-a-live-balance.md),
[ADR 0039](../../docs/adr/0039-every-completed-call-debited-at-the-next-ledger-sync.md)).
Strictly under the client's blocking threshold, every new call of its apps
is refused with `402 credits_exhausted`, `internal` calls included; calls
in flight finish. Without a state of the app's client, `503
balance_unknown`; an app attached to no client, `403 app_not_attached`.
Every relayed response carries the live balance in `X-Metered-Balance`,
`X-Metered-Threshold`, `X-Metered-Version` and `X-Metered-As-Of`, its body
unchanged.

Errors the gateway answers itself (`400` bad refs, a refused call or a
region not served, `401` bad key, `402` credits exhausted, `403` an
operation or model the key may not use, a model without a price, or an app
attached to no client, `404`, `408` body not received in time, `413` body
too large, `429` too many calls in flight or a safety cap reached, `500`
gateway failure, `502` provider unreachable, `503` provider not configured
or balance unknown, `504` provider timeout) are JSON: `{"error": {"type": "…", "message":
"…"}}`, with the type in the `X-Metered-Error` header and a request id in
`X-Metered-Request-Id`, also in the gateway's log line for the request.
The type sets the status, as `METERED_ERROR_STATUS` of `packages/protocol`
lists it. Provider errors, a provider's `429` included, are relayed as they
are, without these headers.

The gateway refuses with a `400`, before sending anything, a call that
would hide its usage or add a cost the price list does not hold
([ADR 0022](../../docs/adr/0022-metering-that-cannot-be-bypassed.md)): any
query except `alt=sse` on a Gemini stream, `X-Goog-FieldMask`, a body that
is not a JSON object, and on OpenAI Responses `background`, a non-standard
`service_tier`, a stored `prompt` or a hosted tool; on Gemini, grounding
and search tools; on Mistral OCR, annotations; and a body that names no
`model` (OpenAI, Mistral). It forwards only
`content-type`, `accept` and `openai-beta` (OpenAI) with the operator's
credentials, and returns only `content-type`, `cache-control`,
`retry-after`, `retry-after-ms`, `x-should-retry` and `x-request-id`, with
its own balance headers.

Each app key has limits, checked before the call is sent
([ADR 0024](../../docs/adr/0024-safety-caps-and-allowed-operations-and-models-per-app-key.md)):
the operations it may call (`openai/responses`, `openai/embeddings`,
`gemini/generateContent`, `gemini/streamGenerateContent`, `mistral/ocr`,
`mistral/embeddings`), the models it may use (`<provider>/<model>`, the
model of the path for Gemini, of the body's `model` otherwise), whether it
may use a model missing from the price list (no, by default), and two
safety caps, over the last 24 hours and the last 30 days. A call is refused
at a cap when the cost of the key's calls in the window, plus a reserved
cost for each call in flight and for this one, would pass it; a call
recorded without a cost counts at the reserved cost. See [App keys](#app-keys).

A call counts against its key's concurrency limit from the moment its key
is checked, body read included. A connection idles at most 30 seconds
until it shows a valid key; a call with a valid key is ended by
`UPSTREAM_TIMEOUT_MS` instead, its body included (`408`).

## Settings

All settings come from the environment, checked at start: see
[`.env.example`](.env.example). The gateway refuses to start on a missing
or invalid setting, naming the variable, never its value. Each secret
(`OPENAI_API_KEY`, `MISTRAL_API_KEY`, `GOOGLE_SERVICE_ACCOUNT_JSON`) may
instead be read from the file its `_FILE` variable names, such as
`OPENAI_API_KEY_FILE=/run/secrets/metered/openai-api-key`, out of the
container's environment
([ADR 0025](../../docs/adr/0025-secrets-from-files-and-rotation.md)); set
one form, not both.

| Variable                       | Default                     | What                                                                                                  |
| ------------------------------ | --------------------------- | ----------------------------------------------------------------------------------------------------- |
| `DATA_DIR`                     | required                    | The data volume; the SQLite file is `gateway.sqlite` there.                                           |
| `PRICE_LIST_PATH`              | required                    | The operator's price list (below).                                                                    |
| `PORT`                         | `8080`                      |                                                                                                       |
| `OPENAI_API_KEY`               |                             | Enables the OpenAI routes.                                                                            |
| `OPENAI_BASE_URL`              | `https://api.openai.com/v1` |                                                                                                       |
| `MISTRAL_API_KEY`              |                             | Enables the Mistral routes.                                                                           |
| `MISTRAL_BASE_URL`             | `https://api.mistral.ai`    |                                                                                                       |
| `GOOGLE_SERVICE_ACCOUNT_JSON`  |                             | A service account key, the whole JSON; enables the Gemini routes.                                     |
| `VERTEX_PROJECT`               | the key's project           |                                                                                                       |
| `VERTEX_LOCATION`              | `eu`                        | `eu`, `us`, `global` or a region.                                                                     |
| `VERTEX_API_VERSION`           | `v1beta1`                   | `v1` or `v1beta1`.                                                                                    |
| `VERTEX_REGION_LOCATIONS`      | see [Regions](#regions)     | The Vertex AI location of each region, `eu=europe-west1,us=us-central1`; `eu` in the EU.              |
| `VERTEX_BASE_URL`              | from the location           | Tests and `bun run dev` only, never in production: replaces every location's address (ADR 0037).      |
| `UPSTREAM_TIMEOUT_MS`          | `360000`                    | End to end, streaming included.                                                                       |
| `MAX_BODY_BYTES`               | `16777216`                  | Larger requests get `413`; a larger JSON response has no usage read (unknown usage).                  |
| `MAX_CONCURRENT_CALLS_PER_KEY` | `8`                         | More calls in flight on one key get `429`.                                                            |
| `MAX_BYTES_IN_FLIGHT`          | `268435456`                 | The bodies all calls in flight hold together; past it, `429` (ADR 0034).                              |
| `ADMIN_PUBLIC_KEY`             |                             | The admin's Ed25519 public key, or two, comma-separated, during a rotation; enables the internal API. |
| `INTERNAL_PORT`                | `8081`                      | The internal API's port, for the admin alone.                                                         |
| `INTERNAL_HOST`                | every address               | The internal API's address, or a host name resolved at start.                                         |

At least one provider must be configured. The service account needs the
Vertex AI User role (`aiplatform.endpoints.predict`) on the project.

## Price list

The gateway prices each call with the operator's price list
([ADR 0011](../../docs/adr/0011-own-price-list-cost-in-micro-dollars.md)),
a JSON file outside this repository. Start from
[`prices/price-list.example.json`](prices/price-list.example.json), whose
prices and model ids are fictitious:

1. List every model the consuming apps call, under its provider, with the
   id the provider reports: the `model` of the response for OpenAI and
   Mistral (add dated snapshot ids under `aliases`), the model of the path
   for Gemini.
2. Enter, by hand, the price from the provider's official pricing page, in
   USD, at most six decimals: per million tokens (`input`, `output`, and
   `cachedInput` or `cacheWrite` when they differ from `input`), or per page
   for OCR (`perUnit`). Without `cacheWrite`, the tokens written to the
   prompt cache count at the `input` price. Output prices cover reasoning
   tokens. A higher
   price for a whole call above a prompt size goes in `tiers`
   (`aboveInputTokens` and its own `perMillionTokens`); the region the
   prices hold for in `region` (`global`, `eu`…); batch prices, for
   reference only, in `batch`. models.dev may draft later versions in the
   admin, never the gateway itself
   ([ADR 0028](../../docs/adr/0028-models-dev-as-an-aid-to-the-price-list.md)).
3. Set `source` to that page's address and `checkedOn` to the day you read
   it; set `toConfirm: false` once the price is also confirmed by an
   invoice.
4. Give the file a new `version` on any price change, mount it read-only
   and restart the gateway.

The gateway keeps every list it receives in its SQLite file and prices
with the latest one: the file's at start when its version is new, or a
version the operator approved in the admin, sent through the internal API
(`POST /v1/price-list`) and active at once. Each is logged as `price list
activated` with its `origin` (`file` or `internal-api`). A version never
takes other prices: the API answers `409`, and the gateway does not start
on a file that reuses a version it holds.

A call that asks for a model missing from the list is refused (`403
model_not_priced`), unless its app key allows unpriced models; then it is
relayed and recorded with its counters, without a cost. A response whose
model is missing from the list (an alias not listed) is recorded the same
way and logged as `price missing`. A call with
unknown usage (a success without usage, or a call cut before its end) is
recorded with what was read, without a cost, and logged as
`usage unknown`.

## Monthly check against the invoices

Once a month, when the providers' invoices arrive:

1. Run `bun run usage:summary --month YYYY-MM` (in a container:
   `docker compose exec gateway bun apps/gateway/src/usage-cli.ts --month YYYY-MM`).
   It prints, per provider and model, the calls, the calls without a price,
   the calls with unknown usage, the raw counters and the cost in USD, then a total per provider and for
   the month, and the price list versions used. No ref, no app, no content.
2. Set each provider's total against its invoice for the same month (UTC).
3. A gap: check the calls without a price, the calls with unknown usage
   (billed by the provider, at a cost the gateway could not compute), the
   prices and their `source` pages, and the calls made on a direct route (not metered). Fix the price
   list under a new version; past records keep their version and counters,
   so their cost can be recomputed.

## Internal API

The admin reads usage and the price list and manages app keys through an
API the gateway serves on `INTERNAL_PORT`, only when `ADMIN_PUBLIC_KEY` is
set ([ADR 0015](../../docs/adr/0015-gateway-internal-api-for-the-admin.md)).
Every request must carry the admin's Ed25519 signature (HTTP Message
Signatures over the method, host, path, query and body digest, tagged
`metered-internal`, valid 60 seconds, each nonce once even across
restarts, made after the gateway started;
[ADR 0026](../../docs/adr/0026-signatures-bound-to-their-api-and-host.md)),
checked before the body is read, which may then hold 1 MiB at most;
anything else gets `401`.
It answers at most 600 requests a minute, all callers together (`429`
beyond). Reach that port only from a network shared with the admin; never
publish it. `INTERNAL_HOST` set to the gateway's alias on that network
binds the port to that network alone. If the internal API cannot start,
the gateway logs `internal API not started` and relays anyway.

| Path                                    | What                                                                               |
| --------------------------------------- | ---------------------------------------------------------------------------------- |
| `GET /v1/usage/months`                  | Every month with calls: calls, without price, with unknown usage, failed, cost.    |
| `GET /v1/usage/month?month=`            | The month per app, provider and model.                                             |
| `GET /v1/usage/days?month=`             | The month per UTC day, every app together: counters and cost only.                 |
| `GET /v1/usage/copies?month=&ref=`      | Copies, newest first, by month or by part of their ref.                            |
| `GET /v1/usage/summary?month=`          | The text of `usage:summary`.                                                       |
| `GET /v1/usage/ended-calls?after=`      | The calls ended after a usage record, per app and copy ref: what the admin debits. |
| `GET /v1/app-keys`                      | The keys, never the keys themselves.                                               |
| `POST /v1/app-keys`                     | `{ "app": "…" }`: a new key, returned once.                                        |
| `POST /v1/app-keys/{id}/revoke`         | Revokes a key.                                                                     |
| `GET /v1/app-keys/{id}/limits`          | The key's limits (safety caps, reserved cost, operations, models).                 |
| `PUT /v1/app-keys/{id}/limits`          | Replaces the key's limits, every field given.                                      |
| `GET /v1/price-list`                    | The price list in force.                                                           |
| `GET /v1/consumption-reports?after=`    | The consumption reports after an id, 500 at most a page.                           |
| `POST /v1/consumption-reports/debits`   | What the admin debited so far per report's copy.                                   |
| `GET /v1/app-signing-keys`              | The apps' public signing keys.                                                     |
| `POST /v1/app-signing-keys`             | `{ "app": "…", "publicKey": "…" }`: registers a public key.                        |
| `POST /v1/app-signing-keys/{id}/revoke` | Revokes a signing key.                                                             |
| `GET /v1/client-live-balances`          | Each client's live balance, threshold and blocked state, numbers only.             |
| `GET /v1/alerts`                        | The alerts counted since the gateway started, for the operator's mails (ADR 0040). |

The schemas of the answers are in `packages/protocol` (`internal-api.ts`).

## App keys

The admin creates and revokes them (a client's « Apps » tab, or « Apps »).
Without the admin, run the command next to the gateway, on the same
`DATA_DIR`
([ADR 0014](../../docs/adr/0014-app-keys-before-the-admin.md)):

```sh
bun run key:add sample-app-preprod   # shows the key once
bun run key:list
bun run key:revoke 3
bun run key:limits 3                 # shows the key's limits
bun run key:limits 3 --cap-per-day 15 --cap-per-30-days 150 \
  --reserved-cost 0.5 --operations openai/responses,mistral/ocr \
  --models openai/example-model,mistral/example-ocr-model
```

In a container: `docker compose exec gateway bun apps/gateway/src/key-cli.ts add sample-app-preprod`.

`key:limits` changes only the options it is given: `--cap-per-day`,
`--cap-per-30-days` and `--reserved-cost` in USD (at most six decimals,
stored as integer micro-dollars), `--operations` and `--models` as
comma-separated lists or `all`, `--unpriced-models allowed` or `refused`.
A key never given limits has the defaults: 20 USD over 24 hours, 200 USD
over 30 days, 1 USD reserved per call, every operation, every priced
model. The app name `admin` is reserved.

Each key added or revoked, by the command or the internal API, is logged
as `app key added` or `app key revoked`: key id, app and `origin` (`cli`
or `internal-api`), never the key; each change of limits as `app key
limits set`, with the limits. A call refused at a cap is logged as
`safety cap reached` (app, key id, window `24h` or `30d`). The command
writes its lines to the container's log as well as to stderr.

## Running

```sh
DATA_DIR=./data PRICE_LIST_PATH=./price-list.json OPENAI_API_KEY=… bun run start
```

The container image (`apps/gateway/Dockerfile`) runs as a non-root user
with a read-only root file system; `/data` is its only writable path. The
published images are `ghcr.io/<owner>/metered-gateway`, for `linux/amd64`
and `linux/arm64`, signed with cosign. The deployment compose is
[`deploy/compose.yaml`](../../deploy/compose.yaml), with the steps in
[`docs/runbook.md`](../../docs/runbook.md); a compose that builds the image
from source is in
[`deploy/compose.example.yaml`](../../deploy/compose.example.yaml). In
both, the gateway sits on a network shared with the consuming apps, with no
published port.

Logs are JSON lines on stdout: one `call` line per relayed call (the fields
of its usage record, and the `region` it asked for, null without one),
`call refused` lines (status and reason; the provider and region of a
`region_not_served`), and
`price missing`, `usage unknown`, `provider unreachable`,
`provider stream cut`, `usage record not written`, `request failed` (an
unexpected error, by its kind only), `app key added`, `app key revoked`,
`consumption reported` (app, refs, cost), `consumption request refused`
(with its status, such as `422` for an attempt without calls),
`internal request refused` and `internal API not started` lines. They
never hold a body, a prompt, an output or a key.

## If the gateway is down

The fallback lives in the consuming apps (ADR 0008): set the provider
family's route back to the provider (`OPENAI_ROUTE`, `GEMINI_ROUTE`,
`MISTRAL_ROUTE` on the calling side), with the direct keys the app keeps in
reserve. Calls made on a direct route are not metered by the gateway: the
app's own cost measure is the only one for them.

## Tests

`bun run check` from the repository root. The tests run the gateway in
front of a fake provider server on `127.0.0.1` that replays synthetic,
hand-written responses (`test/fixtures/`); none reaches a provider or needs
a real key.
