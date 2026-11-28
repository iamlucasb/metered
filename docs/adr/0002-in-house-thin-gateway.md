---

## status: accepted

# An in-house thin gateway, not LiteLLM, Portkey or Bifrost

The gateway must check an app key, relay the call unchanged to OpenAI,
Gemini on Vertex AI (EU region) or Mistral, read the usage in the response,
compute its cost with the same price list as the consuming app, and record
one usage record per call, tagged with the copy and attempt refs. Nothing
else: no cache, no smart routing, no fallback from one model to another. No
existing gateway covers the per-copy, per-attempt cost, so we write a small
one in TypeScript on Bun and keep it small.

## Considered options

- **LiteLLM proxy.** Two compromised releases in 2026
  ([BerriAI/litellm#24512](https://github.com/BerriAI/litellm/issues/24512),
  [BerriAI/litellm#47826](https://github.com/BerriAI/litellm/issues/47826)),
  Postgres required, around 4 GB of memory recommended per process, key
  rotation behind the paid tier, and no per-copy cost tagging. We would still
  write the bridge from its spend tables to our refs.
- **Portkey gateway (open-source edition).** No app keys, no budgets and no
  Mistral OCR in the free version; no release since January 2026. We would
  write all the metering anyway.
- **Bifrost** (used before this project). It rewrote provider responses:
  Mistral's `/v1/ocr` response no longer parsed in the Mistral SDK. Retired;
  this gateway replaces it.

## Consequences

- We own the relay, the key checks, the metering and the long timeouts, and
  their tests.
- The recorded acceptance calls of the previous gateway trial (OpenAI
  Responses, Gemini `generateContent`, Mistral OCR) are the acceptance suite:
  all three must pass through unchanged, Mistral OCR included.
