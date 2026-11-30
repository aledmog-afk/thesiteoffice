// v107: get_unattached_diary_entries() and real Supabase's
// auth.users.email type.
//
// mock_setup.sql declares auth.users.email as text, but real Supabase
// declares it varchar(255) — the mismatch that made RETURN QUERY fail
// live with 42804 while every other test passed. This file switches
// the column to varchar(255) BEFORE applying the schema, so the
// function runs against the real column type, and calls it as a real
// non-superuser `authenticated` member.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTestDatabase, dropTestDatabase, runSqlFile, adminClient, userClient, anonClient } from "../lib/db.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SETUP = path.join(__dirname, "../lib/mock_setup.sql");
const SCHEMA = path.join(__dirname, "../../sql/schema.sql");
const MIGRATION = path.join(__dirname, "../../sql/migrations/v107_diary_picker_author_email_text.sql");

const DB = "tracker_test_v107_diary_picker";
const U = (n) => `a1070000-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
const OWNER = U(1), STRANGER = U(2);
const EMAIL = { [OWNER]: "owner107@x.test", [STRANGER]: "stranger107@x.test" };
const fx = {};

async function as(user, fn) {
  const c = await userClient(DB, user);
  try { return await fn(c); } finally { await c.end(); }
}
async function admin(fn) {
  const a = adminClient(DB); await a.connect();
  try { return await fn(a); } finally { await a.end(); }
}
const one = (c, q, p) => c.query(q, p).then((r) => r.rows[0]);
const pick = (c) => c.query("select * from public.get_unattached_diary_entries($1, current_date - 7, current_date + 7)", [fx.projectId]);

// The v85 definition, exactly as sql/schema.sql first creates it (the
// one still live before this migration).
function v85Definition() {
  const sql = fs.readFileSync(SCHEMA, "utf8");
  const start = sql.indexOf("create or replace function public.get_unattached_diary_entries(");
  const end = sql.indexOf("$$;", start) + 3;
  const def = sql.slice(start, end);
  assert.match(def, /select d\.id, d\.entry_date, u\.email, d\.body/);
  return def;
}

before(async () => {
  await createTestDatabase(DB);
  await admin(async (a) => {
    await runSqlFile(a, MOCK_SETUP);
    await a.query("alter table auth.users alter column email type varchar(255)");
    await runSqlFile(a, SCHEMA);
    await a.query(`insert into auth.users (id, email) select (e).key::uuid, (e).value from jsonb_each_text($1::jsonb) e`, [JSON.stringify(EMAIL)]);
  });
  await as(OWNER, async (c) => {
    const org = await one(c, "select public.create_organisation($1, 'developer_client') as id", ["Owner Co 107"]);
    fx.projectId = (await one(c, "insert into public.projects (name, org_id, created_by) values ('Job 107', $1, $2) returning id", [org.id, OWNER])).id;
    fx.diaryId = (await one(c, "insert into public.personal_diary_entries (project_id, entry_date, body) values ($1, current_date, 'Roof trusses delivered.') returning id", [fx.projectId])).id;
  });
});

after(async () => { await dropTestDatabase(DB); });

test("v107: auth.users.email really is varchar(255) here, as on live Supabase", async () => {
  const { rows } = await admin((a) => a.query("select format_type(atttypid, atttypmod) t from pg_attribute where attrelid = 'auth.users'::regclass and attname = 'email'"));
  assert.equal(rows[0].t, "character varying(255)");
});

test("v107: the v85 definition fails with 42804 against varchar(255) — the live weekly report error", async () => {
  await admin((a) => a.query(v85Definition()));
  try {
    await as(OWNER, async (c) => {
      await assert.rejects(pick(c), (e) => e.code === "42804");
    });
  } finally {
    await admin((a) => runSqlFile(a, MIGRATION));
  }
});

test("v107: a contractor-side member calls the fixed function as authenticated and gets the diary entry with its author's email", async () => {
  await as(OWNER, async (c) => {
    const { rows } = await pick(c);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].diary_entry_id, fx.diaryId);
    assert.equal(rows[0].author_email, EMAIL[OWNER]);
    assert.equal(rows[0].body, "Roof trusses delivered.");
  });
});

test("v107: re-running the migration keeps it working, and the access rules are unchanged", async () => {
  await admin((a) => runSqlFile(a, MIGRATION));
  await as(OWNER, async (c) => {
    const { rows } = await pick(c);
    assert.equal(rows.length, 1);
  });
  await as(STRANGER, async (c) => {
    await assert.rejects(pick(c), /Only a contractor-side project editor/);
  });
  const anon = await anonClient(DB);
  try {
    await assert.rejects(pick(anon), /permission denied/);
  } finally {
    await anon.end();
  }
  const { rows } = await admin((a) => a.query(`
    select p.prosecdef, p.proconfig, p.provolatile,
           has_function_privilege('authenticated', p.oid, 'execute') auth_exec,
           has_function_privilege('anon', p.oid, 'execute') anon_exec
    from pg_proc p where p.oid = 'public.get_unattached_diary_entries(uuid,date,date)'::regprocedure`));
  assert.equal(rows[0].prosecdef, true);
  assert.deepEqual(rows[0].proconfig, ["search_path=public"]);
  assert.equal(rows[0].provolatile, "s");
  assert.equal(rows[0].auth_exec, true);
  assert.equal(rows[0].anon_exec, false);
});
