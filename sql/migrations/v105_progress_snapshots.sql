-- v105 FORWARD MIGRATION. Progress snapshots.
--
-- Standalone file following the v98/v99/v100/v101 convention
-- (sql/migrations/, named vNN_<description>.sql) — sql/schema.sql
-- already carries this same block idempotently in its own v105
-- ADDITIONS section; applying schema.sql already applies this. This
-- file exists so the block can be reviewed/run on its own too.
-- Idempotent — safe to re-run.
--
-- NO BACKFILL — a brand-new table with nothing to seed from old
-- history. Snapshots start accumulating from the next weekly report
-- issued after this migration is applied; nothing is fabricated for
-- past reports.
--
-- Do NOT apply this to the live Supabase project without the product
-- owner's separate approval. This migration is NOT page-only (unlike
-- v104, which this branch was built on top of) — it must be applied
-- to live before this PR can be merged.

-- (A) The table itself. One row per weekly report, ever (enforced by
-- the UNIQUE on weekly_report_id, not just an index) — a report can
-- be revised back to draft and re-issued any number of times; each
-- re-issue UPDATEs its own row rather than adding another (see the
-- trigger function's ON CONFLICT below). week_starting is copied from
-- the report at capture time purely so a chart can order/group by it
-- without a join back to weekly_reports.
create table if not exists public.progress_snapshots (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  weekly_report_id uuid not null unique references public.weekly_reports(id) on delete cascade,
  week_starting date not null,
  actual_progress_pct numeric,
  programme_complete_pct numeric,
  created_at timestamptz not null default now()
);
create index if not exists progress_snapshots_project_week_idx on public.progress_snapshots (project_id, week_starting);
alter table public.progress_snapshots enable row level security;

-- RLS: members read; nobody writes directly. Only the SECURITY
-- DEFINER trigger below (which runs as its owner, not as the
-- `authenticated` role) can ever insert or update a row here — same
-- shape as block_progress_stage_events' own "trigger-only-write" rule.
revoke all on table public.progress_snapshots from anon;
revoke insert, update, delete, truncate, references, trigger on table public.progress_snapshots from authenticated;
-- SELECT matches internal_milestones' own read rule exactly (same two
-- permissive policies, OR'd together by Postgres): a project editor,
-- or a party with 'programme_read' or 'programme_write' capability on
-- this project — not every project member. A snagging-only member (no
-- programme capability) or a party scoped to this project under some
-- OTHER capability must read zero rows, same as for internal_milestones.
drop policy if exists "members read progress_snapshots" on public.progress_snapshots;
drop policy if exists "editors read progress_snapshots" on public.progress_snapshots;
create policy "editors read progress_snapshots" on public.progress_snapshots for select to authenticated
  using (public.is_project_editor(project_id));
drop policy if exists "v105 parties read progress_snapshots" on public.progress_snapshots;
create policy "v105 parties read progress_snapshots" on public.progress_snapshots for select to authenticated
  using (project_id in (select public.party_cap_projects('programme_read')) or project_id in (select public.party_cap_projects('programme_write')));

-- (B) capture_progress_snapshot(): reads the report's own project and
-- week, the project's CURRENT stored actual_progress_pct (the same
-- database-owned figure project.html/site-progress-report.html show),
-- and compute_programme_complete_pct() (the same function the
-- Programme page and site-progress-report.html's "Programme Complete"
-- figure already call) — and upserts exactly one row for this report.
-- Never callable directly by any client; only the trigger below calls it.
create or replace function public.capture_progress_snapshot(p_report_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_rep record;
  v_actual numeric;
  v_programme numeric;
begin
  select id, project_id, week_starting into v_rep from public.weekly_reports where id = p_report_id;
  if not found then
    return;
  end if;
  select actual_progress_pct into v_actual from public.projects where id = v_rep.project_id;
  v_programme := public.compute_programme_complete_pct(v_rep.project_id);

  insert into public.progress_snapshots (project_id, weekly_report_id, week_starting, actual_progress_pct, programme_complete_pct)
  values (v_rep.project_id, p_report_id, v_rep.week_starting, v_actual, v_programme)
  on conflict (weekly_report_id) do update
    set week_starting = excluded.week_starting,
        actual_progress_pct = excluded.actual_progress_pct,
        programme_complete_pct = excluded.programme_complete_pct;
end;
$$;
revoke all on function public.capture_progress_snapshot(uuid) from public, anon, authenticated;

-- (C) The trigger itself — fires exactly on the transition INTO
-- 'issued' (insert already issued, or any other status moving to
-- issued), the same raise-only transition rule trg_weekly_reports_v69_
-- progress already uses. A draft/reviewed/approved save never
-- captures anything; re-issuing (draft -> issued again) captures
-- again, updating the same row via the ON CONFLICT above.
--
-- Named trg_weekly_reports_ZZ_v105_... (not plain v105) deliberately:
-- Postgres fires same-timing/same-event triggers on one table in
-- ALPHABETICAL order by trigger name, and this one must run AFTER
-- trg_weekly_reports_v69_progress — the trigger that actually raises
-- internal_milestones/block_milestones and recalculates
-- projects.actual_progress_pct, and (via apply_weekly_report_progress's
-- own raise_programme_activity_from_report call) can also raise a
-- tagged programme_activities row, which compute_programme_complete_pct()
-- reads live — on the SAME issue transition. A plain "v105" name sorts
-- BEFORE "v69" (the character '1' sorts before '6'), which would
-- capture both figures' stale, pre-raise values. "zz" sorts after any
-- "v<digits>"-named trigger this table is ever likely to get.
drop trigger if exists trg_weekly_reports_v105_progress_snapshot on public.weekly_reports;
create or replace function public.weekly_reports_v105_progress_snapshot()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status <> 'issued' then
    return null;
  end if;
  if tg_op = 'INSERT' or old.status <> 'issued' then
    perform public.capture_progress_snapshot(new.id);
  end if;
  return null;
end;
$$;
revoke all on function public.weekly_reports_v105_progress_snapshot() from public, anon, authenticated;
drop trigger if exists trg_weekly_reports_zz_v105_progress_snapshot on public.weekly_reports;
create trigger trg_weekly_reports_zz_v105_progress_snapshot after insert or update of status on public.weekly_reports
  for each row execute function public.weekly_reports_v105_progress_snapshot();
