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
- **The credit ledger**: clients' balances, invoice references, debits per
  copy, prices and exchange rates. Tampering means wrong balances and wrong
  statements. Clients' billing addresses are personal data.
- **Consumption reports**: what tells the admin to debit a copy. A forged
  report debits a client for a copy it did not finish.
- **App signing keys**: whoever holds an app's private key, with its app
  key, reports copies and reads its client's balance and statement.
- **The SMTP credentials** of the admin: whoever holds them sends mail as
  the operator.
- **The supply chain**: the code, dependencies, CI and images that build the
  services.

## Trust boundaries

```
consuming app ──(internal Docker network, app key)──► gateway ──(TLS)──► providers
consuming app ──(same network, app key + app's Ed25519 signature)──► gateway /v1/consumptions, /v1/balance, /v1/statement
                                                        │  └──(TLS, signed JWT)──► Google token endpoint
                                                        │
                                  usage store and app key hashes (SQLite, data volume)
                                                        ▲
operator ──(command in the gateway container)──► key:add / key:list / key:revoke / key:limits
operator's price list file ──(read-only mount)──► gateway, at start
operator's secret files (host, read-only mount) ──► gateway's provider credentials, at start
operator's env file (host, root only) ──► gateway's other settings, at start
usage store ──(backup.sh on the host, age)──► encrypted backups ──► off-host copy

operator's browser ──(private network, passkey session)──► admin ──(admin-only network,
                                                             │      Ed25519-signed requests)──► gateway internal API
                                                             │
                 passkeys, sessions, recovery codes, audit log, clients, credit ledger (SQLite, admin data volume)
admin ──(admin pulls reports, pushes debits and balances: signed internal API)──► gateway
admin ──(SMTP, STARTTLS or TLS, from its own network)──► mail server ──► clients' billing addresses, operator
operator ──(command in the admin container)──► admin:setup (one-time setup token)

CI (GitHub Actions, OIDC; checks and scans on the tagged commit) ──► signed image on GHCR, version tags only ──(pinned digest)──► host
```

- The gateway has no public route and no user interface (ADR 0006).
- The admin is served on a private network only, to the operator alone,
  signed in with passkeys (ADR 0016). It reads and changes the gateway only
  through the internal API, on a port of its own (ADR 0015).
- The gateway never calls the admin: the admin pulls consumption reports
  and pushes balances (ADR 0019).

## Gateway

| Threat                     | Example                                                            | Controls                                                                                                                                                                                                                                                                                                                                    |
| -------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Spoofing**               | A container on the network calls the gateway as an app.            | App key per app and environment, 256-bit random, SHA-256 only stored, compared in constant time, revocable at once; internal network only (ADR 0006, ADR 0014); a stolen key spends at most its safety caps, on the operations and models it is allowed (ADR 0024). Gap to ASVS 13.2.1 written in ADR 0006.                                 |
| **Spoofing**               | A forged or replayed ref files cost under another copy.            | Refs only tag calls made with a valid app key; their format is checked and a malformed or lone ref is refused before anything is forwarded (ADR 0012).                                                                                                                                                                                      |
| **Tampering**              | A compromised app inflates or hides the cost of a copy.            | The cost comes from the provider's own usage counters, priced by the gateway; the app can only say which attempt is billable (ADR 0004). A call whose usage cannot be read in full is recorded at an unknown cost, never 0; queries, headers and options that hide the usage or add an unpriced cost are refused before sending (ADR 0022). |
| **Tampering**              | A request is altered on its way to the provider.                   | Pass-through without rewriting (ADR 0003); TLS to the providers.                                                                                                                                                                                                                                                                            |
| **Tampering**              | A crafted Gemini model name redirects the Vertex AI call.          | The model of the path must match a strict pattern; the project, location and host come from the operator's settings only (ADR 0013).                                                                                                                                                                                                        |
| **Tampering**              | The price list is edited to change costs.                          | Read-only mount, read at start, schema-checked; every record keeps the version it was priced with, so costs can be recomputed (ADR 0011).                                                                                                                                                                                                   |
| **Repudiation**            | An app disputes a call.                                            | One usage record per call, with app, refs, price list version and status.                                                                                                                                                                                                                                                                   |
| **Information disclosure** | Prompts or outputs end up in logs, records or error reports.       | No content kept, by construction and by test (ADR 0005). Keys are never logged or echoed. An unexpected error is logged by its kind only. No core dump (compose).                                                                                                                                                                           |
| **Information disclosure** | Provider credentials leak from the container.                      | Secrets read from files (`*_FILE`, a read-only secrets directory readable by the container's group only), out of `docker inspect` and the process environment (ADR 0025); never in the repository; gitleaks in CI; read-only, non-root container. Startup errors name variables, never values or paths. Rotation every 90 days (runbook).   |
| **Information disclosure** | Refs or the app key reach the provider.                            | Request headers forwarded by allow-list, with the operator's credentials only; the app key and refs never forwarded (ADR 0012, ADR 0022).                                                                                                                                                                                                   |
| **Information disclosure** | The operator's project, organisation or rate limits reach the app. | Response headers returned by allow-list (ADR 0022).                                                                                                                                                                                                                                                                                         |
| **Denial of service**      | A bug in an app loops and burns the provider budget.               | Safety caps per app key over the last 24 hours and the last 30 days, a reserved cost counted for each call in flight and each call without a cost, refusals logged as `safety cap reached` (ADR 0024); a ceiling on concurrent calls per key, a body size cap and a 6-minute timeout (ADR 0014); budgets at each provider (runbook).        |
| **Denial of service**      | Large or slow request bodies exhaust the host's memory.            | A call counts against its key's concurrency limit before its body is read; the body cap applies as it streams; the body must arrive before the call's deadline; connections idle 30 seconds until they show a valid key; memory and process limits per container (compose).                                                                 |
| **Denial of service**      | The gateway is down: no AI call passes.                            | Health check and restart; the apps switch back to direct routes (ADR 0008). The admin can never take the gateway down (ADR 0001).                                                                                                                                                                                                           |
| **Elevation of privilege** | An app key reaches an operation or model it should not.            | Operations and models allowed per key; a model missing from the price list refused unless the key allows unpriced models; the model read from the path or the body before sending (ADR 0024). Unknown paths answer 404.                                                                                                                     |

## Usage store

| Threat                     | Example                                          | Controls                                                                                                                                                                                                                                                             |
| -------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tampering**              | Records edited on the volume.                    | Only the gateway container mounts the volume read-write; the rest of its file system is read-only.                                                                                                                                                                   |
| **Tampering**              | A corrupt or foreign file restored as the store. | `restore.sh` checks the integrity and the tables of a backup, writes a new file and never overwrites one; the operator swaps it in by hand (runbook).                                                                                                                |
| **Spoofing**               | A key added behind the operator's back.          | Keys are added and their limits set by the command inside the gateway container or by the admin through the internal API; the gateway logs every key added or revoked and every change of limits with its origin; `key:list` shows every key with its app and dates. |
| **Repudiation**            | A record lost when a write fails.                | The call is still relayed and its metadata is logged as "usage record not written" (ADR 0007).                                                                                                                                                                       |
| **Information disclosure** | A backup leaks.                                  | Backups encrypted with age to public keys whose private halves stay off the server; the plain snapshot only exists in a private temporary directory, removed on exit.                                                                                                |
| **Denial of service**      | The disk is lost with the store.                 | Nightly consistent snapshot (`VACUUM INTO`), rotated and copied off the host; a restore tested every month (runbook).                                                                                                                                                |

## Supply chain and CI

| Threat                     | Example                             | Controls                                                                                                                                                                                                                                                                                                                          |
| -------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tampering**              | A compromised dependency release.   | Few dependencies, frozen lockfile, Renovate with a minimum release age; no lifecycle script in CI (`--ignore-scripts`) or the images; OSV-Scanner on the lockfile in CI and Trivy on each image, failing on known vulnerabilities (ADR 0027).                                                                                     |
| **Tampering**              | A hijacked GitHub Action tag.       | Every action pinned by commit SHA.                                                                                                                                                                                                                                                                                                |
| **Tampering**              | A substituted or altered image.     | Images built by CI from a version tag only, after the CI checks and the image scan passed on that commit, in the protected `release` environment; provenance and SBOM attestations, signed keyless with cosign; the host runs a pinned digest whose signature, bound to a version tag, the operator verified (runbook, ADR 0027). |
| **Elevation of privilege** | A workflow token used to push code. | `GITHUB_TOKEN` read-only by default, write scopes per job only.                                                                                                                                                                                                                                                                   |
| **Elevation of privilege** | A pull request publishes an image.  | Pull requests only build and scan; `packages: write` and `id-token: write` belong to the publishing job, on version tags only, in the `release` environment.                                                                                                                                                                      |
| **Information disclosure** | A secret committed.                 | gitleaks before commit and in CI; GitHub secret scanning and push protection.                                                                                                                                                                                                                                                     |

## Gateway internal API

| Threat                     | Example                                                  | Controls                                                                                                                                                                                                                                                                        |
| -------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Spoofing**               | A container on the network calls the internal API.       | Every request signed with the admin's Ed25519 key; the gateway holds only the public key; served only when that key is set, on its own port, never published (ADR 0015).                                                                                                        |
| **Tampering**              | A signed request is altered or replayed.                 | The signature covers method, host, path, query and body digest, and its tag names the internal API; valid 60 seconds; each nonce accepted once, kept in the gateway's SQLite file so a restart forgets none; signatures made before the gateway started are refused (ADR 0026). |
| **Information disclosure** | The API leaks content or keys.                           | Answers hold counters, refs, costs and price entries only (ADR 0005); a new app key is returned once, in the answer that creates it; key lists never hold keys or hashes.                                                                                                       |
| **Information disclosure** | The admin's private key leaks.                           | From the admin's environment only, never in the repository; startup errors name the variable, never its value. Rotation: the gateway accepts the old and the new public key during the switch (ADR 0025).                                                                       |
| **Denial of service**      | A flood of requests to the internal API slows the relay. | Bound to the admin-only network (`INTERNAL_HOST`); at most 600 requests a minute; the signature checked on the headers before the body is read, a body of 1 MiB at most. The relay starts even if the internal API cannot.                                                      |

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

## Consumption and credits

| Threat                     | Example                                                                                | Controls                                                                                                                                                                                                                                                                 |
| -------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Spoofing**               | A container with a leaked app key reports copies or reads a balance.                   | The consumption routes also need a signature by one of the app's own Ed25519 keys, under the app's name, tagged for the consumption API, never under `admin`; the gateway holds only public keys, registered by the operator after a passkey check (ADR 0019, ADR 0026). |
| **Tampering**              | A compromised app inflates or hides what a copy is debited.                            | The app reports refs and a time only; the cost is the gateway's, frozen when the report comes, and priced by the admin at the client's versioned price (ADR 0018, ADR 0019).                                                                                             |
| **Tampering**              | An app reports an attempt with no call, or calls of unknown cost, for a debit of zero. | An attempt without calls is refused (`422`); a report with calls of unknown cost is not debited until the operator decides, and is shown as waiting (ADR 0019).                                                                                                          |
| **Tampering**              | A delayed or replayed send of balances or debits overwrites newer ones in the gateway. | Balances not newer than the last ones are refused (`409`); a debit is written once per report and a refund never undone (ADR 0019).                                                                                                                                      |
| **Tampering**              | A typo or a hijacked session grants or removes a huge amount.                          | A ceiling per grant, adjustment or credit note (`MAX_MOVEMENT_CREDITS`), on top of the recent passkey check (ADR 0020).                                                                                                                                                  |
| **Tampering**              | A report sent twice, or a form posted twice, debits twice.                             | Idempotency key on every write: one report per app and copy ref (`409` on a different body), one movement per key in the ledger (ADR 0020).                                                                                                                              |
| **Tampering**              | A balance or a movement edited in the admin's file.                                    | The balance is a sum, never stored; triggers refuse changes to movements, price and rate versions and invoices; every write is in the hash-chained audit log, in the same transaction (ADR 0017, ADR 0020).                                                              |
| **Repudiation**            | A client disputes a debit; the operator disputes a change.                             | Each debit keeps its report (refs, times, cost) and the rate, multiple and credit price it was priced with; every operator change needs a recent passkey check and is in the audit log.                                                                                  |
| **Information disclosure** | A reminder leaks copy data to a mailbox.                                               | Mails hold the client's name, invoice references and balances only, never a ref, an app or anything of a copy; checked by test (ADR 0021).                                                                                                                               |
| **Information disclosure** | The SMTP password leaks.                                                               | From the admin's environment only, never in the repository or the logs; SMTP over STARTTLS or TLS, plain only to localhost. Logs of a failed mail hold a code, never the server's words.                                                                                 |
| **Denial of service**      | The admin is down: balances freeze, reports pile up.                                   | Reports are kept by the gateway and debited at the price of their time once the admin is back; the app reads the last balance with its date and keeps its own blocking threshold; the relay never depends on it (ADR 0001).                                              |
| **Denial of service**      | A large or endless body on the consumption routes.                                     | The body is read up to 16 KiB whatever its stated length; more is refused (`413`).                                                                                                                                                                                       |
| **Denial of service**      | The mail server refuses or is down.                                                    | Reminders stay queued in the admin's file and are retried every 30 seconds; nothing is lost.                                                                                                                                                                             |
