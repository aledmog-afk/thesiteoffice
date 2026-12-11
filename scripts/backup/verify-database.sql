-- Read-only verification report for The Site Office database.
-- Run it against the live project and against a restored copy, then diff
-- the two outputs (see docs/BACKUP_AND_RESTORE.md, "Verify a restore").
--
--   psql "$SUPABASE_DB_URL" -X -A -t -F '|' -f scripts/backup/verify-database.sql > live.txt
--   psql "$RESTORE_DB_URL"  -X -A -t -F '|' -f scripts/backup/verify-database.sql > restored.txt
--   diff live.txt restored.txt && echo "IDENTICAL"
--
-- It only reads. It prints counts and structure, never row contents.

select 'rows|public.' || table_name || '|' ||
       (xpath('/row/c/text()',
              query_to_xml(format('select count(*) as c from public.%I', table_name), false, true, '')))[1]::text
from information_schema.tables
where table_schema = 'public' and table_type = 'BASE TABLE'
order by table_name;

select 'rows|auth.users|' || count(*) from auth.users;
select 'rows|storage.buckets|' || count(*) from storage.buckets;
select 'rows|storage.objects|' || count(*) from storage.objects;

select 'check|public tables|' || count(*) from pg_tables where schemaname = 'public';
select 'check|public tables with RLS enabled|' || count(*)
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relkind in ('r', 'p') and c.relrowsecurity;
select 'check|public tables with RLS disabled (expect 0)|' || count(*)
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity;
select 'check|policies on public|' || count(*) from pg_policies where schemaname = 'public';
select 'check|policies on storage|' || count(*) from pg_policies where schemaname = 'storage';
select 'check|trg_audit_* triggers|' || count(*)
  from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and not t.tgisinternal and t.tgname like 'trg\_audit\_%';
select 'check|other triggers on public|' || count(*)
  from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and not t.tgisinternal and t.tgname not like 'trg\_audit\_%';
select 'check|functions in public (excluding extension-owned)|' || count(*)
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e');
select 'check|views in public|' || count(*) from pg_views where schemaname = 'public';
select 'check|indexes in public|' || count(*) from pg_indexes where schemaname = 'public';
select 'check|foreign keys in public|' || count(*)
  from pg_constraint c join pg_namespace n on n.oid = c.connamespace
 where n.nspname = 'public' and c.contype = 'f';
