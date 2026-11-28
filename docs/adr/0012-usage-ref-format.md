---

## status: accepted

# The usage ref format, and calls without refs

A consuming app tags each call with a copy ref and an attempt ref
(`X-Copy-Ref`, `X-Attempt-Ref`, ADR 0004). Their format is part of the
contract with every app, so it is set in `packages/protocol`
(`usageRefSchema`, `readUsageRefs`) and checked by the gateway before
anything is forwarded.

- **Format.** 16 to 64 characters of `A-Z a-z 0-9 _ -`: room for a UUID or
  a base64url random token, none for a name, an email, a file name or a
  path. Refs are opaque and random; the app keeps the readable label.
- **Malformed: refused.** A ref outside the format, or one ref without the
  other, gets a `400` JSON error that names the header, never its value,
  and nothing is forwarded. Refusing early stops a drift of the contract
  (a learner name "for the detail") at the first call.
- **Both missing: the internal ref.** A call with neither header is relayed
  and metered under the reserved ref `internal`, for calls tied to no copy
  (preparing reference material, for example). `internal` is shorter than
  16 characters, so no app can send it as a ref.
- **Not sent upstream.** The gateway strips both headers before calling the
  provider: refs are pseudonymous data and the provider has no use for them.

## Considered options

- **Record malformed refs unattributed.** Keeps every call flowing, but lets
  a wrong value (or personal data) reach the usage store silently.
- **Refuse calls without refs.** Forces every caller to invent a ref for
  work that is not tied to a copy.
