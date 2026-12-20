// v118: adds a "plots" export option to log_project_export() (PR 4 of 5,
// Plot Photos). Every assertion runs as a real non-superuser role
// (authenticated / anon) or as the table owner, against the real schema —
// never a mocked permission check. This file re-confirms every v116 check
// still holds against the v118 function, plus the new plots behaviour.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTestDatabase, dropTestDatabase, setupSchema, applySchemaOnly, adminClient, userClient, anonClient } from "../lib/db.mjs";

const DB = "tracker_test_v118_project_export_plots";
const ROLLBACK = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../sql/rollback/v118_project_export_plots_rollback.sql");

const OWNER = "a1000000-0000-0000-0000-000000000001";       // project owner, org admin of org A
const ORG_ADMIN = "a2000000-0000-0000-0000-000000000002";   // second admin of org A, not a project member
const COLLAB = "a3000000-0000-0000-0000-000000000003";      // collaborator, commercial viewer grant
const SNAGGER = "a4000000-0000-0000-0000-000000000004";     // snagging-only member
const STRANGER = "c1000000-0000-0000-0000-000000000005";    // signed in, no link to org A
const OTHER_ADMIN = "b1000000-0000-0000-0000-000000000006"; // admin of a different org

let fx;

async function asAdmin(fn) {
  const c = adminClient(DB);
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

async function logAs(userId, projectId, options) {
  const c = await userClient(DB, userId);
  try {
    const { rows } = await c.query("select public.log_project_export($1, $2::jsonb) as id", [projectId, options === undefined ? null : JSON.stringify(options)]);
    return rows[0].id;
  } finally {
    await c.end();
  }
}

async function exportRows() {
  return asAdmin(async (c) => (await c.query("select * from public.audit_log where action = 'EXPORT' order by created_at")).rows);
}

before(async () => {
  await createTestDatabase(DB);
  await setupSchema(DB);
  await asAdmin((c) => c.query(
    `insert into auth.users (id, email) values ($1,'owner@example.com'), ($2,'orgadmin@example.com'), ($3,'collab@example.com'), ($4,'snagger@example.com'), ($5,'stranger@example.com'), ($6,'otheradmin@example.com')`,
    [OWNER, ORG_ADMIN, COLLAB, SNAGGER, STRANGER, OTHER_ADMIN]
  ));

  const owner = await userClient(DB, OWNER);
  const org = (await owner.query("select public.create_organisation('Org A', 'main_contractor') as id")).rows[0].id;
  const proj = (await owner.query("insert into public.projects (name, org_id, created_by) values ('Site A', $1, $2) returning id", [org, OWNER])).rows[0].id;
  const invite = (await owner.query("select public.test_regenerate_invite_code($1) as code", [proj])).rows[0].code;
  const snagCode = (await owner.query("select public.test_regenerate_snagging_invite_code($1) as code", [proj])).rows[0].code;
  await owner.end();

  for (const [uid, code] of [[COLLAB, invite], [SNAGGER, snagCode]]) {
    const c = await userClient(DB, uid);
    await c.query("select public.test_join_project_by_invite($1)", [code]);
    await c.end();
  }

  const other = await userClient(DB, OTHER_ADMIN);
  const orgB = (await other.query("select public.create_organisation('Org B', 'main_contractor') as id")).rows[0].id;
  const projB = (await other.query("insert into public.projects (name, org_id, created_by) values ('Site B', $1, $2) returning id", [orgB, OTHER_ADMIN])).rows[0].id;
  await other.end();

  const stranger = await userClient(DB, STRANGER);
  await stranger.query("select public.create_organisation('Org C', 'main_contractor')");
  await stranger.end();

  await asAdmin(async (c) => {
    await c.query("insert into public.organisation_members (org_id, user_id, role) values ($1, $2, 'admin') on conflict (org_id, user_id) do update set role = 'admin'", [org, ORG_ADMIN]);
    await c.query("insert into public.project_module_roles (project_id, user_id, module, role, granted_by) values ($1, $2, 'commercial', 'viewer', $3)", [proj, COLLAB, OWNER]);
  });

  // Two plots on the project in scope, one plot on another org's project
  // (used to confirm cross-project plot ids are rejected).
  const plot1 = (await asAdmin((c) => c.query("insert into public.plots (project_id, plot_number) values ($1, 'Plot 1') returning id", [proj]))).rows[0].id;
  const plot2 = (await asAdmin((c) => c.query("insert into public.plots (project_id, plot_number) values ($1, 'Plot 2') returning id", [proj]))).rows[0].id;
  const otherPlot = (await asAdmin((c) => c.query("insert into public.plots (project_id, plot_number) values ($1, 'Plot 1') returning id", [projB]))).rows[0].id;

  fx = { org, proj, orgB, projB, plot1, plot2, otherPlot };
});

after(async () => {
  await dropTestDatabase(DB);
});

test("constraint: audit_log.action allows INSERT, UPDATE, DELETE and EXPORT", async () => {
  await asAdmin(async (c) => {
    const def = (await c.query("select pg_get_constraintdef(oid) d from pg_constraint where conrelid = 'public.audit_log'::regclass and conname = 'audit_log_action_check'")).rows[0].d;
    for (const a of ["INSERT", "UPDATE", "DELETE", "EXPORT"]) assert.match(def, new RegExp(`'${a}'`));
    await assert.rejects(() => c.query("insert into public.audit_log (action, table_name, record_id) values ('EXPORTX','x',$1)", [fx.proj]), /audit_log_action_check/);
  });
});

test("function: SECURITY DEFINER, empty search_path, executable by authenticated only", async () => {
  await asAdmin(async (c) => {
    const f = (await c.query("select prosecdef, proconfig from pg_proc where oid = 'public.log_project_export(uuid, jsonb)'::regprocedure")).rows[0];
    assert.equal(f.prosecdef, true);
    assert.deepEqual(f.proconfig, ['search_path=""']);
    const acl = (await c.query(`select has_function_privilege('anon', 'public.log_project_export(uuid, jsonb)', 'execute') anon,
                                       has_function_privilege('authenticated', 'public.log_project_export(uuid, jsonb)', 'execute') auth`)).rows[0];
    assert.equal(acl.anon, false);
    assert.equal(acl.auth, true);
  });
});

test("project owner can log an export, and the row has action EXPORT and the right ids", async () => {
  const opts = { photos: true, reports: true, snags: false, documents: true, records: false, commercial: false, include_superseded: false, include_own_diary: false };
  const id = await logAs(OWNER, fx.proj, opts);
  assert.ok(id);
  const row = await asAdmin(async (c) => (await c.query("select * from public.audit_log where id = $1", [id])).rows[0]);
  assert.equal(row.action, "EXPORT");
  assert.equal(row.table_name, "project_export");
  assert.equal(row.record_id, fx.proj);
  assert.equal(row.project_id, fx.proj);
  assert.equal(row.org_id, fx.org);
  assert.equal(row.user_id, OWNER);
  assert.equal(row.old_data, null);
  assert.deepEqual(row.new_data, opts);
});

test("org admin (not a project member) can log an export", async () => {
  const id = await logAs(ORG_ADMIN, fx.proj, { photos: true, part: 1, parts: 2 });
  const row = await asAdmin(async (c) => (await c.query("select user_id, action from public.audit_log where id = $1", [id])).rows[0]);
  assert.equal(row.user_id, ORG_ADMIN);
  assert.equal(row.action, "EXPORT");
});

test("collaborator, snagging member, non-member and another org's admin are refused, and nothing is written", async () => {
  const before = (await exportRows()).length;
  for (const uid of [COLLAB, SNAGGER, STRANGER, OTHER_ADMIN]) {
    await assert.rejects(() => logAs(uid, fx.proj, { photos: true }), /Only a project owner or an organisation admin/);
  }
  assert.equal((await exportRows()).length, before);
});

test("anon cannot execute log_project_export", async () => {
  const c = await anonClient(DB);
  try {
    await assert.rejects(() => c.query("select public.log_project_export($1, '{}'::jsonb)", [fx.proj]), /permission denied for function log_project_export/);
  } finally {
    await c.end();
  }
});

test("authenticated role with no signed-in user is refused", async () => {
  const c = await userClient(DB, null);
  try {
    await assert.rejects(() => c.query("select public.log_project_export($1, '{}'::jsonb)", [fx.proj]), /Not signed in/);
  } finally {
    await c.end();
  }
});

test("unknown project is refused", async () => {
  await assert.rejects(() => logAs(OWNER, "00000000-0000-0000-0000-000000000999", {}), /Project not found/);
});

test("commercial=true: allowed for the owner (commercial contributor by role), refused for an org admin without commercial visibility", async () => {
  const id = await logAs(OWNER, fx.proj, { commercial: true });
  assert.ok(id);
  const admin = await userClient(DB, ORG_ADMIN);
  let visible;
  try { visible = (await admin.query("select public.can_view_commercial($1) v", [fx.proj])).rows[0].v; } finally { await admin.end(); }
  assert.notEqual(visible, true, "fixture: the org admin cannot view commercial data on this project");
  await assert.rejects(() => logAs(ORG_ADMIN, fx.proj, { commercial: true }), /do not have access to this project's commercial data/);
  assert.ok(await logAs(ORG_ADMIN, fx.proj, { commercial: false }), "without commercial the same admin can still log");
});

test("bad options are refused: non-object, unknown key, wrong types, bad parts, oversized", async () => {
  const before = (await exportRows()).length;
  await assert.rejects(() => logAs(OWNER, fx.proj, undefined), /must be a JSON object/);
  await assert.rejects(() => logAs(OWNER, fx.proj, ["photos"]), /must be a JSON object/);
  await assert.rejects(() => logAs(OWNER, fx.proj, "photos"), /must be a JSON object/);
  await assert.rejects(() => logAs(OWNER, fx.proj, { photos: true, everything: true }), /Unknown export option everything/);
  await assert.rejects(() => logAs(OWNER, fx.proj, { photos: "yes" }), /photos must be true or false/);
  await assert.rejects(() => logAs(OWNER, fx.proj, { include_own_diary: 1 }), /include_own_diary must be true or false/);
  await assert.rejects(() => logAs(OWNER, fx.proj, { commercial: null }), /commercial must be true or false/);
  await assert.rejects(() => logAs(OWNER, fx.proj, { part: 1.5, parts: 2 }), /part must be a whole number/);
  await assert.rejects(() => logAs(OWNER, fx.proj, { part: 0, parts: 2 }), /part must be a whole number/);
  await assert.rejects(() => logAs(OWNER, fx.proj, { part: "1", parts: 2 }), /part must be a whole number/);
  await assert.rejects(() => logAs(OWNER, fx.proj, { part: 1 }), /part and parts must be given together/);
  await assert.rejects(() => logAs(OWNER, fx.proj, { part: 3, parts: 2 }), /part cannot be greater than parts/);
  await assert.rejects(() => logAs(OWNER, fx.proj, { photos: true, pad: "x".repeat(1100) }), /too large/);
  assert.equal((await exportRows()).length, before);
});

test("authenticated still cannot INSERT, UPDATE or DELETE audit_log directly, including an EXPORT row", async () => {
  const c = await userClient(DB, OWNER);
  try {
    await assert.rejects(() => c.query("insert into public.audit_log (action, table_name, record_id) values ('EXPORT','project_export',$1)", [fx.proj]), /permission denied for table audit_log/);
    await assert.rejects(() => c.query("update public.audit_log set new_data = '{}'::jsonb where action = 'EXPORT'"), /permission denied for table audit_log/);
    await assert.rejects(() => c.query("delete from public.audit_log where action = 'EXPORT'"), /permission denied for table audit_log/);
  } finally {
    await c.end();
  }
});

test("append-only guard still blocks edits and deletes of an EXPORT row, even for the table owner", async () => {
  const id = await logAs(OWNER, fx.proj, { snags: true });
  await asAdmin(async (c) => {
    await assert.rejects(() => c.query("update public.audit_log set new_data = '{\"snags\":false}'::jsonb where id = $1", [id]), /append-only/);
    await assert.rejects(() => c.query("update public.audit_log set action = 'INSERT' where id = $1", [id]), /append-only/);
    await assert.rejects(() => c.query("delete from public.audit_log where id = $1", [id]), /append-only/);
    await assert.rejects(() => c.query("truncate public.audit_log"), /append-only|foreign key/);
    const triggers = (await c.query("select tgname from pg_trigger where tgrelid = 'public.audit_log'::regclass and not tgisinternal order by tgname")).rows.map((r) => r.tgname);
    assert.deepEqual(triggers, ["trg_guard_audit_log_append_only", "trg_guard_audit_log_no_truncate"]);
  });
});

test("owner can read the EXPORT row through the existing audit read policy", async () => {
  const c = await userClient(DB, OWNER);
  try {
    const n = (await c.query("select count(*)::int n from public.audit_log where action = 'EXPORT' and project_id = $1", [fx.proj])).rows[0].n;
    assert.ok(n >= 1);
  } finally {
    await c.end();
  }
});

// --- v118: plots option ---------------------------------------------

test("plots: \"all\" is accepted and stored verbatim", async () => {
  const id = await logAs(OWNER, fx.proj, { photos: true, plots: "all" });
  const row = await asAdmin(async (c) => (await c.query("select new_data from public.audit_log where id = $1", [id])).rows[0]);
  assert.equal(row.new_data.plots, "all");
});

test("plots: an array of this project's own plot ids is accepted", async () => {
  const id = await logAs(OWNER, fx.proj, { photos: true, plots: [fx.plot1] });
  const row = await asAdmin(async (c) => (await c.query("select new_data from public.audit_log where id = $1", [id])).rows[0]);
  assert.deepEqual(row.new_data.plots, [fx.plot1]);

  const id2 = await logAs(OWNER, fx.proj, { photos: true, plots: [fx.plot1, fx.plot2] });
  assert.ok(id2);
});

test("plots: rejects more than 500 entries", async () => {
  const many = Array.from({ length: 501 }, () => fx.plot1);
  await assert.rejects(() => logAs(OWNER, fx.proj, { plots: many }), /cannot list more than 500 plots/);
});

test("plots: rejects an empty array", async () => {
  await assert.rejects(() => logAs(OWNER, fx.proj, { plots: [] }), /cannot be an empty array/);
});

test("plots: rejects non-UUID / non-string array elements", async () => {
  await assert.rejects(() => logAs(OWNER, fx.proj, { plots: ["not-a-uuid"] }), /must contain only plot id strings/);
  await assert.rejects(() => logAs(OWNER, fx.proj, { plots: [123] }), /must contain only plot id strings/);
  await assert.rejects(() => logAs(OWNER, fx.proj, { plots: [true] }), /must contain only plot id strings/);
  await assert.rejects(() => logAs(OWNER, fx.proj, { plots: [null] }), /must contain only plot id strings/);
});

test("plots: rejects a string value other than \"all\"", async () => {
  await assert.rejects(() => logAs(OWNER, fx.proj, { plots: "some" }), /must be "all" or an array of plot ids/);
});

test("plots: rejects a plot id that is not an object/number", async () => {
  await assert.rejects(() => logAs(OWNER, fx.proj, { plots: { not: "valid" } }), /must be "all" or an array of plot ids/);
  await assert.rejects(() => logAs(OWNER, fx.proj, { plots: 42 }), /must be "all" or an array of plot ids/);
});

test("plots: rejects a plot id that belongs to another project", async () => {
  await assert.rejects(() => logAs(OWNER, fx.proj, { plots: [fx.otherPlot] }), /must only reference plots of this project/);
  // Mixing one valid id with one foreign id is still rejected.
  await assert.rejects(() => logAs(OWNER, fx.proj, { plots: [fx.plot1, fx.otherPlot] }), /must only reference plots of this project/);
});

test("plots: a well-formed uuid that matches no plot at all is also rejected", async () => {
  await assert.rejects(() => logAs(OWNER, fx.proj, { plots: ["00000000-0000-0000-0000-000000000999"] }), /must only reference plots of this project/);
});

test("plots: a large plots array can exceed the 1000-byte cap used for other options, up to 25000 bytes", async () => {
  // 500 real plot uuids (reusing the two fixture plots) comfortably exceeds
  // 1000 bytes but must still be accepted up to the higher 25000-byte cap.
  const many = Array.from({ length: 500 }, (_, i) => (i % 2 === 0 ? fx.plot1 : fx.plot2));
  assert.ok(many.join("").length + 100 > 1000);
  const id = await logAs(OWNER, fx.proj, { plots: many });
  assert.ok(id);
});

test("plots: a non-plots payload is still capped at 1000 bytes even though plots allows more", async () => {
  await assert.rejects(() => logAs(OWNER, fx.proj, { photos: true, pad: "x".repeat(1100) }), /too large/);
});

test("re-running schema.sql twice keeps one function, one constraint and the same grants", async () => {
  await applySchemaOnly(DB);
  await applySchemaOnly(DB);
  await asAdmin(async (c) => {
    assert.equal((await c.query("select count(*)::int n from pg_proc where proname = 'log_project_export'")).rows[0].n, 1);
    assert.equal((await c.query("select count(*)::int n from pg_constraint where conrelid = 'public.audit_log'::regclass and conname = 'audit_log_action_check'")).rows[0].n, 1);
    assert.equal((await c.query("select has_function_privilege('anon', 'public.log_project_export(uuid, jsonb)', 'execute') a")).rows[0].a, false);
  });
  assert.ok(await logAs(OWNER, fx.proj, { records: true, plots: "all" }));
});

test("rollback restores the v116 function (no plots support), without touching the action check or existing EXPORT rows; re-applying schema restores v118", async () => {
  const exportsBefore = (await exportRows()).length;
  assert.ok(exportsBefore > 0);
  const sql = fs.readFileSync(ROLLBACK, "utf8");
  await asAdmin(async (c) => {
    await c.query(sql);
    await c.query(sql);
    const def = (await c.query("select pg_get_constraintdef(oid) d from pg_constraint where conrelid = 'public.audit_log'::regclass and conname = 'audit_log_action_check'")).rows[0].d;
    assert.match(def, /EXPORT/, "v118 rollback makes no table changes, so the EXPORT action stays allowed");
  });
  assert.equal((await exportRows()).length, exportsBefore, "rollback keeps existing EXPORT rows");
  await assert.rejects(() => logAs(OWNER, fx.proj, { plots: "all" }), /Unknown export option plots/);
  assert.ok(await logAs(OWNER, fx.proj, { photos: true }), "the restored v116 function still works for non-plots options");

  await applySchemaOnly(DB);
  assert.ok(await logAs(OWNER, fx.proj, { plots: "all" }), "re-applying schema.sql restores v118's plots support");
});
