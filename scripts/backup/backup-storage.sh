#!/usr/bin/env bash
# Copies the Supabase Storage buckets (site photos, controlled documents) and
# writes one timestamped, encrypted archive. A database dump does NOT contain
# these files. Full instructions: docs/BACKUP_AND_RESTORE.md
#
# Needs: rclone, gpg, tar.
# Config (names only; never put values in a file in this repo):
#   RCLONE_CONFIG_SUPA_TYPE=s3 and the other RCLONE_CONFIG_SUPA_* variables from
#     docs/BACKUP_AND_RESTORE.md section 5 (endpoint, region, S3 access key id and secret)
#   STORAGE_RCLONE_REMOTE   rclone remote name, default SUPA (so the variables above
#                           are RCLONE_CONFIG_<NAME>_*)
#   BACKUP_BUCKETS          space-separated bucket names, default
#                           "site-photos controlled-documents"
#   BACKUP_PASSPHRASE_FILE  optional file holding the encryption passphrase
# Usage:  scripts/backup/backup-storage.sh [output-folder]   (default ./backups)
#
# Uses rclone copy, never sync, so files deleted from Supabase are not deleted
# from a backup you already hold. Only reads from Supabase. Needs free disk
# space of about the size of the buckets (about 0.5 GB today) in $TMPDIR.
set -euo pipefail
umask 077

remote="${STORAGE_RCLONE_REMOTE:-SUPA}"
buckets="${BACKUP_BUCKETS:-site-photos controlled-documents}"
dest="${1:-backups}"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
work="$(mktemp -d "${TMPDIR:-/tmp}/site-office-files.XXXXXX")"
trap 'rm -rf "$work"' EXIT

rclone lsd "$remote:" >/dev/null || { echo "Cannot list $remote: (check the RCLONE_CONFIG_${remote}_* variables)" >&2; exit 1; }

: > "$work/manifest.txt"
for b in $buckets; do
  mkdir -p "$work/files/$b"
  rclone copy "$remote:$b" "$work/files/$b"
  # Every file in Supabase must now exist locally; non-zero exit stops the script.
  rclone check "$remote:$b" "$work/files/$b" --one-way --size-only >/dev/null
  n="$(find "$work/files/$b" -type f | wc -l | tr -d ' ')"
  bytes="$(rclone size "$work/files/$b" --json | sed -E 's/.*"bytes":([0-9]+).*/\1/')"
  echo "$b|files|$n" >> "$work/manifest.txt"
  echo "$b|bytes|$bytes" >> "$work/manifest.txt"
done

mkdir -p "$dest"
archive="$dest/site-office-files-$stamp.tar.gpg"
gpg_args=(--symmetric --cipher-algo AES256 --output "$archive")
if [ -n "${BACKUP_PASSPHRASE_FILE:-}" ]; then
  gpg_args+=(--batch --pinentry-mode loopback --passphrase-file "$BACKUP_PASSPHRASE_FILE")
fi
tar -C "$work" -cf - manifest.txt files | gpg "${gpg_args[@]}"

cat "$work/manifest.txt"
echo "Wrote $archive ($(du -h "$archive" | cut -f1))."
