#!/usr/bin/env bash
# Backs up the gateway's SQLite usage store while the gateway runs: a
# consistent snapshot (`VACUUM INTO`, one read transaction, safe in WAL
# mode), checked, encrypted with age to the operator's public key(s), then
# rotated. The private key never needs to be on this host. See
# docs/runbook.md, "Backups".
#
# Needs sqlite3 (3.27 or later) and age. Settings, from the environment:
#
#   GATEWAY_DB           the store: <data volume>/gateway.sqlite
#   BACKUP_DIR           where the encrypted backups go
#   AGE_RECIPIENTS_FILE  age public keys, one per line (age -R)
#   BACKUP_KEEP          how many backups to keep (default 14)
#
# Writes BACKUP_DIR/gateway-<UTC time>.sqlite.age and prints its name. The
# plain snapshot only exists in a private temporary directory inside
# BACKUP_DIR, removed on exit.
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
[ -s "$AGE_RECIPIENTS_FILE" ] || fail "AGE_RECIPIENTS_FILE: no such file, or empty"
command -v sqlite3 >/dev/null || fail "sqlite3 is not installed"
command -v age >/dev/null || fail "age is not installed"
mkdir -p "$BACKUP_DIR"

work="$(mktemp -d "$BACKUP_DIR/.backup.XXXXXX")"
trap 'rm -rf "$work"' EXIT
snapshot="$work/gateway.sqlite"

# The owner of the store, to give back any WAL file sqlite3 creates when the
# gateway is stopped: the gateway's user must keep opening them.
owner="$(stat -c '%u:%g' "$GATEWAY_DB" 2>/dev/null || stat -f '%u:%g' "$GATEWAY_DB")"

# The path goes in as an SQL string literal: quotes doubled.
quote="'"
sqlite3 "$GATEWAY_DB" ".timeout 10000" \
  "VACUUM INTO '${snapshot//$quote/$quote$quote}'" >/dev/null
for wal in "$GATEWAY_DB-wal" "$GATEWAY_DB-shm"; do
  if [ -e "$wal" ] && [ "$(id -u)" = "0" ]; then chown "$owner" "$wal"; fi
done

check="$(sqlite3 "$snapshot" "PRAGMA integrity_check")"
[ "$check" = "ok" ] || fail "the snapshot fails its integrity check"

name="gateway-$(date -u +%Y%m%dT%H%M%SZ).sqlite.age"
age --encrypt -R "$AGE_RECIPIENTS_FILE" -o "$work/$name" "$snapshot"
mv "$work/$name" "$BACKUP_DIR/$name"
echo "$name"

# Rotation: the newest BACKUP_KEEP backups stay. The names sort by time.
find "$BACKUP_DIR" -maxdepth 1 -type f -name 'gateway-*.sqlite.age' -print |
  sort -r | tail -n +"$((keep + 1))" |
  while IFS= read -r old; do rm -f -- "$old"; done
