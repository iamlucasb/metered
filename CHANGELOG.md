# Changelog

The notable changes of each version. Versions follow
[Semantic Versioning](https://semver.org); the images are published from
the version tags only ([ADR 0027](docs/adr/0027-images-published-from-checked-version-tags.md)).
Before 1.0.0, a minor version may change the settings, the stores or the
contracts: read the upgrade notes of each version
([runbook, "Upgrading"](docs/runbook.md#upgrading)).

## [Unreleased]

### Protocol

- Published as `@iamlucasb/metered-protocol` on GitHub Packages, built to
  ES modules with type declarations, with its own version and changelog
  ([ADR 0030](docs/adr/0030-protocol-package-published-to-github-packages.md),
  [`packages/protocol/CHANGELOG.md`](packages/protocol/CHANGELOG.md)).
- The `X-Metered-*` header names, every error type the gateway answers with
  its status and body schema, `credits_exhausted`, `balance_unknown` and
  `app_not_attached` included, and the threshold, version and blocked
  state of `/v1/balance`; the gateway does not send the new ones yet.

## [0.1.0] - 2026-11-29

The first version: the gateway, the admin and the protocol, deployable
with [`deploy/compose.yaml`](deploy/compose.yaml) next to a consuming app
([runbook](docs/runbook.md)).

### Gateway

- Relays OpenAI Responses and embeddings, Gemini `generateContent` (mapped
  to Vertex AI) and Mistral OCR and embeddings, unchanged, streaming
  included (ADRs 0003, 0013).
- Meters each call at its real cost, in integer micro-USD, against the
  copy and attempt refs the app sends, from the operator's price list
  (ADRs 0004, 0011, 0012); a call whose usage it cannot read in full is
  recorded as unknown cost, never zero (ADR 0022).
- Keeps no content: logs and stores hold counters, refs, model, cost and
  status only (ADR 0005).
- One key per consuming app, stored hashed, with safety caps and the
  operations and models it may use (ADRs 0006, 0014, 0024).
- One SQLite file in WAL mode (ADR 0007), encrypted backups and checked
  restores (`deploy/backup.sh`, `deploy/restore.sh`).
- A signed internal API for the admin, on its own network (ADRs 0015,
  0026); consumption reports and balances for the consuming apps
  (ADR 0019).
- Secrets read from files (`_FILE` variables), rotation without downtime
  (ADR 0025).

### Admin

- Passkey sign-in, recovery codes, a hash-chained audit log (ADRs 0016,
  0017), served on the operator's private network only.
- Usage and cost per month, app, model and copy ref; app keys and their
  limits.
- The price list in force, drafts from models.dev at a pinned commit, the
  operator's own prices, approval and a daily drift check (ADR 0028).
- Clients and their credit ledger: invoice references, debits per copy,
  refunds, adjustments, credit notes, monthly statements and margin
  (ADRs 0018, 0020, 0029); reminders and balance alerts by mail (ADR 0021).

### Protocol

- Header names, the usage ref format, the price list schema, Ed25519
  request signing and the consumption contract, for the services and the
  consuming apps (Apache-2.0).

### Images

While GitHub Actions cannot run, the images of this version are published
from a clean clone of the tag after the same checks, without a cosign
signature ([ADR 0027](docs/adr/0027-images-published-from-checked-version-tags.md),
"Exception"). Pin them by the digests given in the release notes.

### Known limits

See the README's "Open questions": no mail on an expensive copy or a
reached cap, no retention period for usage records yet, and no console
recovery when every passkey and recovery code is lost.

[Unreleased]: https://github.com/iamlucasb/metered/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/iamlucasb/metered/releases/tag/v0.1.0
