#!/usr/bin/env bash
# Backs up the relay's LMDB database. Org history is the product — treat it
# like a database, not a cache (docs/runbooks.md §9, phase 3).
#
# strfry export writes the DB as newline-delimited JSON events, which is
# both a backup and re-importable via `strfry import`.
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-/var/backups/relay}"
OFFSITE="${OFFSITE_RSYNC_TARGET:-}"   # e.g. user@backuphost:/srv/relay-backups
STAMP=$(date +%F)

mkdir -p "$BACKUP_DIR"
docker compose -f "$(dirname "$0")/docker-compose.yml" exec -T strfry \
  strfry export /etc/strfry/strfry.conf > "$BACKUP_DIR/relay-$STAMP.ndjson"

# Keep two weeks locally.
find "$BACKUP_DIR" -name "relay-*.ndjson" -mtime +14 -delete

if [ -n "$OFFSITE" ]; then
  rsync -a "$BACKUP_DIR/relay-$STAMP.ndjson" "$OFFSITE/"
fi

echo "backup complete: $BACKUP_DIR/relay-$STAMP.ndjson"
