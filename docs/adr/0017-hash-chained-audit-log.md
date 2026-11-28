---

## status: accepted

# A hash-chained audit log in the admin's own store

Whoever holds the operator's session can create app keys, so every action
in the admin must leave a trace that cannot be rewritten quietly. The admin
keeps an **audit log** in its own SQLite file: one entry per sign-in event
and per change (setup, sign-in and its failures, passkey checks, sign-out,
passkeys, recovery codes, app keys, monthly exports), with its time in UTC,
its actor, its action and details made of ids, names and counts, never a
secret, a key or a token.

- **Chained.** Each entry stores the SHA-256 of the previous entry's hash
  and of its own content; the first links to 64 zeros. Changing, inserting
  or deleting an entry breaks the chain from there on.
- **Append-only.** SQLite triggers refuse any `UPDATE` or `DELETE` on the
  table.
- **Checked.** The « Journal » page recomputes the whole chain each time it
  opens and names the first broken entry; it shows the head (last number and
  hash) to note down outside the server.

## Consequences

- Someone who can write the file can drop the triggers and rewrite the
  chain from any point to the end, or cut its end: only a copy of the head
  kept elsewhere shows it. Anchoring the head off the machine (by mail, in
  a locked backup bucket) is not built yet.
- The log grows without purge; it holds no personal data beyond the
  operator's actions.

## Open questions

- **Anchoring the head** off the server, and where.
