# metered

A thin, metered AI gateway. Work in progress.

The **gateway** sits between consuming apps and the AI providers (OpenAI,
Gemini on Vertex AI, Mistral). It authenticates each app by its key, relays
every call to the provider **unchanged** (streaming included), and records
the real cost of each call against the opaque copy and attempt refs the app
sends. It keeps no content: no prompts, no documents, no outputs.

The **admin** is the operator's interface, on a private network, signed in
with passkeys: usage and cost per month, app, model and copy ref, app keys,
the price list in force, and a hash-chained audit log. Clients, the credit
ledger, statements and reminders come later.

## Status

Phase 1: the gateway relays OpenAI Responses and embeddings, Gemini
`generateContent` (mapped to Vertex AI) and Mistral OCR and embeddings, and
meters each call. See [`apps/gateway/README.md`](apps/gateway/README.md) to
run it, and [`docs/runbook.md`](docs/runbook.md) to deploy, back up and
upgrade it. Not yet in the gateway: routes allowed per key and the safety
cap (ADR 0006, ADR 0014).

Phase 2 has started with the admin's first slice: passkey sign-in, usage,
app keys, the price list (read-only) and the audit log, reading the gateway
through its signed internal API. See
[`apps/admin/README.md`](apps/admin/README.md).

## Layout

| Path                   | What                                                     | Licence           |
| ---------------------- | -------------------------------------------------------- | ----------------- |
| `apps/gateway`         | The gateway service                                      | AGPL-3.0-or-later |
| `apps/admin`           | The admin service                                        | AGPL-3.0-or-later |
| `deploy/`              | Compose files, backup and restore scripts                | AGPL-3.0-or-later |
| `packages/protocol`    | Shared contracts between the services and consuming apps | Apache-2.0        |
| `docs/adr/`            | Architecture decision records                            | AGPL-3.0-or-later |
| `docs/threat-model.md` | Threat model                                             | AGPL-3.0-or-later |
| `docs/runbook.md`      | Deployment, backups, upgrades                            | AGPL-3.0-or-later |

Vocabulary: [`GLOSSARY.md`](GLOSSARY.md). Decisions: [`docs/adr/`](docs/adr/).

## Development

```sh
bun install --frozen-lockfile
bun run check
bun run dev      # gateway, fake providers and admin, with fictitious data
```

`bun run dev` starts, on this machine only, a fake OpenAI and Mistral, a
gateway in front of them (port 4310, its internal API on 4312) and the admin
(<http://localhost:4311>), with three months of fictitious usage
(`bun run dev:seed`). On the first run it prints a setup token: open the
admin, paste it and enrol a passkey (Touch ID, a password manager, or a
security key). Its data stays in `.dev/`; delete the folder to start over.

See [`CONTRIBUTING.md`](CONTRIBUTING.md).

## Licences

This repository holds two licences
([ADR 0010](docs/adr/0010-agpl-services-apache-protocol.md)):

- **`packages/protocol`** is licensed under the
  [Apache License 2.0](packages/protocol/LICENSE), so any app, open or
  proprietary, can embed the contracts and the client code.
- **Everything else**, including the services under `apps/`, is licensed
  under the [GNU Affero General Public License v3.0 or later](LICENSE). If you
  run a modified version as a network service, you must offer its source to
  its users.

Copyright © 2026 Lucas Bossard and contributors.

## Security

Report vulnerabilities privately: see [`SECURITY.md`](SECURITY.md).

## Open questions

Decisions not taken yet. Questions specific to one decision are in its ADR.

- **Currency** of client statements, and the **rounding of credits**: the
  gateway records costs in USD micro-dollars; conversion belongs to the
  admin ([ADR 0004](docs/adr/0004-metering-by-opaque-refs-at-real-cost.md)).
- **Safety cap** unit and window, and **routes per key**, not enforced in
  phase 1 ([ADR 0006](docs/adr/0006-fixed-app-key-on-the-internal-network.md),
  [ADR 0014](docs/adr/0014-app-keys-before-the-admin.md)).
- **Retention**: how long the gateway keeps usage records
  ([ADR 0007](docs/adr/0007-sqlite-usage-store.md)).
- **Admin sign-in**: an inactivity timeout, passkey checks bound to the
  operation, recovery from the console, the private network's identity
  header ([ADR 0016](docs/adr/0016-admin-sign-in-with-passkeys.md)).
- **Anchoring the audit log's head** off the server
  ([ADR 0017](docs/adr/0017-hash-chained-audit-log.md)).
- **Package names.** The workspace packages are named `@metered/*` and
  private; the published name of the protocol package is not chosen.
- **Documentation language.** Docs are in English for now; a French version
  is not decided.
- **Vulnerability response time.** `SECURITY.md` commits to no delay yet.

Settled in phase 1: the price list, now our own
([ADR 0011](docs/adr/0011-own-price-list-cost-in-micro-dollars.md)); the
ref format and calls without refs
([ADR 0012](docs/adr/0012-usage-ref-format.md)); the Gemini route to Vertex
AI and embeddings
([ADR 0013](docs/adr/0013-gemini-api-shape-to-vertex-ai.md)); app keys
before the admin ([ADR 0014](docs/adr/0014-app-keys-before-the-admin.md)).

Settled in phase 2: the admin reads usage and manages app keys through the
gateway's signed internal API
([ADR 0015](docs/adr/0015-gateway-internal-api-for-the-admin.md)); it signs
in with passkeys, without an auth framework
([ADR 0016](docs/adr/0016-admin-sign-in-with-passkeys.md)); its audit log
is hash-chained ([ADR 0017](docs/adr/0017-hash-chained-audit-log.md)).
