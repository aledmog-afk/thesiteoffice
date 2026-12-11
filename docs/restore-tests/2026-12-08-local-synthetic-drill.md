# Restore test, 8 Dec 2026: local drill on synthetic data

**What this proves:** the backup scripts in `scripts/backup/` produce encrypted archives that restore, by the steps in `docs/BACKUP_AND_RESTORE.md`, into a brand-new Postgres 17 cluster with identical row counts and security objects, plus a working Storage-files archive.

**What it does not prove:** a restore of the real live database into a real Supabase project. That needs the database password, which only Aled can get from the Supabase dashboard. No live data was dumped, copied or restored. Nothing was written to the live project or its Storage. The only live access was read-only counts via the Supabase connector.

## Setup

- Machine: the build box (Linux). PostgreSQL 17.12, gpg 2.4.7, rclone 1.76.0, GNU tar 1.35.
- **Source cluster** (port 5544, unix socket only, no network listener): database built from `tests/lib/mock_setup.sql` (stand-in for Supabase's own `auth`, `storage` and roles) then `sql/schema.sql` at commit `8c5b0d5`, then seeded with synthetic data (`seed_synthetic.sql`: fake users `*@example.invalid`, one organisation, 4 projects, 3 blocks, 100 plots, 200 snag items, one RFI, one commercial item, 60 storage object rows). Triggers ran for real, so the audit log filled as in normal use (1,440 rows).
- **Target cluster** (port 5545): a second, freshly initialised cluster, to mimic a new project. `mock_setup.sql` applied first (a new Supabase project arrives with `auth`, `storage`, `anon`, `authenticated`).
- Fake bucket: 60 random-byte files of 800 kB in `site-photos/synthetic/` and 3 of 30 kB in `controlled-documents/p1/`, read through rclone's local backend named `SUPA`.
- Passphrase: a throwaway string in a `chmod 600` file in the scratch folder. Connection strings were local socket paths. No secrets of any kind were used.

## Commands (all paths relative to the scratch folder)

```bash
# Backup: database + files, upload to a second (local) remote, prune old archives
export SUPABASE_DB_URL="host=<scratch>/tmp port=5544 user=postgres dbname=tso_src"
export BACKUP_PASSPHRASE_FILE=<scratch>/tmp/pass.txt BACKUP_STORAGE=1 BACKUP_KEEP_DAYS=30
export RCLONE_CONFIG_SUPA_TYPE=local RCLONE_CONFIG_OFFSITE_TYPE=local BACKUP_UPLOAD_REMOTE="OFFSITE:<scratch>/tmp/offsite"
touch -d '40 days ago' backups/site-office-OLD.tar.gpg          # prune test
(cd fakestore && ../repo/scripts/backup/backup.sh ../backups)

# Restore from the OFFSITE copy into the fresh cluster
gpg --decrypt site-office-<ts>.tar.gpg | tar -C restore -xf -
createdb tso_restored && psql -d tso_restored -f tests/lib/mock_setup.sql
psql -d tso_restored --single-transaction --variable ON_ERROR_STOP=1 \
  --file restore/schema.sql --command 'SET session_replication_role = replica' \
  --file restore/data-public.sql --file restore/data-auth-storage.sql
psql -d tso_restored --variable ON_ERROR_STOP=1 --file restore/storage-policies.sql
psql -d tso_restored -X -A -t -F '|' -f scripts/backup/verify-database.sql > restored_report.txt
diff source_report.txt restored_report.txt                          # empty
diff restore/verify.txt restored_report.txt                         # empty
# files
gpg --decrypt site-office-files-<ts>.tar.gpg | tar -C restore_files -xf -
rclone copy restore_files/files/<bucket> NEW:<bucket>               # NEW = local stand-in for the new project
rclone check fakestore/<bucket> newstore/<bucket> --one-way
```

## Elapsed times

| Step | Time |
|---|---|
| Backup run: database dump, 47 MB files copy and check, two encrypted archives, upload, prune | 3.2 s |
| Decrypt and unpack database archive | 0.39 s |
| Create database and apply mock environment | 0.20 s |
| Restore schema and data (single transaction, 2.3 MB data) | 0.91 s |
| Re-create storage policies | 0.04 s |
| Verify report | 0.07 s |
| Decrypt and unpack files archive (47 MB) | 0.85 s |
| Copy files back | 0.55 s |
| **Whole restore drill, archive in hand to verified** | **3.0 s** |

Archive sizes: database 420 KB, files 46 MB. These are local, tiny and on an SSD, so they say nothing about the real timing, which will be dominated by network transfer of about 453 MiB of photos and by the manual steps.

## Comparison: source vs restored

`diff` of the source report, the report recorded inside the backup (`verify.txt`) and the restored report: **empty (identical)**. `88` `public` tables, `22` non-empty and `66` empty, all equal.

| Table | Source | Restored | |
|---|---|---|---|
| `public.audit_log` | 1440 | 1440 | match |
| `public.block_milestones` | 42 | 42 | match |
| `public.blocks` | 3 | 3 | match |
| `public.commercial_items` | 1 | 1 | match |
| `public.handover_documents` | 818 | 818 | match |
| `public.internal_milestones` | 3300 | 3300 | match |
| `public.module_roles` | 5 | 5 | match |
| `public.organisation_members` | 1 | 1 | match |
| `public.organisations` | 1 | 1 | match |
| `public.party_role_capabilities` | 24 | 24 | match |
| `public.plots` | 100 | 100 | match |
| `public.progress_migration_runs` | 2 | 2 | match |
| `public.progress_stages` | 33 | 33 | match |
| `public.project_members` | 4 | 4 | match |
| `public.projects` | 4 | 4 | match |
| `public.quality_gates` | 412 | 412 | match |
| `public.rfis` | 1 | 1 | match |
| `public.snag_items` | 200 | 200 | match |
| `public.snag_lists` | 100 | 100 | match |
| `auth.users` | 3 | 3 | match |
| `storage.buckets` | 2 | 2 | match |
| `storage.objects` | 60 | 60 | match |

| Check | Source | Restored | |
|---|---|---|---|
| public tables | 85 | 85 | match |
| public tables with RLS enabled | 85 | 85 | match |
| public tables with RLS disabled (expect 0) | 0 | 0 | match |
| policies on public | 247 | 247 | match |
| policies on storage | 5 | 5 | match |
| trg_audit_* triggers | 41 | 41 | match |
| other triggers on public | 72 | 72 | match |
| functions in public (excluding extension-owned) | 214 | 214 | match |
| views in public | 1 | 1 | match |
| indexes in public | 284 | 284 | match |
| foreign keys in public | 259 | 259 | match |

Live comparison for the structural counts (read-only queries on the live project, same definitions): tables 85, RLS enabled 85, RLS disabled 0, policies on `public` 247, policies on `storage` 5, `trg_audit_*` 41, other triggers 72, functions 214, views 1, indexes 284, foreign keys 259: **all equal to the source built from `sql/schema.sql`**. (The brief expected 40 `trg_audit_*` triggers; `sql/schema.sql` and live both have 41.)

Files: `rclone check --one-way` reported 0 differences, 60 matching files in `site-photos` and 3 in `controlled-documents`; the manifest recorded 60 / 48,000,000 bytes and 3 / 90,000 bytes.

## Behaviour checks on the restored database (as the non-superuser `authenticated` role)

- Owner sees 4 projects and 200 snag items.
- An unrelated user sees 0 projects and 0 snag items.
- `audit_log` 1,440 rows before a test insert, 1,441 after one insert (the trigger works after restore); the test was rolled back.

## Findings from the drill (all fixed in the scripts or written into the runbook)

1. `pg_dump` writes a bare `CREATE SCHEMA public;`, which fails on any database where it exists. `backup-database.sh` rewrites it to `IF NOT EXISTS`.
2. A public-schema dump omits the policies on `storage.objects`: the first restore had 0 of the 5. `storage-policies.sql` was added and is restored as a separate step. (The 5 policies are layered across many parts of `sql/schema.sql` history, so replaying the file is the wrong tool.)
3. Without `session_replication_role = replica`: loading `public` before `auth.users` stops at `projects_created_by_fkey`; loading `auth` first stops at a business-rule trigger ("Build stages are created by the system for each block"); carrying on past errors leaves `audit_log` at 2,680 rows against 1,440 in the source.
4. Re-running all of `sql/schema.sql` on a populated database is **not** a pure no-op: it backfilled `internal_milestones` (3,300 to 5,100 rows in the synthetic data) and created one index (`drawings_project_id_idx`) that a first run does not create. The same happened on the source after a re-run, so the restore was faithful. Worth knowing; no live impact assessed, and not changed here.
5. `pg_dump` warns about circular foreign keys (documents / document_revisions, commercial_events, toolbox talks, project_parties). Harmless with the replica role, which is another reason for it.

## Clean-up

Both scratch clusters were stopped and their data directories deleted, the encrypted archives, unpacked dumps, fake bucket, off-site copy and passphrase file were deleted, and the rclone binary download was removed. See the PR description for the confirmation made at the time. No dump of live data was ever taken, so there is no live personal data to delete.
