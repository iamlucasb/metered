# Threat model

Short STRIDE model of the platform, kept with the code. The repository is
public: nothing here relies on the code being secret. Requirement numbers
refer to [OWASP ASVS 5.0](https://github.com/OWASP/ASVS/tree/v5.0.0_release/5.0/en).
Target: ASVS level 3 for the gateway, the admin and the link between them;
every gap is written in an ADR with its compensating controls.

## What we protect

- **Provider credentials** (API keys, cloud service account): a leak means
  spending on the operator's accounts and access to whatever those accounts
  hold.
- **The content of the calls** (prompts, documents, images, outputs): end
  users' work, often personal data. The gateway keeps none of it (ADR 0005).
- **Usage records**: the basis of what clients are billed. Tampering means
  wrong invoices; their refs are pseudonymous data.
- **App keys**: whoever holds one spends through the gateway.
- **The supply chain**: the code, dependencies, CI and images that build the
  services.

## Trust boundaries

```
consuming app ──(internal Docker network, app key)──► gateway ──(TLS)──► providers
                                                        │
                                                   usage store (SQLite, data volume)
admin (later, private network only) ──► usage records, keys, price list
```

- The gateway has no public route and no user interface (ADR 0006).
- The admin, when it exists, is served on a private network only, to the
  operator alone, with passkeys.

## Gateway

| Threat                     | Example                                                      | Controls                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Spoofing**               | A container on the network calls the gateway as an app.      | App key per app and environment, hash only stored, internal network only (ADR 0006). Gap to ASVS 13.2.1 written in ADR 0006.             |
| **Tampering**              | A compromised app inflates or hides the cost of a copy.      | The cost comes from the provider's own usage counters, priced by the gateway; the app can only say which attempt is billable (ADR 0004). |
| **Tampering**              | A request is altered on its way to the provider.             | Pass-through without rewriting (ADR 0003); TLS to the providers.                                                                         |
| **Repudiation**            | An app disputes a call.                                      | One usage record per call, with app, refs, price list version and status.                                                                |
| **Information disclosure** | Prompts or outputs end up in logs, records or error reports. | No content kept, by construction and by test (ADR 0005). Keys are never logged or echoed.                                                |
| **Information disclosure** | Provider credentials leak from the container.                | Secrets from the environment only, never in the repository; gitleaks in CI; read-only, non-root container.                               |
| **Denial of service**      | A bug in an app loops and burns the provider budget.         | Safety cap per app key; alert when reached.                                                                                              |
| **Denial of service**      | The gateway is down: no AI call passes.                      | Health check and restart; the apps switch back to direct routes (ADR 0008). The admin can never take the gateway down (ADR 0001).        |
| **Elevation of privilege** | An app key reaches a route or model it should not.           | Routes allowed per key (ADR 0006).                                                                                                       |

## Usage store

| Threat                     | Example                       | Controls                                                                                           |
| -------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------- |
| **Tampering**              | Records edited on the volume. | Only the gateway container mounts the volume read-write; the rest of its file system is read-only. |
| **Information disclosure** | A backup leaks.               | Backups encrypted to a public key whose private half stays off the server.                         |

## Supply chain and CI

| Threat                     | Example                             | Controls                                                                      |
| -------------------------- | ----------------------------------- | ----------------------------------------------------------------------------- |
| **Tampering**              | A compromised dependency release.   | Few dependencies, frozen lockfile, Renovate with a minimum release age.       |
| **Tampering**              | A hijacked GitHub Action tag.       | Every action pinned by commit SHA.                                            |
| **Elevation of privilege** | A workflow token used to push code. | `GITHUB_TOKEN` read-only by default, write scopes per job only.               |
| **Information disclosure** | A secret committed.                 | gitleaks before commit and in CI; GitHub secret scanning and push protection. |

## Admin (later)

Out of scope for phase 1. The model above gains the admin when it is built:
passkey sign-in, re-authentication bound to each sensitive operation,
hash-chained audit log, signed requests from apps.
