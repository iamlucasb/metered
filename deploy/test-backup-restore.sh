#!/usr/bin/env bash
# Checks deploy/backup.sh, deploy/backup-tiers.sh and deploy/restore.sh on
# throwaway stores, without Docker. First the tiers alone, on lists of names.
# Then a gateway store and an admin store (each service's own code and
# schema) are held open by a writer, their last writes still in the WAL
# files, as under running services. They are backed up three times with
# BACKUP_KEEP=2, then with the tiers, an off-host copy and a heartbeat (a
# fake rclone and a fake curl on the PATH: nothing leaves the machine), and
# the newest backup of each is restored, with the private key read from
# standard input, and compared. Synthetic data only. Needs bun, sqlite3 and
# age.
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

# The tiers: a pure function of the names, whatever their order. With 2
# hourly, 2 daily and 2 monthly: the newest of each of the 2 newest hours,
# days and months that have a backup stay; a name that is not a backup's
# never goes.
tiers="$here/backup-tiers.sh"
printf '%s\n' \
  gateway-20291231T231700Z.sqlite.age \
  gateway-20300131T231700Z.sqlite.age \
  gateway-20300201T001700Z.sqlite.age \
  gateway-20300228T231700Z.sqlite.age \
  gateway-20300313T101700Z.sqlite.age \
  gateway-20300314T101700Z.sqlite.age \
  gateway-20300314T231700Z.sqlite.age \
  gateway-20300315T081700Z.sqlite.age \
  gateway-20300315T091700Z.sqlite.age \
  gateway-20300315T101700Z.sqlite.age \
  gateway-latest.sqlite.age >"$tmp/tiers-in.txt"
expected="gateway-20300315T081700Z.sqlite.age
gateway-20300314T101700Z.sqlite.age
gateway-20300313T101700Z.sqlite.age
gateway-20300201T001700Z.sqlite.age
gateway-20300131T231700Z.sqlite.age
gateway-20291231T231700Z.sqlite.age"
[ "$("$tiers" 2 2 2 <"$tmp/tiers-in.txt")" = "$expected" ] ||
  fail "tiers: not the newest of each hour, day and month"
[ "$(sort -r "$tmp/tiers-in.txt" | "$tiers" 2 2 2)" = "$expected" ] ||
  fail "tiers: the order of the names changes what is kept"
[ "$("$tiers" 0 0 1 <"$tmp/tiers-in.txt" | wc -l | tr -d ' ')" = "9" ] ||
  fail "tiers: one monthly keeps the newest backup alone"
[ -z "$("$tiers" 48 30 12 <"$tmp/tiers-in.txt")" ] ||
  fail "tiers: a backup went while its tiers had room"
[ -z "$("$tiers" 48 30 12 </dev/null)" ] || fail "tiers: no backup, nothing to delete"

# A year and more of hourly backups, the newest at 2030-03-15 10:17 UTC, with
# the default tiers: 48 hourly; 27 daily more (the 3 newest days end inside
# the 48 hours); 10 monthly more (February's newest is a daily).
awk 'BEGIN {
  split("31 28 31 30 31 30 31 31 30 31 30 31", days, " ")
  for (y = 2029; y <= 2030; y++)
    for (m = 1; m <= 12; m++)
      for (d = 1; d <= days[m]; d++)
        for (h = 0; h < 24; h++) {
          stamp = sprintf("%04d%02d%02dT%02d1700Z", y, m, d, h)
          if (stamp > "20300315T101700Z") exit
          print "gateway-" stamp ".sqlite.age"
        }
}' >"$tmp/hourly.txt"
"$tiers" 48 30 12 <"$tmp/hourly.txt" >"$tmp/hourly-deleted.txt"
kept="$(($(wc -l <"$tmp/hourly.txt") - $(wc -l <"$tmp/hourly-deleted.txt")))"
[ "$kept" = "85" ] || fail "tiers: $kept hourly backups kept, 85 expected"
for name in 20300315T101700Z 20300313T111700Z 20300312T231700Z \
  20300214T231700Z 20300131T231700Z 20290430T231700Z; do
  if grep -q "$name" "$tmp/hourly-deleted.txt"; then
    fail "tiers: gateway-$name deleted"
  fi
done
for name in 20300313T101700Z 20300213T231700Z 20290331T231700Z; do
  grep -q "$name" "$tmp/hourly-deleted.txt" || fail "tiers: gateway-$name kept"
done

age-keygen -o "$tmp/identity.txt" 2>/dev/null
age-keygen -y "$tmp/identity.txt" >"$tmp/recipients.txt"
mkdir "$tmp/data" "$tmp/backups"
db="$tmp/data/gateway.sqlite"
admin_db="$tmp/data/admin.sqlite"

# The writer: two app keys and 50 usage records, then it stays open.
cat >"$tmp/writer.ts" <<EOF
import { Database } from "bun:sqlite";
import { openAdminDatabase } from "$root/apps/admin/src/admin-database";
import { createAuditLog } from "$root/apps/admin/src/audit-log";
import { createAuth } from "$root/apps/admin/src/auth";
import { migrateBilling } from "$root/apps/admin/src/billing/billing-schema";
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
// A client state the gateway holds, at version 3.
late.run("INSERT INTO client_states (client_id, version, balance_hundredths, blocking_threshold_hundredths, rate_hundredths_per_million_usd, received_at) VALUES (1, 3, 1000, 0, 100, '2030-01-02T00:00:00.000Z')");
// The admin store: its tables, 20 audit log entries, and a client whose
// state is at version 4.
const admin = openAdminDatabase("$admin_db");
const auditLog = createAuditLog(admin);
createAuth({ db: admin, origin: "https://admin.example.test", auditLog });
for (let i = 0; i < 20; i += 1) {
  auditLog.append("operator", "usage.exported", { month: "2030-01" });
}
migrateBilling(admin);
admin.run("INSERT INTO clients (id, name, billing_email, notes, active, low_balance_threshold_hundredths, created_at) VALUES (1, 'Example client', 'billing@example.test', '', 1, 0, '2030-01-01T00:00:00.000Z')");
admin.run("INSERT INTO client_states (client_id, version, state, versioned_at) VALUES (1, 4, '{}', '2030-01-02T00:00:00.000Z')");
await Bun.write("$tmp/ready", "");
// Keeps the connections referenced, so they are never closed.
setInterval(() => [store, late, admin], 1000);
EOF
(cd "$root" && exec bun "$tmp/writer.ts") &
writer=$!
for _ in $(seq 1 100); do
  [ -e "$tmp/ready" ] && break
  sleep 0.1
done
[ -e "$tmp/ready" ] || fail "the writer did not start"
[ -s "$db-wal" ] || fail "the last write is not in the WAL file"

export GATEWAY_DB="$db" ADMIN_DB="$admin_db" BACKUP_DIR="$tmp/backups" \
  AGE_RECIPIENTS_FILE="$tmp/recipients.txt" BACKUP_KEEP=2
for _ in 1 2 3; do
  "$here/backup.sh" >/dev/null
  sleep 1
done

for name in gateway admin; do
  count="$(find "$tmp/backups" -maxdepth 1 -name "$name-*.sqlite.age" | wc -l | tr -d ' ')"
  [ "$count" = "2" ] || fail "rotation: $count $name backups kept, 2 expected"
done
[ -z "$(find "$tmp/backups" -mindepth 1 -name '.backup.*')" ] ||
  fail "a temporary snapshot was left behind"
if grep -q "sample-app-test" "$tmp"/backups/gateway-*.sqlite.age ||
  grep -q "usage.exported" "$tmp"/backups/admin-*.sqlite.age; then
  fail "a backup is not encrypted"
fi

newest="$(find "$tmp/backups" -maxdepth 1 -name 'gateway-*.sqlite.age' | sort | tail -n 1)"
AGE_IDENTITY_FILE=- "$here/restore.sh" "$newest" "$tmp/restored.sqlite" \
  <"$tmp/identity.txt" >"$tmp/restore.out"
grep -qx "app keys: 2" "$tmp/restore.out" || fail "restored app keys"
grep -qx "usage records: 50" "$tmp/restore.out" || fail "restored usage records"
grep -qx "client states: 1, highest version: 3, sum of versions: 3" "$tmp/restore.out" ||
  fail "restored gateway client states"

if AGE_IDENTITY_FILE=- "$here/restore.sh" "$newest" "$tmp/restored.sqlite" \
  <"$tmp/identity.txt" 2>/dev/null; then
  fail "restore overwrote an existing file"
fi

newest_admin="$(find "$tmp/backups" -maxdepth 1 -name 'admin-*.sqlite.age' | sort | tail -n 1)"
AGE_IDENTITY_FILE=- "$here/restore.sh" "$newest_admin" "$tmp/restored-admin.sqlite" \
  <"$tmp/identity.txt" >"$tmp/restore-admin.out"
grep -qx "passkeys: 0" "$tmp/restore-admin.out" || fail "restored passkeys"
grep -qx "audit log entries: 20" "$tmp/restore-admin.out" ||
  fail "restored audit log entries"
grep -qx "client states: 1, highest version: 4, sum of versions: 4" "$tmp/restore-admin.out" ||
  fail "restored admin client states"

# The tiers, an off-host copy and a heartbeat. A fake rclone keeps the
# off-host copy in a local directory, and refuses to delete the names listed
# in its .locked file, as under a bucket lock that refuses deletes; a fake
# curl records its arguments and the URL of its config on standard input.
mkdir "$tmp/bin" "$tmp/remote"
cat >"$tmp/bin/rclone" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
local_path() { printf '%s/%s\n' "$FAKE_REMOTE" "${1#*:}"; }
case "$1" in
  copyto)
    [ -z "${FAKE_RCLONE_COPY_FAILS:-}" ] || exit 1
    mkdir -p "$(dirname "$(local_path "$3")")"
    cp "$2" "$(local_path "$3")"
    ;;
  lsf)
    [ -z "${FAKE_RCLONE_LIST_FAILS:-}" ] || exit 1
    [ "$2" = "--files-only" ] || exit 2
    dir="$(local_path "$3")"
    if [ -d "$dir" ]; then
      find "$dir" -mindepth 1 -maxdepth 1 -type f ! -name '.*' | sed 's|.*/||'
    fi
    ;;
  deletefile)
    if grep -qxF "${2##*/}" "$FAKE_REMOTE/.locked"; then
      echo "fake rclone: the object is locked" >&2
      exit 1
    fi
    rm "$(local_path "$2")"
    ;;
  *) exit 2 ;;
esac
EOF
cat >"$tmp/bin/curl" <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$FAKE_CURL_ARGS"
[ -z "${FAKE_CURL_FAILS:-}" ] || exit 22
sed -n 's/^url = "\(.*\)"$/\1/p' >>"$FAKE_HEARTBEATS"
EOF
chmod +x "$tmp/bin/rclone" "$tmp/bin/curl"
remote="$tmp/remote/example-bucket/metered"
mkdir -p "$remote"
echo "admin-20000101T000000Z.sqlite.age" >"$tmp/remote/.locked"
rm -f "$tmp"/backups/*.sqlite.age
for dir in "$tmp/backups" "$remote"; do
  for name in gateway admin; do
    : >"$dir/$name-20000101T000000Z.sqlite.age"
    : >"$dir/$name-20000101T001000Z.sqlite.age"
  done
done
rm "$tmp/backups/admin-20000101T000000Z.sqlite.age"
unset BACKUP_KEEP
export PATH="$tmp/bin:$PATH" FAKE_REMOTE="$tmp/remote" \
  FAKE_HEARTBEATS="$tmp/heartbeats.txt" FAKE_CURL_ARGS="$tmp/curl-args.txt" \
  OFFSITE_RCLONE_DEST="offsite:example-bucket/metered/" \
  HEARTBEAT_URL="https://heartbeat.example.test/ping/example"
: >"$tmp/heartbeats.txt"
heartbeats() { wc -l <"$tmp/heartbeats.txt" | tr -d ' '; }

if BACKUP_KEEP=2 BACKUP_KEEP_DAILY=7 "$here/backup.sh" >/dev/null 2>&1; then
  fail "BACKUP_KEEP and a tier accepted together"
fi
if BACKUP_KEEP_DAILY=08 "$here/backup.sh" >/dev/null 2>&1; then
  fail "a tier with a leading zero accepted"
fi
if BACKUP_KEEP_HOURLY=0 BACKUP_KEEP_DAILY=0 BACKUP_KEEP_MONTHLY=0 \
  "$here/backup.sh" >/dev/null 2>&1; then
  fail "tiers that keep nothing accepted"
fi
[ "$(heartbeats)" = "0" ] || fail "a heartbeat without a backup"

# Under a lock longer than the backups' age, nothing goes off the host.
OFFSITE_LOCK_DAYS=36500 "$here/backup.sh" >"$tmp/run.out" 2>&1 ||
  fail "a backup with the tiers and an off-host copy: $(cat "$tmp/run.out")"
for name in gateway admin; do
  count="$(find "$tmp/backups" -maxdepth 1 -name "$name-20[1-9]*.sqlite.age" | wc -l | tr -d ' ')"
  [ "$count" = "1" ] || fail "tiers: $count new $name backups, 1 expected"
  new="$(find "$tmp/backups" -maxdepth 1 -name "$name-20[1-9]*.sqlite.age" | sed 's|.*/||')"
  cmp -s "$tmp/backups/$new" "$remote/$new" || fail "the off-host copy of $new"
  [ -e "$remote/$name-20000101T000000Z.sqlite.age" ] ||
    fail "off-host: a backup under its lock deleted"
done
[ ! -e "$tmp/backups/gateway-20000101T000000Z.sqlite.age" ] ||
  fail "tiers: the older backup of an hour kept"
[ -e "$tmp/backups/gateway-20000101T001000Z.sqlite.age" ] ||
  fail "tiers: the newest backup of an hour deleted"
[ "$(heartbeats)" = "1" ] || fail "no heartbeat after a backup and its copy"
grep -qx "https://heartbeat.example.test/ping/example" "$tmp/heartbeats.txt" ||
  fail "the heartbeat went elsewhere"
if grep -q "heartbeat.example.test" "$tmp/curl-args.txt"; then
  fail "the heartbeat URL on curl's command line"
fi

# Past the lock, the off-host copy is pruned by the same tiers; a delete the
# store refuses is logged, and the backup still succeeds.
sleep 1
"$here/backup.sh" >"$tmp/run.out" 2>&1 ||
  fail "a refused off-host delete failed the backup: $(cat "$tmp/run.out")"
[ ! -e "$remote/gateway-20000101T000000Z.sqlite.age" ] ||
  fail "off-host: the older backup of an hour kept"
[ -e "$remote/gateway-20000101T001000Z.sqlite.age" ] ||
  fail "off-host: the newest backup of an hour deleted"
[ -e "$remote/admin-20000101T000000Z.sqlite.age" ] ||
  fail "the fake rclone deleted a locked object"
grep -q "admin-20000101T000000Z.sqlite.age not deleted" "$tmp/run.out" ||
  fail "a refused off-host delete not logged"
[ "$(heartbeats)" = "2" ] || fail "no heartbeat after a refused off-host delete"
if grep -q "heartbeat.example.test" "$tmp/run.out"; then
  fail "the heartbeat URL logged"
fi

# A lock that holds some backups past their tier: the older backup of an
# hour 10 days ago goes, the older one of an hour 2 days ago stays.
hour_days_ago() {
  local since=$(($(date -u +%s) - $1 * 86400))
  date -u -d "@$since" +%Y%m%dT%H 2>/dev/null || date -u -r "$since" +%Y%m%dT%H
}
old_hour="$(hour_days_ago 10)"
recent_hour="$(hour_days_ago 2)"
for hour in "$old_hour" "$recent_hour"; do
  : >"$remote/gateway-${hour}0000Z.sqlite.age"
  : >"$remote/gateway-${hour}0100Z.sqlite.age"
done
sleep 1
OFFSITE_LOCK_DAYS=5 "$here/backup.sh" >"$tmp/run.out" 2>&1 ||
  fail "a backup with a 5-day lock: $(cat "$tmp/run.out")"
[ ! -e "$remote/gateway-${old_hour}0000Z.sqlite.age" ] ||
  fail "off-host: a backup past its tier and its lock kept"
[ -e "$remote/gateway-${recent_hour}0000Z.sqlite.age" ] ||
  fail "off-host: a backup under its lock deleted"
for hour in "$old_hour" "$recent_hour"; do
  [ -e "$remote/gateway-${hour}0100Z.sqlite.age" ] ||
    fail "off-host: the newest backup of an hour deleted"
done
[ "$(heartbeats)" = "3" ] || fail "no heartbeat after a backup under a lock"

# A failed heartbeat is logged, without its URL; the backups are made.
FAKE_CURL_FAILS=1 "$here/backup.sh" >"$tmp/run.out" 2>&1 ||
  fail "a failed heartbeat failed the backup: $(cat "$tmp/run.out")"
grep -q "the heartbeat call failed" "$tmp/run.out" ||
  fail "a failed heartbeat not logged"
if grep -q "heartbeat.example.test" "$tmp/run.out"; then
  fail "the heartbeat URL logged"
fi

# A failed off-host listing fails the backup, so the copy there is never
# left unpruned unnoticed, and no heartbeat goes.
if FAKE_RCLONE_LIST_FAILS=1 "$here/backup.sh" >"$tmp/run.out" 2>&1; then
  fail "a failed off-host listing accepted"
fi
grep -q "could not be listed; none pruned" "$tmp/run.out" ||
  fail "a failed off-host listing not logged"
[ "$(heartbeats)" = "3" ] || fail "a heartbeat after a failed off-host listing"

# A failed off-host copy fails the backup, and no heartbeat goes.
if FAKE_RCLONE_COPY_FAILS=1 "$here/backup.sh" >/dev/null 2>&1; then
  fail "a failed off-host copy accepted"
fi
[ "$(heartbeats)" = "3" ] || fail "a heartbeat after a failed off-host copy"

# Two runs never overlap: while one holds the lock, the next one stops.
if command -v flock >/dev/null; then
  if flock -n "$tmp/backups/.backup-lock" "$here/backup.sh" >/dev/null 2>&1; then
    fail "a backup ran while another one held the lock"
  fi
else
  mkdir "$tmp/backups/.backup-lock.d"
  if "$here/backup.sh" >/dev/null 2>&1; then
    fail "a backup ran while another one held the lock"
  fi
  rmdir "$tmp/backups/.backup-lock.d"
fi
[ "$(heartbeats)" = "3" ] || fail "a heartbeat from a run that did not back up"
"$here/backup.sh" >/dev/null 2>&1 || fail "the lock outlived its run"

echo "ok: tiers, backup, rotation, off-host copy, heartbeat and restore, gateway and admin"
