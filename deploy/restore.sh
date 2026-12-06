#!/usr/bin/env bash
# Restores a backup made by deploy/backup.sh into a new SQLite file, and
# checks it: integrity, the tables of a gateway or an admin store, their row
# counts. It never overwrites a file: to put a backup back under a service,
# stop the service first and follow docs/runbook.md, "Restoring a backup".
#
#   restore.sh <backup.sqlite.age> <new store file>
#
# Needs sqlite3 and age. AGE_IDENTITY_FILE is the age private key; `-` reads
# it from standard input, so it never touches the disk.
set -euo pipefail
umask 077

fail() {
  echo "restore: $*" >&2
  exit 1
}

[ "$#" -eq 2 ] || fail "usage: restore.sh <backup.sqlite.age> <new store file>"
backup="$1"
target="$2"
: "${AGE_IDENTITY_FILE:?AGE_IDENTITY_FILE: the age private key, or - for standard input}"
[ -f "$backup" ] || fail "no such backup"
[ ! -e "$target" ] || fail "the target exists; restore into a new file"
command -v sqlite3 >/dev/null || fail "sqlite3 is not installed"
command -v age >/dev/null || fail "age is not installed"

partial="$target.partial"
trap 'rm -f "$partial"' EXIT
age --decrypt -i "$AGE_IDENTITY_FILE" -o "$partial" "$backup"

check="$(sqlite3 "$partial" "PRAGMA integrity_check")"
[ "$check" = "ok" ] || fail "the backup fails its integrity check"

count_tables() {
  sqlite3 "$partial" "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name IN ($1)"
}
# Tables added in later releases: counted only when the backup has them.
reports="$(count_tables "'consumption_reports'")"
ledger="$(count_tables "'clients', 'ledger_movements'")"
states="$(count_tables "'client_states'")"
# The client states, their highest version and the sum of their versions,
# for the monthly restore test: a gateway above an admin backup on either
# proves a client changed since that backup; equal numbers do not prove none
# did, versions being per client (runbook, "Restoring a backup").
client_states() {
  if [ "$states" = "1" ]; then
    sqlite3 "$target" "SELECT 'client states: ' || count(*) || ', highest version: ' || coalesce(max(version), 'none') || ', sum of versions: ' || coalesce(sum(version), 0) FROM client_states"
  fi
}
if [ "$(count_tables "'app_keys', 'usage_records'")" = "2" ]; then
  mv "$partial" "$target"
  # Counts only: never a row.
  sqlite3 "$target" "SELECT 'app keys: ' || count(*) FROM app_keys" \
    "SELECT 'usage records: ' || count(*) FROM usage_records" \
    "SELECT 'last usage record: ' || coalesce(max(at), 'none') FROM usage_records"
  if [ "$reports" = "1" ]; then
    sqlite3 "$target" "SELECT 'consumption reports: ' || count(*) FROM consumption_reports"
  fi
  client_states
elif [ "$(count_tables "'operator', 'passkeys', 'audit_log'")" = "3" ]; then
  mv "$partial" "$target"
  # Counts only: never a key, a hash or a session. The audit chain is
  # checked by the admin itself (« Journal ») once the store is back.
  sqlite3 "$target" "SELECT 'passkeys: ' || count(*) FROM passkeys" \
    "SELECT 'audit log entries: ' || count(*) FROM audit_log" \
    "SELECT 'last audit log entry: ' || coalesce(max(seq) || ' ' || max(at), 'none') FROM audit_log"
  if [ "$ledger" = "2" ]; then
    sqlite3 "$target" "SELECT 'clients: ' || count(*) FROM clients" \
      "SELECT 'ledger movements: ' || count(*) FROM ledger_movements"
  fi
  client_states
else
  fail "the backup is neither a gateway store nor an admin store"
fi
