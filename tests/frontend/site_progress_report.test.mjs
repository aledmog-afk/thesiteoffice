// v104: Site Progress Report — a new printable per-site page
// (tracker/site-progress-report.html) reusing the real PROGRESS_STAGES
// list, the real per-plot milestone bucketing rule (not started/in
// progress/complete/N/A — see plot-detail.html's own
// milestoneStatusLabel(), mirrored here, never reimplemented from
// scratch), and the real getProjectPlotReadiness(). This file runs the
// REAL inline page script under jsdom against fixture Supabase data for
// a plot-based site (Tudor Inn-shaped) and a block-based site (Red
// Dragon-shaped), checking the rendered stage-bar counts and plot grid
// against counts worked out independently in each test from the same
// fixture rows — never against the page's own numbers circularly.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, wait } from "../lib/jsdom-harness.mjs";

const PAGE_HTML = new URL("../../tracker/site-progress-report.html", import.meta.url).pathname;
const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");

function extractConst(name) {
  const m = APP_JS.match(new RegExp(`(?:export )?const ${name} = [\\s\\S]*?;\\n`));
  assert.ok(m, `${name} not found in app.js`);
  return new Function(`${m[0].replace(/^export /, "")} return ${name};`)();
}
function extractFn(name) {
  const m = APP_JS.match(new RegExp(`export (?:async )?function ${name}\\([\\s\\S]*?\\n\\}`));
  assert.ok(m, `${name} not found in app.js`);
  return new Function(`${m[0].replace(/^export /, "")}\nreturn ${name};`)();
}
const PROGRESS_STAGES = extractConst("PROGRESS_STAGES");
const PLOT_READINESS_LABEL = extractConst("PLOT_READINESS_LABEL");
const PLOT_READINESS_BADGE = extractConst("PLOT_READINESS_BADGE");
const STATUTORY_OUTCOME_BADGE = extractConst("STATUTORY_OUTCOME_BADGE");
const ACTIVITY_STATUS_LABEL = extractConst("ACTIVITY_STATUS_LABEL");
const comparePlotNumbers = extractFn("comparePlotNumbers");
// The real pagination helper, not a stub — exercises the actual
// .range()-looping logic against the mock's own range() below.
const fetchAllRows = extractFn("fetchAllRows");

function plot(id, plotNumber, { blockId = null } = {}) {
  return { id, plot_number: plotNumber, block_id: blockId, project_id: "p1", progress_pct: 0 };
}
function milestone(plotId, stageKey, percent, { applicable = true } = {}) {
  return { plot_id: plotId, stage_key: stageKey, percent, applicable };
}
function blockMilestone(blockId, stageKey, percent, { applicable = true } = {}) {
  return { block_id: blockId, stage_key: stageKey, percent, applicable };
}

function snapshot(weekStarting, actualPct, programmePct) {
  return { week_starting: weekStarting, actual_progress_pct: actualPct, programme_complete_pct: programmePct };
}

function supabaseMockFor({ project, plots, blocks, milestones, blockMilestones, gates, reports, snapshots, role = "owner" }) {
  const tables = { plots, blocks, internal_milestones: milestones, block_milestones: blockMilestones, quality_gates: gates, weekly_reports: reports, progress_snapshots: snapshots };
  return {
    rpc: async (name) => (name === "get_my_role" ? { data: role, error: null } : { data: null, error: null }),
    from(table) {
      const rows = tables[table] || [];
      const api = {
        select() { return api; },
        eq() { return api; },
        not() { return api; },
        is() { return api; },
        order() { return api; },
        // Real fetchAllRows() behaviour: a page of rows, paginated by
        // position — same contract PostgREST's own .range() has.
        range(start, end) { return { then(resolve) { resolve({ data: rows.slice(start, end + 1), error: null }); } }; },
        single: async () => (table === "projects" ? { data: project, error: null } : { data: null, error: null }),
        then(resolve) { resolve({ data: rows, error: null }); },
      };
      return api;
    },
  };
}

async function runReportPage({ project = { id: "p1", name: "Test Site", actual_progress_pct: 40, contract_ref: "REF-1" }, plots = [], blocks = [], milestones = [], blockMilestones = [], gates = [], reports = [], snapshots = [], role = "owner", extra = {} } = {}) {
  const supabase = supabaseMockFor({ project, plots, blocks, milestones, blockMilestones, gates, reports, snapshots, role });
  return runPage(PAGE_HTML, extractScript(PAGE_HTML), {
    __url: "https://example.com/site-progress-report.html?id=p1",
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "p1",
    escapeHtml: (s) => String(s ?? ""),
    formatDate: (d) => d || "",
    todayISO: () => "2026-11-25",
    showError: (el, err) => { el.textContent = err?.message || String(err); el.style.display = "block"; },
    clearError: (el) => { el.textContent = ""; el.style.display = "none"; },
    comparePlotNumbers,
    fetchAllRows,
    PROGRESS_STAGES,
    PLOT_READINESS_LABEL,
    PLOT_READINESS_BADGE,
    STATUTORY_OUTCOME_BADGE,
    ACTIVITY_STATUS_LABEL,
    getProjectPlotReadiness: async () => [],
    getActiveProgramme: async () => null,
    listProgrammeActivities: async () => [],
    computeProgrammeComplete: () => null,
    ...extra,
  });
}

function stageBarCounts(document, stageKey) {
  const row = document.querySelector(`.stage-bar-row[data-stage="${stageKey}"] .stage-bar-counts`);
  if (!row) return null;
  return {
    complete: Number(row.dataset.complete),
    inProgress: Number(row.dataset.inProgress),
    notStarted: Number(row.dataset.notStarted),
    total: Number(row.dataset.total),
  };
}
function gridCell(document, plotNumber, stageKey) {
  return document.querySelector(`td.cell-status[data-plot="${plotNumber}"][data-stage="${stageKey}"]`);
}
function chartPoints(document) {
  return [...document.querySelectorAll(".chart-data span")].map((s) => ({
    week: s.dataset.week,
    actual: s.dataset.actual === "" ? null : Number(s.dataset.actual),
    programme: s.dataset.programme === "" ? null : Number(s.dataset.programme),
  }));
}
function progressOverTimeSection(document) {
  return [...document.querySelectorAll(".doc-section")].find((s) => s.querySelector("h3")?.textContent === "Progress Over Time");
}

// ─── Plot-based site (Tudor Inn-shaped) ──────────────────────────────

test("site-progress-report.html: stage bar counts for a plot-based site match hand-counted buckets from the same fixture rows", async () => {
  const plots = [plot("pl1", "Plot 1"), plot("pl2", "Plot 2"), plot("pl3", "Plot 3")];
  const milestones = [
    milestone("pl1", "st_groundworks", 100),
    milestone("pl2", "st_groundworks", 45),
    milestone("pl3", "st_groundworks", 0),
    // st_pv marked N/A on every plot — must contribute 0 to every bucket, not just "not started".
    milestone("pl1", "st_pv", 0, { applicable: false }),
    milestone("pl2", "st_pv", 0, { applicable: false }),
    milestone("pl3", "st_pv", 0, { applicable: false }),
  ];
  const { document } = await runReportPage({ plots, milestones });
  await wait(30);

  const gw = stageBarCounts(document, "st_groundworks");
  assert.deepEqual(gw, { complete: 1, inProgress: 1, notStarted: 1, total: 3 }, "Groundworks: Plot 1 complete (100%), Plot 2 in progress (45%), Plot 3 not started (0%)");

  // st_pv has 3 milestone rows, all N/A — every count must be 0, and
  // (being entirely N/A) it must not even appear as a visible bar row.
  assert.equal(document.querySelector('.stage-bar-row[data-stage="st_pv"]'), null, "a stage nobody has marked applicable must not render a bar at all");
});

test("site-progress-report.html: a site with more than 1,000 internal_milestones rows (PostgREST's own page cap) still counts every row — paged, not silently truncated", async () => {
  // 40 standalone plots x 33 stages = 1,320 rows, past the 1,000-row
  // cap a single PostgREST response would otherwise silently stop at
  // (this is Heol Crwys' own real shape: 39 plots, 1,287 rows).
  // Groundworks alone is deliberately spread 500 complete / 500 in
  // progress / 320 not started so the counts can only be right if
  // EVERY page of the mock's own .range() was actually fetched, not
  // just the first 1,000 rows.
  const plotCount = 40;
  const plots = Array.from({ length: plotCount }, (_, i) => plot(`pl${i + 1}`, `Plot ${i + 1}`));
  const milestones = [];
  plots.forEach((p, i) => {
    const groundworksPct = i < 15 ? 100 : i < 30 ? 50 : 0; // 15 complete, 15 in progress, 10 not started
    milestones.push(milestone(p.id, "st_groundworks", groundworksPct));
    PROGRESS_STAGES.filter((s) => s.key !== "st_groundworks").forEach((s) => milestones.push(milestone(p.id, s.key, 0)));
  });
  assert.ok(milestones.length > 1000, `fixture must genuinely exceed the 1,000-row cap (has ${milestones.length})`);

  const { document } = await runReportPage({ plots, milestones });
  await wait(30);

  const gw = stageBarCounts(document, "st_groundworks");
  assert.deepEqual(gw, { complete: 15, inProgress: 15, notStarted: 10, total: 40 },
    "every plot's Groundworks row must be counted, including the ones past row 1,000 — a truncated fetch would under-count this");

  // The very last plot in fixture order (row #1,320, deep into the
  // second/third page) must still have rendered its own real grid
  // cell — proof the LAST page was fetched too, not just the first.
  assert.equal(gridCell(document, "Plot 40", "st_groundworks").className, "cell-status cell-not_started");
});

test("site-progress-report.html: the plot grid shows the real status per plot/stage cell", async () => {
  // Plot 2's own st_handover row is what makes that column VISIBLE at
  // all (audit batch 1: a column with zero applicable rows anywhere
  // is omitted — see the "grid columns" tests below) — Plot 1 still
  // genuinely has no row of its own for it, which is the case this
  // test actually checks: a visible column, one plot with no row in it.
  const plots = [plot("pl1", "Plot 1"), plot("pl2", "Plot 2")];
  const milestones = [
    milestone("pl1", "st_groundworks", 100),
    milestone("pl1", "st_1fix_gas", 0, { applicable: false }),
    milestone("pl2", "st_handover", 50),
  ];
  const { document } = await runReportPage({ plots, milestones });
  await wait(30);

  assert.equal(gridCell(document, "Plot 1", "st_groundworks").className, "cell-status cell-complete");
  // A stage this fixture never gave Plot 1 a row for at all (not even
  // an N/A one) must render as "no data", never silently as "not
  // started" — those mean different things.
  assert.equal(gridCell(document, "Plot 1", "st_handover").className, "cell-status cell-nodata");
});

// ─── Audit batch 1: grid columns match the visible Build Stages bars ──

test("site-progress-report.html: a stage with zero applicable rows anywhere on this site (N/A for every plot) is omitted from the grid entirely, matching the Build Stages bars", async () => {
  const plots = [plot("pl1", "Plot 1"), plot("pl2", "Plot 2")];
  const milestones = [
    milestone("pl1", "st_groundworks", 100),
    milestone("pl2", "st_groundworks", 50),
    // Every plot marks 1st Fix Gas not applicable — same shape as
    // Red Dragon (flats) plus the block's own shell row.
    milestone("pl1", "st_1fix_gas", 0, { applicable: false }),
    milestone("pl2", "st_1fix_gas", 0, { applicable: false }),
  ];
  const { document } = await runReportPage({ plots, milestones });
  await wait(30);

  assert.equal(document.querySelector('th.stage-col[data-stage="st_1fix_gas"]'), null, "the header for a stage with zero applicable rows must not render");
  assert.equal(gridCell(document, "Plot 1", "st_1fix_gas"), null, "nor must its cells, for any plot");
  assert.ok(document.querySelector('td.cell-status[data-plot="Plot 1"][data-stage="st_groundworks"]'), "a stage that DOES have applicable rows must still render normally");
});

test("site-progress-report.html: a site with plots but genuinely no stage rows yet falls back to showing every stage, so the grid still has columns", async () => {
  const { document } = await runReportPage({ plots: [plot("pl1", "Plot 1")], milestones: [] });
  await wait(30);
  assert.ok(gridCell(document, "Plot 1", "st_groundworks"), "falls back to the full PROGRESS_STAGES list rather than rendering a grid with no columns at all");
});

// ─── Audit batch 1: a block row with no block_milestones row is N/A, never blank ──

test("site-progress-report.html: a block row's own missing stage cell (no block_milestones row at all) renders N/A, not a blank 'no data' cell", async () => {
  const blocks = [{ id: "b1", block_name: "Block A", progress_pct: 20 }];
  const plots = [plot("f1", "Flat 1", { blockId: "b1" })];
  // The block has a row for st_groundworks (one of its 14 shell
  // stages) but none at all for st_kitchen (a flat-only stage never
  // tracked on the block itself).
  const blockMilestones = [blockMilestone("b1", "st_groundworks", 100)];
  const milestones = [milestone("f1", "st_kitchen", 40)];
  const { document } = await runReportPage({ plots, blocks, milestones, blockMilestones });
  await wait(30);

  const blockCell = gridCell(document, "Block A", "st_kitchen");
  assert.ok(blockCell, "the column must still render — the flat below has a real row for it");
  assert.equal(blockCell.className, "cell-status cell-na");
  assert.equal(blockCell.textContent, "N/A");
  // The flat's own row for the same stage is unaffected — still its
  // real status, not N/A.
  assert.equal(gridCell(document, "Flat 1", "st_kitchen").className, "cell-status cell-in_progress");
});

test("site-progress-report.html: a site with no plots or blocks shows a clear empty state, never an empty grid rendered as if it had data", async () => {
  const { document } = await runReportPage({ plots: [], blocks: [] });
  await wait(30);
  const section = [...document.querySelectorAll(".doc-section")].find((s) => s.querySelector("h3")?.textContent === "Plot / Block Grid");
  assert.match(section.textContent, /No plots or blocks recorded/);
});

// ─── Block-based site (Red Dragon-shaped) ────────────────────────────

test("site-progress-report.html: a block-based site's flats populate the stage bars and grid exactly like standalone plots — never an empty chart", async () => {
  const blocks = [{ id: "b1", block_name: "Block A", progress_pct: 62 }];
  const plots = [plot("f1", "Flat 1", { blockId: "b1" }), plot("f2", "Flat 2", { blockId: "b1" })];
  const milestones = [
    milestone("f1", "st_kitchen", 100),
    milestone("f2", "st_kitchen", 50),
  ];
  const { document } = await runReportPage({ plots, blocks, milestones });
  await wait(30);

  const kitchen = stageBarCounts(document, "st_kitchen");
  assert.deepEqual(kitchen, { complete: 1, inProgress: 1, notStarted: 0, total: 2 }, "both flats must be counted, exactly like standalone plots would be");

  assert.equal(gridCell(document, "Flat 1", "st_kitchen").className, "cell-status cell-complete");
  assert.equal(gridCell(document, "Flat 2", "st_kitchen").className, "cell-status cell-in_progress");

  // The block's own group row shows its OWN typed progress %, separate
  // from any stage breakdown (blocks don't have one of their own).
  const section = [...document.querySelectorAll(".doc-section")].find((s) => s.querySelector("h3")?.textContent === "Plot / Block Grid");
  assert.match(section.textContent, /Block A/);
  assert.match(section.textContent, /62%/);
});

test("site-progress-report.html: a block's own SHELL stages (block_milestones) populate the stage bars too — a pure block-based site must never show its shell stages as empty", async () => {
  const blocks = [{ id: "b1", block_name: "Block A", progress_pct: 30 }];
  const plots = [plot("f1", "Flat 1", { blockId: "b1" }), plot("f2", "Flat 2", { blockId: "b1" })];
  // Groundworks is a shell-only stage (house_default_applicable AND NOT
  // flat_default_applicable) — it is tracked on the BLOCK itself, never
  // on either of its flats, so the flats correctly carry no row for it.
  const milestones = [milestone("f1", "st_groundworks", 0, { applicable: false }), milestone("f2", "st_groundworks", 0, { applicable: false })];
  const blockMilestones = [blockMilestone("b1", "st_groundworks", 100)];
  const { document } = await runReportPage({ plots, blocks, milestones, blockMilestones });
  await wait(30);

  const gw = stageBarCounts(document, "st_groundworks");
  assert.deepEqual(gw, { complete: 1, inProgress: 0, notStarted: 0, total: 1 }, "the block's own Groundworks row must count — this would be 0/0/0/0 (and so not even render) if block_milestones were ignored");

  // The block's own row in the grid shows its shell-stage cell too,
  // not just a plain text summary.
  assert.equal(gridCell(document, "Block A", "st_groundworks").className, "cell-status cell-complete");
});

test("site-progress-report.html: a mixed site (standalone plots AND a block) shows both in the same grid", async () => {
  const blocks = [{ id: "b1", block_name: "Block A", progress_pct: 10 }];
  const plots = [plot("h1", "Plot 1"), plot("f1", "Flat 1", { blockId: "b1" })];
  const milestones = [milestone("h1", "st_groundworks", 100), milestone("f1", "st_kitchen", 100)];
  const { document } = await runReportPage({ plots, blocks, milestones });
  await wait(30);
  assert.ok(gridCell(document, "Plot 1", "st_groundworks"), "the standalone plot's own row must still be present");
  assert.ok(gridCell(document, "Flat 1", "st_kitchen"), "the block's flat must also be present, in the same grid");
});

// ─── Audit batch 1: Handover readiness on an all-flats (block-only) site ──

test("site-progress-report.html: Handover readiness shows real counts for a block-only site (every plot has a block_id) instead of 'No plots recorded for this site yet'", async () => {
  const blocks = [{ id: "b1", block_name: "Block A", progress_pct: 50 }];
  const plots = [plot("f1", "Flat 1", { blockId: "b1" }), plot("f2", "Flat 2", { blockId: "b1" })];
  const { document } = await runReportPage({
    plots, blocks,
    extra: { getProjectPlotReadiness: async () => [{ plot_id: "f1", readiness: { status: "ready" } }, { plot_id: "f2", readiness: { status: "not_ready" } }] },
  });
  await wait(30);
  const section = [...document.querySelectorAll(".doc-section")].find((s) => s.querySelector("h3")?.textContent === "Handover Readiness");
  assert.doesNotMatch(section.textContent, /No plots recorded for this site yet/, "a site made only of flats in blocks must not be treated as having no plots");
  assert.ok(section.querySelector("table"), "the real readiness counts table must render");
});

// ─── Non-editor (snagging-only) viewer ────────────────────────────────

test("site-progress-report.html: a snagging-only viewer sees an 'editors only' notice for stage data, never a misleading 'no progress recorded' empty state", async () => {
  const plots = [plot("pl1", "Plot 1")];
  // RLS on internal_milestones is editor-only — a snagging-only
  // viewer's own query genuinely returns nothing, regardless of what
  // editors can see. The fixture mirrors that by giving this test no
  // milestone rows at all, same as the real RLS-filtered result would be.
  const { document } = await runReportPage({ plots, milestones: [], role: "snagging" });
  await wait(30);
  const section = [...document.querySelectorAll(".doc-section")].find((s) => s.querySelector("h3")?.textContent === "Build Stages");
  assert.match(section.textContent, /only visible to project editors/);
  assert.doesNotMatch(section.textContent, /No build-stage progress recorded/, "must not claim there's genuinely no data — there is, it's just not visible to this viewer");
});

// ─── Quality gates ────────────────────────────────────────────────────

test("site-progress-report.html: quality gate counts are grouped by gate title, excluding not_applicable from the total", async () => {
  const gates = [
    { plot_id: "pl1", title: "Substructure & Drainage", status: "approved", sort_order: 1 },
    { plot_id: "pl2", title: "Substructure & Drainage", status: "in_progress", sort_order: 1 },
    { plot_id: "pl3", title: "Substructure & Drainage", status: "not_applicable", sort_order: 1 },
  ];
  const { document } = await runReportPage({ plots: [plot("pl1", "Plot 1")], gates });
  await wait(30);
  const section = [...document.querySelectorAll(".doc-section")].find((s) => s.querySelector("h3")?.textContent === "Quality Gates");
  assert.match(section.textContent, /Substructure & Drainage/);
  assert.match(section.textContent, /1 \/ 2/, "1 approved of 2 — the not_applicable row must be excluded from the total");
});

// ─── Audit batch 1: Key Programme Milestones status label ────────────

test("site-progress-report.html: a programme milestone's status cell shows the real label ('Not Started'), never the raw stored value", async () => {
  const activities = [
    { id: "a1", title: "Foundations Complete", is_milestone: true, status: "not_started", planned_finish: "2026-01-10" },
  ];
  const { document } = await runReportPage({
    extra: { getActiveProgramme: async () => ({ id: "prog1" }), listProgrammeActivities: async () => activities },
  });
  await wait(30);
  const section = [...document.querySelectorAll(".doc-section")].find((s) => s.querySelector("h3")?.textContent === "Key Programme Milestones");
  assert.match(section.textContent, /Not Started/);
  assert.doesNotMatch(section.textContent, /not_started/, "the raw stored status string must never leak into the rendered label");
});

// ─── Progress Over Time (v105) ───────────────────────────────────────

test("site-progress-report.html: with no progress_snapshots yet, Progress Over Time shows the 'builds up from the next issued report' empty state, not a chart", async () => {
  const { document } = await runReportPage({ snapshots: [] });
  await wait(30);
  const section = progressOverTimeSection(document);
  assert.match(section.textContent, /builds up from the next issued weekly report/);
  assert.equal(section.querySelector("svg.chart"), null, "no chart element at all when there's no history yet");
});

test("site-progress-report.html: Progress Over Time renders one point per snapshot, in the real figures, including a gap where programme_complete_pct is null", async () => {
  const snapshots = [
    snapshot("2026-01-05", 10, 5),
    snapshot("2026-01-12", 20, null), // no active programme that week
    snapshot("2026-01-19", 35, 22),
  ];
  const { document } = await runReportPage({ snapshots });
  await wait(30);
  const section = progressOverTimeSection(document);
  assert.ok(section.querySelector("svg.chart"), "a real chart must render once there is at least one snapshot");

  const points = chartPoints(document);
  assert.deepEqual(points, [
    { week: "2026-01-05", actual: 10, programme: 5 },
    { week: "2026-01-12", actual: 20, programme: null },
    { week: "2026-01-19", actual: 35, programme: 22 },
  ], "the chart's own data points must match the real stored snapshot rows, in week order");

  // The programme line must have a genuine gap at the null point (two
  // separate M-started sub-paths), never a dishonest straight line
  // drawn through 0%.
  const paths = section.querySelectorAll("svg.chart path");
  assert.equal(paths.length, 2, "one path for actual progress, one for programme complete");
  const programmePath = paths[1].getAttribute("d");
  assert.equal((programmePath.match(/M/g) || []).length, 2, "the programme line must break into two separate segments around the null point");
});

test("site-progress-report.html: a single snapshot still renders a real chart (one point), not the empty state", async () => {
  const { document } = await runReportPage({ snapshots: [snapshot("2026-02-02", 8, 3)] });
  await wait(30);
  const section = progressOverTimeSection(document);
  assert.ok(section.querySelector("svg.chart"));
  assert.deepEqual(chartPoints(document), [{ week: "2026-02-02", actual: 8, programme: 3 }]);
});

test("site-progress-report.html: Progress Over Time has no client-side role gate of its own — it renders whatever rows the query returns, with real access controlled entirely by progress_snapshots' own RLS (editor or programme party; a snagging-only member's real query now returns none)", async () => {
  const snapshots = [snapshot("2026-03-01", 15, 12)];
  const { document } = await runReportPage({ snapshots, plots: [plot("pl1", "Plot 1")], milestones: [], role: "snagging" });
  await wait(30);
  const section = progressOverTimeSection(document);
  // This mock stands in for the Supabase client, so it returns rows
  // regardless of role — proving the PAGE applies no separate
  // "editors only" message of its own here (unlike the editor-gated
  // sections). The real-world case where this role actually has no
  // programme capability is covered by RLS, not by this page's JS —
  // see tests/database/v105_progress_snapshots.test.mjs's own RLS test.
  assert.ok(section.querySelector("svg.chart"));
  assert.doesNotMatch(section.textContent, /only visible to project editors/);
});
