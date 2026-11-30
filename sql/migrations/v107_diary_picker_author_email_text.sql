-- v107 FORWARD MIGRATION. Weekly report diary picker — fix the 42804 error.
--
-- Standalone file following the v98–v106 convention (sql/migrations/,
-- named vNN_<description>.sql) — sql/schema.sql already carries this
-- same block idempotently in its own v107 ADDITIONS section; applying
-- schema.sql already applies this. This file exists so the block can
-- be reviewed/run on its own too. Idempotent — safe to re-run.
--
-- get_unattached_diary_entries() declares author_email as text, but
-- real Supabase's auth.users.email is varchar(255), so RETURN QUERY
-- failed with 42804 ("structure of query does not match function
-- result type") and the weekly report form never showed the picker.
-- Only change: u.email is cast to text. Security definer, search_path,
-- the contractor-side-editor check and the grants are unchanged.
--
-- Do NOT apply this to the live Supabase project. The product owner
-- applies it separately, once Aled gives the final yes.

create or replace function public.get_unattached_diary_entries(p_project_id uuid, p_week_starting date, p_week_ending date)
returns table (
  diary_entry_id uuid, entry_date date, author_email text, body text, weather text,
  labour_count integer, visitors text, delay_flag boolean, delay_reason text
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_contractor_side_editor(p_project_id) then
    raise exception 'Only a contractor-side project editor can pull in diary entries' using errcode = '42501';
  end if;
  return query
    select d.id, d.entry_date, u.email::text, d.body, d.weather, d.labour_count, d.visitors, d.delay_flag, d.delay_reason
    from public.personal_diary_entries d
    join auth.users u on u.id = d.user_id
    where d.project_id = p_project_id
      and d.entry_date between p_week_starting and p_week_ending
      and not exists (
        select 1 from public.weekly_report_diary_entries e
        where e.project_id = p_project_id and e.diary_entry_id = d.id
      )
    order by d.entry_date, d.created_at;
end;
$$;
revoke all on function public.get_unattached_diary_entries(uuid, date, date) from public, anon;
grant execute on function public.get_unattached_diary_entries(uuid, date, date) to authenticated;
