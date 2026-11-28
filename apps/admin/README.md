# Admin

The operator's interface to the gateway, in French, on a private network
only, signed in with passkeys. It reads the gateway through the gateway's
signed internal API
([ADR 0015](../../docs/adr/0015-gateway-internal-api-for-the-admin.md)) and
keeps its own SQLite file for passkeys, sessions, recovery codes and the
audit log. It never sees a prompt, a document or an output: usage records
hold none (ADR 0005).

## Screens

| Screen         | What                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Vue d'ensemble | The month: calls, cost in USD per provider, calls without a price, failed calls, price list in force.                                      |
| Consommation   | The month per app and per provider and model, every month, and the copies with their attempts and cost, searchable by ref. Monthly export. |
| Clés d'app     | The app keys; create one (shown once) or revoke one.                                                                                       |
| Grille de prix | The price list the gateway uses: version, prices, official source, check date, prices to confirm. Read-only: edit the file.                |
| Journal        | The audit log, its chain checked on every view.                                                                                            |
| Sécurité       | Passkeys (add, remove) and recovery codes (how many left, replace them).                                                                   |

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

A session lasts 12 hours from sign-in. Creating or revoking an app key,
adding or removing a passkey and replacing the recovery codes need a
passkey check younger than 15 minutes: the admin asks for one first.

## Settings

All settings come from the environment, checked at start: see
[`.env.example`](.env.example).

| Variable               | Default   | What                                                                         |
| ---------------------- | --------- | ---------------------------------------------------------------------------- |
| `DATA_DIR`             | required  | The data volume; the SQLite file is `admin.sqlite` there.                    |
| `ADMIN_ORIGIN`         | required  | The address the operator opens, `https://…`; passkeys are bound to its host. |
| `GATEWAY_INTERNAL_URL` | required  | The gateway's internal API, such as `http://gateway:8081`.                   |
| `ADMIN_SIGNING_KEY`    | required  | The admin's Ed25519 private key; the gateway gets the public half.           |
| `PORT`                 | `8090`    |                                                                              |
| `HOST`                 | `0.0.0.0` | The address to listen on.                                                    |

`bun run admin:signing-key` prints a new key pair: `ADMIN_SIGNING_KEY` for
the admin, `ADMIN_PUBLIC_KEY` for the gateway. Changing `ADMIN_ORIGIN`
later means enrolling the passkeys again.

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
when the gateway does not know the admin's public key) and `request
failed`. They never hold a token, a key or a code.

## Tests

`bun run check` from the repository root. The tests drive WebAuthn with a
software authenticator (`src/testing/soft-authenticator.ts`) and the
gateway with an in-memory fake of its internal API that checks the admin's
signatures (`src/testing/fake-gateway.ts`).
