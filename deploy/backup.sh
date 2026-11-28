#!/usr/bin/env bash
# Backs up the SQLite stores while the services run: the gateway's usage
# store and, when ADMIN_DB is set, the admin's store. For each: a
# consistent snapshot (`VACUUM INTO`, one read transaction, safe in WAL
# mode), checked, encrypted with age to the operator's public key(s), then
# rotated. The private key never needs to be on this host. See
# docs/runbook.md, "Backups".
#
# Needs sqlite3 (3.27 or later) and age. Settings, from the environment:
#
#   GATEWAY_DB           the gateway's store: <data volume>/gateway.sqlite
#   ADMIN_DB             the admin's store: <data volume>/admin.sqlite
#                        (optional)
#   BACKUP_DIR           where the encrypted backups go
#   AGE_RECIPIENTS_FILE  age public keys, one per line (age -R)
#   BACKUP_KEEP          how many backups of each store to keep (default 14)
#
# Writes BACKUP_DIR/gateway-<UTC time>.sqlite.age (and admin-<UTC
# time>.sqlite.age) and prints their names. The plain snapshots only exist
# in a private temporary directory inside BACKUP_DIR, removed on exit.
set -euo pipefail
umask 077

fail() {
  echo "backup: $*" >&2
  exit 1
}

: "${GATEWAY_DB:?GATEWAY_DB: the gateway store, <data volume>/gateway.sqlite}"
: "${BACKUP_DIR:?BACKUP_DIR: where the encrypted backups go}"
: "${AGE_RECIPIENTS_FILE:?AGE_RECIPIENTS_FILE: the age public keys}"
keep="${BACKUP_KEEP:-14}"
[[ "$keep" =~ ^[1-9][0-9]*$ ]] || fail "BACKUP_KEEP: a whole number, 1 or more"
[ -f "$GATEWAY_DB" ] || fail "GATEWAY_DB: no such file"
if [ -n "${ADMIN_DB:-}" ]; then
  [ -f "$ADMIN_DB" ] || fail "ADMIN_DB: no such file"
fi
[ -s "$AGE_RECIPIENTS_FILE" ] || fail "AGE_RECIPIENTS_FILE: no such file, or empty"
command -v sqlite3 >/dev/null || fail "sqlite3 is not installed"
command -v age >/dev/null || fail "age is not installed"
mkdir -p "$BACKUP_DIR"

work="$(mktemp -d "$BACKUP_DIR/.backup.XXXXXX")"
trap 'rm -rf "$work"' EXIT

# backup_store <name> <store file>: one snapshot, checked, encrypted,
# rotated.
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

  # Rotation: the newest BACKUP_KEEP backups of the store stay. The names
  # sort by time.
  find "$BACKUP_DIR" -maxdepth 1 -type f -name "$name-*.sqlite.age" -print |
    sort -r | tail -n +"$((keep + 1))" |
    while IFS= read -r old; do rm -f -- "$old"; done
}

backup_store gateway "$GATEWAY_DB"
if [ -n "${ADMIN_DB:-}" ]; then
  backup_store admin "$ADMIN_DB"
fi
