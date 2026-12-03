-- v113 FORWARD MIGRATION. Widen drawings.storey so a plot or block
-- can have Third (TF) and Fourth (4F) floor drawings, in addition to
-- Ground, First and Second (GF, FF, SF). Needed so plans can be
-- uploaded up to the fourth floor.
--
-- Live constraint name (confirmed by a read-only query on
-- pg_constraint for public.drawings): drawings_storey_check
--   CHECK ((storey = ANY (ARRAY['GF'::text, 'FF'::text, 'SF'::text])))
-- NULL storey stays allowed (site drawings), because a CHECK treats
-- NULL as passing. Existing rows all use GF, FF, SF or NULL, which
-- still pass. Nothing is rewritten or deleted.
--
-- Do NOT apply this to the live Supabase project without the product
-- owner's separate approval.
-- Idempotent — safe to re-run.

alter table public.drawings drop constraint if exists drawings_storey_check;
alter table public.drawings add constraint drawings_storey_check check (storey in ('GF', 'FF', 'SF', 'TF', '4F'));
