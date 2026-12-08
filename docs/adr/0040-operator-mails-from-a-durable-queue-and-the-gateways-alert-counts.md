---

## status: accepted

# Operator mails: a durable queue per kind, and the gateway's alerts counted in memory

The gateway's alerts (`safety cap reached`, `usage unknown`, `price
missing`, `calls interrupted`, `call refused` in bulk) were log lines only,
and the admin's sign-in events (a sign-in, a passkey added, a recovery code
used) were in the audit log only: the operator learnt of them by reading
logs, or through the runbook's sample watcher. The admin already mails
clients (ADR 0021), but its reminders queue is per client, and the gateway
never calls the admin (ADR 0015).

## Decision

- **Operator mails.** The admin mails the operator alone, at the address
  of the reminders' copy (`OPERATOR_EMAIL`), on eight kinds:
  - security: a sign-in with a passkey, a passkey added, a recovery code
    used;
  - the gateway's alerts: a safety cap reached, calls of unknown usage,
    calls without a price, calls interrupted, and refusals in bulk.
- **A durable queue, one mail per kind and period.** Each mail is queued
  in the admin's file (`operator_mails`), in the same transaction as the
  audit entry of a sign-in event, then sent by the mailer of the
  reminders. A kind's first mail goes at once; what comes within the
  period after it (15 minutes for security, an hour for the gateway's
  alerts) is added to one queued mail, sent at the period's end: a burst
  gives one mail per kind and period, with every event in it, counts
  summed. A mail is marked sent as it goes out, so what comes meanwhile
  waits for the next one; one the SMTP server refuses, or the admin
  stopped sending, is queued again and retried every 30 seconds, with its
  code logged (`mail not sent`). At least once: a mail cut by a stop may
  arrive twice.
- **Nothing queued without an SMTP server.** Without `SMTP_HOST`, operator
  mails are not queued: a sign-in mailed weeks later, once a server is set,
  would mislead. The audit log and the log lines stay.
- **The gateway counts its alerts in memory.** Each alert is counted under
  its kind and details: the app, key and window of a safety cap; the
  provider, operation, model and outcome of a call of unknown usage; the
  provider and model of a call without a price; the oldest start of calls
  interrupted, their count; the metered error type of a call refused.
  Nothing is written on a call's path. A model name that is not a model id
  is counted under no model; past 500 entries, a new model too, so memory
  stays bounded and no alert is lost.
- **Read by the admin through the internal API.** `GET /v1/alerts`, signed
  as every request (ADR 0015, ADR 0026), answers the counts since the
  gateway started, under a random id of its run. At each sync, the admin
  reads them, keeps the last read (`gateway_alert_reads`), and queues what
  grew since: everything again under a new run. The gateway still never
  calls the admin.
- **Refusals in bulk: more than 50 calls refused within 5 minutes**, every
  metered error type together, as the runbook's watcher counted them. The
  admin keeps each read's refusals for 5 minutes (`call_refusals`); over
  50, it mails those not mailed yet, per error type. A safety cap reached
  is also a refusal, and has a mail of its own at once.
- **No content.** A mail holds times, counts, codes, apps, key ids, models
  and passkey names: never a copy ref, a prompt, an output or a key
  (ADR 0005). The answer of `/v1/alerts` holds the same, checked by its
  schema.

## Considered options

- **The gateway writes its alerts to its SQLite file.** Alerts would survive
  a crash, but every refused call, an invalid key's flood included, would
  write on the hot path. In memory, the alerts of the last 30 seconds
  before a crash are lost to the mails; their log lines stay, and the
  calls a crash interrupts are counted when the gateway starts again.
- **The admin derives the alerts from the usage records.** Unknown usage,
  missing prices and interrupted calls are in them, but not the refusals
  nor the safety caps, and the ended calls the admin reads per copy do not
  tell a missing price from unknown usage.
- **One mail per event.** A refused key in a loop, or a runaway app, would
  flood the operator's mailbox; the period keeps one per kind.
- **Holding a security mail for its period too.** An intruder signing in
  just after the operator would be mailed up to 15 minutes late; only the
  mails after the first of a period wait.
- **A mail service's API or a chat webhook.** One more vendor and secret;
  the runbook's watcher stays the way to reach another channel.

## Consequences

- The admin's file gains three tables. The gateway's internal API gains
  `GET /v1/alerts`; an admin of this version logs `gateway alerts not read`
  at each sync on an older gateway, and mails none of its alerts.
- After the admin was down a long time, what the gateway counted meanwhile
  comes in one read: refusals spread over hours may then be mailed as in
  bulk.
- An admin restart loses nothing queued. A gateway restart starts its
  counts again: what it counted after the admin's last read is lost to
  the mails, its log lines kept.
- The runbook's watcher stays useful for what no mail covers: a container
  that dies, the admin's own failures, the internal API's refusals.
