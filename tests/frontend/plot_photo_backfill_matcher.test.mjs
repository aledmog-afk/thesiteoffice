// Plot Photos PR 5 of 5: the read-only weekly report photo plot_area ->
// plot_id backfill matcher (scripts/plot-photo-backfill-matcher.mjs).
// Pure functions, no DB, no network — this module only ever proposes;
// it never writes anything.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONFIDENCE, classifyPlotArea, buildBackfillRows, sortBackfillRows,
  buildBackfillCsv, guardFormulaText, csvCell, summariseBackfillRows,
} from "../../scripts/plot-photo-backfill-matcher.mjs";

const PROJECT_A = "aaaaaaaa-0000-4000-8000-000000000001";
const PROJECT_B = "bbbbbbbb-0000-4000-8000-000000000002";

function plots(project = PROJECT_A, numbers = ["Plot 1", "Plot 2", "Plot 12", "Plot 23", "Plot 4", "Plot 7"]) {
  return numbers.map((n, i) => ({ id: `${project}-plot-${i + 1}`, project_id: project, plot_number: n }));
}

function photo(overrides = {}) {
  return { url: "p1/reports/a.jpg", plot_area: "", plot_id: null, category: "", caption: "", ...overrides };
}

function report(overrides = {}) {
  return { id: "r1", project_id: PROJECT_A, week_starting: "2026-12-01", week_ending: "2026-12-07", status: "draft", photos: [], ...overrides };
}

// ─── classifyPlotArea: high confidence ─────────────────────────────

test("high: a single plot token matching exactly one plot in the project", () => {
  const idx = new Map([[PROJECT_A, indexOf(plots())]]);
  for (const [text, want] of [
    ["Plot 1", "Plot 1"], ["1", "Plot 1"], ["Plot 23", "Plot 23"],
    ["P4", "Plot 4"], ["Flat 7", "Plot 7"], ["Unit 12", "Plot 12"],
    ["  plot   1  ".trim(), "Plot 1"], ["PLOT 1", "Plot 1"], ["plot1", "Plot 1"],
  ]) {
    const r = classifyPlotArea(text, PROJECT_A, idx);
    assert.equal(r.confidence, CONFIDENCE.HIGH, `${text} -> ${JSON.stringify(r)}`);
    assert.equal(r.plot.plot_number, want, text);
  }
});

function indexOf(plotList) {
  // Mirrors the matcher's own internal index for these specific tests
  // (classifyPlotArea takes a pre-built index, built here the same way
  // buildBackfillRows builds it via buildPlotIndex internally).
  const m = new Map();
  const RE = /^(?:plot|flat|unit|no\.?|p)?[\s.#]*([0-9]+)([a-z]?)$/i;
  for (const p of plotList) {
    const mm = RE.exec(String(p.plot_number).trim());
    if (!mm) continue;
    const key = `${Number(mm[1])}${(mm[2] || "").toLowerCase()}`;
    if (!m.has(key)) m.set(key, []);
    m.get(key).push(p);
  }
  return m;
}

test("high: 'Plot 1' never collides with 'Plot 12' (or vice versa)", () => {
  const idx = new Map([[PROJECT_A, indexOf(plots())]]);
  const r1 = classifyPlotArea("Plot 1", PROJECT_A, idx);
  assert.equal(r1.plot.plot_number, "Plot 1");
  const r12 = classifyPlotArea("Plot 12", PROJECT_A, idx);
  assert.equal(r12.plot.plot_number, "Plot 12");
});

// ─── classifyPlotArea: ambiguous ───────────────────────────────────

test("ambiguous: ranges and lists of plots never propose a plot", () => {
  const idx = new Map([[PROJECT_A, indexOf(plots(PROJECT_A, ["Plot 1", "Plot 2", "Plot 4", "Plot 5", "Plot 10", "Plot 13", "Plot 14", "Plot 19", "Plot 3"]))]]);
  for (const text of ["1-2", "10-13", "4,5", "1,2,3", "14-19", "Flats 14-19", "Plots 1 & 2"]) {
    const r = classifyPlotArea(text, PROJECT_A, idx);
    assert.equal(r.confidence, CONFIDENCE.AMBIGUOUS, text);
    assert.equal(r.plot, null, text);
  }
});

test("ambiguous: a block reference never proposes a plot", () => {
  const idx = new Map([[PROJECT_A, indexOf(plots())]]);
  const r = classifyPlotArea("Block 1", PROJECT_A, idx);
  assert.equal(r.confidence, CONFIDENCE.AMBIGUOUS);
  assert.equal(r.plot, null);
});

test("ambiguous: a token that matches more than one plot in the project never proposes a plot", () => {
  const dup = [{ id: "d1", project_id: PROJECT_A, plot_number: "Plot 9" }, { id: "d2", project_id: PROJECT_A, plot_number: "Plot 9" }];
  const idx = new Map([[PROJECT_A, indexOf(dup)]]);
  const r = classifyPlotArea("Plot 9", PROJECT_A, idx);
  assert.equal(r.confidence, CONFIDENCE.AMBIGUOUS);
  assert.equal(r.plot, null);
});

// ─── classifyPlotArea: none ─────────────────────────────────────────

test("none: text with no plot reference, and a single-plot token whose plot doesn't exist in this project", () => {
  const idx = new Map([[PROJECT_A, indexOf(plots())]]);
  for (const text of [
    "Phase 1", "Phase 2", "Phase 3", "Phase3", "Phase 1 Scaffold",
    "External / Engineering Works", "Site wide", "Crane base", "Entrance", "Silo base", "Site office",
    "Plot 999",
  ]) {
    const r = classifyPlotArea(text, PROJECT_A, idx);
    assert.equal(r.confidence, CONFIDENCE.NONE, text);
    assert.equal(r.plot, null, text);
  }
});

// ─── buildBackfillRows: skipping ───────────────────────────────────

test("skips photos that already have a plot_id, and photos with blank/whitespace-only plot_area", () => {
  const rows = buildBackfillRows({
    plots: plots(),
    weeklyReports: [report({ photos: [
      photo({ plot_id: "already-linked", plot_area: "Plot 1" }),
      photo({ plot_area: "" }),
      photo({ plot_area: "   " }),
      photo({ plot_area: "Plot 2" }),
    ] })],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].plot_area, "Plot 2");
});

test("cross-project isolation: a plot in project B never matches a report in project A", () => {
  const rows = buildBackfillRows({
    plots: [...plots(PROJECT_A, ["Plot 1"]), ...plots(PROJECT_B, ["Plot 1"])],
    weeklyReports: [report({ id: "rA", project_id: PROJECT_A, photos: [photo({ plot_area: "Plot 1" })] })],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].confidence, CONFIDENCE.HIGH);
  assert.equal(rows[0].proposed_plot_id, `${PROJECT_A}-plot-1`);
});

test("buildBackfillRows: a high-confidence row carries the proposed plot id and label; ambiguous/none rows leave both blank", () => {
  const rows = buildBackfillRows({
    plots: plots(),
    weeklyReports: [report({ photos: [
      photo({ plot_area: "Plot 1" }),
      photo({ plot_area: "1-2" }),
      photo({ plot_area: "Phase 1" }),
    ] })],
  });
  const byArea = Object.fromEntries(rows.map((r) => [r.plot_area, r]));
  assert.equal(byArea["Plot 1"].proposed_plot_id, `${PROJECT_A}-plot-1`);
  assert.equal(byArea["Plot 1"].proposed_plot_label, "Plot 1");
  assert.equal(byArea["1-2"].proposed_plot_id, "");
  assert.equal(byArea["1-2"].proposed_plot_label, "");
  assert.equal(byArea["Phase 1"].proposed_plot_id, "");
  assert.equal(byArea["Phase 1"].proposed_plot_label, "");
  assert.equal(byArea["Plot 1"].approved, "");
});

test("buildBackfillRows: photo_id is stable and distinguishes photos within the same report", () => {
  const rows = buildBackfillRows({
    plots: plots(),
    weeklyReports: [report({ photos: [photo({ plot_area: "Plot 1" }), photo({ plot_area: "Plot 2" })] })],
  });
  assert.deepEqual(rows.map((r) => r.photo_id), ["r1:1", "r1:2"]);
});

// ─── sorting ────────────────────────────────────────────────────────

test("sortBackfillRows: high before ambiguous before none, then by report, then by photo", () => {
  const rows = buildBackfillRows({
    plots: plots(),
    weeklyReports: [
      report({ id: "r2", week_ending: "2026-12-14", photos: [photo({ plot_area: "Phase 1" }), photo({ plot_area: "Plot 2" })] }),
      report({ id: "r1", week_ending: "2026-12-07", photos: [photo({ plot_area: "1-2" }), photo({ plot_area: "Plot 1" })] }),
    ],
  });
  const sorted = sortBackfillRows(rows);
  assert.deepEqual(sorted.map((r) => r.confidence), [CONFIDENCE.HIGH, CONFIDENCE.HIGH, CONFIDENCE.AMBIGUOUS, CONFIDENCE.NONE]);
  assert.deepEqual(sorted.map((r) => r.plot_area), ["Plot 1", "Plot 2", "1-2", "Phase 1"]);
});

// ─── CSV ──────────────────────────────────────────────────────────

test("guardFormulaText / csvCell: formula-like cells are neutralised, same rule as export-planner.js", () => {
  for (const v of ["=1+1", "+44 1234", "-5", "@SUM(A1)", "\tx", "\rx"]) assert.equal(guardFormulaText(v), `'${v}`);
  assert.equal(guardFormulaText("Plot 1"), "Plot 1");
  assert.equal(csvCell('a,"b"\nc'), '"a,""b""\nc"');
});

test("buildBackfillCsv: RFC-4180 escaping, header, and columns in the specified order", () => {
  const rows = buildBackfillRows({
    plots: plots(),
    weeklyReports: [report({ photos: [
      photo({ plot_area: '="CMD"', url: "p1/reports/evil.jpg", caption: "x" }),
      photo({ plot_area: "Plot,1" }),
    ] })],
  });
  const csv = buildBackfillCsv(rows);
  const [header, ...lines] = csv.split("\r\n");
  assert.equal(header, "project_id,weekly_report_id,report_label,report_status,photo_id,storage_path,plot_area,proposed_plot_id,proposed_plot_label,confidence,reason,approved");
  assert.ok(lines.some((l) => l.includes('"\'=""CMD"""')), csv); // formula-guarded, then RFC-4180 quoted (inner quotes doubled)
  assert.ok(lines.some((l) => l.includes('"Plot,1"')), csv);
  assert.ok(lines.every((l) => l.endsWith(",")), "approved column is always the last, always blank: " + csv);
});

test("summariseBackfillRows: counts by confidence", () => {
  const rows = buildBackfillRows({
    plots: plots(),
    weeklyReports: [report({ photos: [photo({ plot_area: "Plot 1" }), photo({ plot_area: "1-2" }), photo({ plot_area: "Phase 1" }), photo({ plot_area: "Plot 2" })] })],
  });
  assert.deepEqual(summariseBackfillRows(rows), { high: 2, ambiguous: 1, none: 1 });
});
