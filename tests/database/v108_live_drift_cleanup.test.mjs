// v108 — live schema drift clean-up. Reproduces the drift the live
// project had on 30 Nov 2026 (tests/database/fixtures/
// v108_live_drift_snapshot.sql: policy and function definitions read
// from live's own pg_policies / pg_get_functiondef), proves the holes
// are real, applies sql/migrations/v108_live_drift_cleanup.sql, and
// proves they are closed — as real signed-in users (the non-superuser
// `authenticated` role, real RLS). Every probe write runs inside its
// own transaction that is rolled back, so the same fixture serves the
// before and after checks.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createTestDatabase, dropTestDatabase, setupSchema, adminClient, userClient, runSqlFile, isRlsError,
} from "../lib/db.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DRIFT = path.join(__dirname, "fixtures/v108_live_drift_snapshot.sql");
const MIGRATION = path.join(__dirname, "../../sql/migrations/v108_live_drift_cleanup.sql");
const SCHEMA = path.join(__dirname, "../../sql/schema.sql");
const DB = "tracker_test_v108_live_drift";
const DB_FRESH = "tracker_test_v108_noop";

const U = (n) => `a1080000-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
const OWNER = U(1), EDITOR = U(2), SNAG = U(3), SUBA = U(4), SUBB = U(5), CL = U(6), LEAVER = U(7), PARTYGONE = U(8);
const EMAIL = {
  [OWNER]: "o@own108.test", [EDITOR]: "e@own108.test", [SNAG]: "s@own108.test", [SUBA]: "a@almo108.test",
  [SUBB]: "b@bolt108.test", [CL]: "cl@client108.test", [LEAVER]: "l@own108.test", [PARTYGONE]: "pg@gone108.test",
};
const fx = { party: {} };

async function as(user, fn) { const c = await userClient(DB, user); try { return await fn(c); } finally { await c.end(); } }
async function sql(q, p = []) { const a = adminClient(DB); await a.connect(); try { return await a.query(q, p); } finally { await a.end(); } }
const one = (c, q, p) => c.query(q, p).then((r) => r.rows[0]);

// Runs one statement as `user` inside a rolled-back transaction.
// "denied" = RLS/permission refusal; otherwise the affected row count.
async function probe(user, q, p = []) {
  return as(user, async (c) => {
    await c.query("begin");
    try {
      const r = await c.query(q, p);
      return r.rowCount;
    } catch (e) {
      if (isRlsError(e) || e.code === "42501") return "denied";
      throw e;
    } finally {
      await c.query("rollback");
    }
  });
}
const blocked = (r) => r === "denied" || r === 0;

async function join(user, company, role, trade = null) {
  const inv = await as(OWNER, (c) => one(c, "select * from public.create_party_invite($1,$2,$3,$4,null)", [fx.job, EMAIL[user], role, trade]));
  const org = await as(user, async (c) => {
    const o = (await one(c, "select public.create_organisation($1,'subcontractor') as id", [company])).id;
    await c.query("select public.accept_party_invite($1,$2)", [inv.token, o]);
    return o;
  });
  fx.party[user] = (await sql("select id from public.project_parties where project_id=$1 and org_id=$2", [fx.job, org])).rows[0].id;
}
async function colleague(user, snagging) {
  const code = await as(OWNER, (c) => one(c, `select public.${snagging ? "test_regenerate_snagging_invite_code" : "test_regenerate_invite_code"}($1) as c`, [fx.job]));
  await as(user, (c) => c.query("select public.test_join_project_by_invite($1)", [code.c]));
}

// The writes a non-editor must never be able to make (all on JOB).
function writes() {
  return [
    ["insert weekly_reports", "insert into public.weekly_reports (project_id, week_starting, week_ending) values ($1,'2026-11-02','2026-11-08')", [fx.job]],
    ["update weekly_reports", "update public.weekly_reports set progress_summary='x' where project_id=$1", [fx.job]],
    ["delete weekly_reports", "delete from public.weekly_reports where project_id=$1", [fx.job]],
    ["insert commercial_items", "insert into public.commercial_items (project_id, title, type) values ($1,'x','instruction')", [fx.job]],
    ["update commercial_items", "update public.commercial_items set title='x' where project_id=$1", [fx.job]],
    ["delete commercial_items", "delete from public.commercial_items where project_id=$1", [fx.job]],
    ["insert blocks", "insert into public.blocks (project_id, block_name) values ($1,'Block X')", [fx.job]],
    ["update blocks", "update public.blocks set block_name='x' where project_id=$1", [fx.job]],
    ["delete blocks", "delete from public.blocks where project_id=$1", [fx.job]],
    ["insert quality_gates", "insert into public.quality_gates (project_id, plot_id, gate_key, title) values ($1,$2,'x','x')", [fx.job, fx.plot]],
    ["update quality_gates", "update public.quality_gates set title='x' where project_id=$1", [fx.job]],
    ["delete quality_gates", "delete from public.quality_gates where project_id=$1", [fx.job]],
    ["insert handover_documents", "insert into public.handover_documents (project_id, plot_id, doc_key, title) values ($1,$2,'x','x')", [fx.job, fx.plot]],
    ["update handover_documents", "update public.handover_documents set title='x' where project_id=$1", [fx.job]],
    ["delete handover_documents", "delete from public.handover_documents where project_id=$1", [fx.job]],
    ["insert plots", "insert into public.plots (project_id, plot_number) values ($1,'99')", [fx.job]],
    ["update plots", "update public.plots set plot_number='x' where project_id=$1", [fx.job]],
    ["delete plots", "delete from public.plots where project_id=$1", [fx.job]],
    ["insert snag_lists", "insert into public.snag_lists (project_id, title) values ($1,'x')", [fx.job]],
    ["update snag_lists", "update public.snag_lists set title='x' where project_id=$1", [fx.job]],
    ["delete snag_lists", "delete from public.snag_lists where project_id=$1", [fx.job]],
    ["update projects", "update public.projects set name='hijacked' where id=$1", [fx.job]],
  ];
}

before(async () => {
  await createTestDatabase(DB);
  await setupSchema(DB);
  await sql("insert into auth.users (id, email) select (e).key::uuid, (e).value from jsonb_each_text($1::jsonb) e", [JSON.stringify(EMAIL)]);
  await as(OWNER, async (c) => {
    fx.org = (await one(c, "select public.create_organisation('Owner Co','developer_client') as id")).id;
    fx.job = (await one(c, "insert into public.projects (name, org_id, created_by) values ('Job', $1, $2) returning id", [fx.org, OWNER])).id;
    fx.list = (await one(c, "insert into public.snag_lists (project_id, title) values ($1,'L') returning id", [fx.job])).id;
    fx.plot = (await one(c, "insert into public.plots (project_id, plot_number) values ($1,'1') returning id", [fx.job])).id;
    await c.query("insert into public.blocks (project_id, block_name) values ($1,'Block A')", [fx.job]);
  });
  await colleague(EDITOR, false);
  await colleague(SNAG, true);
  await colleague(LEAVER, false);
  await join(SUBA, "Almo", "subcontractor", "Carpentry");
  await join(SUBB, "Bolt", "subcontractor", "Electrical");
  await join(CL, "Clie", "client");
  await join(PARTYGONE, "Gone", "subcontractor", "Plastering");
  await sql("insert into public.weekly_reports (project_id, week_starting, week_ending) values ($1,'2026-10-05','2026-10-11')", [fx.job]);
  await sql("insert into public.commercial_items (project_id, title, type) values ($1,'VO1','instruction')", [fx.job]);
  fx.snagA = (await sql("insert into public.snag_items (project_id, snag_list_id, description, party_id) values ($1,$2,'A snag',$3) returning id", [fx.job, fx.list, fx.party[SUBA]])).rows[0].id;
  fx.snagB = (await sql("insert into public.snag_items (project_id, snag_list_id, description, party_id) values ($1,$2,'B snag',$3) returning id", [fx.job, fx.list, fx.party[SUBB]])).rows[0].id;
  // Left the company / removed from the job, but a stale project_members
  // row remains — exactly what the org/party checks in is_project_member exist for.
  await sql("delete from public.organisation_members where org_id=$1 and user_id=$2", [fx.org, LEAVER]);
  await sql("delete from public.project_party_members where party_id=$1 and user_id=$2", [fx.party[PARTYGONE], PARTYGONE]);
  assert.equal((await sql("select count(*)::int n from public.project_members where project_id=$1 and user_id = any($2::uuid[])", [fx.job, [LEAVER, PARTYGONE]])).rows[0].n, 2);

  // Inject live's drift on top of the repo schema.
  const a = adminClient(DB); await a.connect();
  try { await runSqlFile(a, DRIFT); } finally { await a.end(); }
});
after(async () => { await dropTestDatabase(DB); await dropTestDatabase(DB_FRESH); });

test("drift reproduced: the holes live had are real before v108", async () => {
  // Snagging-only member and a client company can write editor-only tables.
  for (const u of [SNAG, CL]) {
    assert.equal(await probe(u, "insert into public.weekly_reports (project_id, week_starting, week_ending) values ($1,'2026-11-02','2026-11-08')", [fx.job]), 1, u);
    assert.equal(await probe(u, "update public.projects set name='hijacked' where id=$1", [fx.job]), 1, u);
    assert.equal(await probe(u, "delete from public.commercial_items where project_id=$1", [fx.job]), 1, u);
  }
  // Snag company scoping gone: Almo sees and edits Bolt's snag.
  assert.equal(await as(SUBA, (c) => c.query("select 1 from public.snag_items where id=$1", [fx.snagB]).then((r) => r.rowCount)), 1);
  assert.equal(await probe(SUBA, "update public.snag_items set description='x' where id=$1", [fx.snagB]), 1);
  // Org / party membership ignored.
  for (const u of [LEAVER, PARTYGONE]) assert.equal(await as(u, (c) => one(c, "select public.is_project_member($1) m", [fx.job]).then((r) => r.m)), true, u);
  // Retired invite function works again for any signed-in user.
  const code = await as(OWNER, (c) => one(c, "select public.regenerate_invite_code($1) c", [fx.job]).then((r) => r.c));
  assert.match(code, /^[0-9a-f]{32}$/);
  await sql("update public.projects set invite_code=null where id=$1", [fx.job]);
  // search_path pin lost on the two trigger functions.
  const pc = await sql("select proname, coalesce(proconfig, '{}') c from pg_proc where pronamespace='public'::regnamespace and proname in ('seed_project_defaults','set_snag_item_no')");
  assert.equal(pc.rowCount, 2);
  for (const r of pc.rows) assert.ok(!r.c.includes("search_path=public"), r.proname);
});

test("v108 applies cleanly to the drifted database, twice", async () => {
  const a = adminClient(DB); await a.connect();
  try {
    await runSqlFile(a, MIGRATION);
    await runSqlFile(a, MIGRATION);
    const legacy = await a.query(`select count(*)::int n from pg_policies where schemaname='public' and
      (policyname like 'members % weekly_reports' or policyname like 'members % commercial_items' or policyname like 'members % blocks'
       or policyname like 'members % quality_gates' or policyname like 'members % handover_documents' or policyname like 'members % monthly_reports'
       or policyname in ('members insert plots','members update plots','members delete plots','members insert snag_lists','members update snag_lists',
                         'members delete snag_lists','members update projects','members read project_members','authenticated insert projects'))`);
    assert.equal(legacy.rows[0].n, 0);
    const pc = await a.query("select proname, proconfig from pg_proc where pronamespace='public'::regnamespace and proname in ('seed_project_defaults','set_snag_item_no')");
    assert.equal(pc.rowCount, 2);
    for (const r of pc.rows) assert.ok((r.proconfig || []).includes("search_path=public"), r.proname);
  } finally { await a.end(); }
});

test("after v108: snagging-only member, client company and other-company sub cannot write editor-only tables or edit the project", async () => {
  for (const u of [SNAG, CL, SUBA]) {
    for (const [label, q, p] of writes()) assert.ok(blocked(await probe(u, q, p)), `${u} ${label}`);
  }
  assert.equal((await sql("select name from public.projects where id=$1", [fx.job])).rows[0].name, "Job");
});

test("after v108: commercial_items is editor-only again (the 4 'members ... commercial_items' rules are gone)", async () => {
  for (const u of [SNAG, CL, SUBA]) assert.equal(await as(u, (c) => c.query("select 1 from public.commercial_items where project_id=$1", [fx.job]).then((r) => r.rowCount)), 0, u);
  assert.equal(await as(EDITOR, (c) => c.query("select 1 from public.commercial_items where project_id=$1", [fx.job]).then((r) => r.rowCount)), 1);
});

test("after v108: snag company scoping is enforced again", async () => {
  const seen = (u) => as(u, (c) => c.query("select description d from public.snag_items where project_id=$1 order by 1", [fx.job]).then((r) => r.rows.map((x) => x.d)));
  assert.deepEqual(await seen(SUBA), ["A snag"]);
  assert.deepEqual(await seen(SUBB), ["B snag"]);
  assert.ok(blocked(await probe(SUBA, "update public.snag_items set description='x' where id=$1", [fx.snagB])));
  assert.ok(blocked(await probe(SUBA, "delete from public.snag_items where id=$1", [fx.snagB])));
  assert.equal(await probe(SUBA, "insert into public.snag_items (project_id, snag_list_id, description, party_id) values ($1,$2,'fake',$3)", [fx.job, fx.list, fx.party[SUBB]]), "denied");
  assert.equal(await probe(CL, "insert into public.snag_items (project_id, snag_list_id, description) values ($1,$2,'cl')", [fx.job, fx.list]), "denied");
  assert.equal(await probe(SUBA, "update public.snag_items set description='own' where id=$1", [fx.snagA]), 1);
});

test("after v108: is_project_member is false for a member removed from the company or from their company's team", async () => {
  for (const u of [LEAVER, PARTYGONE]) {
    assert.equal(await as(u, (c) => one(c, "select public.is_project_member($1) m", [fx.job]).then((r) => r.m)), false, u);
    assert.equal(await as(u, (c) => c.query("select 1 from public.weekly_reports where project_id=$1", [fx.job]).then((r) => r.rowCount)), 0, u);
  }
  for (const u of [OWNER, EDITOR, SNAG, SUBA]) assert.equal(await as(u, (c) => one(c, "select public.is_project_member($1) m", [fx.job]).then((r) => r.m)), true, u);
});

test("after v108: get_project_members is editor-only and is_project_owner needs company membership", async () => {
  assert.equal(await as(SNAG, (c) => c.query("select * from public.get_project_members($1)", [fx.job]).then((r) => r.rowCount)), 0);
  assert.ok(await as(EDITOR, (c) => c.query("select * from public.get_project_members($1)", [fx.job]).then((r) => r.rowCount)) > 0);
  assert.equal(await as(OWNER, (c) => one(c, "select public.is_project_owner($1) o", [fx.job]).then((r) => r.o)), true);
});

test("after v108: the retired invite functions are closed to signed-in users (and retired anyway)", async () => {
  for (const f of ["join_project_by_invite('x')", `regenerate_invite_code('${U(99)}')`, `revoke_invite_code('${U(99)}')`]) {
    await assert.rejects(as(OWNER, (c) => c.query(`select public.${f}`)), (e) => e.code === "42501", f);
  }
  const g = await sql(`select bool_or(has_function_privilege(r, f, 'EXECUTE')) any_role from unnest(array['anon','authenticated','public']) r,
    unnest(array['public.join_project_by_invite(text)','public.regenerate_invite_code(uuid)','public.revoke_invite_code(uuid)']) f`);
  assert.equal(g.rows[0].any_role, false);
  const a = adminClient(DB); await a.connect();
  try {
    await a.query("set role postgres");
    await assert.rejects(a.query("select public.join_project_by_invite('x')"), /invite_retired/);
  } finally { await a.end(); }
});

test("after v108: editors keep their normal writes; drawings stay archive-only (no delete)", async () => {
  for (const u of [OWNER, EDITOR]) {
    for (const [label, q, p] of writes()) {
      const r = await probe(u, q, p);
      assert.ok(typeof r === "number" && r >= 1, `${u} ${label} -> ${r}`);
    }
  }
  assert.equal((await sql("select count(*)::int n from pg_policies where schemaname='public' and tablename='drawings' and cmd='DELETE'")).rows[0].n, 0);
});

test("v108 is a no-op on a database that already matches sql/schema.sql (and schema.sql re-runs keep drawings archive-only)", async () => {
  await createTestDatabase(DB_FRESH);
  await setupSchema(DB_FRESH);
  const a = adminClient(DB_FRESH); await a.connect();
  const snap = async () => (await a.query(`select
      (select json_agg(json_build_object('k', schemaname||'.'||tablename||'.'||policyname, 'cmd', cmd, 'r', roles::text, 'p', permissive, 'q', qual, 'w', with_check) order by schemaname, tablename, policyname)
         from pg_policies where schemaname in ('public','storage')) pol,
      (select json_agg(json_build_object('f', p.oid::regprocedure::text, 'src', md5(p.prosrc), 'acl', coalesce(p.proacl::text,'')) order by p.oid::regprocedure::text)
         from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public') fns`)).rows[0];
  try {
    const before = await snap();
    await runSqlFile(a, MIGRATION);
    assert.deepEqual(await snap(), before, "v108 changed nothing on an already-correct database");
    await runSqlFile(a, SCHEMA);
    assert.deepEqual(await snap(), before, "a schema.sql re-run lands on the same state (no 'editors delete drawings')");
  } finally { await a.end(); }
});
