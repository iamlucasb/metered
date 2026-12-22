# Admin

The operator's interface to the gateway, in French, on a private network
only, signed in with passkeys. It reads the gateway through the gateway's
signed internal API
([ADR 0015](../../docs/adr/0015-gateway-internal-api-for-the-admin.md)) and
keeps its own SQLite file for passkeys, sessions, recovery codes, the audit
log, and the clients with their credit ledger
([ADR 0020](../../docs/adr/0020-the-admin-holds-the-credit-ledger.md)). It
never sees a prompt, a document or an output: usage records hold none
(ADR 0005).

## Screens

| Screen         | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vue d'ensemble | « À traiter » first (what needs a look, failed calls, calls without price and of unknown usage included when there are some), then the month's three figures (provider cost, debited to clients in euros, margin) and a six-month chart of them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Consommation   | The month's calls to watch (failed, without price, of unknown usage) as counters, cost per day (chart), the month per app, per provider and model, every month, the copies searchable by ref. Monthly export.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Clients        | Each client's balance and standing (actif, en attente, bloqué, pas prêt, inactif); « Nouveau client » (name, contact mail, tariff and thresholds, prefilled) in a dialog. The sidebar's dot names the same standing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Client         | Five tabs. **Vue d'ensemble**: balance and state, « Ce qui manque » (exchange rate, tariff, an app with an app key and a signing key, state confirmed by the gateway, balance above the blocking threshold; each item linked to where to fix it), what it consumed this month, balance over 90 days with the day it reaches the blocking threshold at the last 30 days' pace (chart), the latest debits. **Apps**: « Ajouter une app » does it all: a base name, prod and/or preprod ticked, each app attached, an app key generated for each that has none (default limits, shown once in the tab), its signing key pasted now or later; then per app its app keys (generate one, limits within the client's page, revoke) and its signing keys (paste the public key; revoke). **Paramètres**: tariff, thresholds and contact details in one form, a copy worked through the tariff, the tariff's « Historique ». **Facturation**: invoices first (the dialog takes the amount before tax and computes the credits at the client's credit price, editable, and says whether unpaid invoices are reminded); adjustments, credit notes and reminders once they have rows; « Autre opération » (adjust the balance, record a credit note), each action in a dialog. **Relevés**: the monthly statement (CSV); « Historique des crédits », the ledger, from it and from « Facturation ». |
| Apps           | Every app with its client (or « non rattachée »), its active app keys and signing keys, its last call (this month or the one before) and whether it is ready, linked to its client's « Apps » tab; below, every key with its limits and spend, and the forms for an app not attached to a client.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Réglages       | Tabs: **Général** (the USD → EUR rate in force, its source, BCE and its day or manuel, its mode, automatique or manuel, the last read of the ECB, and its history; the operator's name that signs the mails; the SMTP server and a test mail; invoice reminders on or off), **Grille de prix** (the version active on the gateway, prices to confirm highlighted, « Mettre à jour depuis models.dev » and the drafts to approve; under « Avancé », the drafts and the import with a commit or added models, your own prices, the daily models.dev check's details, ADR 0028), **Sécurité** (passkeys, recovery codes), **Journal** (the audit log, its chain checked on every view).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

Every action opens a dialog (the HTML `popover` attribute, no script);
explanations sit behind a « ? » next to a panel's title.

A sidebar lists the screens and every client with its balance. Themes:
Auto (the system's), Clair or Sombre, kept in the browser. Keyboard: ⌘K or
Ctrl+K opens a palette that finds screens, clients, app keys and copy refs
(`GET /palette?q=`, signed in); `g` then a letter opens a screen; `?` lists
the shortcuts. Charts are inline SVG drawn on the server, each with a title
and its numbers in a table.

The monthly export (`Exporter … (TSV)`) is the text of
`bun run usage:summary --month YYYY-MM`, to set against the providers'
invoices (see the gateway's README).

## Sign-in

Passkeys only ([ADR 0016](../../docs/adr/0016-admin-sign-in-with-passkeys.md)):
in a password manager (Bitwarden), the platform keychain (Touch ID, Face
ID) or a security key, with user verification.

1. **First run.** On the server, `bun run admin:setup` (in a container:
   `docker compose exec admin bun apps/admin/src/setup-cli.ts`) prints a
   setup token, valid 30 minutes and once. Open the admin, paste it, enrol
   your passkey.
2. **Recovery codes.** Ten codes are shown once, right after. Print them or
   write them down and keep them offline, away from the vault that holds
   your passkey. Each works once.
3. **A second passkey**, with another provider, in « Sécurité »: losing one
   does not lock you out.
4. **Lost passkey.** Sign in with a recovery code: every other session ends.
   Enrol a new passkey, remove the lost one.

With mail set up, each sign-in, passkey added and recovery code used is
mailed to `OPERATOR_EMAIL`: the first at once, the others of the next 15
minutes together
([ADR 0040](../../docs/adr/0040-operator-mails-from-a-durable-queue-and-the-gateways-alert-counts.md)).

A session lasts 12 hours from sign-in. Creating or revoking an app key,
adding or removing a passkey, replacing the recovery codes, approving a
price list draft, and every change of a client, a price, a rate or the
ledger need a passkey check younger than 15 minutes: the admin asks for one
first.

## Price list

The operator's price list stays the reference
([ADR 0028](../../docs/adr/0028-models-dev-as-an-aid-to-the-price-list.md)).
In « Grille de prix », « Mettre à jour depuis models.dev » (its latest
commit), in « Avancé » with a commit and models to add, or with
`bun run prices:import --commit <sha>` on the server (`docker compose exec admin bun apps/admin/src/prices-cli.ts
--commit <sha> [--add provider/model@region]`), the admin reads
[models.dev](https://models.dev) (MIT) at a pinned commit, for the models
of the list and the ones added, and records a draft: its differences with
the version in force, field by field. Your own prices (« Fixer ce prix
moi-même ») win over models.dev on every import. Only « Approuver », after
a recent passkey check, makes a new version (`YYYY-MM-DD.N`), activated on
the gateway at once and recorded in the audit log. Once a day the admin
compares the version in force with models.dev's latest commit and lists
what differs, and any dated change announced, under « À traiter », mailed
to the operator when mail is set up; it never changes a price. The admin
reads `raw.githubusercontent.com` and `api.github.com` for this;
`MODELS_DEV_MIRROR_URL` points it at a local copy instead, on localhost
only (`bun run dev` serves a fictitious one). The runbook's
"Updating the price list" walks through it.

## Credits

A consuming app reports each finished copy to the gateway; every 30
seconds, and after each change, the admin pulls the new reports
([ADR 0019](../../docs/adr/0019-consumption-reported-to-the-gateway.md)),
then the calls ended since the last sync, and debits each copy's completed
calls, whichever attempt, and each app's `internal` calls as one, at the
client's price in force when the last of them ended; calls that failed are
never debited. It sends each reported copy's debits so far and every app's
balance back to the gateway, which serves them to the apps, and each
client's state, naming the last call its balance covers
([ADR 0039](../../docs/adr/0039-every-completed-call-debited-at-the-next-ledger-sync.md)).
A copy with a call of unknown cost waits for the operator; the known cost of
its calls is left out of the balance sent
([ADR 0042](../../docs/adr/0042-the-known-cost-of-waiting-calls-kept-out-of-the-client-state.md)).
The debit is real cost × USD → EUR rate × the client's multiple ÷ its credit
price, rounded once per copy and sync to the hundredth of a credit, half up
([ADR 0018](../../docs/adr/0018-credits-priced-from-real-cost.md)). In the
automatic mode, the admin reads the ECB's daily reference rate at start
and once a day after, and records the dollar's rate as a new version when
it differs; a rate set by hand switches to the manual mode, which the ECB
no longer changes
([ADR 0036](../../docs/adr/0036-daily-usd-rate-from-the-ecb-with-a-manual-mode.md)).
It reads `www.ecb.europa.eu` for this; `ECB_RATES_URL` points it at a local
copy instead, on localhost only (`bun run dev` serves a fictitious one). In the
same loop it sends the reminders due: unpaid invoices at 30, 45 and 60
days
([ADR 0021](../../docs/adr/0021-reminders-and-balance-alerts-by-mail.md)),
unless « Réglages » turned them off
([ADR 0041](../../docs/adr/0041-invoice-reminders-the-operator-can-turn-off.md)),
and the balance alerts, on the live balance the gateway checks the
client's calls against: a balance under its low-balance threshold, under its blocking threshold (calls
refused), and back above it (calls accepted again)
([ADR 0033](../../docs/adr/0033-balance-alert-mails-follow-the-blocking-threshold.md)).
It also reads the alerts the gateway counted, and mails the operator a
safety cap reached, calls of unknown usage, calls without a price, calls
interrupted, and refusals in bulk (more than 50 within 5 minutes): one
mail per kind and hour at most, counts summed
([ADR 0040](../../docs/adr/0040-operator-mails-from-a-durable-queue-and-the-gateways-alert-counts.md)).

## Settings

All settings come from the environment, checked at start: see
[`.env.example`](.env.example).

| Variable                | Default        | What                                                                                |
| ----------------------- | -------------- | ----------------------------------------------------------------------------------- |
| `DATA_DIR`              | required       | The data volume; the SQLite file is `admin.sqlite` there.                           |
| `ADMIN_ORIGIN`          | required       | The address the operator opens, `https://…`; passkeys are bound to its host.        |
| `GATEWAY_INTERNAL_URL`  | required       | The gateway's internal API, such as `http://gateway:8081`.                          |
| `ADMIN_SIGNING_KEY`     | required       | The admin's Ed25519 private key (or `_FILE`); the gateway: its public half.         |
| `PORT`                  | `8090`         |                                                                                     |
| `HOST`                  | `0.0.0.0`      | The address to listen on.                                                           |
| `SMTP_HOST`             |                | The SMTP server of mails; absent: reminders wait, operator mails are not queued.    |
| `SMTP_PORT`             | `587`          | `465` with `SMTP_SECURITY=tls`.                                                     |
| `SMTP_SECURITY`         | `starttls`     | `starttls`, `tls`, or `none` for a server on this machine only.                     |
| `SMTP_USER`             |                |                                                                                     |
| `SMTP_PASSWORD`         |                | Secret. Or `SMTP_PASSWORD_FILE`.                                                    |
| `MAIL_FROM`             |                | The sender of reminders; needed with `SMTP_HOST`.                                   |
| `OPERATOR_EMAIL`        |                | Every reminder is copied there, operator mails sent there; needed with `SMTP_HOST`. |
| `MAX_MOVEMENT_CREDITS`  | `10000`        | The most credits one invoice, adjustment or credit note may move.                   |
| `OPERATOR_TIME_ZONE`    | `Europe/Paris` | The time zone the admin shows times in; months stay UTC months.                     |
| `MODELS_DEV_MIRROR_URL` |                | Development only: read models.dev from a local copy, on localhost.                  |

`bun run admin:signing-key` prints a new key pair: `ADMIN_SIGNING_KEY` for
the admin, `ADMIN_PUBLIC_KEY` for the gateway. Each secret may be read from
the file its `_FILE` variable names instead (`ADMIN_SIGNING_KEY_FILE`,
`SMTP_PASSWORD_FILE`; ADR 0025), out of the container's environment.
Changing `ADMIN_ORIGIN` later means enrolling the passkeys again.

## Running

Locally, with the gateway and fake providers: `bun run dev` from the
repository root (see the root README).

Alone: `DATA_DIR=./data ADMIN_ORIGIN=… GATEWAY_INTERNAL_URL=… ADMIN_SIGNING_KEY=… bun run start:admin`.

The container image (`apps/admin/Dockerfile`, published as
`ghcr.io/<owner>/metered-admin`) runs as a non-root user with a read-only
root file system; `/data` is its only writable path.
[`deploy/compose.yaml`](../../deploy/compose.yaml) runs it next to the
gateway: on a network shared with the gateway's internal port only,
published on the host's loopback, served to the tailnet with
`tailscale serve`, never a public route. See the
[runbook](../../docs/runbook.md#the-admin) for the keys, the first sign-in
and the backups.

Logs are JSON lines on stdout: `admin started`, `admin stopping`, `admin
not started`, `gateway unavailable` (with the reason, such as `status 401`
when the gateway does not know the admin's public key), `request failed`,
`ledger sync failed`, `debits refused by the gateway`, `reminders failed`
and `mail not sent` (with an SMTP
or network code). They never hold a token, a key, a code or a mail.

## Tests

`bun run check` from the repository root. The tests drive WebAuthn with a
software authenticator (`src/testing/soft-authenticator.ts`), the gateway
with an in-memory fake of its internal API that checks the admin's
signatures (`src/testing/fake-gateway.ts`), and mail with a fake SMTP
server on 127.0.0.1 (`src/testing/fake-smtp.ts`).
