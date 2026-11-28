# Threat model

Short STRIDE model of the platform, kept with the code. The repository is
public: nothing here relies on the code being secret. Requirement numbers
refer to [OWASP ASVS 5.0](https://github.com/OWASP/ASVS/tree/v5.0.0_release/5.0/en).
Target: ASVS level 3 for the gateway, the admin and the link between them;
every gap is written in an ADR with its compensating controls (ADR 0023
lists those accepted for a single operator).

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
- **The admin's signing key**: whoever holds it reads usage and creates app
  keys through the gateway's internal API.
- **The operator's sign-in**: passkeys, recovery codes and sessions of the
  admin; whoever holds them does what the admin does.
- **The audit log**: the trace of every action in the admin.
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

operator's browser ──(private network, passkey session)──► admin ──(admin-only network,
                                                             │      Ed25519-signed requests)──► gateway internal API
                                                             │
                                  passkeys, sessions, recovery codes, audit log (SQLite, admin data volume)
operator ──(command in the admin container)──► admin:setup (one-time setup token)

CI (GitHub Actions, OIDC) ──► signed image on GHCR ──(pinned digest)──► host
```

- The gateway has no public route and no user interface (ADR 0006).
- The admin is served on a private network only, to the operator alone,
  signed in with passkeys (ADR 0016). It reads and changes the gateway only
  through the internal API, on a port of its own (ADR 0015).

## Gateway

| Threat                     | Example                                                            | Controls                                                                                                                                                                                                                                                                                                                                    |
| -------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Spoofing**               | A container on the network calls the gateway as an app.            | App key per app and environment, 256-bit random, SHA-256 only stored, compared in constant time, revocable at once; internal network only (ADR 0006, ADR 0014). Gap to ASVS 13.2.1 written in ADR 0006.                                                                                                                                     |
| **Spoofing**               | A forged or replayed ref files cost under another copy.            | Refs only tag calls made with a valid app key; their format is checked and a malformed or lone ref is refused before anything is forwarded (ADR 0012).                                                                                                                                                                                      |
| **Tampering**              | A compromised app inflates or hides the cost of a copy.            | The cost comes from the provider's own usage counters, priced by the gateway; the app can only say which attempt is billable (ADR 0004). A call whose usage cannot be read in full is recorded at an unknown cost, never 0; queries, headers and options that hide the usage or add an unpriced cost are refused before sending (ADR 0022). |
| **Tampering**              | A request is altered on its way to the provider.                   | Pass-through without rewriting (ADR 0003); TLS to the providers.                                                                                                                                                                                                                                                                            |
| **Tampering**              | A crafted Gemini model name redirects the Vertex AI call.          | The model of the path must match a strict pattern; the project, location and host come from the operator's settings only (ADR 0013).                                                                                                                                                                                                        |
| **Tampering**              | The price list is edited to change costs.                          | Read-only mount, read at start, schema-checked; every record keeps the version it was priced with, so costs can be recomputed (ADR 0011).                                                                                                                                                                                                   |
| **Repudiation**            | An app disputes a call.                                            | One usage record per call, with app, refs, price list version and status.                                                                                                                                                                                                                                                                   |
| **Information disclosure** | Prompts or outputs end up in logs, records or error reports.       | No content kept, by construction and by test (ADR 0005). Keys are never logged or echoed. An unexpected error is logged by its kind only. No core dump (compose).                                                                                                                                                                           |
| **Information disclosure** | Provider credentials leak from the container.                      | Secrets from the environment only, never in the repository; on the host, a root-only env file; gitleaks in CI; read-only, non-root container. Startup errors name variables, never values.                                                                                                                                                  |
| **Information disclosure** | Refs or the app key reach the provider.                            | Request headers forwarded by allow-list, with the operator's credentials only; the app key and refs never forwarded (ADR 0012, ADR 0022).                                                                                                                                                                                                   |
| **Information disclosure** | The operator's project, organisation or rate limits reach the app. | Response headers returned by allow-list (ADR 0022).                                                                                                                                                                                                                                                                                         |
| **Denial of service**      | A bug in an app loops and burns the provider budget.               | Safety cap per app key and alert (ADR 0006): **not in phase 1**. Phase 1 has a ceiling on concurrent calls per key, a body size cap and a 6-minute timeout (ADR 0014).                                                                                                                                                                      |
| **Denial of service**      | Large or slow request bodies exhaust the host's memory.            | A call counts against its key's concurrency limit before its body is read; the body cap applies as it streams; the body must arrive before the call's deadline; connections idle 30 seconds until they show a valid key; memory and process limits per container (compose).                                                                 |
| **Denial of service**      | The gateway is down: no AI call passes.                            | Health check and restart; the apps switch back to direct routes (ADR 0008). The admin can never take the gateway down (ADR 0001).                                                                                                                                                                                                           |
| **Elevation of privilege** | An app key reaches a route or model it should not.                 | Routes allowed per key (ADR 0006): **not in phase 1**, every key reaches every route (ADR 0014). Unknown paths answer 404.                                                                                                                                                                                                                  |

## Usage store

| Threat                     | Example                                          | Controls                                                                                                                                                                                                             |
| -------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tampering**              | Records edited on the volume.                    | Only the gateway container mounts the volume read-write; the rest of its file system is read-only.                                                                                                                   |
| **Tampering**              | A corrupt or foreign file restored as the store. | `restore.sh` checks the integrity and the tables of a backup, writes a new file and never overwrites one; the operator swaps it in by hand (runbook).                                                                |
| **Spoofing**               | A key added behind the operator's back.          | Keys are added by the command inside the gateway container or by the admin through the internal API; the gateway logs every key added or revoked with its origin; `key:list` shows every key with its app and dates. |
| **Repudiation**            | A record lost when a write fails.                | The call is still relayed and its metadata is logged as "usage record not written" (ADR 0007).                                                                                                                       |
| **Information disclosure** | A backup leaks.                                  | Backups encrypted with age to public keys whose private halves stay off the server; the plain snapshot only exists in a private temporary directory, removed on exit.                                                |
| **Denial of service**      | The disk is lost with the store.                 | Nightly consistent snapshot (`VACUUM INTO`), rotated and copied off the host; a restore tested every month (runbook).                                                                                                |

## Supply chain and CI

| Threat                     | Example                             | Controls                                                                                                                                                                                  |
| -------------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tampering**              | A compromised dependency release.   | Few dependencies, frozen lockfile, Renovate with a minimum release age.                                                                                                                   |
| **Tampering**              | A hijacked GitHub Action tag.       | Every action pinned by commit SHA.                                                                                                                                                        |
| **Tampering**              | A substituted or altered image.     | Images built by CI from the repository, with provenance and SBOM attestations, signed keyless with cosign; the host runs a pinned digest whose signature the operator verified (runbook). |
| **Elevation of privilege** | A workflow token used to push code. | `GITHUB_TOKEN` read-only by default, write scopes per job only.                                                                                                                           |
| **Elevation of privilege** | A pull request publishes an image.  | Pull requests only build; `packages: write` and `id-token: write` belong to the publishing job, on pushes to `main` and version tags.                                                     |
| **Information disclosure** | A secret committed.                 | gitleaks before commit and in CI; GitHub secret scanning and push protection.                                                                                                             |

## Gateway internal API

| Threat                     | Example                                                  | Controls                                                                                                                                                                                                                   |
| -------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Spoofing**               | A container on the network calls the internal API.       | Every request signed with the admin's Ed25519 key; the gateway holds only the public key; served only when that key is set, on its own port, never published (ADR 0015).                                                   |
| **Tampering**              | A signed request is altered or replayed.                 | The signature covers method, path, query and body digest; valid 60 seconds; each nonce accepted once; signatures made before the gateway started are refused, so a restart reopens no replay window.                       |
| **Information disclosure** | The API leaks content or keys.                           | Answers hold counters, refs, costs and price entries only (ADR 0005); a new app key is returned once, in the answer that creates it; key lists never hold keys or hashes.                                                  |
| **Information disclosure** | The admin's private key leaks.                           | From the admin's environment only, never in the repository; startup errors name the variable, never its value. Rotation: a new pair in both environments, then restart.                                                    |
| **Denial of service**      | A flood of requests to the internal API slows the relay. | Bound to the admin-only network (`INTERNAL_HOST`); at most 600 requests a minute; the signature checked on the headers before the body is read, a body of 1 MiB at most. The relay starts even if the internal API cannot. |

## Admin

| Threat                     | Example                                                                  | Controls                                                                                                                                                                                                                                              |
| -------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Spoofing**               | Someone signs in as the operator.                                        | Passkeys only, user verification required, bound to the admin's origin; no password, no default account; first passkey enrolled with a one-time setup token from the console (ADR 0016). Gap to ASVS L3 6.3.3 (synced passkeys are AAL2) in ADR 0016. |
| **Spoofing**               | Guessing sign-in, setup tokens or recovery codes.                        | 256-bit setup token valid 30 minutes and once; 80-bit recovery codes, once each; 20 requests per minute on the sign-in routes, per private network user when the network names one, else per address; refusals in the audit log.                      |
| **Spoofing**               | A stolen session cookie.                                                 | `__Host-`, `Secure`, `HttpOnly`, `SameSite=Strict`; random 256-bit token stored as a hash; new token at every sign-in and passkey check; ends 12 hours after sign-in; sign-out ends it.                                                               |
| **Spoofing**               | A crafted link sends the operator to another site after a passkey check. | Only a path of the admin is accepted as the page to go back to.                                                                                                                                                                                       |
| **Tampering**              | A forged request from another site (CSRF).                               | Every change must come from the admin's origin (`Origin`, or `Sec-Fetch-Site: same-origin`) and carry the session's CSRF token; `SameSite=Strict`.                                                                                                    |
| **Tampering**              | Script injection in a page.                                              | Server-rendered pages with escaped output; CSP `default-src 'none'`, scripts and styles from the admin's origin only, no inline code, no frames.                                                                                                      |
| **Elevation of privilege** | A left-open session creates an app key.                                  | Sensitive operations need a passkey check younger than 15 minutes (ADR 0016).                                                                                                                                                                         |
| **Repudiation**            | An action denied, or its trace edited.                                   | Hash-chained, append-only audit log of every sign-in event and change, checked on each view; its head can be noted down off the server (ADR 0017). Anchoring off the machine: **not built yet**.                                                      |
| **Information disclosure** | A new app key or recovery codes left in a page or a log.                 | Shown once, in a `no-store` response; never in the audit log or the logs; only hashes stored.                                                                                                                                                         |
| **Information disclosure** | The admin is reached from the Internet.                                  | Published on the host's loopback only and served to the tailnet with `tailscale serve`, never a public route (runbook); plain http refused except on localhost.                                                                                       |
| **Denial of service**      | The admin is down or broken.                                             | The gateway never depends on it (ADR 0001); the key command stays on the gateway's console.                                                                                                                                                           |
| **Denial of service**      | Large request bodies before sign-in.                                     | Request bodies of 64 KiB at most; memory and process limits (compose).                                                                                                                                                                                |
