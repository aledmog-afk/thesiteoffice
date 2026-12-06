// PR2 (make the figures agree) — pure calculation/wording logic added
// or changed to stop the same real site showing contradictory
// figures on different pages. Extracted via the same regex approach
// as tests/frontend/dashboard_helpers.test.mjs (app.js can't be
// imported directly outside a browser).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");

function extractConst(name) {
  const m = APP_JS.match(new RegExp(`(?:export )?const ${name} = [\\s\\S]*?;\\n`));
  assert.ok(m, `${name} not found in app.js`);
  return m[0].replace(/^export /, "");
}
function extractFunction(name) {
  const m = APP_JS.match(new RegExp(`(?:export )?function ${name}\\([\\s\\S]*?\\n\\}\\n`));
  assert.ok(m, `${name} not found in app.js`);
  return m[0].replace(/^export /, "");
}

const { siteUnitsSummaryFromCounts, siteUnitsSummary } = new Function(`
  ${extractFunction("siteUnitsSummaryFromCounts")}
  ${extractFunction("siteUnitsSummary")}
  return { siteUnitsSummaryFromCounts, siteUnitsSummary };
`)();

const { countableProgrammeActivities, describeProgrammeActivityCounting, programmeCountingNote, computeProgrammeComplete } = new Function(`
  ${extractFunction("countableProgrammeActivities")}
  ${extractFunction("describeProgrammeActivityCounting")}
  ${extractFunction("programmeCountingNote")}
  ${extractFunction("programmeActivityDurationWeight")}
  ${extractFunction("computeProgrammeComplete")}
  return { countableProgrammeActivities, describeProgrammeActivityCounting, programmeCountingNote, computeProgrammeComplete };
`)();

const { renderProgressBlock } = new Function(`
  ${extractFunction("renderProgressBlock")}
  return { renderProgressBlock };
`)();

const WEEKLY_REPORT_PROGRAMME_STATUS_LABEL = new Function(`
  ${extractConst("WEEKLY_REPORT_PROGRAMME_STATUS_LABEL")}
  return WEEKLY_REPORT_PROGRAMME_STATUS_LABEL;
`)();
const WEEKLY_REPORT_PROGRAMME_STATUS_BADGE = new Function(`
  ${extractConst("WEEKLY_REPORT_PROGRAMME_STATUS_BADGE")}
  return WEEKLY_REPORT_PROGRAMME_STATUS_BADGE;
`)();
const { weeklyReportProgrammeStatusLabel } = new Function(`
  ${extractConst("WEEKLY_REPORT_PROGRAMME_STATUS_LABEL")}
  ${extractConst("WEEKLY_REPORT_PROGRAMME_STATUS_LABEL_ISSUED")}
  ${extractFunction("weeklyReportProgrammeStatusLabel")}
  return { weeklyReportProgrammeStatusLabel };
`)();
const PLOT_STAGE_SOURCE_LABEL = new Function(`
  ${extractConst("PLOT_STAGE_SOURCE_LABEL")}
  return PLOT_STAGE_SOURCE_LABEL;
`)();
const BLOCK_STAGE_SOURCE_LABEL = new Function(`
  ${extractConst("BLOCK_STAGE_SOURCE_LABEL")}
  return BLOCK_STAGE_SOURCE_LABEL;
`)();

// ─── siteUnitsSummary(FromCounts) — Red Dragon's own "22 plots" vs "0
// plots, 1 block" confusion ─────────────────────────────────────────

test("siteUnitsSummaryFromCounts(): an all-standalone site (no blocks) just says 'N plots', same as before", () => {
  assert.equal(siteUnitsSummaryFromCounts(5, 0, 0), "5 plots");
  assert.equal(siteUnitsSummaryFromCounts(1, 0, 0), "1 plot");
});

test("siteUnitsSummaryFromCounts(): an all-flats, one-block site (Red Dragon's own shape) reads as units + block count, never bare '0 plots'", () => {
  assert.equal(siteUnitsSummaryFromCounts(0, 22, 1), "22 units (1 block)");
});

test("siteUnitsSummaryFromCounts(): a mixed site (standalone houses AND a block) spells out both", () => {
  assert.equal(siteUnitsSummaryFromCounts(3, 10, 2), "3 standalone plots + 10 flats in 2 blocks");
});

test("siteUnitsSummaryFromCounts(): singular wording for exactly one of each", () => {
  assert.equal(siteUnitsSummaryFromCounts(1, 1, 1), "1 standalone plot + 1 flat in 1 block");
});

test("siteUnitsSummary(): derives the same counts from real plots/blocks rows (block_id null = standalone)", () => {
  const plots = [{ id: "p1", block_id: null }, { id: "p2", block_id: "b1" }, { id: "p3", block_id: "b1" }];
  assert.equal(siteUnitsSummary(plots, [{ id: "b1" }]), "1 standalone plot + 2 flats in 1 block");
  assert.equal(siteUnitsSummary(plots.filter((p) => p.block_id), [{ id: "b1" }]), "2 units (1 block)");
});

test("siteUnitsSummary(): a bare block count (number, not an array) works the same as an array", () => {
  const plots = [{ id: "p1", block_id: "b1" }];
  assert.equal(siteUnitsSummary(plots, 1), siteUnitsSummary(plots, [{ id: "b1" }]));
});

// ─── describeProgrammeActivityCounting() — "152 activities" vs "123
// counted" ───────────────────────────────────────────────────────────

test("describeProgrammeActivityCounting(): counts total/counted/excluded using the exact same predicate computeProgrammeComplete() weights over", () => {
  const activities = [
    { status: "in_progress", percent_complete: 50, planned_start: "2026-01-01", planned_finish: "2026-01-10" },
    { status: "cancelled", percent_complete: 0 },
    { status: "complete", percent_complete: 100, exclude_from_progress: false },
    { status: "in_progress", exclude_from_progress: true },
    { status: "in_progress", is_summary: true },
  ];
  const counting = describeProgrammeActivityCounting(activities);
  assert.equal(counting.total, 5);
  assert.equal(counting.counted, 2, "only the first and third rows are neither cancelled, excluded, nor a summary row");
  assert.equal(counting.excluded, 3);
});

test("describeProgrammeActivityCounting(): zero excluded when nothing is cancelled/excluded/summary", () => {
  const activities = [{ status: "in_progress" }, { status: "complete" }];
  assert.deepEqual(describeProgrammeActivityCounting(activities), { total: 2, counted: 2, excluded: 0 });
});

test("describeProgrammeActivityCounting(): an empty/missing list is all zeroes, not an error", () => {
  assert.deepEqual(describeProgrammeActivityCounting([]), { total: 0, counted: 0, excluded: 0 });
  assert.deepEqual(describeProgrammeActivityCounting(undefined), { total: 0, counted: 0, excluded: 0 });
});

// Review fix on PR2: the first wording ("N excluded as cancelled/summary
// rows") named only the automatic reason, but on Red Dragon live most
// of the gap is manual unticks in "Counts?", not cancelled/summary
// rows at all — so the note must cover both possible reasons, never
// claim a specific one.
test("programmeCountingNote(): names BOTH possible reasons a row isn't counted, never just the automatic one", () => {
  const counting = describeProgrammeActivityCounting([
    { status: "complete" },
    { status: "cancelled" },
    { status: "in_progress", exclude_from_progress: true },
  ]);
  assert.equal(programmeCountingNote(counting), ` — 1 of 3 counted (2 not counted: auto-excluded or unticked in "Counts?")`);
});

test("programmeCountingNote(): empty string when nothing is excluded, so the sentence doesn't appear at all", () => {
  const counting = describeProgrammeActivityCounting([{ status: "complete" }, { status: "in_progress" }]);
  assert.equal(programmeCountingNote(counting), "");
});

test("programmeCountingNote(): a null/undefined counting object is treated as nothing excluded, not a crash", () => {
  assert.equal(programmeCountingNote(null), "");
  assert.equal(programmeCountingNote(undefined), "");
});

test("countableProgrammeActivities(): is the exact same filter computeProgrammeComplete() already used, not a second drifting copy", () => {
  const activities = [
    { status: "complete", percent_complete: 100 },
    { status: "cancelled" },
    { status: "in_progress", is_summary: true },
  ];
  assert.equal(countableProgrammeActivities(activities).length, 1);
  // computeProgrammeComplete() ignores the same two rows, so a 100%
  // single countable activity must still read 100% — proves both
  // functions are built on the one shared predicate.
  assert.equal(computeProgrammeComplete(activities), 100);
});

// ─── renderProgressBlock()'s slip wording — no longer says "Programme"
// for a number that has nothing to do with the Programme module ──────

test("renderProgressBlock(): ahead/behind/on-baseline wording says 'Baseline', never the slip-word phrases the Weekly Report's own hand-picked field reserves ('Ahead of Programme' etc.)", () => {
  assert.match(renderProgressBlock(50, 60, "green"), /Ahead of Baseline/);
  assert.doesNotMatch(renderProgressBlock(50, 60, "green"), /(Ahead|Behind|On) of Programme|On Programme/);
  assert.match(renderProgressBlock(60, 50, "red"), /Behind Baseline/);
  assert.match(renderProgressBlock(50, 50, "amber"), /On Baseline/);
});

test("renderProgressBlock(): a site with no baseline typed in yet (0, falsy) and real actual progress still renders a sensible slip, not NaN", () => {
  const html = renderProgressBlock(null, 60, "green");
  assert.match(html, /Baseline 0%/);
  assert.match(html, /Ahead of Baseline/);
});

test("renderProgressBlock(): the baseline figure's own tooltip explains it's hand-typed, not calculated", () => {
  const html = renderProgressBlock(50, 60, "green");
  assert.match(html, /title="[^"]*hand[^"]*"/i);
});

// ─── Weekly Report's own "Programme status" field — one label/badge
// pair, used by every page that shows it (weekly-reports.html used to
// inject the raw "on-track" value straight into a badge, which its
// own CSS text-transform:uppercase rendered as "ON-TRACK" next to
// weekly-report-view.html's differently-worded "On track" for the
// same report) ────────────────────────────────────────────────────────

test("WEEKLY_REPORT_PROGRAMME_STATUS_LABEL: all three values share the same 'X of Programme' shape, no stray hyphen", () => {
  assert.equal(WEEKLY_REPORT_PROGRAMME_STATUS_LABEL["on-track"], "On Programme");
  assert.equal(WEEKLY_REPORT_PROGRAMME_STATUS_LABEL.ahead, "Ahead of Programme");
  assert.equal(WEEKLY_REPORT_PROGRAMME_STATUS_LABEL.behind, "Behind Programme");
  for (const label of Object.values(WEEKLY_REPORT_PROGRAMME_STATUS_LABEL)) {
    assert.doesNotMatch(label, /-/, `"${label}" must not carry the raw hyphenated DB value through to the screen`);
  }
});

test("WEEKLY_REPORT_PROGRAMME_STATUS_BADGE: has a colour for every value the label map has, so the badge is never grey by omission", () => {
  for (const key of Object.keys(WEEKLY_REPORT_PROGRAMME_STATUS_LABEL)) {
    assert.ok(WEEKLY_REPORT_PROGRAMME_STATUS_BADGE[key], `missing a badge colour for "${key}"`);
  }
});

// Review fix: wording must not retroactively change for a report
// that's already gone out the door (status 'issued') — it keeps
// whatever it said at the time, even as the live/new-report wording
// above gets unified.
test("weeklyReportProgrammeStatusLabel(): a live (not yet issued) report always gets the new, unified wording", () => {
  assert.equal(weeklyReportProgrammeStatusLabel("on-track", "draft"), "On Programme");
  assert.equal(weeklyReportProgrammeStatusLabel("on-track", "reviewed"), "On Programme");
  assert.equal(weeklyReportProgrammeStatusLabel("on-track", "approved"), "On Programme");
  assert.equal(weeklyReportProgrammeStatusLabel("ahead", "draft"), "Ahead of Programme");
  assert.equal(weeklyReportProgrammeStatusLabel("behind", "draft"), "Behind Programme");
});

test("weeklyReportProgrammeStatusLabel(): an ISSUED report is frozen to the old, pre-unification wording", () => {
  assert.equal(weeklyReportProgrammeStatusLabel("on-track", "issued"), "On track");
  assert.equal(weeklyReportProgrammeStatusLabel("ahead", "issued"), "Ahead of programme");
  assert.equal(weeklyReportProgrammeStatusLabel("behind", "issued"), "Behind programme");
});

// ─── PLOT_STAGE_SOURCE_LABEL / BLOCK_STAGE_SOURCE_LABEL — "Old grid",
// "Past report" and the go-live-migration label ──────────────────────

test("PLOT_STAGE_SOURCE_LABEL and BLOCK_STAGE_SOURCE_LABEL use the SAME wording for the one-off go-live data migration, whichever table it's on", () => {
  assert.equal(PLOT_STAGE_SOURCE_LABEL.migration, "Old grid");
  assert.equal(BLOCK_STAGE_SOURCE_LABEL.migration, "Old grid", "blocks used to say \"Go-live backfill\" for the exact same event");
});

test("PLOT_STAGE_SOURCE_LABEL and BLOCK_STAGE_SOURCE_LABEL agree on every source they share (report/backfill), only their own page/migration label differs by table", () => {
  assert.equal(PLOT_STAGE_SOURCE_LABEL.report, BLOCK_STAGE_SOURCE_LABEL.report);
  assert.equal(PLOT_STAGE_SOURCE_LABEL.backfill, BLOCK_STAGE_SOURCE_LABEL.backfill);
});
