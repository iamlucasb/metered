---

## status: accepted

# Hourly backups kept by tiers, with an off-host copy

The admin's store holds the credit ledger (ADR 0020) and the gateway's the
cost of every call and the client states it blocks on (ADR 0031, ADR 0032).
Both were backed up once a night by `deploy/backup.sh`, which kept the
newest 14 on the host's own disk: a lost disk lost the backups with it, and
a failure between two nights lost up to a day of ledger changes and usage.
A missed backup went unseen.

## Decision

- **Every hour, both stores**, with `deploy/backup.sh`: a consistent
  snapshot (`VACUUM INTO`), checked, encrypted with age to the operator's
  public keys, as before (ADR 0007). Worst case: an hour lost. Two runs
  never overlap: a run that finds the previous one still going stops
  (`flock`).
- **Kept by tiers**, instead of the newest N: the newest backup of each of
  the last **48 hours**, **30 days** and **12 months** (UTC) that have one,
  as settings (`BACKUP_KEEP_HOURLY`, `BACKUP_KEEP_DAILY`,
  `BACKUP_KEEP_MONTHLY`) with these defaults. Hours, days and months
  without a backup are not counted, so a stopped backup never makes older
  ones go. What is kept is a pure function of the times in the names
  (`deploy/backup-tiers.sh`), tested on its own. `BACKUP_KEEP`, when set,
  keeps the rule before the tiers (the newest N), never with a tier
  setting.
- **An off-host copy after each run**, when `OFFSITE_RCLONE_DEST` is set:
  each new backup is copied with rclone to an S3-compatible object store, a
  bucket of its own, never shared with a consuming app; the
  copy there is pruned by the same tiers. The files are encrypted: the
  bucket needs no other protection than its credentials. A failed copy
  fails the run; it is not retried, the next run copies its own backups. A
  failed listing of the copy there fails the run too: it would otherwise
  never be pruned, unnoticed.
- **A lock is respected, not fought**, and what a delete does under it
  depends on the provider:
  - A bucket lock that refuses deletes and overwrites of locked objects
    (Cloudflare R2's bucket locks do): a backup is deleted there only once
    older than `OFFSITE_LOCK_DAYS`, the lock's retention; a delete the
    store refuses all the same is logged, never fails the run, and is tried
    again at the next run.
  - S3 Object Lock (AWS S3, and the stores that follow it) needs a
    versioned bucket: a plain delete, as rclone sends, is accepted but only
    writes a delete marker; the locked version stays until its retention
    ends, then a rule expiring noncurrent versions removes it.
    `OFFSITE_LOCK_DAYS` may stay 0.

  A bucket expiry rule shorter than the monthly tier silently defeats the
  tiers: such a rule is removed or set beyond 12 months.
- **A heartbeat** (`HEARTBEAT_URL`, a GET) after every backup is made and
  copied off the host, so a missed run is seen by the heartbeat service.
  Its URL is never logged, and reaches curl on its standard input, not on
  its command line, which any user of the host can read.
- **A restore tested every month** (runbook), from the off-host copy, which
  also reads the client state versions of the admin's backup (their count,
  highest and sum), so the resynchronisation an admin restore needs
  (ADR 0031) is known before it is needed. Versions are per client: a
  gateway above the backup proves a change since; equal numbers do not
  prove none.

## Considered options

- **Litestream** (the WAL replicated continuously to object storage,
  seconds of loss). A new dependency and a service to watch, for what an
  hour of loss costs at today's volume: a few operator changes, redone by
  hand, and the usage of a few copies. Revisit when an hour becomes costly.
- **Retention left to the bucket** (a lifecycle rule) off the host. One rule
  cannot keep the newest of each hour, day and month; the tiers would hold
  on the host only.
- **Deleting under a lock that refuses deletes, and logging every
  refusal.** Every hour would log refusals for every backup past its tier
  and still locked: noise that hides a real failure.

## Open questions

- **How long monthly backups stay** beyond 12 months, against the
  operator's accounting duties (invoices themselves are archived by the
  e-invoicing platform).
