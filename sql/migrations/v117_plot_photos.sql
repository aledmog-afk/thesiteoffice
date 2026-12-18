-- v117 FORWARD MIGRATION. Plot Photos (PR 1 of 5, database only).
--
-- Context: Aled approved the Plot Photos plan on 16 Dec 2026 (see Adam's
-- notes and Stuart's verified/proposed plan of the same date). This is
-- the first of five PRs — database only, nothing on screen yet.
--
-- Aled's decisions this encodes:
--   * snagging-role members can VIEW plot photos but never upload or
--     delete them — editors only for writes, so no storage policy
--     change is needed (site_photos_authorized() already requires
--     is_project_editor() for every storage path outside "snags");
--   * a plot with any plot_photos row cannot be deleted at all — the
--     foreign key is ON DELETE RESTRICT, never CASCADE or SET NULL;
--   * a photo links to exactly one plot, or none at all ("General") —
--     plot_id is nullable both here and on a weekly report photo entry.
--
-- 1. New table public.plot_photos: one row per uploaded plot photo.
--    RLS mirrors snag_photos (v52) minus its party check, since plot
--    photos have no party concept — members (including snagging) can
--    SELECT, only editors can INSERT/DELETE, and there is no UPDATE
--    policy (replace a photo by deleting and re-adding, same
--    convention as every other photo attachment in this schema). A
--    before-write trigger checks plot_id belongs to the SAME project
--    as the photo — copied from inspection_finding_photos_before_write()
--    (v111) — and server-derives uploaded_by, same as every other
--    attribution column in this schema. Audited via the existing
--    generic write_audit_log() trigger; can_read_audit_row() gains
--    'plot_photos' in its member-level list, matching the table's own
--    member-level SELECT policy.
--
--    Storage convention (comment only, no storage policy change):
--    <project_id>/plot-photos/<plot_id>/<uuid>.jpg in the existing
--    "site-photos" bucket, uploaded through uploadImage() (so EXIF/GPS
--    is stripped the same way every other image upload already is —
--    see #128/compliance/strip-exif).
--
-- 2. Weekly report photo entries (weekly_reports.photos, a jsonb array)
--    may now carry an optional "plot_id" key alongside their existing
--    plot_area free text, which is left completely untouched — this is
--    additive, not a replacement. A new validate_weekly_report_photo_
--    plot_ids() function, called from weekly_reports_before_write() at
--    exactly the same two points normalise_weekly_report_photo_ids()
--    already runs (on INSERT, and on UPDATE only while the report is
--    NOT approved/issued — an approved/issued report's content is
--    frozen by the very next check in that same trigger, so there is
--    nothing new to validate there), rejects any photo entry whose
--    plot_id is not a real plot of that SAME project. No backfill, no
--    change to the issued-report lock itself, and monthly_reports is
--    deliberately not touched — it copies weekly photos (plot_id
--    included, automatically, since it's just another jsonb key) at
--    generation time, not validated independently.
--
-- 3. Snag photos already derive their plot via
--    coalesce(snag_items.plot_id, snag_lists.plot_id) — nothing to
--    build here, and nothing in this migration changes snag_items,
--    snag_lists or snag_photos in any way.
--
-- Do NOT apply this to the live Supabase project without the product
-- owner's separate approval.
-- Idempotent — safe to re-run.

create table if not exists public.plot_photos (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  plot_id uuid references public.plots(id) on delete restrict,
  bucket text not null default 'site-photos',
  path text not null,
  caption text,
  taken_on date not null default current_date,
  stage text check (stage in ('build', 'handover')),
  uploaded_by uuid references auth.users(id) on delete set null default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists plot_photos_project_idx on public.plot_photos (project_id);
create index if not exists plot_photos_plot_idx on public.plot_photos (plot_id);

-- Same project_id/plot_id cross-check as inspection_finding_photos_
-- before_write() (v111) — project_id is sent by the client, so without
-- this a multi-site editor could tag another project's plot onto this
-- project's photo by forging project_id, or attach a photo row to
-- another organisation's project entirely. uploaded_by is always the
-- real authenticated actor, never client-trusted, same as created_by
-- on every other attribution column in this schema.
create or replace function public.plot_photos_before_write()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plot_project_id uuid;
begin
  if new.plot_id is not null then
    select project_id into v_plot_project_id from public.plots where id = new.plot_id;
    if v_plot_project_id is null then
      raise exception 'plot_photos.plot_id must reference an existing plot';
    end if;
    if v_plot_project_id <> new.project_id then
      raise exception 'plot_id must belong to the same project as the photo';
    end if;
  end if;
  new.uploaded_by := auth.uid();
  return new;
end;
$$;
revoke execute on function public.plot_photos_before_write() from public, anon, authenticated;
drop trigger if exists trg_plot_photos_before_write on public.plot_photos;
create trigger trg_plot_photos_before_write
  before insert or update on public.plot_photos
  for each row execute function public.plot_photos_before_write();

alter table public.plot_photos enable row level security;

drop policy if exists "members select plot_photos" on public.plot_photos;
create policy "members select plot_photos" on public.plot_photos for select to authenticated using (public.is_project_member(project_id));
drop policy if exists "editors insert plot_photos" on public.plot_photos;
create policy "editors insert plot_photos" on public.plot_photos for insert to authenticated with check (public.is_project_editor(project_id));
drop policy if exists "editors delete plot_photos" on public.plot_photos;
create policy "editors delete plot_photos" on public.plot_photos for delete to authenticated using (public.is_project_editor(project_id));
-- No update policy — a photo is replaced by deleting and re-adding,
-- same convention as snag_photos/inspection_finding_photos.

drop trigger if exists trg_audit_plot_photos on public.plot_photos;
create trigger trg_audit_plot_photos
  after insert or update or delete on public.plot_photos
  for each row execute function public.write_audit_log();

-- plot_photos joins can_read_audit_row()'s member-level list (not the
-- editor-only fallback), matching the table's own member-level SELECT
-- policy above — a snagging member who can see a photo can see its
-- audit trail entry too. Full replacement of the function, same
-- "append the new table to the existing list" pattern every earlier
-- addition to this function already used.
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
                      'project_meeting_notes', 'plot_photos') then
    return public.is_project_member(p_project_id);
  end if;

  return public.is_project_editor(p_project_id);
end;
$$;

-- Validates a weekly report's photos jsonb against an optional plot_id
-- key on each entry — same "iterate the array, raise on anything
-- invalid" shape as normalise_weekly_report_photo_ids() beside it, but
-- this one rejects rather than repairs, since there's no sensible
-- default to silently fall back to for a plot_id that doesn't belong.
-- plot_area (free text) is never touched here or anywhere else in this
-- migration.
create or replace function public.validate_weekly_report_photo_plot_ids(p_photos jsonb, p_project_id uuid)
returns void
language plpgsql
set search_path = public
as $$
declare
  v_elem jsonb;
  v_plot_id uuid;
  v_plot_project_id uuid;
begin
  for v_elem in select * from jsonb_array_elements(coalesce(p_photos, '[]'::jsonb)) loop
    if (v_elem ? 'plot_id') and (v_elem->>'plot_id') is not null and (v_elem->>'plot_id') <> '' then
      v_plot_id := (v_elem->>'plot_id')::uuid;
      select project_id into v_plot_project_id from public.plots where id = v_plot_id;
      if v_plot_project_id is null then
        raise exception 'a weekly report photo''s plot_id must reference an existing plot';
      end if;
      if v_plot_project_id <> p_project_id then
        raise exception 'a weekly report photo''s plot_id must belong to the same project as the report';
      end if;
    end if;
  end loop;
end;
$$;
revoke all on function public.validate_weekly_report_photo_plot_ids(jsonb, uuid) from public;
revoke execute on function public.validate_weekly_report_photo_plot_ids(jsonb, uuid) from anon;
grant execute on function public.validate_weekly_report_photo_plot_ids(jsonb, uuid) to authenticated;

-- Full replacement of weekly_reports_before_write() — same behaviour
-- throughout, with the new plot_id validation added at exactly the
-- same two points normalise_weekly_report_photo_ids() already runs.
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
    perform public.validate_weekly_report_photo_plot_ids(new.photos, new.project_id);
    return new;
  end if;

  new.created_by := old.created_by;
  new.created_at := old.created_at;
  new.updated_at := now();

  if new.status <> old.status and not public.valid_weekly_report_status_transition(old.status, new.status) then
    raise exception 'Invalid weekly report status transition: % -> %', old.status, new.status;
  end if;

  -- Photo ids/plot_ids are only ever normalised/validated while the
  -- report is still editable — see weekly_reports_before_write()'s own
  -- pre-v117 comment for why: doing this on an approved/issued report
  -- would itself trip the content-lock check immediately below.
  if new.status not in ('approved', 'issued') then
    new.photos := public.normalise_weekly_report_photo_ids(new.photos);
    perform public.validate_weekly_report_photo_plot_ids(new.photos, new.project_id);
  end if;

  if new.status in ('approved', 'issued') then
    if (to_jsonb(new) - array['status', 'updated_at']::text[]) is distinct from (to_jsonb(old) - array['status', 'updated_at']::text[]) then
      raise exception 'This report is % — its content is locked. Use Revise to reopen it as a draft before editing.', new.status;
    end if;
  end if;

  return new;
end;
$$;
