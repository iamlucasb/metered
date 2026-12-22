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
    must hold about three times `MAX_BYTES_IN_FLIGHT` (ADR 0034); at its
    limit, the container restarts alone, and the calls it had in flight
    are recorded as interrupted when it starts again. On the host, keep
    swap off or encrypted for the same reason.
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
# The admin's secrets, in a directory of their own: the gateway never sees
# them, nor the admin the gateway's.
install -d -m 750 -o root -g 65532 /srv/metered/admin-secrets
install -m 440 -o root -g 65532 /dev/null /srv/metered/admin-secrets/admin-signing-key
install -m 440 -o root -g 65532 /dev/null /srv/metered/admin-secrets/smtp-password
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
(public). Copy the private key, without `ADMIN_SIGNING_KEY=`, into
`admin-secrets/admin-signing-key`, and the public line into `gateway.env`
(below), then clear the terminal; never paste the private key anywhere
else.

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
- `admin-secrets/`: the admin's private key and, if you send mail, the
  SMTP password, each in its own file. The compose mounts the directory
  read-only at `/run/secrets/metered` in the admin's container only.
- `admin.env`: the settings of
  [`apps/admin/.env.example`](../apps/admin/.env.example):
  `ADMIN_SIGNING_KEY_FILE=/run/secrets/metered/admin-signing-key` (and
  `SMTP_PASSWORD_FILE=/run/secrets/metered/smtp-password` with mail), and
  `ADMIN_ORIGIN=<admin-origin>`, the address you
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
   ADMIN_SECRETS_DIR=/srv/metered/admin-secrets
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

## The gateway on another host

By default the gateway runs on the consuming app's host, on its Docker
network (ADR 0006). If it must run on a host of its own, the app reaches it
over a private WireGuard-based network (a tailnet, for instance), with
every compensation of
[ADR 0035](adr/0035-the-gateway-reached-over-a-private-wireguard-network.md):
leave any one out and keep the gateway on the app's host.

Placeholders: `<gateway-port>`, a free port of the gateway's host;
`<gateway-private-address>` (and `<gateway-private-name>`), the gateway
host's address (and name) on the private network; `<private-range>`, the
private network's address range (`100.64.0.0/10` on a tailnet);
`<tunnel-interface>`, the network's interface on the app's host
(`tailscale0` on a tailnet).

1. **A network of its own for `APP_NETWORK`.** On the gateway's host,
   `docker network create metered-app`, and `APP_NETWORK=metered-app`:
   nothing else joins it.
2. **The gateway's port, on the loopback only.** In your copy of the
   compose, publish it under a port you set explicitly (no default):

   ```yaml
   services:
     gateway:
       ports:
         - "127.0.0.1:${GATEWAY_PORT:?}:8080"
   ```

   and `GATEWAY_PORT=<gateway-port>` in the compose's environment.
3. **Forward it to the private network, never to the Internet.** On a
   tailnet, as root on the gateway's host:

   ```sh
   tailscale serve --bg --tcp=<gateway-port> tcp://127.0.0.1:<gateway-port>
   tailscale serve status    # only the forwards you set
   tailscale funnel status   # nothing: no public funnel
   ```

   Optional TLS: a TLS-terminated forward
   (`--tls-terminated-tcp=<gateway-port>` on a tailnet) lets the app call
   `https://<gateway-private-name>:<gateway-port>`; check that a call of
   several minutes stays open before relying on it. Remove any forward you
   no longer use.
4. **Access rules: the app's host alone on that port.** Tag the app's host
   and the gateway's host (never a person's device), and let only the
   app's host reach `<gateway-port>`; the gateway's host reaches no other
   node; SSH and the admin's port are for the operator's devices only. On
   a tailnet, with fictitious tag and group names:

   ```json
   {
     "tagOwners": {
       "tag:metered-gateway": ["group:operator"],
       "tag:app-host": ["group:operator"]
     },
     "acls": [
       { "action": "accept", "src": ["tag:app-host"], "dst": ["tag:metered-gateway:<gateway-port>"] },
       { "action": "accept", "src": ["group:operator"], "dst": ["tag:metered-gateway:22,443"] }
     ],
     "tests": [
       { "src": "tag:app-host", "accept": ["tag:metered-gateway:<gateway-port>"], "deny": ["tag:metered-gateway:22"] },
       { "src": "operator@operator.example", "deny": ["tag:metered-gateway:<gateway-port>"] },
       { "src": "tag:metered-gateway", "deny": ["tag:app-host:22"] }
     ]
   }
   ```

   Require the approval of new devices, and the network's lock if it has
   one. Protect the network's own sign-in as well as the hosts: whoever
   changes these rules opens the port.
5. **Nothing in clear outside the tunnel.** On the app's host, as root,
   drop every packet to the private network that would leave by another
   interface, for the host and for its containers (`forward`), so that a
   stopped agent fails closed:

   ```sh
   nft -f - <<'NFT'
   table inet metered_tunnel_only {
     chain output {
       type filter hook output priority 0; policy accept;
       ip daddr <private-range> oifname != "<tunnel-interface>" drop
     }
     chain forward {
       type filter hook forward priority 0; policy accept;
       ip daddr <private-range> oifname != "<tunnel-interface>" drop
     }
   }
   NFT
   ```

   Make it persistent (`/etc/nftables.conf`, or your firewall's own
   configuration). Check it once: stop the agent for a moment, make a call
   from the calling container, and watch the public interface
   (`tcpdump -ni <public-interface> host <gateway-private-address>`):
   nothing leaves, the call fails at once. Start the agent again.
6. **The app's settings.** `AI_GATEWAY_URL=http://<gateway-private-address>:<gateway-port>`
   (or the `https://` name with TLS). Give the app's key its operations
   and models and low safety caps ([Creating an app key](#creating-an-app-key)),
   and the gateway provider keys of its own, with budgets at each
   provider, distinct from the app's direct keys.
7. **Check it.** From the calling container,
   `<AI_GATEWAY_URL>/healthz` answers `ok`; from any other device of the
   private network, and from the Internet, nothing answers on
   `<gateway-port>`. Set up the [alerts](#alerts): an invalid key refused
   in bulk is the sign of someone else on the port.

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
   location, `VERTEX_LOCATION`; the gateway prices by model, whatever
   the region a call asks for, ADR 0037). Later versions can be drafted from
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

1. **Draft.** In « Grille de prix », « Mettre à jour depuis models.dev »
   drafts models.dev's latest commit for the models of the list. To pin an
   older commit or add models: « Avancé », « Importer », leave the commit
   empty for the latest, or paste a full commit hash (40 characters), and
   add models the list does not hold yet, one per line, as
   `provider/model@region` (for example `gemini/<model-id>@eu`). From the
   server instead:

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
   is listed under « Avancé », « Vos prix », until you remove it. A price per page (OCR)
   is always yours: models.dev has none. A price taken from models.dev
   stays « à confirmer » until you have set it yourself.
4. **Approve.** « Approuver » asks for a passkey check if the last one is
   older than 15 minutes. The draft becomes version `YYYY-MM-DD.N`, active
   on the gateway at once (its log: `price list activated`,
   `origin: internal-api`), and the audit log records it. A draft made
   before another approval is « périmé »: import again. In « Avancé »,
   « Brouillon de mes prix seuls » drafts your prices without reading
   models.dev; the drafts are listed there too.
5. **The daily check.** Once a day the admin compares the version in force
   with the latest models.dev commit. A price that differs, or a dated
   change announced, appears in « À traiter » on the overview, its details
   under « Avancé », « Contrôle models.dev », and is mailed to `OPERATOR_EMAIL` when mail is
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

  Each holds the app, the refs, the provider, the `region` the call asked
  for (null without one), the model, the status, `usageFound` (the
  provider's usage counters were read), `usageUnknown` (the provider may
  have billed more than was read), the counters and `costMicroUsd`. A `price missing` line names a model to add to the price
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

## Alerts

The gateway and the admin write JSON lines (metadata only, ADR 0005).
With mail set up (`SMTP_HOST`, `OPERATOR_EMAIL`), the admin also mails you
([ADR 0040](adr/0040-operator-mails-from-a-durable-queue-and-the-gateways-alert-counts.md)):

- **security mails**: each sign-in with a passkey, passkey added and
  recovery code used, with its time and the passkey's name or the codes
  left; the first at once, the others of the next 15 minutes together;
- **the gateway's alerts**, read at each sync: a safety cap reached, calls
  of unknown usage, calls without a price, calls interrupted, and refusals
  in bulk (more than 50 calls refused within 5 minutes, per error type);
  the first of a kind at once, the others of the next hour together,
  counts summed.

A mail that does not go out stays queued and is retried every 30 seconds
(`mail not sent`). The mails do not cover a usage record not written, a
container that dies, the admin's own failures or the internal API's
refusals: watch at least:

| Line or event                                                  | Service | Meaning                                                                                                     |
| -------------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------- |
| `safety cap reached`                                           | gateway | A key hit its cap: a runaway loop, a stolen key, or a cap too low (ADR 0024).                               |
| `usage unknown`                                                | gateway | The provider may have billed a call the gateway could not meter in full (ADR 0022).                         |
| `price missing`                                                | gateway | A model without a price: add it to the price list.                                                          |
| `calls interrupted`                                            | gateway | The gateway stopped with calls in flight (`calls`, `oldestStartedAt`), now at the reserved cost (ADR 0034). |
| `usage record not written`                                     | gateway | The store refused a write: disk full, file locked.                                                          |
| `call refused`, many in a few minutes                          | gateway | An app misconfigured, a client blocked, or someone trying keys (`invalid_app_key`).                         |
| `internal request refused`, `client state refused`             | gateway | A request to the internal API refused: a wrong or leaked admin key, a forged state.                         |
| `ledger sync failed`, `gateway unavailable`                    | admin   | The admin cannot reach the gateway: debits and states wait.                                                 |
| `debits refused by the gateway`, `gateway reports in conflict` | admin   | The two stores disagree: compare them before going on.                                                      |
| `request failed`                                               | admin   | A page failed; every 30 seconds, the admin cannot read its file, and its container is `unhealthy` too.      |
| `mail not sent`                                                | admin   | The SMTP server refused or was out of reach: a reminder or an operator mail waits.                          |
| `gateway alerts not read`                                      | admin   | The admin could not read the gateway's alerts (an older gateway, or out of reach): no alert mail meanwhile. |
| `exchange rate refused`, `exchange rate check failed`          | admin   | The ECB's rate moved too far, or its file could not be read: the last rate stays (ADR 0036).                |
| a container that dies or restarts (`die`, `oom` events)        | Docker  | A crash or the memory limit; for the gateway, its calls in flight are interrupted.                          |

A sample watcher, run every 5 minutes as root on the host: it counts those
lines and events over the last 5 minutes, posts a summary of **counts
only** (never a log line, which holds apps and refs) to a URL of your
choice (a chat webhook, a push notification service, a mail relay), and
pings a heartbeat URL, so a watcher that stops is noticed too. Keep both
URLs in a root-only file if they hold a token.

```sh
#!/bin/sh
# /srv/metered/alert-watch.sh: metered's sample log watcher (runbook, "Alerts").
set -eu
. /srv/metered/alert-watch.env  # ALERT_URL, HEARTBEAT_URL (root, mode 600)
GATEWAY=<gateway-container>
ADMIN=<admin-container>
SINCE=5m
REFUSALS_MAX=50                 # more call refusals than this in $SINCE

summary=""
add() { summary="$summary
$1"; }
count() { docker logs --since "$SINCE" "$1" 2>&1 | grep -c -F "\"msg\":\"$2\"" || true; }

for msg in "safety cap reached" "usage unknown" "price missing" \
  "calls interrupted" "usage record not written" "gateway not started" \
  "internal request refused" "client state refused"; do
  n=$(count "$GATEWAY" "$msg")
  if [ "$n" -gt 0 ]; then add "gateway: $msg x$n"; fi
done
n=$(count "$GATEWAY" "call refused")
if [ "$n" -gt "$REFUSALS_MAX" ]; then add "gateway: call refused x$n"; fi
for msg in "ledger sync failed" "gateway unavailable" "mail not sent" \
  "debits refused by the gateway" "gateway reports in conflict" \
  "client states refused by the gateway" "exchange rate refused" \
  "gateway alerts not read" "request failed" "admin not started"; do
  n=$(count "$ADMIN" "$msg")
  if [ "$n" -gt 0 ]; then add "admin: $msg x$n"; fi
done
events=$(docker events --since "$SINCE" --until "$(date +%s)" \
  --filter "container=$GATEWAY" --filter "container=$ADMIN" \
  --filter event=die --filter event=oom \
  --format '{{.Actor.Attributes.name}} {{.Action}}' | sort | uniq -c)
if [ -n "$events" ]; then add "containers: $events"; fi

if [ -n "$summary" ]; then
  printf 'metered on %s:%s\n' "$(hostname)" "$summary" |
    curl -fsS -m 10 --data-binary @- "$ALERT_URL" >/dev/null
fi
curl -fsS -m 10 "$HEARTBEAT_URL" >/dev/null
```

```sh
install -m 700 alert-watch.sh /srv/metered/alert-watch.sh
echo '*/5 * * * * root /srv/metered/alert-watch.sh' > /etc/cron.d/metered-alerts
```

Test it once by making a key refuse a call (a key with a low cap) and
waiting for the summary. Read the lines themselves on the host
(`docker logs --since 10m <gateway-container> | grep '"msg":"usage unknown"'`).
A redeploy recreates the containers: expect a `die` event then.

With the admin's mails, this watcher is a second channel: keep it for the
container events and the admin's own lines, which no mail reports.

## Backups

[`deploy/backup.sh`](../deploy/backup.sh) runs every hour. It takes a
consistent snapshot of each SQLite file (the gateway's and, with
`ADMIN_DB`, the admin's) while the services run (`VACUUM INTO`, never a
copy of a file in WAL mode), checks it, encrypts it with
[age](https://age-encryption.org) to your public key(s), and keeps the
newest of each of the last 48 hours, 30 days and 12 months
([ADR 0038](adr/0038-hourly-backups-kept-by-tiers-with-an-off-host-copy.md)).
Then it copies each new backup off the host, to an S3-compatible object
store, prunes the copy there by the same tiers, and calls a heartbeat. A
run still going when the next one starts makes the next one stop.

Once:

1. On a machine you trust, **not the server**: `age-keygen -o gateway-backup.key`.
   Keep that private key offline (paper, or a hardware key); it is the only
   way to read the backups. Note its public key (`age1…`).
2. On the host, as root: install `sqlite3`, `age`, `rclone` and `curl`
   (`apt install sqlite3 age rclone curl` on Debian or Ubuntu), copy
   `deploy/backup.sh` and `deploy/backup-tiers.sh` to `/srv/metered/`, side
   by side, and write the public key, one per line, to
   `/srv/metered/backup-recipients.txt`. Add a second recipient (a second
   key kept elsewhere) if you want two ways to restore.
3. Find the data volumes: `docker volume inspect <gateway-app>_gateway-data --format '{{ .Mountpoint }}'`,
   and the same for `<gateway-app>_admin-data`.
4. The off-host store: a bucket of its own at an S3-compatible provider,
   never shared with a consuming app, and an access key limited to that
   bucket (list, read, write, delete). Check its rules:
   - **No expiry shorter than the monthly tier.** A lifecycle rule that
     deletes objects after, say, 90 days silently takes the monthly
     backups with it: remove it, or set it beyond 12 months.
   - **A lock** is welcome: a compromised host cannot then delete the
     copies. What a delete does under it depends on the provider:
     - A bucket lock that refuses deletes and overwrites of locked objects
       (Cloudflare R2's bucket locks do): set `OFFSITE_LOCK_DAYS` to its
       retention, in days. `backup.sh` then deletes nothing younger there;
       a delete refused all the same is logged and tried again at the next
       run.
     - S3 Object Lock (AWS S3, and the stores that follow it) needs a
       versioned bucket: a plain delete is accepted but only writes a
       delete marker, and the locked version stays until its retention
       ends. `OFFSITE_LOCK_DAYS` may stay 0; the rule below removes the
       old versions.
   - **On a versioned bucket**, a delete leaves the old version behind: add
     a rule that expires noncurrent versions after a few days (a locked
     version goes once its retention ends).

   As root, add the bucket as an rclone remote (`rclone config`: a remote
   named `offsite`, type `s3`, your provider, its endpoint and the access
   key; the file is `/root/.config/rclone/rclone.conf`, mode 600), and
   check it: `rclone lsf offsite:<bucket>`.
5. The heartbeat: a check at a heartbeat service that takes a GET on a
   URL, expected every hour, with a grace of about 30 minutes, alerting
   you when it is missed. Its URL may be a secret: it is never logged
   (a failed call's error names its host at most), and curl reads it from
   its standard input, never its command line.
6. Run it every hour as root, in `/etc/cron.d/metered-backup` (root, mode
   600: the heartbeat URL is in it):

   ```sh
   SHELL=/bin/bash
   PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
   GATEWAY_DB=<mountpoint>/gateway.sqlite
   ADMIN_DB=<admin mountpoint>/admin.sqlite
   BACKUP_DIR=/srv/metered/backups
   AGE_RECIPIENTS_FILE=/srv/metered/backup-recipients.txt
   OFFSITE_RCLONE_DEST=offsite:<bucket>/metered
   OFFSITE_LOCK_DAYS=<the bucket's lock, in days; 0 without one>
   HEARTBEAT_URL=<the heartbeat check's URL>
   17 * * * * root /srv/metered/backup.sh >>/var/log/metered-backup.log 2>&1
   ```

   Run it once by hand with the cron file's variables (each `NAME=value`
   line exported as it is, never evaluated by a shell):

   ```sh
   sudo bash -c 'while IFS= read -r line; do
       case "$line" in [A-Z]*=*) export "$line" ;; esac
     done </etc/cron.d/metered-backup
     /srv/metered/backup.sh'
   ```

   Then check `/srv/metered/backups`, `rclone lsf offsite:<bucket>/metered`
   and the heartbeat check. Each run writes `gateway-<time>.sqlite.age` and
   `admin-<time>.sqlite.age`.

The settings, from the environment:

| Setting               | Default | What it does                                                                                                |
| --------------------- | ------- | ----------------------------------------------------------------------------------------------------------- |
| `BACKUP_KEEP_HOURLY`  | 48      | The newest backup of each of the last N hours that have one stays; 0 turns the tier off.                    |
| `BACKUP_KEEP_DAILY`   | 30      | The same, for days (UTC).                                                                                   |
| `BACKUP_KEEP_MONTHLY` | 12      | The same, for months (UTC).                                                                                 |
| `BACKUP_KEEP`         | unset   | Instead of the tiers, the newest N backups of each store stay (the rule before the tiers); not with a tier. |
| `OFFSITE_RCLONE_DEST` | unset   | The rclone destination of the off-host copy (`<remote>:<bucket>/<path>`); unset, no off-host copy.          |
| `OFFSITE_LOCK_DAYS`   | 0       | The off-host store's object lock: a backup younger than that is never deleted there.                        |
| `HEARTBEAT_URL`       | unset   | Called (GET) once every backup is made and copied off the host; unset, no heartbeat.                        |

Hours, days and months without a backup do not count, so a stopped cron
never makes older backups go. With a backup every hour, about 85 of each
store stay, on the host and off it.

What the log (`/var/log/metered-backup.log`) may say:

- `off-host: copied …`, `off-host: deleted …`: a normal run.
- `the off-host copy of … failed`: the run fails and sends no heartbeat, so
  the heartbeat service alerts you. The local backup stays; the copy is not
  retried, the next run copies its own. Check the remote
  (`rclone lsf offsite:<bucket>`) and its credentials.
- `off-host: the backups there could not be listed; none pruned`: the
  copies are made, but the run fails and sends no heartbeat, since the copy
  there would otherwise never be pruned. Check that the access key may list
  the bucket.
- `off-host: … not deleted (an object lock?)`: the store refused a delete,
  on a bucket lock that refuses them: most likely a lock longer than
  `OFFSITE_LOCK_DAYS`; set it to the lock. The run still succeeds, and the
  delete is tried again at the next one. Under S3 Object Lock this line
  does not show: the delete writes a delete marker.
- `another backup is still running`: the previous run took over an hour,
  or hangs; look at it.
- `the heartbeat call failed`: the backups are made; the heartbeat service
  alerts you all the same if it lasts.

From the nightly cron of earlier versions: copy `backup-tiers.sh` next to
`backup.sh` (without it the run fails), set the hourly line, and add the
off-host and heartbeat settings. A cron without `BACKUP_KEEP` keeps the
tiers from then on: with one backup a night, the last 30 nights and 12
month-ends, never fewer than the newest 14 it kept before.

## Restoring a backup

[`deploy/restore.sh`](../deploy/restore.sh) decrypts a backup into a new
file and checks it: integrity, the tables of a gateway or an admin store,
and their counts. It never overwrites a file.

**Test a restore every month**, without touching the running services,
on the machine that holds the private key. Take the backups from the
off-host copy, which a lost disk leaves. Once, on that machine:

1. At the provider, create a second access key for the backups' bucket,
   read-only (list and read): this machine never needs to write there.
2. Install rclone and add that key as a remote: `rclone config`, a remote
   named `offsite-ro`, type `s3`, your provider, its endpoint and the
   read-only key (rclone keeps it in its config file, readable by you
   only).
3. Check it: `rclone lsf offsite-ro:<bucket>/metered`.

Each month, fetch the newest gateway backup and an admin backup a few days
old (`rclone copyto offsite-ro:<bucket>/metered/<file> <file>`), and
restore them:

```sh
AGE_IDENTITY_FILE=- ./restore.sh gateway-<time>.sqlite.age /tmp/restore-test.sqlite < gateway-backup.key
```

It prints the number of app keys and usage records and the time of the
last record: compare them with the live gateway (`key-cli list`,
`usage-cli`). For an admin backup it prints the passkeys, the audit log
entries and the last one: compare with « Sécurité » and « Journal ».

Both print `client states: <count>, highest version: <version>, sum of
versions: <sum>`. With them, rehearse what putting that admin backup back
would need
([Resynchronising the client states](#resynchronising-the-client-states)):
when the gateway's highest version or sum of versions is above the admin
backup's, a client changed since: put back, the admin would send it
nothing until « Reprendre au-dessus de la passerelle », and the invoices,
credit notes and adjustments recorded since the backup's time would have
to be recorded again. Equal numbers do not prove that no client changed:
versions are per client; after a real restore, the client pages decide.
Check that you can list those records from the e-invoicing platform and
your notes. Then delete the test files.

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
the id of a report the admin already holds (ADR 0019), nor its calls the
id of a usage record the admin has read (ADR 0039), so they are debited.
Calls that ended after the backup were debited already if the admin read
them before the restore.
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
3. Take a backup (`backup.sh`) just before, and copy it outside
   `BACKUP_DIR`: the next hourly run keeps only the newest backup of each
   hour, on the host and off it.
4. In Dokploy, set `METERED_GATEWAY_IMAGE` and `METERED_ADMIN_IMAGE` to
   the new digests and redeploy,
   at a quiet time: the gateway lets calls in flight end before it stops
   (up to `stop_grace_period`), and the consuming apps get errors until the
   new container is healthy.
5. Check `gateway started`, `admin started`, the health status, and a few
   `call` lines.

### Going back to the previous version

The admin refuses to start on a file a later version changed (`admin not
started`, `unknown schema steps`): this version would read the tables by its
own rules, and could debit twice what the later one debited. Nothing is
written then: deploy the later version again, or go back with the admin's
backup. The commands that open the file (`admin:setup`, `prices:import`)
refuse it too.

When the release notes of the version you leave say the **admin's** store
changed, restore the admin's store, and only that one, **before** the
previous admin starts:

1. Write down the invoices, credit notes, refunds and adjustments recorded
   since the backup of step 3: they are only in the file you put aside.
2. Stop the admin, then the gateway.
3. Put the admin's backup of step 3 in place of `admin.sqlite`
   ([Restoring a backup](#restoring-a-backup)), the current file kept aside.
   **Keep the gateway's store as it is**: it holds the calls and the reports
   made since, which the restored admin debits.
4. Redeploy the previous digests: the gateway starts first, then the admin.
5. « Reprendre au-dessus de la passerelle »
   ([Resynchronising the client states](#resynchronising-the-client-states)):
   the gateway holds versions the restored admin never gave. Record again
   what you wrote down at step 1 before you click.

When only the gateway's store changed, or none did, redeploy the previous
digests alone, unless the release notes say otherwise.

**0.5.0 and before came out without the check above**: they start on any
file, so nothing stops them on a store a later version changed. Read the
release notes of every version between the two, and restore first when one
of them changed the admin's store.

**From 0.5.0 or later to 0.4.0, the restore is mandatory, and nothing
enforces it**: 0.4.0 debits by report, 0.5.0 by call. On a file 0.5.0 used,
0.4.0 takes every copy reported since the upgrade for unpaid, and debits it
again, without an error. If that happened, do not deploy 0.5.0 again, which would debit twice
the copies made under 0.4.0: stop the admin and follow the steps above. Under
0.4.0, the calls tied to no copy and the copies never reported since the
backup are not debited.

### Notes per version

From 0.2.0: the compose mounts the admin's own secrets directory, and
needs `ADMIN_SECRETS_DIR`. Before upgrading, create it as in
[Prepare the host files](#2-prepare-the-host-files), move the admin's
private key from `admin.env` into `admin-secrets/admin-signing-key` (and
the SMTP password into `admin-secrets/smtp-password`), replace their lines
in `admin.env` with `ADMIN_SIGNING_KEY_FILE=…` (and `SMTP_PASSWORD_FILE=…`),
and add `ADMIN_SECRETS_DIR` to the compose's environment. The plain
variables still work, but `docker inspect` shows them.

From 0.3.0: the admin reads the USD → EUR rate from the ECB once a day
(ADR 0036), from `www.ecb.europa.eu` over its own way out (the
`admin-access` network). An instance that already has a rate keeps it, in
the manual mode: in « Réglages », choose « Automatique » to let the ECB
update it. New settings, all optional: `EXCHANGE_RATE_MAX_CHANGE_PERCENT`
and `EXCHANGE_RATE_STALE_DAYS` (`apps/admin/.env.example`).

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
remove the lost one, and generate new codes if few are left. Both lost: see
below.

### Every passkey and recovery code lost

Do not start over with a new file: `admin.sqlite` also holds the clients,
their invoices, the credit ledger and the audit log. Empty its sign-in
tables only, then enrol a passkey as at the first start. Meanwhile the
gateway goes on with the client states it holds, and the admin debits the
calls it missed once it is back.

On the host, as root, with `sqlite3` (installed for the
[backups](#backups)):

1. Stop the admin (Dokploy: Stop), and wait until its container is gone.
2. In the admin's data volume, keep a copy, then empty the five tables,
   all or none:

   ```sh
   cd <admin mountpoint>
   install -d -m 700 /srv/metered/admin-before-recovery
   cp -p admin.sqlite* /srv/metered/admin-before-recovery/
   sqlite3 -bail admin.sqlite "BEGIN IMMEDIATE;
     DELETE FROM sessions;
     DELETE FROM setup_tokens;
     DELETE FROM recovery_codes;
     DELETE FROM passkeys;
     DELETE FROM operator;
     COMMIT;"
   chown 65532:65532 admin.sqlite*
   ```

3. Start the admin, and follow [First sign-in](#first-sign-in) from its
   step 1: a setup token, a passkey, new recovery codes, a second passkey.
4. In « Journal », the chain must hold. It does not show the emptied tables:
   write the date and the reason down off the server. Check « Clients », the
   balances and « À jour sur la passerelle ».
5. Once all is well, delete `/srv/metered/admin-before-recovery`.

Whoever is root on the host can do the same: keep that access as closely as
the passkeys.

### Day to day

- A session lasts 12 hours. Creating or revoking an app key, adding or
  removing a passkey and replacing the recovery codes ask for a passkey
  check if the last one is older than 15 minutes.
- « Consommation » exports the month as `usage:summary` prints it, for the
  monthly check against the invoices.
- « Grille de prix » shows the version in force on the gateway and the
  drafts to approve; « Avancé », the drafts, your own prices and the last
  models.dev check; see
  [Updating the price list](#updating-the-price-list-mettre-à-jour-la-grille).
  Approving a draft asks for a recent passkey check too.
- `gateway unavailable` in the admin's logs with `status 401`: the gateway
  does not know the admin's public key (`ADMIN_PUBLIC_KEY`), or the two
  halves are not from the same pair.

### Slow pages

The admin answers a page in a few milliseconds on the host; what the
operator waits for is mostly the way to it. Measure each leg, from the
inside out:

```sh
# On the host: the admin alone (its port on the loopback).
curl -s -o /dev/null -w 'ttfb %{time_starttransfer}\n' http://127.0.0.1:8090/healthz
# On the host: through `tailscale serve` (its TLS and its proxy).
curl -s -o /dev/null -w 'tls %{time_appconnect} ttfb %{time_starttransfer}\n' <admin-origin>/healthz
# On the operator's device: each step of a new connection, then a reused one.
curl -s -w 'connect %{time_connect} tls %{time_appconnect} ttfb %{time_starttransfer} total %{time_total}\n' \
  -o /dev/null <admin-origin>/healthz -o /dev/null <admin-origin>/healthz
# The path: direct or relayed, its round trip, its losses.
tailscale status          # "direct <address>" or "relay <region>" for the host
tailscale ping <host>     # "via DERP(...)" means relayed
tailscale netcheck        # UDP, nearest relay regions
ping -c 50 <host's tailnet address>      # loss and round trip in the tunnel
ping -c 50 <host's public address>       # the same outside it, if it answers
```

How to read them:

- A new connection costs a TCP handshake and a TLS handshake before the
  request: three round trips before the first byte; a reused one, one.
  With a 200 ms round trip, a first request takes 0.6 s at best.
- **Losses** make it worse than the round trips: a lost handshake packet
  waits one second, then two, before it is sent again, and a lossy link
  carries little per second. If the ping to the host's public address
  loses as many packets as the one in the tunnel, the loss is on the
  Internet route between the two networks, not in the tailnet: another
  network on the operator's side (a phone's connection, for instance), or
  a host closer to the operator, is the fix.
- **Relayed** (`relay`, `via DERP`): every packet goes through a relay
  server; let the host take direct connections (UDP 41641 open in its
  firewall) and check `tailscale netcheck` on both sides.
- After a few minutes without traffic, the first packet renews the tunnel's
  keys (one round trip more) and the browser has closed its connection
  (three more): the first page after a pause is the slow one. An open tab
  does not keep them warm; it is the network's cost, not the admin's.
  `tailscale ping <host>` just before opening the admin renews the tunnel
  and checks the path; nothing on the admin's side keeps the browser's
  connection open longer.
- `tailscale serve` itself adds a few tens of milliseconds for its TLS on
  the host: compare the first two lines.

On its side, the admin keeps a page to one request once the browser holds
its stylesheet and script: they are served under names that change with
their content and kept a year, and pages and assets are compressed
(brotli or gzip). A page that is slow on the host too (the first line) is
a bug: note the page and the time, and open an issue.

### Clients and credits

The admin holds the clients and their credit ledger
([ADR 0020](adr/0020-the-admin-holds-the-credit-ledger.md)). Invoices are
issued in the e-invoicing platform; the admin only records their
references.

1. **Mail.** Put the SMTP settings in `admin.env` (`SMTP_HOST`,
   `SMTP_PORT`, `SMTP_SECURITY`, `SMTP_USER`, `MAIL_FROM`,
   `OPERATOR_EMAIL`; see `apps/admin/.env.example`), the password in
   `admin-secrets/smtp-password` named by `SMTP_PASSWORD_FILE`, and
   redeploy. In
   « Réglages », set the name that signs the mails to clients, and send a
   test mail. Without them, reminders wait in the queue. If your
   e-invoicing platform reminds unpaid invoices itself, turn « Relances des
   factures impayées » off there: the balance alerts still go
   ([ADR 0041](adr/0041-invoice-reminders-the-operator-can-turn-off.md)).
2. **Rate.** In « Réglages », check the USD → EUR rate. A new instance
   reads the ECB's daily reference rate at start and once a day after, in
   the automatic mode: nothing to set
   ([ADR 0036](adr/0036-daily-usd-rate-from-the-ecb-with-a-manual-mode.md)).
   To fix your own, type it under « Nouveau taux »: the mode turns manual,
   and the ECB no longer changes it until you choose « Automatique » again.
   A rate applies to the calls ended from then on; the history stays,
   each version with its source (BCE and its day, or manuel). Under
   « À traiter »: « Taux BCE refusé » when the ECB's rate moved more than
   `EXCHANGE_RATE_MAX_CHANGE_PERCENT` (10 % by default) from the one in
   force (check it, and set it by hand if it is right), and « Taux USD → EUR
   non mis à jour » after `EXCHANGE_RATE_STALE_DAYS` (3 by default) without
   a read (the last rate stays in force). The admin reaches
   `www.ecb.europa.eu` over https for this, and nothing else of it.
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
   the tariff and rate in force, in credits and euros. To make one credit
   worth a reference copy, a copy whose real cost is `C` USD at an exchange
   rate of `R` euros a dollar, set the multiple to the credit price in
   euros ÷ (`C` × `R`): with a credit at 1,00 EUR, a reference copy of
   0,05 USD and 0,80 EUR a dollar (fictitious values), a multiple of 25. A
   copy costs its share of a credit (half the real cost, 0,50 credit), and
   the live balance counts `internal` calls at the same tariff. When the
   price list or the rate moves the reference copy's cost, set the tariff
   again. The blocking threshold may be negative, an
   overdraft, down to `THRESHOLD_FLOOR_CREDITS` (−50 credits by default;
   set the same value in `admin.env` and `gateway.env`). A new tariff
   applies to the calls ended from then on; « Historique » lists the
   earlier ones.
5. **Apps and keys.** « Apps », « Ajouter une app »: the app's base name,
   typed once, and its environments ticked, prod and/or preprod: each
   becomes an app (`<consuming-app>-prod`, `<consuming-app>-preprod`)
   attached to the client, with an app key and the default limits when it
   has none (an app that already has one keeps it). The new keys are shown
   once at the top of the tab: put each straight into its app's
   `AI_GATEWAY_KEY`; reloading the page neither shows them again nor makes
   others. Each app's signing key: the consuming app makes an Ed25519 key
   pair and keeps the private half; paste its public half in the same
   dialog, or later with « Ajouter une clé de signature » on the app. On
   each app, « Générer une clé d'app » makes another key (rotation) and
   « Limites » sets its limits (see
   [Creating an app key](#creating-an-app-key)). Then the
   app reports its copies and reads its balance
   ([`consuming-apps.md`](consuming-apps.md)). Every call that completes
   is debited at the next sync, `internal` ones included, a copy's calls
   under its copy ref whichever attempt, and never a call that failed
   ([ADR 0039](adr/0039-every-completed-call-debited-at-the-next-ledger-sync.md)).
   The calls of an app with no client, or with no price or rate in force
   when they ended, wait and are shown at the top of « Vue d'ensemble ». An app's AI calls are refused
   until its client's state, with its price, reaches the gateway.
   « Apps » in the sidebar lists every app with its client, its active
   keys, its last call and whether it is ready.
6. **Invoice.** « Facturation »: issue the invoice in the platform, then
   « Enregistrer une facture » with its number, date and amount before tax
   (« Montant HT »): the credits are computed at the client's credit price
   (before tax too), and can be changed; they are granted at once. Mark it
   paid when the money arrives; unpaid, reminders go at 30, 45 and 60
   days, copied to `OPERATOR_EMAIL`, unless turned off in « Réglages »
   (the dialog says which).
7. **Corrections.** A debit by mistake: « Historique des crédits » (from
   « Relevés » or « Facturation »), « Rembourser », with
   a note; a copy debited over several syncs has a debit per sync, each
   given back on its own. Any other correction, credits offered included:
   « Autre opération », « Ajuster le solde », with a note. Credits paid
   back in money, or an invoice recorded by mistake or cancelled: issue the
   credit note in the platform, then « Autre opération », « Enregistrer un
   avoir » (or « Annuler par un avoir » on the invoice: the same dialog),
   naming the invoice it cancels, in full or in part: it is no longer due
   nor reminded, and its credits leave the balance (ADR 0029).
8. **Each month.** « Relevés » of each client: the copies, each on
   one line however many syncs debited it, and each sync's « Appels hors
   copie », their real cost in euros and credits, exportable as CSV, and the
   margin of the month.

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
part stays your cost) or leave them waiting. Their known cost is already
deducted from the live balance the gateway checks calls against, not from
the ledger
([ADR 0042](adr/0042-the-known-cost-of-waiting-calls-kept-out-of-the-client-state.md)):
left waiting for good, they keep the two apart. If the client should not pay
them, debit the known cost, then refund that debit.

`ledger sync failed` in the admin's logs: the admin could not read or
write the gateway's internal API; debits wait and the apps keep the last
balance. An admin of ADR 0039 needs a gateway of it: deployed first, the
admin fails its syncs until the gateway follows, and nothing is debited
meanwhile. `debits refused by the gateway`: a gateway before ADR 0039
refused the new amounts of some reports; upgrade it. `mail not sent` with a code: the SMTP server refused or was out of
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
   your notes); debits come back from the gateway's calls by themselves.
3. On the client's page, « Reprendre au-dessus de la passerelle », after
   a passkey check: every client's version restarts one above the
   gateway's, the restart is journaled (« Versions des clients reprises au-
   dessus de la passerelle »), and the next sync sends every state. Check
   that each client's page then says « À jour sur la passerelle ».

### Rotating the admin's key pair

Every 90 days, and at once if the private key may have leaked:

1. Make a new pair (`admin:signing-key`).
2. In `gateway.env`, set both public keys, the old one first:
   `ADMIN_PUBLIC_KEY=<old public key>,<new public key>`. Redeploy: the
   gateway accepts either.
3. Write the new private key over `admin-secrets/admin-signing-key` (with
   an editor, never on a command line). Redeploy, and check that the
   admin reads the gateway.
4. In `gateway.env`, keep only the new public key. Redeploy.

On a leak, skip the overlap: set the new public key alone at step 2.
