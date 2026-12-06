#!/usr/bin/env bash
# The tiers of backups kept (ADR 0038): given the names of one store's
# backups, prints those the tiers no longer keep, newest first. Called by
# deploy/backup.sh for its directory and for the off-host copy; keep it next
# to backup.sh.
#
#   backup-tiers.sh <hourly> <daily> <monthly>  <names  >names to delete
#
# Kept: the newest backup of each of the <hourly> newest hours that have a
# backup, of each of the <daily> newest days and of each of the <monthly>
# newest months (UTC, from the time in the name). Hours, days and months
# without a backup are not counted, so backups missed for a while never make
# older ones go. A pure function of the names: no clock, no file is read.
# A name that is not <store>-<YYYYMMDD>T<HHMMSS>Z.sqlite.age is never
# printed.
set -euo pipefail

[ "$#" -eq 3 ] || {
  echo "usage: backup-tiers.sh <hourly> <daily> <monthly>" >&2
  exit 2
}

# The time first, so the newest sorts first whatever the order given; the
# names compare as text, their times being fixed-width UTC.
{ grep -E '^[a-z]+-[0-9]{8}T[0-9]{6}Z\.sqlite\.age$' || true; } |
  awk '{ stamp = $0; sub(/^[a-z]+-/, "", stamp); print stamp "\t" $0 }' |
  sort -r |
  awk -F '\t' -v hourly="$1" -v daily="$2" -v monthly="$3" '
    {
      hour = substr($1, 1, 11); day = substr($1, 1, 8); month = substr($1, 1, 6)
      keep = 0
      if (hours < hourly && hour != last_hour) { hours++; last_hour = hour; keep = 1 }
      if (days < daily && day != last_day) { days++; last_day = day; keep = 1 }
      if (months < monthly && month != last_month) { months++; last_month = month; keep = 1 }
      if (!keep) print $2
    }'
