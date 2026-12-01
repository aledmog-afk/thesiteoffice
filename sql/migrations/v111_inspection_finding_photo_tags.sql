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
-- project_id — these are just two more plain columns on it. There is
-- still deliberately no UPDATE policy (see the table's own comment in
-- schema.sql) — a photo's tags, like its image, are set once at
-- upload and never edited afterward; get it wrong and delete + re-add.
-- A new before-write trigger below DOES add one real check: plot_id
-- (like inspection_findings' own plot_id) must belong to the SAME
-- project as the photo — an editor of one project can never tag a
-- photo with another project's plot, even though the bare foreign key
-- alone would only have required the plot to exist somewhere.
--
-- Do NOT apply this to the live Supabase project without the product
-- owner's separate approval.
-- Idempotent — safe to re-run.

alter table public.inspection_finding_photos add column if not exists description text;
alter table public.inspection_finding_photos add column if not exists plot_id uuid references public.plots(id) on delete set null;
create index if not exists inspection_finding_photos_plot_idx on public.inspection_finding_photos (plot_id);

create or replace function public.inspection_finding_photos_before_write()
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
