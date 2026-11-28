---

## status: accepted

# No content kept

The calls that cross the gateway carry the end users' work: prompts, page
images, documents and model outputs. The gateway keeps **none** of it, in
any form: not in the usage store, not in logs, not in error messages, not in
crash reports, not in test fixtures taken from real traffic. Without this, a
relay for cost metering would become a store of personal data.

A usage record holds only: the time, the app and the id of its key, the copy
and attempt refs, the provider, the operation (such as `responses` or
`ocr`), the model, the HTTP status, how the call ended (completed, aborted,
timed out, provider error), its duration, the token and unit counters, the
cost and the price list version.

Rules that follow:

- Request and response bodies are streamed through, read only for usage
  counters, and never written anywhere. A test sends marked prompts and
  outputs through the gateway and checks that neither the logs nor the
  SQLite file holds them, nor any key.
- Logs carry the same fields as a usage record, never a header value other
  than the refs, never a key.
- Provider error bodies are relayed to the app unchanged but not logged.
- Test fixtures are synthetic recordings, never captured from production.
- Copy and attempt refs are pseudonymous data: an operator who runs the
  gateway for a client is a processing component in that client's records of
  processing, and says so.
