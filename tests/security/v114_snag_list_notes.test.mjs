// v114: snag_lists.notes ("General notes"). The column needs no new policy:
// the existing editors-only UPDATE policy decides who can write it and the
// existing company-scoped SELECT policy decides who can read it. Real
// database, real non-superuser `authenticated` role, real RLS — proves an
// editor can set notes (on plot, block and site lists), a snagging-only
// member of the owner's own organisation, an invited company and an
// outsider cannot (their update touches zero rows and the notes don't
// change), nobody's read access changed, and the length check holds.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestDatabase, dropTestDatabase, setupSchema, adminClient, userClient, anonClient } from "../lib/db.mjs";

const DB = "tracker_test_v114_snag_list_notes";
const U = (n) => `b1140000-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
const OWNER = U(1), STAFF = U(2), SUBA = U(3), STRANGER = U(4), OTHER_OWNER = U(5);
const EMAIL = { [OWNER]: "o@own.test", [STAFF]: "staff@own.test", [SUBA]: "a@almo.test", [STRANGER]: "s@elsewhere.test", [OTHER_OWNER]: "o2@other.test" };
const fx = {};
async function as(u, fn) { const c = await userClient(DB, u); try { return await fn(c); } finally { await c.end(); } }
async function sql(q, p = []) { const a = adminClient(DB); await a.connect(); try { return await a.query(q, p); } finally { await a.end(); } }
const one = (c, q, p) => c.query(q, p).then((r) => r.rows[0]);
const notesOf = (id) => sql("select notes from public.snag_lists where id=$1", [id]).then((r) => r.rows[0].notes);
const setNotes = (c, id, notes) => c.query("update public.snag_lists set notes=$2 where id=$1 returning id, notes", [id, notes]);

before(async () => {
  await createTestDatabase(DB);
  await setupSchema(DB);
  await sql(`insert into auth.users (id, email) select (e).key::uuid, (e).value from jsonb_each_text($1::jsonb) e`, [JSON.stringify(EMAIL)]);
  await as(OWNER, async (c) => {
    fx.ownerOrg = (await one(c, "select public.create_organisation('Owner Co','developer_client') as id")).id;
    fx.site = (await one(c, "insert into public.projects (name, org_id, created_by) values ('Tudor Inn',$1,$2) returning id", [fx.ownerOrg, OWNER])).id;
    fx.block = (await one(c, "insert into public.blocks (project_id, block_name, created_by) values ($1,'Flats 14-19',$2) returning id", [fx.site, OWNER])).id;
    fx.plot = (await one(c, "insert into public.plots (project_id, plot_number, created_by) values ($1,'Plot 20',$2) returning id", [fx.site, OWNER])).id;
    fx.siteList = (await one(c, "insert into public.snag_lists (project_id, title, created_by) values ($1,'Site walk',$2) returning id", [fx.site, OWNER])).id;
    fx.blockList = (await one(c, "insert into public.snag_lists (project_id, block_id, title, created_by) values ($1,$2,'1st fix',$3) returning id", [fx.site, fx.block, OWNER])).id;
  });
  fx.plotList = (await sql("select id from public.snag_lists where plot_id=$1", [fx.plot])).rows[0].id;

  // A snagging-only member of the owner's own organisation (a "viewer").
  await sql("insert into public.organisation_members (org_id, user_id, role) values ($1,$2,'member')", [fx.ownerOrg, STAFF]);
  await sql("insert into public.project_members (project_id, user_id, role) values ($1,$2,'snagging')", [fx.site, STAFF]);

  // An invited company with an item on the block list (so it can read that list).
  const inv = await as(OWNER, (c) => one(c, "select * from public.create_party_invite($1,$2,'subcontractor','Glazing',null)", [fx.site, EMAIL[SUBA]]));
  await as(SUBA, async (c) => {
    const org = (await one(c, "select public.create_organisation('Almo','subcontractor') as id")).id;
    await c.query("select public.accept_party_invite($1,$2)", [inv.token, org]);
  });
  fx.partyA = (await sql("select id from public.project_parties where project_id=$1", [fx.site])).rows[0].id;
  await sql("update public.snag_lists set party_id=$2 where id=$1", [fx.blockList, fx.partyA]);

  // An unrelated owner of a different organisation and site.
  await as(OTHER_OWNER, async (c) => {
    const org = (await one(c, "select public.create_organisation('Other Co','developer_client') as id")).id;
    await one(c, "insert into public.projects (name, org_id, created_by) values ('Elsewhere',$1,$2) returning id", [org, OTHER_OWNER]);
  });
});
after(async () => { await dropTestDatabase(DB); });

test("an editor can write, change and clear notes on a plot list, a block list and a site list", async () => {
  await as(OWNER, async (c) => {
    for (const [label, id] of [["plot", fx.plotList], ["block", fx.blockList], ["site", fx.siteList]]) {
      const r = await setNotes(c, id, `Notes for the ${label} list\nsecond line`);
      assert.equal(r.rowCount, 1, `${label} list: the update must match one row`);
      assert.equal(r.rows[0].notes, `Notes for the ${label} list\nsecond line`);
    }
    assert.equal((await setNotes(c, fx.plotList, "changed")).rowCount, 1);
    assert.equal((await setNotes(c, fx.plotList, null)).rowCount, 1);
  });
  assert.equal(await notesOf(fx.plotList), null);
  assert.equal(await notesOf(fx.blockList), "Notes for the block list\nsecond line");
});

test("saving notes doesn't trip the block/plot scope trigger on a block list", async () => {
  await as(OWNER, async (c) => {
    const r = await setNotes(c, fx.blockList, "scaffold still up");
    assert.equal(r.rowCount, 1);
  });
  const row = (await sql("select block_id, plot_id, title from public.snag_lists where id=$1", [fx.blockList])).rows[0];
  assert.deepEqual(row, { block_id: fx.block, plot_id: null, title: "1st fix" }, "nothing else on the row moved");
});

test("a snagging-only member of the owner's organisation can read notes but cannot change them", async () => {
  await sql("update public.snag_lists set notes='readable by staff' where id=$1", [fx.siteList]);
  await as(STAFF, async (c) => {
    assert.equal((await one(c, "select notes from public.snag_lists where id=$1", [fx.siteList])).notes, "readable by staff", "the existing member-level read is unchanged");
    const r = await setNotes(c, fx.siteList, "staff edit");
    assert.equal(r.rowCount, 0, "a viewer's update matches no row (RLS) — the page treats this as a failed save");
  });
  assert.equal(await notesOf(fx.siteList), "readable by staff");
});

test("an invited company reads notes only on lists it can already read, and cannot change them", async () => {
  await sql("update public.snag_lists set notes='for the block' where id=$1", [fx.blockList]);
  await sql("update public.snag_lists set notes='owner side only' where id=$1", [fx.siteList]);
  await as(SUBA, async (c) => {
    assert.equal((await one(c, "select notes from public.snag_lists where id=$1", [fx.blockList])).notes, "for the block", "the company's own list: readable as before");
    assert.equal((await c.query("select notes from public.snag_lists where id=$1", [fx.siteList])).rowCount, 0, "a list it has no part in stays invisible, notes included");
    assert.equal((await setNotes(c, fx.blockList, "company edit")).rowCount, 0);
    assert.equal((await setNotes(c, fx.siteList, "company edit")).rowCount, 0);
  });
  assert.equal(await notesOf(fx.blockList), "for the block");
  assert.equal(await notesOf(fx.siteList), "owner side only");
});

test("a signed-in outsider can neither read nor change notes; neither can an editor of a different organisation's site", async () => {
  await sql("update public.snag_lists set notes='private' where id=$1", [fx.siteList]);
  for (const who of [STRANGER, OTHER_OWNER]) {
    await as(who, async (c) => {
      assert.equal((await c.query("select notes from public.snag_lists where id=$1", [fx.siteList])).rowCount, 0, "can't read");
      assert.equal((await setNotes(c, fx.siteList, "hijack")).rowCount, 0, "can't write");
    });
  }
  assert.equal(await notesOf(fx.siteList), "private");
});

test("an anonymous caller can't read or write notes (refused outright, or zero rows)", async () => {
  const anon = await anonClient(DB);
  try {
    for (const q of ["select notes from public.snag_lists", "update public.snag_lists set notes='anon' returning id"]) {
      const rows = await anon.query(q).then((r) => r.rowCount, () => 0);
      assert.equal(rows, 0, q);
    }
  } finally {
    await anon.end();
  }
  assert.equal(await notesOf(fx.siteList), "private");
});

test("notes are capped at 10,000 characters by the database (10,000 is fine, 10,001 is refused, and line breaks count)", async () => {
  await as(OWNER, async (c) => {
    assert.equal((await setNotes(c, fx.siteList, "x".repeat(10000))).rowCount, 1);
    await assert.rejects(setNotes(c, fx.siteList, "x".repeat(10001)), /snag_lists_notes_length_check/);
    await assert.rejects(setNotes(c, fx.siteList, "x\n".repeat(5001)), /snag_lists_notes_length_check/);
  });
  assert.equal((await notesOf(fx.siteList)).length, 10000, "a refused save leaves the previous notes");
});

test("v114 adds no policy: snag_lists keeps its one SELECT, INSERT, UPDATE and DELETE policy, with the editors-only write rules", async () => {
  const pols = (await sql("select policyname, cmd, qual, with_check from pg_policies where schemaname='public' and tablename='snag_lists' order by cmd")).rows;
  assert.deepEqual(pols.map((p) => [p.cmd, p.policyname]), [
    ["DELETE", "editors delete snag_lists"],
    ["INSERT", "editors insert snag_lists"],
    ["SELECT", "members read snag_lists"],
    ["UPDATE", "editors update snag_lists"],
  ]);
  assert.match(pols.find((p) => p.cmd === "UPDATE").qual, /is_project_editor\(project_id\)/);
});
