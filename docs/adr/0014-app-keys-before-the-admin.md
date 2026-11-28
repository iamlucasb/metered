---

## status: accepted

# App keys before the admin: a command on the gateway's store

The admin, which will manage app keys, does not exist yet. Until it does,
the operator manages them with a command run next to the gateway, on the
same data volume:

```sh
bun run key:add <app>      # shows the new key once
bun run key:list           # ids, apps, dates; never a key
bun run key:revoke <id>
```

- **Keys.** `mtr_` followed by 32 random bytes in base64url. Shown once,
  never stored: the SQLite file keeps only its SHA-256, which is enough for
  a random 256-bit secret (no salt or slow hash needed, there is nothing to
  guess).
- **Checks.** On each call the gateway hashes the presented key and
  compares it with every active hash in constant time. The keys are read
  from the store on each call, so a revocation takes effect at once,
  without a restart.
- **Rotation.** An app can hold several active keys: add the new one,
  switch the app, revoke the old one (ADR 0006).

## Consequences

- ADR 0006 also asks for routes allowed per key and a safety cap per key.
  Neither is enforced in phase 1: every key reaches every route, and the
  only per-key limit is a ceiling on concurrent calls
  (`MAX_CONCURRENT_CALLS_PER_KEY`, default 32), which stops a runaway loop
  from flooding the providers but caps no amount.
- Whoever can run a command in the gateway's container can add a key: the
  container is the operator's.

Since phase 2, the admin also creates, lists and revokes app keys, through
the gateway's internal API (ADR 0015), after a recent passkey check
(ADR 0016). The command stays, for the console.

Since ADR 0024, each key carries safety caps and the operations and models
it may use, set with `key:limits` or through the internal API.
