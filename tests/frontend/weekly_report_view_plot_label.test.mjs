// Plot Photos PR 2 of 5 — weekly-report-view.html's photo gallery shows
// a photo's linked plot (by number) when it has a plot_id and no
// freetext plot_area, keeps showing plot_area untouched when that's
// present (never both at once), and shows neither when a photo has
// no plot_area and no matching plot.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, wait } from "../lib/jsdom-harness.mjs";

const VIEW_HTML = new URL("../../tracker/weekly-report-view.html", import.meta.url).pathname;

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");
function extractConst(name) {
  const m = APP_JS.match(new RegExp(`(?:export )?const ${name} = [\\s\\S]*?;\\n`));
  assert.ok(m, `${name} not found in app.js`);
  return new Function(`${m[0].replace(/^export /, "")} return ${name};`)();
}
const WEEKLY_REPORT_STATUS_LABEL = extractConst("WEEKLY_REPORT_STATUS_LABEL");
const WEEKLY_REPORT_STATUS_BADGE = extractConst("WEEKLY_REPORT_STATUS_BADGE");
const CONTROL_LEVEL_BADGE = extractConst("CONTROL_LEVEL_BADGE");
function validWeeklyReportStatusTransitions(status) {
  return { draft: ["reviewed"], reviewed: ["approved", "draft"], approved: ["issued", "draft"], issued: ["draft"] }[status] || [];
}

const SAMPLE_PROJECT = { id: "p1", name: "Test Site", org_id: "org1" };
const SAMPLE_PLOTS = [{ id: "plot-7-uuid", plot_number: "Plot 7" }];

function viewSupabaseMock(report, plots) {
  return {
    from(table) {
      const api = {
        select() { return api; },
        eq() { return api; },
        lte() { return api; },
        single: async () => (table === "weekly_reports" ? { data: report, error: null } : { data: null, error: null }),
        then(resolve) {
          if (table === "plots") return resolve({ data: plots, error: null });
          resolve({ count: 1, data: [], error: null });
        },
      };
      return api;
    },
  };
}

async function runView(report, { plots = SAMPLE_PLOTS, ...extra } = {}) {
  const supabase = viewSupabaseMock(report, plots);
  return runPage(VIEW_HTML, extractScript(VIEW_HTML), {
    __url: "https://example.com/weekly-report-view.html?id=r1",
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "r1",
    escapeHtml: (s) => String(s ?? ""),
    formatDate: (d) => d || "",
    getOrgLogoUrl: async () => null,
    formatGBP: () => null,
    showError: (el, err) => { el.textContent = err?.message || String(err); },
    clearError: (el) => { el.textContent = ""; },
    PHOTO_COMPLIANCE_BADGE: {}, RESOURCE_ADEQUACY_BADGE: {}, RISK_IMPACT_BADGE: {}, STATUTORY_OUTCOME_BADGE: {},
    WEEKLY_REPORT_STATUS_LABEL, WEEKLY_REPORT_STATUS_BADGE,
    validWeeklyReportStatusTransitions,
    reviewWeeklyReport: async () => ({ ...report, status: "reviewed" }),
    approveWeeklyReport: async () => ({ ...report, status: "approved" }),
    issueWeeklyReport: async () => ({ ...report, status: "issued" }),
    reviseWeeklyReport: async () => ({ ...report, status: "draft" }),
    CONTROL_LEVEL_BADGE,
    getRfiLinksForWeeklyReport: async () => ({}),
    normalisePlotToken: (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, ""),
    ...extra,
  });
}

test("weekly-report-view.html: a photo with a plot_id and no plot_area shows the linked plot's own number as its label", async () => {
  const report = {
    id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "draft", programme_status: "on-track", projects: SAMPLE_PROJECT,
    photos: [{ id: "p1", url: "https://example.com/a.jpg", plot_area: "", plot_id: "plot-7-uuid", category: "", compliance_status: "", caption: "" }],
  };
  const { document } = await runView(report);
  await wait(30);
  const tag = document.querySelector(".photo-card-tag");
  assert.ok(tag, "a plot label must be shown");
  assert.equal(tag.textContent, "Plot 7");
});

test("weekly-report-view.html: a photo with BOTH plot_area and plot_id shows only plot_area, never both or a duplicate", async () => {
  const report = {
    id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "draft", programme_status: "on-track", projects: SAMPLE_PROJECT,
    photos: [{ id: "p1", url: "https://example.com/a.jpg", plot_area: "Plots 7-9 (Block A)", plot_id: "plot-7-uuid", category: "", compliance_status: "", caption: "" }],
  };
  const { document } = await runView(report);
  await wait(30);
  const tags = document.querySelectorAll(".photo-card-tag");
  assert.equal(tags.length, 1, "exactly one plot label, never one for plot_area and a second for the linked plot");
  assert.equal(tags[0].textContent, "Plots 7-9 (Block A)", "the freetext tag must win when present");
});

test("weekly-report-view.html: a photo with neither plot_area nor plot_id shows no plot label at all", async () => {
  const report = {
    id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "draft", programme_status: "on-track", projects: SAMPLE_PROJECT,
    photos: [{ id: "p1", url: "https://example.com/a.jpg", plot_area: "", category: "", compliance_status: "", caption: "" }],
  };
  const { document } = await runView(report);
  await wait(30);
  assert.equal(document.querySelectorAll(".photo-card-tag").length, 0);
});
