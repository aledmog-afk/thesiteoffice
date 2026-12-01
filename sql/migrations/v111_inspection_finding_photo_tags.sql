-- v111 FORWARD MIGRATION. Inspection finding photos: per-photo
-- description + plot tag.
--
-- Mirrors weekly report's own photo-gallery convention (each photo
-- carries its own caption and plot/area, not just whatever the
-- containing finding happens to have) — a finding can cover several
-- plots at once (or none at all), and its existing single plot_id
-- already tags the FINDING, not each individual photo under it. Both
-- new columns are nullable and purely additive: every existing row
-- keeps working exactly as before, with no caption and no plot.
--
-- No RLS change: inspection_finding_photos' existing editors-only
-- select/insert/delete policies already cover the whole row via
-- project_id — these are just two more plain columns on it. Editors
-- still have no UPDATE policy (see the table's own comment in
-- schema.sql) — a photo's tags, like its image, are set once at
-- upload; get it wrong and delete + re-add. (Parties with the
-- 'inspections' capability do have v62's UPDATE policy; the trigger
-- below runs on UPDATE too, so its checks apply there as well.)
-- A new before-write trigger below adds two real checks: the photo's
-- project_id must match its finding's project_id (project_id is sent
-- by the client), and plot_id (like inspection_findings' own plot_id)
-- must belong to that SAME project — so nobody can tag a photo with
-- another project's plot, or attach a photo to another project's
-- finding, by forging project_id.
--
-- Do NOT apply this to the live Supabase project without the product
-- owner's separate approval.
-- Idempotent — safe to re-run.

alter table public.inspection_finding_photos add column if not exists description text;
alter table public.inspection_finding_photos add column if not exists plot_id uuid references public.plots(id) on delete set null;
create index if not exists inspection_finding_photos_plot_idx on public.inspection_finding_photos (plot_id);

-- The trigger also checks the photo's project_id against its finding's
-- (project_id is sent by the client): without that, the plot check above
-- would only compare the plot with whatever project_id the caller chose,
-- so a multi-site editor could tag site B's plot onto site A's finding by
-- forging project_id, and an editor in another organisation could attach
-- a photo row to this org's finding. Same check inspection_findings'
-- trigger already makes against its inspection.
create or replace function public.inspection_finding_photos_before_write()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_finding_project_id uuid;
  v_plot_project_id uuid;
begin
  select project_id into v_finding_project_id from public.inspection_findings where id = new.finding_id;
  if v_finding_project_id is null then
    raise exception 'inspection_finding_photos.finding_id must reference an existing finding';
  end if;
  if v_finding_project_id <> new.project_id then
    raise exception 'a photo''s project_id must match its finding''s project_id';
  end if;
  if new.plot_id is not null then
    select project_id into v_plot_project_id from public.plots where id = new.plot_id;
    if v_plot_project_id is null then
      raise exception 'inspection_finding_photos.plot_id must reference an existing plot';
    end if;
    if v_plot_project_id <> new.project_id then
      raise exception 'plot_id must belong to the same project as the photo';
    end if;
  end if;
  return new;
end;
$$;
revoke execute on function public.inspection_finding_photos_before_write() from public, anon, authenticated;
drop trigger if exists trg_inspection_finding_photos_before_write on public.inspection_finding_photos;
create trigger trg_inspection_finding_photos_before_write
  before insert or update on public.inspection_finding_photos
  for each row execute function public.inspection_finding_photos_before_write();
