---

## status: accepted, amended by ADR 0039

# The admin holds the credit ledger; invoices stay in the e-invoicing platform

The operator sells credits to each client on demand and debits them per
copy. The **credit ledger** lives in the admin's own SQLite file, and the
consuming apps will read their balance from it (through the gateway,
ADR 0019).

- **Append-only movements**, in integer hundredths of a credit, positive
  when credits enter, negative when they leave:
  - **grant**: the credits of an invoice, when its reference is recorded;
  - **debit**: a copy, when its app reports it finished (ADR 0019); since
    ADR 0039, the completed calls of a copy ref, or an app's `internal`
    calls, ended since the last ledger sync, under the key
    `debit:<app>:<copyRef>:<last usage record read>`;
  - **refund**: a copy's debit given back to the client, in full, at most
    once per copy, with a required note;
  - **adjustment**: a signed correction, with a required note;
  - **credit note**: credits paid back in money (the end of a contract),
    taken out against the reference of a credit note of the platform, with
    a required note; or the credits of an invoice the credit note cancels,
    in full or in part (ADR 0029).
- **The balance is the sum of the movements**, never a stored counter. A
  mistake is corrected by a new movement; SQLite triggers refuse any
  `UPDATE` or `DELETE` of a movement, of a price or rate version, and of an
  invoice except marking it paid.
- **Every write** takes the database's write lock (`BEGIN IMMEDIATE`),
  carries an idempotency key (`grant:invoice:<number>`,
  `debit:<app>:<copyRef>`, `refund:<debit>`, `adjustment:<form key>`,
  `credit-note:<number>`), and appends an entry to the hash-chained audit
  log (ADR 0017) in the same transaction: by the operator, or by the admin
  itself for debits and reminders. Every change by the operator needs a
  passkey check younger than 15 minutes (ADR 0016).
- **A ceiling per movement.** One grant, adjustment or credit note moves at
  most `MAX_MOVEMENT_CREDITS` credits (10 000 by default, either way); a
  larger one is refused, against a typo or a hijacked session. Debits and
  refunds follow from real costs and are not capped.
- **Invoices are references.** metered never issues an invoice: in France
  invoices go through a certified e-invoicing platform (numbering, legal
  mentions, Factur-X, archiving). The admin keeps the platform's number,
  the date, the amount in euros, the credits it grants, and the day it was
  paid. Unpaid, it is reminded (ADR 0021); its credits stay.
- **Clients and their apps.** A client has a name, a billing address for
  reminders, notes, a low-balance threshold, and the apps it is debited
  for; an app belongs to one client at a time.

## Considered options

- **A stored balance, updated on each write.** Faster to read, but one
  missed or doubled update and it disagrees with the movements forever.
  The sums are small for one operator's clients.
- **The ledger in the consuming app** (where the first one counts it
  today). Each app would hold its own, and the operator could not see a
  client across apps.
- **Generating invoices in the admin.** A PDF made here is not an
  electronic invoice, and numbering and archiving are the platform's job.

## Consequences

- The audit log grows by one entry per debited copy.
- A client's statement for a month lists its debited copies, the real cost
  in euros, the credits and their value, and exports as CSV for a French
  spreadsheet (a BOM, `;` between fields, decimal commas).
- Refunds of money, payment links and syncing invoices from the platform's
  API are not built; the operator records each invoice reference by hand.
