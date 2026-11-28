---

## status: accepted

# A fixed key per app, on the internal network only

The consuming apps call the gateway through the providers' own SDKs, which
can only send a fixed key (`Authorization: Bearer …` or `x-goog-api-key`).
So each app authenticates to the gateway with a **fixed key per app and per
environment**. This deviates from
[OWASP ASVS 5.0](https://github.com/OWASP/ASVS/tree/v5.0.0_release/5.0/en)
requirement 13.2.1 (level 2), which asks service-to-service calls to use
"individual service accounts, short-term tokens, or certificate-based
authentication and not unchanging credentials such as passwords, API keys".
We accept the deviation, with these compensating controls:

- **Internal network only.** The gateway listens on an internal Docker
  network shared with the consuming apps; it has no public route and no user
  interface. Its only outbound traffic goes to the providers.
- **One key per app and per environment**, so one leak is one revocation.
- **Only a hash of each key is stored**, never the key.
- **Per-key limits.** Each key lists the routes it may call and carries a
  safety cap on spending.
- **Rotation every 90 days**, and at once on any doubt. Two keys of the same
  app are valid during a rotation.
- **Alerts on abnormal usage** (cap reached, unusual volume).

mTLS is not needed: every service runs on the same host, behind the
internal network. If a service ever moves to another machine, the link goes
through a private WireGuard-based network restricted to that service and
port, and this ADR is revisited.

## Open questions

- **Cap semantics.** The unit and window of the safety cap (amount per day,
  per month) are not set. Phase 1 enforces neither the cap nor the routes
  per key, only a ceiling on concurrent calls per key (ADR 0014).

Settled in phase 1: keys are provisioned with a command on the gateway's
store before the admin exists (ADR 0014).
