// v105: Progress snapshots.
//
// Real database, real non-superuser `authenticated` role, real RLS —
// covers the trigger's own raise-only transition rule (a snapshot is
// captured exactly once per report, on the transition into 'issued';
// draft/reviewed/approved save nothing), that re-issuing UPDATEs the
// SAME row rather than duplicating it (the real UNIQUE constraint,
// not just application logic), that the captured figures are the
// real project.actual_progress_pct and compute_programme_complete_pct()
// at that moment (not recomputed later), and that this migration adds
// no backfill — a report issued before this trigger ever ran gets no
// retroactive row.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestDatabase, dropTestDatabase, setupSchema, adminClient, userClient } from "../lib/db.mjs";

const DB = "tracker_test_v105_progress_snapshots";
const U = (n) => `a1050000-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
const OWNER = U(1), SNAGGER = U(2), CLIENT = U(4), SUBCONTRACTOR = U(5);
const EMAIL = {
  [OWNER]: "owner105@x.test", [SNAGGER]: "snagger105@x.test",
  [CLIENT]: "client105@x.test", [SUBCONTRACTOR]: "subcontractor105@x.test",
};

// Same create_party_invite()/accept_party_invite() flow
// tests/database/v100_programme_import_runs.test.mjs's own helper
// uses. 'client' grants exactly programme_read (never programme_write)
// per party_role_capabilities — a real "programme party" that holds no
// ordinary project_members row at all. 'subcontractor' grants only
// snags_write/rfis_own/actions_own — no programme capability — the
// real "unrelated party" case: present on this very project, just not
// through a capability that reaches progress_snapshots.
async function joinAsParty(projectId, user, role, orgName) {
  // subcontractor requires a non-null trade (a real check constraint on
  // project_party_invites); other roles don't use it.
  const trade = role === "subcontractor" ? "Groundworks" : null;
  const inv = await as(OWNER, (c) => one(c, "select * from public.create_party_invite($1,$2,$3,$4,null)", [projectId, EMAIL[user], role, trade]));
  await as(user, async (c) => {
    const org = await one(c, "select public.create_organisation($1, 'developer_client') as id", [orgName]);
    await c.query("select public.accept_party_invite($1,$2)", [inv.token, org.id]);
  });
}

const fx = {};

async function as(user, fn) {
  const c = await userClient(DB, user);
  try { return await fn(c); } finally { await c.end(); }
}
async function sql(q, p = []) {
  const a = adminClient(DB); await a.connect();
  try { return await a.query(q, p); } finally { await a.end(); }
}
const one = (c, q, p) => c.query(q, p).then((r) => r.rows[0]);
const num = (v) => (v === null || v === undefined ? v : Number(v));

async function createReport(overrides = {}) {
  const f = { week_starting: "2026-03-02", week_ending: "2026-03-06", ...overrides };
  return as(OWNER, (c) => one(c, `
    insert into public.weekly_reports (project_id, week_starting, week_ending, created_by)
    values ($1, $2, $3, $4) returning id
  `, [fx.projectId, f.week_starting, f.week_ending, OWNER]));
}
async function issue(id) {
  for (const st of ["reviewed", "approved", "issued"]) {
    await as(OWNER, (c) => c.query("update public.weekly_reports set status=$2 where id=$1", [id, st]));
  }
}
async function snapshot(reportId) {
  return (await sql(`select project_id, weekly_report_id, week_starting::text, actual_progress_pct::float a,
    programme_complete_pct::float p, created_at from public.progress_snapshots where weekly_report_id=$1`, [reportId])).rows[0];
}
async function snapshotCount(reportId) {
  return (await sql("select count(*)::int n from public.progress_snapshots where weekly_report_id=$1", [reportId])).rows[0].n;
}

before(async () => {
  await createTestDatabase(DB);
  await setupSchema(DB);
  await sql(`insert into auth.users (id, email) select (e).key::uuid, (e).value from jsonb_each_text($1::jsonb) e`, [JSON.stringify(EMAIL)]);

  await as(OWNER, async (c) => {
    fx.orgId = (await one(c, "select public.create_organisation('Test Org v105', 'main_contractor') as id")).id;
    fx.projectId = (await one(c, "insert into public.projects (name, org_id, created_by) values ('Site A', $1, $2) returning id", [fx.orgId, OWNER])).id;
    await c.query("insert into public.plots (project_id, plot_number) values ($1,'Plot 1'),($1,'Plot 2')", [fx.projectId]);
  });
  // is_project_member() requires real org membership too (not just a
  // project_members row) — same as any genuinely signed-up member in
  // production, where invite always adds both.
  await sql("insert into public.organisation_members (org_id, user_id, role) values ($1,$2,'member') on conflict do nothing", [fx.orgId, SNAGGER]);
  await sql("insert into public.project_members (project_id, user_id, role) values ($1,$2,'snagging') on conflict do nothing", [fx.projectId, SNAGGER]);
});

after(async () => { await dropTestDatabase(DB); });

test("v105: a DRAFT (and reviewed/approved) save captures no snapshot; ISSUING captures exactly one row with the real stored figures", async () => {
  const p1 = (await sql("select id from public.plots where project_id=$1 and plot_number='Plot 1'", [fx.projectId])).rows[0];
  // Raise one stage so actual_progress_pct is non-zero and provably real.
  await as(OWNER, (c) => c.query("update public.internal_milestones set percent=50 where plot_id=$1 and stage_key='st_groundworks'", [p1.id]));
  const rep = await createReport({ week_starting: "2026-03-02", week_ending: "2026-03-06" });

  assert.equal(await snapshotCount(rep.id), 0, "a draft save captures nothing");
  await as(OWNER, (c) => c.query("update public.weekly_reports set status='reviewed' where id=$1", [rep.id]));
  assert.equal(await snapshotCount(rep.id), 0, "reviewed captures nothing");
  await as(OWNER, (c) => c.query("update public.weekly_reports set status='approved' where id=$1", [rep.id]));
  assert.equal(await snapshotCount(rep.id), 0, "approved captures nothing");

  const expectedActual = num((await sql("select actual_progress_pct::float a from public.projects where id=$1", [fx.projectId])).rows[0].a);
  const expectedProgramme = (await sql("select public.compute_programme_complete_pct($1) as p", [fx.projectId])).rows[0].p;

  await as(OWNER, (c) => c.query("update public.weekly_reports set status='issued' where id=$1", [rep.id]));
  assert.equal(await snapshotCount(rep.id), 1, "issuing captures exactly one row");

  const snap = await snapshot(rep.id);
  assert.equal(snap.project_id, fx.projectId);
  assert.equal(snap.week_starting, "2026-03-02", "the report's own week, not today's date");
  assert.equal(snap.a, expectedActual, "the real stored actual_progress_pct at the moment of issue");
  assert.equal(num(snap.p), num(expectedProgramme), "the real compute_programme_complete_pct() at the moment of issue");
  assert.ok(snap.created_at);
});

test("v105: re-issuing (revise to draft, edit, issue again) UPDATEs the SAME row — never a second one, enforced by a real UNIQUE constraint", async () => {
  const rep = await createReport({ week_starting: "2026-03-09", week_ending: "2026-03-13" });
  await issue(rep.id);
  const first = await snapshot(rep.id);
  assert.equal(await snapshotCount(rep.id), 1);

  // Move the site's own figure, then revise the report back to draft and re-issue.
  const p2 = (await sql("select id from public.plots where project_id=$1 and plot_number='Plot 2'", [fx.projectId])).rows[0];
  await as(OWNER, (c) => c.query("update public.internal_milestones set percent=100 where plot_id=$1 and stage_key='st_groundworks'", [p2.id]));
  const movedActual = num((await sql("select actual_progress_pct::float a from public.projects where id=$1", [fx.projectId])).rows[0].a);
  assert.notEqual(movedActual, num(first.a), "sanity check: the site figure actually moved between issues");

  await as(OWNER, (c) => c.query("update public.weekly_reports set status='draft' where id=$1", [rep.id])); // Revise
  await issue(rep.id); // re-issue

  assert.equal(await snapshotCount(rep.id), 1, "still exactly one row for this report after re-issuing");
  const second = await snapshot(rep.id);
  assert.equal(second.a, movedActual, "the row was UPDATEd to the figure at the moment of re-issue");

  // Direct proof the uniqueness is a real database constraint, not just
  // trigger discipline: a bare duplicate insert is rejected outright.
  await assert.rejects(
    sql("insert into public.progress_snapshots (project_id, weekly_report_id, week_starting, actual_progress_pct, programme_complete_pct) values ($1,$2,$3,0,0)",
      [fx.projectId, rep.id, "2026-03-09"]),
    /duplicate key|unique constraint/i
  );
});

test("v105: no backfill — a report issued before this trigger ever ran (simulated) gets no retroactive snapshot, and nothing ever creates one for it later", async () => {
  const rep = await createReport({ week_starting: "2026-03-16", week_ending: "2026-03-20" });
  // Simulate "this report was issued back when v105 didn't exist yet":
  // disable the v105 trigger specifically, issue the report, re-enable.
  await sql("alter table public.weekly_reports disable trigger trg_weekly_reports_zz_v105_progress_snapshot");
  try {
    await issue(rep.id);
  } finally {
    await sql("alter table public.weekly_reports enable trigger trg_weekly_reports_zz_v105_progress_snapshot");
  }
  assert.equal(await snapshotCount(rep.id), 0, "no row was fabricated for a report that was already issued before the trigger existed");

  // Nothing else in this migration retroactively fills it in — a later,
  // unrelated status churn on this ALREADY-issued report (e.g. a lock
  // lifted for a maintenance fix, like the v69 pattern) only re-fires
  // the trigger on an actual status transition, never a silent backfill.
  // Re-affirming 'issued' (no real transition, old.status already 'issued')
  // must not create one either.
  await as(OWNER, (c) => c.query("update public.weekly_reports set status='issued' where id=$1", [rep.id]));
  assert.equal(await snapshotCount(rep.id), 0, "re-affirming the same status (no real transition) still captures nothing");
});

test("v105: RLS — SELECT matches internal_milestones exactly: an editor and a programme party (programme_read) can read; a snagging-only member and an unrelated party (no programme capability) read zero rows; nobody, not even the owner, can write a row directly", async () => {
  const rep = await createReport({ week_starting: "2026-03-23", week_ending: "2026-03-27" });
  await issue(rep.id);

  await joinAsParty(fx.projectId, CLIENT, "client", "Fake Client Co v105");
  await joinAsParty(fx.projectId, SUBCONTRACTOR, "subcontractor", "Fake Sub Co v105");

  await as(OWNER, async (c) => {
    const r = await c.query("select 1 from public.progress_snapshots where weekly_report_id=$1", [rep.id]);
    assert.equal(r.rowCount, 1, "the owner (an editor) can read it");
  });
  await as(CLIENT, async (c) => {
    const r = await c.query("select 1 from public.progress_snapshots where weekly_report_id=$1", [rep.id]);
    assert.equal(r.rowCount, 1, "a programme party (client, holds programme_read, no ordinary project_members row at all) can read it");
  });
  await as(SNAGGER, async (c) => {
    const r = await c.query("select 1 from public.progress_snapshots where weekly_report_id=$1", [rep.id]);
    assert.equal(r.rowCount, 0, "a snagging-only member (project_members role, but not owner/collaborator, and no party capability) must read zero rows now — not every project member, same boundary as internal_milestones");
  });
  await as(SUBCONTRACTOR, async (c) => {
    const r = await c.query("select 1 from public.progress_snapshots where weekly_report_id=$1", [rep.id]);
    assert.equal(r.rowCount, 0, "an unrelated party — present on this very project, but holding no programme_read/programme_write capability — must read zero rows");
  });

  // Direct writes are rejected for every client, even the owner/editor.
  await assert.rejects(
    as(OWNER, (c) => c.query("insert into public.progress_snapshots (project_id, weekly_report_id, week_starting, actual_progress_pct, programme_complete_pct) values ($1,$2,'2026-04-01',1,1)", [fx.projectId, rep.id])),
    /permission denied/,
    "insert rejected even for the owner — only the trigger writes"
  );
  await assert.rejects(
    as(OWNER, (c) => c.query("update public.progress_snapshots set actual_progress_pct=99 where weekly_report_id=$1", [rep.id])),
    /permission denied/,
    "update rejected even for the owner"
  );
  await assert.rejects(
    as(OWNER, (c) => c.query("delete from public.progress_snapshots where weekly_report_id=$1", [rep.id])),
    /permission denied/,
    "delete rejected even for the owner"
  );
  await assert.rejects(
    as(SNAGGER, (c) => c.query("insert into public.progress_snapshots (project_id, weekly_report_id, week_starting, actual_progress_pct, programme_complete_pct) values ($1,$2,'2026-04-01',1,1)", [fx.projectId, rep.id])),
    /permission denied|row-level security/,
    "insert rejected for a snagging-only member too"
  );
});

test("v105: capture_progress_snapshot() is not directly callable by any client — only the SECURITY DEFINER trigger calls it", async () => {
  const rep = await createReport({ week_starting: "2026-03-30", week_ending: "2026-04-03" });
  await assert.rejects(
    as(OWNER, (c) => c.query("select public.capture_progress_snapshot($1)", [rep.id])),
    /permission denied/
  );
  assert.equal(await snapshotCount(rep.id), 0);
});

// ─── Trigger order ──────────────────────────────────────────────────
// Postgres fires same-timing/same-event triggers on one table in
// ALPHABETICAL order by trigger name. trg_weekly_reports_v69_progress
// (which raises internal_milestones/block_milestones, recalculates
// projects.actual_progress_pct, and can also raise a tagged
// programme_activities row) and this feature's own capture trigger
// both fire AFTER on the same status update — so the capture trigger
// MUST be named to sort after v69's, or it would snapshot the stale,
// pre-raise figures from the moment just before the raise. These two
// tests issue a report whose OWN progress_items raise something in
// the SAME transaction, and check the snapshot holds the NEW value.

test("v105: trigger order — a report that raises a plot's own stage (and so projects.actual_progress_pct) in the SAME issue must have the snapshot hold the NEW raised figure, not the stale pre-issue one", async () => {
  const job = await as(OWNER, (c) => one(c, "insert into public.projects (name, org_id, created_by) values ('Trigger Order Site A', $1, $2) returning id", [fx.orgId, OWNER])).then((r) => r.id);
  await as(OWNER, (c) => c.query("insert into public.plots (project_id, plot_number) values ($1,'Plot 1')", [job]));
  const plot = (await sql("select id from public.plots where project_id=$1", [job])).rows[0];

  const beforeActual = num((await sql("select actual_progress_pct::float a from public.projects where id=$1", [job])).rows[0].a);
  assert.equal(beforeActual, 0, "sanity check: a brand-new site starts at 0%");

  const rep = await as(OWNER, (c) => one(c, `
    insert into public.weekly_reports (project_id, week_starting, week_ending, progress_items)
    values ($1,'2026-05-04','2026-05-08',$2::jsonb) returning id
  `, [job, JSON.stringify([{ plot: "Plot 1", milestone: "Groundworks", percent: 100 }])])).then((r) => r.id);

  for (const st of ["reviewed", "approved", "issued"]) {
    await as(OWNER, (c) => c.query("update public.weekly_reports set status=$2 where id=$1", [rep, st]));
  }

  const afterActual = num((await sql("select actual_progress_pct::float a from public.projects where id=$1", [job])).rows[0].a);
  assert.ok(afterActual > beforeActual, "sanity check: issuing this report really did raise the site's own figure, in the same transaction as the status update");

  const snap = (await sql("select actual_progress_pct::float a from public.progress_snapshots where weekly_report_id=$1", [rep])).rows[0];
  assert.equal(num(snap.a), afterActual, "the snapshot must hold the NEW, just-raised figure");
  assert.notEqual(num(snap.a), beforeActual, "and specifically must NOT be the stale pre-raise figure — proves the capture trigger fired AFTER v69's raise, not before it");

  assert.equal((await sql("select tgname from pg_trigger where tgrelid='public.weekly_reports'::regclass and tgname='trg_weekly_reports_v105_progress_snapshot'")).rowCount, 0,
    "the old, mis-ordered trigger name must not exist at all");
});

test("v105: trigger order — a report that raises a TAGGED PROGRAMME ACTIVITY (and so compute_programme_complete_pct()) in the SAME issue must have the snapshot hold the NEW raised figure", async () => {
  const job = await as(OWNER, (c) => one(c, "insert into public.projects (name, org_id, created_by) values ('Trigger Order Site B', $1, $2) returning id", [fx.orgId, OWNER])).then((r) => r.id);
  const programme = await as(OWNER, (c) => one(c, "insert into public.programmes (project_id, org_id, name, status, created_by) values ($1,$2,'Programme','active',$3) returning id", [job, fx.orgId, OWNER])).then((r) => r.id);
  const activity = await as(OWNER, (c) => one(c, `
    insert into public.programme_activities (programme_id, title, is_milestone, percent_complete, status)
    values ($1,'Frame Erect',false,0,'not_started') returning id
  `, [programme])).then((r) => r.id);

  const beforePct = (await sql("select public.compute_programme_complete_pct($1) as p", [job])).rows[0].p;
  assert.equal(num(beforePct), 0, "sanity check: a single not-started activity starts the figure at 0%");

  const rep = await as(OWNER, (c) => one(c, `
    insert into public.weekly_reports (project_id, week_starting, week_ending, progress_items)
    values ($1,'2026-05-11','2026-05-15',$2::jsonb) returning id
  `, [job, JSON.stringify([{ plot: "Plot 1", milestone: "Other", percent: 65, programme_activity_id: activity }])])).then((r) => r.id);

  for (const st of ["reviewed", "approved", "issued"]) {
    await as(OWNER, (c) => c.query("update public.weekly_reports set status=$2 where id=$1", [rep, st]));
  }

  const afterPct = num((await sql("select public.compute_programme_complete_pct($1) as p", [job])).rows[0].p);
  assert.equal(afterPct, 65, "sanity check: the tagged activity really was raised to 65%, in the same transaction as the status update");

  const snap = (await sql("select programme_complete_pct::float p from public.progress_snapshots where weekly_report_id=$1", [rep])).rows[0];
  assert.equal(num(snap.p), afterPct, "the snapshot must hold the NEW, just-raised programme-complete figure");
  assert.notEqual(num(snap.p), num(beforePct), "and specifically must NOT be the stale pre-raise 0% — proves the capture trigger fired AFTER the programme activity was raised, not before it");
});

test("v105: an outsider (no membership on this project) reads zero rows", async () => {
  const OUTSIDER = U(3);
  await sql("insert into auth.users (id, email) values ($1,$2)", [OUTSIDER, "outsider105@x.test"]);
  const rep = await createReport({ week_starting: "2026-04-06", week_ending: "2026-04-10" });
  await issue(rep.id);
  await as(OUTSIDER, async (c) => {
    const r = await c.query("select 1 from public.progress_snapshots where weekly_report_id=$1", [rep.id]);
    assert.equal(r.rowCount, 0);
  });
});
