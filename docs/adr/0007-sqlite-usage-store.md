---

## status: accepted

# SQLite usage store

The gateway writes one usage record per call, on the hot path of every AI
call. It stores them in **one SQLite file in WAL mode, through `bun:sqlite`**,
on the gateway's own data volume: an embedded store in the same process, with
no network hop and no other service that can be down when a call ends.

This replaces the earlier plan of a Postgres database shared with the admin
(one database, one role per service) plus a file buffer for when Postgres is
unreachable. The rule is that nothing on the hot path can fail because
another service is down; an embedded store meets it with one write path
instead of two.

## Consequences

- A failed write never fails the call: the response still reaches the app,
  and the gateway logs the record's metadata (never content) as a "usage
  record not written" line, so it can be re-entered from the logs.

- The data volume is the only writable path of the gateway container; the
  rest of its file system is read-only.
- Backing up the gateway means backing up that file consistently (SQLite
  online backup, not a raw copy of a file in WAL mode).
- The gateway is a single process writing to the file: it does not scale out
  to several replicas on the same store.

## Open questions

- **How the admin reads usage.** The admin sums the usage records of an
  attempt; whether it reads them through a gateway endpoint, a read-only
  mount of the file, or an export is not set.
- **Retention.** How long usage records stay in the gateway once the admin
  has them is not set.
