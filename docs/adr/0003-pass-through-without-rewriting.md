---

## status: accepted, amended by ADR 0037

# Pass-through without rewriting

The gateway relays each request to its provider and each response back to
the consuming app **without rewriting their bodies**, streamed responses
included. It only swaps the app key for the provider credentials and reads
the usage the provider reports. A gateway that normalises responses breaks
the provider SDKs on the calling side: the previous gateway did exactly that
to Mistral OCR (ADR 0002).

Rules that follow:

- The consuming app keeps its provider SDKs; the gateway is just another
  base URL for them. Every option the app sends (reasoning, structured
  output, `store: false`, media resolution, thinking level) reaches the
  provider as sent.
- Streaming responses are relayed chunk by chunk; the usage is read from the
  stream as it passes, never by buffering the whole response.
- Calls can last several minutes: the gateway's timeouts are 6 minutes, end
  to end.
- No cache, no retries, no fallback to another model or provider. Retries
  belong to the consuming app.

## Settled in phase 1

- **Route layout**: `/openai/responses`, `/openai/embeddings`,
  `/genai/v1beta/models/{model}:generateContent` (and
  `:streamGenerateContent`), `/v1/ocr`, `/v1/embeddings`. The Gemini path is
  mapped to Vertex AI without touching the body (ADR 0013). Since ADR
  0037, each route may be preceded by a `/<region>/` prefix.
- **Embeddings** (OpenAI and Mistral) go through the gateway and are
  metered.
- **Usage from a stream** is read from the events as they pass (the
  `response.completed` event of OpenAI, the last chunk of Gemini), and the
  bytes go to the app unchanged and unbuffered.
- **Headers.** Forwarded and returned by allow-list (ADR 0022): the app
  key, the refs, cookies, hop-by-hop headers and anything not on the list
  stay at the gateway. Since the gateway receives the response
  decompressed, it drops `content-encoding` and `content-length`; the body
  bytes are the provider's.
- **Refusals.** A call whose query, headers or body options would hide the
  usage or add an unpriced cost is refused with a `400`, never rewritten
  (ADR 0022).
- **Ends.** A call is cut after `UPSTREAM_TIMEOUT_MS` (6 minutes) end to end
  (`504` before the response starts, a cut connection after). An app that
  goes away cancels the provider call.
