#!/usr/bin/env bash
# One command for a scheduled backup: database archive always; Storage files
# archive when BACKUP_STORAGE=1; optional upload to a private store; old local
# archives pruned. Full instructions: docs/BACKUP_AND_RESTORE.md
#
# Config (names only):
#   SUPABASE_DB_URL         required, see backup-database.sh
#   BACKUP_PASSPHRASE_FILE  encryption passphrase file (needed for unattended runs)
#   BACKUP_STORAGE=1        also back up the Storage buckets (see backup-storage.sh)
#   BACKUP_UPLOAD_REMOTE    optional rclone destination for the encrypted archives,
#                           e.g. eustore:site-office-backups  (a PRIVATE bucket in the UK/EU;
#                           configure it with RCLONE_CONFIG_<NAME>_* variables)
#   BACKUP_KEEP_DAYS        delete archives older than this many days, local and
#                           uploaded copies; default 30
# Usage:  scripts/backup/backup.sh [output-folder]   (default ./backups)
set -euo pipefail
umask 077

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dest="${1:-backups}"
keep="${BACKUP_KEEP_DAYS:-30}"
case "$keep" in ''|*[!0-9]*) echo "BACKUP_KEEP_DAYS must be a whole number" >&2; exit 1;; esac
mkdir -p "$dest"
list() { find "$dest" -maxdepth 1 -name 'site-office-*.tar.gpg' | sort; }
before="$(list)"

"$here/backup-database.sh" "$dest"
if [ "${BACKUP_STORAGE:-0}" = "1" ]; then
  "$here/backup-storage.sh" "$dest"
fi

# Only archives written in this run are uploaded.
if [ -n "${BACKUP_UPLOAD_REMOTE:-}" ]; then
  comm -13 <(printf '%s\n' "$before") <(list) | while read -r f; do
    rclone copyto "$f" "$BACKUP_UPLOAD_REMOTE/$(basename "$f")"
    echo "Uploaded $(basename "$f")"
  done
  rclone delete "$BACKUP_UPLOAD_REMOTE" --min-age "${keep}d" --include 'site-office-*.tar.gpg'
fi

# Prune only our own archives, only in the output folder.
find "$dest" -maxdepth 1 -name 'site-office-*.tar.gpg' -mtime "+$keep" -print -delete | sed 's/^/Pruned /'
echo "Backup run finished."
