---

## status: accepted, amended by ADR 0037

# Gemini API shape in, Vertex AI out

The client library of the consuming apps speaks the **Gemini API** shape to
the gateway (`{gateway}/genai/v1beta/models/{model}:generateContent`, the
app key in `x-goog-api-key`, no Google credential on the app side), while
the operator's Gemini traffic must run on **Vertex AI**, in a configured
location (the `eu` multi-region by default). The gateway maps the path and
swaps the credentials; it does not touch the body or the response. Since
ADR 0037, a region prefix picks the location from
`VERTEX_REGION_LOCATIONS`; `VERTEX_LOCATION` stays the location of a call
without one.

- **Path.** `/genai/{v1|v1beta}/models/{model}:{method}`, `method` being
  `generateContent` or `streamGenerateContent`, goes to
  `{base}/{VERTEX_API_VERSION}/projects/{project}/locations/{location}/publishers/google/models/{model}:{method}`.
  The query is kept (`alt=sse` for a streamed call) except a `key`. The
  model must match `[A-Za-z0-9][A-Za-z0-9._-]*`, so it cannot change the
  address.
- **Address.** `eu` and `us` go to `aiplatform.{location}.rep.googleapis.com`,
  `global` to `aiplatform.googleapis.com`, a region to
  `{region}-aiplatform.googleapis.com`.
- **API version.** `v1beta1` by default, configurable with
  `VERTEX_API_VERSION` (`v1` or `v1beta1`): it is what the `@google/genai`
  SDK uses on Vertex AI, so the gateway sends what the app's direct Vertex
  route sends today (per-part media resolution and thinking level included).
- **Credentials.** A service account key (`GOOGLE_SERVICE_ACCOUNT_JSON`) is
  traded for an OAuth access token (signed JWT, RFC 7523, scope
  `cloud-platform`) at the key's `token_uri`, kept until five minutes before
  it expires; no Google library is added.
- **Usage.** Read from `usageMetadata`: input is `promptTokenCount` plus
  `toolUsePromptTokenCount`, cached input is `cachedContentTokenCount`,
  output is `candidatesTokenCount` plus `thoughtsTokenCount`. A stream
  repeats the totals in each chunk; the last one counts.
- **Other routes.** OpenAI (`/openai/responses`, `/openai/embeddings`) and
  Mistral (`/v1/ocr`, `/v1/embeddings`) only swap the base URL and the key.
  Embeddings go through the gateway like the rest: everything the routes
  cover is metered.

## Checked against Google's documentation

Vertex AI's `generateContent` request and `GenerateContentResponse` use the
same JSON schema as the Gemini API for what the client library sends
(`contents`, `parts`, `inlineData`, `generationConfig`, `thinkingConfig`)
and reads (`candidates`, `usageMetadata`). Differences, none of which the
client library uses today:

- Vertex AI adds request fields (`labels`, `modelArmorConfig`) and response
  fields (`createTime`, `usageMetadata.trafficType`); the Gemini SDK ignores
  the extra response fields.
- Resource names differ: `cachedContent` is
  `projects/…/locations/…/cachedContents/…` on Vertex AI, and `fileData`
  URIs point to Cloud Storage, not to the Gemini Files API. A request using
  either, written for the Gemini API, fails on Vertex AI.
- Other Gemini API methods (`countTokens`, `embedContent`, files, caches)
  are not routed.

## Considered options

- **Gemini API with an API key upstream.** No mapping at all, but no choice
  of region: the traffic must stay in the configured Vertex AI location.
- **Vertex AI shape on the app side.** The app would need a project and a
  location, and the client library already speaks the Gemini API shape to
  the gateway.
