-- v116 ROLLBACK. Drops log_project_export() and puts
-- audit_log_action_check back to INSERT/UPDATE/DELETE only.
--
-- When to use: only if v116 itself turns out to cause a problem. The
-- export page (PR 3) calls log_project_export(), so revert that page
-- alongside this, or its "log the export" call will fail.
--
-- Audit rows already written with action 'EXPORT' are kept: audit_log is
-- append-only (v115), and history should outlive the feature. If any
-- exist, the narrower CHECK is re-added as NOT VALID, so it still
-- refuses any NEW row with an action outside INSERT/UPDATE/DELETE but
-- does not have to rewrite or reject the EXPORT rows already there.
-- With no EXPORT rows, it is added as a normal, fully validated CHECK.
-- The v115 guard triggers and grants are not touched.
--
-- Safe to run more than once.

drop function if exists public.log_project_export(uuid, jsonb);

alter table public.audit_log drop constraint if exists audit_log_action_check;
do $$
begin
  if exists (select 1 from public.audit_log where action = 'EXPORT') then
    alter table public.audit_log add constraint audit_log_action_check
      check (action in ('INSERT', 'UPDATE', 'DELETE')) not valid;
  else
    alter table public.audit_log add constraint audit_log_action_check
      check (action in ('INSERT', 'UPDATE', 'DELETE'));
  end if;
end $$;
