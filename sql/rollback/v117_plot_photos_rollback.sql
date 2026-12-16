-- v117 ROLLBACK. Drops plot_photos entirely and restores
-- can_read_audit_row() and weekly_reports_before_write() to their
-- pre-v117 shape.
--
-- When to use: only if v117 itself turns out to cause a problem. No
-- page calls anything added here yet (PR 1 of 5 is database only), so
-- nothing on screen depends on this rollback.
--
-- DESTRUCTIVE: dropping plot_photos deletes every direct plot photo
-- row ever written (not the underlying storage objects — those are
-- orphaned in Supabase Storage, not deleted by this rollback). A
-- weekly report photo entry's plot_id key, if any exist, is left in
-- place in the jsonb — it simply stops being validated on the next
-- save; plot_area is never touched either way.
--
-- Safe to run more than once.

drop trigger if exists trg_audit_plot_photos on public.plot_photos;
drop trigger if exists trg_plot_photos_before_write on public.plot_photos;
drop function if exists public.plot_photos_before_write();
drop table if exists public.plot_photos;

drop function if exists public.validate_weekly_report_photo_plot_ids(jsonb, uuid);

-- Restores can_read_audit_row() to its pre-v117 body (v85's version,
-- unchanged since — only 'plot_photos' is removed from the member list).
create or replace function public.can_read_audit_row(p_table_name text, p_project_id uuid, p_org_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if p_table_name = 'org_settings' then
    return p_org_id is not null and public.is_org_member(p_org_id);
  end if;

  if p_table_name = 'toolbox_talk_templates' then
    return p_org_id is not null and public.is_org_member(p_org_id);
  end if;

  if p_table_name = 'org_meeting_notes' then
    return p_org_id is not null and public.is_org_member(p_org_id);
  end if;

  if p_project_id is null then
    return false;
  end if;

  if p_table_name in ('commercial_events', 'commercial_line_items', 'variations', 'dayworks', 'variation_dayworks',
                      'commercial_evidence_links', 'commercial_signatures', 'commercial_approval_requests', 'commercial_items') then
    return public.can_see_commercial_prices(p_project_id);
  end if;

  if p_table_name = 'weekly_report_diary_entries' then
    return public.is_contractor_side_editor(p_project_id);
  end if;

  if p_table_name in ('projects', 'snag_items', 'documents', 'document_revisions', 'toolbox_talks', 'toolbox_talk_attendees',
                      'drawing_uploads', 'drawing_pages', 'drawings', 'drawing_page_assignments', 'general_queries', 'drawing_pins',
                      'project_meeting_notes') then
    return public.is_project_member(p_project_id);
  end if;

  return public.is_project_editor(p_project_id);
end;
$$;

-- Restores weekly_reports_before_write() to its pre-v117 body (the
-- plot_id validation calls are simply absent — everything else is
-- identical, including the photo-id normalisation points and the
-- issued-report content lock).
create or replace function public.weekly_reports_before_write()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if TG_OP = 'INSERT' then
    new.created_by := auth.uid();
    new.created_at := now();
    new.updated_at := now();
    new.status := 'draft'; -- a report can never be created pre-approved/issued
    new.photos := public.normalise_weekly_report_photo_ids(new.photos);
    return new;
  end if;

  new.created_by := old.created_by;
  new.created_at := old.created_at;
  new.updated_at := now();

  if new.status <> old.status and not public.valid_weekly_report_status_transition(old.status, new.status) then
    raise exception 'Invalid weekly report status transition: % -> %', old.status, new.status;
  end if;

  -- Photo ids are only ever added while the report is still editable.
  -- Normalising an approved/issued report's photos here — even just
  -- adding an id, nothing else — would itself trip the content-lock
  -- check immediately below (old.photos would then differ from the
  -- freshly-normalised new.photos), incorrectly blocking an otherwise
  -- unrelated save (e.g. the very reviewed->approved transition
  -- itself). Deferred until the report is next Revised back to draft
  -- and saved — matching "next normalised/saved" exactly, and never
  -- mutating a report whose content is supposed to be frozen.
  if new.status not in ('approved', 'issued') then
    new.photos := public.normalise_weekly_report_photo_ids(new.photos);
  end if;

  if new.status in ('approved', 'issued') then
    if (to_jsonb(new) - array['status', 'updated_at']::text[]) is distinct from (to_jsonb(old) - array['status', 'updated_at']::text[]) then
      raise exception 'This report is % — its content is locked. Use Revise to reopen it as a draft before editing.', new.status;
    end if;
  end if;

  return new;
end;
$$;
