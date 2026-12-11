// v115: audit_log is append-only at the privilege layer. Every assertion
// runs as a real non-superuser role (authenticated / anon) or as the
// table owner, against the real schema — never a mocked permission check.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestDatabase, dropTestDatabase, setupSchema, adminClient, userClient, anonClient } from "../lib/db.mjs";

const DB = "tracker_test_v115_audit_log_lockdown";
const OWNER = "a1000000-0000-0000-0000-000000000001";
const LEAVER = "a2000000-0000-0000-0000-000000000002";
const OTHER = "b1000000-0000-0000-0000-000000000001";

let fx;

before(async () => {
  await createTestDatabase(DB);
  await setupSchema(DB);
  const admin = adminClient(DB);
  await admin.connect();
  await admin.query(
    "insert into auth.users (id, email) values ($1,'owner@example.com'), ($2,'leaver@example.com'), ($3,'other@example.com')",
    [OWNER, LEAVER, OTHER]
  );
  await admin.end();

  const owner = await userClient(DB, OWNER);
  const org = (await owner.query("select public.create_organisation('Org', 'main_contractor') as id")).rows[0].id;
  const proj = (await owner.query("insert into public.projects (name, org_id, created_by) values ('Site', $1, $2) returning id", [org, OWNER])).rows[0].id;
  const plot = (await owner.query("insert into public.plots (project_id, plot_number) values ($1,'1') returning id", [proj])).rows[0].id;
  await owner.end();
  fx = { org, proj, plot };
});

after(async () => {
  await dropTestDatabase(DB);
});

async function anyAuditId(c) {
  return (await c.query("select id from public.audit_log where project_id = $1 limit 1", [fx.proj])).rows[0].id;
}

test("table grants: authenticated keeps SELECT only; anon has no privilege at all; the owner is untouched", async () => {
  const admin = adminClient(DB);
  await admin.connect();
  try {
    const { rows } = await admin.query(
      `select grantee, privilege_type from information_schema.role_table_grants
        where table_schema = 'public' and table_name = 'audit_log' and grantee in ('anon','authenticated','PUBLIC')
        order by grantee, privilege_type`
    );
    assert.deepEqual(rows, [{ grantee: "authenticated", privilege_type: "SELECT" }]);
  } finally {
    await admin.end();
  }
});

test("authenticated cannot INSERT, UPDATE, DELETE or TRUNCATE audit_log — refused by privilege, before RLS is even consulted", async () => {
  const c = await userClient(DB, OWNER);
  try {
    const id = await anyAuditId(c);
    await assert.rejects(() => c.query("insert into public.audit_log (action, table_name, record_id) values ('DELETE','projects',$1)", [fx.proj]), /permission denied for table audit_log/);
    await assert.rejects(() => c.query("update public.audit_log set old_data = '{}'::jsonb where id = $1", [id]), /permission denied for table audit_log/);
    await assert.rejects(() => c.query("delete from public.audit_log where id = $1", [id]), /permission denied for table audit_log/);
    await assert.rejects(() => c.query("truncate public.audit_log"), /permission denied for table audit_log/);
  } finally {
    await c.end();
  }
});

test("anon cannot read or write audit_log at all", async () => {
  const c = await anonClient(DB);
  try {
    await assert.rejects(() => c.query("select 1 from public.audit_log limit 1"), /permission denied for table audit_log/);
    await assert.rejects(() => c.query("insert into public.audit_log (action, table_name, record_id) values ('DELETE','projects',$1)", [fx.proj]), /permission denied for table audit_log/);
    await assert.rejects(() => c.query("truncate public.audit_log"), /permission denied for table audit_log/);
  } finally {
    await c.end();
  }
});

test("authenticated can still read audit history the existing policy allows", async () => {
  const c = await userClient(DB, OWNER);
  try {
    const { rows } = await c.query("select count(*)::int n from public.audit_log where project_id = $1", [fx.proj]);
    assert.ok(rows[0].n >= 1);
  } finally {
    await c.end();
  }
});

test("the audit triggers still write: insert, update and delete by an ordinary user each add a row (write_audit_log is SECURITY DEFINER)", async () => {
  const c = await userClient(DB, OWNER);
  try {
    const item = (await c.query("insert into public.snag_items (project_id, description) values ($1,'Chipped sill') returning id", [fx.proj])).rows[0].id;
    await c.query("update public.snag_items set description = 'Chipped sill (2)' where id = $1", [item]);
    await c.query("delete from public.snag_items where id = $1", [item]);
    const { rows } = await c.query("select action, user_id from public.audit_log where table_name = 'snag_items' and record_id = $1 order by created_at, action", [item]);
    assert.deepEqual(rows.map((r) => r.action).sort(), ["DELETE", "INSERT", "UPDATE"]);
    assert.ok(rows.every((r) => r.user_id === OWNER), "the acting user is still recorded server-side");
  } finally {
    await c.end();
  }
});

test("even the table owner cannot edit content, delete rows or truncate: the trigger raises", async () => {
  const admin = adminClient(DB);
  await admin.connect();
  try {
    const id = await anyAuditId(admin);
    const before = (await admin.query("select count(*)::int n from public.audit_log")).rows[0].n;
    await assert.rejects(() => admin.query("update public.audit_log set old_data = '{}'::jsonb where id = $1", [id]), /audit_log is append-only: UPDATE/);
    await assert.rejects(() => admin.query("update public.audit_log set action = 'INSERT' where id = $1", [id]), /append-only/);
    await assert.rejects(() => admin.query("update public.audit_log set created_at = now() - interval '1 year' where id = $1", [id]), /append-only/);
    await assert.rejects(() => admin.query("update public.audit_log set table_name = 'x', project_id = null where id = $1", [id]), /append-only/, "nulling a link does not smuggle a content change through");
    await assert.rejects(() => admin.query("delete from public.audit_log where id = $1", [id]), /audit_log is append-only: DELETE/);
    await assert.rejects(() => admin.query("delete from public.audit_log"), /append-only/);
    await assert.rejects(() => admin.query("truncate public.audit_log"), /audit_log is append-only: TRUNCATE/);
    assert.equal((await admin.query("select count(*)::int n from public.audit_log")).rows[0].n, before, "nothing was lost");
  } finally {
    await admin.end();
  }
});

test("a link column can only be cleared, never re-pointed at something else", async () => {
  const admin = adminClient(DB);
  await admin.connect();
  try {
    const id = await anyAuditId(admin);
    await assert.rejects(() => admin.query("update public.audit_log set user_id = $2 where id = $1", [id, OTHER]), /append-only/);
    await assert.rejects(() => admin.query("update public.audit_log set org_id = gen_random_uuid() where id = $1", [id]), /append-only/);
  } finally {
    await admin.end();
  }
});

test("deleting a project still works for its owner and keeps every audit row, with project_id nulled by the foreign key", async () => {
  const c = await userClient(DB, OWNER);
  let projId, rowsBefore;
  try {
    projId = (await c.query("insert into public.projects (name, org_id, created_by) values ('Doomed', $1, $2) returning id", [fx.org, OWNER])).rows[0].id;
    await c.query("insert into public.plots (project_id, plot_number) values ($1,'9')", [projId]);
    await c.query("update public.projects set status = 'on hold' where id = $1", [projId]);
    rowsBefore = (await c.query("select count(*)::int n from public.audit_log where project_id = $1", [projId])).rows[0].n;
    assert.ok(rowsBefore >= 3);
    const del = await c.query("delete from public.projects where id = $1", [projId]);
    assert.equal(del.rowCount, 1, "the project is really deleted");
  } finally {
    await c.end();
  }
  const admin = adminClient(DB);
  await admin.connect();
  try {
    assert.equal((await admin.query("select count(*)::int n from public.audit_log where project_id = $1", [projId])).rows[0].n, 0, "no audit row still points at the deleted project");
    const kept = await admin.query("select count(*)::int n from public.audit_log where record_id = $1 and table_name = 'projects'", [projId]);
    assert.ok(kept.rows[0].n >= 3, "INSERT, UPDATE and DELETE of the project itself are all still there");
    const content = await admin.query("select old_data->>'status' s from public.audit_log where record_id = $1 and table_name = 'projects' and action = 'DELETE'", [projId]);
    assert.equal(content.rows[0].s, "on hold", "content is intact after the link was cleared");
  } finally {
    await admin.end();
  }
});

test("deleting an auth user nulls user_id on their audit rows and keeps the rows", async () => {
  const admin = adminClient(DB);
  await admin.connect();
  try {
    // Seed a row attributed to LEAVER through the real trigger path.
    await admin.query("select set_config('request.jwt.claim.sub', $1, false)", [LEAVER]);
    const item = (await admin.query("insert into public.snag_items (project_id, description) values ($1,'By leaver') returning id", [fx.proj])).rows[0].id;
    await admin.query("select set_config('request.jwt.claim.sub', '', false)");
    const before = await admin.query("select id from public.audit_log where record_id = $1 and user_id = $2", [item, LEAVER]);
    assert.equal(before.rowCount, 1);
    await admin.query("delete from auth.users where id = $1", [LEAVER]);
    const after = await admin.query("select user_id from public.audit_log where id = $1", [before.rows[0].id]);
    assert.equal(after.rowCount, 1, "row kept");
    assert.equal(after.rows[0].user_id, null);
  } finally {
    await admin.end();
  }
});

test("deleting an organisation nulls org_id on its audit rows and keeps the rows", async () => {
  const admin = adminClient(DB);
  await admin.connect();
  try {
    const orgId = (await admin.query("insert into public.organisations (name) values ('Short-lived') returning id")).rows[0].id;
    const settingsRows = await admin.query("insert into public.audit_log (org_id, action, table_name, record_id) values ($1,'INSERT','org_settings',$1) returning id", [orgId]);
    await admin.query("delete from public.organisations where id = $1", [orgId]);
    const after = await admin.query("select org_id from public.audit_log where id = $1", [settingsRows.rows[0].id]);
    assert.equal(after.rowCount, 1);
    assert.equal(after.rows[0].org_id, null);
  } finally {
    await admin.end();
  }
});

test("re-running schema.sql leaves exactly one of each trigger and the same grants", async () => {
  const admin = adminClient(DB);
  await admin.connect();
  try {
    const { runSqlFile } = await import("../lib/db.mjs");
    const path = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    await runSqlFile(admin, path.join(path.dirname(fileURLToPath(import.meta.url)), "../../sql/schema.sql"));
    const trg = await admin.query("select tgname from pg_trigger where tgrelid = 'public.audit_log'::regclass and not tgisinternal order by 1");
    assert.deepEqual(trg.rows.map((r) => r.tgname), ["trg_guard_audit_log_append_only", "trg_guard_audit_log_no_truncate"]);
    const g = await admin.query("select grantee, privilege_type from information_schema.role_table_grants where table_schema='public' and table_name='audit_log' and grantee in ('anon','authenticated')");
    assert.deepEqual(g.rows, [{ grantee: "authenticated", privilege_type: "SELECT" }]);
  } finally {
    await admin.end();
  }
});
