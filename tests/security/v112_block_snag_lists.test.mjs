// v112: block snag lists. A snag list covers one plot, one block or the
// whole site — never a plot and a block; a block list's block must be on
// the list's site; a block can have several lists; an item on a block list can only
// be tagged with one of that block's plots (a plot list's items only
// with that plot, a site list's with that site's plots); and a company
// (party) user gains nothing new. Real database, real non-superuser
// `authenticated` role, real RLS.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestDatabase, dropTestDatabase, setupSchema, adminClient, userClient, isRlsError } from "../lib/db.mjs";

const DB = "tracker_test_v112_block_snag_lists";
const U = (n) => `b1120000-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
const OWNER = U(1), SUBA = U(2), SUBB = U(3), STRANGER = U(4);
const EMAIL = { [OWNER]: "o@own.test", [SUBA]: "a@almo.test", [SUBB]: "b@bolt.test", [STRANGER]: "s@elsewhere.test" };
const fx = { party: {}, org: {}, plot: {} };
async function as(u, fn) { const c = await userClient(DB, u); try { return await fn(c); } finally { await c.end(); } }
async function sql(q, p = []) { const a = adminClient(DB); await a.connect(); try { return await a.query(q, p); } finally { await a.end(); } }
const one = (c, q, p) => c.query(q, p).then((r) => r.rows[0]);
const col = (c, q, p) => c.query(q, p).then((r) => r.rows.map((x) => Object.values(x)[0]));

async function join(user, company, role, trade = null) {
  const inv = await as(OWNER, (c) => one(c, "select * from public.create_party_invite($1,$2,$3,$4,null)", [fx.tudor, EMAIL[user], role, trade]));
  const org = await as(user, async (c) => {
    const id = (await one(c, "select public.create_organisation($1,'subcontractor') as id", [company])).id;
    await c.query("select public.accept_party_invite($1,$2)", [inv.token, id]);
    return id;
  });
  fx.org[user] = org;
  fx.party[user] = (await sql("select id from public.project_parties where project_id=$1 and org_id=$2", [fx.tudor, org])).rows[0].id;
}

before(async () => {
  await createTestDatabase(DB);
  await setupSchema(DB);
  await sql(`insert into auth.users (id, email) select (e).key::uuid, (e).value from jsonb_each_text($1::jsonb) e`, [JSON.stringify(EMAIL)]);
  await as(OWNER, async (c) => {
    fx.ownerOrg = (await one(c, "select public.create_organisation('Owner Co','developer_client') as id")).id;
    fx.tudor = (await one(c, "insert into public.projects (name, org_id, created_by) values ('Tudor Inn',$1,$2) returning id", [fx.ownerOrg, OWNER])).id;
    fx.other = (await one(c, "insert into public.projects (name, org_id, created_by) values ('Red Dragon',$1,$2) returning id", [fx.ownerOrg, OWNER])).id;
    fx.block = (await one(c, "insert into public.blocks (project_id, block_name, created_by) values ($1,'Flats 14-19',$2) returning id", [fx.tudor, OWNER])).id;
    fx.block2 = (await one(c, "insert into public.blocks (project_id, block_name, created_by) values ($1,'Flats 1-2',$2) returning id", [fx.tudor, OWNER])).id;
    fx.otherBlock = (await one(c, "insert into public.blocks (project_id, block_name, created_by) values ($1,'Block 1',$2) returning id", [fx.other, OWNER])).id;
    for (const n of ["14", "15", "16", "17", "18", "19"]) {
      fx.plot[n] = (await one(c, "insert into public.plots (project_id, block_id, plot_number, created_by) values ($1,$2,$3,$4) returning id", [fx.tudor, fx.block, n, OWNER])).id;
    }
    fx.plot["1"] = (await one(c, "insert into public.plots (project_id, block_id, plot_number, created_by) values ($1,$2,'1',$3) returning id", [fx.tudor, fx.block2, OWNER])).id;
    fx.plot["20"] = (await one(c, "insert into public.plots (project_id, plot_number, created_by) values ($1,'Plot 20',$2) returning id", [fx.tudor, OWNER])).id;
    fx.plot.other = (await one(c, "insert into public.plots (project_id, block_id, plot_number, created_by) values ($1,$2,'Plot 1',$3) returning id", [fx.other, fx.otherBlock, OWNER])).id;
    fx.siteList = (await one(c, "insert into public.snag_lists (project_id, title, created_by) values ($1,'Site walk',$2) returning id", [fx.tudor, OWNER])).id;
  });
  fx.plotList20 = (await sql("select id from public.snag_lists where plot_id=$1", [fx.plot["20"]])).rows[0].id;
  await join(SUBA, "Almo", "subcontractor", "Glazing");
  await join(SUBB, "Bolt", "subcontractor", "Roofing");
});
after(async () => { await dropTestDatabase(DB); });

const insertList = (c, projectId, { plotId = null, blockId = null, title = "List" } = {}) =>
  one(c, "insert into public.snag_lists (project_id, plot_id, block_id, title, created_by) values ($1,$2,$3,$4,$5) returning id", [projectId, plotId, blockId, title, OWNER]);
const insertItem = (c, listId, projectId, plotId, description = "Snag") =>
  one(c, "insert into public.snag_items (project_id, snag_list_id, plot_id, location, description, raised_date) values ($1,$2,$3,'External',$4,current_date) returning id, plot_id, party_id", [projectId, listId, plotId, description]);

test("a list can't be both a plot's and a block's", async () => {
  await as(OWNER, (c) => assert.rejects(insertList(c, fx.tudor, { plotId: fx.plot["20"], blockId: fx.block }), /snag_lists_plot_or_block_check/));
});

test("a list can't use another site's block, even for an editor of both sites", async () => {
  await as(OWNER, (c) => assert.rejects(insertList(c, fx.tudor, { blockId: fx.otherBlock }), /block_id must belong to the same project as the snag list/));
  assert.equal((await sql("select count(*)::int n from public.snag_lists where block_id=$1", [fx.otherBlock])).rows[0].n, 0);
});

// The list check runs as the caller (SECURITY INVOKER) and fires before
// RLS's WITH CHECK, so someone who can't read the block is refused with
// the same "no such block" message as a made-up id — never told it exists.
const refusedNoAccess = (e) => isRlsError(e) || /block_id must reference an existing block/.test(e.message);

test("someone outside the organisation can't make a list on the block at all", async () => {
  await as(STRANGER, (c) => assert.rejects(insertList(c, fx.tudor, { blockId: fx.block }), refusedNoAccess));
  await as(STRANGER, (c) => assert.rejects(insertList(c, fx.tudor, { title: "plain" }), (e) => isRlsError(e), "and RLS still refuses any list there (unchanged)"));
});

test("a block list works, a block can have several lists, and a list's block can't be changed afterwards", async () => {
  fx.blockList = (await as(OWNER, (c) => insertList(c, fx.tudor, { blockId: fx.block, title: "Externals" }))).id;
  fx.blockList2 = (await as(OWNER, (c) => insertList(c, fx.tudor, { blockId: fx.block, title: "1st fix" }))).id;
  assert.notEqual(fx.blockList2, fx.blockList);
  assert.deepEqual(await as(OWNER, (c) => col(c, "select title from public.snag_lists where block_id=$1 order by title", [fx.block])), ["1st fix", "Externals"], "two lists on one block, both visible to the editor");
  await as(OWNER, async (c) => {
    await assert.rejects(c.query("update public.snag_lists set block_id=$1 where id=$2", [fx.block2, fx.blockList]), /block can't be changed/);
    await assert.rejects(c.query("update public.snag_lists set block_id=null where id=$1", [fx.blockList]), /block can't be changed/);
    await assert.rejects(c.query("update public.snag_lists set block_id=$1 where id=$2", [fx.block, fx.siteList]), /block can't be changed/, "a site list can't be turned into a block list either");
    assert.equal((await c.query("update public.snag_lists set title='Flats 14-19 externals' where id=$1", [fx.blockList])).rowCount, 1, "renaming still works");
  });
});

test("a block list's items: untagged or tagged with one of the block's plots; nothing else", async () => {
  await as(OWNER, async (c) => {
    assert.equal((await insertItem(c, fx.blockList, fx.tudor, null, "Gutter joint")).plot_id, null);
    fx.item15 = (await insertItem(c, fx.blockList, fx.tudor, fx.plot["15"], "Plot 15 window seal")).id;
    await assert.rejects(insertItem(c, fx.blockList, fx.tudor, fx.plot["20"]), /only be tagged with a plot in that block/, "a plot on the site but not in the block");
    await assert.rejects(insertItem(c, fx.blockList, fx.tudor, fx.plot["1"]), /only be tagged with a plot in that block/, "a plot in another block");
    await assert.rejects(insertItem(c, fx.blockList, fx.tudor, fx.plot.other), /plot_id must belong to the same project as the snag/, "another site's plot");
    await assert.rejects(insertItem(c, fx.blockList, fx.other, fx.plot.other), /project_id must match its snag list's project/, "forging project_id to the other site doesn't help");
    await assert.rejects(c.query("update public.snag_items set plot_id=$1 where id=$2", [fx.plot["20"], fx.item15]), /only be tagged with a plot in that block/, "re-tagging is checked too");
    assert.equal((await c.query("update public.snag_items set plot_id=$1 where id=$2", [fx.plot["16"], fx.item15])).rowCount, 1);
    assert.equal((await c.query("update public.snag_items set plot_id=$1 where id=$2", [fx.plot["15"], fx.item15])).rowCount, 1);
  });
});

test("plot and site lists: a plot list's item only with its own plot (or none); a site list's with that site's plots", async () => {
  await as(OWNER, async (c) => {
    assert.ok(await insertItem(c, fx.plotList20, fx.tudor, null));
    assert.ok(await insertItem(c, fx.plotList20, fx.tudor, fx.plot["20"]));
    await assert.rejects(insertItem(c, fx.plotList20, fx.tudor, fx.plot["15"]), /only be tagged with that plot/);
    assert.ok(await insertItem(c, fx.siteList, fx.tudor, fx.plot["15"]));
    assert.ok(await insertItem(c, fx.siteList, fx.tudor, null));
    await assert.rejects(insertItem(c, fx.siteList, fx.tudor, fx.plot.other), /same project as the snag/);
  });
});

test("moving a block list's items to a plot (v77 RPC) still works — the move clears the tag", async () => {
  const id = (await as(OWNER, (c) => insertItem(c, fx.blockList, fx.tudor, fx.plot["17"], "Move me"))).id;
  await as(OWNER, (c) => c.query("select public.move_snag_items_to_plot($1::uuid[], $2)", [[id], fx.plot["17"]]));
  const row = (await sql("select si.plot_id, sl.plot_id list_plot from public.snag_items si join public.snag_lists sl on sl.id=si.snag_list_id where si.id=$1", [id])).rows[0];
  assert.deepEqual(row, { plot_id: null, list_plot: fx.plot["17"] });
});

test("a company user can add a tagged snag to the block list, but sees only its own snags there and gains no new access", async () => {
  const almo = await as(SUBA, (c) => insertItem(c, fx.blockList, fx.tudor, fx.plot["18"], "Almo: Plot 18 fascia"));
  assert.equal(almo.party_id, fx.party[SUBA], "the snag defaults to Almo's own company, as before");
  await as(SUBA, (c) => assert.rejects(insertItem(c, fx.blockList, fx.tudor, fx.plot["20"], "outside"), /only be tagged with a plot in that block/));
  await as(SUBB, (c) => insertItem(c, fx.blockList, fx.tudor, null, "Bolt: ridge tiles"));
  await as(SUBA, async (c) => {
    assert.deepEqual(await col(c, "select description from public.snag_items where snag_list_id=$1 order by 1", [fx.blockList]), ["Almo: Plot 18 fascia"], "no owner or Bolt snags");
    assert.deepEqual(await col(c, "select id from public.blocks"), [], "blocks stay editor-read only");
    await assert.rejects(insertList(c, fx.tudor, { blockId: fx.block2 }), refusedNoAccess, "can't create a block list");
    assert.equal((await c.query("update public.snag_lists set title='x' where id=$1", [fx.blockList])).rowCount, 0, "can't edit the list");
    assert.equal((await c.query("delete from public.snag_lists where id=$1", [fx.blockList])).rowCount, 0, "can't delete the list");
    await assert.rejects(insertItem(c, fx.siteList, fx.other, null, "elsewhere"), (e) => isRlsError(e) || /project_id must match/.test(e.message), "can't reach another site");
  });
  await as(SUBB, async (c) => {
    assert.deepEqual(await col(c, "select description from public.snag_items where snag_list_id=$1", [fx.blockList]), ["Bolt: ridge tiles"]);
    assert.equal((await c.query("update public.snag_items set plot_id=$1 where id=$2", [fx.plot["19"], almo.id])).rowCount, 0, "Bolt can't touch Almo's snag");
  });
});

test("deleting one of the block's plots keeps its block-list snags, untagged", async () => {
  const id = (await as(OWNER, (c) => insertItem(c, fx.blockList, fx.tudor, fx.plot["19"], "Plot 19 sill"))).id;
  await as(OWNER, (c) => c.query("delete from public.plots where id=$1", [fx.plot["19"]]));
  const row = (await sql("select plot_id, snag_list_id from public.snag_items where id=$1", [id])).rows[0];
  assert.deepEqual(row, { plot_id: null, snag_list_id: fx.blockList });
});

test("deleting a block removes its block list and that list's snags (like its plots' lists), and nothing else", async () => {
  const before = (await sql("select count(*)::int n from public.snag_items where snag_list_id=$1", [fx.blockList])).rows[0].n;
  assert.ok(before > 0);
  const siteItems = (await sql("select count(*)::int n from public.snag_items where snag_list_id=$1", [fx.siteList])).rows[0].n;
  await as(OWNER, (c) => c.query("delete from public.blocks where id=$1", [fx.block]));
  assert.equal((await sql("select count(*)::int n from public.snag_lists where block_id=$1 or id in ($2,$3)", [fx.block, fx.blockList, fx.blockList2])).rows[0].n, 0, "both of the block's lists go");
  assert.equal((await sql("select count(*)::int n from public.snag_items where snag_list_id=$1", [fx.blockList])).rows[0].n, 0);
  assert.equal((await sql("select count(*)::int n from public.snag_items where snag_list_id=$1", [fx.siteList])).rows[0].n, siteItems, "the site list keeps its snags (its Plot 15 one loses the tag with the plot)");
  assert.equal((await sql("select count(*)::int n from public.snag_items where snag_list_id=$1 and plot_id is not null", [fx.siteList])).rows[0].n, 0);
  assert.equal((await sql("select count(*)::int n from public.snag_lists where id=$1", [fx.plotList20])).rows[0].n, 1, "Plot 20 (not in the block) is untouched");
  // A fresh block list can be made for another block afterwards.
  assert.ok(await as(OWNER, (c) => insertList(c, fx.tudor, { blockId: fx.block2 })));
});
