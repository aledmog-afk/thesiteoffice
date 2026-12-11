-- v115 FORWARD MIGRATION. Makes audit_log genuinely append-only at the
-- privilege layer, not only through RLS.
--
-- Live state (read-only query on information_schema.role_table_grants,
-- 8 Dec 2026): anon and authenticated each hold the full Supabase
-- default table grant on public.audit_log — SELECT, INSERT, UPDATE,
-- DELETE, TRUNCATE, REFERENCES, TRIGGER (plus MAINTAIN on Postgres 17).
-- RLS is on with a single SELECT policy, so INSERT/UPDATE/DELETE were
-- already refused for those roles. TRUNCATE is NOT subject to RLS, so
-- until this migration any signed-in user could have run
-- `truncate public.audit_log` through the API's SQL surface if it were
-- ever exposed, and one mistaken future policy would have made the log
-- editable. Defence in depth: remove the privileges that RLS was the
-- only thing guarding.
--
-- 1. Grants. Revoke everything from anon and authenticated, then give
--    authenticated back SELECT only (the "read own audit history" policy
--    needs it). anon has no policy and nothing reads the log without a
--    session, so anon gets nothing. service_role and the table owner are
--    untouched.
-- 2. Trigger. Even a role that does hold write privileges (the owner,
--    service_role) cannot edit history: UPDATE, DELETE and TRUNCATE
--    raise. The only UPDATE let through is the one Postgres performs
--    itself: the three foreign keys (org_id, project_id, user_id) are
--    ON DELETE SET NULL, so deleting a project, an organisation or an
--    auth user updates matching audit rows to null those links. That
--    is deliberate (history outlives what it describes), so an UPDATE
--    is allowed only when every column other than org_id, project_id
--    and user_id is unchanged and each of those three is either
--    unchanged or becoming null. Content (action, table_name,
--    record_id, old_data, new_data, created_at, id) can never change.
--    Residual: a role that holds UPDATE (owner/service_role) can still
--    null those three link columns directly, because that is
--    indistinguishable from the foreign key doing it. It cannot alter
--    what happened.
-- 3. write_audit_log() is SECURITY DEFINER and runs as the table owner;
--    its INSERT is neither revoked nor blocked.
--
-- A future retention job that must delete old rows will have to be a
-- deliberate, reviewed change (disable the trigger inside a definer
-- function, or partition and drop), not a side effect.
--
-- Do NOT apply this to the live Supabase project without the product
-- owner's separate approval.
-- Idempotent — safe to re-run.

revoke all on table public.audit_log from anon, authenticated;
grant select on table public.audit_log to authenticated;

create or replace function public.audit_log_append_only()
returns trigger
language plpgsql
set search_path = public, pg_catalog
as $$
begin
  if TG_OP = 'UPDATE' then
    if (to_jsonb(new) - 'org_id' - 'project_id' - 'user_id')
         = (to_jsonb(old) - 'org_id' - 'project_id' - 'user_id')
       and (new.org_id is null or new.org_id is not distinct from old.org_id)
       and (new.project_id is null or new.project_id is not distinct from old.project_id)
       and (new.user_id is null or new.user_id is not distinct from old.user_id)
    then
      return new;
    end if;
  end if;
  raise exception 'audit_log is append-only: % is not allowed', TG_OP
    using errcode = '42501';
end;
$$;

revoke all on function public.audit_log_append_only() from public, anon, authenticated;

drop trigger if exists trg_guard_audit_log_append_only on public.audit_log;
create trigger trg_guard_audit_log_append_only
  before update or delete on public.audit_log
  for each row execute function public.audit_log_append_only();

drop trigger if exists trg_guard_audit_log_no_truncate on public.audit_log;
create trigger trg_guard_audit_log_no_truncate
  before truncate on public.audit_log
  for each statement execute function public.audit_log_append_only();
