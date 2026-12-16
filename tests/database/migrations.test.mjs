// Migration integrity. A schema must not merely work once — this covers
// the three things that actually matter: a fresh install applies
// cleanly, re-running it any number of times never corrupts or
// duplicates data, and a database with real pre-existing production-
// shaped data survives the migration with every relationship intact.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createTestDatabase, dropTestDatabase, runSqlFile, adminClient,
} from "../lib/db.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SETUP = path.join(__dirname, "../lib/mock_setup.sql");
const CURRENT_SCHEMA = path.join(__dirname, "../../sql/schema.sql");
const OLD_SCHEMA = path.join(__dirname, "fixtures/pre_organisations_schema.sql");
const SEED = path.join(__dirname, "fixtures/seed_pre_existing.sql");

test("Fresh install: sql/schema.sql applies cleanly to an empty database", async () => {
  const db = "tracker_test_fresh_install";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, CURRENT_SCHEMA); // throws on any SQL error
    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("Fresh install: required tables, functions and policies exist afterwards", async () => {
  const db = "tracker_test_fresh_structure";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, CURRENT_SCHEMA);

    const tables = await client.query(`
      select table_name from information_schema.tables
      where table_schema = 'public' and table_name = any($1::text[])
    `, [[
      "projects", "organisations", "organisation_members", "project_members",
      "plots", "blocks", "quality_gates", "handover_documents",
      "internal_milestones", "snag_lists", "snag_items", "commercial_items",
      "weekly_reports", "monthly_reports", "hs_audits", "hs_audit_items",
      "drawings", "specifications", "org_settings",
    ]]);
    assert.equal(tables.rowCount, 19, `expected all 19 tables to exist, found: ${tables.rows.map((r) => r.table_name).join(", ")}`);

    const functions = await client.query(`
      select routine_name from information_schema.routines
      where routine_schema = 'public' and routine_name = any($1::text[])
    `, [["is_project_member", "is_project_editor", "is_project_owner", "is_org_member", "is_org_admin", "ensure_organisation", "join_project_by_invite", "site_photos_authorized"]]);
    assert.equal(functions.rowCount, 8, `expected all 8 security functions to exist, found: ${functions.rows.map((r) => r.routine_name).join(", ")}`);

    const rlsEnabled = await client.query(`
      select relname from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity = true
    `);
    assert.ok(rlsEnabled.rowCount >= 19, `expected RLS enabled on every table, only found it on ${rlsEnabled.rowCount}`);

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("Idempotency: applying sql/schema.sql three times in a row on a fresh database never errors or duplicates data", async () => {
  const db = "tracker_test_fresh_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }
    // A fresh database has no pre-existing data, so the grandfather
    // backfill must be a correct no-op every time — zero orgs created.
    const orgs = await client.query("select count(*) as n from public.organisations");
    assert.equal(Number(orgs.rows[0].n), 0, "a brand-new database should never get a grandfathered organisation");
    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("Existing-data migration: pre-organisations schema + real data, then the current schema, preserves everything", async () => {
  const db = "tracker_test_existing_data_migration";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, OLD_SCHEMA); // the schema as it existed before Priority 1
    await runSqlFile(client, SEED); // realistic pre-existing production data

    const before = await client.query("select count(*) as n from public.projects");
    assert.equal(Number(before.rows[0].n), 2, "sanity check: the seed fixture should have created 2 projects");

    await runSqlFile(client, CURRENT_SCHEMA); // the actual migration under test

    // Existing projects: still present, still named the same, each
    // assigned to exactly one organisation.
    const projects = await client.query("select id, name, org_id from public.projects order by name");
    assert.equal(projects.rowCount, 2, "both pre-existing projects must survive");
    assert.equal(projects.rows[0].name, "Red Dragon");
    assert.equal(projects.rows[1].name, "Tudor Inn");
    assert.ok(projects.rows[0].org_id, "every project must have been assigned an organisation");
    assert.ok(projects.rows[1].org_id, "every project must have been assigned an organisation");

    // Existing users: preserved, and their real access recreated as real
    // organisation membership — owner of a project becomes org admin.
    const owner1 = await client.query(
      "select role from public.organisation_members where user_id = '11111111-1111-1111-1111-111111111111'"
    );
    assert.equal(owner1.rowCount, 1);
    assert.equal(owner1.rows[0].role, "admin", "a site owner should become an org admin, not a plain member");

    const collab1 = await client.query(
      "select role from public.organisation_members where user_id = '22222222-2222-2222-2222-222222222222'"
    );
    assert.equal(collab1.rowCount, 1);
    assert.equal(collab1.rows[0].role, "member", "a collaborator (never an owner) should become a plain org member");

    // Existing project_members access is completely unchanged.
    const members = await client.query("select count(*) as n from public.project_members");
    assert.equal(Number(members.rows[0].n), 3, "no project_members rows should be added or removed by this migration");

    // Existing org-wide settings (the company logo) survive and get
    // assigned to the same organisation as the projects.
    const settings = await client.query("select logo_url, org_id from public.org_settings");
    assert.equal(settings.rowCount, 1, "the pre-existing org_settings row must not be duplicated or dropped");
    assert.equal(settings.rows[0].logo_url, "https://example.com/logo.png");
    assert.ok(settings.rows[0].org_id, "the pre-existing settings row must be assigned an organisation");
    assert.equal(settings.rows[0].org_id, projects.rows[0].org_id, "the logo's org must be the SAME org the projects were folded into (a single default org, not a fresh one per row)");

    // Existing child data (plots, weekly reports) is untouched.
    const plots = await client.query("select count(*) as n from public.plots");
    assert.equal(Number(plots.rows[0].n), 1);
    const reports = await client.query("select count(*) as n from public.weekly_reports");
    assert.equal(Number(reports.rows[0].n), 1);

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("Idempotency: re-applying the current schema after an existing-data migration stays stable", async () => {
  const db = "tracker_test_existing_data_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, OLD_SCHEMA);
    await runSqlFile(client, SEED);
    await runSqlFile(client, CURRENT_SCHEMA);

    const afterFirst = await client.query("select count(*) as n from public.organisations");
    const orgCountFirst = Number(afterFirst.rows[0].n);
    assert.equal(orgCountFirst, 1, "the one-time grandfather backfill should create exactly one default organisation");

    // Re-running twice more must not create a second organisation, a
    // second membership row, or touch anything else.
    for (let i = 0; i < 2; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const orgsAfter = await client.query("select count(*) as n from public.organisations");
    assert.equal(Number(orgsAfter.rows[0].n), orgCountFirst, "re-running the schema must never create additional organisations");

    const members = await client.query("select count(*) as n from public.organisation_members");
    assert.equal(Number(members.rows[0].n), 3, "re-running the schema must never duplicate organisation membership rows");

    const projects = await client.query("select count(*) as n from public.projects");
    assert.equal(Number(projects.rows[0].n), 2, "re-running the schema must never duplicate or remove projects");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("Audit trail: migrating a pre-existing database never fabricates historical audit records for the backfill itself", async () => {
  const db = "tracker_test_audit_no_backfill";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, OLD_SCHEMA);
    await runSqlFile(client, SEED); // pre-existing data, created before audit_log ever existed
    await runSqlFile(client, CURRENT_SCHEMA); // creates audit_log + triggers AND runs the org/owner backfill in the same execution

    const { rows } = await client.query("select table_name, action, count(*)::int as n from public.audit_log group by table_name, action order by table_name, action");
    assert.deepEqual(rows, [], `installing the audit trail on an existing database must not invent audit history for data or backfill logic that predates it, found: ${JSON.stringify(rows)}`);

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("Audit trail: the v28 migration block (table, triggers, policies) is idempotent on a fresh install", async () => {
  const db = "tracker_test_audit_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }
    const triggers = await client.query(`
      select count(*)::int as n from pg_trigger where tgname like 'trg_audit_%'
    `);
    assert.equal(triggers.rows[0].n, 42, "exactly 42 audit triggers (38 before v85, plus org_meeting_notes + project_meeting_notes + weekly_report_diary_entries from v85, plus plot_photos from v117) must exist after repeated re-application (the original 8 from Priority 4, actions from Priority 5, inspections + inspection_findings from Priority 7, documents + document_revisions from Priority 10, programmes + programme_activities from Priority 11, project_module_roles + commercial_events + variations + dayworks + commercial_line_items + variation_dayworks + commercial_evidence_links + commercial_signatures from the Commercial Module Phase 0, toolbox_talks + toolbox_talk_attendees + toolbox_talk_templates from Toolbox Talks, commercial_approval_requests from P18b's External Client Approval workflow, rfis + rfi_evidence_links from RFI-1, plot_handover_confirmations + plot_handover_shares from Handover Part B (v72), project_parties, drawing_uploads + drawing_pages + drawings + drawing_page_assignments + general_queries + drawing_pins from v74's drawing pins, org_meeting_notes + project_meeting_notes + weekly_report_diary_entries from v85's diary/meeting notes, and plot_photos from v117's plot photos table), never duplicated");
    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("Actions Engine: migrating a pre-existing database never fabricates historical Actions or audit records", async () => {
  const db = "tracker_test_actions_no_backfill";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, OLD_SCHEMA);
    await runSqlFile(client, SEED);
    await runSqlFile(client, CURRENT_SCHEMA);

    const actions = await client.query("select count(*)::int as n from public.actions");
    assert.equal(actions.rows[0].n, 0, "installing the Actions Engine on an existing database must not invent any Actions from pre-existing data");

    const actionAudit = await client.query("select count(*)::int as n from public.audit_log where table_name = 'actions'");
    assert.equal(actionAudit.rows[0].n, 0, "no actions audit history should exist either, since no actions were ever created");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("Actions Engine: table, indexes, triggers and RLS policy are idempotent across repeated re-application", async () => {
  const db = "tracker_test_actions_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const triggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.actions'::regclass and tgname like 'trg_%'");
    assert.equal(triggers.rows[0].n, 3, "[v62: + company default trigger] exactly 2 triggers on actions (before-write + audit), never duplicated");

    const indexes = await client.query("select count(*)::int as n from pg_indexes where tablename = 'actions' and indexname like 'actions_%_idx'");
    assert.equal(indexes.rows[0].n, 8, "[v86: + actions_source_diary_entry_idx] [v85: + actions_source_meeting_note_idx] [v62: + actions_party_idx] 4 original named indexes plus actions_plot_id_idx (external DB review, v56), never duplicated");

    const policies = await client.query("select count(*)::int as n from pg_policies where tablename = 'actions'");
    assert.equal(policies.rows[0].n, 7, "[v62: + 3 company-capability policies; read folded into the existing select policy] exactly 4 RLS policies on actions (select/insert/update/delete), never duplicated");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("Project Control Dashboard: get_my_project_roles() is idempotent and adds no new table", async () => {
  const db = "tracker_test_dashboard_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }
    const fn = await client.query("select count(*)::int as n from information_schema.routines where routine_schema = 'public' and routine_name = 'get_my_project_roles'");
    assert.equal(fn.rows[0].n, 1, "get_my_project_roles must exist exactly once after repeated re-application");
    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("Inspections: migrating a pre-existing database never fabricates historical inspections, findings, or audit records", async () => {
  const db = "tracker_test_inspections_no_backfill";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, OLD_SCHEMA);
    await runSqlFile(client, SEED);
    await runSqlFile(client, CURRENT_SCHEMA);

    const inspections = await client.query("select count(*)::int as n from public.inspections");
    assert.equal(inspections.rows[0].n, 0, "installing Inspections on an existing database must not invent any inspections from pre-existing data");

    const findings = await client.query("select count(*)::int as n from public.inspection_findings");
    assert.equal(findings.rows[0].n, 0);

    const auditRows = await client.query("select count(*)::int as n from public.audit_log where table_name in ('inspections', 'inspection_findings')");
    assert.equal(auditRows.rows[0].n, 0, "no inspection audit history should exist either, since nothing was ever created");

    // hs_audits/hs_audit_items — a genuinely different, pre-existing
    // mechanism — must be completely untouched by this migration.
    const hsAudits = await client.query("select count(*)::int as n from public.hs_audits");
    assert.equal(hsAudits.rows[0].n, 0, "hs_audits must not gain any rows from the Inspections migration");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("Inspections: tables, indexes, triggers and RLS policies are idempotent across repeated re-application", async () => {
  const db = "tracker_test_inspections_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const tables = await client.query("select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name in ('inspections', 'inspection_findings', 'inspection_finding_photos')");
    assert.equal(tables.rows[0].n, 3);

    const inspectionTriggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.inspections'::regclass and tgname like 'trg_%'");
    assert.equal(inspectionTriggers.rows[0].n, 2, "exactly 2 triggers on inspections (before-write + audit), never duplicated");

    const findingTriggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.inspection_findings'::regclass and tgname like 'trg_%'");
    assert.equal(findingTriggers.rows[0].n, 2, "exactly 2 triggers on inspection_findings (before-write + audit), never duplicated");

    const photoTriggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.inspection_finding_photos'::regclass and tgname like 'trg_%'");
    assert.equal(photoTriggers.rows[0].n, 1, "v111: exactly 1 trigger (before-write, validating plot_id's own project) — still no audit trigger, never duplicated");

    const inspectionPolicies = await client.query("select count(*)::int as n from pg_policies where tablename = 'inspections'");
    assert.equal(inspectionPolicies.rows[0].n, 7) /* v62: + 3 capability policies */;

    const findingPolicies = await client.query("select count(*)::int as n from pg_policies where tablename = 'inspection_findings'");
    assert.equal(findingPolicies.rows[0].n, 7) /* v62: + 3 capability policies */;

    const photoPolicies = await client.query("select count(*)::int as n from pg_policies where tablename = 'inspection_finding_photos'");
    assert.equal(photoPolicies.rows[0].n, 7, "[v62: + 4 capability policies] inspection_finding_photos has select/insert/delete only, no update policy");

    const indexes = await client.query("select count(*)::int as n from pg_indexes where tablename in ('inspections', 'inspection_findings', 'inspection_finding_photos') and indexname like '%_idx'");
    assert.equal(indexes.rows[0].n, 12, "3 on inspections + 6 on inspection_findings + 3 on inspection_finding_photos (external DB review, v56, added org_id_idx/plot_id_idx/project_id_idx; v111 added plot_idx), never duplicated");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

// ─── Defects / Snagging rationalisation (Priority 8) ────────────────
// snag_items is NOT a new table — it's existed since before Priority 1
// (OLD_SCHEMA below). This migration only ADDS nullable columns, so the
// critical thing to prove is that real pre-existing rows survive with
// every existing field untouched, IDs preserved, and the new columns
// simply null (never fabricated) — the opposite of the Actions/
// Inspections tests above, which prove NO historical rows are invented.

test("Defects / Snagging: existing snag_items rows survive the migration with IDs, fields and photos preserved, and new columns default to null", async () => {
  const db = "tracker_test_snags_existing_data";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, OLD_SCHEMA);
    await runSqlFile(client, SEED);

    // A realistic pre-existing snag, exactly as the old schema (and the
    // real production database) could have recorded one, with a fixed
    // id so it can be re-identified after the migration.
    const snagId = "99999999-0000-0000-0000-000000000001";
    const projectRow = await client.query("select id from public.projects order by name limit 1");
    const projectId = projectRow.rows[0].id;
    await client.query(
      `insert into public.snag_items (id, project_id, item_no, location, description, trade, priority, status, photo_url, raised_date, notes, created_by)
       values ($1,$2,1,'Kitchen','Cracked tile','Tiling','high','open','https://example.com/photo.jpg','2025-01-15','Chase up with tiler','11111111-1111-1111-1111-111111111111')`,
      [snagId, projectId]
    );

    const before = await client.query("select count(*)::int as n from public.snag_items");

    await runSqlFile(client, CURRENT_SCHEMA); // the actual migration under test

    const after = await client.query("select count(*)::int as n from public.snag_items");
    assert.equal(after.rows[0].n, before.rows[0].n, "the migration must not add, remove, or duplicate any snag_items rows");

    const snag = await client.query("select * from public.snag_items where id = $1", [snagId]);
    assert.equal(snag.rowCount, 1, "the pre-existing snag's id must be preserved exactly");
    assert.equal(snag.rows[0].location, "Kitchen");
    assert.equal(snag.rows[0].description, "Cracked tile");
    assert.equal(snag.rows[0].trade, "Tiling");
    assert.equal(snag.rows[0].priority, "high");
    assert.equal(snag.rows[0].status, "open");
    assert.equal(snag.rows[0].photo_url, "https://example.com/photo.jpg");
    assert.equal(snag.rows[0].notes, "Chase up with tiler");
    assert.equal(snag.rows[0].assigned_to, null, "a pre-existing snag must never be fabricated an assignee");
    assert.equal(snag.rows[0].due_date, null);
    assert.equal(snag.rows[0].action_id, null, "the migration must never invent an Action link for pre-existing snags");
    assert.equal(snag.rows[0].inspection_finding_id, null);
    assert.equal(snag.rows[0].verified_at, null, "a pre-existing closed/open snag must never be fabricated as verified");
    assert.equal(snag.rows[0].verified_by, null);

    // No Actions, audit history, or anything else invented as a side
    // effect of this migration.
    const actions = await client.query("select count(*)::int as n from public.actions");
    assert.equal(actions.rows[0].n, 0, "installing the accountability columns must not invent any Actions from pre-existing snags");
    const snagAudit = await client.query("select count(*)::int as n from public.audit_log where table_name = 'snag_items'");
    assert.equal(snagAudit.rows[0].n, 0, "adding columns to an existing table must not fabricate any audit history for the backfill itself");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("Defects / Snagging: new columns, indexes, helper function and trigger are idempotent across repeated re-application", async () => {
  const db = "tracker_test_snags_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const columns = await client.query(`
      select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'snag_items'
        and column_name = any($1::text[])
    `, [["assigned_to", "due_date", "action_id", "inspection_finding_id", "verified_at", "verified_by"]]);
    assert.equal(columns.rowCount, 6, "all 6 new columns must exist exactly once");

    const indexes = await client.query("select count(*)::int as n from pg_indexes where tablename = 'snag_items' and indexname like 'snag_items_%_idx'");
    assert.equal(indexes.rows[0].n, 7, "4 original named indexes plus plot_id_idx/snag_list_id_idx (external DB review, v56) plus party_idx (v61), never duplicated");

    const triggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.snag_items'::regclass and tgname like 'trg_%'");
    assert.equal(triggers.rows[0].n, 6, "[v62: + verify-party trigger; v112: + plot-tag check] item-numbering + audit + before-write + v61 party guard + v62 verify-party + v112 plot-tag check, never duplicated");

    const fn = await client.query("select count(*)::int as n from information_schema.routines where routine_schema = 'public' and routine_name = 'is_project_member_user'");
    assert.equal(fn.rows[0].n, 1, "is_project_member_user must exist exactly once after repeated re-application");

    // RLS on snag_items is deliberately UNCHANGED by this priority —
    // still member-level, still 4 policies (select/insert/update/delete).
    const policies = await client.query("select count(*)::int as n from pg_policies where tablename = 'snag_items'");
    assert.equal(policies.rows[0].n, 4, "snag_items RLS policy count must be unchanged by this priority");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

// ─── Weekly Reporting (Priority 9) ──────────────────────────────────
// weekly_reports, like snag_items before it, already existed pre-
// migration — this proves a realistic PRE-EXISTING report survives
// with its human-entered content untouched, and is given the correct,
// non-destructive default status ('draft') rather than retroactively
// becoming "issued" or gaining a fabricated system_position.

test("Weekly Reporting: an existing weekly_reports row survives the migration with its content preserved and status defaulted to draft", async () => {
  const db = "tracker_test_weekly_reports_existing_data";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, OLD_SCHEMA);
    await runSqlFile(client, SEED);

    const reportId = "99999999-0000-0000-0000-000000000002";
    const projectRow = await client.query("select id from public.projects order by name limit 1");
    const projectId = projectRow.rows[0].id;
    await client.query(
      `insert into public.weekly_reports (id, project_id, week_starting, week_ending, prepared_by, programme_status, progress_summary, created_by)
       values ($1,$2,'2025-01-13','2025-01-17','Jane Doe','on-track','Frame complete on Plot 3','11111111-1111-1111-1111-111111111111')`,
      [reportId, projectId]
    );

    const before = await client.query("select count(*)::int as n from public.weekly_reports");

    await runSqlFile(client, CURRENT_SCHEMA); // the actual migration under test

    const after = await client.query("select count(*)::int as n from public.weekly_reports");
    assert.equal(after.rows[0].n, before.rows[0].n, "the migration must not add, remove, or duplicate any weekly_reports rows");

    const report = await client.query("select * from public.weekly_reports where id = $1", [reportId]);
    assert.equal(report.rowCount, 1, "the pre-existing report's id must be preserved exactly");
    assert.equal(report.rows[0].prepared_by, "Jane Doe");
    assert.equal(report.rows[0].programme_status, "on-track");
    assert.equal(report.rows[0].progress_summary, "Frame complete on Plot 3");
    assert.equal(report.rows[0].status, "draft", "a pre-existing report must default to draft, never be retroactively marked reviewed/approved/issued");
    assert.deepEqual(report.rows[0].system_position, {}, "a pre-existing report must never be fabricated a system position");
    assert.equal(report.rows[0].position_generated_at, null);

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("Weekly Reporting: new columns, indexes, trigger, and inspection_findings.resolved_at are idempotent across repeated re-application", async () => {
  const db = "tracker_test_weekly_reports_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const columns = await client.query(`
      select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'weekly_reports'
        and column_name = any($1::text[])
    `, [["status", "system_position", "position_generated_at", "updated_at"]]);
    assert.equal(columns.rowCount, 4, "all 4 new columns must exist exactly once");

    const indexes = await client.query("select count(*)::int as n from pg_indexes where tablename = 'weekly_reports' and indexname like 'weekly_reports_%_idx'");
    assert.equal(indexes.rows[0].n, 2, "exactly 2 new named indexes on weekly_reports, never duplicated");

    const triggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.weekly_reports'::regclass and tgname like 'trg_%'");
    assert.equal(triggers.rows[0].n, 5, "exactly 5 triggers on weekly_reports (pre-existing audit + the new before-write trigger + v62 commercial-notes divert + v69 stage raise + v105 progress-snapshot capture), never duplicated");

    const fn = await client.query("select count(*)::int as n from information_schema.routines where routine_schema = 'public' and routine_name = 'valid_weekly_report_status_transition'");
    assert.equal(fn.rows[0].n, 1);

    // RLS on weekly_reports is deliberately UNCHANGED by this priority —
    // still editor-only, still 4 policies.
    const policies = await client.query("select count(*)::int as n from pg_policies where tablename = 'weekly_reports'");
    assert.equal(policies.rows[0].n, 7, "[v62: + 3 capability policies] weekly_reports RLS policy count must be unchanged by this priority");

    const resolvedAtColumn = await client.query(`
      select count(*)::int as n from information_schema.columns
      where table_schema = 'public' and table_name = 'inspection_findings' and column_name = 'resolved_at'
    `);
    assert.equal(resolvedAtColumn.rows[0].n, 1, "inspection_findings.resolved_at must exist exactly once");

    const findingTriggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.inspection_findings'::regclass and tgname like 'trg_%'");
    assert.equal(findingTriggers.rows[0].n, 2, "inspection_findings keeps exactly 2 triggers (before-write + audit) — resolved_at reused the existing before-write trigger, no new one added");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

// ─── Document Management foundation (Priority 10) ───────────────────
// drawings/specifications are NOT new — they predate this priority and
// are NOT replaced by it (see sql/schema.sql v34's own comment: their
// ids are load-bearing for pinpoint snagging). What's new is an
// ADDITIVE backfill into documents/document_revisions, run every time
// schema.sql is applied. The critical things to prove: pre-existing
// drawings/specifications rows get backfilled correctly exactly once
// (never duplicated on repeated re-application), the legacy tables and
// their rows are completely untouched by the backfill, and the old
// drawing_id foreign keys (snag_items, quality_gates) keep working
// afterwards.

test("Document Management: pre-existing specifications rows are backfilled into documents/document_revisions correctly", async () => {
  // Originally also covered a legacy `drawings` row's backfill — v74
  // (drawing pins, 19 Oct 2026) retired that v1-era table outright
  // (confirmed zero live rows before doing so; see handover/NOTES.md)
  // and replaced it with a genuinely different, versioned schema, so a
  // "pre-existing legacy drawings row" in the old shape can no longer
  // exist on a database running this schema at all — there is nothing
  // left for this test to simulate on that side. The specifications
  // backfill this test also covers is completely untouched by v74 and
  // still proven here exactly as before.
  const db = "tracker_test_documents_backfill";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, CURRENT_SCHEMA); // creates specifications/documents tables; backfill no-ops (nothing to migrate yet)

    const orgId = (await client.query("insert into public.organisations (name) values ('Backfill Org') returning id")).rows[0].id;
    const userId = "11111111-1111-1111-1111-111111111111";
    await client.query("insert into auth.users (id, email) values ($1, 'legacy@example.com') on conflict (id) do nothing", [userId]);
    const projectId = (await client.query(
      "insert into public.projects (name, org_id, created_by) values ('Legacy Site', $1, $2) returning id",
      [orgId, userId]
    )).rows[0].id;

    const specId = (await client.query(
      `insert into public.specifications (project_id, spec_name, spec_url, created_by, created_at)
       values ($1, 'House Type A Spec', 'https://example.com/storage/v1/object/public/site-photos/specifications/typea.pdf', $2, '2025-06-02')
       returning id`,
      [projectId, userId]
    )).rows[0].id;

    // Re-applying schema.sql (idempotent, additive) is the actual
    // migration event that discovers and backfills these pre-existing
    // rows — run it 3 times to prove no duplicates ever appear.
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const docs = await client.query("select * from public.documents where project_id = $1 order by document_type", [projectId]);
    assert.equal(docs.rowCount, 1, "exactly one document for the legacy specification row, never duplicated across 3 re-applications");

    const specDoc = docs.rows.find((d) => d.document_type === "specification");
    assert.equal(specDoc.title, "House Type A Spec");
    assert.equal(specDoc.doc_number, null);
    assert.equal(specDoc.status, "current");
    assert.ok(specDoc.current_revision_id, "the backfilled document must have a current revision set");

    const specRev = (await client.query("select * from public.document_revisions where id = $1", [specDoc.current_revision_id])).rows[0];
    assert.equal(specRev.storage_bucket, "site-photos", "a migrated legacy file must keep pointing at its real, already-public site-photos object, never be silently re-hosted");
    assert.equal(specRev.file_url, "https://example.com/storage/v1/object/public/site-photos/specifications/typea.pdf", "the original spec_url must be preserved byte-for-byte, unchanged");
    assert.equal(specRev.revision_number, 1);

    // The legacy table itself must be completely untouched — this is
    // an additive backfill, not a cutover.
    const specsCount = await client.query("select count(*)::int as n from public.specifications where project_id = $1", [projectId]);
    assert.equal(specsCount.rows[0].n, 1, "the original specifications row must still exist, untouched");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("Document Management: tables, indexes, triggers, RLS policies and the storage bucket are idempotent across repeated re-application", async () => {
  const db = "tracker_test_documents_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const tables = await client.query("select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name in ('documents', 'document_revisions')");
    assert.equal(tables.rows[0].n, 2);

    const docTriggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.documents'::regclass and tgname like 'trg_%'");
    assert.equal(docTriggers.rows[0].n, 2, "exactly 2 triggers on documents (before-write + audit), never duplicated");

    const revTriggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.document_revisions'::regclass and tgname like 'trg_%'");
    assert.equal(revTriggers.rows[0].n, 3, "exactly 3 triggers on document_revisions (before-insert + after-insert + audit), never duplicated");

    const docPolicies = await client.query("select count(*)::int as n from pg_policies where tablename = 'documents'");
    assert.equal(docPolicies.rows[0].n, 3, "documents has select/insert/update only, no delete policy");

    const revPolicies = await client.query("select count(*)::int as n from pg_policies where tablename = 'document_revisions'");
    assert.equal(revPolicies.rows[0].n, 2, "document_revisions has select/insert only — no update, no delete");

    const indexes = await client.query("select count(*)::int as n from pg_indexes where tablename in ('documents', 'document_revisions') and indexname like '%_idx'");
    assert.equal(indexes.rows[0].n, 6, "4 on documents (incl. v61 documents_party_idx) + 2 on document_revisions, never duplicated");

    const bucket = await client.query("select count(*)::int as n from storage.buckets where id = 'controlled-documents'");
    assert.equal(bucket.rows[0].n, 1, "the controlled-documents bucket must exist exactly once, never duplicated");

    const storagePolicies = await client.query("select count(*)::int as n from pg_policies where tablename = 'objects' and schemaname = 'storage' and policyname like '%controlled-documents%'");
    assert.equal(storagePolicies.rows[0].n, 2, "exactly 2 storage policies for controlled-documents (read + write), never duplicated");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

// ─── Programme Control foundation (Priority 11, Phase 2) ────────────
// A genuinely new concept with no legacy predecessor to migrate data
// from (unlike Documents' drawings/specifications backfill) — the
// only thing to prove here is that the schema itself (tables,
// indexes, triggers, RLS policies, the one-active-programme partial
// unique index) is idempotent across repeated re-application.

test("Programme Control: tables, indexes, triggers, RLS policies and the one-active-programme constraint are idempotent across repeated re-application", async () => {
  const db = "tracker_test_programme_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const tables = await client.query("select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name in ('programmes', 'programme_activities')");
    assert.equal(tables.rows[0].n, 2);

    const progTriggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.programmes'::regclass and tgname like 'trg_%'");
    assert.equal(progTriggers.rows[0].n, 3, "[v95: + 1 progress-recalc after-trigger] before-write + audit + the v95 recalc-on-activation/archive trigger, never duplicated");

    const actTriggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.programme_activities'::regclass and tgname like 'trg_%'");
    assert.equal(actTriggers.rows[0].n, 3, "[v95: + 1 progress-recalc after-trigger] before-write + audit + the v95 recalc-on-activity-change trigger, never duplicated");

    const progPolicies = await client.query("select count(*)::int as n from pg_policies where tablename = 'programmes'");
    assert.equal(progPolicies.rows[0].n, 6, "[v62: + 3 capability policies] programmes has select/insert/update only, no delete policy");

    const actPolicies = await client.query("select count(*)::int as n from pg_policies where tablename = 'programme_activities'");
    assert.equal(actPolicies.rows[0].n, 8, "[v62: + 4 capability policies] programme_activities has select/insert/update/delete — unlike documents, activities have no protected revision history");

    // Note: SQL LIKE's "_" is a single-character WILDCARD, not a literal
    // underscore — "%_idx" therefore also matches
    // programme_activities_external_id_uidx (its last 4 characters,
    // "uidx", satisfy "_idx" with "_" matching "u"). That's 8 genuinely
    // "*_idx"-named indexes (2 on programmes, 6 on programme_activities
    // — the 4 from Phase 2, programme_activities_action_idx added in
    // Phase 4's v37, and plot_id_idx added by the external DB review,
    // v56) plus this one incidental match, counted separately below.
    const indexes = await client.query("select count(*)::int as n from pg_indexes where tablename in ('programmes', 'programme_activities') and indexname like '%_idx'");
    assert.equal(indexes.rows[0].n, 9, "8 genuinely *_idx-named indexes (2 on programmes + 6 on programme_activities, the 6th being plot_id_idx added by the external DB review, v56) plus the incidental LIKE-wildcard match on *_uidx, never duplicated");

    const oneActiveIndex = await client.query("select count(*)::int as n from pg_indexes where tablename = 'programmes' and indexname = 'programmes_one_active_per_project'");
    assert.equal(oneActiveIndex.rows[0].n, 1, "the one-active-programme-per-project partial unique index must exist exactly once");

    const externalIdIndex = await client.query("select count(*)::int as n from pg_indexes where tablename = 'programme_activities' and indexname = 'programme_activities_external_id_uidx'");
    assert.equal(externalIdIndex.rows[0].n, 1, "the (programme_id, external_id) partial unique index must exist exactly once");

    const actionIndex = await client.query("select count(*)::int as n from pg_indexes where tablename = 'programme_activities' and indexname = 'programme_activities_action_idx'");
    assert.equal(actionIndex.rows[0].n, 1, "programme_activities_action_idx (Phase 4, v37) must exist exactly once, never duplicated across re-application");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("Programme Control: a fresh install has zero programmes/activities — there is no legacy predecessor to backfill from, unlike Documents' drawings/specifications", async () => {
  const db = "tracker_test_programme_no_backfill";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, CURRENT_SCHEMA);

    const programmes = await client.query("select count(*)::int as n from public.programmes");
    assert.equal(programmes.rows[0].n, 0);
    const activities = await client.query("select count(*)::int as n from public.programme_activities");
    assert.equal(activities.rows[0].n, 0);

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

// ─── RFI-1 (v51) ────────────────────────────────────────────────────

test("RFI-1: rfis/rfi_evidence_links tables, indexes, triggers and RLS policies are idempotent across repeated re-application", async () => {
  const db = "tracker_test_rfi_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const tables = await client.query("select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name in ('rfis', 'rfi_evidence_links')");
    assert.equal(tables.rows[0].n, 2);

    const rfisTriggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.rfis'::regclass and tgname like 'trg_%'");
    assert.equal(rfisTriggers.rows[0].n, 3, "[v62: + company default trigger] exactly 2 triggers on rfis (before-write + audit), never duplicated");

    const evidenceTriggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.rfi_evidence_links'::regclass and tgname like 'trg_%'");
    assert.equal(evidenceTriggers.rows[0].n, 2, "exactly 2 triggers on rfi_evidence_links (before-write + audit), never duplicated");

    const rfisPolicies = await client.query("select count(*)::int as n from pg_policies where tablename = 'rfis'");
    assert.equal(rfisPolicies.rows[0].n, 6, "[v62: + 3 company policies] select/insert/update only, no delete policy");

    const evidencePolicies = await client.query("select count(*)::int as n from pg_policies where tablename = 'rfi_evidence_links'");
    assert.equal(evidencePolicies.rows[0].n, 6, "[v62: + 2 company policies + 1 restrictive evidence policy] select/insert/delete only, no update policy");

    const rfisIndexes = await client.query("select count(*)::int as n from pg_indexes where tablename = 'rfis' and indexname like '%_idx'");
    assert.equal(rfisIndexes.rows[0].n, 6, "[v62: + rfis_party_idx] never duplicated across re-application");

    const evidenceIndexes = await client.query("select count(*)::int as n from pg_indexes where tablename = 'rfi_evidence_links' and indexname like '%_idx'");
    assert.equal(evidenceIndexes.rows[0].n, 4, "never duplicated across re-application");

    const uniqueConstraint = await client.query(
      `select count(*)::int as n from pg_constraint where conrelid = 'public.rfis'::regclass and contype = 'u' and conname = 'rfis_project_reference_unique'`
    );
    assert.equal(uniqueConstraint.rows[0].n, 1, "the reference-numbering safety-net unique constraint must exist exactly once, never duplicated");

    const checkConstraints = await client.query(
      `select count(*)::int as n from pg_constraint where conrelid = 'public.rfi_evidence_links'::regclass and contype = 'c'`
    );
    assert.equal(checkConstraints.rows[0].n, 2, "source_type allow-list + per-type shape constraints, never duplicated");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("RFI-1: a fresh install has zero RFIs — there is no legacy predecessor to backfill from", async () => {
  const db = "tracker_test_rfi_no_backfill";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, CURRENT_SCHEMA);

    const rfis = await client.query("select count(*)::int as n from public.rfis");
    assert.equal(rfis.rows[0].n, 0);
    const links = await client.query("select count(*)::int as n from public.rfi_evidence_links");
    assert.equal(links.rows[0].n, 0);

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("RFI-1: existing weekly_reports rows (pre-dating photo-id normalisation) survive the migration untouched", async () => {
  const db = "tracker_test_rfi_weekly_reports_survive";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, OLD_SCHEMA);
    await runSqlFile(client, SEED);

    const projectRow = await client.query("select id from public.projects order by name limit 1");
    const reportId = "88888888-0000-0000-0000-000000000001";
    await client.query(
      `insert into public.weekly_reports (id, project_id, week_starting, week_ending, photos, created_by)
       values ($1,$2,'2025-01-06','2025-01-10', $3::jsonb, '11111111-1111-1111-1111-111111111111')`,
      [reportId, projectRow.rows[0].id, JSON.stringify([{ url: "https://example.com/pre-existing.jpg", caption: "Before RFI-1 existed" }])]
    );

    await runSqlFile(client, CURRENT_SCHEMA); // the actual migration under test

    const report = await client.query("select photos from public.weekly_reports where id = $1", [reportId]);
    assert.equal(report.rowCount, 1, "the pre-existing report must survive the migration");
    assert.equal(report.rows[0].photos[0].url, "https://example.com/pre-existing.jpg", "the migration itself must never touch existing photo data (normalisation only happens on the report's own next save, not as part of applying the migration)");
    assert.equal(report.rows[0].photos[0].caption, "Before RFI-1 existed");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("v52: snag_photos table, indexes, trigger, RLS policies and the snag_items status/review_note additions are idempotent across repeated re-application", async () => {
  const db = "tracker_test_snag_photos_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const tables = await client.query("select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name = 'snag_photos'");
    assert.equal(tables.rows[0].n, 1);

    const triggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.snag_photos'::regclass and tgname like 'trg_%'");
    assert.equal(triggers.rows[0].n, 1, "exactly 1 trigger (before-write, project_id derivation) — no audit trigger, matching inspection_finding_photos' own deliberate exclusion from audit logging (both tables do now have their own real before-write trigger, just never an audit one)");

    const policies = await client.query("select count(*)::int as n from pg_policies where tablename = 'snag_photos'");
    assert.equal(policies.rows[0].n, 3, "select/insert/delete only, no update policy, never duplicated across re-application");

    const indexes = await client.query("select count(*)::int as n from pg_indexes where tablename = 'snag_photos' and indexname like '%_idx'");
    assert.equal(indexes.rows[0].n, 3, "2 original plus project_id_idx (external DB review, v56), never duplicated across re-application");

    const kindCheck = await client.query(
      `select count(*)::int as n from pg_constraint where conrelid = 'public.snag_photos'::regclass and contype = 'c' and conname = 'snag_photos_kind_check'`
    );
    assert.equal(kindCheck.rows[0].n, 1, "the problem/completion kind constraint must exist exactly once, never duplicated");

    const statusCheck = await client.query(
      `select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'public.snag_items'::regclass and conname = 'snag_items_status_check'`
    );
    assert.match(statusCheck.rows[0].def, /pending_review/, "the widened status constraint (adding pending_review) must be the one actually in effect after repeated re-application, not a stale duplicate");

    const reviewNoteColumn = await client.query(
      `select count(*)::int as n from information_schema.columns where table_schema = 'public' and table_name = 'snag_items' and column_name = 'review_note'`
    );
    assert.equal(reviewNoteColumn.rows[0].n, 1);

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("v52: a fresh install has zero snag_photos — there is no legacy predecessor to backfill from", async () => {
  const db = "tracker_test_snag_photos_no_backfill";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, CURRENT_SCHEMA);

    const photos = await client.query("select count(*)::int as n from public.snag_photos");
    assert.equal(photos.rows[0].n, 0);

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

// ─── v88: drawing_pins.drawing_id (multi-assign pin isolation) ──────
// A fresh install has zero drawing_pins, so the backfill DO block is a
// correct no-op every time — the only thing to prove at this
// (schema-shape) level is that the column/index/trigger are idempotent
// across repeated re-application. The backfill's own resolution logic
// (prefer non-superseded, then plot/block match, then most recent
// assigned_at) and the trigger's new drawing_id checks are exercised
// directly against real data in tests/database/v74_drawing_pins.test.mjs.

test("v88: drawing_pins.drawing_id is NOT NULL, indexed, and the extended before-insert trigger is idempotent across repeated re-application", async () => {
  const db = "tracker_test_v88_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const column = await client.query(`
      select is_nullable from information_schema.columns
      where table_schema = 'public' and table_name = 'drawing_pins' and column_name = 'drawing_id'
    `);
    assert.equal(column.rowCount, 1, "drawing_id must exist exactly once after repeated re-application");
    assert.equal(column.rows[0].is_nullable, "NO", "drawing_id must end up NOT NULL");

    const index = await client.query("select count(*)::int as n from pg_indexes where tablename = 'drawing_pins' and indexname = 'drawing_pins_drawing_idx'");
    assert.equal(index.rows[0].n, 1, "drawing_pins_drawing_idx must exist exactly once, never duplicated");

    const triggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.drawing_pins'::regclass and tgname = 'trg_drawing_pins_before_insert'");
    assert.equal(triggers.rows[0].n, 1, "re-applying create or replace function must never duplicate the trigger itself");

    const fnBody = await client.query("select pg_get_functiondef(oid) as def from pg_catalog.pg_proc where proname = 'drawing_pins_before_insert'");
    assert.match(fnBody.rows[0].def, /drawing_id is required/, "the live function must be the v88 body, not a stale pre-v88 one");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("v88: a fresh install's backfill is a correct no-op — zero drawing_pins means nothing to backfill, and no error is raised", async () => {
  const db = "tracker_test_v88_no_backfill";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, CURRENT_SCHEMA); // throws if the backfill DO block errors on an empty table

    const pins = await client.query("select count(*)::int as n from public.drawing_pins");
    assert.equal(pins.rows[0].n, 0);

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

// ─── v91: platform_admins + is_platform_admin() ─────────────────────
// A fresh install has zero platform_admins — there is no legacy
// predecessor and no backfill; the only thing to prove at this
// (schema-shape) level is idempotency across repeated re-application.
// The authorization behaviour itself (stranger/org-admin refused,
// platform admin allowed) is proven directly in
// tests/security/v91_platform_admin_authz.test.mjs.

test("v91: platform_admins, is_platform_admin(), and the interest_signups SELECT policy are idempotent across repeated re-application", async () => {
  const db = "tracker_test_v91_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const tables = await client.query("select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name = 'platform_admins'");
    assert.equal(tables.rows[0].n, 1);

    const fn = await client.query("select count(*)::int as n from information_schema.routines where routine_schema = 'public' and routine_name = 'is_platform_admin'");
    assert.equal(fn.rows[0].n, 1, "is_platform_admin must exist exactly once after repeated re-application");

    const policies = await client.query("select count(*)::int as n from pg_policies where tablename = 'platform_admins'");
    assert.equal(policies.rows[0].n, 0, "platform_admins keeps zero policies — service_role/table-owner only, by design");

    const interestPolicies = await client.query("select count(*)::int as n from pg_policies where tablename = 'interest_signups' and policyname = 'platform admins read interest_signups'");
    assert.equal(interestPolicies.rows[0].n, 1, "the new SELECT policy on interest_signups must exist exactly once, never duplicated");

    const grant = await client.query(`select has_table_privilege('authenticated', 'public.interest_signups', 'select') as can_select`);
    assert.equal(grant.rows[0].can_select, true);

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

// v95: Programme-driven progress — the behaviour itself (issue raises
// percent, never lowers; progress_source editor-only; recalc fallback)
// is proven directly in tests/database/v95_programme_driven_progress.test.mjs.
// The only thing checked at this schema-shape level is idempotency.
test("v95: progress_source column, its guard/recalc triggers, and the new SECURITY DEFINER functions are idempotent across repeated re-application", async () => {
  const db = "tracker_test_v95_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const col = await client.query("select count(*)::int as n from information_schema.columns where table_schema = 'public' and table_name = 'projects' and column_name = 'progress_source'");
    assert.equal(col.rows[0].n, 1, "projects.progress_source must exist exactly once");

    const checkConstraints = await client.query("select count(*)::int as n from pg_constraint where conname = 'projects_progress_source_check'");
    assert.equal(checkConstraints.rows[0].n, 1, "the progress_source CHECK constraint must not be duplicated across re-applications");

    for (const fn of ["compute_programme_complete_pct", "raise_programme_activity_from_report", "projects_v95_progress_source_after", "programme_activities_v95_progress_after", "programmes_v95_progress_after"]) {
      const r = await client.query("select count(*)::int as n from information_schema.routines where routine_schema = 'public' and routine_name = $1", [fn]);
      assert.equal(r.rows[0].n, 1, `${fn} must exist exactly once after repeated re-application`);
    }

    for (const trg of [["trg_projects_v95_progress_source_after", "projects"], ["trg_programme_activities_v95_progress_after", "programme_activities"], ["trg_programmes_v95_progress_after", "programmes"]]) {
      const r = await client.query("select count(*)::int as n from pg_trigger t join pg_class c on c.oid = t.tgrelid where t.tgname = $1 and c.relname = $2 and not t.tgisinternal", trg);
      assert.equal(r.rows[0].n, 1, `${trg[0]} on ${trg[1]} must exist exactly once, not once per re-application`);
    }

    const grants = await client.query(`
      select routine_name, grantee from information_schema.role_routine_grants
      where routine_schema = 'public' and grantee in ('anon', 'authenticated')
        and routine_name in ('compute_programme_complete_pct', 'raise_programme_activity_from_report', 'recalc_project_progress', 'apply_weekly_report_progress', 'projects_v95_progress_source_after', 'programme_activities_v95_progress_after', 'programmes_v95_progress_after')
    `);
    assert.equal(grants.rowCount, 0, "none of the new/extended SECURITY DEFINER functions should be directly callable by anon or authenticated");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

// v98: Early warning reasons — the lock/RLS behaviour itself is proven
// directly in tests/database/v98_early_warning_notes.test.mjs. The only
// thing checked at this schema-shape level is idempotency.
test("v98: weekly_reports.early_warning_notes is idempotent across repeated re-application", async () => {
  const db = "tracker_test_v98_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const col = await client.query(`
      select data_type, column_default, is_nullable from information_schema.columns
      where table_schema = 'public' and table_name = 'weekly_reports' and column_name = 'early_warning_notes'
    `);
    assert.equal(col.rowCount, 1, "early_warning_notes must exist exactly once after repeated re-application");
    assert.equal(col.rows[0].data_type, "jsonb");
    assert.equal(col.rows[0].is_nullable, "NO");
    assert.match(col.rows[0].column_default, /'\{\}'::jsonb/);

    // RLS/trigger counts on weekly_reports are deliberately UNCHANGED by
    // v98 — a plain column needs no policy or trigger of its own; both
    // already cover any new column via the existing whole-row checks.
    // (The count itself has since grown from 4 to 5 — v105 added its own
    // progress-snapshot trigger to this table — but v98 still adds none.)
    const triggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.weekly_reports'::regclass and tgname like 'trg_%'");
    assert.equal(triggers.rows[0].n, 5, "v98 adds zero triggers to weekly_reports — same 5 as before (pre-existing audit + before-write + v62 commercial-notes divert + v69 stage raise + v105 progress-snapshot capture)");

    const policies = await client.query("select count(*)::int as n from pg_policies where tablename = 'weekly_reports'");
    assert.equal(policies.rows[0].n, 7, "v98 adds zero RLS policies to weekly_reports — same 7 as before");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

// v99: Exclude programme rows from progress — the auto-tick rule, its
// manual-override-always-wins guarantee, RLS, and SQL/JS parity are
// all proven directly in tests/database/v99_exclude_programme_rows_from_progress.test.mjs.
// The only thing checked at this schema-shape level is idempotency.
test("v99: programme_activities.exclude_from_progress[_source], apply_programme_auto_exclude(), and the extended trigger/function are idempotent across repeated re-application", async () => {
  const db = "tracker_test_v99_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const columns = await client.query(`
      select column_name, data_type, is_nullable from information_schema.columns
      where table_schema = 'public' and table_name = 'programme_activities'
        and column_name in ('exclude_from_progress', 'exclude_from_progress_source')
      order by column_name
    `);
    assert.equal(columns.rowCount, 2, "both new columns must exist exactly once after repeated re-application");
    assert.equal(columns.rows[0].column_name, "exclude_from_progress");
    assert.equal(columns.rows[0].data_type, "boolean");
    assert.equal(columns.rows[0].is_nullable, "NO");
    assert.equal(columns.rows[1].column_name, "exclude_from_progress_source");
    assert.equal(columns.rows[1].data_type, "text");
    assert.equal(columns.rows[1].is_nullable, "YES");

    const checkConstraint = await client.query(`
      select count(*)::int as n from pg_constraint
      where conrelid = 'public.programme_activities'::regclass and conname = 'programme_activities_exclude_source_check'
    `);
    assert.equal(checkConstraint.rows[0].n, 1, "the exclude_from_progress_source CHECK constraint must not be duplicated across re-applications");

    const fn = await client.query("select count(*)::int as n from information_schema.routines where routine_schema = 'public' and routine_name = 'apply_programme_auto_exclude'");
    assert.equal(fn.rows[0].n, 1, "apply_programme_auto_exclude must exist exactly once after repeated re-application");

    // v99 adds ZERO new triggers/policies to programme_activities — it
    // only extends the existing trg_programme_activities_v95_progress_after
    // function body (same name, same attachment) and adds a plain,
    // never-granted helper function — so the Programme Control
    // foundation's own trigger/policy counts (asserted elsewhere in
    // this file) stay exactly as they already were.
    const actTriggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.programme_activities'::regclass and tgname like 'trg_%'");
    assert.equal(actTriggers.rows[0].n, 3, "v99 adds zero triggers to programme_activities — same 3 as before");

    const grants = await client.query(`
      select routine_name, grantee from information_schema.role_routine_grants
      where routine_schema = 'public' and grantee in ('anon', 'authenticated')
        and routine_name in ('apply_programme_auto_exclude', 'compute_programme_complete_pct', 'programme_activities_v95_progress_after')
    `);
    assert.equal(grants.rowCount, 0, "none of the new/extended SECURITY DEFINER functions should be directly callable by anon or authenticated");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

// v100: Programme revision record — the transactional-write guarantee,
// the "project members can read, nobody can write" RLS shape, and
// payload correctness are all proven directly in
// tests/database/v100_programme_import_runs.test.mjs. The only thing
// checked at this schema-shape level is idempotency.
test("v100: programme_import_runs table, its RLS, and the extended import_programme_activities() are idempotent across repeated re-application", async () => {
  const db = "tracker_test_v100_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const table = await client.query(`
      select table_name from information_schema.tables
      where table_schema = 'public' and table_name = 'programme_import_runs'
    `);
    assert.equal(table.rowCount, 1, "programme_import_runs must exist exactly once after repeated re-application");

    const columns = await client.query(`
      select column_name, data_type, is_nullable from information_schema.columns
      where table_schema = 'public' and table_name = 'programme_import_runs'
      order by column_name
    `);
    const byName = Object.fromEntries(columns.rows.map((r) => [r.column_name, r]));
    // 12, not 11 — v101 later added its own percent_raised_count to
    // this same table (see that migration's own idempotency test);
    // the real thing this count still guards is "never duplicated".
    assert.equal(columns.rowCount, 12, "no column must be duplicated across re-applications");
    assert.equal(byName.changes.data_type, "jsonb");
    assert.equal(byName.changes.is_nullable, "NO");
    assert.equal(byName.imported_at.data_type, "timestamp with time zone");

    const rls = await client.query(`
      select relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = 'programme_import_runs'
    `);
    assert.equal(rls.rows[0].relrowsecurity, true, "RLS must be enabled");

    const policies = await client.query(`
      select policyname, cmd, qual from pg_policies where tablename = 'programme_import_runs'
    `);
    assert.equal(policies.rowCount, 1, "exactly one policy must exist, never duplicated — a SELECT policy and nothing else");
    assert.equal(policies.rows[0].cmd, "SELECT", "the only policy must be for SELECT — no insert/update/delete policy exists, matching the audit_log pattern, so authenticated gets no write path at all");
    assert.equal(policies.rows[0].policyname, "editors read programme_import_runs");
    // Must match programme_activities' own read boundary (editor OR a
    // party holding programme_read/programme_write) — NOT plain project
    // membership, which would let a snagging-only member read every
    // task name/date change through this table. Checked against the
    // policy's own stored expression, not just its name, so a future
    // edit that renames the policy but reverts the predicate still fails.
    assert.match(policies.rows[0].qual, /is_project_editor/, "must gate on project-editor status");
    assert.match(policies.rows[0].qual, /party_cap_projects\('programme_read'/, "must also admit a party with programme_read");
    assert.match(policies.rows[0].qual, /party_cap_projects\('programme_write'/, "must also admit a party with programme_write");
    assert.doesNotMatch(policies.rows[0].qual, /is_project_member/, "must NOT fall back to plain project membership");

    const indexes = await client.query(`
      select indexname from pg_indexes where tablename = 'programme_import_runs'
    `);
    assert.ok(indexes.rowCount >= 3, "the primary key plus the two lookup indexes must all exist exactly once");

    const fn = await client.query(`
      select routine_name from information_schema.routines
      where routine_schema = 'public' and routine_name = 'import_programme_activities'
    `);
    assert.equal(fn.rowCount, 1, "import_programme_activities must still exist exactly once (create or replace, not a duplicate)");

    // v100 adds ZERO new triggers/policies to programme_activities or
    // programmes — it only extends import_programme_activities()'s own
    // body and adds a brand-new table, so those tables' own
    // trigger/policy counts (asserted elsewhere in this file) must stay
    // exactly as they already were.
    const actTriggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.programme_activities'::regclass and tgname like 'trg_%'");
    assert.equal(actTriggers.rows[0].n, 3, "v100 adds zero triggers to programme_activities — same 3 as before v99/v100");

    const actPolicies = await client.query("select count(*)::int as n from pg_policies where tablename = 'programme_activities'");
    const progPolicies = await client.query("select count(*)::int as n from pg_policies where tablename = 'programmes'");
    assert.ok(actPolicies.rows[0].n > 0 && progPolicies.rows[0].n > 0, "sanity check: these tables keep their own pre-existing policies untouched");

    const grants = await client.query(`
      select routine_name, grantee from information_schema.role_routine_grants
      where routine_schema = 'public' and grantee in ('anon', 'authenticated')
        and routine_name = 'import_programme_activities'
    `);
    assert.ok(grants.rows.some((g) => g.grantee === "authenticated"), "authenticated must be able to call the RPC itself");
    assert.equal(grants.rows.filter((g) => g.grantee === "authenticated").length, 1, "the repeated grant statement in the v100 block must never duplicate the grant");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

// v101: Summary rows and % complete — the raise-only rule, RLS/
// authorization and summary-exclusion are all proven directly in
// tests/database/v101_summary_rows_percent_complete.test.mjs. The
// only thing checked at this schema-shape level is idempotency.
test("v101: programme_activities.is_summary, programme_import_runs.percent_raised_count, and the extended compute/trigger/import functions are idempotent across repeated re-application", async () => {
  const db = "tracker_test_v101_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const col1 = await client.query(`
      select data_type, column_default, is_nullable from information_schema.columns
      where table_schema = 'public' and table_name = 'programme_activities' and column_name = 'is_summary'
    `);
    assert.equal(col1.rowCount, 1, "is_summary must exist exactly once after repeated re-application");
    assert.equal(col1.rows[0].data_type, "boolean");
    assert.equal(col1.rows[0].is_nullable, "NO");
    assert.match(col1.rows[0].column_default, /false/);

    const col2 = await client.query(`
      select data_type, is_nullable from information_schema.columns
      where table_schema = 'public' and table_name = 'programme_import_runs' and column_name = 'percent_raised_count'
    `);
    assert.equal(col2.rowCount, 1, "percent_raised_count must exist exactly once after repeated re-application");
    assert.equal(col2.rows[0].data_type, "integer");
    assert.equal(col2.rows[0].is_nullable, "NO");

    const fn = await client.query("select count(*)::int as n from information_schema.routines where routine_schema = 'public' and routine_name = 'import_programme_activities'");
    assert.equal(fn.rows[0].n, 1, "import_programme_activities must still exist exactly once (create or replace, not a duplicate)");

    // v101 adds ZERO new triggers/policies anywhere — it only extends
    // compute_programme_complete_pct()'s and programme_activities_v95_
    // progress_after()'s own bodies (same names, same attachments) and
    // import_programme_activities()'s own body, and adds two plain
    // columns — so every pre-existing trigger/policy count elsewhere
    // in this file must stay exactly as it already was.
    const actTriggers = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.programme_activities'::regclass and tgname like 'trg_%'");
    assert.equal(actTriggers.rows[0].n, 3, "v101 adds zero triggers to programme_activities — same 3 as before v99/v100/v101");

    const runPolicies = await client.query("select count(*)::int as n from pg_policies where tablename = 'programme_import_runs'");
    assert.equal(runPolicies.rows[0].n, 1, "v101 adds zero policies to programme_import_runs — still just the one SELECT policy");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("v105: progress_snapshots table, its RLS, trigger and capture function are idempotent across repeated re-application", async () => {
  const db = "tracker_test_v105_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }

    const tbl = await client.query(`
      select count(*)::int as n from information_schema.tables
      where table_schema = 'public' and table_name = 'progress_snapshots'
    `);
    assert.equal(tbl.rows[0].n, 1, "progress_snapshots must exist exactly once after repeated re-application");

    const uniq = await client.query(`
      select count(*)::int as n from pg_constraint
      where conrelid = 'public.progress_snapshots'::regclass and contype = 'u'
    `);
    assert.equal(uniq.rows[0].n, 1, "exactly one UNIQUE constraint — on weekly_report_id, not duplicated");

    const fn1 = await client.query("select count(*)::int as n from information_schema.routines where routine_schema = 'public' and routine_name = 'capture_progress_snapshot'");
    assert.equal(fn1.rows[0].n, 1, "capture_progress_snapshot must still exist exactly once (create or replace, not a duplicate)");

    const fn2 = await client.query("select count(*)::int as n from information_schema.routines where routine_schema = 'public' and routine_name = 'weekly_reports_v105_progress_snapshot'");
    assert.equal(fn2.rows[0].n, 1, "the trigger function must still exist exactly once");

    const trg = await client.query("select count(*)::int as n from pg_trigger where tgrelid = 'public.weekly_reports'::regclass and tgname = 'trg_weekly_reports_zz_v105_progress_snapshot'");
    assert.equal(trg.rows[0].n, 1, "the trigger on weekly_reports must be attached exactly once");

    const policies = await client.query("select count(*)::int as n from pg_policies where tablename = 'progress_snapshots'");
    assert.equal(policies.rows[0].n, 2, "exactly two policies — editors + v105-parties SELECT, mirroring internal_milestones' own two-policy read rule, not duplicated across the 3 re-applications");

    const grants = await client.query(`
      select has_table_privilege('authenticated', 'public.progress_snapshots', 'insert') as can_insert,
             has_table_privilege('authenticated', 'public.progress_snapshots', 'select') as can_select,
             has_table_privilege('anon', 'public.progress_snapshots', 'select') as anon_can_select
    `);
    assert.equal(grants.rows[0].can_insert, false, "authenticated must never have insert on progress_snapshots — only the trigger writes");
    assert.equal(grants.rows[0].can_select, true, "authenticated keeps select — RLS does the real filtering");
    assert.equal(grants.rows[0].anon_can_select, false, "anon has nothing here at all");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

// v108: live schema drift clean-up — the drift reproduction and the
// access rules themselves are proven in
// tests/database/v108_live_drift_cleanup.test.mjs. Here: idempotency, and
// that re-running schema.sql never brings back the original-schema
// policies or the "editors delete drawings" policy v74 retired.
test("v108: the live-drift clean-up block is idempotent across repeated re-application", async () => {
  const db = "tracker_test_v108_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }
    await runSqlFile(client, path.join(__dirname, "../../sql/migrations/v108_live_drift_cleanup.sql"));
    await runSqlFile(client, path.join(__dirname, "../../sql/migrations/v108_live_drift_cleanup.sql"));

    const legacy = await client.query(`
      select policyname from pg_policies where schemaname = 'public' and policyname = any($1::text[])
    `, [[
      "members read weekly_reports", "members insert weekly_reports", "members update weekly_reports", "members delete weekly_reports",
      "members read commercial_items", "members insert commercial_items", "members update commercial_items", "members delete commercial_items",
      "members read blocks", "members insert blocks", "members update blocks", "members delete blocks",
      "members read quality_gates", "members insert quality_gates", "members update quality_gates", "members delete quality_gates",
      "members read handover_documents", "members insert handover_documents", "members update handover_documents", "members delete handover_documents",
      "members read monthly_reports", "members insert monthly_reports", "members delete monthly_reports",
      "members insert plots", "members update plots", "members delete plots",
      "members insert snag_lists", "members update snag_lists", "members delete snag_lists",
      "members update projects", "members read project_members", "authenticated insert projects",
    ]]);
    assert.deepEqual(legacy.rows, [], "none of the 32 original-schema policies survive repeated re-application");

    const drawingsDelete = await client.query("select count(*)::int as n from pg_policies where schemaname = 'public' and tablename = 'drawings' and cmd = 'DELETE'");
    assert.equal(drawingsDelete.rows[0].n, 0, "drawings stay archive-only (v74) even after schema.sql re-runs");

    const snagPolicies = await client.query("select count(*)::int as n from pg_policies where tablename = 'snag_items' and policyname like 'members % snag_items'");
    assert.equal(snagPolicies.rows[0].n, 4, "exactly the four members snag_items policies, not duplicated");

    const fns = await client.query(`
      select bool_or(has_function_privilege(r, f, 'EXECUTE')) as any_role
      from unnest(array['anon', 'authenticated', 'public']) r,
           unnest(array['public.join_project_by_invite(text)', 'public.regenerate_invite_code(uuid)', 'public.revoke_invite_code(uuid)']) f
    `);
    assert.equal(fns.rows[0].any_role, false, "the retired invite functions stay closed to every client role");

    const member = await client.query("select prosrc from pg_proc where oid = 'public.is_project_member(uuid)'::regprocedure");
    assert.match(member.rows[0].prosrc, /organisation_members/, "is_project_member keeps the company-membership check");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("v109: get_unattached_diary_entries() stays a single security definer function with the same grants across repeated re-application", async () => {
  const db = "tracker_test_v109_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }
    await runSqlFile(client, path.join(__dirname, "../../sql/migrations/v109_diary_picker_author_email_text.sql"));

    const fns = await client.query(`
      select p.prosecdef, p.proconfig, pg_get_functiondef(p.oid) as def,
             has_function_privilege('authenticated', p.oid, 'execute') as auth_exec,
             has_function_privilege('anon', p.oid, 'execute') as anon_exec
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'get_unattached_diary_entries'
    `);
    assert.equal(fns.rowCount, 1, "exactly one get_unattached_diary_entries, never an overload");
    assert.equal(fns.rows[0].prosecdef, true);
    assert.deepEqual(fns.rows[0].proconfig, ["search_path=public"]);
    assert.match(fns.rows[0].def, /u\.email::text/, "the v109 cast must be the definition that wins");
    assert.equal(fns.rows[0].auth_exec, true);
    assert.equal(fns.rows[0].anon_exec, false);

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("v110: the weekly_reports delete policy stays a single status-guarded policy across repeated re-application", async () => {
  const db = "tracker_test_v110_idempotent";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }
    const migration = path.join(__dirname, "../../sql/migrations/v110_weekly_reports_locked_delete.sql");
    await runSqlFile(client, migration);
    await runSqlFile(client, migration);

    const { rows } = await client.query("select policyname, qual from pg_policies where schemaname = 'public' and tablename = 'weekly_reports' and cmd = 'DELETE'");
    assert.equal(rows.length, 1, "exactly one delete policy — never a leftover permissive one OR'd alongside");
    assert.equal(rows[0].policyname, "editors delete weekly_reports");
    assert.match(rows[0].qual, /is_project_editor\(project_id\)/);
    assert.match(rows[0].qual, /'approved'/);
    assert.match(rows[0].qual, /'issued'/);

    // The standalone file and the schema.sql v110 section carry the same statements.
    const fs = await import("node:fs");
    const body = (txt) => txt.slice(txt.indexOf("drop policy if exists \"authenticated delete weekly_reports\""));
    const schemaTxt = fs.readFileSync(CURRENT_SCHEMA, "utf8");
    // startsWith, not equal: later sections (v111+) follow it in schema.sql.
    const migBody = body(fs.readFileSync(migration, "utf8"));
    assert.ok(body(schemaTxt.slice(schemaTxt.indexOf("-- v110 ADDITIONS"))).startsWith(migBody), "schema.sql's v110 section carries the migration's statements verbatim");

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("v111: inspection finding photo tags (columns, plot index, before-write trigger) stay single across repeated re-application", async () => {
  const db = "tracker_test_v111_idempotent";
  await createTestDatabase(db);
  const client = adminClient(db);
  await client.connect();
  try {
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }
    const migration = path.join(__dirname, "../../sql/migrations/v111_inspection_finding_photo_tags.sql");
    await runSqlFile(client, migration);
    await runSqlFile(client, migration);

    const cols = await client.query("select column_name, data_type from information_schema.columns where table_schema = 'public' and table_name = 'inspection_finding_photos' and column_name in ('description', 'plot_id') order by 1");
    assert.deepEqual(cols.rows, [{ column_name: "description", data_type: "text" }, { column_name: "plot_id", data_type: "uuid" }]);
    const fks = await client.query("select count(*)::int n from pg_constraint where conrelid = 'public.inspection_finding_photos'::regclass and contype = 'f' and pg_get_constraintdef(oid) like 'FOREIGN KEY (plot_id)%'");
    assert.equal(fks.rows[0].n, 1, "exactly one plot_id FK, never duplicated");
    const idx = await client.query("select count(*)::int n from pg_indexes where schemaname = 'public' and indexname = 'inspection_finding_photos_plot_idx'");
    assert.equal(idx.rows[0].n, 1);
    const trg = await client.query("select count(*)::int n from pg_trigger where tgrelid = 'public.inspection_finding_photos'::regclass and not tgisinternal");
    assert.equal(trg.rows[0].n, 1, "one before-write trigger, never duplicated");
    const fn = await client.query("select prosecdef, proconfig, has_function_privilege('authenticated', oid, 'execute') auth_exec, has_function_privilege('anon', oid, 'execute') anon_exec from pg_proc where proname = 'inspection_finding_photos_before_write'");
    assert.equal(fn.rows.length, 1);
    assert.equal(fn.rows[0].prosecdef, true);
    assert.deepEqual(fn.rows[0].proconfig, ["search_path=public"]);
    assert.equal(fn.rows[0].auth_exec, false);
    assert.equal(fn.rows[0].anon_exec, false);

    // The standalone file and schema.sql's v111 section carry the same statements.
    const fs = await import("node:fs");
    const body = (txt) => txt.slice(txt.indexOf("alter table public.inspection_finding_photos add column if not exists description"));
    const schemaTxt = fs.readFileSync(CURRENT_SCHEMA, "utf8");
    assert.ok(body(schemaTxt.slice(schemaTxt.indexOf("-- v111 ADDITIONS"))).startsWith(body(fs.readFileSync(migration, "utf8")).trimEnd()));
  } finally {
    await client.end();
    await dropTestDatabase(db);
  }
});

test("v112: block snag lists (block_id column + FK, plot-or-block check, plain block_id index, both triggers) stay single across repeated re-application", async () => {
  const db = "tracker_test_v112_idempotent";
  await createTestDatabase(db);
  const client = adminClient(db);
  await client.connect();
  try {
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }
    const migration = path.join(__dirname, "../../sql/migrations/v112_block_snag_lists.sql");
    await runSqlFile(client, migration);
    await runSqlFile(client, migration);

    const cols = await client.query("select data_type, is_nullable from information_schema.columns where table_schema = 'public' and table_name = 'snag_lists' and column_name = 'block_id'");
    assert.deepEqual(cols.rows, [{ data_type: "uuid", is_nullable: "YES" }]);
    const fks = await client.query("select pg_get_constraintdef(oid) def from pg_constraint where conrelid = 'public.snag_lists'::regclass and contype = 'f' and pg_get_constraintdef(oid) like 'FOREIGN KEY (block_id)%'");
    assert.equal(fks.rows.length, 1, "exactly one block_id FK, never duplicated");
    assert.match(fks.rows[0].def, /REFERENCES blocks\(id\) ON DELETE CASCADE/);
    const checks = await client.query("select count(*)::int n from pg_constraint where conrelid = 'public.snag_lists'::regclass and conname = 'snag_lists_plot_or_block_check'");
    assert.equal(checks.rows[0].n, 1);
    const idx = await client.query("select indexname, indexdef from pg_indexes where schemaname = 'public' and tablename = 'snag_lists' and indexdef like '%(block_id)%'");
    assert.deepEqual(idx.rows.map((r) => r.indexname), ["snag_lists_block_id_idx"], "one plain block_id index; several lists per block are allowed, so no unique index");
    assert.doesNotMatch(idx.rows[0].indexdef, /UNIQUE/);
    const listTrg = await client.query("select count(*)::int n from pg_trigger where tgrelid = 'public.snag_lists'::regclass and tgname = 'trg_snag_lists_scope_check'");
    assert.equal(listTrg.rows[0].n, 1);
    const itemTrg = await client.query("select count(*)::int n from pg_trigger where tgrelid = 'public.snag_items'::regclass and tgname = 'trg_snag_items_plot_tag_check'");
    assert.equal(itemTrg.rows[0].n, 1);
    const fns = await client.query("select proname, prosecdef, proconfig, has_function_privilege('authenticated', oid, 'execute') auth_exec, has_function_privilege('anon', oid, 'execute') anon_exec from pg_proc where proname in ('snag_lists_scope_check', 'snag_items_plot_tag_check') order by proname");
    assert.deepEqual(fns.rows.map((r) => [r.proname, r.prosecdef, r.proconfig, r.auth_exec, r.anon_exec]), [
      ["snag_items_plot_tag_check", true, ["search_path=public"], false, false],
      ["snag_lists_scope_check", false, ["search_path=public"], false, false],
    ], "the item check is SECURITY DEFINER (a company user can't yet read the list it's adding to); the list check isn't — editors can already read their own blocks/plots");
    const pols = await client.query("select count(*)::int n from pg_policies where schemaname = 'public' and tablename in ('snag_lists', 'snag_items')");
    assert.equal(pols.rows[0].n, 8, "v112 adds no policy: 4 on snag_lists + 4 on snag_items");

    // The standalone file and schema.sql's v112 section carry the same statements.
    const fs = await import("node:fs");
    const body = (txt) => txt.slice(txt.indexOf("alter table public.snag_lists add column if not exists block_id"));
    const schemaTxt = fs.readFileSync(CURRENT_SCHEMA, "utf8");
    assert.ok(body(schemaTxt.slice(schemaTxt.indexOf("-- v112 ADDITIONS"))).startsWith(body(fs.readFileSync(migration, "utf8")).trimEnd()));
  } finally {
    await client.end();
    await dropTestDatabase(db);
  }
});

test("v112: re-running on a database that already has the earlier draft's unique snag_lists_block_id_uidx drops it, so a block can take a second list", async () => {
  const db = "tracker_test_v112_drop_uidx";
  await createTestDatabase(db);
  const client = adminClient(db);
  await client.connect();
  try {
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, CURRENT_SCHEMA);
    await client.query("create unique index if not exists snag_lists_block_id_uidx on public.snag_lists (block_id)");
    const migration = path.join(__dirname, "../../sql/migrations/v112_block_snag_lists.sql");
    await runSqlFile(client, migration);
    await runSqlFile(client, migration);
    const idx = await client.query("select indexname from pg_indexes where schemaname = 'public' and tablename = 'snag_lists' and indexdef like '%(block_id)%' order by 1");
    assert.deepEqual(idx.rows.map((r) => r.indexname), ["snag_lists_block_id_idx"]);
    const org = (await client.query("insert into public.organisations (name) values ('Block Org') returning id")).rows[0].id;
    const proj = (await client.query("insert into public.projects (name, org_id) values ('Tudor Inn', $1) returning id", [org])).rows[0].id;
    const block = (await client.query("insert into public.blocks (project_id, block_name) values ($1,'Flats 14-19') returning id", [proj])).rows[0].id;
    await client.query("insert into public.snag_lists (project_id, block_id, title) values ($1,$2,'Externals'), ($1,$2,'1st fix')", [proj, block]);
    assert.equal((await client.query("select count(*)::int n from public.snag_lists where block_id=$1", [block])).rows[0].n, 2);
  } finally {
    await client.end();
    await dropTestDatabase(db);
  }
});

test("v113: widening drawings.storey to GF/FF/SF/TF/4F stays a single check across repeated re-application", async () => {
  const db = "tracker_test_v113_idempotent";
  await createTestDatabase(db);
  const client = adminClient(db);
  await client.connect();
  try {
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }
    const migration = path.join(__dirname, "../../sql/migrations/v113_drawing_storeys.sql");
    await runSqlFile(client, migration);
    await runSqlFile(client, migration);

    const checks = await client.query("select conname, pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'public.drawings'::regclass and conname = 'drawings_storey_check'");
    assert.equal(checks.rows.length, 1, "exactly one storey check, never duplicated");
    assert.match(checks.rows[0].def, /TF/);
    assert.match(checks.rows[0].def, /4F/);
    assert.match(checks.rows[0].def, /GF/);

    // The standalone file and schema.sql's v113 section carry the same statements.
    const fs = await import("node:fs");
    const body = (txt) => txt.slice(txt.indexOf("alter table public.drawings drop constraint if exists drawings_storey_check"));
    const schemaTxt = fs.readFileSync(CURRENT_SCHEMA, "utf8");
    assert.ok(body(schemaTxt.slice(schemaTxt.indexOf("-- v113 ADDITIONS"))).startsWith(body(fs.readFileSync(migration, "utf8")).trimEnd()));
  } finally {
    await client.end();
    await dropTestDatabase(db);
  }
});

test("v113: re-running on a database that still has the old GF/FF/SF-only check replaces it, so TF and 4F are accepted", async () => {
  const db = "tracker_test_v113_old_constraint";
  await createTestDatabase(db);
  const client = adminClient(db);
  await client.connect();
  try {
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, CURRENT_SCHEMA);
    await client.query("alter table public.drawings drop constraint if exists drawings_storey_check");
    await client.query("alter table public.drawings add constraint drawings_storey_check check (storey in ('GF', 'FF', 'SF'))");
    const before = await client.query("select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'public.drawings'::regclass and conname = 'drawings_storey_check'");
    assert.equal(before.rows.length, 1);
    assert.doesNotMatch(before.rows[0].def, /TF/);

    const migration = path.join(__dirname, "../../sql/migrations/v113_drawing_storeys.sql");
    await runSqlFile(client, migration);
    await runSqlFile(client, migration);

    const after = await client.query("select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'public.drawings'::regclass and conname = 'drawings_storey_check'");
    assert.equal(after.rows.length, 1);
    assert.match(after.rows[0].def, /TF/);
    assert.match(after.rows[0].def, /4F/);
  } finally {
    await client.end();
    await dropTestDatabase(db);
  }
});

test("v114: snag_lists.notes and its length check stay single across repeated re-application, and the migration matches schema.sql", async () => {
  const db = "tracker_test_v114_idempotent";
  await createTestDatabase(db);
  const client = adminClient(db);
  await client.connect();
  try {
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }
    const migration = path.join(__dirname, "../../sql/migrations/v114_snag_list_notes.sql");
    await runSqlFile(client, migration);
    await runSqlFile(client, migration);

    const cols = await client.query("select data_type, is_nullable, column_default from information_schema.columns where table_schema = 'public' and table_name = 'snag_lists' and column_name = 'notes'");
    assert.deepEqual(cols.rows, [{ data_type: "text", is_nullable: "YES", column_default: null }]);
    const checks = await client.query("select pg_get_constraintdef(oid) def from pg_constraint where conrelid = 'public.snag_lists'::regclass and conname = 'snag_lists_notes_length_check'");
    assert.equal(checks.rows.length, 1, "exactly one length check, never duplicated");
    assert.match(checks.rows[0].def, /char_length\(notes\) <= 10000/);
    const pols = await client.query("select count(*)::int n from pg_policies where schemaname = 'public' and tablename = 'snag_lists'");
    assert.equal(pols.rows[0].n, 4, "v114 adds no policy");

    // The standalone file and schema.sql's v114 section carry the same statements.
    const fs = await import("node:fs");
    const body = (txt) => txt.slice(txt.indexOf("alter table public.snag_lists add column if not exists notes"));
    const schemaTxt = fs.readFileSync(CURRENT_SCHEMA, "utf8");
    assert.ok(body(schemaTxt.slice(schemaTxt.indexOf("-- v114 ADDITIONS"))).startsWith(body(fs.readFileSync(migration, "utf8")).trimEnd()));
  } finally {
    await client.end();
    await dropTestDatabase(db);
  }
});

test("v114: applying it to a database that predates notes keeps every existing snag list row, and the rollback removes the column and is itself re-runnable", async () => {
  const db = "tracker_test_v114_upgrade";
  await createTestDatabase(db);
  const client = adminClient(db);
  await client.connect();
  try {
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, CURRENT_SCHEMA);
    const org = (await client.query("insert into public.organisations (name) values ('Notes Org') returning id")).rows[0].id;
    const proj = (await client.query("insert into public.projects (name, org_id) values ('Tudor Inn', $1) returning id", [org])).rows[0].id;
    await client.query("insert into public.snag_lists (project_id, title) values ($1, 'Site walk')", [proj]);

    // Put the table back to its pre-v114 shape.
    await client.query("alter table public.snag_lists drop constraint if exists snag_lists_notes_length_check");
    await client.query("alter table public.snag_lists drop column if exists notes");

    const migration = path.join(__dirname, "../../sql/migrations/v114_snag_list_notes.sql");
    await runSqlFile(client, migration);
    const lists = await client.query("select title, notes from public.snag_lists where project_id = $1", [proj]);
    assert.deepEqual(lists.rows, [{ title: "Site walk", notes: null }], "existing lists survive with null notes");
    await client.query("update public.snag_lists set notes = 'hello' where project_id = $1", [proj]);
    await runSqlFile(client, migration);
    assert.equal((await client.query("select notes from public.snag_lists where project_id = $1", [proj])).rows[0].notes, "hello", "re-running never wipes notes already typed");

    const rollback = path.join(__dirname, "../../sql/rollback/v114_snag_list_notes_rollback.sql");
    await runSqlFile(client, rollback);
    await runSqlFile(client, rollback);
    const gone = await client.query("select (select count(*)::int from information_schema.columns where table_schema = 'public' and table_name = 'snag_lists' and column_name = 'notes') cols, (select count(*)::int from pg_constraint where conname = 'snag_lists_notes_length_check') checks");
    assert.deepEqual(gone.rows, [{ cols: 0, checks: 0 }]);
    assert.equal((await client.query("select count(*)::int n from public.snag_lists where project_id = $1", [proj])).rows[0].n, 1, "the lists themselves are untouched by the rollback");
    await runSqlFile(client, migration);
    assert.equal((await client.query("select count(*)::int n from information_schema.columns where table_schema = 'public' and table_name = 'snag_lists' and column_name = 'notes'")).rows[0].n, 1, "and the migration can be applied again afterwards");
  } finally {
    await client.end();
    await dropTestDatabase(db);
  }
});

test("v91: a fresh install has zero platform_admins — nobody is a platform admin by default", async () => {
  const db = "tracker_test_v91_no_backfill";
  await createTestDatabase(db);
  try {
    const client = adminClient(db);
    await client.connect();
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, CURRENT_SCHEMA);

    const admins = await client.query("select count(*)::int as n from public.platform_admins");
    assert.equal(admins.rows[0].n, 0);

    await client.end();
  } finally {
    await dropTestDatabase(db);
  }
});

test("v115: audit_log lockdown stays single across repeated re-application, and the migration matches schema.sql", async () => {
  const db = "tracker_test_v115_idempotent";
  await createTestDatabase(db);
  const client = adminClient(db);
  await client.connect();
  try {
    await runSqlFile(client, MOCK_SETUP);
    for (let i = 0; i < 3; i++) {
      await runSqlFile(client, CURRENT_SCHEMA);
    }
    const migration = path.join(__dirname, "../../sql/migrations/v115_audit_log_lockdown.sql");
    await runSqlFile(client, migration);
    await runSqlFile(client, migration);

    const trg = await client.query("select tgname from pg_trigger where tgrelid = 'public.audit_log'::regclass and not tgisinternal order by 1");
    assert.deepEqual(trg.rows.map((r) => r.tgname), ["trg_guard_audit_log_append_only", "trg_guard_audit_log_no_truncate"], "one of each trigger, never duplicated");
    const grants = await client.query("select grantee, privilege_type from information_schema.role_table_grants where table_schema = 'public' and table_name = 'audit_log' and grantee in ('anon', 'authenticated')");
    assert.deepEqual(grants.rows, [{ grantee: "authenticated", privilege_type: "SELECT" }]);
    const pols = await client.query("select count(*)::int n from pg_policies where schemaname = 'public' and tablename = 'audit_log'");
    assert.equal(pols.rows[0].n, 1, "v115 adds no policy");

    const fs = await import("node:fs");
    const body = (txt) => txt.slice(txt.indexOf("revoke all on table public.audit_log from anon, authenticated;"));
    const schemaTxt = fs.readFileSync(CURRENT_SCHEMA, "utf8");
    assert.ok(body(schemaTxt.slice(schemaTxt.indexOf("-- v115 ADDITIONS"))).startsWith(body(fs.readFileSync(migration, "utf8")).trimEnd()));
  } finally {
    await client.end();
    await dropTestDatabase(db);
  }
});

test("v115: applying it to a database that already has audit history keeps every row, and the rollback restores the old grants and is itself re-runnable", async () => {
  const db = "tracker_test_v115_upgrade";
  await createTestDatabase(db);
  const client = adminClient(db);
  await client.connect();
  try {
    await runSqlFile(client, MOCK_SETUP);
    await runSqlFile(client, CURRENT_SCHEMA);
    const org = (await client.query("insert into public.organisations (name) values ('Audit Org') returning id")).rows[0].id;
    const proj = (await client.query("insert into public.projects (name, org_id) values ('Tudor Inn', $1) returning id", [org])).rows[0].id;
    await client.query("update public.projects set status = 'on hold' where id = $1", [proj]);

    // Put the table back to its pre-v115 shape: Supabase's default grants, no triggers.
    await client.query("drop trigger trg_guard_audit_log_append_only on public.audit_log");
    await client.query("drop trigger trg_guard_audit_log_no_truncate on public.audit_log");
    await client.query("drop function public.audit_log_append_only()");
    await client.query("grant all on table public.audit_log to anon, authenticated");
    const countBefore = (await client.query("select count(*)::int n from public.audit_log")).rows[0].n;
    assert.ok(countBefore >= 2);

    const migration = path.join(__dirname, "../../sql/migrations/v115_audit_log_lockdown.sql");
    await runSqlFile(client, migration);
    assert.equal((await client.query("select count(*)::int n from public.audit_log")).rows[0].n, countBefore, "no audit row lost or changed by the migration");
    const grants = await client.query("select grantee, privilege_type from information_schema.role_table_grants where table_schema = 'public' and table_name = 'audit_log' and grantee in ('anon', 'authenticated')");
    assert.deepEqual(grants.rows, [{ grantee: "authenticated", privilege_type: "SELECT" }]);
    await assert.rejects(() => client.query("delete from public.audit_log"), /append-only/);

    const rollback = path.join(__dirname, "../../sql/rollback/v115_audit_log_lockdown_rollback.sql");
    await runSqlFile(client, rollback);
    await runSqlFile(client, rollback);
    const restored = await client.query("select privilege_type from information_schema.role_table_grants where table_schema = 'public' and table_name = 'audit_log' and grantee = 'authenticated' order by 1");
    assert.deepEqual(restored.rows.map((r) => r.privilege_type), ["DELETE", "INSERT", "REFERENCES", "SELECT", "TRIGGER", "TRUNCATE", "UPDATE"]);
    const none = await client.query("select count(*)::int n from pg_trigger where tgrelid = 'public.audit_log'::regclass and not tgisinternal");
    assert.equal(none.rows[0].n, 0);
    assert.equal((await client.query("select count(*)::int n from public.audit_log")).rows[0].n, countBefore, "the rollback touches no data");
    await runSqlFile(client, migration);
    assert.equal((await client.query("select count(*)::int n from pg_trigger where tgrelid = 'public.audit_log'::regclass and not tgisinternal")).rows[0].n, 2, "and the migration can be applied again afterwards");
  } finally {
    await client.end();
    await dropTestDatabase(db);
  }
});
