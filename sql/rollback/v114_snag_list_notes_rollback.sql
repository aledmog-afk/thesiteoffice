-- v114 ROLLBACK. Drops snag_lists.notes and its length check.
--
-- When to use: only if v114 itself turns out to cause a problem.
-- DESTRUCTIVE: dropping the column deletes every "General notes" text
-- anyone has typed on any snag list, with no way to get it back other
-- than a database backup. Take a copy first if any notes matter:
--   select id, title, notes from public.snag_lists where notes is not null;
-- Snag lists themselves and their items are unaffected. The page code
-- that reads/saves notes must be reverted alongside this — snag-list-edit
-- and snag-list-view tolerate a missing column (they just hide the
-- section), but a stale tab that tries to save would get an error.
--
-- Safe to run more than once (IF EXISTS is idempotent).

alter table public.snag_lists drop constraint if exists snag_lists_notes_length_check;
alter table public.snag_lists drop column if exists notes;
