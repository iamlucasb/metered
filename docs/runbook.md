# Runbook

How to run the gateway and the admin on a Docker host managed by
[Dokploy](https://dokploy.com), next to a consuming app that Dokploy
already runs as a compose. Every value below is a placeholder: use your own
names and paths, and keep real keys and prices out of this repository.

Placeholders used here:

| Placeholder           | What                                                              |
| --------------------- | ----------------------------------------------------------------- |
| `<owner>`             | The GitHub owner the images are published under.                  |
| `<gateway-app>`       | The Dokploy app name of the gateway's compose (Dokploy shows it). |
| `<consuming-app>`     | The Dokploy app name of the consuming app's compose.              |
| `<app-network>`       | The consuming app's Docker network the gateway joins.             |
| `<gateway-container>` | The gateway's container: `<gateway-app>-gateway-1`.               |
| `<admin-container>`   | The admin's container: `<gateway-app>-admin-1`.                   |
| `<admin-origin>`      | The https address the tailnet serves the admin at.                |
| `/srv/metered`        | A host directory for the gateway's files (any root-owned path).   |

## What gets deployed

- **The images** `ghcr.io/<owner>/metered-gateway` and
  `ghcr.io/<owner>/metered-admin`, built for `linux/amd64` and `linux/arm64` by `.github/workflows/images.yml` on each version tag `vX.Y.Z`
  only (image tags `X.Y.Z`, `X.Y`, `latest` and `sha-<commit>`), once the
  CI checks and the image scan passed on that commit (ADR 0027; see
  [Releasing](#releasing)). Each image carries provenance and SBOM
  attestations and a cosign signature. Deploy tagged images only.
- **The compose** [`deploy/compose.yaml`](../deploy/compose.yaml):
  - the gateway, on the consuming app's network, with no published port and
    no Traefik label (ADR 0006), a data volume for its SQLite file
    (ADR 0007);
  - the admin, on a network it shares with the gateway's internal port
    only (ADR 0015), its own data volume, its port published on the host's
    loopback only, for `tailscale serve` (ADR 0016);
  - both with a read-only root file system, a health check on
    `/healthz`, a memory and process limit (`GATEWAY_MEM_LIMIT`, default
    `1g`; `ADMIN_MEM_LIMIT`, default `256m`) and no core dump (a dump of
    a call in flight would hold its content, ADR 0005). The gateway's limit
    must hold `MAX_BODY_BYTES` for the calls in flight; at its limit, the
    container restarts alone. On the host, keep swap off or encrypted for
    the same reason.
- **Host files**, outside the repository: the gateway's settings, a
  directory of the gateway's secrets (ADR 0025), the admin's settings, and
  the price list.

Each service is one process on one SQLite file: one replica per store.

## First deployment

### 1. Pick and check the image

New GHCR packages are private. Either make the packages
`metered-gateway` and `metered-admin` public (GitHub, Packages, Package settings), or add a
registry with a `read:packages` token in Dokploy (Settings, Registry).

Pin the image by digest, never by a moving tag. Read the digest of a
version (`docker buildx imagetools inspect ghcr.io/<owner>/metered-gateway:X.Y.Z`, the
package page on GitHub, or the `publish` job's log), then check its
signature from any machine with
[cosign](https://docs.sigstore.dev/cosign/system_config/installation/):

```sh
cosign verify ghcr.io/<owner>/metered-gateway@sha256:<digest> \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github.com/<owner>/metered/\.github/workflows/images\.yml@refs/tags/v[0-9]+\.[0-9]+\.[0-9]+$'
```

It succeeds only for an image signed by this repository's workflow on a
version tag. A version published while the workflows could not run
([ADR 0027](adr/0027-images-published-from-checked-version-tags.md),
"Exception") has no signature: check instead that the digest you pin is
the one its release notes give. An image signed from a branch (older releases published
`main`) fails it: never deploy one. Do the same for `metered-admin`. The provenance and the SBOM:
`docker buildx imagetools inspect ghcr.io/<owner>/metered-gateway@sha256:<digest> --format '{{ json .Provenance }}'`
(or `.SBOM`).

### 2. Prepare the host files

On the host, as root:

```sh
install -d -m 755 /srv/metered
install -m 600 /dev/null /srv/metered/gateway.env
install -m 600 /dev/null /srv/metered/admin.env
install -m 644 /dev/null /srv/metered/price-list.json
# The gateway's secrets: readable by the container's group (65532) only.
install -d -m 750 -o root -g 65532 /srv/metered/secrets
install -m 440 -o root -g 65532 /dev/null /srv/metered/secrets/openai-api-key
install -m 440 -o root -g 65532 /dev/null /srv/metered/secrets/mistral-api-key
install -m 440 -o root -g 65532 /dev/null /srv/metered/secrets/google-service-account.json
```

Create only the secret files of the providers you use. Write each secret
into its file with an editor, never on a command line (it would stay in
the shell's history).

The admin signs its requests to the gateway with an Ed25519 key pair
(ADR 0015). Make one on any machine with a checkout of this repository, or
with the admin's image
(`docker run --rm --entrypoint bun ghcr.io/<owner>/metered-admin@sha256:<digest> apps/admin/src/signing-key-cli.ts`):

```sh
bun run admin:signing-key
```

It prints `ADMIN_SIGNING_KEY=…` (secret) and `ADMIN_PUBLIC_KEY=…`
(public). Copy each line straight into its file below, then clear the
terminal; never paste the private key anywhere else.

- `secrets/`: each provider secret in its own file: the OpenAI key, the
  Mistral key, the whole JSON key of the service account. The compose
  mounts the directory read-only at `/run/secrets/metered`. They never
  enter the image, the repository, Dokploy or the container's environment
  (`docker inspect` does not show them).
- `gateway.env`: the settings of
  [`apps/gateway/.env.example`](../apps/gateway/.env.example), with each
  secret named by its `_FILE` variable, for instance
  `OPENAI_API_KEY_FILE=/run/secrets/metered/openai-api-key`,
  `MISTRAL_API_KEY_FILE=/run/secrets/metered/mistral-api-key` and
  `GOOGLE_SERVICE_ACCOUNT_JSON_FILE=/run/secrets/metered/google-service-account.json`.
  Docker reads it as root at start. Leave `DATA_DIR`, `PRICE_LIST_PATH` and
  `PORT` out: the compose sets them, with `INTERNAL_PORT` and
  `INTERNAL_HOST`. Add the `ADMIN_PUBLIC_KEY=…` line: without it the
  gateway serves no internal API, and the admin cannot read it.
- `admin.env`: the settings of
  [`apps/admin/.env.example`](../apps/admin/.env.example):
  `ADMIN_SIGNING_KEY=…`, and `ADMIN_ORIGIN=<admin-origin>`, the address you
  will open (see [The admin](#the-admin)). Passkeys are bound to that
  address: changing it later means enrolling them again. Leave `DATA_DIR`,
  `PORT` and `GATEWAY_INTERNAL_URL` out: the compose sets them.
- `price-list.json`: see [Filling the price list](#filling-the-price-list).
  The container's user (65532) reads it, hence mode 644; it holds no
  secret.

### 3. Find the consuming app's network

Dokploy runs a compose with its app name as the compose project, so a
network `private` declared in the consuming app's compose is the Docker
network `<consuming-app>_private`, and the default one is
`<consuming-app>_default`. With Dokploy's "Isolated deployment" turned on,
the network is named `<consuming-app>`. Check on the host:

```sh
docker network ls --filter name=<consuming-app>
docker network inspect <app-network> --format '{{ range .Containers }}{{ .Name }} {{ end }}'
```

Pick the network the calling service (the one that makes the AI calls) is
on. The gateway can reach, and be reached by, every container of that
network: prefer a network that holds the app's services only.

### 4. Create the compose in Dokploy

1. In the project of your choice: Create Service, Compose.
2. Source: "Raw" with the content of `deploy/compose.yaml` at the version
   you deploy; or this repository (Git, that version's tag), compose path
   `./deploy/compose.yaml`. Never a branch: a push would change what runs.
3. Environment:

   ```sh
   METERED_GATEWAY_IMAGE=ghcr.io/<owner>/metered-gateway@sha256:<digest>
   METERED_ADMIN_IMAGE=ghcr.io/<owner>/metered-admin@sha256:<digest>
   GATEWAY_ENV_FILE=/srv/metered/gateway.env
   GATEWAY_SECRETS_DIR=/srv/metered/secrets
   ADMIN_ENV_FILE=/srv/metered/admin.env
   PRICE_LIST_FILE=/srv/metered/price-list.json
   APP_NETWORK=<app-network>
   ADMIN_PORT=8090
   # Optional: GATEWAY_MEM_LIMIT=1g, ADMIN_MEM_LIMIT=256m
   ```

4. No domain, and leave "Isolated deployment" off: neither service has a
   route from outside.
5. Deploy.

The consuming app's network must exist first. If the consuming app's stack
is ever removed and created again, its network is new: redeploy the
gateway.

### 5. Check it

```sh
docker ps --filter name=<gateway-container> --format '{{ .Status }} {{ .Ports }}'
docker logs <gateway-container> 2>&1 | head -n 5
```

- The status says `healthy`, and the ports column only shows `8080/tcp`,
  with no `0.0.0.0:` or `[::]:` binding: nothing is published on the host.
- The first log line is `gateway started`, with the price list version,
  `pricesToConfirm`, `internalPort: 8081` (the admin's API is up; an
  `internal API not started` line says why it is not), and `true` for each
  configured provider. A missing or
  invalid setting stops the gateway with `gateway not started`, naming the
  variable.
- From the consuming app's calling container, `http://metered-gateway:8080/healthz`
  answers `ok` (for example `docker exec <calling-container> wget -qO- http://metered-gateway:8080/healthz`,
  or the same with `curl -s`, `bun -e` or `node -e` and `fetch`, whatever
  the image has).
- From outside the host, nothing answers: no domain points at the
  gateway, and port 8080 of the host's public address is closed.
- `docker ps --filter name=<admin-container> --format '{{ .Status }} {{ .Ports }}'`
  says `healthy` and `127.0.0.1:8090->8090/tcp`: bound to the loopback,
  never `0.0.0.0`. Its first log line is `admin started`.

## Creating an app key

One key per consuming app and per environment (ADR 0006, ADR 0014). Create
it in the admin, on its client's page, « Apps », « Générer une clé d'app »
(the key is shown once; an app not attached to a client: « Apps », « Toutes
les clés d'app »), or, without the admin, with the command. The image has no shell: run the command with
`docker exec`, not in a terminal.

```sh
docker exec <gateway-container> bun apps/gateway/src/key-cli.ts add <consuming-app>-<environment>
docker exec <gateway-container> bun apps/gateway/src/key-cli.ts list
```

`add` prints the key once; only its hash is stored. Put it straight into
the consuming app's `AI_GATEWAY_KEY` (Dokploy, the consuming app's
Environment); never paste it into a ticket or a chat. If the command ran in
a place that keeps its output (a scheduled task's log), delete that log.

Then set the key's limits (ADR 0024): what it may spend over the last 24
hours and the last 30 days, the worst-case cost reserved per call, and the
operations and models the app uses. A key never given limits has the
defaults (20 USD a day, 200 USD over 30 days, 1 USD reserved per call,
every operation, every priced model); fit them to the app. The admin sets
them with « Limites » next to the key (on its client's « Apps » tab, or in
« Apps »), after a passkey check, journaled; or from the console:

```sh
docker exec <gateway-container> bun apps/gateway/src/key-cli.ts limits <id>
docker exec <gateway-container> bun apps/gateway/src/key-cli.ts limits <id> \
  --cap-per-day 15 --cap-per-30-days 150 --reserved-cost 0.50 \
  --operations openai/responses,mistral/ocr \
  --models openai/<model>,mistral/<ocr-model>
```

Amounts are USD, at most six decimals. `--operations all` and
`--models all` lift a list; `--unpriced-models allowed` lets the key use a
model missing from the price list (recorded without a cost, counted at the
reserved cost). A call over a cap gets `429 safety_cap_reached` and leaves
a `safety cap reached` line (app, key id, window) in the gateway's log;
each change of limits leaves an `app key limits set` line. « Apps »
shows each key's spend against its caps, and « À traiter » lists a key at
its cap. Set budgets and limits at each provider as well: the safety cap is
a guard, not the only one.

Rotation, every 90 days and at once on any doubt: add a new key, set its
limits, switch the app to it, then `revoke <id>` the old one. A revocation
takes effect at once.

Every key added or revoked, from the admin or the command, leaves an
`app key added` or `app key revoked` line in the gateway's log (key id,
app, `origin`: `internal-api` or `cli`; never the key). A line you did not
expect is an incident: revoke that key.

## Rotating secrets

Every 90 days, and at once on any doubt (ADR 0025):

- **Provider keys and the service account key.** Create the new key at the
  provider, write it over its file in `/srv/metered/secrets`, redeploy the
  compose, check `gateway started` and a few `call` lines, then delete the
  old key at the provider.
- **The admin's key pair.** See
  [Rotating the admin's key pair](#rotating-the-admins-key-pair): the
  gateway accepts both public keys during the switch.
- **App keys.** See [Creating an app key](#creating-an-app-key).
- **An app's signing key.** Register the new public key next to the old
  one (its client's « Apps » tab, « Ajouter une clé de signature »), switch
  the app to the new private key, then revoke the old one: both are
  accepted meanwhile.

## Filling the price list

Start from
[`apps/gateway/prices/price-list.example.json`](../apps/gateway/prices/price-list.example.json)
and follow [the gateway README](../apps/gateway/README.md#price-list):

1. List every model the consuming app calls, with the id the provider
   reports (the `model` of the response for OpenAI and Mistral, dated
   snapshots under `aliases`; the model of the path for Gemini).
2. Copy each price by hand from the provider's official pricing page, in
   USD: per million tokens (`input`, `output`, `cachedInput` or
   `cacheWrite`), or per page for OCR (`perUnit`); a higher price above a
   prompt size goes in `tiers`. Check the region and the tier the app
   really uses, and write the region in `region` (for Vertex AI: the
   location, `VERTEX_LOCATION`). Later versions can be drafted from
   models.dev in the admin ([Updating the price list](#updating-the-price-list-mettre-à-jour-la-grille)).
3. Set `source` to the page and `checkedOn` to the day you read it. Keep
   `toConfirm: true` until an invoice confirms the price.
4. Give the file a new `version`, write it to `/srv/metered/price-list.json`
   and redeploy the gateway. The gateway keeps every list it receives and
   prices with the latest: at start, the file's list when its version is
   new (`price list activated`, `origin: file`), else the one last
   approved in the admin. A file that reuses a version with other prices
   stops the gateway. The `gateway started` line shows the version in
   force.

A call to a model missing from the list is still relayed and recorded
without a cost, and logged as `price missing`. A call whose usage the
gateway could not read in full (a success without usage, a call cut before
its end) is also recorded without a cost, and logged as `usage unknown`
(ADR 0022).

## Updating the price list (« Mettre à jour la grille »)

The operator's list stays the reference: models.dev only drafts and
alerts, and nothing changes a price without your approval
([ADR 0028](adr/0028-models-dev-as-an-aid-to-the-price-list.md)).

1. **Draft.** In « Grille de prix », « Importer un brouillon depuis
   models.dev »: leave the commit empty for the latest, or paste a full
   commit hash (40 characters) to pin an older one. Add models the list
   does not hold yet, one per line, as `provider/model@region` (for example
   `gemini/<model-id>@eu`). From the server instead:

   ```sh
   docker exec <admin-container> bun apps/admin/src/prices-cli.ts \
     --commit <40-character commit> --add gemini/<model-id>@eu
   ```

   It prints the same differences and records the draft in the admin.
2. **Read the draft.** Each model shows, field by field, the price in
   force, models.dev's, yours and the one proposed, with the change in
   percent: `nouveau`, `modifié`, `absent du catalogue` (the price in force
   is kept). Notes name what models.dev could not resolve or the list
   cannot hold (an unknown region, cache storage, web search); a dated
   change it announces shows with its date.
3. **Check on the official page.** For every changed price, open the
   provider's official pricing page. A wrong or doubtful price: « Fixer ce
   prix moi-même », with the official page, the day you read it and a note.
   Your price wins over models.dev on this import and every later one; it
   is listed under « Vos prix » until you remove it. A price per page (OCR)
   is always yours: models.dev has none. A price taken from models.dev
   stays « à confirmer » until you have set it yourself.
4. **Approve.** « Approuver » asks for a passkey check if the last one is
   older than 15 minutes. The draft becomes version `YYYY-MM-DD.N`, active
   on the gateway at once (its log: `price list activated`,
   `origin: internal-api`), and the audit log records it. A draft made
   before another approval is « périmé »: import again. « Brouillon de mes
   prix seuls » drafts your prices without reading models.dev.
5. **The daily check.** Once a day the admin compares the version in force
   with the latest models.dev commit. A price that differs, or a dated
   change announced, appears in « À traiter » on the overview and under
   « Contrôle models.dev », and is mailed to `OPERATOR_EMAIL` when mail is
   set up and the differences changed. Your own prices are never raised.
   « Contrôle de la grille impossible »: GitHub could not be read (its
   limit for anonymous calls, the network), or the gateway did not answer
   (an admin started before it, as a deployment may do); nothing changed,
   the check is tried again within the hour, or « Contrôler maintenant ».

The admin reaches `raw.githubusercontent.com` and `api.github.com` over
https for this, and nothing else of GitHub. The official page, then the
invoice ([Monthly check](#monthly-check-against-the-invoices)), settle any
disagreement with models.dev.

## Switching a consuming app to the gateway

Only the consuming app's settings change. For an app that chooses a route
per provider family with these settings (as the client library of the
consuming apps does), in the environment of the service that makes the AI
calls:

```sh
AI_GATEWAY_URL=http://metered-gateway:8080
AI_GATEWAY_KEY=<the key from key-cli add>
OPENAI_ROUTE=gateway
GEMINI_ROUTE=gateway
MISTRAL_ROUTE=gateway
```

- Switch one family at a time if you prefer: a family left on its direct
  route keeps working as before.
- **Keep the direct provider keys in the app's settings**: they are the
  reserve for switching back.
- The app sends `X-Copy-Ref` and `X-Attempt-Ref` on each call of a copy
  (ADR 0012); calls without them are metered under the `internal` ref.
- Redeploy the app, then watch the gateway's `call` lines:

  ```sh
  docker logs -f <gateway-container> 2>&1 | grep '"msg":"call"'
  ```

  Each holds the app, the refs, the provider, the model, the status,
  `usageFound` (the provider's usage counters were read), `usageUnknown`
  (the provider may have billed more than was read), the counters and
  `costMicroUsd`. A `price missing` line names a model to add to the price
  list; a `call refused` line with a `400` and a reason such as
  `unsupported_option` or `unsupported_tool` names an option the gateway
  refuses because it hides the usage or has no price (ADR 0022).

## Switching back to the direct routes

If the gateway is down for long, or a family misbehaves through it
(ADR 0008), set that family's route back to its provider in the consuming
app's settings and redeploy the app:

```sh
OPENAI_ROUTE=openai     # or the app's direct route name
GEMINI_ROUTE=vertex
MISTRAL_ROUTE=mistral
```

(with that client library, an empty or absent variable also means the
direct route). The app then uses its direct keys again.

Calls on a direct route are **not metered by the gateway**: write down
when (UTC) each family left the gateway and when it came back, so the
monthly check can account for the gap, and so the app's own cost measure is
used for those copies. Switch back to the gateway the same way once it is
healthy.

## Monthly check against the invoices

When the providers' invoices for a month arrive:

```sh
docker exec <gateway-container> bun apps/gateway/src/usage-cli.ts --month YYYY-MM
```

It prints, per provider and model, the calls, the calls without a price,
the calls with unknown usage, the counters and the cost in USD, the
totals, and the price list versions used. Then follow
[the gateway README](../apps/gateway/README.md#monthly-check-against-the-invoices):
set each provider's total against its invoice (UTC month), and explain any
gap with the calls without a price, the calls with unknown usage (the
provider may have billed them in full), the prices and their sources, and
the direct-route windows. Once an invoice confirms a price, set its
`toConfirm` to `false`.

## Backups

[`deploy/backup.sh`](../deploy/backup.sh) takes a consistent snapshot of
each SQLite file (the gateway's and, with `ADMIN_DB`, the admin's) while
the services run (`VACUUM INTO`, never a copy of a
file in WAL mode), checks it, encrypts it with [age](https://age-encryption.org)
to your public key(s), and keeps the newest `BACKUP_KEEP` (default 14).

Once:

1. On a machine you trust, **not the server**: `age-keygen -o gateway-backup.key`.
   Keep that private key offline (paper, or a hardware key); it is the only
   way to read the backups. Note its public key (`age1…`).
2. On the host, as root: install `sqlite3` and `age` (`apt install sqlite3 age`
   on Debian or Ubuntu), copy `deploy/backup.sh` to `/srv/metered/`, and
   write the public key, one per line, to `/srv/metered/backup-recipients.txt`.
   Add a second recipient (a second key kept elsewhere) if you want two ways
   to restore.
3. Find the data volumes: `docker volume inspect <gateway-app>_gateway-data --format '{{ .Mountpoint }}'`,
   and the same for `<gateway-app>_admin-data`.
4. Run it every night as root, for example with cron:

   ```sh
   GATEWAY_DB=<mountpoint>/gateway.sqlite
   ADMIN_DB=<admin mountpoint>/admin.sqlite
   BACKUP_DIR=/srv/metered/backups
   AGE_RECIPIENTS_FILE=/srv/metered/backup-recipients.txt
   17 3 * * * root /srv/metered/backup.sh
   ```

   (in `/etc/cron.d/metered-backup`, with the four variables above the
   job line). It writes `gateway-<time>.sqlite.age` and
   `admin-<time>.sqlite.age`.

5. Copy `BACKUP_DIR` off the host (an object store, another machine): a
   backup on the same disk does not survive the disk. The files are
   encrypted; the copy needs no other protection. Make a missed backup
   visible, for example with a heartbeat pinged after `backup.sh` succeeds.

## Restoring a backup

[`deploy/restore.sh`](../deploy/restore.sh) decrypts a backup into a new
file and checks it: integrity, the tables of a gateway or an admin store,
and their counts. It never overwrites a file.

**Test a restore every month**, without touching the running gateway, on
the machine that holds the private key or on the host with the key typed
in:

```sh
AGE_IDENTITY_FILE=- ./restore.sh gateway-<time>.sqlite.age /tmp/restore-test.sqlite < gateway-backup.key
```

It prints the number of app keys and usage records and the time of the
last record: compare them with the live gateway (`key-cli list`,
`usage-cli`). For an admin backup it prints the passkeys, the audit log
entries and the last one: compare with « Sécurité » and « Journal ». Then
delete the test file.

**To put a backup back** under the gateway:

1. Restore and check it into a new file next to the store, on the host:
   `AGE_IDENTITY_FILE=- ./restore.sh <backup> <mountpoint>/gateway.restored.sqlite`
   (paste the private key on standard input; it never touches the disk).
2. Stop the gateway (Dokploy: Stop). Switch the consuming apps to their
   direct routes first if the stop will last.
3. In `<mountpoint>`: move `gateway.sqlite`, `gateway.sqlite-wal` and
   `gateway.sqlite-shm` aside (keep them until the restore is checked), then
   `mv gateway.restored.sqlite gateway.sqlite` and
   `chown 65532:65532 gateway.sqlite`.
4. Start the gateway; check `gateway started` and `key-cli list`.

The admin's store goes back the same way: stop the admin, and use
`admin.sqlite` instead of `gateway.sqlite`. Then open « Journal »: the
chain must hold. Passkeys enrolled and actions taken after the backup are
lost from it.
The gateway then holds client states of versions the restored admin never
gave: the admin sends none of them until you resynchronise
([Resynchronising the client states](#resynchronising-the-client-states)).

Usage records written after the backup are lost; the `call` lines of the
gateway's logs for that window still hold their metadata, so they can be
re-entered by hand. Keys added after the backup must be added again.
The gateway may go back alone: the reports it records afterwards never get
the id of a report the admin already holds (ADR 0019), so they are debited.
Copies reported after the backup are lost from its store and from the
apps' statements, not from the admin's ledger, which keeps their debits.
If the overview lists « rapport(s) de la passerelle en conflit » (`gateway
reports in conflict` in the admin's log), the two stores disagree on some
reports: none of them is debited; compare the gateway's and the admin's
`consumption_reports` before going on.
A gateway put back alone holds older client states: the admin sends the
current ones again at its next sync, unless its versions are now more than
`MAX_CLIENT_STATE_VERSION_STEP` ahead; then resynchronise as below.

## Upgrading

1. Read the changes between the running commit and the new one (the
   commits of `main`, or the release notes of a tag), the ADRs they touch,
   and `apps/gateway/.env.example` for new settings.
2. Read the new version's digest and verify its signature (first
   deployment, step 1).
3. Take a backup (`backup.sh`) just before.
4. In Dokploy, set `METERED_GATEWAY_IMAGE` and `METERED_ADMIN_IMAGE` to
   the new digests and redeploy,
   at a quiet time: the gateway lets calls in flight end before it stops
   (up to `stop_grace_period`), and the consuming apps get errors until the
   new container is healthy.
5. Check `gateway started`, `admin started`, the health status, and a few
   `call` lines.

To go back, redeploy the previous digest. If the new version changed the
store's schema, restore the backup of step 3 as well.

A version that changes the signed requests (ADR 0026) needs the gateway and
the admin deployed together, and the consuming apps' signer updated before
they report to the new gateway.

From a gateway that does not refuse calls on the live balance (0.1.0) to
one that does (ADR 0032): the gateway refuses every app whose client has
no state yet (`503 balance_unknown`). Before upgrading, give each client a
price and attach its apps in the admin. Deploy the gateway and the admin
together: the admin sends the states at its first sync, within 30 seconds;
check that each client's page says « À jour sur la passerelle ».

## Releasing

Only version tags publish images (ADR 0027). Once, in the repository's
settings:

- Environments: create `release`; under deployment branches and tags,
  allow the tag pattern `v*` only; add yourself as required reviewer if you
  want to approve each publication.
- Rules: protect the tags `v*` (creation by you only, no update or
  deletion).

For each release, on a `main` whose CI is green, and whose
[`CHANGELOG.md`](../CHANGELOG.md) and `package.json` versions name the
new version (a pull request of its own):

```sh
git tag -a vX.Y.Z -m "vX.Y.Z"
git push origin vX.Y.Z
```

The images workflow runs the CI checks and the image scan again on that
commit, then publishes and signs the images. While the workflows cannot
run, the maintainer publishes from a clean clone of the tag instead, after
the same checks, without a signature, and gives the digests in the release
notes (ADR 0027, "Exception"). A failed check or a
vulnerability with a fix stops it: fix it on `main` and tag a new
version. The version's section of `CHANGELOG.md` is its release notes.

### Publishing the protocol package

`@iamlucasb/metered-protocol` has its own version (ADR 0030). On a `main`
whose CI is green, and whose `packages/protocol/package.json` and
[`packages/protocol/CHANGELOG.md`](../packages/protocol/CHANGELOG.md) name
the new version, from a clean clone, with a token that may write packages:

```sh
bun install --frozen-lockfile --ignore-scripts
cd packages/protocol
bun run build && npm pack --dry-run   # dist/, LICENSE, README.md, package.json only
npm publish          # builds dist/ first (prepublishOnly)
```

## The admin

The admin has no Traefik label and no public port: the compose publishes
it on the host's loopback only (`127.0.0.1:<ADMIN_PORT>`), and the host
serves it to the operator's tailnet with
[Tailscale Serve](https://tailscale.com/kb/1312/serve), never Funnel.

### Serving it on the tailnet

On the host, as root:

```sh
tailscale serve --bg --https=443 http://127.0.0.1:8090
tailscale serve status
```

`serve status` shows the https address: it is `<admin-origin>`, the
`ADMIN_ORIGIN` of `admin.env` (redeploy if you change it). Restrict the
host's port 443 to the operator's devices with the tailnet's access rules,
and turn on Tailnet Lock if you can. Open the admin at that https address
only: plain http is refused outside localhost.

### First sign-in

1. On the host, make a setup token (valid 30 minutes, once):

   ```sh
   docker exec <admin-container> bun apps/admin/src/setup-cli.ts
   ```

2. Open `<admin-origin>`: it shows « Première mise en service ». Paste the
   token, name the passkey, and enrol it with Bitwarden, Touch ID, or a
   security key. The passkey must verify you (unlock, fingerprint, PIN).
3. Ten **recovery codes** appear once. Write them down or print them and
   keep them offline, away from the vault that holds the passkey. Each
   works once.
4. In « Sécurité », enrol a **second passkey** with another provider (for
   example Bitwarden and the Apple keychain): losing one does not lock you
   out.
5. In « Journal », note the head (number and hash) somewhere off the
   server, and again from time to time (ADR 0017).

`admin:setup` refuses once a passkey is enrolled. A lost passkey: sign in
with a recovery code (every other session ends), enrol a new passkey,
remove the lost one, and generate new codes if few are left. Both lost:
there is no console recovery yet; stop the admin, move `admin.sqlite`
aside (keep it: it holds the audit log) and start over with
`admin:setup`.

### Day to day

- A session lasts 12 hours. Creating or revoking an app key, adding or
  removing a passkey and replacing the recovery codes ask for a passkey
  check if the last one is older than 15 minutes.
- « Consommation » exports the month as `usage:summary` prints it, for the
  monthly check against the invoices.
- « Grille de prix » shows the version in force on the gateway, the
  drafts, your own prices and the last models.dev check; see
  [Updating the price list](#updating-the-price-list-mettre-à-jour-la-grille).
  Approving a draft asks for a recent passkey check too.
- `gateway unavailable` in the admin's logs with `status 401`: the gateway
  does not know the admin's public key (`ADMIN_PUBLIC_KEY`), or the two
  halves are not from the same pair.

### Clients and credits

The admin holds the clients and their credit ledger
([ADR 0020](adr/0020-the-admin-holds-the-credit-ledger.md)). Invoices are
issued in the e-invoicing platform; the admin only records their
references.

1. **Mail.** Put the SMTP settings in `admin.env` (`SMTP_HOST`,
   `SMTP_PORT`, `SMTP_SECURITY`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM`,
   `OPERATOR_EMAIL`; see `apps/admin/.env.example`) and redeploy. In
   « Réglages », set the name that signs the mails to clients, and send a
   test mail. Without them, reminders wait in the queue.
2. **Rate.** In « Réglages », set the USD → EUR rate. It applies to the
   copies reported from then on; change it when you decide to, the history
   stays.
3. **Client.** In « Clients », « Nouveau client »: name, contact mail,
   tariff (credit price, multiple of real cost) and thresholds (alert,
   blocking), prefilled with the latest client's values, or with
   fictitious ones before the first: change them. The alert threshold must
   be above the blocking one, so a mail always warns before calls are
   refused. Its page opens on « Vue d'ensemble », whose « Ce qui manque » lists what
   the client still lacks to make calls, each item with a link to where to
   fix it; it turns green once nothing does. Everything below is done from
   the client's page.
4. **Settings.** « Paramètres »: its tariff (credit price, multiple of real
   cost), its blocking and alert thresholds and its contact details, saved
   with one « Enregistrer »; an example works a copy of 0,10 USD through
   the tariff and rate in force, in credits and euros. The blocking threshold may be negative, an
   overdraft, down to `THRESHOLD_FLOOR_CREDITS` (−50 credits by default;
   set the same value in `admin.env` and `gateway.env`). A new tariff
   applies to the copies reported from then on; « Historique » lists the
   earlier ones.
5. **Apps and keys.** « Apps », « Ajouter une app »: the app's name (one per
   environment, such as `<consuming-app>-prod`), typed once; the app is
   attached to the client. Then, on that app: « Générer une clé d'app »
   (shown once at the top of the tab: put it straight into the app's
   `AI_GATEWAY_KEY`; reloading the page neither shows it again nor makes
   another one), its
   « Limites » (see [Creating an app key](#creating-an-app-key)), and
   « Ajouter une clé de signature »: the consuming app makes an Ed25519
   key pair and keeps the private half; paste its public half. Then the
   app reports its copies and reads its balance
   ([`consuming-apps.md`](consuming-apps.md)). A report of an app with no
   client, or with no price or rate in force at its time, waits and is
   shown at the top of « Vue d'ensemble ». An app's AI calls are refused
   until its client's state, with its price, reaches the gateway.
   « Apps » in the sidebar lists every app with its client, its active
   keys, its last call and whether it is ready.
6. **Invoice.** « Facturation »: issue the invoice in the platform, then
   « Enregistrer une facture » with its number, date, amount and credits:
   the credits are granted at once. Mark it paid when the money arrives; unpaid, reminders go at
   30, 45 and 60 days, copied to `OPERATOR_EMAIL`.
7. **Corrections.** A copy debited by mistake: « Registre », « Rembourser »,
   with a note. Any other correction, credits offered included:
   « Autre opération », « Ajuster le solde », with a note. Credits paid
   back in money, or an invoice recorded by mistake or cancelled: issue the
   credit note in the platform, then « Autre opération », « Enregistrer un
   avoir » (or « Annuler par un avoir » on the invoice: the same dialog),
   naming the invoice it cancels, in full or in part: it is no longer due
   nor reminded, and its credits leave the balance (ADR 0029).
8. **Each month.** « Relevé mensuel » of each client: the copies, their
   real cost in euros and credits, exportable as CSV, and the margin of the
   month.

**The client's state on the gateway**
([ADR 0031](adr/0031-versioned-client-states-sent-to-the-gateway.md)).
Each change of a client (an invoice, a debit, a refund, an adjustment, a
credit note, its blocking threshold, its price, the exchange rate, its
apps) gives its state a new version, sent to the gateway at the next sync.
The client's « Ce qui manque » says « En attente de la passerelle » until
the gateway confirmed that version: the change applies on the gateway only then. A
client without a price, or before the first exchange rate, has no state.
`client states refused by the gateway` in the admin's logs, and on the
client's page: either the blocking threshold is under the gateway's floor
(correct it, or align `THRESHOLD_FLOOR_CREDITS` on both services), or the
gateway holds versions the admin cannot follow (resynchronise, below). The
gateway logs each refusal (`client state refused`, with the versions and
a reason).

**Refused calls**
([ADR 0032](adr/0032-the-gateway-refuses-calls-under-the-threshold-on-a-live-balance.md)).
The gateway refuses every new AI call of a client's apps once its live
balance (its last state, less the cost of its apps' calls since) is under
its blocking threshold: `call refused` with `credits_exhausted` in the
gateway's logs, `402` to the app. To let them through again, record an
invoice, an adjustment or a lower threshold, and wait for « À jour sur la
passerelle ». `balance_unknown` (`503`): no state of the app's client has
reached the gateway yet (no price, no exchange rate, or the admin has not
synced). `app_not_attached` (`403`): attach the app to its client.
While the admin is down, the gateway sums at each call every call of the
client since its last confirmed state: a long outage, with apps still
calling, makes each call's check a little slower (watch the latency the
apps see; `durationMs` of the `call` lines starts after the check). Bring the admin back; its first sync confirms new
states and the sums start again from them.

Copies « au coût incomplet » on a client's page: some of their calls used
a model missing from the price list. Add the model to the price list (the
next copies are priced), then either « Débiter au coût connu » (the unknown
part stays your cost) or leave them waiting.

`ledger sync failed` in the admin's logs: the admin could not read or
write the gateway's internal API; debits wait and the apps keep the last
balance. `debits refused by the gateway`: the gateway already holds other
amounts for some reports (one side restored from a backup, most likely);
nothing was overwritten, compare the two stores before going on. `mail not sent` with a code: the SMTP server refused or was out of
reach; the reminder is retried every 30 seconds.

### Resynchronising the client states

After the admin was put back from a backup, its client states are older
than those the gateway holds, and a client's page says « La passerelle
détient la version … »: the admin sends nothing for that client until you
resynchronise. The same happens after a gateway put back from a backup far
older than the admin, or if a version was forged with the admin's key.

1. Find out why. A restore you made: go on. Neither side restored: treat
   the admin's signing key as leaked first (rotate it, below), then go on.
2. Check the balances the admin will send: the restored ledger lacks the
   movements recorded after its backup. Record again the invoices, credit
   notes and adjustments made since (from the e-invoicing platform and
   your notes); debits come back from the gateway's reports by themselves.
3. On the client's page, « Reprendre au-dessus de la passerelle », after
   a passkey check: every client's version restarts one above the
   gateway's, the restart is journaled (« Versions des clients reprises au-
   dessus de la passerelle »), and the next sync sends every state. Check
   that each client's page then says « À jour sur la passerelle ».

### Rotating the admin's key pair

Every 90 days, and at once if `admin.env` may have leaked:

1. Make a new pair (`admin:signing-key`).
2. In `gateway.env`, set both public keys, the old one first:
   `ADMIN_PUBLIC_KEY=<old public key>,<new public key>`. Redeploy: the
   gateway accepts either.
3. In `admin.env`, replace `ADMIN_SIGNING_KEY` with the new private key.
   Redeploy, and check that the admin reads the gateway.
4. In `gateway.env`, keep only the new public key. Redeploy.

On a leak, skip the overlap: set the new public key alone at step 2.
