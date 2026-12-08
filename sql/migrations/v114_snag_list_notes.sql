-- v114 FORWARD MIGRATION. A free-text "General notes" field on each snag
-- list (plot list, block list or site list), shown at the top of the
-- list page and printed at the top of the snag list PDF.
--
-- No policy or trigger change is needed or made. Live (confirmed by a
-- read-only query on pg_policies / pg_trigger for public.snag_lists)
-- "editors update snag_lists" is `using (is_project_editor(project_id))`,
-- so editors can write the new column and no one else can; "members read
-- snag_lists" already decides who can read it. trg_snag_lists_scope_check
-- only guards block_id/plot_id/project_id, and the table has no column-
-- level grants (the table-level grants cover new columns). No view or
-- function selects snag_lists with an explicit column list.
--
-- Nullable, no default: nothing is rewritten, so this is a metadata-only
-- change on a live table. Length is capped at 10,000 characters as a
-- backstop against a runaway paste; the page does not need a cap of its
-- own beyond the textarea's maxlength.
--
-- Do NOT apply this to the live Supabase project without the product
-- owner's separate approval. It must be applied before the page code
-- that saves notes is merged.
-- Idempotent — safe to re-run.

alter table public.snag_lists add column if not exists notes text;
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.snag_lists'::regclass and conname = 'snag_lists_notes_length_check'
  ) then
    alter table public.snag_lists add constraint snag_lists_notes_length_check check (notes is null or char_length(notes) <= 10000);
  end if;
end $$;
