-- v110 FORWARD MIGRATION. Weekly reports: refuse deleting an approved or
-- issued report.
--
-- Standalone file following the v98–v109 convention (sql/migrations/,
-- named vNN_<description>.sql) — sql/schema.sql carries this same block
-- in its own v110 ADDITIONS section; applying schema.sql already
-- applies this. This file exists so the block can be reviewed/run on
-- its own too.
--
-- Do NOT apply this to the live Supabase project. The product owner
-- applies it separately, once Aled gives the final yes.
--
-- An approved or issued weekly report can no longer be deleted.
--
-- weekly_reports_before_write() (v33/v51) already freezes an approved/
-- issued report's CONTENT, but it is a BEFORE INSERT OR UPDATE trigger,
-- so DELETE was never covered: "editors delete weekly_reports" let any
-- project editor delete an issued report through the API. The app has
-- no Delete-report button; this closes the API path.
--
-- Done in the RLS delete policy rather than a BEFORE DELETE trigger on
-- purpose: RLS is not applied to foreign-key cascades, so deleting a
-- whole project/site still removes its weekly reports (a trigger would
-- block that cascade). The status values are the same ones the content
-- lock and the app's isWeeklyReportLocked() use: 'approved', 'issued'.
-- Revise (back to 'draft') is unchanged, so a report can still be
-- reopened and then deleted deliberately.
--
-- The older delete policy names are dropped too, so no permissive
-- delete policy is left that would be OR'd with this one. No other
-- delete policy exists on weekly_reports (party policies cover read/
-- insert/update only). Scoped TO authenticated like every v61+ policy
-- (anon is never a project editor anyway). Idempotent — safe to re-run.

drop policy if exists "authenticated delete weekly_reports" on public.weekly_reports;
drop policy if exists "members delete weekly_reports" on public.weekly_reports;
drop policy if exists "editors delete weekly_reports" on public.weekly_reports;
create policy "editors delete weekly_reports" on public.weekly_reports for delete to authenticated
  using (public.is_project_editor(project_id) and status not in ('approved', 'issued'));
