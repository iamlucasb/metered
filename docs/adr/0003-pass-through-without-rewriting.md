---

## status: accepted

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

## Open questions

- **Route layout.** The consuming side already defines the gateway paths:
  `/openai/…` (OpenAI Responses), `/genai/…` (Gemini `generateContent`) and
  `/v1/ocr` (Mistral OCR). The Gemini path follows the Gemini API shape while
  the upstream is Vertex AI in the EU region: how the gateway maps the path
  and model to the Vertex address, while still not touching the body, is to
  be settled in phase 1.
- **Embeddings.** The consuming side also knows embeddings routes (OpenAI,
  Mistral). Whether the gateway relays them in phase 1 is not decided.
