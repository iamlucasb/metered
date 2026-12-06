#!/usr/bin/env bash
# Backs up the SQLite stores while the services run: the gateway's usage
# store and, when ADMIN_DB is set, the admin's store. For each: a
# consistent snapshot (`VACUUM INTO`, one read transaction, safe in WAL
# mode), checked, encrypted with age to the operator's public key(s), then
# pruned by the tiers (ADR 0038). Then, if asked, each new backup is copied
# off the host and the copy there pruned by the same tiers, and a heartbeat
# is called. The private key never needs to be on this host. Meant to run
# every hour; two runs never overlap. See docs/runbook.md, "Backups".
#
# Needs sqlite3 (3.27 or later), age, and backup-tiers.sh next to this
# script; rclone for the off-host copy, curl for the heartbeat. Settings,
# from the environment:
#
#   GATEWAY_DB           the gateway's store: <data volume>/gateway.sqlite
#   ADMIN_DB             the admin's store: <data volume>/admin.sqlite
#                        (optional)
#   BACKUP_DIR           where the encrypted backups go
#   AGE_RECIPIENTS_FILE  age public keys, one per line (age -R)
#   BACKUP_KEEP_HOURLY   the tiers: the newest backup of each of the last
#   BACKUP_KEEP_DAILY    48 hours, 30 days and 12 months (UTC) that have
#   BACKUP_KEEP_MONTHLY  one stay, by default; 0 turns a tier off
#   BACKUP_KEEP          instead of the tiers, the newest BACKUP_KEEP
#                        backups of each store stay (the rule before the
#                        tiers); not with a tier setting
#   OFFSITE_RCLONE_DEST  optional: an rclone destination
#                        (<remote>:<bucket>/<path>) each new backup is
#                        copied to, pruned there by the same tiers
#   OFFSITE_LOCK_DAYS    the retention of that destination's lock, in days,
#                        where the lock refuses deletes (default 0): a
#                        backup younger than that is never deleted there
#   HEARTBEAT_URL        optional: called (GET) once every backup is made
#                        and copied off the host
#
# Writes BACKUP_DIR/gateway-<UTC time>.sqlite.age (and admin-<UTC
# time>.sqlite.age) and prints their names. The plain snapshots only exist
# in a private temporary directory inside BACKUP_DIR, removed on exit.
set -euo pipefail
umask 077

here="$(cd "$(dirname "$0")" && pwd)"

fail() {
  echo "backup: $*" >&2
  exit 1
}

warn() {
  echo "backup: $*" >&2
}

# whole <value>: a whole number, 0 or more, without a leading zero.
whole() {
  [[ "$1" =~ ^(0|[1-9][0-9]*)$ ]]
}

: "${GATEWAY_DB:?GATEWAY_DB: the gateway store, <data volume>/gateway.sqlite}"
: "${BACKUP_DIR:?BACKUP_DIR: where the encrypted backups go}"
: "${AGE_RECIPIENTS_FILE:?AGE_RECIPIENTS_FILE: the age public keys}"
keep="${BACKUP_KEEP:-}"
hourly="${BACKUP_KEEP_HOURLY:-48}"
daily="${BACKUP_KEEP_DAILY:-30}"
monthly="${BACKUP_KEEP_MONTHLY:-12}"
if [ -n "$keep" ]; then
  [ -z "${BACKUP_KEEP_HOURLY:-}${BACKUP_KEEP_DAILY:-}${BACKUP_KEEP_MONTHLY:-}" ] ||
    fail "BACKUP_KEEP replaces the tiers: set it or BACKUP_KEEP_HOURLY, _DAILY and _MONTHLY, not both"
  whole "$keep" && [ "$keep" != "0" ] || fail "BACKUP_KEEP: a whole number, 1 or more"
else
  whole "$hourly" || fail "BACKUP_KEEP_HOURLY: a whole number"
  whole "$daily" || fail "BACKUP_KEEP_DAILY: a whole number"
  whole "$monthly" || fail "BACKUP_KEEP_MONTHLY: a whole number"
  [ "$((hourly + daily + monthly))" -gt 0 ] ||
    fail "BACKUP_KEEP_HOURLY, _DAILY and _MONTHLY: one at least above 0"
  [ -x "$here/backup-tiers.sh" ] || fail "backup-tiers.sh: put it next to backup.sh"
fi
offsite="${OFFSITE_RCLONE_DEST:-}"
offsite="${offsite%/}"
lock_days="${OFFSITE_LOCK_DAYS:-0}"
whole "$lock_days" || fail "OFFSITE_LOCK_DAYS: a whole number of days"
[ -f "$GATEWAY_DB" ] || fail "GATEWAY_DB: no such file"
if [ -n "${ADMIN_DB:-}" ]; then
  [ -f "$ADMIN_DB" ] || fail "ADMIN_DB: no such file"
fi
[ -s "$AGE_RECIPIENTS_FILE" ] || fail "AGE_RECIPIENTS_FILE: no such file, or empty"
command -v sqlite3 >/dev/null || fail "sqlite3 is not installed"
command -v age >/dev/null || fail "age is not installed"
if [ -n "$offsite" ]; then
  command -v rclone >/dev/null || fail "OFFSITE_RCLONE_DEST is set but rclone is not installed"
fi
if [ -n "${HEARTBEAT_URL:-}" ]; then
  command -v curl >/dev/null || fail "HEARTBEAT_URL is set but curl is not installed"
fi
mkdir -p "$BACKUP_DIR"

work=""
lock_dir=""
cleanup() {
  if [ -n "$work" ]; then rm -rf "$work"; fi
  if [ -n "$lock_dir" ]; then rmdir "$lock_dir"; fi
}
trap cleanup EXIT

# One run at a time: an hourly run still going when the next one starts
# makes the next one stop. flock's lock goes with the process; where flock
# is missing (not Linux), a directory stands for it, removed on exit.
if command -v flock >/dev/null; then
  exec 9>"$BACKUP_DIR/.backup-lock"
  flock -n 9 || fail "another backup is still running"
else
  mkdir "$BACKUP_DIR/.backup-lock.d" 2>/dev/null ||
    fail "another backup is still running (or $BACKUP_DIR/.backup-lock.d was left by a killed run)"
  lock_dir="$BACKUP_DIR/.backup-lock.d"
fi

work="$(mktemp -d "$BACKUP_DIR/.backup.XXXXXX")"

# expired: reads the names of one store's backups, prints those to delete.
expired() {
  if [ -n "$keep" ]; then
    { grep -E '^[a-z]+-[0-9]{8}T[0-9]{6}Z\.sqlite\.age$' || true; } |
      sort -r | tail -n +"$((keep + 1))"
  else
    "$here/backup-tiers.sh" "$hourly" "$daily" "$monthly"
  fi
}

# backup_store <name> <store file>: one snapshot, checked, encrypted,
# pruned.
backup_store() {
  local name="$1" db="$2"
  local snapshot="$work/$name.sqlite"

  # The owner of the store, to give back any WAL file sqlite3 creates when
  # the service is stopped: the service's user must keep opening them.
  local owner
  owner="$(stat -c '%u:%g' "$db" 2>/dev/null || stat -f '%u:%g' "$db")"

  # The path goes in as an SQL string literal: quotes doubled.
  local quote="'"
  sqlite3 "$db" ".timeout 10000" \
    "VACUUM INTO '${snapshot//$quote/$quote$quote}'" >/dev/null
  local wal
  for wal in "$db-wal" "$db-shm"; do
    if [ -e "$wal" ] && [ "$(id -u)" = "0" ]; then chown "$owner" "$wal"; fi
  done

  local check
  check="$(sqlite3 "$snapshot" "PRAGMA integrity_check")"
  [ "$check" = "ok" ] || fail "the $name snapshot fails its integrity check"

  local file
  file="$name-$(date -u +%Y%m%dT%H%M%SZ).sqlite.age"
  age --encrypt -R "$AGE_RECIPIENTS_FILE" -o "$work/$file" "$snapshot"
  rm -f "$snapshot"
  mv "$work/$file" "$BACKUP_DIR/$file"
  echo "$file"
  made+=("$file")

  # The names sort by time.
  find "$BACKUP_DIR" -maxdepth 1 -type f -name "$name-*.sqlite.age" -print |
    sed 's|.*/||' | expired |
    while IFS= read -r old; do rm -f -- "${BACKUP_DIR:?}/$old"; done
}

# prune_offsite <listing> <name>: deletes off the host the backups of a store
# the tiers no longer keep and the object lock no longer holds. A delete the
# store refuses (a lock longer than OFFSITE_LOCK_DAYS) is logged and tried
# again at the next run; it never fails the backup.
prune_offsite() {
  local listing="$1" name="$2" old stamp
  printf '%s\n' "$listing" | { grep -E "^$name-" || true; } | expired |
    while IFS= read -r old; do
      stamp="${old#"$name"-}"
      stamp="${stamp%.sqlite.age}"
      if [[ "$stamp" > "$locked_after" ]]; then continue; fi
      if rclone deletefile "$offsite/$old" </dev/null; then
        echo "off-host: deleted $old"
      else
        warn "off-host: $old not deleted (an object lock?); tried again at the next run"
      fi
    done
}

made=()
backup_store gateway "$GATEWAY_DB"
if [ -n "${ADMIN_DB:-}" ]; then
  backup_store admin "$ADMIN_DB"
fi

# The off-host copy, once every local backup is made: a failed copy never
# costs a local backup, but it fails the run, and no heartbeat goes.
if [ -n "$offsite" ]; then
  for file in "${made[@]}"; do
    rclone copyto "$BACKUP_DIR/$file" "$offsite/$file" ||
      fail "the off-host copy of $file failed"
    echo "off-host: copied $file"
  done

  # A backup made after this time is still under the lock.
  now="$(date -u +%s)"
  since=$((now - lock_days * 86400))
  locked_after="$(date -u -d "@$since" +%Y%m%dT%H%M%SZ 2>/dev/null ||
    date -u -r "$since" +%Y%m%dT%H%M%SZ)"
  # A listing that fails would leave the copy there never pruned: the run
  # fails, so the missing heartbeat tells.
  listing="$(rclone lsf --files-only "$offsite")" ||
    fail "off-host: the backups there could not be listed; none pruned"
  prune_offsite "$listing" gateway
  if [ -n "${ADMIN_DB:-}" ]; then
    prune_offsite "$listing" admin
  fi
fi

# Every backup made and copied off the host, if asked: the heartbeat. Its
# URL may hold a secret: never printed, and given to curl on its standard
# input, not its command line, which any user of the host can read.
if [ -n "${HEARTBEAT_URL:-}" ]; then
  url="${HEARTBEAT_URL//\\/\\\\}"
  url="${url//\"/\\\"}"
  printf 'url = "%s"\n' "$url" | curl -fsS -m 10 --retry 3 -o /dev/null -K - ||
    warn "the heartbeat call failed (the backups are made)"
fi
