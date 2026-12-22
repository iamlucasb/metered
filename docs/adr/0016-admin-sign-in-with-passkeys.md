---

## status: accepted

# Admin sign-in: passkeys only, with SimpleWebAuthn, no auth framework

The admin is used by one operator, on a private network only, and it can
create app keys. It signs in with **passkeys only** (WebAuthn, user
verification required, bound to the admin's origin): no password, no
magic link, no TOTP. It is built on
[`@simplewebauthn/server`](https://simplewebauthn.dev) for the WebAuthn
checks, with its own SQLite tables for the rest.

- **First run.** `bun run admin:setup`, on the server, prints a one-time
  setup token (30 minutes, a single use, only its hash stored). The setup
  page takes it and enrols the first passkey. There is no default account.
- **Recovery codes.** Ten codes, shown once at setup, stored as hashes, one
  use each. A code signs in, ends every other session, and leads to enrolling
  a new passkey. The operator can replace them all.
- **Sessions.** A random 256-bit token in a cookie (`__Host-`, `Secure`,
  `HttpOnly`, `SameSite=Strict`), only its hash stored, a new token at each
  sign-in and passkey check. A session ends **12 hours** after sign-in,
  whatever happens meanwhile.
- **Sensitive operations** (creating or revoking an app key, adding or
  removing a passkey, replacing the recovery codes; price list changes when
  they come to the admin) need a passkey check younger than **15 minutes**;
  otherwise the admin asks for one first.
- **Ceremonies.** Each challenge is random, single-use and expires after 5
  minutes; the signature counter must move forward when the authenticator
  keeps one (synced passkeys report 0).
- **Rate limit.** 20 requests per minute on the sign-in routes, per user
  of the private network when it names one (`Tailscale-User-Login`, since
  behind `tailscale serve` every request has the same address), else per
  client address; the first refusal of a window goes to the audit log.
  Request bodies hold 64 KiB at most.
- **Every sign-in event is in the audit log** (ADR 0017); a failure tells the
  browser nothing of its cause.
- **Pages.** Server-rendered with Hono's JSX, one stylesheet and one small
  script of our own (the WebAuthn calls, the theme, the command palette and
  the shortcuts), from the admin's origin only: CSP `default-src 'none'`,
  `script-src 'self'` plus the SHA-256 hash of one fixed inline line that
  sets the chosen theme before paint; no other inline code, no inline
  style. Every change must come from the admin's origin and carry the
  session's CSRF token. No SPA framework, no build step.

Synced passkeys (a password manager, a platform keychain) are NIST AAL2,
not AAL3: ASVS 6.3.3 at level 3 asks for a hardware authenticator. The
gap is accepted for now; the compensating controls are the private network,
the 15-minute check before sensitive operations, the 12-hour bound and the
audit log. A hardware security key enrols like any passkey.

## Considered options

- **Better Auth with its passkey plugin.** It fits Bun and SQLite and allows
  passkey-first registration. But for this admin it would only bring
  sessions and a rate limit: the setup token, the recovery codes (its 2FA
  plugin assumes a password), the 12-hour absolute bound, the 15-minute
  passkey check and the audit log would still be written here, the check
  with SimpleWebAuthn, which the plugin uses underneath. It adds about
  fifteen packages (database adapters for engines we do not use, a
  telemetry package) and a user, account and email model the admin has no
  use for.
- **An identity provider** (Pocket ID, Kanidm, Keycloak…). One more service
  to run and secure, for one person; the checks before sensitive operations
  stay in the admin anyway.

## Open questions

- **Inactivity timeout.** Sessions end 12 hours after sign-in; there is no
  shorter timeout for inactivity yet.
- **Checks bound to the operation.** The passkey check is recent, not tied
  to the operation it allows (the operation's digest in the challenge, ASVS
  7.5.3 at level 3).
- **Recovery from the console** (`admin:recover`) when both the passkeys
  and the recovery codes are lost; today that means emptying the sign-in
  tables by hand on the host (runbook, "Every passkey and recovery code
  lost").
- **The private network's identity header** (Tailscale's
  `Tailscale-User-Login`) as an extra check.
