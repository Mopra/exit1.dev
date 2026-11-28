#!/bin/sh
# Weekly prune of Coolify's .env backups on vps-eu-1.
#
# Coolify writes /data/coolify/source/.env-YYYY-MM-DD-HH-MM-SS on every
# upgrade, and most are byte-identical to the one before. By 2026-11-14 there
# were 200 of them, world-readable. This keeps the oldest copy of each distinct
# content, deletes the identical rest, and sets what is left to mode 600.
#
# Install (as root): cp to /etc/cron.weekly/coolify-env-prune, chmod 755.
# The name must have no dot, or run-parts skips it.
set -eu

DIR=/data/coolify/source
[ -d "$DIR" ] || exit 0

seen=""
# Names sort by date, so the first file with a given hash is the oldest.
for f in "$DIR"/.env-20*; do
  [ -f "$f" ] || continue
  hash=$(sha256sum "$f" | cut -d' ' -f1)
  case " $seen " in
    *" $hash "*) rm -f "$f"; logger -t coolify-env-prune "removed duplicate $f" ;;
    *) seen="$seen $hash"; chmod 600 "$f" ;;
  esac
done
