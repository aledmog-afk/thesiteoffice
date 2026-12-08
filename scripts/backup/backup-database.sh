#!/usr/bin/env bash
# Logical backup of The Site Office's Supabase database.
# Full instructions and the restore procedure: docs/BACKUP_AND_RESTORE.md
#
# Needs: pg_dump and psql, version 17 or newer (the live database is Postgres 17).
# Config: SUPABASE_DB_URL  Postgres connection string (name only here, never
#                          paste the value into a file, chat or commit).
#         BACKUP_PASSPHRASE_FILE  optional file holding the encryption
#                          passphrase; if unset, gpg asks for it.
# Usage:  scripts/backup/backup-database.sh [output-folder]   (default ./backups)
#
# Writes <output-folder>/site-office-<UTC timestamp>.tar.gpg containing:
#   schema.sql             tables, policies, triggers, functions, grants (public)
#   data-public.sql        every row of the public schema
#   data-auth-storage.sql  auth.users, auth.identities, storage.buckets,
#                          storage.objects (metadata only, NOT the files)
#   storage-policies.sql   the access rules on storage.objects (not part of a public-schema dump)
#   verify.txt             row counts and security-object counts at backup time
# Only reads from the database. The unencrypted files never leave the
# temporary folder, which is deleted once the encrypted archive is written.
set -euo pipefail
umask 077

: "${SUPABASE_DB_URL:?Set SUPABASE_DB_URL (Supabase dashboard > Connect > Session pooler)}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dest="${1:-backups}"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
work="$(mktemp -d "${TMPDIR:-/tmp}/site-office-backup.XXXXXX")"
trap 'rm -rf "$work"' EXIT

server_major="$(psql "$SUPABASE_DB_URL" -X -A -t -c 'show server_version_num' | cut -c1-2)"
client_major="$(pg_dump --version | sed -E 's/[^0-9]*([0-9]+).*/\1/')"
if [ "$client_major" -lt "$server_major" ]; then
  echo "pg_dump $client_major is older than the server ($server_major). Install a newer client." >&2
  exit 1
fi

# --no-owner: Supabase-internal owner roles don't exist (or can't be granted) on a new project.
# Privileges (GRANT/REVOKE) are kept on purpose: they are part of the security model.
pg_dump "$SUPABASE_DB_URL" --schema-only --no-owner -n public -f "$work/schema.sql.raw"
# pg_dump writes a bare CREATE SCHEMA public, which fails on any Postgres 15+ / Supabase
# database where public already exists.
sed 's/^CREATE SCHEMA public;$/CREATE SCHEMA IF NOT EXISTS public;/' "$work/schema.sql.raw" > "$work/schema.sql"
rm "$work/schema.sql.raw"
pg_dump "$SUPABASE_DB_URL" --data-only  --no-owner -n public -f "$work/data-public.sql"
pg_dump "$SUPABASE_DB_URL" --data-only  --no-owner \
  -t auth.users -t auth.identities -t storage.buckets -t storage.objects \
  -f "$work/data-auth-storage.sql"
psql "$SUPABASE_DB_URL" -X -A -t -f "$here/storage-policies.sql" > "$work/storage-policies.sql"
psql "$SUPABASE_DB_URL" -X -A -t -F '|' -f "$here/verify-database.sql" > "$work/verify.txt"

mkdir -p "$dest"
archive="$dest/site-office-$stamp.tar.gpg"
gpg_args=(--symmetric --cipher-algo AES256 --output "$archive")
if [ -n "${BACKUP_PASSPHRASE_FILE:-}" ]; then
  gpg_args+=(--batch --pinentry-mode loopback --passphrase-file "$BACKUP_PASSPHRASE_FILE")
fi
tar -C "$work" -cf - schema.sql data-public.sql data-auth-storage.sql storage-policies.sql verify.txt | gpg "${gpg_args[@]}"

echo "Wrote $archive ($(du -h "$archive" | cut -f1))."
echo "Now copy it to your encrypted UK/EU backup location, and test-restore it from time to time."
