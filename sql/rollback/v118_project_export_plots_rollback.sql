-- v118 ROLLBACK. Restores log_project_export() to its exact v116
-- body, dropping support for the "plots" export option.
--
-- When to use: only if v118 itself turns out to cause a problem. The
-- export card and export planner (PR 4) send a "plots" key and expect
-- the new "Photos by plot/..." layout, so revert that code alongside
-- this, or callers that pass "plots" will start getting "Unknown
-- export option plots" errors.
--
-- v118 made no table or constraint changes, so there is nothing else
-- to roll back: this file only restores the function definition.
--
-- Safe to run more than once.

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
