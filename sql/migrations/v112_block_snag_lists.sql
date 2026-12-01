-- v112 FORWARD MIGRATION. Block snag lists: one snag list for a whole
-- block of flats (e.g. Tudor Inn > "Flats 14-19"), so an external walk
-- round the block can be one list, pinned on the block's own drawings.
--
-- A snag list now covers exactly one of: one plot (plot_id, unchanged,
-- auto-seeded per plot), one block (block_id, new) or the whole site
-- (both null, the existing "general" list). Never a plot AND a block.
--
-- block_id ON DELETE CASCADE, the same as plot_id: deleting a block
-- already cascades to its plots (plots.block_id) and so to every one of
-- their plot lists and snags, so its block list goes with it rather than
-- silently turning into a site-wide list with no block.
--
-- Any number of lists per block (Adam/Aled: a block needs e.g. an
-- external walk-round list and a 1st-fix list), each titled by hand —
-- unlike plots, which keep exactly one auto-seeded list each
-- (snag_lists_plot_id_uidx, unchanged). block_id gets a plain index.
--
-- Items on a block list may carry an optional plot tag in the EXISTING
-- snag_items.plot_id column (v18: already used by site-wide lists), so
-- a Plot 15 window snag on the block list still counts and shows on
-- Plot 15. No new snag_items column. The rule, enforced below:
--   - block list: null (whole block) or a plot IN THAT BLOCK;
--   - plot list:  null or that same plot (live has no tagged items on
--                 plot lists at all, so nothing existing breaks);
--   - site list:  null or any plot on the list's site.
-- The tag (and the snag itself) is checked against the LIST's project,
-- not the client-sent snag_items.project_id, and the snag's project_id
-- must match its list's — so a forged project_id can't attach a snag
-- to another site's list or tag it with another site's plot.
--
-- No RLS change: block_id falls under snag_lists' existing policies
-- (editors create/update/delete; member/company-scoped read), and
-- plot_id is already covered by snag_items' existing company-scoped
-- policies. Nobody gains access to anything they couldn't see before.
--
-- Do NOT apply this to the live Supabase project without the product
-- owner's separate approval.
-- Idempotent — safe to re-run.

alter table public.snag_lists add column if not exists block_id uuid references public.blocks(id) on delete cascade;
alter table public.snag_lists drop constraint if exists snag_lists_plot_or_block_check;
alter table public.snag_lists add constraint snag_lists_plot_or_block_check check (not (plot_id is not null and block_id is not null));
-- Several lists per block are allowed (e.g. "Externals", "1st fix"),
-- unlike one-per-plot: an earlier draft of v112 made this unique, so drop
-- that index wherever it was created, and index block_id plainly.
drop index if exists public.snag_lists_block_id_uidx;
create index if not exists snag_lists_block_id_idx on public.snag_lists (block_id);

-- A list's block (and plot) must be on the list's own site. A list's
-- block can't be changed once set (nothing in the app re-points one, and
-- re-pointing would strand its items' plot tags). SECURITY INVOKER: only
-- editors can write snag_lists, and editors can already read their own
-- project's blocks and plots, so no elevated read is needed — a block or
-- plot the caller can't see is refused as if it didn't exist.
create or replace function public.snag_lists_scope_check()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_project_id uuid;
begin
  if tg_op = 'UPDATE' and new.block_id is distinct from old.block_id then
    raise exception 'a snag list''s block can''t be changed';
  end if;
  if new.block_id is not null then
    select project_id into v_project_id from public.blocks where id = new.block_id;
    if v_project_id is null then
      raise exception 'snag_lists.block_id must reference an existing block';
    end if;
    if v_project_id <> new.project_id then
      raise exception 'block_id must belong to the same project as the snag list';
    end if;
  end if;
  if new.plot_id is not null and (tg_op = 'INSERT' or new.plot_id is distinct from old.plot_id or new.project_id is distinct from old.project_id) then
    v_project_id := null;
    select project_id into v_project_id from public.plots where id = new.plot_id;
    if v_project_id is null then
      raise exception 'snag_lists.plot_id must reference an existing plot';
    end if;
    if v_project_id <> new.project_id then
      raise exception 'plot_id must belong to the same project as the snag list';
    end if;
  end if;
  return new;
end;
$$;
revoke execute on function public.snag_lists_scope_check() from public, anon, authenticated;
drop trigger if exists trg_snag_lists_scope_check on public.snag_lists;
create trigger trg_snag_lists_scope_check
  before insert or update on public.snag_lists
  for each row execute function public.snag_lists_scope_check();

-- An item's plot tag must fit its list (see the rule above). SECURITY
-- DEFINER because a company (party) user adding the first of its snags
-- to a list can't yet read that list under snag_lists' company-scoped
-- read policy, and the check must see the list's real plot/block either
-- way. It only reads; it changes nothing.
create or replace function public.snag_items_plot_tag_check()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_list record;
  v_plot record;
begin
  if tg_op = 'UPDATE'
     and new.snag_list_id is not distinct from old.snag_list_id
     and new.project_id is not distinct from old.project_id
     and (new.plot_id is null or new.plot_id is not distinct from old.plot_id) then
    return new; -- nothing this check cares about changed (or the tag was just cleared)
  end if;

  if new.snag_list_id is not null then
    select project_id, plot_id, block_id into v_list from public.snag_lists where id = new.snag_list_id;
    if not found then
      return new; -- the snag_list_id foreign key refuses a missing list
    end if;
    if v_list.project_id <> new.project_id then
      raise exception 'a snag''s project_id must match its snag list''s project';
    end if;
  end if;

  if new.plot_id is null then
    return new;
  end if;
  select project_id, block_id into v_plot from public.plots where id = new.plot_id;
  if not found then
    raise exception 'snag_items.plot_id must reference an existing plot';
  end if;
  if v_plot.project_id <> new.project_id then
    raise exception 'plot_id must belong to the same project as the snag';
  end if;
  if new.snag_list_id is not null then
    if v_list.plot_id is not null and new.plot_id <> v_list.plot_id then
      raise exception 'a snag on a plot''s own list can only be tagged with that plot';
    end if;
    if v_list.block_id is not null and v_plot.block_id is distinct from v_list.block_id then
      raise exception 'a snag on a block''s list can only be tagged with a plot in that block';
    end if;
  end if;
  return new;
end;
$$;
revoke execute on function public.snag_items_plot_tag_check() from public, anon, authenticated;
drop trigger if exists trg_snag_items_plot_tag_check on public.snag_items;
create trigger trg_snag_items_plot_tag_check
  before insert or update on public.snag_items
  for each row execute function public.snag_items_plot_tag_check();
