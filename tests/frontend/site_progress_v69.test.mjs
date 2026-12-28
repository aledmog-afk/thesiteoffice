// v69 site progress, page level: the real inline scripts of the plot
// page, weekly report form, Site Details, dashboard and block page under
// jsdom with a recording Supabase mock (fake data only). Plus the real
// syncGateStatusFromMilestones() from app.js with the shared range-aware
// tag parser: gates only ever move up to Under Review.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";
import { progressHelpers } from "../lib/progress_helpers.mjs";

const page = (f) => new URL(`../../tracker/${f}`, import.meta.url).pathname;
const APP_JS = fs.readFileSync(page("js/app.js"), "utf8");
function extractConst(name) {
  const m = APP_JS.match(new RegExp(`(?:export )?const ${name} = [\\s\\S]*?;\\n`));
  assert.ok(m, `${name} not found in app.js`);
  return new Function(`${m[0].replace(/^export /, "")} return ${name};`)();
}
const escapeHtml = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const showError = (el, err) => { el.textContent = (err && err.message) || String(err); el.style.display = "block"; };
const clearError = (el) => { el.textContent = ""; el.style.display = "none"; };
const formatDate = (d) => (d ? String(d).slice(0, 10) : "");
// Objects built inside the page's vm context have that realm's prototypes.
const plain = (v) => JSON.parse(JSON.stringify(v));

// Table-driven Supabase mock: every query on `table` resolves to
// tables[table] (array); single()/maybeSingle() to singles[table] or the
// first row. Writes and RPCs are recorded.
function mockSupabase({ tables = {}, singles = {}, rpc = {} } = {}) {
  const calls = [];
  const sb = {
    calls,
    auth: { getUser: async () => ({ data: { user: { id: "u-owner" } } }) },
    async rpc(name, args) {
      calls.push({ op: "rpc", name, args });
      const h = rpc[name];
      if (typeof h === "function") return h(args);
      return h || { data: null, error: null };
    },
    from(table) {
      const rows = () => tables[table] || [];
      const result = () => ({ data: rows(), error: null, count: rows().length });
      const api = new Proxy({}, {
        get(_, prop) {
          if (prop === "then") return (resolve) => resolve(result());
          if (prop === "single" || prop === "maybeSingle") {
            return async () => ({ data: singles[table] !== undefined ? singles[table] : rows()[0] || null, error: null });
          }
          if (prop === "update" || prop === "insert" || prop === "upsert" || prop === "delete") {
            return (payload) => {
              calls.push({ op: prop, table, payload });
              const w = new Proxy({}, {
                get(__, p2) {
                  if (p2 === "then") return (resolve) => resolve({ data: null, error: null });
                  if (p2 === "single" || p2 === "maybeSingle") return async () => ({ data: { id: `new-${table}`, ...(payload || {}) }, error: null });
                  return () => w;
                },
              });
              return w;
            };
          }
          return () => api;
        },
      });
      return api;
    },
  };
  return sb;
}

// ─── Plot page ─────────────────────────────────────────────────────
const PLOT_BASE = { id: "plot1", project_id: "p1", plot_number: "Plot 7", block_id: null, handed_over_at: null,
  projects: { id: "p1", name: "Fake Meadows" }, blocks: null };
const STAGES = [
  { id: "m1", plot_id: "plot1", stage_key: "st_groundworks", title: "Groundworks", percent: 100, applicable: true, sort_order: 2, last_source: "report", updated_at: "2026-10-12T09:00:00Z" },
  { id: "m2", plot_id: "plot1", stage_key: "st_roofing", title: "Roofing", percent: 40, applicable: true, sort_order: 9, last_source: "plot_page", updated_at: "2026-10-14T09:00:00Z" },
  { id: "m3", plot_id: "plot1", stage_key: "st_1fix_gas", title: "1st Fix – Gas", percent: 0, applicable: false, sort_order: 17, last_source: null, updated_at: null },
];

async function runPlotPage(plot, { rpc = {} } = {}) {
  const sb = mockSupabase({
    tables: { internal_milestones: STAGES.map((s) => ({ ...s })), plot_progress_overrides: plot.history || [] },
    singles: { plots: { ...plot } },
    rpc,
  });
  const ctx = {
    ...progressHelpers,
    __url: "https://example.com/plot-detail.html?id=plot1",
    confirm: () => true,
    supabase: sb, getParam: () => "plot1", requireAuth: async () => ({ id: "u-owner" }), renderHeader: () => {},
    escapeHtml, showError, clearError, formatDate,
    uploadImage: async () => "",
    getPlotHandoverReadiness: async () => ({ plot, readiness: null }),
    getPlotHandoverConfirmation: async () => null,
    PLOT_READINESS_LABEL: {}, PLOT_READINESS_BADGE: {}, RFI_STATUS_BADGE: {}, SNAG_STATUS_LABEL: {}, SNAG_STATUS_BADGE: {},
  };
  const r = await runPage(page("plot-detail.html"), extractScript(page("plot-detail.html")), ctx);
  await wait(30);
  return { ...r, sb };
}

test("plot page: no typed % input or Suggest button any more; automatic figure shown with an 'Automatic' label", async () => {
  const { document } = await runPlotPage({ ...PLOT_BASE, progress_pct: 4.5, progress_calculated: 4.5, progress_override: null });
  assert.equal(document.getElementById("plotProgressInput"), null);
  assert.equal(document.getElementById("suggestProgressBtn"), null);
  assert.equal(document.getElementById("plotProgressFigure").textContent, "4.5%");
  assert.equal(document.getElementById("plotProgressMode").textContent, "Automatic");
  assert.equal(document.getElementById("plotOverrideActive").style.display, "none");
});

test("plot page: a manual figure above the calculated one shows 'Manual', its note, and a 'Switch back to automatic' button that calls clear_plot_override", async () => {
  const plot = { ...PLOT_BASE, progress_pct: 85, progress_calculated: 41.9, progress_override: 85,
    progress_override_note: "Carried over at go-live — site taken over mid-build", progress_override_at: "2026-10-17T11:00:00Z",
    history: [
      { action: "set", new_override: 85, calculated: 41.9, note: "Raised after walkround", changed_by_name: null, changed_at: "2026-10-17T11:30:00Z" },
      { action: "carried_over", new_override: 85, calculated: 41.9, note: "Carried over at go-live — site taken over mid-build", changed_at: "2026-10-17T11:00:00Z" }] };
  const { document, window, sb } = await runPlotPage(plot);
  assert.equal(document.getElementById("plotProgressMode").textContent, "Manual");
  assert.match(document.getElementById("plotProgressExplain").textContent, /Calculated from the stages: 41\.9%/);
  assert.match(document.getElementById("plotOverrideActive").textContent, /Carried over at go-live/);
  assert.match(document.getElementById("plotOverrideHistory").textContent, /Carried over at go-live/);
  const histText = document.getElementById("plotOverrideHistory").textContent;
  assert.match(histText, /Raised after walkround[\s\S]*A team member/);
  assert.match(histText, /Carried over at go-live[\s\S]*Automatic/);
  fireEvent(document.getElementById("clearOverrideBtn"), "click");
  await wait(20);
  const call = sb.calls.find((c) => c.op === "rpc" && c.name === "clear_plot_override");
  assert.deepEqual(plain(call.args), { p_plot_id: "plot1", p_note: "Switched back to automatic" });
});

test("plot page: saving a manual figure requires a note (no call without one) and goes through set_plot_override", async () => {
  const { document, sb } = await runPlotPage({ ...PLOT_BASE, progress_pct: 10, progress_calculated: 10, progress_override: null });
  document.getElementById("plotOverrideInput").value = "60";
  fireEvent(document.getElementById("saveOverrideBtn"), "click");
  await wait(10);
  assert.equal(sb.calls.filter((c) => c.name === "set_plot_override").length, 0);
  assert.match(document.getElementById("errorBox").textContent, /note/);
  document.getElementById("plotOverrideNote").value = "Walked the plot: roof and windows done";
  fireEvent(document.getElementById("saveOverrideBtn"), "click");
  await wait(20);
  const call = sb.calls.find((c) => c.name === "set_plot_override");
  assert.deepEqual(plain(call.args), { p_plot_id: "plot1", p_percent: 60, p_note: "Walked the plot: roof and windows done" });
  assert.equal(sb.calls.filter((c) => c.op === "update" && c.table === "plots").length, 0, "plot % is never written directly");
});

test("plot page: the 33-stage grid shows the source, lets you lower a value and toggle N/A (written to internal_milestones)", async () => {
  const { document, sb } = await runPlotPage({ ...PLOT_BASE, progress_pct: 46.7, progress_calculated: 46.7, progress_override: null });
  const rows = document.querySelectorAll("#milestoneRows tr");
  assert.equal(rows.length, 3);
  assert.match(rows[0].textContent, /Weekly report, 12 Oct 2026/);
  assert.match(rows[2].textContent, /N\/A/);
  assert.equal(document.querySelector('input.milestone-percent[data-milestone-id="m3"]').disabled, true);
  const input = document.querySelector('input.milestone-percent[data-milestone-id="m1"]');
  input.value = "30";
  fireEvent(input, "change");
  await wait(20);
  assert.deepEqual(plain(sb.calls.find((c) => c.op === "update" && c.table === "internal_milestones").payload), { percent: 30 });
  const na = document.querySelector('input.milestone-na[data-milestone-id="m3"]');
  na.checked = false;
  fireEvent(na, "change");
  await wait(20);
  assert.deepEqual(plain(sb.calls.filter((c) => c.op === "update" && c.table === "internal_milestones")[1].payload), { applicable: true });
});

// ─── Site Details ──────────────────────────────────────────────────
const PROJECT_BASE = { id: "p1", name: "Fake Meadows", status: "active", rag_status: "green", baseline_progress_pct: 40, actual_progress_pct: 38.4,
  total_plots: 0, external_works_pct: 20, external_works_share: null, external_works_updated_at: null, created_at: "2026-08-01T00:00:00Z" };
function projectContext(sb) {
  return {
    ...progressHelpers,
    __url: "https://example.com/project.html?id=p1",
    supabase: sb, requireAuth: async () => ({ id: "u-owner" }), renderHeader: () => {}, getParam: () => "p1",
    escapeHtml, formatDate, showError, clearError,
    RAG_LABEL: { green: "Green", amber: "Amber", red: "Red" }, renderProgressBlock: (b, a) => `<span class="pb">${a}</span>`,
    geocodePostcode: async () => null, generateMissingPlots: async () => 0, monthStartISO: () => "2026-10-01",
    getProjectControlSummary: async () => ({ status: { level: "on_track", label: "On Track", reason: "" }, counts: { openActions: 0, overdue: 0, dueToday: 0, dueSoon: 0, blocked: 0, highCritical: 0, overdueProgrammeActivities: 0, overdueProgrammeMilestones: 0, materialForecastLateProgrammeActivities: 0, forecastLateProgrammeMilestones: 0 } }),
    getAttentionActions: async () => [], getMemberEmailMap: async () => ({}),
    CONTROL_LEVEL_BADGE: { on_track: "badge-green" }, ACTION_PRIORITY_LABEL: {}, ACTION_PRIORITY_BADGE: {}, ACTION_STATUS_LABEL: {}, ACTION_STATUS_BADGE: {}, ACTION_DUE_LABEL: {}, ACTION_DUE_BADGE: {},
    isFindingOutstanding: () => false, categoriseSnag: () => ({ overdue: false }), isSnagOutstanding: () => false,
    getProjectPlotReadiness: async () => [], getMyCommercialRole: async () => null, commercialCapabilities: () => ({ canView: false }),
    getMyToolboxTalkRole: async () => null, toolboxTalkCapabilities: () => ({ canView: false }),
    getModuleRolesCatalog: async () => [], getProjectModuleRoles: async () => [], setProjectModuleRole: async () => {},
    getCommercialOwnerAccessUserIds: async () => new Set(),
  };
}
async function runSiteDetails(project, { packages = [], reports = [], history = [], rpc = {} } = {}) {
  const sb = mockSupabase({
    tables: { external_works_packages: packages, weekly_reports: reports, external_works_updates: history },
    singles: { projects: project },
    rpc: { get_my_role: { data: "owner", error: null }, get_project_members: { data: [], error: null }, ...rpc },
  });
  const r = await runPage(page("project.html"), extractScript(page("project.html")), projectContext(sb));
  await wait(40);
  return { ...r, sb };
}

test("Site Details: before a share has ever been set, 'Share not set' is the ONLY flag (no stale flag, however old); the old Suggest button is gone", async () => {
  const { document } = await runSiteDetails(PROJECT_BASE);
  assert.equal(document.getElementById("suggestExternalWorksBtn"), null);
  assert.ok(document.getElementById("ewShareNotSet"));
  assert.equal(document.getElementById("ewStale"), null, "no stale flag before the share is first set");
  assert.match(document.getElementById("externalWorksFacts").textContent, /Not set — counts as one plot's worth/);
});

test("Site Details: once the share has been set, 21+ days without a note shows the stale flag (even if the share was later cleared)", async () => {
  const old = "2026-09-01T09:00:00Z";
  const { document } = await runSiteDetails({ ...PROJECT_BASE, external_works_share: 15, external_works_share_set_at: old, external_works_updated_at: old });
  assert.equal(document.getElementById("ewShareNotSet"), null);
  assert.match(document.getElementById("ewStale").textContent, /over 21 days/);
  const cleared = await runSiteDetails({ ...PROJECT_BASE, external_works_share: null, external_works_share_set_at: old, external_works_updated_at: old });
  assert.ok(cleared.document.getElementById("ewShareNotSet"));
  assert.ok(cleared.document.getElementById("ewStale"));
});

test("Site Details: a recent note clears the stale flag; a set share shows; a complete site is never stale", async () => {
  const recent = new Date(Date.now() - 3 * 86400000).toISOString();
  const { document } = await runSiteDetails({ ...PROJECT_BASE, external_works_share: 15, external_works_share_set_at: recent, external_works_updated_at: recent });
  assert.equal(document.getElementById("ewStale"), null);
  assert.equal(document.getElementById("ewShareNotSet"), null);
  assert.match(document.getElementById("externalWorksFacts").textContent, /15%/);
  const done = await runSiteDetails({ ...PROJECT_BASE, status: "complete", external_works_share: 15 });
  assert.equal(done.document.getElementById("ewStale"), null);
});

// ─── "Programme complete" (v93) ────────────────────────────────────
// Shown ALONGSIDE the stored actual_progress_pct figure above
// (progressDisplay/renderProgressBlock), never replacing it — these
// two figures can legitimately disagree (see computeProgrammeComplete()'s
// own header comment in app.js). computeProgrammeComplete() itself runs
// for real here via the jsdom harness's default binding (see
// loadComputeProgrammeComplete() in tests/lib/jsdom-harness.mjs).
test("Site Details: with no active programme, 'Programme complete' stays hidden — the stored Actual Progress figure is unaffected", async () => {
  const { document } = await runSiteDetails(PROJECT_BASE);
  assert.equal(document.getElementById("programmeCompleteDisplay").style.display, "none");
  assert.match(document.getElementById("progressDisplay").innerHTML, /38\.4/);
});

test("Site Details: with an active programme, 'Programme complete' renders the weighted percent and counts next to the untouched stored figure", async () => {
  const sb = mockSupabase({
    singles: { projects: PROJECT_BASE },
    rpc: { get_my_role: { data: "owner", error: null }, get_project_members: { data: [], error: null } },
  });
  const activities = [
    { id: "a1", status: "complete", percent_complete: 100, is_milestone: false, planned_start: "2026-01-01", planned_finish: "2026-01-11" },
    { id: "a2", status: "in_progress", percent_complete: 50, is_milestone: false, planned_start: "2026-01-01", planned_finish: "2026-01-11" },
  ];
  const { document } = await runPage(page("project.html"), extractScript(page("project.html")), {
    ...projectContext(sb),
    getActiveProgramme: async () => ({ id: "prog1", project_id: "p1", status: "active" }),
    listProgrammeActivities: async () => activities,
  });
  await wait(40);
  const el = document.getElementById("programmeCompleteDisplay");
  assert.equal(el.style.display, "block");
  // PR2: "complete" now disambiguates this completion ratio (how many
  // of the countable activities are actually done) from the separate
  // inclusion ratio (how many of all activities count at all) — see
  // the "123 of 152 counted" test below for that one, only shown when
  // something's genuinely excluded (neither activity here is).
  assert.match(el.textContent, /Programme complete: 75% — duration-weighted, includes part-finished activities \(1 of 2 counted activities complete\)/);
  assert.doesNotMatch(el.textContent, /excluded/, "nothing is cancelled/excluded/summary here, so no exclusion note");
  assert.match(document.getElementById("progressDisplay").innerHTML, /38\.4/, "the stored Actual Progress figure stays exactly as before");
});

test("Site Details: 'Programme complete' also explains the inclusion ratio when something is genuinely excluded — '123 of 152 counted (29 not counted: auto-excluded or unticked)'", async () => {
  const sb = mockSupabase({
    singles: { projects: PROJECT_BASE },
    rpc: { get_my_role: { data: "owner", error: null }, get_project_members: { data: [], error: null } },
  });
  const activities = [
    { id: "a1", status: "complete", percent_complete: 100, is_milestone: false, planned_start: "2026-01-01", planned_finish: "2026-01-11" },
    { id: "a2", status: "cancelled", percent_complete: 0 },
    { id: "a3", status: "in_progress", exclude_from_progress: true },
  ];
  const { document } = await runPage(page("project.html"), extractScript(page("project.html")), {
    ...projectContext(sb),
    getActiveProgramme: async () => ({ id: "prog1", project_id: "p1", status: "active" }),
    listProgrammeActivities: async () => activities,
  });
  await wait(40);
  const el = document.getElementById("programmeCompleteDisplay");
  assert.match(el.textContent, /Programme complete: 100% — duration-weighted, includes part-finished activities \(1 of 1 counted activities complete\) — 1 of 3 counted \(2 not counted: auto-excluded or unticked in "Counts\?"\)/);
});

test("Site Details: the Programme tile's own activity count is scoped to the ACTIVE programme, not every activity across every programme ever", async () => {
  const sb = mockSupabase({
    singles: { projects: PROJECT_BASE },
    rpc: { get_my_role: { data: "owner", error: null }, get_project_members: { data: [], error: null } },
  });
  const activities = [
    { id: "a1", status: "complete", percent_complete: 100, is_milestone: false, planned_start: "2026-01-01", planned_finish: "2026-01-11" },
    { id: "a2", status: "cancelled" },
    { id: "a3", status: "in_progress" },
  ];
  const { document } = await runPage(page("project.html"), extractScript(page("project.html")), {
    ...projectContext(sb),
    getActiveProgramme: async () => ({ id: "prog1", project_id: "p1", status: "active" }),
    listProgrammeActivities: async () => activities,
  });
  await wait(40);
  assert.equal(document.getElementById("programmeActivitiesCount").textContent, "3", "every activity on the active programme, counted or not");
});

test("Site Details: with no active programme at all, the Programme tile reads 0, not a stale all-time total", async () => {
  const sb = mockSupabase({
    singles: { projects: PROJECT_BASE },
    rpc: { get_my_role: { data: "owner", error: null }, get_project_members: { data: [], error: null } },
  });
  const { document } = await runPage(page("project.html"), extractScript(page("project.html")), {
    ...projectContext(sb),
    getActiveProgramme: async () => null,
  });
  await wait(40);
  assert.equal(document.getElementById("programmeActivitiesCount").textContent, "0");
});

test("Site Details: an active programme with nothing countable (e.g. everything cancelled) also stays hidden, not a misleading 0%", async () => {
  const sb = mockSupabase({
    singles: { projects: PROJECT_BASE },
    rpc: { get_my_role: { data: "owner", error: null }, get_project_members: { data: [], error: null } },
  });
  const { document } = await runPage(page("project.html"), extractScript(page("project.html")), {
    ...projectContext(sb),
    getActiveProgramme: async () => ({ id: "prog1", project_id: "p1", status: "active" }),
    listProgrammeActivities: async () => [{ id: "a1", status: "cancelled", percent_complete: 0, is_milestone: false, planned_start: "2026-01-01", planned_finish: "2026-01-11" }],
  });
  await wait(40);
  assert.equal(document.getElementById("programmeCompleteDisplay").style.display, "none");
});

// ─── Progress source control (v95) ─────────────────────────────────
// Editor-only, enforced server-side by projects_v69_progress_guard()
// (a trigger re-checking is_project_editor() itself) — this control's
// visibility here is a convenience, never the real boundary (proven
// directly against real RLS in tests/database/v95_programme_driven_progress.test.mjs).
test("Site Details: the progress-source control is shown to an editor, reflecting the project's current setting", async () => {
  const { document } = await runSiteDetails({ ...PROJECT_BASE, progress_source: "programme" });
  assert.equal(document.getElementById("progressSourceWrap").style.display, "flex");
  assert.equal(document.getElementById("progressSourceSelect").value, "programme");
});

test("Site Details: the progress-source control defaults to 'plots' when the project has no progress_source set (an older row)", async () => {
  const { document } = await runSiteDetails(PROJECT_BASE);
  assert.equal(document.getElementById("progressSourceSelect").value, "plots");
});

test("Site Details: the progress-source control is hidden for a non-editor (snagging-only) role", async () => {
  const { document } = await runSiteDetails(PROJECT_BASE, { rpc: { get_my_role: { data: "snagging", error: null } } });
  assert.equal(document.getElementById("progressSourceWrap").style.display, "none");
});

// v104: the Site Progress Report tile is editor-only, same as Plot
// Handovers/Commercials/Programme/etc. — most of what it shows
// (internal_milestones, quality_gates, block_milestones, weekly_reports,
// programme_activities) is itself editor-only RLS, so a snagging-only
// member would land on a mostly-empty report; hiding the tile avoids
// that rather than widening any RLS (which would need a migration).
test("Site Details: the Site Progress Report tile is shown for an editor, with the project id in its href", async () => {
  const { document } = await runSiteDetails(PROJECT_BASE);
  const tile = document.getElementById("siteProgressReportTile");
  assert.notEqual(tile.style.display, "none");
  assert.match(tile.href, /site-progress-report\.html\?id=p1$/);
});

test("Site Details: the Site Progress Report tile is hidden for a snagging-only member, same as the other editor-only tiles", async () => {
  const { document } = await runSiteDetails(PROJECT_BASE, { rpc: { get_my_role: { data: "snagging", error: null } } });
  assert.equal(document.getElementById("siteProgressReportTile").style.display, "none");
});

// v107: the Weather Report tile is wired and hidden exactly the same
// way — a UX convenience, not the real boundary. Its own page relies
// entirely on weekly_reports' existing RLS (editor, or a party holding
// weekly_reports_read/weekly_reports_write — see tracker/README.md),
// not a fresh editor-only check of its own; hiding it for a
// snagging-only MEMBER mirrors reportsTile/siteProgressReportTile's
// own treatment because that role genuinely can't read weekly_reports
// any more either, not because this feature invents a new rule.
test("Site Details: the Weather Report tile is shown for an editor, with the project id in its href", async () => {
  const { document } = await runSiteDetails(PROJECT_BASE);
  const tile = document.getElementById("weatherReportTile");
  assert.notEqual(tile.style.display, "none");
  assert.match(tile.href, /weather-report\.html\?id=p1$/);
});

test("Site Details: the Weather Report tile is hidden for a snagging-only member, same as the other tiles that need weekly_reports access", async () => {
  const { document } = await runSiteDetails(PROJECT_BASE, { rpc: { get_my_role: { data: "snagging", error: null } } });
  assert.equal(document.getElementById("weatherReportTile").style.display, "none");
});

test("Site Details: changing the progress-source select updates the project via supabase and re-renders", async () => {
  const sb = mockSupabase({
    singles: { projects: { ...PROJECT_BASE, progress_source: "plots" } },
    rpc: { get_my_role: { data: "owner", error: null }, get_project_members: { data: [], error: null } },
  });
  const { document } = await runPage(page("project.html"), extractScript(page("project.html")), projectContext(sb));
  await wait(40);

  const select = document.getElementById("progressSourceSelect");
  select.value = "programme";
  fireEvent(select, "change");
  await wait(20);

  const updateCall = sb.calls.find((c) => c.op === "update" && c.table === "projects" && c.payload?.progress_source === "programme");
  assert.ok(updateCall, "changing the select must call supabase.from(\"projects\").update({ progress_source: ... })");
});

test("Site Details: a failed progress-source update shows the error and reverts the select to its previous value", async () => {
  const sb = {
    calls: [],
    auth: { getUser: async () => ({ data: { user: { id: "u-owner" } } }) },
    rpc: async (name) => ({ data: name === "get_my_role" ? "owner" : null, error: null }),
    from(table) {
      const api = {
        select() { return api; },
        eq() { return api; },
        order() { return api; },
        single: async () => (table === "projects" ? { data: { ...PROJECT_BASE, progress_source: "plots" }, error: null } : { data: null, error: null }),
        update(payload) {
          sb.calls.push({ op: "update", table, payload });
          // v101: the page now awaits update().eq() directly (no
          // .select().single() chained) — a plain re-fetch happens
          // separately, only on success — so the rejection itself must
          // be thenable right here.
          return { eq: () => ({ then(resolve) { resolve({ data: null, error: { message: "Only a project editor can change the progress source." } }); } }) };
        },
        then(resolve) { resolve({ data: [], error: null }); },
      };
      return api;
    },
  };
  const { document } = await runPage(page("project.html"), extractScript(page("project.html")), projectContext(sb));
  await wait(40);

  const select = document.getElementById("progressSourceSelect");
  assert.equal(select.value, "plots");
  select.value = "programme";
  fireEvent(select, "change");
  await wait(20);

  assert.equal(select.value, "plots", "a failed update must revert the select to its previous value");
  assert.match(document.getElementById("pageErrorBox").textContent, /Only a project editor/);
});

// v101: trg_projects_v95_progress_source_after recalculates
// actual_progress_pct in a SEPARATE statement that runs AFTER the
// UPDATE itself, which a RETURNING clause (what update().select().single()
// reads back) never sees — so the row the update call itself returns
// still carries the PREVIOUS source's figure. Confirmed live: switching
// programme -> plots -> programme on Red Dragon showed 24% on this
// page while the database already held 6.0%. The fix is a plain,
// separate re-fetch after a successful write; this mock deliberately
// gives the update's own (never-consulted) RETURNING row a WRONG
// figure and the follow-up plain select the REAL one, so the test
// fails if the page ever goes back to trusting the update response.
test("Site Details: after switching progress source, the displayed figure comes from a fresh re-fetch, never the update's own (pre-trigger) RETURNING row", async () => {
  const STALE_RETURNING_ROW = { ...PROJECT_BASE, progress_source: "programme", actual_progress_pct: 24 };
  const REAL_RECALCULATED_ROW = { ...PROJECT_BASE, progress_source: "programme", actual_progress_pct: 6.0 };
  let selectCount = 0;
  const sb = {
    calls: [],
    auth: { getUser: async () => ({ data: { user: { id: "u-owner" } } }) },
    rpc: async (name) => ({ data: name === "get_my_role" ? "owner" : null, error: null }),
    from(table) {
      const api = {
        select() { return api; },
        eq() { return api; },
        order() { return api; },
        single: async () => {
          if (table !== "projects") return { data: null, error: null };
          selectCount += 1;
          // The FIRST select is the page's own initial load; every
          // select AFTER the update call is the re-fetch this fix adds.
          return { data: selectCount === 1 ? { ...PROJECT_BASE, progress_source: "plots" } : REAL_RECALCULATED_ROW, error: null };
        },
        update(payload) {
          sb.calls.push({ op: "update", table, payload });
          // Never read by the fixed page at all — if this value ever
          // reaches the screen, the bug has come back.
          return { eq: () => ({ then(resolve) { resolve({ data: STALE_RETURNING_ROW, error: null }); } }) };
        },
        then(resolve) { resolve({ data: [], error: null }); },
      };
      return api;
    },
  };
  const { document } = await runPage(page("project.html"), extractScript(page("project.html")), projectContext(sb));
  await wait(40);

  const select = document.getElementById("progressSourceSelect");
  select.value = "programme";
  fireEvent(select, "change");
  await wait(40);

  assert.match(document.getElementById("progressDisplay").innerHTML, /6(\.0)?/, "must show the re-fetched 6.0%, not the update response's stale 24%");
  assert.doesNotMatch(document.getElementById("progressDisplay").innerHTML, /24/, "the update call's own (pre-trigger) RETURNING figure must never be rendered");
});

test("Site Details: packages show their share and %, with report tasks read-only beside the matching package and the rest under unassigned; notes history renders", async () => {
  const packages = [
    { id: "k1", name: "Sewers", share: 40, percent: 100, report_stages: ["Drainage (Below Ground)"], sort_order: 1 },
    { id: "k2", name: "Roads", share: 60, percent: 50, report_stages: ["Groundworks"], sort_order: 2 },
  ];
  const reports = [
    { week_ending: "2026-09-20", progress_items: [
      { plot: "External / Engineering Works", milestone: "Groundworks", text: "Road base", percent: 100 },
      { plot: "External / Engineering Works", milestone: "Drainage (Below Ground)", text: "Sewer connection", percent: 100 },
      { plot: "External / Engineering Works", milestone: "", text: "Fencing", percent: 100 },
      { plot: "Plot 3", milestone: "Groundworks", text: "Not external", percent: 50 },
    ] },
  ];
  const history = [
    { kind: "package_added", package_name: "Roads", old_pct: null, new_pct: 50, old_share: null, new_share: 60, note: "Roads package set up", changed_by_name: "Fake Person", changed_at: "2026-10-01T10:00:00Z" },
    { kind: "site", old_pct: 0, new_pct: 0, old_share: null, new_share: 15, note: "Share agreed", changed_by_name: null, changed_at: "2026-09-01T10:00:00Z" },
  ];
  const { document } = await runSiteDetails({ ...PROJECT_BASE, external_works_pct: 70, external_works_share: 15 }, { packages, reports, history });
  const pk = document.getElementById("externalWorksPackages").textContent;
  assert.match(pk, /Sewers[\s\S]*40%[\s\S]*100%[\s\S]*Sewer connection/);
  assert.match(pk, /Roads[\s\S]*60%[\s\S]*50%[\s\S]*Road base/);
  const norm = [...document.querySelectorAll(".pkg-share-normalised")].map((e) => e.textContent);
  assert.deepEqual(norm, ["(40% of external works)", "(60% of external works)"]);
  assert.doesNotMatch(pk, /Not external/);
  assert.match(document.getElementById("externalWorksUnassigned").textContent, /no stage chosen — Fencing/);
  assert.equal(document.getElementById("externalWorksPct").disabled, true, "worked out from packages");
  const hist = document.getElementById("externalWorksHistory").textContent;
  assert.match(hist, /Roads package set up[\s\S]*Fake Person/);
  assert.match(hist, /Share agreed[\s\S]*A team member/, "no name -> 'A team member'");
  assert.doesNotMatch(hist, /@/);
});

test("Site Details: package weights needn't add to 100; each shows its normalised share", async () => {
  const packages = [
    { id: "k1", name: "Sewers", share: 30, percent: 100, report_stages: [], sort_order: 1 },
    { id: "k2", name: "Roads", share: 30, percent: 50, report_stages: [], sort_order: 2 },
    { id: "k3", name: "Landscaping", share: 15, percent: 0, report_stages: [], sort_order: 3 },
  ];
  const { document } = await runSiteDetails({ ...PROJECT_BASE, external_works_share: 15 }, { packages, reports: [], history: [] });
  const norm = [...document.querySelectorAll(".pkg-share-normalised")].map((e) => e.textContent);
  assert.deepEqual(norm, ["(40% of external works)", "(40% of external works)", "(20% of external works)"]);
  assert.match(document.getElementById("externalWorksPackages").textContent, /add up to 75%/);
});

test("Site Details: saving the figure/share needs a note, then calls set_external_works; the Site Details form no longer writes external_works_pct", async () => {
  const { document, sb } = await runSiteDetails(PROJECT_BASE);
  document.getElementById("externalWorksShare").value = "15";
  document.getElementById("externalWorksPct").value = "25";
  fireEvent(document.getElementById("saveExternalWorksBtn"), "click");
  await wait(10);
  assert.equal(sb.calls.filter((c) => c.name === "set_external_works").length, 0);
  assert.match(document.getElementById("externalWorksErrorBox").textContent, /note/);
  document.getElementById("externalWorksNote").value = "Sewer connection made";
  fireEvent(document.getElementById("saveExternalWorksBtn"), "click");
  await wait(20);
  assert.deepEqual(plain(sb.calls.find((c) => c.name === "set_external_works").args), { p_project_id: "p1", p_percent: 25, p_share: 15, p_note: "Sewer connection made" });
  // The general edit form no longer carries the figure.
  fireEvent(document.getElementById("editBtn"), "click");
  fireEvent(document.getElementById("editForm"), "submit");
  await wait(20);
  const upd = sb.calls.find((c) => c.op === "update" && c.table === "projects");
  assert.ok(upd && !("external_works_pct" in upd.payload) && !("actual_progress_pct" in upd.payload));
});

test("Site Details: adding a package sends its name, share, %, chosen report stages and note", async () => {
  const { document, sb } = await runSiteDetails(PROJECT_BASE);
  document.getElementById("packageName").value = "Services";
  document.getElementById("packageShare").value = "25";
  document.getElementById("packagePct").value = "10";
  document.querySelector('.pkg-stage[value="Drainage (Below Ground)"]').checked = true;
  document.getElementById("packageNote").value = "Services package agreed";
  fireEvent(document.getElementById("savePackageBtn"), "click");
  await wait(20);
  assert.deepEqual(plain(sb.calls.find((c) => c.name === "save_external_works_package").args), {
    p_project_id: "p1", p_package_id: null, p_name: "Services", p_share: 25, p_percent: 10,
    p_report_stages: ["Drainage (Below Ground)"], p_note: "Services package agreed",
  });
});

// ─── Dashboard ─────────────────────────────────────────────────────
function dashboardContext(sb) {
  return {
    ...progressHelpers,
    supabase: sb, requireAuth: async () => ({ id: "u-owner" }), renderHeader: () => {}, escapeHtml, formatDate, showError, clearError,
    RAG_LABEL: { green: "Green" }, renderProgressBlock: (b, a) => `<span class="pb">${a}%</span>`,
    ensureOrganisation: async () => "org1",
    getPortfolioControlSummary: async () => ({ projectsRequiringAttention: 0, totals: { openActions: 0, overdue: 0, dueToday: 0, blocked: 0, highCritical: 0, overdueProgrammeActivities: 0, overdueProgrammeMilestones: 0, materialForecastLateProgrammeActivities: 0, forecastLateProgrammeMilestones: 0 }, projects: [] }),
    getAttentionActions: async () => [], getMemberEmailMap: async () => ({}),
    CONTROL_LEVEL_BADGE: {}, ACTION_PRIORITIES: ["low", "medium", "high", "critical"], ACTION_PRIORITY_LABEL: {}, ACTION_PRIORITY_BADGE: {}, ACTION_STATUS_LABEL: {}, ACTION_STATUS_BADGE: {}, ACTION_DUE_LABEL: {}, ACTION_DUE_BADGE: {},
    createAction: async () => ({}),
    isPlatformAdmin: async () => false,
    isSnagOutstanding: () => false,
  };
}

test("dashboard: site tiles keep the stored site % and flag 'share not set' (only) before a share is set, and stale once it has been", async () => {
  const recent = new Date(Date.now() - 86400000).toISOString();
  const old = "2026-09-01T09:00:00Z";
  const projects = [
    { ...PROJECT_BASE, id: "p1", name: "Fake Meadows", actual_progress_pct: 94.5 },
    { ...PROJECT_BASE, id: "p2", name: "Fake Orchard", actual_progress_pct: 3, external_works_share: 15, external_works_share_set_at: recent, external_works_updated_at: recent },
    { ...PROJECT_BASE, id: "p3", name: "Fake Grange", actual_progress_pct: 50, external_works_share: 10, external_works_share_set_at: old, external_works_updated_at: old },
  ];
  const sb = mockSupabase({ tables: { projects } });
  const { document } = await runPage(page("dashboard.html"), extractScript(page("dashboard.html")), dashboardContext(sb));
  await wait(40);
  const tiles = [...document.querySelectorAll("a.tile")];
  assert.equal(tiles.length, 3);
  const tile = (n) => tiles.find((t) => t.textContent.includes(n)).textContent;
  assert.match(tile("Fake Meadows"), /94\.5%/);
  assert.match(tile("Fake Meadows"), /External works share not set/);
  assert.doesNotMatch(tile("Fake Meadows"), /not updated/, "no stale flag before the share is set");
  assert.doesNotMatch(tile("Fake Orchard"), /share not set|not updated/);
  assert.match(tile("Fake Grange"), /not updated for 21\+ days/);
  assert.doesNotMatch(tile("Fake Grange"), /share not set/);
});

test("dashboard: a new site and its share are created in ONE call (create_site) with 'Set at site setup'; no direct insert, no separate share call", async () => {
  const sb = mockSupabase({ tables: { projects: [] }, rpc: { create_site: "new-site-id" } });
  const { document } = await runPage(page("dashboard.html"), extractScript(page("dashboard.html")), dashboardContext(sb));
  await wait(30);
  document.getElementById("name").value = "Fake Fields";
  document.getElementById("externalWorksShare").value = "12";
  fireEvent(document.getElementById("projectForm"), "submit");
  await wait(30);
  assert.equal(sb.calls.filter((c) => c.op === "insert" && c.table === "projects").length, 0);
  assert.equal(sb.calls.filter((c) => c.name === "set_external_works").length, 0);
  const call = plain(sb.calls.find((c) => c.name === "create_site").args);
  assert.equal(call.p_share, 12);
  assert.equal(call.p_note, "Set at site setup");
  assert.equal(call.p_site.name, "Fake Fields");
  assert.ok(call.p_site.org_id);
});

test("dashboard: a failed create_site shows the error and doesn't navigate (nothing half-made to retry over)", async () => {
  const sb = mockSupabase({ tables: { projects: [] } });
  const orig = sb.rpc.bind(sb);
  sb.rpc = (name, args) => (name === "create_site" ? (sb.calls.push({ op: "rpc", name, args }), Promise.resolve({ data: null, error: { message: "The share must be between 0 and 100." } })) : orig(name, args));
  const { document, window } = await runPage(page("dashboard.html"), extractScript(page("dashboard.html")), dashboardContext(sb));
  await wait(30);
  document.getElementById("name").value = "Fake Fields";
  document.getElementById("externalWorksShare").value = "12";
  fireEvent(document.getElementById("projectForm"), "submit");
  await wait(30);
  assert.match(document.getElementById("errorBox").textContent, /share must be between/);
  assert.ok(!String(window.location.href).includes("project.html"));
});

// ─── Block page (v75 build stages) ────────────────────────────────
const BLOCK_BASE = { id: "b1", project_id: "p1", block_name: "Flats 14-19", projects: { id: "p1", name: "Fake Meadows" } };
const BLOCK_STAGES = [
  { id: "bm1", block_id: "b1", stage_key: "st_groundworks", title: "Groundworks", percent: 100, applicable: true, sort_order: 2, last_source: "report", updated_at: "2026-10-12T09:00:00Z" },
  { id: "bm2", block_id: "b1", stage_key: "st_roofing", title: "Roofing", percent: 40, applicable: true, sort_order: 9, last_source: "block_page", updated_at: "2026-10-14T09:00:00Z" },
  { id: "bm3", block_id: "b1", stage_key: "st_scaffold", title: "Scaffold", percent: 0, applicable: false, sort_order: 5, last_source: null, updated_at: null },
];

async function runBlockPage(block, { history = [] } = {}) {
  const sb = mockSupabase({
    tables: { plots: [], quality_gates: [], handover_documents: [], block_milestones: BLOCK_STAGES.map((s) => ({ ...s })), block_progress_overrides: history },
    singles: { blocks: { ...block } },
  });
  const ctx = {
    supabase: sb, requireAuth: async () => ({ id: "u-owner" }), renderHeader: () => {}, getParam: () => "b1",
    confirm: () => true,
    escapeHtml, formatDate, formatDateTime: progressHelpers.formatDateTime, showError, clearError, uploadImage: async () => "",
    comparePlotNumbers: (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }), generateFlatsFromSpec: () => [],
    blockProgressMode: progressHelpers.blockProgressMode, BLOCK_STAGE_SOURCE_LABEL: progressHelpers.BLOCK_STAGE_SOURCE_LABEL, historyActorName: progressHelpers.historyActorName,
  };
  const r = await runPage(page("block-detail.html"), extractScript(page("block-detail.html")), ctx);
  await wait(30);
  return { ...r, sb };
}

test("block page: no typed % input any more; automatic figure shown with an 'Automatic' label", async () => {
  const { document } = await runBlockPage({ ...BLOCK_BASE, progress_pct: 46.7, progress_calculated: 46.7, progress_override: null });
  assert.equal(document.getElementById("blockProgressInput"), null);
  assert.equal(document.getElementById("saveProgressBtn"), null);
  assert.equal(document.getElementById("blockProgressFigure").textContent, "46.7%");
  assert.equal(document.getElementById("blockProgressMode").textContent, "Automatic");
  assert.equal(document.getElementById("blockOverrideActive").style.display, "none");
});

test("block page: a manual figure above the calculated one shows 'Manual', its note, and a 'Switch back to automatic' button that calls clear_block_override", async () => {
  const block = { ...BLOCK_BASE, progress_pct: 60, progress_calculated: 46.7, progress_override: 60,
    progress_override_note: "Carried over at the block-stages go-live — this was the block's previous manual figure", progress_override_at: "2026-10-17T11:00:00Z" };
  const history = [{ action: "carried_over", new_override: 60, calculated: 46.7, note: block.progress_override_note, changed_at: "2026-10-17T11:00:00Z" }];
  const { document, sb } = await runBlockPage(block, { history });
  assert.equal(document.getElementById("blockProgressMode").textContent, "Manual");
  assert.match(document.getElementById("blockProgressExplain").textContent, /Calculated from the stages: 46\.7%/);
  assert.match(document.getElementById("blockOverrideActive").textContent, /Carried over at the block-stages go-live/);
  assert.match(document.getElementById("blockOverrideHistory").textContent, /Carried over at the block-stages go-live/);
  fireEvent(document.getElementById("clearBlockOverrideBtn"), "click");
  await wait(20);
  const call = sb.calls.find((c) => c.op === "rpc" && c.name === "clear_block_override");
  assert.deepEqual(plain(call.args), { p_block_id: "b1", p_note: "Switched back to automatic" });
});

test("block page: saving a manual figure requires a note (no call without one) and goes through set_block_override", async () => {
  const { document, sb } = await runBlockPage({ ...BLOCK_BASE, progress_pct: 10, progress_calculated: 10, progress_override: null });
  document.getElementById("blockOverrideInput").value = "55";
  fireEvent(document.getElementById("saveBlockOverrideBtn"), "click");
  await wait(10);
  assert.equal(sb.calls.filter((c) => c.name === "set_block_override").length, 0);
  assert.match(document.getElementById("errorBox").textContent, /note/);
  document.getElementById("blockOverrideNote").value = "Checked on site: frame and roof complete";
  fireEvent(document.getElementById("saveBlockOverrideBtn"), "click");
  await wait(20);
  const call = sb.calls.find((c) => c.name === "set_block_override");
  assert.deepEqual(plain(call.args), { p_block_id: "b1", p_percent: 55, p_note: "Checked on site: frame and roof complete" });
  assert.equal(sb.calls.filter((c) => c.op === "update" && c.table === "blocks").length, 0, "block % is never written directly");
});

test("block page: the shared build-stage table shows the source, lets you lower a value and toggle N/A (written to block_milestones)", async () => {
  const { document, sb } = await runBlockPage({ ...BLOCK_BASE, progress_pct: 46.7, progress_calculated: 46.7, progress_override: null });
  const rows = document.querySelectorAll("#blockMilestoneRows tr");
  assert.equal(rows.length, 3);
  assert.match(rows[0].textContent, /Weekly report, 12 Oct 2026/);
  assert.match(rows[2].textContent, /N\/A/);
  assert.equal(document.querySelector('input.block-milestone-percent[data-block-milestone-id="bm3"]').disabled, true);
  const input = document.querySelector('input.block-milestone-percent[data-block-milestone-id="bm1"]');
  input.value = "30";
  fireEvent(input, "change");
  await wait(20);
  assert.deepEqual(plain(sb.calls.find((c) => c.op === "update" && c.table === "block_milestones").payload), { percent: 30 });
  const na = document.querySelector('input.block-milestone-na[data-block-milestone-id="bm3"]');
  na.checked = false;
  fireEvent(na, "change");
  await wait(20);
  assert.deepEqual(plain(sb.calls.filter((c) => c.op === "update" && c.table === "block_milestones")[1].payload), { applicable: true });
});

// ─── Weekly report ─────────────────────────────────────────────────
test("weekly report form: the progress section explains the raise-only stage feed, and the stage dropdown is the shared 33-stage list", () => {
  const html = fs.readFileSync(page("weekly-report-form.html"), "utf8");
  assert.match(html, /id="stageFeedHint"[^>]*>[^<]*only ever raises a stage, never lowers it/);
  assert.equal(progressHelpers.BUILD_MILESTONES.length, 33);
  assert.match(APP_JS, /export const BUILD_MILESTONES = PROGRESS_STAGES\.map\(\(s\) => s\.name\);/);
});

// The real syncGateStatusFromMilestones() from app.js.
const GATE_MILESTONES = extractConst("GATE_MILESTONES");
const syncSrc = APP_JS.slice(APP_JS.indexOf("export async function syncGateStatusFromMilestones("), APP_JS.indexOf("\n}\n", APP_JS.indexOf("export async function syncGateStatusFromMilestones(")) + 3).replace(/^export /, "");
const makeSync = (supabase) => new Function("supabase", "resolvePlotTags", "BUILD_MILESTONES", "GATE_MILESTONES", `${syncSrc}\nreturn syncGateStatusFromMilestones;`)(
  supabase, progressHelpers.resolvePlotTags, progressHelpers.BUILD_MILESTONES, GATE_MILESTONES);

test("weekly report save: quality gates use the same range-aware parser — '22-24' moves every plot's gate in range to Under Review, never further; block names and External move none", async () => {
  const sub = GATE_MILESTONES.substructure_drainage.map((m) => ({ plot: "22-24", milestone: m, percent: 100 }));
  const items = [...sub, { plot: "Flats 14-19", milestone: "Groundworks", percent: 100 }, { plot: "External / Engineering Works", milestone: "Groundworks", percent: 100 }];
  const plots = [{ id: "a", plot_number: "Plot 22" }, { id: "b", plot_number: "Plot 23" }, { id: "c", plot_number: "Plot 24" }, { id: "d", plot_number: "Plot 25" }];
  const gates = [
    { id: "g-a", plot_id: "a", gate_key: "substructure_drainage", status: "not_started" },
    { id: "g-b", plot_id: "b", gate_key: "substructure_drainage", status: "in_progress" },
    { id: "g-c", plot_id: "c", gate_key: "substructure_drainage", status: "approved" },
    { id: "g-d", plot_id: "d", gate_key: "substructure_drainage", status: "not_started" },
  ];
  const sb = mockSupabase({ tables: { plots, blocks: [{ block_name: "Flats 14-19" }], weekly_reports: [{ progress_items: items }], quality_gates: gates } });
  const n = await makeSync(sb)("p1", items);
  assert.equal(n, 2, "plots 22 and 23 advance; 24 is already approved and is left alone; 25 is outside the range");
  const upd = sb.calls.find((c) => c.op === "update" && c.table === "quality_gates");
  assert.deepEqual(plain(upd.payload), { status: "under_review" });
});

test("weekly report save: a block-name or External tag alone advances no gate", async () => {
  const items = GATE_MILESTONES.substructure_drainage.map((m) => ({ plot: "Flats 14-19", milestone: m, percent: 100 }));
  const sb = mockSupabase({ tables: { plots: [{ id: "a", plot_number: "Plot 14" }], blocks: [{ block_name: "Flats 14-19" }], weekly_reports: [{ progress_items: items }], quality_gates: [{ id: "g", plot_id: "a", gate_key: "substructure_drainage", status: "not_started" }] } });
  assert.equal(await makeSync(sb)("p1", items), 0);
  assert.equal(sb.calls.filter((c) => c.op === "update").length, 0);
});

test("weekly report save: gates use the tightened parser too — '22' doesn't hit 22A/22B, 'block1' isn't plot 1, an ambiguous tag moves nothing", async () => {
  const items = GATE_MILESTONES.substructure_drainage.flatMap((m) => ["22", "block1", "9"].map((plot) => ({ plot, milestone: m, percent: 100 })));
  const plots = [{ id: "a", plot_number: "22A" }, { id: "b", plot_number: "22B" }, { id: "c", plot_number: "Plot 1" }, { id: "d", plot_number: "Plot 9" }, { id: "e", plot_number: "Unit 9" }];
  const gates = plots.map((p) => ({ id: `g-${p.id}`, plot_id: p.id, gate_key: "substructure_drainage", status: "not_started" }));
  const sb = mockSupabase({ tables: { plots, blocks: [], weekly_reports: [{ progress_items: items }], quality_gates: gates } });
  assert.equal(await makeSync(sb)("p1", items), 0);
  assert.equal(sb.calls.filter((c) => c.op === "update").length, 0);
});

test("plotProgressMode / externalWorksStale helpers", () => {
  const { plotProgressMode, externalWorksStale } = progressHelpers;
  assert.equal(plotProgressMode({ progress_override: null, progress_calculated: 10 }), "auto");
  assert.equal(plotProgressMode({ progress_override: 50, progress_calculated: 10 }), "manual");
  assert.equal(plotProgressMode({ progress_override: 50, progress_calculated: 50 }), "auto");
  const now = new Date("2026-10-17T12:00:00Z");
  const set = "2026-09-01T12:00:00Z";
  assert.equal(externalWorksStale({ status: "active", external_works_share_set_at: set, external_works_updated_at: "2026-09-25T12:00:00Z" }, now), true, "22 days");
  assert.equal(externalWorksStale({ status: "active", external_works_share_set_at: set, external_works_updated_at: "2026-09-27T12:00:00Z" }, now), false, "20 days");
  assert.equal(externalWorksStale({ status: "active", external_works_updated_at: "2026-01-01T00:00:00Z", created_at: "2025-01-01" }, now), false, "never stale before the share is first set");
  assert.equal(externalWorksStale({ status: "complete", external_works_share_set_at: set, external_works_updated_at: set }, now), false);
  const { historyActorName, normalisedPackageShare } = progressHelpers;
  assert.equal(historyActorName({ action: "set", changed_by_name: "Fake Person" }), "Fake Person");
  assert.equal(historyActorName({ action: "set", changed_by_name: null }), "A team member");
  assert.equal(historyActorName({ action: "set", changed_by_name: "x@y.test" }), "A team member");
  assert.equal(historyActorName({ action: "carried_over" }), "Automatic");
  assert.equal(normalisedPackageShare({ share: 30 }, [{ share: 30 }, { share: 45 }]), 40);
});
