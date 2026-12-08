-- v115 ROLLBACK. Removes the append-only triggers and restores the
-- Supabase default table grants on public.audit_log that existed before
-- v115 (SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER for
-- anon and authenticated). RLS is unchanged either way, so INSERT,
-- UPDATE and DELETE stay refused to those roles by row security.
--
-- When to use: only if v115 breaks a legitimate audit write or a
-- project/organisation/user deletion. No data is touched in either
-- direction.
--
-- Safe to run more than once.

drop trigger if exists trg_guard_audit_log_append_only on public.audit_log;
drop trigger if exists trg_guard_audit_log_no_truncate on public.audit_log;
drop function if exists public.audit_log_append_only();

grant select, insert, update, delete, truncate, references, trigger on table public.audit_log to anon, authenticated;
