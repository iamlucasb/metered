---

## status: accepted

# An invoice is cancelled by a credit note, never deleted

An invoice reference recorded by mistake, or for an order the client
cancelled, stayed due: a credit note took its credits out of the balance,
but the invoice was still counted as unpaid, listed to collect, and
reminded at 30, 45 and 60 days (ADR 0021). In France an issued invoice is
never deleted nor edited: it is cancelled by a credit note of the
e-invoicing platform, in full or in part.

## Decision

- **A credit note may name the invoice it cancels**, of the same client.
  What it cancels of the invoice's amount is no longer due; its credits
  leave the balance through the ledger, as a `credit_note` movement, like
  any credit note (ADR 0020). Nothing is deleted or edited: the invoice,
  its grant and the credit note all stay.
- **In full or in part.** The credit notes of an invoice never cancel more
  than its amount, nor take back more than the credits it granted. The
  amount left is due and reminded; an invoice whose whole amount is
  cancelled is shown cancelled, never reminded, never counted as unpaid.
- **« Annuler la facture »**, on each invoice still due, records that
  credit note, prefilled with what is left of the invoice; like every
  change of the ledger it needs a passkey check younger than 15 minutes,
  and it is journaled (`credit_note.recorded`, then `invoice.cancelled`
  once the whole amount is cancelled).
- **A reminder queued for an invoice paid or cancelled before it went out
  is withdrawn**, journaled (`reminder.withdrawn`), never sent.
- A credit note without an invoice keeps its first meaning: credits paid
  back in money.

## Considered options

- **Deleting the invoice reference, or a "cancelled" flag on it.** Simpler,
  but the grant would stay without a movement to reverse it, or disappear,
  and nothing would tie the cancellation to the platform's document.
- **An adjustment to take the credits back.** It fixes the balance, not the
  invoice: it stays due and reminded.

## Consequences

- Taking back credits the client already consumed can take the balance
  below zero, and the balance alerts follow (ADR 0021).
