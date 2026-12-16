-- v116 FORWARD MIGRATION. Project export (PR 1 of 4): audit-log every
-- per-project export, and let only a project owner or an organisation
-- admin record one.
--
-- Context: Aled approved the per-project Export plan on 16 Dec 2026.
-- Exports are built in the browser, so the database can't see the
-- download itself. What it CAN do is decide who is allowed to export and
-- keep a tamper-proof record that an export happened. This migration
-- adds that record: public.log_project_export(), which the export page
-- calls before it starts downloading.
--
-- Aled's decisions this encodes:
--   * only project owners and org admins can export;
--   * Commercial is a separate tick box, shown only to users who can
--     already see commercial data;
--   * personal diaries are excluded by default, with an opt-in limited
--     to the exporter's own entries (recorded as include_own_diary);
--   * superseded revisions are off by default, behind an opt-in
--     (recorded as include_superseded).
--
-- 1. audit_log.action gains 'EXPORT'. The CHECK is dropped and re-added
--    with the three existing values kept, so every existing row still
--    passes. The v115 append-only guard triggers are not touched: they
--    compare whole rows and never look at the action value.
-- 2. public.log_project_export(p_project_id uuid, p_options jsonb)
--    checks the caller server-side, validates the options, and inserts
--    one audit_log row (action 'EXPORT', table_name 'project_export',
--    record_id = the project, options in new_data). It returns that
--    row's id.
--
-- Honest limit: this records an export; it cannot prevent one. Storage
-- read policies let any project member download the files they can
-- already open, one by one or scripted. The owner/admin rule is a
-- product and audit control, not a new confidentiality boundary.
--
-- Safe to run more than once, from scratch or on an already-migrated
-- database.

alter table public.audit_log drop constraint if exists audit_log_action_check;
alter table public.audit_log add constraint audit_log_action_check
  check (action in ('INSERT', 'UPDATE', 'DELETE', 'EXPORT'));

create or replace function public.log_project_export(p_project_id uuid, p_options jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_org_id uuid;
  v_key text;
  v_val jsonb;
  v_part integer;
  v_parts integer;
  v_id uuid;
begin
  if v_uid is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;

  select p.org_id into v_org_id from public.projects p where p.id = p_project_id;
  if v_org_id is null then
    raise exception 'Project not found' using errcode = '42501';
  end if;

  if not (public.is_project_owner(p_project_id) or public.is_org_admin(v_org_id)) then
    raise exception 'Only a project owner or an organisation admin can export a project'
      using errcode = '42501';
  end if;

  -- Options: a small JSON object with known keys only.
  if p_options is null or jsonb_typeof(p_options) <> 'object' then
    raise exception 'Export options must be a JSON object' using errcode = '22023';
  end if;
  if octet_length(p_options::text) > 1000 then
    raise exception 'Export options are too large' using errcode = '22023';
  end if;

  for v_key, v_val in select e.key, e.value from jsonb_each(p_options) e loop
    if v_key in ('photos', 'reports', 'snags', 'documents', 'records', 'commercial',
                 'include_superseded', 'include_own_diary') then
      if jsonb_typeof(v_val) <> 'boolean' then
        raise exception 'Export option % must be true or false', v_key using errcode = '22023';
      end if;
    elsif v_key in ('part', 'parts') then
      if jsonb_typeof(v_val) <> 'number' or (v_val::text) !~ '^[0-9]+$'
         or (v_val::text)::numeric < 1 or (v_val::text)::numeric > 10000 then
        raise exception 'Export option % must be a whole number from 1 to 10000', v_key using errcode = '22023';
      end if;
    else
      raise exception 'Unknown export option %', v_key using errcode = '22023';
    end if;
  end loop;

  if (p_options ? 'part') <> (p_options ? 'parts') then
    raise exception 'Export options part and parts must be given together' using errcode = '22023';
  end if;
  if p_options ? 'part' then
    v_part := (p_options->>'part')::integer;
    v_parts := (p_options->>'parts')::integer;
    if v_part > v_parts then
      raise exception 'Export option part cannot be greater than parts' using errcode = '22023';
    end if;
  end if;

  if coalesce((p_options->>'commercial')::boolean, false)
     and not coalesce(public.can_view_commercial(p_project_id), false) then
    raise exception 'You do not have access to this project''s commercial data'
      using errcode = '42501';
  end if;

  insert into public.audit_log (org_id, project_id, user_id, action, table_name, record_id, old_data, new_data)
  values (v_org_id, p_project_id, v_uid, 'EXPORT', 'project_export', p_project_id, null, p_options)
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.log_project_export(uuid, jsonb) from public, anon;
grant execute on function public.log_project_export(uuid, jsonb) to authenticated;

comment on function public.log_project_export(uuid, jsonb) is
  'v116: records one project export in audit_log (action EXPORT). Only a project owner or an admin of the project''s organisation may call it; commercial=true also needs can_view_commercial().';
