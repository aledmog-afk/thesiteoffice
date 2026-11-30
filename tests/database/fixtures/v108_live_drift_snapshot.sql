-- TEST-ONLY fixture (never part of sql/schema.sql): the live schema drift
-- that v108 cleans up, exactly as the live Supabase project had it on
-- 30 Nov 2026. Policy definitions are pg_policies' own qual/with_check
-- text and function definitions are pg_get_functiondef() output, both
-- read from live that day (after the six storage/org_settings policies
-- had already been dropped by reapply_v58_drop_legacy_broad_policies).
-- Applied as the superuser on top of sql/schema.sql by
-- tests/database/v108_live_drift_cleanup.test.mjs.

-- (B) 32 policies live had that the repo drops.
create policy "members delete blocks" on public.blocks as permissive for delete to public
  using (is_project_member(project_id));
create policy "members insert blocks" on public.blocks as permissive for insert to public
  with check (is_project_member(project_id));
create policy "members read blocks" on public.blocks as permissive for select to public
  using (is_project_member(project_id));
create policy "members update blocks" on public.blocks as permissive for update to public
  using (is_project_member(project_id));
create policy "members delete commercial_items" on public.commercial_items as permissive for delete to public
  using (is_project_member(project_id));
create policy "members insert commercial_items" on public.commercial_items as permissive for insert to public
  with check (is_project_member(project_id));
create policy "members read commercial_items" on public.commercial_items as permissive for select to public
  using (is_project_member(project_id));
create policy "members update commercial_items" on public.commercial_items as permissive for update to public
  using (is_project_member(project_id));
create policy "members delete handover_documents" on public.handover_documents as permissive for delete to public
  using (is_project_member(project_id));
create policy "members insert handover_documents" on public.handover_documents as permissive for insert to public
  with check (is_project_member(project_id));
create policy "members read handover_documents" on public.handover_documents as permissive for select to public
  using (is_project_member(project_id));
create policy "members update handover_documents" on public.handover_documents as permissive for update to public
  using (is_project_member(project_id));
create policy "members delete monthly_reports" on public.monthly_reports as permissive for delete to public
  using (is_project_member(project_id));
create policy "members insert monthly_reports" on public.monthly_reports as permissive for insert to public
  with check (is_project_member(project_id));
create policy "members read monthly_reports" on public.monthly_reports as permissive for select to public
  using (is_project_member(project_id));
create policy "members delete plots" on public.plots as permissive for delete to public
  using (is_project_member(project_id));
create policy "members insert plots" on public.plots as permissive for insert to public
  with check (is_project_member(project_id));
create policy "members update plots" on public.plots as permissive for update to public
  using (is_project_member(project_id));
create policy "members read project_members" on public.project_members as permissive for select to public
  using (is_project_member(project_id));
create policy "authenticated insert projects" on public.projects as permissive for insert to public
  with check ((auth.role() = 'authenticated'::text));
create policy "members update projects" on public.projects as permissive for update to public
  using (is_project_member(id));
create policy "members delete quality_gates" on public.quality_gates as permissive for delete to public
  using (is_project_member(project_id));
create policy "members insert quality_gates" on public.quality_gates as permissive for insert to public
  with check (is_project_member(project_id));
create policy "members read quality_gates" on public.quality_gates as permissive for select to public
  using (is_project_member(project_id));
create policy "members update quality_gates" on public.quality_gates as permissive for update to public
  using (is_project_member(project_id));
create policy "members delete snag_lists" on public.snag_lists as permissive for delete to public
  using (is_project_member(project_id));
create policy "members insert snag_lists" on public.snag_lists as permissive for insert to public
  with check (is_project_member(project_id));
create policy "members update snag_lists" on public.snag_lists as permissive for update to public
  using (is_project_member(project_id));
create policy "members delete weekly_reports" on public.weekly_reports as permissive for delete to public
  using (is_project_member(project_id));
create policy "members insert weekly_reports" on public.weekly_reports as permissive for insert to public
  with check (is_project_member(project_id));
create policy "members read weekly_reports" on public.weekly_reports as permissive for select to public
  using (is_project_member(project_id));
create policy "members update weekly_reports" on public.weekly_reports as permissive for update to public
  using (is_project_member(project_id));

-- (C) 5 snag policies live had in their original-schema form.
drop policy if exists "members read snag_items" on public.snag_items;
create policy "members read snag_items" on public.snag_items as permissive for select to public
  using (is_project_member(project_id));
drop policy if exists "members insert snag_items" on public.snag_items;
create policy "members insert snag_items" on public.snag_items as permissive for insert to public
  with check (is_project_member(project_id));
drop policy if exists "members update snag_items" on public.snag_items;
create policy "members update snag_items" on public.snag_items as permissive for update to public
  using (is_project_member(project_id));
drop policy if exists "members delete snag_items" on public.snag_items;
create policy "members delete snag_items" on public.snag_items as permissive for delete to public
  using (is_project_member(project_id));
drop policy if exists "members read snag_lists" on public.snag_lists;
create policy "members read snag_lists" on public.snag_lists as permissive for select to public
  using (is_project_member(project_id));

-- (D) 2 policies live had in their pre-v55 (unwrapped auth.uid()) form.
alter policy "owner or self delete project_members" on public.project_members
  using ((is_project_owner(project_id) OR (user_id = auth.uid())));
alter policy "members read projects" on public.projects
  using ((is_project_member(id) OR (created_by = auth.uid())));

-- (E) 5 function bodies as live had them.
CREATE OR REPLACE FUNCTION public.is_project_member(p_project_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select exists (
    select 1 from public.project_members
    where project_id = p_project_id and user_id = auth.uid()
  );
$function$;
CREATE OR REPLACE FUNCTION public.is_project_owner(p_project_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select exists (
    select 1 from public.project_members
    where project_id = p_project_id and user_id = auth.uid() and role = 'owner'
  );
$function$;
CREATE OR REPLACE FUNCTION public.get_project_members(p_project_id uuid)
 RETURNS TABLE(member_id uuid, user_id uuid, email text, role text, joined_at timestamp with time zone)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select pm.id, pm.user_id, u.email, pm.role, pm.created_at
  from public.project_members pm
  join auth.users u on u.id = pm.user_id
  where pm.project_id = p_project_id
    and public.is_project_member(p_project_id)
  order by (pm.role = 'owner') desc, u.email;
$function$;
CREATE OR REPLACE FUNCTION public.join_project_by_invite(invite_code_param text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  proj_id uuid;
begin
  select id into proj_id from public.projects where invite_code = invite_code_param;
  if proj_id is null then
    return null;
  end if;
  insert into public.project_members (project_id, user_id, role)
  values (proj_id, auth.uid(), 'collaborator')
  on conflict (project_id, user_id) do nothing;
  return proj_id;
end;
$function$;
CREATE OR REPLACE FUNCTION public.regenerate_invite_code(p_project_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  new_code text;
begin
  if not public.is_project_owner(p_project_id) then
    raise exception 'Only the site owner can manage the invite link';
  end if;
  new_code := encode(gen_random_bytes(16), 'hex');
  update public.projects set invite_code = new_code where id = p_project_id;
  return new_code;
end;
$function$;

-- (F) live grants on the three v68-closed invite functions.
grant execute on function public.join_project_by_invite(text), public.regenerate_invite_code(uuid), public.revoke_invite_code(uuid) to authenticated;

-- Live also lost v54's search_path pin on these two trigger functions.
alter function public.seed_project_defaults() reset search_path;
alter function public.set_snag_item_no() reset search_path;
