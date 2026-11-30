#!/bin/sh
# Daily database backup: a compressed pg_dump of the cc-studio database (accounts, workspaces, classes, exams),
# kept for KEEP_DAYS days. Run by deploy/cc-studio-backup.timer; run it by hand any time.
# Restore into an empty database:  gunzip -c FILE.sql.gz | docker exec -i cc-studio-db psql -U ccstudio -d ccstudio
set -eu
CONTAINER="${DB_CONTAINER:-cc-studio-db}"
DB_USER="${DB_USER:-ccstudio}"
DB_NAME="${DB_NAME:-ccstudio}"
DIR="${BACKUP_DIR:-$HOME/backups/cc-studio}"
KEEP_DAYS="${KEEP_DAYS:-14}"

mkdir -p "$DIR"
chmod 700 "$DIR"
FILE="$DIR/cc-studio-$(date +%Y%m%d-%H%M%S).sql.gz"
# Write to a temporary name first, so a failed dump never looks like a good backup.
docker exec "$CONTAINER" pg_dump -U "$DB_USER" -d "$DB_NAME" --no-owner | gzip -9 > "$FILE.part"
mv "$FILE.part" "$FILE"
chmod 600 "$FILE"
find "$DIR" -name 'cc-studio-*.sql.gz' -mtime "+$KEEP_DAYS" -delete
echo "backup written: $FILE ($(du -h "$FILE" | cut -f1))"
