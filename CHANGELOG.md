# Changelog

The notable changes of each version. Versions follow
[Semantic Versioning](https://semver.org); the images are published from
the version tags only ([ADR 0027](docs/adr/0027-images-published-from-checked-version-tags.md)).
Before 1.0.0, a minor version may change the settings, the stores or the
contracts: read the upgrade notes of each version
([runbook, "Upgrading"](docs/runbook.md#upgrading)).

## [Unreleased]

### Security

- `hono` 4.13.27, which fixes a low-severity vulnerability of 4.13.23.

### Gateway

- The tokens OpenAI writes to its prompt cache (`cache_write_tokens`) are
  metered and priced at `cacheWrite`; they counted as plain input. Calls
  already recorded keep their cost. Upgrading: check that the price list
  has a `cacheWrite` price for each OpenAI model that bills these writes;
  without one they stay at the input price. One price holds for every
  cache duration: enter the one the app uses.
- A null cached token count from OpenAI, or a null cached, output, thought
  or tool token count from Gemini, reads as none; it made the usage, and so
  the cost, of the whole call unknown. Upgrading: nothing to do.
- `UPSTREAM_TIMEOUT_MS` alone ends a call the provider leaves silent. Above
  6 minutes, Bun's own limit cut it first, as a provider never reached: cost
  0 and no alert, though the provider may have billed it. Upgrading:
  nothing to do.

### Admin

- The live balance no longer goes back up by the known cost of calls that
  wait: the balance sent to the gateway leaves it out, and the ledger still
  holds no partial debit
  ([ADR 0042](docs/adr/0042-the-known-cost-of-waiting-calls-kept-out-of-the-client-state.md)).
  Upgrading: with copies « au coût incomplet » waiting, those reported
  before 0.5.0 included, their client's live balance goes down by their
  known cost at the first sync, and may pass under its blocking threshold.
- The admin, `admin:setup` and `prices:import` refuse a file a later version
  changed, instead of reading it by their own rules. Upgrading: nothing to
  do. 0.5.0 and before have no such check: going back to 0.4.0 debits every
  copy reported since 0.5.0 a second time unless the admin's backup is
  restored first ([runbook](docs/runbook.md#going-back-to-the-previous-version)).
- A reminder or a balance alert goes out once when a change in the admin
  asks for a sync while mails are being sent.
- « Facturation » lists the client's last adjustments however many debits
  came since; they left the page after 200 movements.
- Every new app key is shown once, those made by a form sent twice, or
  before the gateway stopped answering, included: some stayed active without
  anyone having seen them.
- A credit price shows every decimal it has in the tariff's history, the
  audit log and an invoice to confirm; it was rounded to the cent.
- `/healthz` reads the admin's database: its container turns unhealthy when
  the file cannot be read. Upgrading: a watcher copied from the runbook may
  add the line `request failed`.
- « Détacher » warns that the app's AI calls are refused at once, and looks
  as dangerous as « Révoquer ».
- The runbook's way back when every passkey and recovery code is lost keeps
  the clients, the invoices and the ledger; it had the operator start over
  with an empty file
  ([runbook](docs/runbook.md#every-passkey-and-recovery-code-lost)).

## [0.5.0] - 2026-12-08

Upgrading from 0.4.0: deploy the gateway first, then the admin in a quiet
moment; invoice amounts are now read as before tax, so check the unpaid
invoices recorded before. See the Gateway and Admin entries.

Every AI call that completes is debited, `internal` calls included, at
the admin's next sync, and the live balance no longer goes back up when
the client state arrives (#53,
[ADR 0039](docs/adr/0039-every-completed-call-debited-at-the-next-ledger-sync.md)).
Upgrading: deploy the gateway first, then the admin, in a quiet moment;
see the Admin entry.

The admin mails the operator each sign-in, passkey added and recovery code
used, and the gateway's alerts: a safety cap reached, calls of unknown
usage, calls without a price, calls interrupted, refusals in bulk (#31,
[ADR 0040](docs/adr/0040-operator-mails-from-a-durable-queue-and-the-gateways-alert-counts.md)).

### Gateway

- `GET /v1/alerts` on the internal API: the alerts counted since the
  gateway started, in memory, under a random id of its run: safety caps
  reached (app, key, window), calls of unknown usage (provider, operation,
  model, outcome), calls without a price (provider, model), calls
  interrupted (their count, the oldest start), calls refused (their
  metered error type). Model ids only: another name counts under no
  model. Upgrading: nothing to do.

- `GET /v1/usage/ended-calls?after=` on the internal API: the calls ended
  after a usage record, per app and copy ref, completed ones (status
  under 400) apart from failed ones, counters, cost and a time only; what
  the admin debits.
- A client state may name the last usage record its balance debited: the
  live balance deducts the calls after it, those ended between the
  admin's read and the state included. It rounds each copy's completed
  calls half up, as their debit, the rest up together: the state that
  holds the debits leaves it where it was, but for the failed calls.
- A usage record's id is never below its time in microseconds, as a
  report's: a gateway put back from a backup gives no id the admin has
  read through.
- The admin's debits of a report replace the earlier ones: a copy's debit
  grows as its later calls are debited, a refund included.
- Upgrading: nothing to do; the store gains a column when it opens. An
  admin before this version keeps working with it.

### Admin

- The ledger sync debits, after the reports, every completed call ended
  since the last sync: one debit per copy ref of each app, whichever
  attempt, an app's `internal` calls as one, each rounded once, at the
  price in force when the last of them ended, at the client rate. Calls
  that failed (status 400 or above, a timeout, a cut) are never debited;
  a copy retried, abandoned, deleted or redone pays its completed calls.
  The report no longer debits: the admin sends the gateway each reported
  copy's debits so far for the apps' statements. Calls of unknown cost,
  of an app without a client or without a price wait, as reports did.
- The client's state names the last usage record its balance debited.
- The statement shows a copy debited over several syncs on one line, and
  each sync's `internal` calls as « Appels hors copie »; the CSV's first
  column is « Date ». The ledger's debits read « Débit ».
- Upgrading: the admin's store gains two tables and a column, once. At its
  first sync, the admin starts after the gateway's last usage record: the
  reports it holds then are debited by report one last time, the calls
  before are never debited, so a copy in progress then pays only its
  later calls. Deploy the gateway first: an admin of this version fails
  its syncs (`ledger sync failed`) on an older gateway, debiting nothing.
- Operator mails, to `OPERATOR_EMAIL` alone, in French: a security mail on
  each sign-in with a passkey, passkey added and recovery code used, the
  first of 15 minutes at once, the next ones together; and the gateway's
  alerts, read at each sync, the first of an hour at once, the next ones
  summed: a safety cap reached, calls of unknown usage, calls without a
  price, calls interrupted, and more than 50 calls refused within 5
  minutes, per error type. Queued in the admin's file and retried every
  30 seconds; without `SMTP_HOST`, none is queued. Upgrading: the admin's
  store gains three tables, once; no new setting. An admin of this
  version logs `gateway alerts not read` on an older gateway.
- Simpler screens (#30). « Vue d'ensemble » opens on « À traiter », then
  three figures: provider cost, « Débité (€) » (was « Facturé ») and
  margin; failed calls, calls without price and of unknown usage show
  inside « À traiter » only when there are some. « Consommation » counts
  the calls to watch instead of charting them.
- « Ajouter une app » does it all: a base name, prod and/or preprod
  ticked; each app attached, an app key with the default limits for each
  that has none, shown once in the tab, and its signing key pasted now or
  later. The signing-key dialogs say where the key comes from.
- The invoice dialog takes the amount before tax (« Montant HT ») and
  fills the credits at the client's credit price, before tax too, editable;
  left empty, the server computes them. Reminder mails say the amount is
  « HT ». The dialog says whether unpaid invoices are reminded.
- Invoice reminders can be turned off in « Réglages », journaled: none is
  queued, those queued are withdrawn; balance alerts still go
  ([ADR 0041](docs/adr/0041-invoice-reminders-the-operator-can-turn-off.md)).
- A client's page gets a « Relevés » tab, the monthly statement;
  « Registre » is now « Historique des crédits », linked from it and from
  « Facturation ». « Consommé en janvier » on its overview.
- « Grille de prix » shows the list in force, « Mettre à jour depuis
  models.dev » and the drafts to approve; drafts, the import with a commit,
  own prices and the check's details move to « Avancé »
  (`/prices/advanced`).
- The development seed gives each example app a signing key: the example
  clients can be « actifs ».
- Upgrading: invoice amounts are read as before tax, and reminder mails
  say « HT » after them: check the unpaid invoices recorded before. Invoice
  reminders stay on until turned off.

### Docs

- ADR 0040: operator mails from a durable queue, one per kind and period,
  and the gateway's alerts counted in memory. The runbook's « Alerts »,
  the threat model, GLOSSARY (« Operator mail », « Gateway alert »).

- `docs/consuming-apps.md`: every completed call is debited, `internal`
  ones included; the report says a copy is finished and debits nothing; a
  statement line's debit may grow after the report; the live balance no
  longer goes back up but by failed calls. GLOSSARY: « Debit », « Ledger
  sync » and the terms they touch. ADR 0039 amends ADR 0004, 0018, 0019,
  0020 and 0032.
- The runbook's client settings: how to set a tariff so one credit is worth
  a reference copy.
- ADR 0041 amends ADR 0021: invoice reminders the operator can turn off.
  GLOSSARY: amounts and credit prices before tax; « Reminder ». The
  runbook's clients and price list follow the new screens.

### Deploy

- Backups every hour, of both stores, kept by tiers: the newest of each
  of the last 48 hours, 30 days and 12 months (`BACKUP_KEEP_HOURLY`,
  `BACKUP_KEEP_DAILY`, `BACKUP_KEEP_MONTHLY`), in the new
  `deploy/backup-tiers.sh`, next to `deploy/backup.sh`. When
  `OFFSITE_RCLONE_DEST` is set, each backup is copied off the host with
  rclone to an S3-compatible bucket, pruned there by the same tiers but
  never younger than `OFFSITE_LOCK_DAYS` (a bucket lock that refuses
  deletes); a failed copy or listing there fails the run. When
  `HEARTBEAT_URL` is set, it is called once every backup is made and
  copied, its URL on curl's standard input. Two runs never overlap.
  `restore.sh` prints the client states, their highest version and their
  sum, for the monthly restore test
  ([ADR 0038](docs/adr/0038-hourly-backups-kept-by-tiers-with-an-off-host-copy.md)).
  Upgrading: copy `backup-tiers.sh` next to `backup.sh` (without it a
  backup fails), make the cron hourly and add the off-host and heartbeat
  settings (runbook, "Backups"). Without `BACKUP_KEEP`, the tiers replace
  the newest 14; `BACKUP_KEEP` keeps the rule before. Before an upgrade,
  copy the backup taken just before outside `BACKUP_DIR`.

### CI

- A job runs `deploy/test-backup-restore.sh` (the tiers included) and
  shellcheck on the deploy scripts, on every pull request.

## [0.4.0] - 2026-12-05

A call may ask the gateway for a region, `/eu/…`, and is served there or
refused, never elsewhere (#42, ADR 0037). Upgrading from 0.3.4: nothing to
do when `VERTEX_LOCATION` is `eu` or an EU region; see the Gateway entry.

### Gateway

- A call may ask for a region with a path prefix, `/eu/…` before any
  relayed path: the gateway sends it to its upstream in that region, or
  refuses it with `400 region_not_served` before anything is sent, never
  elsewhere. Without a prefix, nothing changes. Gemini serves the regions
  of the new optional `VERTEX_REGION_LOCATIONS` (`eu=europe-west1,…`),
  or, without it, `eu` at `VERTEX_LOCATION` when that location is in the
  EU; OpenAI and Mistral serve no region yet. In the EU means `eu` or a
  Google Cloud region in an EU member state, from an allowlist (not
  `europe-west2`, London, nor `europe-west6`, Zurich). The gateway does
  not start when `eu` points outside the EU. The `call` log line holds the
  region
  ([ADR 0037](docs/adr/0037-the-region-chosen-per-call-and-enforced-by-the-gateway.md)).
  Upgrading: nothing to do; an instance whose `VERTEX_LOCATION` is on the
  allowlist serves `/eu/genai/…` at once. `VERTEX_BASE_URL` is for tests
  only: never set it in production.

### Development

- `bun run dev` runs a fake Vertex AI too, so `/genai/…` and `/eu/genai/…`
  relay locally.

## [0.3.4] - 2026-12-05

Passkey ceremonies start before the click, so Safari accepts them on slow
links (#48). Upgrading from 0.3.3: nothing to do.

## [0.3.3] - 2026-12-05

A faster admin (versioned, cached and compressed assets, compressed pages,
indexed reads) and menus and help bubbles placed under their button in
every browser. Upgrading from 0.3.2: nothing to do.

Faster admin pages over a slow link (#41). Upgrading: nothing to do; the
admin adds an index to its file at start.

### Admin

- The stylesheet and the script are served under names that change with
  their content and kept a year by the browser: a page is one request once
  they are held, instead of three. Pages, assets and the palette's answers
  are compressed (brotli or gzip).
- The CSRF token a page holds is masked anew in every page (compressed
  pages, BREACH).
- The sidebar's balances are summed from an index; `/favicon.ico` is
  answered without rendering a page.
- The runbook says how to tell the admin's time from the network's
  ("Slow pages").

### Gateway

- A month's usage (the admin's overview, usage and apps pages) is read
  through the time index instead of scanning every usage record.

## [0.3.2] - 2026-12-05

Less text on every admin screen and visual fixes from an audit of every
screen (#37). Upgrading from 0.3.1: nothing to do.

## [0.3.1] - 2026-12-05

The USD → EUR rate comes from the ECB's daily reference rate, a manual
rate still possible (ADR 0036). Upgrading from 0.3.0: nothing to do; the
admin reads the ECB at start (see the runbook for the optional settings).

### Admin

- The USD → EUR rate comes from the ECB's daily reference rate, read at
  start and once a day, in the automatic mode; a rate set by hand switches
  to the manual mode, which the ECB no longer changes. « Réglages » shows
  each rate's source and day; « À traiter » shows a refused ECB rate and a
  rate not updated for `EXCHANGE_RATE_STALE_DAYS` (ADR 0036). New optional
  settings: `EXCHANGE_RATE_MAX_CHANGE_PERCENT`, `EXCHANGE_RATE_STALE_DAYS`,
  and `ECB_RATES_URL` for development. Upgrading: an instance with a rate
  stays manual; choose « Automatique » in « Réglages ».

## [0.3.0] - 2026-12-04

Simpler admin screens (a client page in tabs, dialogs instead of folded
forms, an apps overview) and security hardening (admin secrets from files,
a memory bound on calls in flight, calls left in flight recorded). Upgrading
from 0.2.0: read the runbook, "Upgrading" (move ADMIN_SIGNING_KEY and
SMTP_PASSWORD to files in their own secrets directory; review the new
limits' defaults).

### Gateway

- Lower defaults: `MAX_BODY_BYTES` 16 MiB (was 64 MiB) and
  `MAX_CONCURRENT_CALLS_PER_KEY` 8 (was 32), and a new
  `MAX_BYTES_IN_FLIGHT` (256 MiB) on the request bodies and JSON responses
  of every call in flight together: a body without room gets
  `429 too_many_concurrent_calls`; a response without room is relayed, its
  usage unknown (ADR 0034). Upgrading: if an app sends bodies over 16 MiB,
  raise `MAX_BODY_BYTES`, `MAX_BYTES_IN_FLIGHT` and `GATEWAY_MEM_LIMIT`
  together.
- Writes each call's usage record as `started` before sending it, replaced
  when it ends; as it starts, it marks the records a stopped gateway left
  as `interrupted`, dated then, unknown usage at the key's reserved cost in
  the live balance and the safety caps, and logs `calls interrupted` with
  the oldest start (ADR 0034).
- Reads the usage of a server-sent event stream one event at a time,
  within `MAX_BODY_BYTES` and the bytes in flight: an event past either
  stops the reading, and the call's usage is unknown (ADR 0034).

### Admin

- Reads `ADMIN_SIGNING_KEY` and `SMTP_PASSWORD` from the files that
  `ADMIN_SIGNING_KEY_FILE` and `SMTP_PASSWORD_FILE` name, as the gateway
  reads its secrets (ADR 0025). The compose mounts the admin's own secrets
  directory, `ADMIN_SECRETS_DIR` (required): see the runbook, "Upgrading".
- `/client-states/restart` needs a session and its CSRF token, as every
  other change: it no longer answers 500 without a session.

### Docs

- ADR 0035: the gateway reached over a private WireGuard-based network,
  its assumptions and the compensations it requires; the runbook's "The
  gateway on another host" and "Alerts", with a sample log watcher.

## [0.2.0] - 2026-12-04

The gateway becomes the authority on credits: it refuses a client's calls
under its blocking threshold on a live balance. Upgrading from 0.1.0: read
the runbook, "Upgrading" (give each client a price and attach its apps
before deploying; deploy the gateway and the admin together).

### Gateway

- Keeps the state each client's admin sends (balance, blocking threshold,
  client rate, apps) under a version: an older or equal version is refused
  (`409`), and so is a version too far ahead (`MAX_CLIENT_STATE_VERSION_STEP`,
  1 000 by default) or a threshold under the floor
  (`THRESHOLD_FLOOR_CREDITS`, −50 by default), each refusal logged
  (ADR 0031).
- Computes each client's live balance before each call: its last state
  less the cost of its apps' calls ended since, at its client rate, a call
  without a cost at its key's reserved cost. Strictly under the client's
  blocking threshold, every new call of its apps is refused with
  `402 credits_exhausted`, `internal` calls included; calls in flight
  finish. Without a state of the app's client, `503 balance_unknown`; an
  app attached to no client, `403 app_not_attached` (ADR 0032).
- `GET /v1/client-live-balances` on the internal API: each client's live
  balance, threshold and blocked state, for the admin's balance alerts
  (ADR 0033).
- Every relayed response carries the live balance in `X-Metered-Balance`,
  `X-Metered-Threshold`, `X-Metered-Version` and `X-Metered-As-Of`, its
  body unchanged; `GET /v1/balance` answers the same, with `blocked`.
- Upgrading: an app's calls are refused until the admin has sent its
  client's state. Before upgrading, give each client a price and attach
  its apps; deploy the gateway and the admin together, then check that
  each client's page says « À jour sur la passerelle » (runbook,
  "Upgrading").

### Admin

- A blocking threshold per client, possibly negative, never under
  `THRESHOLD_FLOOR_CREDITS`; the clients created before get 0.
- Sends each client's state to the gateway at each sync, under a version
  that goes up at each change; a change shows as pending until the gateway
  confirmed it. After a restore, « Reprendre au-dessus de la passerelle »
  restarts the versions above the gateway's (runbook, ADR 0031).
- Balance alerts follow the blocking threshold, on the live balance the
  gateway checks calls against: a low balance, a threshold reached (calls
  refused, debited or not) and credits restored (calls accepted again),
  once per crossing; the first level of each client is recorded without a
  mail. No alert goes at zero any more (ADR 0033).

### Protocol

- Published as `@iamlucasb/metered-protocol` on GitHub Packages, built to
  ES modules with type declarations, with its own version and changelog
  ([ADR 0030](docs/adr/0030-protocol-package-published-to-github-packages.md),
  [`packages/protocol/CHANGELOG.md`](packages/protocol/CHANGELOG.md)).
- The `X-Metered-*` header names, every error type the gateway answers with
  its status and body schema, `credits_exhausted`, `balance_unknown` and
  `app_not_attached` included, and the threshold, version and blocked
  state of `/v1/balance`; the gateway does not send the new ones yet.
- The client state the admin sends the gateway, versioned (ADR 0031).
- 0.3.0, published: `/v1/balance` always holds its threshold, version and
  blocked state.
- 0.4.0, not published yet: each client's live balance on the internal API
  (`clientLiveBalancesSchema`), for the admin.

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

[Unreleased]: https://github.com/iamlucasb/metered/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/iamlucasb/metered/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/iamlucasb/metered/compare/v0.3.4...v0.4.0
[0.3.4]: https://github.com/iamlucasb/metered/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/iamlucasb/metered/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/iamlucasb/metered/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/iamlucasb/metered/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/iamlucasb/metered/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/iamlucasb/metered/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/iamlucasb/metered/releases/tag/v0.1.0
