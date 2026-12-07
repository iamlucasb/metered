# metered

A thin, metered AI gateway. Work in progress.

The **gateway** sits between consuming apps and the AI providers (OpenAI,
Gemini on Vertex AI, Mistral). It authenticates each app by its key, relays
every call to the provider **unchanged** (streaming included), and records
the real cost of each call against the opaque copy and attempt refs the app
sends. It keeps no content: no prompts, no documents, no outputs.

The **admin** is the operator's interface, on a private network, signed in
with passkeys: usage and cost per month, app, model and copy ref, app keys,
the price list in force, the clients and their credit ledger (invoice
references, debits of every completed call, refunds, adjustments,
statements, margin),
reminders by mail, and a hash-chained audit log. Invoices themselves are
issued in the operator's e-invoicing platform, never by metered.

## Status

Phase 1: the gateway relays OpenAI Responses and embeddings, Gemini
`generateContent` (mapped to Vertex AI) and Mistral OCR and embeddings, and
meters each call. See [`apps/gateway/README.md`](apps/gateway/README.md) to
run it, and [`docs/runbook.md`](docs/runbook.md) to deploy, back up and
upgrade it. Each app key carries safety caps and the operations and
models it may use (ADR 0024).

Phase 2: the admin signs in with passkeys and shows usage, app keys, the
price list and the audit log, reading the gateway through its signed
internal API. The operator's price list stays the reference: the admin
drafts new versions from [models.dev](https://models.dev) at a pinned
commit, the operator's own prices win, only the operator's approval
activates a version, and a daily check alerts on a drift
([ADR 0028](docs/adr/0028-models-dev-as-an-aid-to-the-price-list.md)). It holds the clients and their credit ledger: a
consuming app tags each call with its copy and reports each finished copy
to the gateway; at each sync, the admin debits every completed call ended
since the last one at the client's price, `internal` calls included, and
sends the client's state back
([ADR 0039](docs/adr/0039-every-completed-call-debited-at-the-next-ledger-sync.md));
the gateway refuses the client's calls once its live balance is under its
threshold
([ADR 0032](docs/adr/0032-the-gateway-refuses-calls-under-the-threshold-on-a-live-balance.md)).
See [`apps/admin/README.md`](apps/admin/README.md), and
[`docs/consuming-apps.md`](docs/consuming-apps.md) for what a consuming app
implements.

## Layout

| Path                     | What                                                     | Licence           |
| ------------------------ | -------------------------------------------------------- | ----------------- |
| `apps/gateway`           | The gateway service                                      | AGPL-3.0-or-later |
| `apps/admin`             | The admin service                                        | AGPL-3.0-or-later |
| `deploy/`                | Compose files, backup and restore scripts                | AGPL-3.0-or-later |
| `packages/protocol`      | Shared contracts between the services and consuming apps | Apache-2.0        |
| `docs/adr/`              | Architecture decision records                            | AGPL-3.0-or-later |
| `docs/threat-model.md`   | Threat model                                             | AGPL-3.0-or-later |
| `docs/runbook.md`        | Deployment, backups, upgrades                            | AGPL-3.0-or-later |
| `docs/consuming-apps.md` | What a consuming app implements                          | AGPL-3.0-or-later |

Vocabulary: [`GLOSSARY.md`](GLOSSARY.md). Decisions: [`docs/adr/`](docs/adr/).
Changes per version: [`CHANGELOG.md`](CHANGELOG.md).

## Development

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check
bun run dev      # gateway, fake providers and admin, with fictitious data
bun run test:stack  # the images, deployed and walked through end to end
```

`bun run dev` starts, on this machine only, a fake OpenAI and Mistral, a
gateway in front of them (port 4310, its internal API on 4312) and the admin
(<http://localhost:4311>), with three months of fictitious usage, copies
reported and two fictitious clients (`bun run dev:seed`), and a fake SMTP
server that prints each reminder's subject. On the first run it prints a
setup token: open the admin, paste it and enrol a passkey (Touch ID, a
password manager, or a security key). `bun run dev:report` then plays a
consuming app: a copy, its report, the balance. Data stays in `.dev/`;
delete the folder to start over.

`bun run test:stack` builds both images from the checkout and runs them
with [`deploy/compose.yaml`](deploy/compose.yaml), as in production, next to
fake providers, a local models.dev, ECB rates file and SMTP server, and a
consuming app ([`deploy/test/`](deploy/test/)). It walks the operator's and the app's
journey (a passkey in headless Chrome, calls, reports and debits, the price
list, backups and restores), checks the containers' hardening, and removes
everything it made. It needs Docker and Chrome or Chromium (`CHROME_PATH`);
no key, no provider is reached.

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

- **An expensive copy alert**: a mail when a copy costs more than expected
  is not built.
- **A mail when a cap is reached**: the admin shows each key's limits and
  spend, sets them, and lists a key at its cap under « À traiter », but
  sends no mail
  ([ADR 0024](docs/adr/0024-safety-caps-and-allowed-operations-and-models-per-app-key.md)).
- **Provider-side storage**: whether the gateway refuses OpenAI Responses
  calls that do not set `store: false`
  ([ADR 0005](docs/adr/0005-no-content-kept.md)).
- **Retention**: how long the gateway keeps usage records
  ([ADR 0007](docs/adr/0007-sqlite-usage-store.md)).
- **Monthly backups beyond 12 months**, against the operator's accounting
  duties
  ([ADR 0038](docs/adr/0038-hourly-backups-kept-by-tiers-with-an-off-host-copy.md)).
- **The region in the usage records**: the `call` log line holds the
  region a call asked for, its usage record does not
  ([ADR 0037](docs/adr/0037-the-region-chosen-per-call-and-enforced-by-the-gateway.md)).
- **Admin sign-in**: an inactivity timeout, a list of sessions, passkey
  checks bound to the operation, longer recovery codes and a session opened
  by one limited to enrolling a passkey, recovery from the console, the
  private network's identity header as a required check
  ([ADR 0016](docs/adr/0016-admin-sign-in-with-passkeys.md)).
- **Signed requests**: the internal API's rate limit applied after the
  signature rather than to all callers together
  ([ADR 0015](docs/adr/0015-gateway-internal-api-for-the-admin.md)).
- **The admin's secrets as files**: the gateway reads its secrets from
  `_FILE` variables; the admin (its signing key, the SMTP password) does
  not yet ([ADR 0025](docs/adr/0025-secrets-from-files-and-rotation.md)).
- **Client states**: whether an inactive client's state is still sent, and
  one shared threshold floor rather than a variable on each service
  ([ADR 0031](docs/adr/0031-versioned-client-states-sent-to-the-gateway.md)).
- **Anchoring the audit log's head** off the server
  ([ADR 0017](docs/adr/0017-hash-chained-audit-log.md)).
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
is hash-chained ([ADR 0017](docs/adr/0017-hash-chained-audit-log.md)); a
USD → EUR rate and a cost multiple and credit price per client, all
versioned, with one rounding per copy and sync
([ADR 0018](docs/adr/0018-credits-priced-from-real-cost.md)), the rate
read daily from the ECB unless the operator sets it by hand
([ADR 0036](docs/adr/0036-daily-usd-rate-from-the-ecb-with-a-manual-mode.md)); consumption
reported to the gateway and pulled by the admin
([ADR 0019](docs/adr/0019-consumption-reported-to-the-gateway.md)), every
completed call debited at the next sync, whichever attempt, `internal`
calls included
([ADR 0039](docs/adr/0039-every-completed-call-debited-at-the-next-ledger-sync.md)); the
credit ledger in the admin, invoices as references only
([ADR 0020](docs/adr/0020-the-admin-holds-the-credit-ledger.md)); reminders
of unpaid invoices and balance alerts by mail, never a cut-off
([ADR 0021](docs/adr/0021-reminders-and-balance-alerts-by-mail.md)), the
balance alerts following the blocking threshold
([ADR 0033](docs/adr/0033-balance-alert-mails-follow-the-blocking-threshold.md));
models.dev as an aid to the price list, never its reference
([ADR 0028](docs/adr/0028-models-dev-as-an-aid-to-the-price-list.md)).

Settled since: the package names. The protocol package is published as
`@iamlucasb/metered-protocol` on GitHub Packages, with its own version; the
services stay private workspace packages named `@metered/*`
([ADR 0030](docs/adr/0030-protocol-package-published-to-github-packages.md)).
