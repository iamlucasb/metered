---

## status: accepted

# Invoice reminders the operator can turn off

ADR 0021 has the admin remind every unpaid invoice 30, 45 and 60 days after
its date, for every client of the instance. An operator whose e-invoicing
platform already reminds its clients, or who follows his few clients by
hand, would send the same reminder twice, and had no way to stop it but to
leave the mail server unset, which also stops the balance alerts.

This amends ADR 0021 on that point; its other rules hold.

## Decision

- **One switch for the instance.** « Réglages » turns invoice reminders on
  or off, after a passkey check younger than 15 minutes, in the audit log.
  They are on until the operator turns them off: an instance upgraded
  keeps reminding as before.
- **Seen before the first send.** The invoice dialog says, under the amount,
  whether unpaid invoices are reminded at 30, 45 and 60 days, with a link
  to « Réglages »: the operator learns it when he records the invoice, not
  from a client.
- **Off.** No invoice reminder is queued, and those queued but not sent are
  withdrawn, as for an invoice paid or cancelled before they went out
  (« retirée »).
- **On again.** Only the latest step an invoice has reached is sent, as
  after a pause of the admin (ADR 0021); the steps reached while off are
  not sent late.
- **Balance alerts stay.** They warn the client before its calls are
  refused (ADR 0033), and go whatever the switch.

## Considered options

- **A switch per client.** More to set and to show for a handful of
  clients; the platform's reminders are the instance's habit, not a
  client's.
- **Holding the queued reminders while off, sent once on again.** A
  reminder of the 30th day would go on the 70th, with the wrong delay in
  its text.

## Consequences

- The operator who turns them off follows unpaid invoices himself;
  « À traiter » still lists the invoices to collect, and the late ones as
  urgent.
