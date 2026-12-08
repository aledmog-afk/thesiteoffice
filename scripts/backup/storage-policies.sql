-- Prints CREATE POLICY statements for every policy on storage.objects.
-- Why: a pg_dump of the public schema does not include policies that live on
-- Supabase's own storage.objects table, and those policies are what keep
-- site photos and controlled documents private. Read-only.
select format('drop policy if exists %I on storage.objects;', policyname)
from pg_policies where schemaname = 'storage' and tablename = 'objects'
order by policyname;
select format('create policy %I on storage.objects as %s for %s to %s%s%s;',
              policyname, lower(permissive), lower(cmd), array_to_string(roles, ', '),
              case when qual is not null then ' using (' || qual || ')' else '' end,
              case when with_check is not null then ' with check (' || with_check || ')' else '' end)
from pg_policies where schemaname = 'storage' and tablename = 'objects'
order by policyname;
