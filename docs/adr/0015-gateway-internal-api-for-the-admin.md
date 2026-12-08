---

## status: accepted

# The admin reads and changes the gateway through a signed internal API

The admin needs the gateway's usage records (totals per month, app,
provider and model; costs per copy ref), the monthly summary of
`usage:summary`, the price list the gateway prices calls with, and the app
keys, which it creates and revokes. The gateway owns its SQLite file
(ADR 0007) and its code is never imported by the admin (ADR 0001). So the
gateway serves a small **internal API** on a port of its own
(`INTERNAL_PORT`, default 8081), and the admin calls it; the admin keeps its
own SQLite file for what is its own (passkeys, sessions, the audit log).

- **Off by default.** The internal API listens only when the gateway is
  given the admin's public key (`ADMIN_PUBLIC_KEY`). The relay port never
  serves it.
- **Signed requests, Ed25519.** The admin holds a private key
  (`ADMIN_SIGNING_KEY`, from `bun run admin:signing-key`); the gateway only
  its public half. Each request carries an HTTP Message Signature
  ([RFC 9421](https://www.rfc-editor.org/rfc/rfc9421)) over its method,
  path, query and content digest
  ([RFC 9530](https://www.rfc-editor.org/rfc/rfc9530)), valid 60 seconds,
  with a random nonce the gateway refuses twice. The gateway accepts one
  fixed set of components and parameters, nothing else, so its verifier
  stays a few lines of standard `node:crypto` calls. The signer and the
  verifier live in `packages/protocol`, next to the schemas of every answer.
- **Network.** The internal port is reachable only on a network the gateway
  shares with the admin, never published: the gateway binds it to its own
  alias on that network (`INTERNAL_HOST`). The signature is the control; the
  network is a second one. A fixed window of 600 requests a minute bounds a
  flood, and the relay starts even when the internal API cannot.
- **Same logic, not a copy.** The API answers from the gateway's own store
  queries and reuses `usage-summary` (the export is the text of
  `usage:summary`) and the app key store. App names follow one schema,
  shared by the command and the API.
- **No content.** Answers hold counters, refs, apps, models, costs and
  price list entries, as usage records do (ADR 0005). A new key leaves the
  gateway once, in the answer that creates it.

This link meets ASVS 13.2.1 (no unchanging shared secret between the two
services): what the gateway holds cannot sign, and a captured request
cannot be replayed.

## Considered options

- **A shared bearer secret.** Simplest, but an unchanging credential that
  both services hold: a leak on either side lets anyone on the network read
  usage and add keys, the gap ADR 0006 had to accept for the apps' SDKs.
- **Mutual TLS.** Strong, but a private CA, certificates and their renewal
  for two containers on one host.
- **The admin reads the SQLite file.** A read-only mount is cheap for usage,
  but keys are written by the gateway, so the admin would still need the
  gateway's schema and code, and two processes would depend on one file's
  layout across releases.
- **An export the admin imports.** No live view, and keys still need a
  write path.

## Consequences

- The admin is down or wrong: the gateway relays as before (ADR 0001). The
  gateway is down: the admin shows that it cannot read it.
- Rotating the admin's key pair means setting both variables and restarting
  both services; there is one key id, `admin`. Since ADR 0025, the gateway
  accepts two admin public keys during the switch.
- Since ADR 0026, the signature also covers the host and port and carries
  the tag `metered-internal`, `admin` is never an app's name, and the
  gateway keeps accepted nonces in its SQLite file across restarts.
- Settles ADR 0007's open question on how the admin reads usage. Retention
  of usage records stays open.
- Since ADR 0019, the admin also reads the consumption reports, sends back
  their debits and the apps' balances, and registers the apps' signing
  keys through this API.
- Since ADR 0028, the admin also activates the price list versions the
  operator approves through this API; the gateway keeps them.
- Since ADR 0040, the admin also reads through this API the alerts the
  gateway counted since it started, and mails the operator about them.
