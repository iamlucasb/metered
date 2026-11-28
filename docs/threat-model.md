# Threat model

Short STRIDE model of the platform, kept with the code. The repository is
public: nothing here relies on the code being secret. Requirement numbers
refer to [OWASP ASVS 5.0](https://github.com/OWASP/ASVS/tree/v5.0.0_release/5.0/en).
Target: ASVS level 3 for the gateway, the admin and the link between them;
every gap is written in an ADR with its compensating controls.

## What we protect

- **Provider credentials** (API keys, cloud service account): a leak means
  spending on the operator's accounts and access to whatever those accounts
  hold. The service account key also mints short-lived OAuth tokens, kept in
  the gateway's memory only.
- **The content of the calls** (prompts, documents, images, outputs): end
  users' work, often personal data. The gateway keeps none of it (ADR 0005).
- **Usage records**: the basis of what clients are billed. Tampering means
  wrong invoices; their refs are pseudonymous data.
- **The price list**: the operator's file that turns counters into costs.
  Tampering means wrong costs on every record priced with it.
- **App keys**: whoever holds one spends through the gateway.
- **The supply chain**: the code, dependencies, CI and images that build the
  services.

## Trust boundaries

```
consuming app ──(internal Docker network, app key)──► gateway ──(TLS)──► providers
                                                        │  └──(TLS, signed JWT)──► Google token endpoint
                                                        │
                                  usage store and app key hashes (SQLite, data volume)
                                                        ▲
operator ──(command in the gateway container)──► key:add / key:list / key:revoke
operator's price list file ──(read-only mount)──► gateway, at start
operator's env file (host, root only) ──► gateway's provider credentials, at start
usage store ──(backup.sh on the host, age)──► encrypted backups ──► off-host copy
admin (later, private network only) ──► usage records, keys, price list

CI (GitHub Actions, OIDC) ──► signed image on GHCR ──(pinned digest)──► host
```

- The gateway has no public route and no user interface (ADR 0006).
- The admin, when it exists, is served on a private network only, to the
  operator alone, with passkeys.

## Gateway

| Threat                     | Example                                                      | Controls                                                                                                                                                                                                |
| -------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Spoofing**               | A container on the network calls the gateway as an app.      | App key per app and environment, 256-bit random, SHA-256 only stored, compared in constant time, revocable at once; internal network only (ADR 0006, ADR 0014). Gap to ASVS 13.2.1 written in ADR 0006. |
| **Spoofing**               | A forged or replayed ref files cost under another copy.      | Refs only tag calls made with a valid app key; their format is checked and a malformed or lone ref is refused before anything is forwarded (ADR 0012).                                                  |
| **Tampering**              | A compromised app inflates or hides the cost of a copy.      | The cost comes from the provider's own usage counters, priced by the gateway; the app can only say which attempt is billable (ADR 0004).                                                                |
| **Tampering**              | A request is altered on its way to the provider.             | Pass-through without rewriting (ADR 0003); TLS to the providers.                                                                                                                                        |
| **Tampering**              | A crafted Gemini model name redirects the Vertex AI call.    | The model of the path must match a strict pattern; the project, location and host come from the operator's settings only (ADR 0013).                                                                    |
| **Tampering**              | The price list is edited to change costs.                    | Read-only mount, read at start, schema-checked; every record keeps the version it was priced with, so costs can be recomputed (ADR 0011).                                                               |
| **Repudiation**            | An app disputes a call.                                      | One usage record per call, with app, refs, price list version and status.                                                                                                                               |
| **Information disclosure** | Prompts or outputs end up in logs, records or error reports. | No content kept, by construction and by test (ADR 0005). Keys are never logged or echoed.                                                                                                               |
| **Information disclosure** | Provider credentials leak from the container.                | Secrets from the environment only, never in the repository; on the host, a root-only env file; gitleaks in CI; read-only, non-root container. Startup errors name variables, never values.              |
| **Information disclosure** | Refs or the app key reach the provider.                      | The gateway strips the app key, `X-Copy-Ref` and `X-Attempt-Ref` and sends only the operator's credentials (ADR 0012).                                                                                  |
| **Denial of service**      | A bug in an app loops and burns the provider budget.         | Safety cap per app key and alert (ADR 0006): **not in phase 1**. Phase 1 has a ceiling on concurrent calls per key, a body size cap and a 6-minute timeout (ADR 0014).                                  |
| **Denial of service**      | The gateway is down: no AI call passes.                      | Health check and restart; the apps switch back to direct routes (ADR 0008). The admin can never take the gateway down (ADR 0001).                                                                       |
| **Elevation of privilege** | An app key reaches a route or model it should not.           | Routes allowed per key (ADR 0006): **not in phase 1**, every key reaches every route (ADR 0014). Unknown paths answer 404.                                                                              |

## Usage store

| Threat                     | Example                                          | Controls                                                                                                                                                              |
| -------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tampering**              | Records edited on the volume.                    | Only the gateway container mounts the volume read-write; the rest of its file system is read-only.                                                                    |
| **Tampering**              | A corrupt or foreign file restored as the store. | `restore.sh` checks the integrity and the tables of a backup, writes a new file and never overwrites one; the operator swaps it in by hand (runbook).                 |
| **Spoofing**               | A key added behind the operator's back.          | Keys are added only by a command inside the gateway container; `key:list` shows every key with its app and dates.                                                     |
| **Repudiation**            | A record lost when a write fails.                | The call is still relayed and its metadata is logged as "usage record not written" (ADR 0007).                                                                        |
| **Information disclosure** | A backup leaks.                                  | Backups encrypted with age to public keys whose private halves stay off the server; the plain snapshot only exists in a private temporary directory, removed on exit. |
| **Denial of service**      | The disk is lost with the store.                 | Nightly consistent snapshot (`VACUUM INTO`), rotated and copied off the host; a restore tested every month (runbook).                                                 |

## Supply chain and CI

| Threat                     | Example                             | Controls                                                                                                                                                                                  |
| -------------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tampering**              | A compromised dependency release.   | Few dependencies, frozen lockfile, Renovate with a minimum release age.                                                                                                                   |
| **Tampering**              | A hijacked GitHub Action tag.       | Every action pinned by commit SHA.                                                                                                                                                        |
| **Tampering**              | A substituted or altered image.     | Images built by CI from the repository, with provenance and SBOM attestations, signed keyless with cosign; the host runs a pinned digest whose signature the operator verified (runbook). |
| **Elevation of privilege** | A workflow token used to push code. | `GITHUB_TOKEN` read-only by default, write scopes per job only.                                                                                                                           |
| **Elevation of privilege** | A pull request publishes an image.  | Pull requests only build; `packages: write` and `id-token: write` belong to the publishing job, on pushes to `main` and version tags.                                                     |
| **Information disclosure** | A secret committed.                 | gitleaks before commit and in CI; GitHub secret scanning and push protection.                                                                                                             |

## Admin (later)

Out of scope for phase 1. The model above gains the admin when it is built:
passkey sign-in, re-authentication bound to each sensitive operation,
hash-chained audit log, signed requests from apps.
