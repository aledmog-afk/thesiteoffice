// plot_photos (v117, PR 1 of 5) — real database, real non-superuser
// `authenticated` role, the actual RLS/trigger boundary (see
// org_isolation.test.mjs's header comment for why this matters).
//
// A deliberate hybrid of two existing patterns: member-level SELECT
// (matching snag_photos — snagging-only members can view) but
// editor-only INSERT/DELETE (matching inspection_finding_photos — no
// existing table combines these two tiers until now, per Aled's
// explicit decision). plot_id is nullable ("General", unlinked) and,
// when present, is cross-checked server-side against the photo's own
// project_id — copying inspection_finding_photos_before_write()'s v111
// pattern. A plot with plot_photos can never be deleted (FK ON DELETE
// RESTRICT — the first such FK in this schema). Unlike snag_photos,
// writes here ARE audited (write_audit_log + can_read_audit_row at
// member level, matching the table's own SELECT policy).
//
// This file also covers the sibling v117 change to
// weekly_reports_before_write(): an optional "plot_id" key on a weekly
// report photo entry is validated against the report's own project_id,
// without touching plot_area, monthly_reports, or the issued-report
// content lock.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTestDatabase, dropTestDatabase, setupSchema, applySchemaOnly, adminClient, userClient, anonClient, isRlsError } from "../lib/db.mjs";

const DB = "tracker_test_plot_photos";
const ROLLBACK = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../sql/rollback/v117_plot_photos_rollback.sql");

const OWNER_A = "a1000000-0000-0000-0000-000000000001";  // project owner/editor
const COLLAB_A = "a2000000-0000-0000-0000-000000000002"; // full-access collaborator, also an editor
const SNAG_A = "a3000000-0000-0000-0000-000000000003";   // snagging-only member
const OWNER_B = "b1000000-0000-0000-0000-000000000001";  // different org entirely
const STRANGER = "c1000000-0000-0000-0000-000000000001"; // signed in, no link to org A

let fx;

async function asAdmin(fn) {
  const c = adminClient(DB);
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

before(async () => {
  await createTestDatabase(DB);
  await setupSchema(DB);

  await asAdmin((c) => c.query(
    `insert into auth.users (id, email) values ($1,'ownera@example.com'), ($2,'collaba@example.com'), ($3,'snaga@example.com'), ($4,'ownerb@example.com'), ($5,'stranger@example.com')`,
    [OWNER_A, COLLAB_A, SNAG_A, OWNER_B, STRANGER]
  ));

  const ownerA = await userClient(DB, OWNER_A);
  const orgA = (await ownerA.query("select public.create_organisation('Test Org', 'main_contractor') as id")).rows[0].id;
  const projA1 = (await ownerA.query("insert into public.projects (name, org_id, created_by) values ('A1', $1, $2) returning id", [orgA, OWNER_A])).rows[0].id;
  const projA2 = (await ownerA.query("insert into public.projects (name, org_id, created_by) values ('A2', $1, $2) returning id", [orgA, OWNER_A])).rows[0].id;
  const plotA1 = (await ownerA.query("insert into public.plots (project_id, plot_number) values ($1,'Plot 1') returning id", [projA1])).rows[0].id;
  const plotA2 = (await ownerA.query("insert into public.plots (project_id, plot_number) values ($1,'Plot 1') returning id", [projA2])).rows[0].id;
  const inviteCode = (await ownerA.query("select public.test_regenerate_invite_code($1) as code", [projA1])).rows[0].code;
  const snagCode = (await ownerA.query("select public.test_regenerate_snagging_invite_code($1) as code", [projA1])).rows[0].code;
  await ownerA.end();

  const collabA = await userClient(DB, COLLAB_A);
  await collabA.query("select public.test_join_project_by_invite($1)", [inviteCode]);
  await collabA.end();

  const snagA = await userClient(DB, SNAG_A);
  await snagA.query("select public.test_join_project_by_invite($1)", [snagCode]);
  await snagA.end();

  const ownerB = await userClient(DB, OWNER_B);
  const orgB = (await ownerB.query("select public.create_organisation('Test Org', 'main_contractor') as id")).rows[0].id;
  const projB = (await ownerB.query("insert into public.projects (name, org_id, created_by) values ('B', $1, $2) returning id", [orgB, OWNER_B])).rows[0].id;
  const plotB = (await ownerB.query("insert into public.plots (project_id, plot_number) values ($1,'Plot 1') returning id", [projB])).rows[0].id;
  await ownerB.end();

  fx = { orgA, projA1, projA2, plotA1, plotA2, orgB, projB, plotB };
});

after(async () => {
  await dropTestDatabase(DB);
});

async function addPhoto(client, projectId, plotId, extra = {}) {
  const fields = { project_id: projectId, plot_id: plotId, path: "projects/x/plot-photos/y/z.jpg", ...extra };
  const cols = Object.keys(fields);
  const params = cols.map((c) => fields[c]);
  const placeholders = cols.map((_, i) => `$${i + 1}`).join(",");
  return client.query(`insert into public.plot_photos (${cols.join(",")}) values (${placeholders}) returning *`, params);
}

// A dedicated fresh plot per test that cares about exact FK/delete
// behaviour, so earlier tests' photos never interfere.
async function createPlot(client, projectId, plotNumber = "Fresh") {
  return (await client.query(
    "insert into public.plots (project_id, plot_number) values ($1,$2) returning id",
    [projectId, plotNumber]
  )).rows[0].id;
}

// ─── Shape / server-side authority ───────────────────────────────────

test("stage: only 'build' and 'handover' are accepted, null is fine", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    await assert.rejects(
      addPhoto(ownerA, fx.projA1, fx.plotA1, { stage: "not_a_real_stage" }),
      /plot_photos_stage_check|violates check constraint/
    );
    const r = await addPhoto(ownerA, fx.projA1, fx.plotA1, { stage: null });
    assert.equal(r.rows[0].stage, null);
  } finally {
    await ownerA.end();
  }
});

test("plot_id: nullable — a photo can be unlinked ('General')", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await addPhoto(ownerA, fx.projA1, null);
    assert.equal(r.rows[0].plot_id, null);
  } finally {
    await ownerA.end();
  }
});

test("plot_id: must reference an existing plot when present", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    await assert.rejects(
      addPhoto(ownerA, fx.projA1, "99999999-9999-9999-9999-999999999999"),
      /must reference an existing plot/
    );
  } finally {
    await ownerA.end();
  }
});

test("plot_id: must belong to the same project as the photo, even within the same org", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    await assert.rejects(
      addPhoto(ownerA, fx.projA1, fx.plotA2),
      /must belong to the same project/
    );
  } finally {
    await ownerA.end();
  }
});

test("uploaded_by: server-forced to the real authenticated actor, not client-trusted", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await addPhoto(ownerA, fx.projA1, fx.plotA1, { uploaded_by: OWNER_B });
    assert.equal(r.rows[0].uploaded_by, OWNER_A, "uploaded_by must be the real authenticated actor, regardless of what the client sends");
  } finally {
    await ownerA.end();
  }
});

// ─── RLS: member-select, editor-write hybrid ─────────────────────────

test("RLS: the owner (an editor) can insert and delete photos", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await addPhoto(ownerA, fx.projA1, fx.plotA1);
    const del = await ownerA.query("delete from public.plot_photos where id = $1", [r.rows[0].id]);
    assert.equal(del.rowCount, 1);
  } finally {
    await ownerA.end();
  }
});

test("RLS: a full-access collaborator (also an editor) can insert and delete photos", async () => {
  const collabA = await userClient(DB, COLLAB_A);
  try {
    const r = await addPhoto(collabA, fx.projA1, fx.plotA1);
    const del = await collabA.query("delete from public.plot_photos where id = $1", [r.rows[0].id]);
    assert.equal(del.rowCount, 1);
  } finally {
    await collabA.end();
  }
});

test("RLS: a snagging-only member can read photos but cannot insert or delete them", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  const snagA = await userClient(DB, SNAG_A);
  try {
    const r = await addPhoto(ownerA, fx.projA1, fx.plotA1);
    const read = await snagA.query("select 1 from public.plot_photos where id = $1", [r.rows[0].id]);
    assert.equal(read.rows.length, 1, "snagging members must be able to view plot photos, matching snag_photos' own openness");

    await assert.rejects(addPhoto(snagA, fx.projA1, fx.plotA1), isRlsError, "snagging members must not be able to upload plot photos — editors only");

    const del = await snagA.query("delete from public.plot_photos where id = $1", [r.rows[0].id]);
    assert.equal(del.rowCount, 0, "a delete from a non-editor must affect zero rows, not succeed");
  } finally {
    await ownerA.end();
    await snagA.end();
  }
});

test("RLS: no update policy — a photo is replaced by delete + re-add, not edited in place", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await addPhoto(ownerA, fx.projA1, fx.plotA1);
    const updated = await ownerA.query("update public.plot_photos set caption = 'changed' where id = $1", [r.rows[0].id]);
    assert.equal(updated.rowCount, 0, "RLS must silently affect zero rows for an update, not error and not succeed");
  } finally {
    await ownerA.end();
  }
});

// ─── Cross-project / cross-org isolation ─────────────────────────────

test("non-member: a signed-in stranger with no link to the org cannot read, insert, or delete Org A's plot photos", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  const stranger = await userClient(DB, STRANGER);
  try {
    const r = await addPhoto(ownerA, fx.projA1, fx.plotA1);
    const photoId = r.rows[0].id;

    const read = await stranger.query("select 1 from public.plot_photos where id = $1", [photoId]);
    assert.equal(read.rows.length, 0, "RLS must return zero rows, not an error, for an inaccessible photo");

    await assert.rejects(addPhoto(stranger, fx.projA1, fx.plotA1), isRlsError);

    const del = await stranger.query("delete from public.plot_photos where id = $1", [photoId]);
    assert.equal(del.rowCount, 0, "a delete on an inaccessible row must affect zero rows, not silently succeed");
  } finally {
    await ownerA.end();
    await stranger.end();
  }
});

test("anon: the anon role gets nothing — no read, no insert (every plot_photos policy is scoped to authenticated, so anon has no applicable policy at all)", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  const anon = await anonClient(DB);
  try {
    const r = await addPhoto(ownerA, fx.projA1, fx.plotA1);
    const read = await anon.query("select 1 from public.plot_photos where id = $1", [r.rows[0].id]);
    assert.equal(read.rows.length, 0, "no SELECT policy applies to anon, so RLS denies by default");
    await assert.rejects(addPhoto(anon, fx.projA1, fx.plotA1), isRlsError);
  } finally {
    await ownerA.end();
    await anon.end();
  }
});

test("cross-org: a member of Org A cannot attach a photo to a real plot belonging to Org B, even knowing its id", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    await assert.rejects(addPhoto(ownerA, fx.projB, fx.plotB), isRlsError);
  } finally {
    await ownerA.end();
  }
});

// ─── FK ON DELETE RESTRICT ────────────────────────────────────────────

test("deleting a plot with plot_photos is refused — neither cascade nor SET NULL", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const plotId = await createPlot(ownerA, fx.projA1);
    await addPhoto(ownerA, fx.projA1, plotId);
    await assert.rejects(
      ownerA.query("delete from public.plots where id = $1", [plotId]),
      /violates foreign key constraint/
    );
    const { rows } = await ownerA.query("select 1 from public.plots where id = $1", [plotId]);
    assert.equal(rows.length, 1, "the plot must survive the refused delete");
  } finally {
    await ownerA.end();
  }
});

test("deleting a plot with no plot_photos still works", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const plotId = await createPlot(ownerA, fx.projA1);
    const del = await ownerA.query("delete from public.plots where id = $1", [plotId]);
    assert.equal(del.rowCount, 1);
  } finally {
    await ownerA.end();
  }
});

// ─── Audit: unlike snag_photos, plot_photos writes ARE captured ──────

test("audit: insert and delete are captured, readable at member level (matching the table's own SELECT policy)", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  const snagA = await userClient(DB, SNAG_A);
  const stranger = await userClient(DB, STRANGER);
  try {
    const r = await addPhoto(ownerA, fx.projA1, fx.plotA1);
    const photoId = r.rows[0].id;
    await ownerA.query("delete from public.plot_photos where id = $1", [photoId]);

    const ownerAudit = await ownerA.query("select action from public.audit_log where table_name = 'plot_photos' and record_id = $1 order by created_at", [photoId]);
    assert.deepEqual(ownerAudit.rows.map((r2) => r2.action), ["INSERT", "DELETE"]);

    const snagAudit = await snagA.query("select 1 from public.audit_log where table_name = 'plot_photos' and record_id = $1", [photoId]);
    assert.ok(snagAudit.rows.length > 0, "a snagging-only member must be able to read plot_photos audit rows — member level, matching the table's own SELECT policy");

    const strangerAudit = await stranger.query("select 1 from public.audit_log where table_name = 'plot_photos' and record_id = $1", [photoId]);
    assert.equal(strangerAudit.rows.length, 0, "a non-member must not see plot_photos audit rows");
  } finally {
    await ownerA.end();
    await snagA.end();
    await stranger.end();
  }
});

// ─── weekly_reports.photos[].plot_id validation ───────────────────────

async function createReport(client, projectId, photos, extra = {}) {
  const fields = { project_id: projectId, week_starting: "2026-09-07", week_ending: "2026-09-11", photos: JSON.stringify(photos), ...extra };
  const cols = Object.keys(fields);
  const params = cols.map((c) => fields[c]);
  const placeholders = cols.map((_, i) => (cols[i] === "photos" ? `$${i + 1}::jsonb` : `$${i + 1}`)).join(",");
  const { rows } = await client.query(
    `insert into public.weekly_reports (${cols.join(",")}) values (${placeholders}) returning *`,
    params
  );
  return rows[0];
}

test("weekly report photos: an optional plot_id on the same project is accepted, plot_area is untouched", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA, fx.projA1, [{ url: "https://example.com/a.jpg", plot_id: fx.plotA1, plot_area: "Plot 1" }]);
    assert.equal(r.photos[0].plot_id, fx.plotA1);
    assert.equal(r.photos[0].plot_area, "Plot 1", "plot_area must stay untouched alongside the new plot_id key");
  } finally {
    await ownerA.end();
  }
});

test("weekly report photos: a plot_id belonging to a different project is refused", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    await assert.rejects(
      createReport(ownerA, fx.projA1, [{ url: "https://example.com/a.jpg", plot_id: fx.plotA2 }]),
      /plot_id.*must belong to the same project/
    );
  } finally {
    await ownerA.end();
  }
});

test("weekly report photos: a plot_id that doesn't exist at all is refused", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    await assert.rejects(
      createReport(ownerA, fx.projA1, [{ url: "https://example.com/a.jpg", plot_id: "99999999-9999-9999-9999-999999999999" }]),
      /must reference an existing plot/
    );
  } finally {
    await ownerA.end();
  }
});

test("weekly report photos: a photo with no plot_id key at all (multi-plot report photo) is unaffected", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA, fx.projA1, [{ url: "https://example.com/a.jpg", plot_area: "Plots 1-4" }]);
    assert.equal(r.photos[0].plot_area, "Plots 1-4");
    assert.equal("plot_id" in r.photos[0], false);
  } finally {
    await ownerA.end();
  }
});

test("weekly report photos: an approved report's content lock still fires on an unrelated field, and plot_id validation does not run on its own", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA, fx.projA1, [{ url: "https://example.com/a.jpg", plot_id: fx.plotA1 }]);
    await ownerA.query("update public.weekly_reports set status = 'reviewed' where id = $1", [r.id]);
    await ownerA.query("update public.weekly_reports set status = 'approved' where id = $1", [r.id]);
    await assert.rejects(
      ownerA.query("update public.weekly_reports set status = 'approved', progress_summary = 'smuggled in' where id = $1", [r.id]),
      /content is locked/
    );
  } finally {
    await ownerA.end();
  }
});

// ─── Migration idempotency + rollback ──────────────────────────────────

test("re-running schema.sql twice keeps the table, trigger, function, and FK constraint singular", async () => {
  await applySchemaOnly(DB);
  await applySchemaOnly(DB);
  await asAdmin(async (c) => {
    assert.equal((await c.query("select count(*)::int n from information_schema.tables where table_schema = 'public' and table_name = 'plot_photos'")).rows[0].n, 1);
    assert.equal((await c.query("select count(*)::int n from pg_proc where proname = 'plot_photos_before_write'")).rows[0].n, 1);
    assert.equal((await c.query("select count(*)::int n from pg_proc where proname = 'validate_weekly_report_photo_plot_ids'")).rows[0].n, 1);
    assert.equal((await c.query("select count(*)::int n from pg_trigger where tgname = 'trg_plot_photos_before_write'")).rows[0].n, 1);
    assert.equal((await c.query("select count(*)::int n from pg_trigger where tgname = 'trg_audit_plot_photos'")).rows[0].n, 1);
    assert.equal((await c.query(
      "select count(*)::int n from pg_constraint where conrelid = 'public.plot_photos'::regclass and confrelid = 'public.plots'::regclass and confdeltype = 'r'"
    )).rows[0].n, 1, "exactly one FK to plots with ON DELETE RESTRICT ('r'), never duplicated");
  });
  const ownerA = await userClient(DB, OWNER_A);
  try {
    assert.ok(await addPhoto(ownerA, fx.projA1, fx.plotA1));
  } finally {
    await ownerA.end();
  }
});

test("rollback drops plot_photos and restores the pre-v117 weekly report behaviour; re-applying schema restores v117", async () => {
  const sql = fs.readFileSync(ROLLBACK, "utf8");
  await asAdmin(async (c) => {
    await c.query(sql);
    await c.query(sql);
    assert.equal((await c.query("select count(*)::int n from information_schema.tables where table_schema = 'public' and table_name = 'plot_photos'")).rows[0].n, 0, "DESTRUCTIVE rollback: the table itself is gone");
    assert.equal((await c.query("select count(*)::int n from pg_proc where proname = 'validate_weekly_report_photo_plot_ids'")).rows[0].n, 0);
  });

  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA, fx.projA1, [{ url: "https://example.com/a.jpg", plot_id: "99999999-9999-9999-9999-999999999999" }]);
    assert.equal(r.photos[0].plot_id, "99999999-9999-9999-9999-999999999999", "after rollback, a bogus plot_id in weekly report photos is no longer validated at all");
  } finally {
    await ownerA.end();
  }

  await applySchemaOnly(DB);

  const ownerA2 = await userClient(DB, OWNER_A);
  try {
    await assert.rejects(
      createReport(ownerA2, fx.projA1, [{ url: "https://example.com/a.jpg", plot_id: "99999999-9999-9999-9999-999999999999" }]),
      /must reference an existing plot/,
      "re-applying schema.sql must restore v117's plot_id validation"
    );
    assert.ok(await addPhoto(ownerA2, fx.projA1, fx.plotA1), "and the plot_photos table itself must be back and writable");
  } finally {
    await ownerA2.end();
  }
});
