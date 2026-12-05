---

## status: accepted

# The region chosen per call by the app, enforced by the gateway

The gateway sent every Gemini call to one Vertex AI location,
`VERTEX_LOCATION` (ADR 0013). A consuming app could not ask for a region:
it could only declare, in its own settings, where it believed the gateway
sent its data, for every family at once, and nothing checked it. An app
must be able to require the EU for some calls and get a refusal rather
than a silent relay elsewhere, and later send other calls of the same
family to another region (a model offered only in `us` or `global`)
without a change of protocol. Only the gateway knows its upstreams, so the
app chooses the region per call and the gateway enforces it.

This amends ADR 0013 (one location for every Gemini call) and the route
layout of ADR 0003 (an optional prefix before each route). The bodies are
still relayed unchanged.

## Decision

- **A region prefix on the path.** Every relayed path may start with
  `/<region>/`, a label of 2 to 31 characters of `a-z 0-9 -` starting
  with a letter (`regionSchema`, in the protocol's `region.ts`):
  `/eu/genai/v1beta/models/{model}:generateContent`,
  `/eu/openai/responses`, `/eu/v1/ocr`. Only `eu` is defined today. A
  first segment that is not a label (`/EU/…`, `/e/…`, `/1x/…`) is not a
  prefix: the path is not a route, `404 unknown_route`. The prefix fits
  every provider SDK, which takes a base URL: the app points the SDK at
  `{gateway}/eu/openai` instead of `{gateway}/openai`.
- **No prefix: the default upstream**, exactly as before. Existing apps do
  not change.
- **Served or refused, never moved.** A region the gateway does not serve
  for the path's provider, or an unknown label, is refused before any
  upstream call (no token asked, no usage record) with
  `400 region_not_served`, a metered error (`X-Metered-Error`), logged as
  `call refused` like the other refusals before an upstream call. The
  gateway never falls back to another region or to the default upstream.
  `400`, because retrying the same call cannot change the answer: only the
  operator's configuration can. The checks run in the order of the other
  refusals: the app key, then the route (`404 unknown_route` for a prefix
  before a path that is not a route), then the refs, then the provider's
  credentials, then the region. A provider without credentials answers
  `503 provider_not_configured` whatever the region: nothing leaves the
  gateway either way, and the operator's missing configuration is the
  first thing to fix.
- **A table "region → upstream" per provider.**
  - **Gemini:** `VERTEX_REGION_LOCATIONS`, comma-separated
    `region=location` entries such as `eu=europe-west1,us=us-central1`,
    each region once. Set, it is the whole table. Absent, the table is
    derived: `eu` at `VERTEX_LOCATION` when that location is in the EU,
    nothing otherwise, so an existing deployment in the EU serves `/eu/`
    without a new setting. Each location gets its own Vertex AI address
    (ADR 0013).
  - **`VERTEX_BASE_URL` bypasses the location.** When set, it replaces the
    address of every location, the location staying in the path only, so
    the gateway can no longer tell where a call runs. It exists for the
    fake providers of the tests and `bun run dev`; it must not be set in
    production.
  - **OpenAI and Mistral:** no regional upstream yet, so no table: `/eu/…`
    on their paths is refused. Their regional upstream is a base URL:
    adding one is a gateway setting of the same shape
    (`OPENAI_REGION_BASE_URLS`, `MISTRAL_REGION_BASE_URLS`, region to base
    URL), not a change of protocol. Its `eu` check, a list of hosts known to
    be in the EU, is decided with it.
- **The EU, by an allowlist.** A Vertex AI location is in the EU when it
  is the `eu` multi-region or a Google Cloud region in an EU member state:
  `europe-west1` (Belgium), `europe-west3` (Frankfurt), `europe-west4`
  (Netherlands), `europe-west8` (Milan), `europe-west9` (Paris),
  `europe-west10` (Berlin), `europe-west12` (Turin), `europe-north1`
  (Finland), `europe-north2` (Stockholm), `europe-central2` (Warsaw),
  `europe-southwest1` (Madrid). Source: Google Cloud's Vertex AI locations
  page (`cloud.google.com/vertex-ai/docs/general/locations`) and its
  regions and zones page (`cloud.google.com/compute/docs/regions-zones`),
  read on 2026-12-05. A `europe-*` prefix is not enough: `europe-west2` is
  London and `europe-west6` Zurich, outside the EU. A location missing
  from the list, a new one included, is not in the EU until it is checked
  and added to the list.
- **The gateway refuses to start** when the table's `eu` entry is not on
  that list.
- **Logs.** The `call` line carries the call's `region` (null without a
  prefix), and a `region_not_served` refusal its `provider` and `region`:
  a label checked against the label syntax, never content (ADR 0005).
- **What a region is not.** The price list's `region` field (ADR 0028)
  states where its prices hold, a provider's location
  (`providerLocationSchema`, which also checks `VERTEX_LOCATION`); the
  gateway still prices by model, whatever the region of the call.

## Considered options

- **The region as a header.** Provider SDKs set headers per client, not per
  call, and a header is easy to drop on the way; a refusal keyed on it
  would depend on a proxy keeping it.
- **One region per app key.** It cannot mix regions within an app, the
  second need above, and it moves a data-residency choice from the app's
  code to the operator's console.
- **Fall back to the default upstream** when a region is not served: the
  very silent relay elsewhere the app must be able to refuse.

## Open questions

- **The region in the usage record.** A call's record holds no region
  today; the `call` log line does. Recording it would let the admin show
  where each copy's calls ran, and price a model per region when the
  provider's prices differ (the price list prices by model only); it adds a
  column to the usage records and to the internal API.
