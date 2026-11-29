-- v106 FORWARD MIGRATION. Invite your own staff to your organisation by email.
--
-- Standalone file following the v98/v99/v100/v101 convention
-- (sql/migrations/, named vNN_<description>.sql) — sql/schema.sql
-- already carries this same block idempotently in its own v106
-- ADDITIONS section; applying schema.sql already applies this. This
-- file exists so the block can be reviewed/run on its own too.
-- Idempotent — safe to re-run.
--
-- Do NOT apply this to the live Supabase project without the product
-- owner's separate approval. Also needs a NEW Edge Function
-- (supabase/functions/invite-org-staff) deployed — see its own
-- comment — which likewise needs the product owner's separate go-ahead.

-- (A) The invites table — mirrors project_party_invites' own shape
-- (token hashed with the SAME helper, never stored raw; one pending
-- invite per email at a time; a resend just rotates the hash and
-- bumps sent_count), without the party/trade/parent-party complexity
-- this doesn't need: an org admin invites directly into THEIR OWN
-- organisation, no project involved at all.
create table if not exists public.organisation_staff_invites (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organisations(id) on delete cascade,
  invited_email text not null check (invited_email = lower(trim(invited_email)) and invited_email like '%@%'),
  token_hash text not null unique,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'cancelled')),
  expires_at timestamptz not null default now() + interval '14 days',
  sent_count int not null default 1,
  last_sent_at timestamptz not null default now(),
  invited_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  accepted_by uuid references auth.users(id) on delete set null,
  accepted_at timestamptz
);
create unique index if not exists organisation_staff_invites_one_pending
  on public.organisation_staff_invites (org_id, invited_email) where status = 'pending';

alter table public.organisation_staff_invites enable row level security;
revoke all on public.organisation_staff_invites from anon, authenticated;
drop policy if exists "admins read organisation_staff_invites" on public.organisation_staff_invites;
create policy "admins read organisation_staff_invites" on public.organisation_staff_invites for select to authenticated using (
  public.is_org_admin(org_id)
);
-- The token hash is never readable by any client role, same as
-- project_party_invites' own column grant.
grant select (id, org_id, invited_email, status, expires_at, sent_count, last_sent_at, invited_by, created_at, accepted_by, accepted_at)
  on public.organisation_staff_invites to authenticated;
-- No insert/update/delete policies: only the RPCs below write.

-- (B) create_staff_invite(): admin-only, raise-only issuance. An
-- earlier pending invite to the same email is superseded, same as
-- create_party_invite()'s own rule. Refuses outright if that email
-- already belongs to this organisation.
create or replace function public.create_staff_invite(p_org_id uuid, p_email text)
returns table (invite_id uuid, token text, expires_at timestamptz)
language plpgsql security definer set search_path = public
as $$
declare
  v_token text := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  v_id uuid;
  v_exp timestamptz;
begin
  if auth.uid() is null then raise exception 'Not signed in' using errcode = '42501'; end if;
  if not public.is_org_admin(p_org_id) then
    raise exception 'Only an admin of this organisation can invite staff to it' using errcode = '42501';
  end if;
  if exists (select 1 from public.organisation_members m join auth.users u on u.id = m.user_id
             where m.org_id = p_org_id and lower(u.email) = lower(trim(p_email))) then
    raise exception 'That person is already a member of this organisation';
  end if;
  update public.organisation_staff_invites set status = 'cancelled'
   where org_id = p_org_id and invited_email = lower(trim(p_email)) and status = 'pending';
  insert into public.organisation_staff_invites (org_id, invited_email, token_hash, invited_by)
  values (p_org_id, lower(trim(p_email)), public.party_invite_token_hash(v_token), auth.uid())
  returning id, organisation_staff_invites.expires_at into v_id, v_exp;
  return query select v_id, v_token, v_exp;
end;
$$;
revoke all on function public.create_staff_invite(uuid, text) from public, anon;
grant execute on function public.create_staff_invite(uuid, text) to authenticated;

-- (C) resend_staff_invite() / cancel_staff_invite() — same shape as
-- the party-invite equivalents.
create or replace function public.resend_staff_invite(p_invite_id uuid)
returns table (invite_id uuid, token text, expires_at timestamptz)
language plpgsql security definer set search_path = public
as $$
declare
  v_inv public.organisation_staff_invites;
  v_token text := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
begin
  select * into v_inv from public.organisation_staff_invites where id = p_invite_id for update;
  if v_inv.id is null or not public.is_org_admin(v_inv.org_id) then
    raise exception 'Invite not found' using errcode = '42501';
  end if;
  if v_inv.status <> 'pending' then raise exception 'This invite is no longer pending'; end if;
  update public.organisation_staff_invites
     set token_hash = public.party_invite_token_hash(v_token), expires_at = now() + interval '14 days',
         sent_count = sent_count + 1, last_sent_at = now()
   where id = p_invite_id;
  return query select p_invite_id, v_token, now() + interval '14 days';
end;
$$;
revoke all on function public.resend_staff_invite(uuid) from public, anon;
grant execute on function public.resend_staff_invite(uuid) to authenticated;

create or replace function public.cancel_staff_invite(p_invite_id uuid)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_inv public.organisation_staff_invites;
begin
  select * into v_inv from public.organisation_staff_invites where id = p_invite_id for update;
  if v_inv.id is null or not public.is_org_admin(v_inv.org_id) then
    raise exception 'Invite not found' using errcode = '42501';
  end if;
  update public.organisation_staff_invites set status = 'cancelled' where id = p_invite_id and status = 'pending';
end;
$$;
revoke all on function public.cancel_staff_invite(uuid) from public, anon;
grant execute on function public.cancel_staff_invite(uuid) to authenticated;

-- (D) get_staff_invite(): what the invite landing page shows. Signed-in
-- callers only; reveals nothing beyond this one invite — same shape as
-- get_party_invite().
create or replace function public.get_staff_invite(p_token text)
returns table (invite_id uuid, org_id uuid, org_name text, status text, expires_at timestamptz, email_matches boolean)
language sql stable security definer set search_path = public
as $$
  select i.id, i.org_id, o.name,
         case when i.status = 'pending' and i.expires_at < now() then 'expired' else i.status end,
         i.expires_at,
         lower(coalesce((select email from auth.users where id = auth.uid()), '')) = i.invited_email
  from public.organisation_staff_invites i
  join public.organisations o on o.id = i.org_id
  where auth.uid() is not null and i.token_hash = public.party_invite_token_hash(p_token);
$$;
revoke all on function public.get_staff_invite(text) from public, anon;
grant execute on function public.get_staff_invite(text) to authenticated;

-- (E) accept_staff_invite(): adds the signed-in caller straight to
-- organisation_members as a plain 'member' — no second approval step,
-- since an ORG ADMIN already made this call by sending the invite (the
-- same trust this app already gives an admin approving a membership
-- request, just skipping the request half of that round trip).
create or replace function public.accept_staff_invite(p_token text)
returns uuid
language plpgsql security definer set search_path = public
as $$
declare
  v_inv public.organisation_staff_invites;
  v_email text;
begin
  if auth.uid() is null then raise exception 'Not signed in' using errcode = '42501'; end if;
  select * into v_inv from public.organisation_staff_invites where token_hash = public.party_invite_token_hash(p_token) for update;
  if v_inv.id is null then raise exception 'This invite link isn''t valid.'; end if;
  if v_inv.status = 'cancelled' then raise exception 'This invite was cancelled. Ask the sender for a new one.'; end if;
  if v_inv.status = 'accepted' then raise exception 'This invite has already been accepted.'; end if;
  if v_inv.expires_at < now() then raise exception 'This invite has expired. Ask the sender to resend it.'; end if;
  select lower(email) into v_email from auth.users where id = auth.uid();
  if v_email is distinct from v_inv.invited_email then
    raise exception 'This invite was sent to a different email address. Sign in as %.', v_inv.invited_email using errcode = '42501';
  end if;

  insert into public.organisation_members (org_id, user_id, role) values (v_inv.org_id, auth.uid(), 'member')
  on conflict (org_id, user_id) do nothing;
  update public.organisation_staff_invites set status = 'accepted', accepted_by = auth.uid(), accepted_at = now()
   where id = v_inv.id;
  return v_inv.org_id;
end;
$$;
revoke all on function public.accept_staff_invite(text) from public, anon;
grant execute on function public.accept_staff_invite(text) to authenticated;
