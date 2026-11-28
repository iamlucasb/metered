---

## status: accepted

# Signatures bound to their API and host, and never replayed after a restart

Two APIs check the same kind of signed request (`signed-request.ts`): the
gateway's internal API, signed by the admin under the key id `admin`
(ADR 0015), and the consumption API, signed by each consuming app under
its name (ADR 0019). Nothing in a signature named the API or the host it
was made for, an app could be named `admin`, and the nonces of accepted
signatures lived in memory: a restart forgot them. Signatures made before
the verifier started were already refused, but one made in the very second
of a restart could pass twice.

## Decision

- **The signature covers `@authority`** (the host and port of the request,
  RFC 9421) besides the method, path, query and content digest: a request
  signed for one host is refused by another.
- **The signature carries a `tag`** (RFC 9421): `metered-internal` for the
  internal API, `metered-consumption` for the consumption API. Each
  verifier accepts its own tag only, and the tag must match the key id:
  `admin` signs for the internal API, an app for the consumption API.
- **`admin` is reserved.** No app key, signing key or balance may be made
  for an app named `admin`, and the apps' verifier never looks that key id
  up.
- **Nonces in the store.** The gateway keeps the nonce of each accepted
  signature in its SQLite file until the signature expires, for both APIs.
  A request is accepted once, across restarts. Signatures made before the
  verifier started are still refused.

## Considered options

- **A key id per API only.** It already differs, but a tag names the API in
  what is signed, so a signature cannot move between APIs even if a key
  pair were reused for both.
- **Nonces in memory, a pause at start.** Refusing signatures of the first
  second after a start would close the gap too, but fails the admin's or an
  app's first request after each restart.

## Consequences

- The signature format changes: the admin, the gateway and each consuming
  app must run a version of `packages/protocol` with this change. Deploy
  the gateway and the admin together, and update the consuming apps'
  signer before they report to the new gateway.
- A proxy that changes the `Host` header between a signer and the gateway
  breaks the signature; none stands between them (ADR 0006, ADR 0015).
- One write to the SQLite file per signed request: they are few.
