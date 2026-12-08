---

## status: accepted, balance alerts replaced by ADR 0033, amended by ADR 0041

# Reminders and balance alerts by mail, never a cut-off

An invoice the client has not paid does not take its credits back: the
admin **reminds**. And a client whose balance runs low is told before its
app blocks.

- **Invoice reminders.** 30, 45 and 60 days after the invoice date, if it
  is not marked paid, a mail goes to the client's billing address with a
  copy to the operator. Once each; after a pause of the admin, only the
  latest one due is sent, not the missed ones.
- **Balance alerts.** When a movement takes the balance under the client's
  threshold (and above zero), a mail goes to the client and the operator;
  when it takes it to zero or below, another one. Once per crossing: the
  balance must go back up before the same alert can go again.
- **Queued, then sent.** A reminder is written in the admin's file in the
  same transaction as what caused it, then sent by SMTP; a refusal or a
  network error leaves it queued for the next try (every 30 seconds) and
  logs its code. Without an SMTP server set, reminders wait in the queue.
- **No copy data.** A mail holds the client's name, the invoice's number,
  date and amount, and balances: never a copy ref, an app, a model or
  anything of a copy.
- **SMTP from the environment.** Host, port, STARTTLS or TLS (plain only on
  localhost), user, password, sender and the operator's address. In tests
  and in `bun run dev`, a fake SMTP server on 127.0.0.1 receives every
  mail; nothing reaches a real mailbox.

Payment terms are the platform's: the reminders' 30, 45 and 60 days match
the French default of 30 days and the 45 and 60 day ceilings, and are not
set per client.

## Considered options

- **Taking the credits back after an unpaid delay.** It would block the
  client's users for an accounting matter, and the app already blocks at
  its own threshold.
- **Mails from the consuming app.** The app would need the invoices; and
  one alert from each side would double them.
- **A mail service's HTTP API.** One more vendor-specific client; SMTP
  works with any of them.

## Consequences

- The admin gets a way out to the SMTP server (its non-internal network)
  and a secret, the SMTP password.
- Clients' billing addresses are personal data the operator holds as the
  one who bills them.
