-- v118 FORWARD MIGRATION. Project export (Plot Photos PR 4 of 5): teach
-- log_project_export() (v116) a new optional "plots" option, so an
-- export that scopes itself to specific plots is recorded accurately —
-- not just "photos: true" with no idea which plots were chosen.
--
-- Context: Aled approved the per-plot photo export layout ("Photos by
-- plot/<plot>/During build|Handover/") on 19 Dec 2026. The export
-- planner (PR 4, frontend) builds that layout client-side; this
-- migration only extends the existing audit-log function so the choice
-- itself — "all" or a specific list of plots — is recorded the same
-- tamper-proof way every other export option already is.
--
-- Aled's decisions this encodes:
--   * "plots" is optional — an export with no "plots" key behaves
--     exactly as it did under v116/v117 (every photo, no plot filter);
--   * "plots" is either the string 'all', or a JSON array of at most
--     500 plot uuids, each belonging to a plot of THIS project — never
--     an empty array (that's "export no plots", which isn't a thing;
--     the UI's own "All plots" default is what "all" means), never a
--     uuid from another project's plot;
--   * everything else about log_project_export() — who may call it,
--     SECURITY DEFINER, the empty search_path, the grants, the
--     commercial check — is completely unchanged.
--
-- The existing 1000-byte option-size cap stays for every export with no
-- "plots" array (unchanged from v116/v117); 500 uuids is roughly 18 KB
-- of JSON once quoted and comma-separated, so the cap rises to 25000
-- bytes only while "plots" is present as an array, and only after every
-- key has already been validated strictly — a huge pile of OTHER junk
-- can't buy itself a bigger allowance by also including a short
-- "plots" array.
--
-- Full replacement of the function (CREATE OR REPLACE — no table
-- changes at all in this migration, so there is nothing else to make
-- idempotent). Safe to run more than once, from scratch or on an
-- already-migrated database.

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
  v_plots_is_array boolean;
  v_plot_count integer;
  v_bad_count integer;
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

  v_plots_is_array := jsonb_typeof(p_options->'plots') = 'array';
  if octet_length(p_options::text) > (case when v_plots_is_array then 25000 else 1000 end) then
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
    elsif v_key = 'plots' then
      if jsonb_typeof(v_val) = 'string' then
        if v_val <> '"all"' then
          raise exception 'Export option plots must be "all" or an array of plot ids' using errcode = '22023';
        end if;
      elsif jsonb_typeof(v_val) = 'array' then
        v_plot_count := jsonb_array_length(v_val);
        if v_plot_count = 0 then
          raise exception 'Export option plots cannot be an empty array' using errcode = '22023';
        end if;
        if v_plot_count > 500 then
          raise exception 'Export option plots cannot list more than 500 plots' using errcode = '22023';
        end if;
        -- Every element must be a uuid-shaped string...
        select count(*) into v_bad_count
        from jsonb_array_elements(v_val) elem
        where jsonb_typeof(elem) <> 'string' or not (elem #>> '{}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
        if v_bad_count > 0 then
          raise exception 'Export option plots must contain only plot id strings' using errcode = '22023';
        end if;
        -- ...and belong to a real plot of THIS project.
        select count(*) into v_bad_count
        from jsonb_array_elements_text(v_val) elem_text
        where not exists (
          select 1 from public.plots pl where pl.id = elem_text::uuid and pl.project_id = p_project_id
        );
        if v_bad_count > 0 then
          raise exception 'Export option plots must only reference plots of this project' using errcode = '22023';
        end if;
      else
        raise exception 'Export option plots must be "all" or an array of plot ids' using errcode = '22023';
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
  'v118: records one project export in audit_log (action EXPORT). Only a project owner or an admin of the project''s organisation may call it; commercial=true also needs can_view_commercial(); plots (optional) is "all" or up to 500 plot ids of this same project.';
