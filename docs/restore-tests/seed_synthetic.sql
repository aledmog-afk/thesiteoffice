-- Synthetic, obviously fake data. Scaled to roughly the live row-count shape.
-- Step 1 as superuser: fake users + storage buckets.
insert into auth.users (id, email)
select ('a0000000-0000-0000-0000-00000000000'||g)::uuid, 'synthetic.user'||g||'@example.invalid' from generate_series(1,3) g;
insert into storage.buckets (id, name, public, file_size_limit) values
 ('site-photos','site-photos',false,52428800),('controlled-documents','controlled-documents',false,52428800)
 on conflict do nothing;
-- Step 2 as the (fake) signed-in owner so RLS + audit triggers run for real.
set role authenticated;
select set_config('request.jwt.claim.sub','a0000000-0000-0000-0000-000000000001',false);
select public.create_organisation('Synthetic Housing Org', 'main_contractor') as org_id \gset
insert into public.projects (name, org_id, created_by)
select 'Synthetic Site '||g, :'org_id', 'a0000000-0000-0000-0000-000000000001' from generate_series(1,4) g;
insert into public.blocks (project_id, block_name, created_by)
select id, 'Block '||b, 'a0000000-0000-0000-0000-000000000001' from (select id from public.projects order by name limit 1) p, generate_series(1,3) b;
insert into public.plots (project_id, plot_number)
select p.id, 'Plot '||g from (select id from public.projects order by name limit 1) p, generate_series(1,100) g;
insert into public.snag_items (project_id, snag_list_id, plot_id, description, trade, priority, status, created_by)
select sl.project_id, sl.id, sl.plot_id, 'Synthetic snag '||row_number() over (), 'Plastering','medium','open','a0000000-0000-0000-0000-000000000001'
from (select * from public.snag_lists order by id limit 100) sl, generate_series(1,2) g;
update public.snag_lists set notes = 'Synthetic general note' where id in (select id from public.snag_lists order by id limit 5);
insert into public.commercial_items (project_id, title, type)
select id, 'Synthetic EW', 'early_warning' from public.projects order by name limit 1;
insert into public.rfis (org_id, project_id, reference, title, question, created_by)
select org_id, id, 'RFI-001','Synthetic RFI','Synthetic question','a0000000-0000-0000-0000-000000000001' from public.projects order by name limit 1;
reset role;
-- Step 3 as superuser: storage object metadata rows (the files themselves are NOT in a database dump).
insert into storage.objects (bucket_id, name, metadata)
select 'site-photos', 'synthetic/'||g||'.jpg', jsonb_build_object('size', 800000) from generate_series(1,60) g;
