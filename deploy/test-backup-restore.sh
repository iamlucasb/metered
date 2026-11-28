#!/usr/bin/env bash
# Checks deploy/backup.sh and deploy/restore.sh on a throwaway store, without
# Docker: a gateway store (the gateway's own code and schema) is held open by
# a writer, its last writes still in the WAL file, as under a running
# gateway. It is backed up three times with BACKUP_KEEP=2, then the newest
# backup is restored, with the private key read from standard input, and
# compared. Synthetic data only. Needs bun, sqlite3 and age.
#
#   deploy/test-backup-restore.sh
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(dirname "$here")"
tmp="$(mktemp -d)"
writer=""
cleanup() {
  if [ -n "$writer" ]; then
    kill "$writer" 2>/dev/null || true
    wait "$writer" 2>/dev/null || true
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

age-keygen -o "$tmp/identity.txt" 2>/dev/null
age-keygen -y "$tmp/identity.txt" >"$tmp/recipients.txt"
mkdir "$tmp/data" "$tmp/backups"
db="$tmp/data/gateway.sqlite"

# The writer: two app keys and 50 usage records, then it stays open.
cat >"$tmp/writer.ts" <<EOF
import { Database } from "bun:sqlite";
import { openStore } from "$root/apps/gateway/src/store";
const store = openStore("$db");
store.addAppKey("sample-app-test");
for (let i = 0; i < 50; i += 1) {
  store.recordUsage({
    at: new Date(Date.UTC(2030, 0, 1, 0, 0, i)).toISOString(),
    app: "sample-app-test",
    keyId: 1,
    copyRef: "copy_ref_example_0001",
    attemptRef: "attempt_ref_example_0001",
    provider: "openai",
    operation: "responses",
    model: "example-openai-text-model",
    status: 200,
    outcome: "completed",
    durationMs: 10,
    usage: { inputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 10, units: 0 },
    costMicroUsd: 180,
    priceListVersion: "example-0",
  });
}
// A second app key through a connection that never checkpoints: it stays in
// the WAL file only.
const late = new Database("$db");
late.run("PRAGMA wal_autocheckpoint = 0");
late.run("INSERT INTO app_keys (app, key_hash, created_at) VALUES ('sample-app-late', randomblob(32), '2030-01-02T00:00:00.000Z')");
await Bun.write("$tmp/ready", "");
// Keeps both connections referenced, so they are never closed.
setInterval(() => [store, late], 1000);
EOF
(cd "$root" && exec bun "$tmp/writer.ts") &
writer=$!
for _ in $(seq 1 100); do
  [ -e "$tmp/ready" ] && break
  sleep 0.1
done
[ -e "$tmp/ready" ] || fail "the writer did not start"
[ -s "$db-wal" ] || fail "the last write is not in the WAL file"

export GATEWAY_DB="$db" BACKUP_DIR="$tmp/backups" \
  AGE_RECIPIENTS_FILE="$tmp/recipients.txt" BACKUP_KEEP=2
for _ in 1 2 3; do
  "$here/backup.sh" >/dev/null
  sleep 1
done

count="$(find "$tmp/backups" -maxdepth 1 -name 'gateway-*.sqlite.age' | wc -l | tr -d ' ')"
[ "$count" = "2" ] || fail "rotation: $count backups kept, 2 expected"
[ -z "$(find "$tmp/backups" -mindepth 1 -name '.backup.*')" ] ||
  fail "a temporary snapshot was left behind"
if grep -q "sample-app-test" "$tmp"/backups/gateway-*.sqlite.age; then
  fail "a backup is not encrypted"
fi

newest="$(find "$tmp/backups" -maxdepth 1 -name 'gateway-*.sqlite.age' | sort | tail -n 1)"
AGE_IDENTITY_FILE=- "$here/restore.sh" "$newest" "$tmp/restored.sqlite" \
  <"$tmp/identity.txt" >"$tmp/restore.out"
grep -qx "app keys: 2" "$tmp/restore.out" || fail "restored app keys"
grep -qx "usage records: 50" "$tmp/restore.out" || fail "restored usage records"

if AGE_IDENTITY_FILE=- "$here/restore.sh" "$newest" "$tmp/restored.sqlite" \
  <"$tmp/identity.txt" 2>/dev/null; then
  fail "restore overwrote an existing file"
fi

echo "ok: backup, rotation and restore"
