---

## status: accepted

# Two services in one repository

The platform does two jobs with very different failure costs: the **gateway**
sits on the hot path of every AI call a consuming app makes, while the
**admin** (clients, credit ledger, billing, reminders) is used a few times a
week by one operator. We keep them in one repository and one deployment, but
as two services in two containers, so a crash, an upgrade or a bug in the
admin never stops the calls going through the gateway.

Rules that follow:

- The gateway never calls the admin to serve a request. What it needs to
  serve (app keys, price list) is loaded at start and kept in memory.
- The gateway never reads a client's credit balance and never blocks a call
  for billing reasons. Its only limit is a safety cap per app key, against a
  runaway loop.
- Shared contracts live in `packages/protocol`; code is never imported from
  one app into the other.
- Phase 1 ships the gateway alone. `apps/admin` comes later.

Since phase 2, the gateway keeps the balance the admin last sent for each
app, to answer the app (ADR 0019); it still never uses it to refuse a
call.

## Considered options

- **One service.** Simpler to deploy, but any admin outage or deploy would
  stop every AI call of every consuming app.
- **Two repositories.** Independent releases, but the contracts between them
  (usage records, refs, price list versions) would drift across two
  histories for a single maintainer.
