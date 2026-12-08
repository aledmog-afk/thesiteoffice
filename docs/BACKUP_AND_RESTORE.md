# Backup and restore runbook — The Site Office

Written 8 Dec 2026 for Aled. Plain language, exact commands. Nothing in this
file needs a secret pasted into it: the database password only ever goes into
an environment variable called `SUPABASE_DB_URL` on your own computer.

**Status labels** used throughout: **Verified** (checked on the live project or
in a real drill this session), **Documented** (stated in Supabase's own docs,
linked), **Unverified** (not yet proven; the first real drill must prove it).

---

## 1. The short version

| Question | Answer |
|---|---|
| Does the live project have automatic backups today? | **No.** It is on the Supabase **Free** plan. Free projects get no daily backups and no point-in-time recovery ([Supabase FAQ](https://supabase.com/kb/faqs/platform/free-plan-backups)). Until you upgrade or run the script below, a mistake or a Supabase-side failure means lost data. |
| What do I do about it? | The decision is to **stay on the Free plan**, so the backup is **a scripted dump you run on a schedule, stored away from Supabase, encrypted, and test-restored** (sections 4, 5 and 6). The same script also copies the **photo files**, which no Supabase backup includes on any plan. Pro (about $25/month, section 3) stays the upgrade path if a client or auditor asks for Supabase-side backups. |
| How big is it? | Database 36 MB. Files: 583, of which `site-photos` is 580 files / about 453 MiB (about 475 MB). |
| How long does a restore take? | Database part: seconds to a few minutes (a 2.3 MB synthetic dump restored in about 1 s locally; live is about 36 MB). The slow parts are copying the photos back and the manual re-pointing (section 10). Allow half a day for a first real restore, less once practised. |
| Has a restore been tested? | **Yes, but only on synthetic data on this build machine** ([evidence](restore-tests/2026-12-08-local-synthetic-drill.md)). A restore of the **real** database into a **real** Supabase project has **not** been done. It needs the database password, which only you can get. See section 13. |

### What a backup of each part covers

| Part | In a database dump? | How it is backed up |
|---|---|---|
| Tables, rows, policies, triggers, functions, grants in `public` | Yes | `backup-database.sh` (section 4) |
| User accounts and password hashes (`auth` schema) | Yes, if you include them. The script does. | Same script, file `data-auth-storage.sql` |
| Photo and document **files** (Storage) | **No.** The dump holds only the list of files, not the files. | `backup-storage.sh` (rclone copy, section 5) |
| Access rules on the files (`storage.objects` policies) | **No** (they live in Supabase's own schema). | Script writes `storage-policies.sql` |
| Edge Functions (5) | No | They are in this repo under `supabase/functions/`. Redeploy from git. |
| Auth settings (site URL, redirect URLs, email sender/SMTP, password rules), API keys | No | Set and written down by hand (sections 8 and 9) |
| The website itself | No | It is in git and on Cloudflare Pages |

---

## 2. What is actually on the live project (Verified, read-only counts on 8 Dec 2026)

- Project `nkrgzmxwvydoridmiskl`, Frankfurt (eu-central-1), Free plan, Postgres 17.
- 85 tables in `public`, all with Row Level Security on; 247 policies on `public`; 5 policies on `storage.objects`.
- **41** `trg_audit_*` triggers (the task brief said 40; both `sql/schema.sql` and the live database have 41), 72 other triggers, 214 functions, 1 view, 284 indexes, 259 foreign keys.
- Database roles: all 15 non-system roles are Supabase-managed (`anon`, `authenticated`, `service_role`, `authenticator`, `postgres`, `supabase_*` and so on). **There are no custom roles**, so no `roles.sql` is needed. If a custom role is ever added, back it up with `supabase db dump --role-only` and remember its password is not in any backup.
- Auth: 3 users, 3 identities, 0 two-factor factors. Passwords are hashed and live in `auth.users`.
- Vault: 0 secrets, so the encryption-root-key step in Supabase's restore guide does not apply today. (Re-check if Vault is ever used.)
- Storage buckets, both private:

| Bucket | Files | Size |
|---|---|---|
| `site-photos` | 580 | about 453 MiB |
| `controlled-documents` | 3 | 98 kB |

  The Free plan allows 1 GB of file storage ([pricing](https://supabase.com/pricing)), so `site-photos` is already about 45% of it. Note 510 of the 580 photos belong to deleted projects (separate clean-up decision, not part of this PR). A backup taken now includes them until that decision is made.
- Edge Functions: `invite-party-user`, `commercial-approval-evidence`, `invite-customer`, `register-interest`, `invite-org-staff`. They use only Supabase's built-in environment values, **no custom secrets**.

### Row-count baseline, live, 8 Dec 2026 (counts only, no data)

These will drift as the app is used. Use them as a sanity check on **whether a restored copy is the right shape**, not as an exact target. For an exact check, compare against the `verify.txt` that each backup records.

| Table | Rows |
|---|---|
| `actions` | 1 |
| `audit_log` | 4,508 |
| `block_milestones` | 42 |
| `block_progress_stage_events` | 40 |
| `blocks` | 3 |
| `commercial_items` | 1 |
| `document_revisions` | 3 |
| `documents` | 3 |
| `drawing_page_assignments` | 23 |
| `drawing_pages` | 37 |
| `drawing_pins` | 23 |
| `drawing_uploads` | 24 |
| `drawings` | 21 |
| `external_works_packages` | 1 |
| `external_works_updates` | 7 |
| `handover_documents` | 864 |
| `hs_audit_items` | 38 |
| `hs_audits` | 8 |
| `inspection_findings` | 2 |
| `inspections` | 1 |
| `internal_milestones` | 4,771 |
| `legacy_v69_block_progress` | 2 |
| `legacy_v69_internal_milestones` | 1,474 |
| `legacy_v69_plot_progress` | 85 |
| `legacy_v69_project_progress` | 4 |
| `module_roles` | 5 |
| `monthly_reports` | 4 |
| `org_custom_snag_descriptions` | 1 |
| `org_custom_trades` | 6 |
| `org_meeting_notes` | 1 |
| `org_settings` | 1 |
| `organisation_members` | 2 |
| `organisation_staff_invites` | 1 |
| `organisations` | 1 |
| `party_role_capabilities` | 24 |
| `personal_diary_entries` | 2 |
| `platform_admins` | 1 |
| `plot_progress_overrides` | 82 |
| `plots` | 101 |
| `programme_activities` | 930 |
| `programme_import_runs` | 2 |
| `programmes` | 2 |
| `progress_migration_flags` | 2 |
| `progress_migration_runs` | 2 |
| `progress_snapshots` | 4 |
| `progress_stage_events` | 968 |
| `progress_stage_mapping_log` | 1,389 |
| `progress_stages` | 33 |
| `project_meeting_notes` | 2 |
| `project_members` | 6 |
| `project_module_roles` | 1 |
| `projects` | 4 |
| `quality_gates` | 416 |
| `report_commercial_notes` | 1 |
| `rfi_evidence_links` | 1 |
| `rfis` | 2 |
| `snag_items` | 173 |
| `snag_lists` | 107 |
| `snag_photos` | 12 |
| `specifications` | 7 |
| `toolbox_talk_template_versions` | 30 |
| `toolbox_talk_templates` | 30 |
| `weekly_reports` | 40 |

Empty (0 rows) on live: `block_progress_overrides`, `commercial_approval_requests`, `commercial_events`, `commercial_evidence_links`, `commercial_line_items`, `commercial_signatures`, `dayworks`, `general_queries`, `inspection_finding_photos`, `interest_signups`, `organisation_membership_requests`, `plot_handover_confirmations`, `plot_handover_shares`, `progress_tag_skips`, `project_parties`, `project_party_invites`, `project_party_members`, `toolbox_talk_attendees`, `toolbox_talks`, `variation_dayworks`, `variations`, `weekly_report_diary_entries`.

Also: `auth.users` 3, `auth.identities` 3, `storage.buckets` 2, `storage.objects` 583.

---

## 3. Free plan vs Pro vs Point-in-Time Recovery (Documented)

| | Free (today) | Pro (about $25/month) | Pro + PITR add-on |
|---|---|---|---|
| Automatic backups | **None** | Daily, last **7 days** kept | Continuous. Daily backups stop when PITR is on. |
| Worst-case data loss (RPO) | Whatever happened since your last manual dump | Up to about 24 hours | About 2 minutes |
| Restore in the dashboard | No | Yes (project is offline while it restores) | Yes, to any second inside the window |
| "Restore to a new project" (clone) | **Not available** (paid plans only) | Yes | Yes |
| Photo files included? | No | **No** | **No** |
| Extra cost | | Pro includes $10 of compute credit | About $100/month for 7 days of history (also needs at least a Small compute add-on) |

Sources:
- Backups, plans, retention, PITR, "database backups do not include objects you store via the Storage API": <https://supabase.com/docs/guides/platform/backups>
- Free plan has no automatic backups: <https://supabase.com/kb/faqs/platform/free-plan-backups> (updated 30 Oct 2026)
- Restore to a new project is for paid plans: <https://supabase.com/docs/guides/platform/clone-project>
- PITR pricing: <https://supabase.com/docs/guides/platform/backups#point-in-time-recovery> and <https://supabase.com/docs/guides/platform/manage-your-usage/point-in-time-recovery>
- Plan prices and "daily backups stored for 7 days": <https://supabase.com/pricing>

### What staying on Free means (decision: stay on Free)

- Supabase keeps **no backups of this project**. Your scheduled dump is the only backup, so the time between dumps is the most data you can lose. Daily dumps give the same worst case as Pro's daily backups (up to about 24 hours); weekly dumps mean up to a week.
- There is **no "Restore to a new project" button and no dashboard restore**. You restore by hand, with the steps in section 10. That path was drilled.
- Free projects pause after a week of inactivity ([pricing](https://supabase.com/pricing)). The app is in daily use, so this should not trigger, but a long holiday with nobody signing in could.
- A backup stored in the Supabase account dies with it. That is a point **for** your own copy and is why the archive goes somewhere else.
- Still Pro-only, so not available to you: daily backups, PITR, leaked-password check, session time-boxes (section 9).

Revisit Pro when: a housing association's IT team asks for supplier-side backups, you hold a client contract with a recovery-time clause, or you would lose real money from a day of lost entries. Do **not** buy PITR (about $100/month) at this size: 36 MB and a handful of daily users.

Targets proposed for the retention schedule Adam is drafting: lose at most 24 hours of database entries; be back online within one working day; photos copied at least monthly.

---

## 4. Database backup

### One-off setup (on your own computer, not in this repo)

1. Install the Postgres client tools, **version 17 or newer** (`pg_dump`, `psql`) and `gpg`.
   - Mac: `brew install postgresql@17 gnupg`
   - Ubuntu/Debian: `sudo apt install postgresql-client-17 gnupg` (older releases only offer an earlier version; add the PostgreSQL project's apt repository, <https://www.postgresql.org/download/linux/ubuntu/>. The script refuses to run with a client older than the server.)
   - Windows: use WSL (Ubuntu) and the line above.
2. Get the connection string. Supabase dashboard > project > **Connect**. Use **Session pooler** unless your network has IPv6 (then use Direct). Replace the password placeholder with your database password. If you do not know it, **Database > Settings > Reset password**. That invalidates the old password for anything else that connects with it, so check first that nothing does (nothing in this repo uses it).
3. Put it in an environment variable, **not in a file in this repo and never in chat**:

```bash
read -rs -p "Supabase DB URL: " SUPABASE_DB_URL; export SUPABASE_DB_URL; echo
```

(`read -s` keeps it off screen and out of shell history.)

### The scripts (all in `scripts/backup/`; they take **environment variable names** as inputs and never contain a secret)

| Script | What it does |
|---|---|
| `backup.sh` | The one to schedule. Runs `backup-database.sh`; also `backup-storage.sh` when `BACKUP_STORAGE=1`; uploads the new encrypted archives to a private store when `BACKUP_UPLOAD_REMOTE` is set; deletes archives older than `BACKUP_KEEP_DAYS` (default 30) locally and at that remote. |
| `backup-database.sh` | Database archive (this section). |
| `backup-storage.sh` | Photos and documents archive (section 5). |
| `verify-database.sql` | Read-only counts report used to check a restore (section 11). |
| `storage-policies.sql` | Prints the access rules on `storage.objects` (a public-schema dump does not contain them). |

| Environment variable | Used for |
|---|---|
| `SUPABASE_DB_URL` | Database connection string (Session pooler) |
| `BACKUP_PASSPHRASE_FILE` | File holding the encryption passphrase, for unattended runs. If unset, gpg asks. |
| `BACKUP_STORAGE` | `1` to include the Storage files |
| `RCLONE_CONFIG_SUPA_*` | Supabase S3 endpoint, region, access key id and secret (section 5) |
| `STORAGE_RCLONE_REMOTE`, `BACKUP_BUCKETS` | Remote name (default `SUPA`) and bucket list (default both buckets) |
| `BACKUP_UPLOAD_REMOTE` | rclone destination for off-Supabase copies, e.g. `EUSTORE:site-office-backups`, configured with `RCLONE_CONFIG_EUSTORE_*` |
| `BACKUP_KEEP_DAYS` | Retention, default 30 |

### Take a backup

```bash
scripts/backup/backup.sh ~/site-office-backups          # database only
BACKUP_STORAGE=1 scripts/backup/backup.sh ~/site-office-backups   # database + photos
# or just the database archive on its own:
scripts/backup/backup-database.sh ~/site-office-backups
```

The database script asks for an encryption passphrase (unless `BACKUP_PASSPHRASE_FILE` is set), then writes one file such as
`site-office-20261208T215639Z.tar.gpg` (AES-256) containing:

| File | What it is |
|---|---|
| `schema.sql` | Every table, policy, trigger, function and grant in `public` |
| `data-public.sql` | Every row in `public` |
| `data-auth-storage.sql` | `auth.users`, `auth.identities`, `storage.buckets`, `storage.objects` (the **list** of files only) |
| `storage-policies.sql` | The rules that keep photos and documents private |
| `verify.txt` | Row counts and security-object counts at backup time, for the restore check |

The script only reads from the database. Plain-text files exist only in a temporary folder that is deleted when it finishes. For unattended runs, `BACKUP_PASSPHRASE_FILE=/path/to/file` supplies the passphrase (keep that file `chmod 600`, separate from the backups).

**Passphrase:** store it in your password manager. **If you lose it the backups are unreadable**, and there is no recovery.

### What the script runs (so you can do it by hand)

```bash
pg_dump "$SUPABASE_DB_URL" --schema-only --no-owner -n public -f schema.sql
sed -i.bak 's/^CREATE SCHEMA public;$/CREATE SCHEMA IF NOT EXISTS public;/' schema.sql
pg_dump "$SUPABASE_DB_URL" --data-only --no-owner -n public -f data-public.sql
pg_dump "$SUPABASE_DB_URL" --data-only --no-owner \
  -t auth.users -t auth.identities -t storage.buckets -t storage.objects -f data-auth-storage.sql
psql "$SUPABASE_DB_URL" -X -A -t -f scripts/backup/storage-policies.sql > storage-policies.sql
psql "$SUPABASE_DB_URL" -X -A -t -F '|' -f scripts/backup/verify-database.sql > verify.txt
```

Why these choices (found in the test drill, not guessed):
- `--no-owner` because Supabase's internal owner roles cannot be recreated on a new project.
- The `sed` line is needed because `pg_dump` writes a bare `CREATE SCHEMA public`, which fails on any database where `public` already exists (every Supabase project).
- Grants (`GRANT`/`REVOKE`) are **kept**: they are part of this app's security model.
- Schema, data and Storage policies are separate files, as Supabase recommends (roles, schema, data separately): <https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore>.

### Supabase CLI alternative (Documented)

Supabase's own guide uses the CLI, which needs Docker:

```bash
supabase db dump --db-url "$SUPABASE_DB_URL" -f roles.sql --role-only
supabase db dump --db-url "$SUPABASE_DB_URL" -f schema.sql
supabase db dump --db-url "$SUPABASE_DB_URL" -f data.sql --use-copy --data-only -x "storage.buckets_vectors" -x "storage.vector_indexes"
```

The flag name has changed between CLI versions (`--db-url` in some, `--remote` in the current guide). Run `supabase db dump --help`. The CLI leaves out the `auth` and `storage` schemas from the schema dump, so you would still need `storage-policies.sql` from this repo. The `pg_dump` route above is the one that was drilled.

### How often, how long to keep, where to store

*Proposed; align with the retention schedule.*

- **How often:** at least weekly now; daily once scheduled (cron on a machine you control). Take one **before every database migration** that Adam or I apply to live.
- **Keep:** 30 daily copies, plus the first of each month for 3 months. Backups contain personal data, so a deleted record can survive in a backup for up to this long. Say so in the retention schedule and privacy notice.
- **Where:** the file is already encrypted before it leaves your computer, so the storage location sees only ciphertext. Keep **two** copies in **UK or EU** locations: (1) an encrypted external drive or NAS you hold, (2) an EU-region bucket. Cloudflare R2 with its EU jurisdiction setting is an option that adds no new supplier (Cloudflare is already one); this has **not** been set up or checked. Never store the passphrase beside the backups.
- **Never** commit backups. `backups/` is in `.gitignore` as a safety net only.
- Treat a dump like the live database: it contains names, emails, phone numbers and **password hashes**.

---

## 5. Storage (photos and documents) backup

Database dumps contain only the **list** of files (`storage.objects`), not the files. Supabase backups also exclude them ([docs](https://supabase.com/docs/guides/platform/backups): "Database backups do not include objects you store via the Storage API"). The S3 protocol has no versioning: **deleted files are gone for good** ([S3 compatibility](https://supabase.com/docs/guides/storage/s3/compatibility)).

Size today: `site-photos` 580 files, about 453 MiB (about 475 MB); `controlled-documents` 3 files, 98 kB. (The Free plan allows 1 GB of file storage; 510 of those 580 photos belong to deleted projects, a separate clean-up decision. A backup taken now includes them.)

### Setup (one-off)

1. Dashboard > **Storage > S3 Connection** (<https://supabase.com/dashboard/project/_/storage/s3>): enable S3 and create an **access key**. It gives full access to every bucket and bypasses RLS ([S3 authentication](https://supabase.com/docs/guides/storage/s3/authentication)). Store it in your password manager. Revoke it if you stop using it.
2. Install [rclone](https://rclone.org/install/).
3. Set the variables (nothing is written to disk and nothing goes in this repo):

```bash
export RCLONE_CONFIG_SUPA_TYPE=s3
export RCLONE_CONFIG_SUPA_PROVIDER=Other
export RCLONE_CONFIG_SUPA_ENDPOINT="https://nkrgzmxwvydoridmiskl.storage.supabase.co/storage/v1/s3"
export RCLONE_CONFIG_SUPA_REGION=eu-central-1
export RCLONE_CONFIG_SUPA_FORCE_PATH_STYLE=true
read -rs -p "S3 access key id: " RCLONE_CONFIG_SUPA_ACCESS_KEY_ID; export RCLONE_CONFIG_SUPA_ACCESS_KEY_ID; echo
read -rs -p "S3 secret: " RCLONE_CONFIG_SUPA_SECRET_ACCESS_KEY; export RCLONE_CONFIG_SUPA_SECRET_ACCESS_KEY; echo
rclone lsd SUPA:        # should list site-photos and controlled-documents
```

### Run

```bash
scripts/backup/backup-storage.sh ~/site-office-backups
```

For each bucket it runs `rclone copy` into a temporary folder, runs `rclone check --one-way` (stops with an error if any file in Supabase is missing from the copy), records file counts and bytes in `manifest.txt`, then writes `site-office-files-<timestamp>.tar.gpg` (AES-256) and deletes the temporary folder. It needs about 0.5 GB of free disk space while it runs.

It uses **`copy`, never `sync`**. `sync` would delete from your backup whatever has been deleted from Supabase, which is the accident you are protecting against.

Afterwards compare `manifest.txt` (inside the archive) to the database: files copied should equal `select bucket_id, count(*) from storage.objects group by 1`.

**How often:** monthly at minimum; weekly if photos are uploaded daily. The archive is a **full** copy every time (about 0.5 GB today, and photos do not compress), so a weekly run held for 30 days is about 2 GB per location. Photos are the data you cannot recreate.

**Status:** the script was drilled against a local stand-in for the bucket (rclone's local backend, 63 synthetic files); it has **not** run against Supabase's real S3 endpoint (**Unverified**). The Supabase-documented alternative is a Node script using the service-role key ("Migrating storage objects" in <https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore>); avoid it for routine use because that key bypasses everything.

---

## 6. Scheduling it (free options)

The scripts only help if they run. You decided to stay on Free, so both options below cost nothing.

| | **A. Cron (or equivalent) on your own always-on machine** | **B. GitHub Actions scheduled workflow** |
|---|---|---|
| Cost | Free | Free (public repo) |
| Runs when your machine is off? | **No.** A laptop that is asleep at 02:00 skips the run. Use a desktop, a Raspberry Pi/NAS, or a time when you are working. | **Yes** |
| Where the DB password and S3 keys live | Only on your machine, in a `chmod 600` file outside the repo | As **GitHub repo secrets**, held by GitHub |
| Where the data is processed | Your machine, then straight to your private UK/EU store | **On a GitHub-hosted runner** (location not pinned to UK/EU). Plain-text dumps exist on the runner while the job runs. GitHub becomes another supplier in the paperwork for Tai Tarian data. |
| Public-repo risk | None | **The repo is public (verified).** Workflow logs are public and uploaded artifacts are downloadable by anyone, so an encrypted archive must **never** be uploaded as an artifact: it must be pushed from the runner straight to private storage, which needs write credentials stored as secrets too. A mistake in one workflow line leaks the lot. |
| Who can reach the secrets | You | Anyone who can merge a change to a workflow file. Today that is controlled by your "nothing merges without Aled's yes" rule, which is a process, not a technical lock. |
| Network | Any | GitHub runners are IPv4-only, so the **Session pooler** connection string is mandatory (the direct one needs IPv6) |
| Reliability traps | Missed runs go unnoticed unless you look | In a public repo GitHub **disables scheduled workflows after 60 days without repo activity** ([GitHub docs](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)), silently. Failures email only the last person to edit the schedule. |
| Setup effort | About 20 minutes | About an hour, plus a private destination that does not exist yet |

**Recommendation: A**, with `BACKUP_UPLOAD_REMOTE` pointing at a private UK/EU bucket so the copy is off your machine. It keeps every credential and every plain-text dump on hardware you control, which is the easiest story for a data protection officer. Move to B only when (1) a private UK/EU destination exists, (2) you are happy to list GitHub as a supplier, and (3) someone has been given the job of noticing a disabled schedule. **No workflow file is committed in this PR** for those reasons: it would fail without secrets, and a half-configured one in a public repo is the exact accident to avoid.

### Option A: set it up

1. Create `~/.site-office-backup.env` (**outside the repo**), then `chmod 600` it. Put real values in it yourself; the names are:

```bash
export SUPABASE_DB_URL='<session pooler connection string>'
export BACKUP_PASSPHRASE_FILE="$HOME/.site-office-backup.pass"      # chmod 600, one line, also in your password manager
export BACKUP_UPLOAD_REMOTE='EUSTORE:site-office-backups'          # a PRIVATE UK/EU bucket
export RCLONE_CONFIG_EUSTORE_TYPE=s3                               # plus the provider's other RCLONE_CONFIG_EUSTORE_* values
export RCLONE_CONFIG_SUPA_TYPE=s3                                  # Supabase S3 values from section 5
```

2. Test once by hand: `. ~/.site-office-backup.env && BACKUP_STORAGE=1 scripts/backup/backup.sh ~/site-office-backups`.
3. Schedule it. Linux/WSL/macOS `crontab -e` (daily database at 02:15, database + photos on Sundays at 03:15):

```cron
15 2 * * 1-6 . $HOME/.site-office-backup.env && $HOME/thesiteoffice/scripts/backup/backup.sh $HOME/site-office-backups >> $HOME/site-office-backups/backup.log 2>&1
15 3 * * 0   . $HOME/.site-office-backup.env && BACKUP_STORAGE=1 $HOME/thesiteoffice/scripts/backup/backup.sh $HOME/site-office-backups >> $HOME/site-office-backups/backup.log 2>&1
```

   macOS may need Full Disk Access for `cron`; `launchd` is the alternative. Windows: run it inside WSL and trigger with Task Scheduler.
4. **Check it.** Put a monthly reminder in your calendar: the newest file in `~/site-office-backups` and in the upload bucket should be under 2 days old, `backup.log` should show no errors, and once a quarter do the restore test (section 12).

### Option B outline (only if you later choose it; **untested, not committed**)

- Store `SUPABASE_DB_URL` (session pooler), `BACKUP_PASSPHRASE` (written to a file by the job), the S3 values and the upload-destination values as **repository secrets**. Use `permissions: contents: read` and **no** `actions/upload-artifact` step.
- `on: schedule` plus `workflow_dispatch`; steps: checkout, install `postgresql-client-17` and `rclone`, then run `scripts/backup/backup.sh` with `BACKUP_UPLOAD_REMOTE` set. The archive leaves the runner only through that upload.
- Keep logs free of connection strings (GitHub masks secrets it knows about, but not derived strings).
- Add a calendar reminder to re-enable the schedule at least every 50 days if the repo is quiet.

---

## 7. Auth (users)

- Users live in the `auth` schema, **not** `public`. A default Supabase dump of the schema leaves `auth` out. This repo's script adds `auth.users` and `auth.identities` **data** explicitly.
- **Included:** email addresses, hashed passwords, sign-up dates, identities. People can sign in on a restored project with the same password. The file therefore holds password hashes: treat it as highly sensitive.
- **Not included:** Auth settings (sections 8 and 9), JWT secret and API keys (a new project has new ones, so everyone must sign in again), two-factor secrets (none exist yet; revisit when two-factor ships), and any session.
- If Supabase's `auth` tables have gained columns between the backup and the restore, the `COPY` statements in `data-auth-storage.sql` list columns by name, so extra columns are fine; a column the backup has but the target lacks fails. **Unverified** on a real new project; the first live drill must prove `data-auth-storage.sql` loads. If it does not, the fall-back is Supabase's documented route: the dashboard "Restore to a new project" (paid plans), which copies `auth` for you ([docs](https://supabase.com/docs/guides/platform/clone-project)).

---

## 8. Things not in any dump: write these down once

Keep this list (values in your password manager, not in the repo) so a new project can be configured from nothing:

- **Auth > URL configuration:** Site URL and redirect URLs (`https://thesiteoffice.uk/tracker/...`).
- **Auth > Email / SMTP:** custom SMTP sender if any; email templates.
- **Auth > Sign-in / password rules:** minimum length, leaked-password check (the latter may need Pro; separate PR).
- **Storage settings:** bucket names `site-photos` and `controlled-documents`, both **private**, 50 MB file limit each. They already exist in `storage.buckets`; the restored rows recreate them, but confirm in the dashboard.
- **Edge Functions:** redeploy the five from `supabase/functions/` (`supabase functions deploy`). They need no custom secrets.
- **Front end:** `tracker/js/config.js` (`SUPABASE_URL`, `SUPABASE_ANON_KEY`), `index.html` and the Content-Security-Policy `connect-src` in `_headers` name the project. A restore to a new project needs these updated and redeployed.
- **Cloudflare Pages / DNS:** unchanged by a Supabase restore.

---

## 9. Dashboard settings Aled must set (Free plan)

These live in the Supabase dashboard (<https://supabase.com/dashboard/project/nkrgzmxwvydoridmiskl>), so **nothing in the repo or the database enforces them and nothing here changes them**. The database is the real security boundary for data access; these are the sign-in rules in front of it. I could not read the current values (that needs a Supabase access token), so every "Current value" is **not checked**. Please tick them off yourself and tell Adam what you find.

| # | Setting and where | Set it to | Free? | Why it matters for compliance |
|---|---|---|---|---|
| 1 | **Minimum password length.** Authentication > Sign In / Providers > Email | **12** (Supabase says "anything less than 8 is not recommended"). Length matters more than forced symbols; require lower-case + upper-case + digits only if you want a stricter rule. | Yes | This is the **server-side** minimum. A check in the app page is only for show: anyone can call the Auth API directly and skip it. The in-app minimum (separate PR) must match this number. |
| 2 | **Leaked-password protection** (Pwned Passwords check). Same page | **Not available on Free.** Documented as Pro and above: <https://supabase.com/docs/guides/auth/password-security> | **No (Pro)** | Cannot be turned on while you stay on Free. Compensate with #1. |
| 3 | **Confirm email**. Same page | On | Yes | Stops accounts being created with someone else's address. |
| 4 | **Require current password when changing password**, and **Secure password change** (re-authenticate before changing). Same page (password section) | On | Documented with no plan restriction | Stops a left-open browser or a stolen session from changing the password. |
| 5 | **Allow anonymous sign-ins**. Authentication > Sign In / Providers | Off | Yes | Anonymous users are not needed. Check it is off. |
| 6 | **Allow new users to sign up**. Same page | **Off.** The repo records that it was already switched off (v84; `tests/auth/no_signup.test.mjs` says "Supabase itself has 'Allow new users to sign up' turned off"), and no page calls `signUp`. Accounts come only from invites or from you in the dashboard. **Check it is still off.** | Yes | Open sign-up would let anyone create an account. RLS would still show a stranger no data, but Tai Tarian's paperwork should be able to say who can register. |
| 7 | **Custom SMTP** (email sender). Authentication > Emails > SMTP Settings. **MUST DO, not optional.** | Set up a real sender, preferably one that processes data in the UK/EU and offers a data processing agreement (many have a free tier). Then send a test invite to a non-member address. | Yes (the provider may charge) | **Required for compliance and for invites to work.** The built-in sender only delivers to **members of your Supabase organisation** and sends **2 emails an hour**, and Supabase says it is "not meant for production use" ([docs](https://supabase.com/docs/guides/auth/auth-smtp)). Invite and password-reset emails to ordinary users will fail with "Email address not authorized", which may be the cause of the parked invite error. It also adds the email provider to the supplier list. |
| 8 | **Rate limits.** Authentication > Rate Limits | Leave the defaults: sign-up/sign-in 30 per 5 min per IP; password-reset/confirmation emails one per user per 60 s; token 150 per 5 min ([docs](https://supabase.com/docs/guides/auth/rate-limits)). Once custom SMTP is on, set "emails sent per hour" to a realistic number (for example 30) so a burst of invites is not refused. | Yes | These are the built-in brute-force and email-bombing limits. Do not raise them. The email limit can only be changed after #7. |
| 9 | **CAPTCHA / bot protection** (Cloudflare Turnstile or hCaptcha). Authentication > Attack Protection | Worth doing, but **not a dashboard-only change**: turning it on without code makes every sign-in fail until the app sends a CAPTCHA token. Needs a small app change. | Yes | Credential stuffing defence. Cloudflare is already a supplier. Raise as a separate item. |
| 10 | **Multi-factor (TOTP)**. Authentication > Multi-Factor | Leave app-authenticator (TOTP) **enabled** and do not choose "Verification Disabled". It does nothing until the app has an enrol/verify screen (Phase 2). | TOTP yes (phone-based MFA is a billed add-on, so skip it) | Prerequisite for in-app two-factor ([docs](https://supabase.com/docs/guides/auth/auth-mfa)). Today 0 users have a factor. |
| 11 | **Sessions: JWT expiry.** Authentication > Sessions | Keep **3600 s (1 hour)**, Supabase's recommended default. Do not go below 5 minutes or above 1 hour. | Yes | A shorter token limits how long a stolen token works. |
| 12 | **Sessions: time-box, inactivity timeout, single session per user.** Same page | **Not available on Free** (Pro and above): <https://supabase.com/docs/guides/auth/sessions> | **No (Pro)** | On Free a session lasts until the user signs out. If a client requires idle timeouts, the options are Pro, or an idle sign-out in the app (a convenience, not a security boundary, because a copied token keeps working). Tell Adam if that is wanted. |
| 13 | **URL configuration.** Authentication > URL Configuration | Site URL `https://thesiteoffice.uk/tracker` (confirm the exact path the login uses); redirect URLs: only the production URLs, **no wildcards and no `localhost`** left over | Yes | A loose redirect allow-list lets a crafted reset link send a user to another site. |
| 14 | **Auth audit logs (BETA).** Authentication > Audit Logs | Look at what it shows and for how long | Unverified | Sign-in evidence for a data protection officer; Supabase marks it beta, so do not rely on it. The app's own `audit_log` table is the main trail. |
| 15 | **Your own Supabase login: MFA.** Account > Security (<https://supabase.com/dashboard/account/security>) | Turn on an authenticator app **and register a second device and save the recovery codes** ([docs](https://supabase.com/docs/guides/platform/multi-factor-authentication)) | Yes | The dashboard is the key to every other control in this table. Enabling it signs out your other sessions. |
| 16 | **SSL enforcement.** Database > Settings | Check "Enforce SSL" is on | Not verified for Free | Database connections (including the backup script) should be encrypted in transit. |

**Must-do items:** #1, #3, #6 (check), #7 (custom SMTP), #13 and #15. The rest are recommended or checks.

Changing #1 or #4 affects existing users: Supabase says users whose current password falls short can still sign in but get a `WeakPasswordError` from `signInWithPassword` ([docs](https://supabase.com/docs/guides/auth/password-security)). **Test the sign-in page with a throwaway account** after raising the minimum, before telling the three real users, and check the login page shows the error clearly instead of failing silently. (`login.html`, `reset-password.html` and `invite-password.html` contain no specific handling for a weak-password error, so what a user sees is whatever message Supabase returns; the invite and reset pages are the ones that will hit the new minimum.) Also note that raising the length does not force anyone to change their existing password.

Write the final values somewhere safe (not in the repo): section 8 needs them to rebuild a project.

---

## 10. Restore into a new Supabase project, step by step

Use this if the live project is lost or corrupt, or to rehearse. **Never restore over the live project**; always restore into a new one and switch over when it checks out.

On the Free plan you may have 2 active projects ([pricing](https://supabase.com/pricing)). Check you have a free slot; a second **paid** project is extra cost, so rehearse with a free one and delete it afterwards.

If you are on **Pro**, the quickest route is the dashboard: **Database > Backups > Restore to a new project**, pick a backup ([docs](https://supabase.com/docs/guides/platform/clone-project)); it copies schema, data, roles and `auth` users and keeps the same region. Files are still separate (step 7). The steps below are the manual route, and the only one on Free or when the old project is gone.

1. **Get the archives** from your off-Supabase store and unpack them (the database archive is `site-office-<timestamp>.tar.gpg`, the photos archive is `site-office-files-<timestamp>.tar.gpg`):
```bash
mkdir -m 700 restore restore_files
gpg --decrypt site-office-<timestamp>.tar.gpg       | tar -C restore       -xf -
gpg --decrypt site-office-files-<timestamp>.tar.gpg | tar -C restore_files -xf -
```
2. **Create the new project** (<https://database.new>): region **Central EU (Frankfurt)**, same as live (data stays in the EU). Save its database password in your password manager. Postgres 17.
3. Leave the old project (if it still exists) untouched until step 10.
4. **Connection string** for the new project: Connect > Session pooler. In a **new** shell:
```bash
read -rs -p "NEW project DB URL: " RESTORE_DB_URL; export RESTORE_DB_URL; echo
```
5. **Restore schema and data** (Supabase's documented pattern: `--single-transaction`, stop on first error, triggers off while loading):
```bash
psql --single-transaction --variable ON_ERROR_STOP=1 \
  --file restore/schema.sql \
  --command 'SET session_replication_role = replica' \
  --file restore/data-public.sql \
  --file restore/data-auth-storage.sql \
  --dbname "$RESTORE_DB_URL"
```
   Why `session_replication_role = replica`: it switches off triggers **and** foreign-key checks while loading. Three things were seen in the drill when it was left out: (a) `pg_dump` warns of circular foreign keys (documents / document_revisions, commercial_events, toolbox talks, project_parties), and loading `public` before `auth.users` stopped at the first foreign key (`projects_created_by_fkey`); (b) loading `auth` first, a business-rule trigger then refused a row ("Build stages are created by the system for each block"); (c) letting the load carry on past errors left the audit log with **2,680 rows instead of 1,440**, because the audit triggers wrote a second copy of everything. Keep the `SET` line, and keep `ON_ERROR_STOP`.
   If you get `supabase_admin` ownership errors, Supabase says to comment out the `ALTER ... OWNER TO "supabase_admin"` lines in `schema.sql` ([troubleshooting](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore)). `--no-owner` should avoid it.
6. **Re-create the Storage access rules** (a public-schema dump does not carry them; verified in the drill: without this the restored database has 0 of the 5 policies and photo access is wrong):
```bash
psql --variable ON_ERROR_STOP=1 --file restore/storage-policies.sql --dbname "$RESTORE_DB_URL"
```
   Do **not** instead re-run all of `sql/schema.sql` on a restored database to "fix" this. It works but is not a pure no-op: in the drill a re-run added rows to `internal_milestones` (a backfill) and created an index (`drawings_project_id_idx`) that a first run does not. Harmless there, but it changes data you just restored.
7. **Copy the files back** from the unpacked photos archive to the **new** project's S3 endpoint (enable S3 and create a key in the new project first; new project ref in the endpoint):
```bash
rclone copy restore_files/files/site-photos          NEW:site-photos
rclone copy restore_files/files/controlled-documents NEW:controlled-documents
```
   Configure `NEW` with `RCLONE_CONFIG_NEW_*` variables exactly as in section 5, pointing at the new project. The buckets themselves were recreated by `data-auth-storage.sql` (`storage.buckets`); confirm in the dashboard that both exist and are **private**.
8. **Edge Functions and Auth settings:** deploy the five functions to the new project, and re-enter Auth settings from sections 8 and 9.
9. **Verify** (section 11). Do not go further until every check passes.
10. **Switch over:** edit `tracker/js/config.js`, `index.html` and `_headers` to the new project URL and publishable key, open a PR, and merge on Aled's yes. Everyone signs in again. Keep the old project paused, not deleted, for a few days.

Database passwords and keys: refer to them only by name (`SUPABASE_DB_URL`, `RESTORE_DB_URL`, `RCLONE_CONFIG_*`). Never paste them into chat, a ticket or a commit.

---

## 11. Verify a restore

Run the same read-only report on the source and on the restored copy, then compare:

```bash
psql "$SUPABASE_DB_URL" -X -A -t -F '|' -f scripts/backup/verify-database.sql > live.txt       # or use the backup's verify.txt
psql "$RESTORE_DB_URL"  -X -A -t -F '|' -f scripts/backup/verify-database.sql > restored.txt
diff live.txt restored.txt && echo IDENTICAL
```

It prints counts only, never row contents. Expected shape on live today (8 Dec 2026):

| Check | Expected |
|---|---|
| Row count for every `public` table | Same as source (baseline in section 2; exact match against `verify.txt` from the backup) |
| `auth.users` | 3 |
| `storage.buckets` / `storage.objects` | 2 / 583 |
| Tables in `public` | 85 |
| Tables with RLS enabled | 85, and **0** with RLS disabled |
| Policies on `public` | 247 |
| Policies on `storage` | 5 |
| `trg_audit_*` triggers | **41** |
| Other triggers on `public` | 72 |
| Functions in `public` (excluding extension-owned) | 214 |
| Views / indexes / foreign keys | 1 / 284 / 259 |

Then three checks the counts cannot show:

1. **Files:** `rclone check restore_files/files/<bucket> NEW:<bucket> --one-way` is clean for each bucket, and file counts equal `manifest.txt` and `storage.objects` per bucket.
2. **Access rules work, not just exist.** In the new project's SQL editor (this only reads):
```sql
select count(*) from public.projects;   -- run as the postgres role: sees all
```
   Then sign in to the app (below) as a normal user and confirm you see only your own organisation's projects, and that a signed-out browser cannot load a photo URL.
3. **Sample login:** point a **local copy** of the site (or the rehearsal copy of `config.js`) at the new project, sign in as a real user with their normal password, open a project, open a snag list with a photo, and open one controlled document. If sign-in fails with "invalid login", `auth.users` did not restore correctly (section 6).

The audit trigger check: make one harmless edit as a test user and confirm exactly one new `audit_log` row appears. (The drill did this and the count went up by exactly 1.)

---

## 12. Restore test log (copy this into `docs/restore-tests/<date>-<name>.md` each time)

```markdown
# Restore test <YYYY-MM-DD>

- Run by:
- Source: live project / backup file `site-office-<timestamp>.tar.gpg` (taken <date time> UK)
- Target: new Supabase project `<ref>` (Free/Pro), region
- Data: real / synthetic
- Supabase CLI / pg_dump / psql versions:
- Passphrase retrieved from password manager: yes / no

| Step | Start | End | Elapsed | Result / notes |
|---|---|---|---|---|
| Decrypt and unpack | | | | |
| Create new project | | | | |
| Restore schema + data | | | | |
| Storage policies | | | | |
| Copy files back | | | | |
| Edge Functions deployed | | | | |
| Auth settings re-entered | | | | |
| Verify report diff | | | | |
| Sample login | | | | |

- Row counts match (diff of verify report): yes / no, differences:
- RLS tables / policies public / policies storage / trg_audit_* : ___ / ___ / ___ / ___
- Files copied vs `storage.objects`: ___ / ___
- Total time from "start" to "app usable":
- Problems found and what was changed in this runbook:
- New project deleted afterwards: yes / no (date)
- Dump and files deleted afterwards: yes / no (date)
```

**Retest quarterly** (March, June, September, December), and after any big change (a Supabase plan change, a new schema area that stores files, a Postgres major upgrade). A backup that has never been restored is a hope, not a backup. After each real drill, delete the throwaway project and the dump files.

---

## 13. What is proven and what is not

| Item | Status |
|---|---|
| `backup.sh` (database + files + upload + prune) runs, and its output restores into a fresh Postgres 17 cluster with all 85 tables' row counts and every security-object count identical to the source | **Verified** (synthetic data, local; upload and prune tested against rclone's local backend) |
| Photos archive restores and every file matches the original (`rclone check`, 63 of 63) | **Verified** (synthetic files, local stand-in for the bucket) |
| Restore needs `session_replication_role = replica` (fails on a foreign key without it; audit log doubles to 2,680 rows if errors are ignored) | **Verified** (local) |
| Restore needs `storage-policies.sql` separately (0 of 5 storage policies otherwise) | **Verified** (local) |
| Structural counts (85 / 85 / 247 / 5 / 41 / 72 / 214 / 1 / 284 / 259) match between a fresh build of `sql/schema.sql` and the live database | **Verified** |
| After the restore, a signed-in owner sees their data, an unrelated user sees none, and a new insert writes one audit row | **Verified** (local, mock `auth`) |
| `pg_dump` against Supabase as the `postgres` user can read `auth.users`/`auth.identities` and dump them | **Unverified** (needs the DB password) |
| `data-auth-storage.sql` loads into a real new Supabase project's `auth`/`storage` tables | **Unverified** |
| `COMMENT ON SCHEMA public` and the grants in `schema.sql` load as the `postgres` role on a real project | **Unverified** |
| rclone against Supabase's S3 endpoint, and the S3 endpoint format | **Unverified** |
| Cron lines, upload to a real UK/EU bucket | **Unverified** |
| Current values of every setting in section 9 | **Unverified** (not readable without a Supabase access token) |
| Time for the real restore | **Unverified** (live is about 36 MB; the 2.3 MB drill restored in about 1 s) |

The local drill used a mock `auth`/`storage` environment (`tests/lib/mock_setup.sql`), not a real Supabase project, so it proves the dump and restore **logic** and this app's schema, not Supabase's platform specifics. The first run against the real database needs **you**: only you can get the database password from the dashboard (Connect, or Database > Settings > Reset password). After that, a read-only `backup-database.sh` run against live and a restore into a throwaway free project, then deleting that project, closes every Unverified line above.

## 14. Sources

- Database backups, PITR, plan retention: <https://supabase.com/docs/guides/platform/backups>
- Free plan has no backups: <https://supabase.com/kb/faqs/platform/free-plan-backups>
- Backup and restore using the CLI (roles, schema, data; restore with `psql`; troubleshooting): <https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore>
- Restore to a new project (paid plans; what it copies): <https://supabase.com/docs/guides/platform/clone-project>
- `supabase db dump` reference: <https://supabase.com/docs/reference/cli/supabase-db-dump>
- S3 compatibility and authentication: <https://supabase.com/docs/guides/storage/s3/compatibility>, <https://supabase.com/docs/guides/storage/s3/authentication>
- PITR usage and pricing: <https://supabase.com/docs/guides/platform/manage-your-usage/point-in-time-recovery>
- Plans and prices: <https://supabase.com/pricing>
