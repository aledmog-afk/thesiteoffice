// Weekly Reporting (Priority 9) — real database, real non-superuser
// `authenticated` role, the actual RLS/trigger boundary (see
// org_isolation.test.mjs's header comment for why this matters).
//
// weekly_reports itself is NOT new — its rich human-entered content
// (progress, weather, labour, risks, commercial items, photos) already
// existed and is untouched. What's new (v33) is a status lifecycle
// (draft -> reviewed -> approved -> issued, with Revise as the one
// deliberate reopening path) enforced by weekly_reports_before_write(),
// content-locking once approved/issued, and inspection_findings.resolved_at
// (mirroring actions.completed_at). RLS itself is unchanged — editor-only,
// same as it always was.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestDatabase, dropTestDatabase, setupSchema, adminClient, userClient, isRlsError } from "../lib/db.mjs";

const DB = "tracker_test_weekly_reports";

const OWNER_A = "a1000000-0000-0000-0000-000000000001";
const COLLAB_A = "a2000000-0000-0000-0000-000000000002";
const SNAG_A = "a3000000-0000-0000-0000-000000000003";
const OWNER_B = "b1000000-0000-0000-0000-000000000001";
const STRANGER = "c1000000-0000-0000-0000-000000000001";

let fx;

before(async () => {
  await createTestDatabase(DB);
  await setupSchema(DB);

  const admin = adminClient(DB);
  await admin.connect();
  await admin.query(
    `insert into auth.users (id, email) values ($1,'ownera@example.com'), ($2,'collaba@example.com'), ($3,'snaga@example.com'), ($4,'ownerb@example.com'), ($5,'stranger@example.com')`,
    [OWNER_A, COLLAB_A, SNAG_A, OWNER_B, STRANGER]
  );
  await admin.end();

  const ownerA = await userClient(DB, OWNER_A);
  const orgA = (await ownerA.query("select public.create_organisation('Test Org', 'main_contractor') as id")).rows[0].id;
  const projA1 = (await ownerA.query("insert into public.projects (name, org_id, created_by) values ('A1', $1, $2) returning id", [orgA, OWNER_A])).rows[0].id;
  const projA2 = (await ownerA.query("insert into public.projects (name, org_id, created_by) values ('A2', $1, $2) returning id", [orgA, OWNER_A])).rows[0].id;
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
  await ownerB.end();

  fx = { orgA, projA1, projA2, orgB, projB };
});

after(async () => {
  await dropTestDatabase(DB);
});

async function createReport(client, projectId = fx.projA1, extra = {}) {
  const fields = { project_id: projectId, week_starting: "2026-09-07", week_ending: "2026-09-11", ...extra };
  const cols = Object.keys(fields);
  const params = cols.map((c) => fields[c]);
  const placeholders = cols.map((_, i) => `$${i + 1}`).join(",");
  const { rows } = await client.query(
    `insert into public.weekly_reports (${cols.join(",")}) values (${placeholders}) returning *`,
    params
  );
  return rows[0];
}

// ─── Lifecycle ──────────────────────────────────────────────────────

test("lifecycle: a report always starts as draft, even if the client tries to insert a different status", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA, fx.projA1, { status: "issued" });
    assert.equal(r.status, "draft", "status must be forced to draft on insert regardless of what the client sends");
  } finally {
    await ownerA.end();
  }
});

test("lifecycle: draft -> reviewed -> approved -> issued succeeds one step at a time", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA);
    await ownerA.query("update public.weekly_reports set status = 'reviewed' where id = $1", [r.id]);
    await ownerA.query("update public.weekly_reports set status = 'approved' where id = $1", [r.id]);
    const issued = await ownerA.query("update public.weekly_reports set status = 'issued' where id = $1 returning status", [r.id]);
    assert.equal(issued.rows[0].status, "issued");
  } finally {
    await ownerA.end();
  }
});

test("lifecycle: skipping a stage (draft -> approved directly) is rejected", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA);
    await assert.rejects(
      ownerA.query("update public.weekly_reports set status = 'approved' where id = $1", [r.id]),
      /Invalid weekly report status transition/
    );
  } finally {
    await ownerA.end();
  }
});

test("lifecycle: Revise (any locked status back to draft) is always allowed", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA);
    await ownerA.query("update public.weekly_reports set status = 'reviewed' where id = $1", [r.id]);
    await ownerA.query("update public.weekly_reports set status = 'approved' where id = $1", [r.id]);
    const revised = await ownerA.query("update public.weekly_reports set status = 'draft' where id = $1 returning status", [r.id]);
    assert.equal(revised.rows[0].status, "draft");
  } finally {
    await ownerA.end();
  }
});

test("lifecycle: a backward jump that isn't Revise (issued -> reviewed) is rejected", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA);
    await ownerA.query("update public.weekly_reports set status = 'reviewed' where id = $1", [r.id]);
    await ownerA.query("update public.weekly_reports set status = 'approved' where id = $1", [r.id]);
    await ownerA.query("update public.weekly_reports set status = 'issued' where id = $1", [r.id]);
    await assert.rejects(
      ownerA.query("update public.weekly_reports set status = 'reviewed' where id = $1", [r.id]),
      /Invalid weekly report status transition/
    );
  } finally {
    await ownerA.end();
  }
});

// ─── Content locking ────────────────────────────────────────────────

test("locking: content cannot be edited while a report is approved", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA);
    await ownerA.query("update public.weekly_reports set status = 'reviewed' where id = $1", [r.id]);
    await ownerA.query("update public.weekly_reports set status = 'approved' where id = $1", [r.id]);
    await assert.rejects(
      ownerA.query("update public.weekly_reports set programme_comments = 'sneaky edit' where id = $1", [r.id]),
      /its content is locked/
    );
  } finally {
    await ownerA.end();
  }
});

test("locking: content cannot be edited while a report is issued", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA);
    await ownerA.query("update public.weekly_reports set status = 'reviewed' where id = $1", [r.id]);
    await ownerA.query("update public.weekly_reports set status = 'approved' where id = $1", [r.id]);
    await ownerA.query("update public.weekly_reports set status = 'issued' where id = $1", [r.id]);
    await assert.rejects(
      ownerA.query("update public.weekly_reports set other_comments = 'sneaky edit' where id = $1", [r.id]),
      /its content is locked/
    );
  } finally {
    await ownerA.end();
  }
});

// v110: the RLS delete policy refuses deleting an approved/issued report
// (weekly_reports_before_write() only ever covered INSERT/UPDATE). This
// was #107's `todo` test; it's a normal test now.
async function reportAt(client, status, projectId = fx.projA1) {
  const r = await createReport(client, projectId);
  const path = { draft: [], reviewed: ["reviewed"], approved: ["reviewed", "approved"], issued: ["reviewed", "approved", "issued"] }[status];
  for (const s of path) await client.query("update public.weekly_reports set status = $2 where id = $1", [r.id, s]);
  return r;
}
async function stillThere(id) {
  const admin = adminClient(DB);
  await admin.connect();
  try { return (await admin.query("select 1 from public.weekly_reports where id = $1", [id])).rowCount === 1; } finally { await admin.end(); }
}

test("locking (v110): an issued report cannot be deleted", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await reportAt(ownerA, "issued");
    const res = await ownerA.query("delete from public.weekly_reports where id = $1", [r.id]);
    assert.equal(res.rowCount, 0, "deleting an issued report must be refused");
    assert.ok(await stillThere(r.id));
  } finally {
    await ownerA.end();
  }
});

test("locking (v110): an approved report cannot be deleted, by the owner or a collaborator", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  const collabA = await userClient(DB, COLLAB_A);
  try {
    const r = await reportAt(ownerA, "approved");
    assert.equal((await ownerA.query("delete from public.weekly_reports where id = $1", [r.id])).rowCount, 0);
    assert.equal((await collabA.query("delete from public.weekly_reports where id = $1", [r.id])).rowCount, 0);
    assert.ok(await stillThere(r.id));
  } finally {
    await ownerA.end();
    await collabA.end();
  }
});

test("locking (v110): an editor can still delete a draft or reviewed report", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  const collabA = await userClient(DB, COLLAB_A);
  try {
    const d = await reportAt(ownerA, "draft");
    assert.equal((await collabA.query("delete from public.weekly_reports where id = $1", [d.id])).rowCount, 1);
    const rv = await reportAt(ownerA, "reviewed");
    assert.equal((await ownerA.query("delete from public.weekly_reports where id = $1", [rv.id])).rowCount, 1);
  } finally {
    await ownerA.end();
    await collabA.end();
  }
});

test("locking (v110): Revise still works on an issued report, and the reopened draft can then be deleted", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await reportAt(ownerA, "issued");
    const revised = await ownerA.query("update public.weekly_reports set status = 'draft' where id = $1 returning status", [r.id]);
    assert.equal(revised.rows[0].status, "draft");
    assert.equal((await ownerA.query("delete from public.weekly_reports where id = $1", [r.id])).rowCount, 1);
  } finally {
    await ownerA.end();
  }
});

test("locking (v110): non-editors still can't delete any report (snagging-only member, stranger)", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  const snagA = await userClient(DB, SNAG_A);
  const stranger = await userClient(DB, STRANGER);
  try {
    const r = await reportAt(ownerA, "draft");
    assert.equal((await snagA.query("delete from public.weekly_reports where id = $1", [r.id])).rowCount, 0);
    assert.equal((await stranger.query("delete from public.weekly_reports where id = $1", [r.id])).rowCount, 0);
    assert.ok(await stillThere(r.id));
  } finally {
    await ownerA.end();
    await snagA.end();
    await stranger.end();
  }
});

test("locking (v110): exactly one permissive DELETE policy on weekly_reports, carrying the status check", async () => {
  const admin = adminClient(DB);
  await admin.connect();
  try {
    const { rows } = await admin.query("select policyname, permissive, qual from pg_policies where schemaname = 'public' and tablename = 'weekly_reports' and cmd = 'DELETE'");
    assert.equal(rows.length, 1, `expected one delete policy, got ${rows.map((r) => r.policyname).join(", ")}`);
    assert.equal(rows[0].policyname, "editors delete weekly_reports");
    assert.match(rows[0].qual, /is_project_editor\(project_id\)/);
    assert.match(rows[0].qual, /approved/);
    assert.match(rows[0].qual, /issued/);
  } finally {
    await admin.end();
  }
});

test("locking (v110): deleting a whole project still cascades to its issued reports (RLS doesn't apply to FK cascades)", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const projId = (await ownerA.query("insert into public.projects (name, org_id, created_by) values ('Cascade', $1, $2) returning id", [fx.orgA, OWNER_A])).rows[0].id;
    const issued = await reportAt(ownerA, "issued", projId);
    const approved = await reportAt(ownerA, "approved", projId);
    const del = await ownerA.query("delete from public.projects where id = $1", [projId]);
    assert.equal(del.rowCount, 1, "the owner can delete the project");
    assert.equal(await stillThere(issued.id), false, "the issued report goes with the project");
    assert.equal(await stillThere(approved.id), false, "the approved report goes with the project");
  } finally {
    await ownerA.end();
  }
});

test("locking: attempting to approve WHILE also sneaking in a content edit in the same statement is rejected", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA);
    await ownerA.query("update public.weekly_reports set status = 'reviewed' where id = $1", [r.id]);
    await assert.rejects(
      ownerA.query("update public.weekly_reports set status = 'approved', programme_comments = 'smuggled in' where id = $1", [r.id]),
      /its content is locked/,
      "the transition into a locked status must itself be a pure status change, not a vehicle for a bundled edit"
    );
  } finally {
    await ownerA.end();
  }
});

test("locking: content is freely editable again after Revise", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA);
    await ownerA.query("update public.weekly_reports set status = 'reviewed' where id = $1", [r.id]);
    await ownerA.query("update public.weekly_reports set status = 'approved' where id = $1", [r.id]);
    await ownerA.query("update public.weekly_reports set status = 'draft' where id = $1", [r.id]);
    const edited = await ownerA.query("update public.weekly_reports set programme_comments = 'now editable again' where id = $1 returning programme_comments", [r.id]);
    assert.equal(edited.rows[0].programme_comments, "now editable again");
  } finally {
    await ownerA.end();
  }
});

test("locking: system_position itself cannot change while locked, even though it's just another content field", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA, fx.projA1, { system_position: { exceptions: { status: { level: "on_track" } } } });
    await ownerA.query("update public.weekly_reports set status = 'reviewed' where id = $1", [r.id]);
    await ownerA.query("update public.weekly_reports set status = 'approved' where id = $1", [r.id]);
    await assert.rejects(
      ownerA.query("update public.weekly_reports set system_position = $2 where id = $1", [r.id, JSON.stringify({ exceptions: { status: { level: "attention" } } })]),
      /its content is locked/
    );
  } finally {
    await ownerA.end();
  }
});

test("locking: updated_at itself is exempt from the locked-content check (every write legitimately touches it)", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA);
    await ownerA.query("update public.weekly_reports set status = 'reviewed' where id = $1", [r.id]);
    const approved = await ownerA.query("update public.weekly_reports set status = 'approved' where id = $1 returning updated_at", [r.id]);
    assert.ok(approved.rows[0].updated_at, "a pure status transition into a locked state must still succeed and touch updated_at");
  } finally {
    await ownerA.end();
  }
});

// ─── Access control (unchanged RLS) ─────────────────────────────────

test("access: a snagging-only member cannot read, create, or transition weekly reports (unchanged editor-only RLS)", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  const snagA = await userClient(DB, SNAG_A);
  try {
    const r = await createReport(ownerA);

    const read = await snagA.query("select 1 from public.weekly_reports where id = $1", [r.id]);
    assert.equal(read.rows.length, 0, "snagging-only must not be able to read a weekly report");

    await assert.rejects(createReport(snagA), isRlsError, "snagging-only must not be able to create a weekly report");

    const update = await snagA.query("update public.weekly_reports set status = 'reviewed' where id = $1", [r.id]);
    assert.equal(update.rowCount, 0, "an inaccessible row must be affected by zero rows, not silently succeed");
  } finally {
    await ownerA.end();
    await snagA.end();
  }
});

test("access: a collaborator (editor) CAN create and transition reports, same as the owner", async () => {
  const collabA = await userClient(DB, COLLAB_A);
  try {
    const r = await createReport(collabA);
    const reviewed = await collabA.query("update public.weekly_reports set status = 'reviewed' where id = $1 returning status", [r.id]);
    assert.equal(reviewed.rows[0].status, "reviewed");
  } finally {
    await collabA.end();
  }
});

test("cross-org: a stranger cannot read, create, or transition Org A's weekly reports", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  const stranger = await userClient(DB, STRANGER);
  try {
    const r = await createReport(ownerA);
    const read = await stranger.query("select 1 from public.weekly_reports where id = $1", [r.id]);
    assert.equal(read.rows.length, 0);
    await assert.rejects(createReport(stranger), isRlsError);
    const update = await stranger.query("update public.weekly_reports set status = 'reviewed' where id = $1", [r.id]);
    assert.equal(update.rowCount, 0);
  } finally {
    await ownerA.end();
    await stranger.end();
  }
});

test("cross-project: a member of A1 only cannot see A2's weekly reports, even within the same org", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  const collabA = await userClient(DB, COLLAB_A);
  try {
    await createReport(ownerA, fx.projA2);
    const { rows } = await collabA.query("select 1 from public.weekly_reports where project_id = $1", [fx.projA2]);
    assert.equal(rows.length, 0, "a member of A1 only must not see A2's weekly reports");
  } finally {
    await ownerA.end();
    await collabA.end();
  }
});

test("cross-project: the underlying position data (actions/snags/findings) cannot leak across projects through report aggregation", async () => {
  // Even though getWeeklyReportPosition() issues broad, unfiltered-by-
  // caller-identity (but .eq("project_id", projectId)) queries, RLS is
  // still the real boundary underneath every one of them — prove a
  // stranger's identical query against Org A's project returns nothing.
  const ownerA = await userClient(DB, OWNER_A);
  const stranger = await userClient(DB, STRANGER);
  try {
    await ownerA.query("insert into public.actions (project_id, title) values ($1,'A1 action')", [fx.projA1]);
    const { rows } = await stranger.query("select 1 from public.actions where project_id = $1", [fx.projA1]);
    assert.equal(rows.length, 0, "a stranger's position query against Org A's project must return zero rows, not an error masking real data");
  } finally {
    await ownerA.end();
    await stranger.end();
  }
});

// ─── Audit trail (reused, not reinvented) ───────────────────────────

test("audit: weekly_reports lifecycle transitions are already captured by the existing generic audit trigger", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA);
    await ownerA.query("update public.weekly_reports set status = 'reviewed' where id = $1", [r.id]);
    await ownerA.query("update public.weekly_reports set status = 'approved' where id = $1", [r.id]);

    const audit = await ownerA.query(
      "select action, old_data->>'status' as old_status, new_data->>'status' as new_status from public.audit_log where table_name = 'weekly_reports' and record_id = $1 order by created_at",
      [r.id]
    );
    assert.equal(audit.rows.length, 3, "insert + reviewed + approved = 3 audited writes");
    assert.equal(audit.rows[0].action, "INSERT");
    assert.equal(audit.rows[1].new_status, "reviewed");
    assert.equal(audit.rows[2].new_status, "approved");
  } finally {
    await ownerA.end();
  }
});

test("audit: a rejected locked-content edit fabricates no audit row", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA);
    await ownerA.query("update public.weekly_reports set status = 'reviewed' where id = $1", [r.id]);
    await ownerA.query("update public.weekly_reports set status = 'approved' where id = $1", [r.id]);
    await assert.rejects(ownerA.query("update public.weekly_reports set programme_comments = 'nope' where id = $1", [r.id]));
    const audit = await ownerA.query(
      "select 1 from public.audit_log where table_name = 'weekly_reports' and record_id = $1 and action = 'UPDATE' and new_data->>'programme_comments' = 'nope'",
      [r.id]
    );
    assert.equal(audit.rows.length, 0, "a write rejected server-side must never leave an audit trail behind, as if it had happened");
  } finally {
    await ownerA.end();
  }
});

test("audit: a snagging-only member cannot read Org A's weekly_reports audit history (editor-level bucket, matching the table's own RLS)", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  const snagA = await userClient(DB, SNAG_A);
  try {
    const r = await createReport(ownerA);
    const { rows } = await snagA.query("select 1 from public.audit_log where table_name = 'weekly_reports' and record_id = $1", [r.id]);
    assert.equal(rows.length, 0);
  } finally {
    await ownerA.end();
    await snagA.end();
  }
});

// ─── inspection_findings.resolved_at ────────────────────────────────

test("resolved_at: set on transition into 'resolved', cleared on transition out (mirrors actions.completed_at)", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const insp = (await ownerA.query("insert into public.inspections (project_id, title) values ($1,'Walk-round') returning id", [fx.projA1])).rows[0].id;
    const finding = (await ownerA.query(
      "insert into public.inspection_findings (project_id, inspection_id, title) values ($1,$2,'Crack') returning id, resolved_at",
      [fx.projA1, insp]
    )).rows[0];
    assert.equal(finding.resolved_at, null, "a freshly created finding must not have a resolved_at");

    const resolved = await ownerA.query("update public.inspection_findings set status = 'resolved' where id = $1 returning resolved_at", [finding.id]);
    assert.ok(resolved.rows[0].resolved_at, "resolving a finding must set resolved_at");

    const reopened = await ownerA.query("update public.inspection_findings set status = 'open' where id = $1 returning resolved_at", [finding.id]);
    assert.equal(reopened.rows[0].resolved_at, null, "reopening a finding must clear resolved_at");
  } finally {
    await ownerA.end();
  }
});

test("resolved_at: a finding inserted directly as 'resolved' still gets a real resolved_at, never client-suppliable", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const insp = (await ownerA.query("insert into public.inspections (project_id, title) values ($1,'Walk-round') returning id", [fx.projA1])).rows[0].id;
    const finding = await ownerA.query(
      "insert into public.inspection_findings (project_id, inspection_id, title, status, resolved_at) values ($1,$2,'Crack','resolved','2020-01-01') returning resolved_at",
      [fx.projA1, insp]
    );
    const resolvedAt = new Date(finding.rows[0].resolved_at);
    assert.notEqual(resolvedAt.getFullYear(), 2020, "a client-supplied resolved_at must be overridden by the real server time");
  } finally {
    await ownerA.end();
  }
});

// ─── photos: stable per-photo id (RFI-1) ─────────────────────────────
// See tests/security/rfi_evidence_links.test.mjs for the RFI-side of
// this — an evidence link identifies a photo by
// (weekly_report_id, photo_id). These tests cover the normalisation
// mechanism itself, independent of RFI.

test("photos: a freshly-saved report gives every photo a stable id, without touching any other field", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA, fx.projA1, {
      photos: JSON.stringify([
        { url: "https://example.com/a.jpg", caption: "First" },
        { url: "https://example.com/b.jpg", caption: "Second" },
      ]),
    });
    assert.equal(r.photos.length, 2);
    assert.ok(r.photos[0].id, "photo 0 must have an id");
    assert.ok(r.photos[1].id, "photo 1 must have an id");
    assert.notEqual(r.photos[0].id, r.photos[1].id, "each photo must get its OWN distinct id");
    assert.equal(r.photos[0].url, "https://example.com/a.jpg");
    assert.equal(r.photos[0].caption, "First");
    assert.equal(r.photos[1].url, "https://example.com/b.jpg");
  } finally {
    await ownerA.end();
  }
});

test("photos: an id, once assigned, never changes across later saves", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA, fx.projA1, { photos: JSON.stringify([{ url: "https://example.com/stable.jpg" }]) });
    const firstId = r.photos[0].id;
    const resaved = await ownerA.query("update public.weekly_reports set weather = 'Sunny' where id = $1 returning photos", [r.id]);
    assert.equal(resaved.rows[0].photos[0].id, firstId);
    const resavedAgain = await ownerA.query("update public.weekly_reports set weather = 'Rain' where id = $1 returning photos", [r.id]);
    assert.equal(resavedAgain.rows[0].photos[0].id, firstId);
  } finally {
    await ownerA.end();
  }
});

test("photos: adding a new photo to an already-normalised report gives ONLY the new one a fresh id", async () => {
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const r = await createReport(ownerA, fx.projA1, { photos: JSON.stringify([{ url: "https://example.com/old.jpg" }]) });
    const oldId = r.photos[0].id;
    const updated = await ownerA.query(
      "update public.weekly_reports set photos = $1::jsonb where id = $2 returning photos",
      [JSON.stringify([r.photos[0], { url: "https://example.com/new.jpg" }]), r.id]
    );
    assert.equal(updated.rows[0].photos[0].id, oldId, "the existing photo's id must be preserved exactly");
    assert.ok(updated.rows[0].photos[1].id, "the newly-added photo must get its own id");
    assert.notEqual(updated.rows[0].photos[1].id, oldId);
  } finally {
    await ownerA.end();
  }
});

test("Backwards compatibility: a pre-migration-shaped report (photos with no id at all) still reads and saves correctly", async () => {
  const admin = adminClient(DB);
  await admin.connect();
  let reportId;
  try {
    // Simulates a row saved before this migration existed — the
    // trigger is temporarily disabled for this one insert so the photo
    // genuinely has no id, matching real historical production rows.
    await admin.query("alter table public.weekly_reports disable trigger trg_weekly_reports_before_write");
    const created = await admin.query(
      `insert into public.weekly_reports (project_id, week_starting, week_ending, photos, created_by)
       values ($1,'2026-05-01','2026-05-05', $2::jsonb, $3) returning id, photos`,
      [fx.projA1, JSON.stringify([{ url: "https://example.com/legacy.jpg", plot_area: "Plot 3", category: "Groundworks", compliance_status: "", caption: "", snag_item_id: null, snag_list_id: null }]), OWNER_A]
    );
    await admin.query("alter table public.weekly_reports enable trigger trg_weekly_reports_before_write");
    reportId = created.rows[0].id;
    assert.equal(created.rows[0].photos[0].id, undefined, "the legacy row genuinely has no photo id");
  } finally {
    await admin.end();
  }

  // Reading it back (as an ordinary editor) must work exactly as
  // before — nothing about the missing id breaks a plain read.
  const ownerA = await userClient(DB, OWNER_A);
  try {
    const read = await ownerA.query("select photos from public.weekly_reports where id = $1", [reportId]);
    assert.equal(read.rows[0].photos[0].url, "https://example.com/legacy.jpg");

    // The next EDITABLE save normalises it, preserving every other
    // field and never touching the url.
    const resaved = await ownerA.query("update public.weekly_reports set weather = 'Overcast' where id = $1 returning photos", [reportId]);
    const photo = resaved.rows[0].photos[0];
    assert.ok(photo.id, "the legacy photo must be given a stable id on its next editable save");
    assert.equal(photo.url, "https://example.com/legacy.jpg", "the url must never change");
    assert.equal(photo.plot_area, "Plot 3", "other pre-existing fields must be preserved exactly");
    assert.equal(photo.category, "Groundworks");
  } finally {
    await ownerA.end();
  }
});
