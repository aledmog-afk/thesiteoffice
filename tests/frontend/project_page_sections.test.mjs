// PR3 (tidy the project page) — project.html's REAL inline script
// under jsdom. Two things proven here: the ~20 tiles are grouped into
// four named sections (Progress; Quality & Snags; Reports; Commercial
// & Admin), each tile keeping its own id/stats exactly as before, and
// a tile whose own stats are genuinely all zero gets the "tile-empty"
// CSS class (still a normal, clickable link — just visually quieter).
import { test } from "node:test";
import assert from "node:assert/strict";
import { progressHelpers } from "../lib/progress_helpers.mjs";
import { extractScript, runPage, wait } from "../lib/jsdom-harness.mjs";

const PROJECT_HTML = new URL("../../tracker/project.html", import.meta.url).pathname;

// A richer per-table mock than dashboard_programme_totals.test.mjs's
// own permissiveFrom() — this one actually returns the rows/counts a
// test asks for, per table, since muting depends on real counts.
function mockSupabaseFrom(tables = {}) {
  return (table) => {
    const rows = tables[table] || [];
    const api = {
      select(_cols, opts) {
        if (opts && opts.count === "exact" && opts.head) {
          return { eq: () => ({ eq: () => Promise.resolve({ count: rows.length, error: null }), then: (r) => r({ count: rows.length, error: null }) }) };
        }
        return api;
      },
      eq() { return api; },
      order() { return api; },
      in() { return api; },
      single: async () => ({ data: rows[0] || { name: "Test Site" }, error: null }),
      then(resolve) { resolve({ data: rows, error: null }); },
    };
    return api;
  };
}

async function runProjectPage({ tables = {}, counts, plotReadinessRows = [], myRole = "owner", extra = {} } = {}) {
  return runPage(PROJECT_HTML, extractScript(PROJECT_HTML), {
    ...progressHelpers,
    __url: "https://example.com/project.html?id=p1",
    supabase: {
      from: mockSupabaseFrom(tables),
      rpc: (name) => Promise.resolve(name === "get_my_role" ? { data: myRole, error: null } : { data: [], error: null }),
      auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    },
    getParam: () => "p1",
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    escapeHtml: (s) => String(s ?? ""),
    formatDate: (d) => d || "",
    showError: (el, err) => { el.textContent = (err && err.message) || String(err); },
    clearError: (el) => { el.textContent = ""; },
    RAG_LABEL: { red: "Red", amber: "Amber", green: "Green" },
    renderProgressBlock: () => "",
    getProjectControlSummary: async () => ({ actions: [], counts: counts || { openActions: 0, overdue: 0, dueToday: 0, dueSoon: 0, blocked: 0, highCritical: 0, overdueProgrammeActivities: 0, overdueProgrammeMilestones: 0, materialForecastLateProgrammeActivities: 0, forecastLateProgrammeMilestones: 0 }, status: { level: "on_track", label: "On Track", reason: "test" } }),
    getAttentionActions: async () => [],
    getMemberEmailMap: async () => ({}),
    getProjectPlotReadiness: async () => plotReadinessRows,
    CONTROL_LEVEL_BADGE: { attention: "badge-red", watch: "badge-amber", on_track: "badge-green" },
    ACTION_PRIORITY_LABEL: {}, ACTION_PRIORITY_BADGE: {}, ACTION_STATUS_LABEL: {}, ACTION_STATUS_BADGE: {}, ACTION_DUE_LABEL: {}, ACTION_DUE_BADGE: {},
    geocodePostcode: async () => null,
    recalculateActualProgress: async () => {},
    generateMissingPlots: async () => {},
    suggestPlotProgress: () => null,
    EXTERNAL_WORKS_TAG: "external-works",
    monthStartISO: () => "2026-06-01",
    isFindingOutstanding: () => false,
    isSnagOutstanding: (s) => s.status !== "closed" && s.status !== "rejected",
    categoriseSnag: () => ({ overdue: false, dueToday: false, dueSoon: false, highPriority: false }),
    getMyCommercialRole: async () => null,
    commercialCapabilities: () => ({ canView: false }),
    getMyToolboxTalkRole: async () => null,
    toolboxTalkCapabilities: () => ({ canView: false }),
    ...extra,
  });
}

test("project.html: tiles are grouped under four named sections, each with the right tiles", async () => {
  const { document } = await runProjectPage();
  await wait(30);
  const headings = Array.from(document.querySelectorAll(".tile-section-heading")).map((h) => h.textContent);
  assert.deepEqual(headings, ["Progress", "Quality & Snags", "Reports", "Commercial & Admin"]);

  function sectionFor(tileId) {
    const tile = document.getElementById(tileId);
    const heading = Array.from(tile.parentElement.previousElementSibling ? [tile.parentElement.previousElementSibling] : []);
    return heading[0]?.textContent;
  }
  assert.equal(sectionFor("plotHandoversTile"), "Progress");
  assert.equal(sectionFor("siteProgressReportTile"), "Progress");
  assert.equal(sectionFor("programmeTile"), "Progress");
  assert.equal(sectionFor("snaggingTile"), "Quality & Snags");
  assert.equal(sectionFor("hsAuditsTile"), "Quality & Snags");
  assert.equal(sectionFor("actionsTile"), "Quality & Snags");
  assert.equal(sectionFor("inspectionsTile"), "Quality & Snags");
  assert.equal(sectionFor("reportsTile"), "Reports");
  assert.equal(sectionFor("monthlyReportsTile"), "Reports");
  assert.equal(sectionFor("weatherReportTile"), "Reports");
  assert.equal(sectionFor("siteDiaryTile"), "Reports");
  assert.equal(sectionFor("siteMeetingNotesTile"), "Reports");
  assert.equal(sectionFor("commercialsTile"), "Commercial & Admin");
  assert.equal(sectionFor("rfisTile"), "Commercial & Admin");
  assert.equal(sectionFor("queriesTile"), "Commercial & Admin");
  assert.equal(sectionFor("drawingsTile"), "Commercial & Admin");
  assert.equal(sectionFor("documentsTile"), "Commercial & Admin");
});

test("project.html: a tile with genuinely nothing logged yet is muted (tile-empty), but stays a normal clickable link", async () => {
  const { document } = await runProjectPage({ tables: {} });
  await wait(30);
  const reportsTile = document.getElementById("reportsTile");
  assert.ok(reportsTile.classList.contains("tile-empty"));
  assert.equal(reportsTile.tagName, "A");
  assert.ok(reportsTile.getAttribute("href"));
});

test("project.html: a tile with real content is never muted", async () => {
  const { document } = await runProjectPage({
    tables: { weekly_reports: [{ id: "r1" }, { id: "r2" }] },
  });
  await wait(30);
  assert.equal(document.getElementById("reportsTile").classList.contains("tile-empty"), false);
});

test("project.html: the snagging tile is muted only when there are genuinely no snag items at all, not just zero open/overdue ones", async () => {
  const { document: emptyDoc } = await runProjectPage({ tables: {} });
  await wait(30);
  assert.ok(emptyDoc.getElementById("snaggingTile").classList.contains("tile-empty"));

  const { document: closedOnlyDoc } = await runProjectPage({
    tables: { snag_items: [{ id: "s1", status: "closed" }] },
  });
  await wait(30);
  assert.equal(closedOnlyDoc.getElementById("snaggingTile").classList.contains("tile-empty"), false, "a snag list that's all closed still has real content — it must not read as empty");
});

test("project.html: a snagging-only member never sees the Progress section at all — heading included, not just its tiles", async () => {
  const { document } = await runProjectPage({ myRole: "snagging" });
  await wait(30);
  assert.equal(document.getElementById("progressSectionWrap").style.display, "none", "the whole Progress section (heading + tiles) must be hidden, not just leave its heading floating over nothing");
  // The other three sections keep at least one tile for a snagging-
  // only member (Snagging/Site Diary/Meeting Notes/Documents), so
  // their own headings must stay visible.
  assert.notEqual(document.getElementById("snaggingTile").style.display, "none");
});

test("project.html: the merged Control Summary card no longer has a separate 'Plot Summary' sub-section — plot-readiness cards render straight into the one totals bar", async () => {
  const { document } = await runProjectPage({
    plotReadinessRows: [{ plot: { id: "p1" }, readiness: { status: "ready" } }],
  });
  await wait(30);
  assert.equal(document.getElementById("plotSummaryWrap"), null, "the nested Plot Summary wrapper must be gone entirely");
  assert.match(document.getElementById("controlTotalsBar").textContent, /Ready/);
});
