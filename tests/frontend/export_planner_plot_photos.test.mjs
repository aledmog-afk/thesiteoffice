// Per-plot photo export, PR 4 of 5 (Plot Photos): the "Photos by
// plot/..." layout added to the pure export planner
// (tracker/js/export-planner.js). Node's built-in test runner, real
// module source, no network, no DOM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { planProjectExport } from "../../tracker/js/export-planner.js";

const P = "11111111-1111-4111-8111-111111111111";
const PLOT1 = "22222222-2222-4222-8222-222222222221";
const PLOT2 = "22222222-2222-4222-8222-222222222222";

const plots = [{ id: PLOT1, plot_number: "Plot 1" }, { id: PLOT2, plot_number: "Plot 2" }];

test("plot_photos: stage 'handover' goes under Handover, anything else (including null) goes under During build", () => {
  const data = {
    plots,
    plotPhotos: [
      { id: "pp1", plot_id: PLOT1, stage: "handover", path: `${P}/plots/pp1.jpg`, taken_on: "2026-12-01" },
      { id: "pp2", plot_id: PLOT1, stage: null, path: `${P}/plots/pp2.jpg`, taken_on: "2026-12-02" },
      { id: "pp3", plot_id: PLOT1, stage: "during_build", path: `${P}/plots/pp3.jpg`, taken_on: "2026-12-03" },
    ],
  };
  const plan = planProjectExport({ options: { photos: true }, data });
  const byName = Object.fromEntries(plan.files.map((f) => [f.name, f.folder.join("/")]));
  assert.equal(byName[`${P}/plots/pp1.jpg`], "Photos by plot/Plot 1/Handover");
  assert.equal(byName[`${P}/plots/pp2.jpg`], "Photos by plot/Plot 1/During build");
  assert.equal(byName[`${P}/plots/pp3.jpg`], "Photos by plot/Plot 1/During build");
});

test("plot_photos, weekly report photos, snag photos and inspection photos with no valid plot_id all land in 'Not linked to a plot', even when other text mentions a plot name", () => {
  const data = {
    plots,
    plotPhotos: [{ id: "pp1", plot_id: null, path: `${P}/plots/unlinked.jpg` }],
    weeklyReports: [{ id: "w1", week_starting: "2026-12-07", photos: [{ url: `${P}/reports/a.jpg`, plot_id: "", plot_area: "Plot 1 - rear garden" }] }],
    snagItems: [{ id: "s1", item_no: 1, raised_date: "2026-12-08", plot_id: null, photo_url: `${P}/snags/a.jpg`, plot_area: "Plot 2" }],
    inspectionFindingPhotos: [{ id: "fp1", finding_id: "f1", plot_id: null, photo_url: `${P}/inspections/a.jpg` }],
    inspectionFindings: [{ id: "f1", inspection_id: "i1", plot_id: null }],
    inspections: [{ id: "i1", inspection_date: "2026-12-09" }],
  };
  const plan = planProjectExport({ options: { photos: true, snags: true, records: true } , data });
  const byName = Object.fromEntries(plan.files.map((f) => [f.name, f.folder.join("/")]));
  assert.equal(byName[`${P}/plots/unlinked.jpg`], "Photos by plot/Not linked to a plot");
  assert.equal(byName[`${P}/reports/a.jpg`], "Photos by plot/Not linked to a plot");
  assert.equal(byName[`${P}/snags/a.jpg`], "Photos by plot/Not linked to a plot");
  assert.equal(byName[`${P}/inspections/a.jpg`], "Photos by plot/Not linked to a plot");
});

test("weekly report photos use photo.plot_id only, never plot_area text, and move under Photos by plot/<plot>/During build", () => {
  const data = {
    plots,
    weeklyReports: [{ id: "w1", week_starting: "2026-12-07", photos: [{ url: `${P}/reports/a.jpg`, plot_id: PLOT2, plot_area: "Plot 1" }] }],
  };
  const plan = planProjectExport({ options: { photos: true }, data });
  assert.equal(plan.files[0].folder.join("/"), "Photos by plot/Plot 2/During build");
});

test("monthly report photos are not duplicated on top of a matching weekly report photo (same stored object)", () => {
  const data = {
    plots,
    weeklyReports: [{ id: "w1", week_starting: "2026-12-07", photos: [{ url: `${P}/reports/a.jpg`, plot_id: PLOT1 }] }],
    monthlyReports: [{ id: "m1", month: "2026-12-01", photos: [{ url: `${P}/reports/a.jpg`, plot_id: PLOT1 }] }],
  };
  const plan = planProjectExport({ options: { photos: true, reports: true }, data });
  assert.equal(plan.files.length, 1, "deduped onto the single weekly report entry");
  assert.equal(plan.files[0].folder.join("/"), "Photos by plot/Plot 1/During build");
  assert.deepEqual(plan.files[0].referenced_by, ["monthly_reports:m1:photos", "weekly_reports:w1:photos"]);
});

test("snag photos: plot resolved via snag_items.plot_id directly, or via snag_lists.plot_id when the item has none", () => {
  const data = {
    plots,
    snagLists: [{ id: "l1", plot_id: PLOT2, title: "Plot 2 snags" }],
    snagItems: [
      { id: "s1", item_no: 1, raised_date: "2026-12-08", plot_id: PLOT1, photo_url: `${P}/snags/direct.jpg` },
      { id: "s2", item_no: 2, raised_date: "2026-12-08", snag_list_id: "l1", plot_id: null, photo_url: `${P}/snags/via-list.jpg` },
    ],
  };
  const plan = planProjectExport({ options: { snags: true }, data });
  const byName = Object.fromEntries(plan.files.map((f) => [f.name, f.folder.join("/")]));
  assert.equal(byName[`${P}/snags/direct.jpg`], "Photos by plot/Plot 1/During build");
  assert.equal(byName[`${P}/snags/via-list.jpg`], "Photos by plot/Plot 2/During build");
});

test("legacy snag_items.photo_url and snag_photos rows pointing at the same stored object are deduped to one file", () => {
  const data = {
    plots,
    snagItems: [{ id: "s1", item_no: 3, raised_date: "2026-12-08", plot_id: PLOT1, photo_url: `${P}/snags/same.jpg` }],
    snagPhotos: [{ id: "sp1", snag_id: "s1", photo_url: `${P}/snags/same.jpg`, created_at: "2026-12-08", kind: "before" }],
  };
  const plan = planProjectExport({ options: { snags: true }, data });
  assert.equal(plan.files.length, 1);
  assert.equal(plan.files[0].folder.join("/"), "Photos by plot/Plot 1/During build");
  assert.deepEqual(plan.files[0].referenced_by, ["snag_items:s1:photo_url", "snag_photos:sp1:photo_url"]);
});

test("inspection finding photos: plot resolved via the photo's own plot_id, or the finding's plot_id when the photo has none", () => {
  const data = {
    plots,
    inspections: [{ id: "i1", inspection_date: "2026-12-09" }],
    inspectionFindings: [{ id: "f1", inspection_id: "i1", plot_id: PLOT2 }],
    inspectionFindingPhotos: [
      { id: "fp1", finding_id: "f1", plot_id: PLOT1, photo_url: `${P}/inspections/own.jpg` },
      { id: "fp2", finding_id: "f1", plot_id: null, photo_url: `${P}/inspections/via-finding.jpg` },
    ],
  };
  const plan = planProjectExport({ options: { records: true }, data });
  const byName = Object.fromEntries(plan.files.map((f) => [f.name, f.folder.join("/")]));
  assert.equal(byName[`${P}/inspections/own.jpg`], "Photos by plot/Plot 1/During build");
  assert.equal(byName[`${P}/inspections/via-finding.jpg`], "Photos by plot/Plot 2/During build");
});

test("plot folder names are deduped case-insensitively, same as filenames within a folder", () => {
  const collidingPlots = [
    { id: PLOT1, plot_number: "plot 5" },
    { id: PLOT2, plot_number: "PLOT 5" },
  ];
  const data = {
    plots: collidingPlots,
    plotPhotos: [
      { id: "pp1", plot_id: PLOT1, path: `${P}/plots/a.jpg` },
      { id: "pp2", plot_id: PLOT2, path: `${P}/plots/b.jpg` },
    ],
  };
  const plan = planProjectExport({ options: { photos: true }, data });
  const folders = plan.files.map((f) => f.folder[1]);
  assert.equal(new Set(folders).size, 2, "the two plots must not collapse into one folder");
  assert.equal(new Set(folders.map((f) => f.toLowerCase())).size, 2, "the two folders still differ, not just by case");
  assert.ok(folders.every((f) => /^plot 5( \(2\))?$/i.test(f)), folders.join(", "));
});

test("plots filter: an array of plot ids keeps only photos linked to those plots, plus every unlinked photo; 'all' (the default) keeps everything", () => {
  const data = {
    plots,
    plotPhotos: [
      { id: "pp1", plot_id: PLOT1, path: `${P}/plots/plot1.jpg` },
      { id: "pp2", plot_id: PLOT2, path: `${P}/plots/plot2.jpg` },
      { id: "pp3", plot_id: null, path: `${P}/plots/unlinked.jpg` },
    ],
  };
  const all = planProjectExport({ options: { photos: true, plots: "all" }, data });
  assert.deepEqual(all.files.map((f) => f.name).sort(), [`${P}/plots/plot1.jpg`, `${P}/plots/plot2.jpg`, `${P}/plots/unlinked.jpg`]);

  const defaulted = planProjectExport({ options: { photos: true }, data });
  assert.equal(defaulted.files.length, 3, "omitting plots behaves like plots: \"all\"");

  const chosen = planProjectExport({ options: { photos: true, plots: [PLOT1] }, data });
  assert.deepEqual(chosen.files.map((f) => f.name).sort(), [`${P}/plots/plot1.jpg`, `${P}/plots/unlinked.jpg`]);
});

test("plots filter also applies to weekly/monthly report, snag and inspection photos, never to the 'Not linked to a plot' bucket", () => {
  const data = {
    plots,
    weeklyReports: [{ id: "w1", week_starting: "2026-12-07", photos: [
      { url: `${P}/reports/plot1.jpg`, plot_id: PLOT1 },
      { url: `${P}/reports/plot2.jpg`, plot_id: PLOT2 },
      { url: `${P}/reports/unlinked.jpg`, plot_id: null },
    ] }],
  };
  const chosen = planProjectExport({ options: { photos: true, plots: [PLOT1] }, data });
  assert.deepEqual(chosen.files.map((f) => f.name).sort(), [`${P}/reports/plot1.jpg`, `${P}/reports/unlinked.jpg`]);
});
