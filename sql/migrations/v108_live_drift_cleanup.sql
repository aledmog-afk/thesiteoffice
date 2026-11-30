-- v108 FORWARD MIGRATION. Live schema drift clean-up: restore the post-v58
-- access rules on the live project.
--
-- Standalone file following the v98/v99/v100/v101/v105/v106 convention
-- (sql/migrations/, named vNN_<description>.sql) — sql/schema.sql
-- already carries this same block idempotently in its own v108
-- ADDITIONS section; applying schema.sql already applies this. This
-- file exists so the block can be reviewed/run on its own too.
-- Idempotent — safe to re-run, and a no-op on a database that already
-- matches sql/schema.sql (every statement re-asserts the repo's own
-- latest definition; no data is read or written).
--
-- Why: a 30 Nov 2026 check of live against this repo found that the
-- ORIGINAL base of schema.sql (its early, pre-organisation section) had
-- been run on live again some time after v68 (17 Oct 2026, 16:18 BST —
-- live has v68's revoked invite grants back). That brought back:
--   * 6 storage/org_settings policies (site-photos readable by anyone,
--     org_settings by any signed-in user). ALREADY DROPPED on live on
--     30 Nov 2026 as migration reapply_v58_drop_legacy_broad_policies;
--     repeated in (A) so this file is complete.
--   * 32 "members ..." / "authenticated insert projects" policies (B).
--   * old definitions of 5 snag_items/snag_lists policies (C) and of 2
--     v55 policies (D, performance only).
--   * old bodies of is_project_member, is_project_owner,
--     get_project_members, join_project_by_invite and
--     regenerate_invite_code (E), with join_project_by_invite /
--     regenerate_invite_code / revoke_invite_code executable by every
--     signed-in user again (F).
-- Nothing records when or how the old section was re-run (it is not in
-- supabase_migrations.schema_migrations).
--
-- drawings: live correctly has NO delete policy (v74 archive-only, Aled's
-- choice; tests/database/v74_drawing_pins.test.mjs asserts it). But a
-- re-run of schema.sql re-creates the original "editors delete drawings"
-- policy, because v74's drop-and-recreate of the table only happens once.
-- (C2) drops it so re-runs match live and v74. Nothing is re-created.
--
-- Ordering: numbered v108 because v107 is taken by the in-flight
-- get_unattached_diary_entries fix (v107_diary_picker_author_email_text).
-- The two touch no common object and can be applied in either order,
-- but both append to the end of sql/schema.sql, so whichever merges
-- second rebases. This block must stay AFTER v68's revoke block.
--
-- No rollback file: undoing this would re-open the access it closes.
--
-- Must be applied to the live Supabase project BEFORE this PR is
-- merged, and only with the product owner's (Aled's) yes on the exact
-- commit. Do NOT apply it otherwise.

-- (A) Already applied to live on 30 Nov 2026 as migration
-- reapply_v58_drop_legacy_broad_policies (re-applying v58). Repeated
-- here so this file is complete on its own; a no-op where already gone.
drop policy if exists "public read site-photos" on storage.objects;
drop policy if exists "authenticated upload site-photos" on storage.objects;
drop policy if exists "authenticated delete site-photos" on storage.objects;
drop policy if exists "authenticated read org_settings" on public.org_settings;
drop policy if exists "authenticated insert org_settings" on public.org_settings;
drop policy if exists "authenticated update org_settings" on public.org_settings;

-- (B) The 32 original-schema policies the repo itself drops later on
-- (editor-only and company-scoped rules replaced them). On live they
-- had come back, letting ANY project member (snagging-only, viewer, any
-- company on the project) write these tables, edit the project, list
-- its members, and any signed-in user create a project. Every one of
-- these tables keeps its current editors / v62 parties policies, which
-- this block does not touch.
drop policy if exists "members read weekly_reports" on public.weekly_reports;
drop policy if exists "members insert weekly_reports" on public.weekly_reports;
drop policy if exists "members update weekly_reports" on public.weekly_reports;
drop policy if exists "members delete weekly_reports" on public.weekly_reports;
drop policy if exists "members read commercial_items" on public.commercial_items;
drop policy if exists "members insert commercial_items" on public.commercial_items;
drop policy if exists "members update commercial_items" on public.commercial_items;
drop policy if exists "members delete commercial_items" on public.commercial_items;
drop policy if exists "members read blocks" on public.blocks;
drop policy if exists "members insert blocks" on public.blocks;
drop policy if exists "members update blocks" on public.blocks;
drop policy if exists "members delete blocks" on public.blocks;
drop policy if exists "members read quality_gates" on public.quality_gates;
drop policy if exists "members insert quality_gates" on public.quality_gates;
drop policy if exists "members update quality_gates" on public.quality_gates;
drop policy if exists "members delete quality_gates" on public.quality_gates;
drop policy if exists "members read handover_documents" on public.handover_documents;
drop policy if exists "members insert handover_documents" on public.handover_documents;
drop policy if exists "members update handover_documents" on public.handover_documents;
drop policy if exists "members delete handover_documents" on public.handover_documents;
drop policy if exists "members read monthly_reports" on public.monthly_reports;
drop policy if exists "members insert monthly_reports" on public.monthly_reports;
drop policy if exists "members delete monthly_reports" on public.monthly_reports;
drop policy if exists "members insert plots" on public.plots;
drop policy if exists "members update plots" on public.plots;
drop policy if exists "members delete plots" on public.plots;
drop policy if exists "members insert snag_lists" on public.snag_lists;
drop policy if exists "members update snag_lists" on public.snag_lists;
drop policy if exists "members delete snag_lists" on public.snag_lists;
drop policy if exists "members update projects" on public.projects;
drop policy if exists "members read project_members" on public.project_members;
drop policy if exists "authenticated insert projects" on public.projects;

-- (C) snag_items / snag_lists: back to the v62 / v61 definitions
-- (company scoping). Copied verbatim from their latest definitions
-- earlier in sql/schema.sql.
drop policy if exists "members read snag_items" on public.snag_items;
create policy "members read snag_items" on public.snag_items for select to authenticated using (public.can_read_snag_row(project_id, party_id));
drop policy if exists "members insert snag_items" on public.snag_items;
create policy "members insert snag_items" on public.snag_items for insert to authenticated with check (public.is_project_member(project_id) and (project_id in (select public.owner_side_projects()) or project_id in (select public.party_cap_projects('snags_all')) or party_id in (select public.party_scope_ids(null))) and project_id in (select public.snag_write_projects()));
drop policy if exists "members update snag_items" on public.snag_items;
create policy "members update snag_items" on public.snag_items for update to authenticated using (public.is_project_member(project_id) and (project_id in (select public.owner_side_projects()) or project_id in (select public.party_cap_projects('snags_all')) or party_id in (select public.party_scope_ids(null))) and project_id in (select public.snag_write_projects())) with check (public.is_project_member(project_id) and (project_id in (select public.owner_side_projects()) or project_id in (select public.party_cap_projects('snags_all')) or party_id in (select public.party_scope_ids(null))) and project_id in (select public.snag_write_projects()));
drop policy if exists "members delete snag_items" on public.snag_items;
create policy "members delete snag_items" on public.snag_items for delete to authenticated using (public.is_project_member(project_id) and (project_id in (select public.owner_side_projects()) or project_id in (select public.party_cap_projects('snags_all')) or party_id in (select public.party_scope_ids(null))) and project_id in (select public.snag_write_projects()));
drop policy if exists "members read snag_lists" on public.snag_lists;
create policy "members read snag_lists" on public.snag_lists for select to authenticated
  using (public.is_project_member(project_id) and (public.can_see_party_row(project_id, party_id)
         or exists (select 1 from public.snag_items s where s.snag_list_id = snag_lists.id)));


-- (C2) drawings stay archive-only (v74, Aled's choice). v74 drops and
-- recreates public.drawings with no delete policy, but only the first
-- time schema.sql runs: any re-run re-creates the original-schema
-- "editors delete drawings" policy on the new table. Live correctly has
-- none; this keeps it that way and makes schema.sql re-runs match.
drop policy if exists "editors delete drawings" on public.drawings;

-- (D) v55's initplan form of two policies (behaviour-identical; live had
-- the original unwrapped auth.uid() form back). Verbatim from v55 in sql/schema.sql.
alter policy "owner or self delete project_members" on public.project_members
  using (is_project_owner(project_id) or user_id = (select auth.uid()));
alter policy "members read projects" on public.projects
  using (is_project_member(id) or created_by = (select auth.uid()));

-- (E) Five functions back to their latest repo bodies (live had the
-- original-schema bodies back). Verbatim from their latest definitions
-- in sql/schema.sql; create or replace keeps each function's existing grants.
create or replace function public.is_project_member(p_project_id uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  -- Single query (no nested helper calls) so RLS-heavy pages stay as
  -- fast as before v61: the owner-side branch is checked first.
  select exists (
    select 1
    from public.project_members pm
    join public.projects p on p.id = pm.project_id
    where pm.project_id = p_project_id and pm.user_id = auth.uid()
      and (exists (select 1 from public.organisation_members om where om.org_id = p.org_id and om.user_id = pm.user_id)
           or exists (
           select 1 from public.project_party_members ppm
           join public.project_parties pp on pp.id = ppm.party_id and pp.status = 'active'
           join public.organisation_members om2 on om2.org_id = pp.org_id and om2.user_id = ppm.user_id
           where pp.project_id = pm.project_id and ppm.user_id = pm.user_id))
  );
$$;
revoke all on function public.is_project_member(uuid) from public;
revoke execute on function public.is_project_member(uuid) from anon;
grant execute on function public.is_project_member(uuid) to authenticated;

create or replace function public.is_project_owner(p_project_id uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1
    from public.project_members pm
    join public.projects p on p.id = pm.project_id
    join public.organisation_members om on om.org_id = p.org_id and om.user_id = pm.user_id
    where pm.project_id = p_project_id and pm.user_id = auth.uid() and pm.role = 'owner'
  );
$$;
revoke all on function public.is_project_owner(uuid) from public;
revoke execute on function public.is_project_owner(uuid) from anon;
grant execute on function public.is_project_owner(uuid) to authenticated;

create or replace function public.get_project_members(p_project_id uuid)
returns table (member_id uuid, user_id uuid, email text, role text, joined_at timestamptz)
language sql stable security definer set search_path = public
as $$
  select pm.id, pm.user_id, u.email, pm.role, pm.created_at
  from public.project_members pm
  join auth.users u on u.id = pm.user_id
  where pm.project_id = p_project_id
    and public.is_project_editor(p_project_id)
  order by (pm.role = 'owner') desc, u.email;
$$;
revoke all on function public.get_project_members(uuid) from public;
revoke execute on function public.get_project_members(uuid) from anon;
grant execute on function public.get_project_members(uuid) to authenticated;

create or replace function public.join_project_by_invite(invite_code_param text)
returns uuid
language plpgsql security definer set search_path = public
as $$
begin
  raise exception 'invite_retired: This invite link is no longer used. Ask the project owner to send you a company invite instead.'
    using errcode = 'P0001';
end;
$$;
create or replace function public.regenerate_invite_code(p_project_id uuid)
returns text
language plpgsql security definer set search_path = public
as $$
begin
  raise exception 'invite_retired: Invite codes have been replaced by company invites.';
end;
$$;

-- (F) v68: the retired invite functions stay closed to every client
-- role. Must stay AFTER (E), and stays at the end of schema.sql for the
-- same reason v68's own block does.
revoke execute on function public.join_project_by_invite(text) from public, anon, authenticated;
revoke execute on function public.regenerate_invite_code(uuid) from public, anon, authenticated;
revoke execute on function public.revoke_invite_code(uuid) from public, anon, authenticated;

-- (G) v54's search_path pin on the two trigger functions was lost on live
-- when the old file was re-run. Re-pin it (idempotent).
alter function public.seed_project_defaults() set search_path = public;
alter function public.set_snag_item_no() set search_path = public;
