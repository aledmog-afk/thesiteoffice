// Plot Photos PR 2 of 5 — the plot picker on each weekly report photo
// card (tracker/weekly-report-form.html). Proves the real inline page
// script: the dropdown lists the project's plots plus a "General / not
// plot-specific" default, saving sends plot_id as a real uuid or null
// (never ""), and reloading an existing report pre-selects the saved
// plot_id. Entirely separate from the existing freetext Plot/Area tag
// (pc-plot) — never auto-derived from it, see this page's own comment
// above plotsForPhotoPicker.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";

const FORM_HTML = new URL("../../tracker/weekly-report-form.html", import.meta.url).pathname;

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
const WEEKLY_REPORT_STATUS_LABEL = extractConst("WEEKLY_REPORT_STATUS_LABEL");
const WEEKLY_REPORT_STATUS_BADGE = extractConst("WEEKLY_REPORT_STATUS_BADGE");
const CONTROL_LEVEL_BADGE = extractConst("CONTROL_LEVEL_BADGE");
// Audit batch 1 (4c/4e) — real functions, since both pages call them
// unconditionally wherever a saved System Position is rendered.
const controlStatusReasonDetail = extractFn("controlStatusReasonDetail");
const weeklyReportPositionCaveats = extractFn("weeklyReportPositionCaveats");

function isWeeklyReportLocked(report) { return report.status === "approved" || report.status === "issued"; }

const SAMPLE_PROJECT = { id: "p1", name: "Test Site", org_id: "org1", main_contractor_name: "ACME", main_contractor_email: "acme@example.com" };
const SAMPLE_PLOTS = [
  { id: "plot-1-uuid", plot_number: "Plot 1" },
  { id: "plot-2-uuid", plot_number: "Plot 2" },
  { id: "plot-10-uuid", plot_number: "Plot 10" },
];

function samplePosition() {
  return {
    period: { weekStarting: "2026-09-07", weekEnding: "2026-09-11" },
    generatedAt: "2026-09-11T12:00:00Z",
    exceptions: { counts: { overdue: 0 }, status: { level: "on_track", label: "On Track", reason: "On track." } },
    activity: { actionsCreated: [], actionsCompleted: [], snagsRaised: [], snagsClosed: [], snagsVerified: [], findingsResolved: [], inspectionsCompleted: [] },
    actionsSummary: { overdue: [], dueDuringPeriod: [], blocked: [], highCriticalOpen: [] },
    snagsSummary: { overdue: [], highPriorityOpen: [] },
    inspectionsSummary: { openFindings: [], criticalFindings: [], highSeverityFindings: [] },
    hsSummary: { auditLoggedThisMonth: true, highSeverityOpenCount: 0 },
  };
}

function setInputFiles(input, files) {
  Object.defineProperty(input, "files", { value: files, configurable: true });
}

// Real digit-based comparator (not the test stub some other files use),
// since this file actually cares about plot ordering ("Plot 2" before
// "Plot 10" — never lexicographic "Plot 10" before "Plot 2").
function comparePlotNumbers(a, b) {
  const na = String(a).match(/\d+/);
  const nb = String(b).match(/\d+/);
  if (na && nb) return Number(na[0]) - Number(nb[0]);
  return String(a).localeCompare(String(b));
}
function normalisePlotToken(s) { return String(s).toLowerCase().replace(/[^a-z0-9]/g, ""); }

function formSupabaseMock({ existingReport, updateCalls, insertCalls, plots = SAMPLE_PLOTS } = {}) {
  return {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    from(table) {
      const api = {
        select() { return api; },
        eq() { return api; },
        order() { return api; },
        limit() { return api; },
        single: async () => {
          if (table === "projects") return { data: SAMPLE_PROJECT, error: null };
          if (table === "weekly_reports") return { data: existingReport, error: null };
          return { data: null, error: null };
        },
        insert(payload) {
          insertCalls?.push({ table, payload });
          return { select: () => ({ single: async () => ({ data: { id: "new-report-id", ...payload }, error: null }) }) };
        },
        update(payload) {
          updateCalls?.push({ table, payload });
          return { eq: async () => ({ error: null }) };
        },
        then(resolve) {
          if (table === "plots") return resolve({ data: plots, error: null });
          resolve({ data: [], error: null });
        },
      };
      return api;
    },
  };
}

async function runForm({ existingReport, updateCalls = [], insertCalls = [], plots = SAMPLE_PLOTS, reportId } = {}) {
  const supabase = formSupabaseMock({ existingReport, updateCalls, insertCalls, plots });
  const result = await runPage(FORM_HTML, extractScript(FORM_HTML), {
    __url: `https://example.com/weekly-report-form.html?project=p1${reportId ? `&id=${reportId}` : ""}`,
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: (name) => (name === "project" ? "p1" : (name === "id" ? (reportId || null) : null)),
    escapeHtml: (s) => String(s ?? ""),
    showError: (el, err) => { el.textContent = err?.message || String(err); el.style.display = "block"; },
    clearError: (el) => { el.textContent = ""; el.style.display = "none"; },
    mondayOf: () => "2026-09-07",
    uploadImage: async (file, path) => `https://example.com/${path}/${file.name}`,
    todayISO: () => "2026-09-10",
    toLocalISODate: (d) => (typeof d === "string" ? d : "2026-09-11"),
    mountItemListEditor: () => ({ getItems: () => [] }),
    mountTableEditor: () => ({ getRows: () => [] }),
    formatGBP: () => null,
    WEATHER_CONDITIONS: [],
    fetchWeatherConditions: async () => new Map(),
    comparePlotNumbers,
    normalisePlotToken,
    syncGateStatusFromMilestones: async () => {},
    EXTERNAL_WORKS_TAG: "External / Engineering Works",
    PHOTO_COMPLIANCE_STATUS: [],
    RESOURCE_ADEQUACY: [], RESOURCE_ADEQUACY_BADGE: {},
    RISK_IMPACT_LEVELS: [], RISK_IMPACT_BADGE: {},
    RISK_OWNER_SUGGESTIONS: [],
    STATUTORY_MILESTONE_TYPES: [], STATUTORY_OUTCOMES: [], STATUTORY_OUTCOME_BADGE: {},
    getWeeklyReportPosition: async () => samplePosition(),
    isWeeklyReportLocked,
    reviseWeeklyReport: async () => ({}),
    WEEKLY_REPORT_STATUS_LABEL, WEEKLY_REPORT_STATUS_BADGE, CONTROL_LEVEL_BADGE, controlStatusReasonDetail, weeklyReportPositionCaveats,
    FINDING_SEVERITY_LABEL: { critical: "Critical" },
    saveFileToDevice: async () => ({ method: "share", status: "saved" }),
    confirm: () => true,
    deviceSavePhotoFilename: () => "site-photo-test.jpg",
    deviceSaveStatusLabel: (s) => (s ? `STATUS:${s}` : ""),
  });
  return { ...result, updateCalls, insertCalls };
}

async function uploadOnePhoto(document) {
  const input = document.getElementById("photoInput");
  setInputFiles(input, [{ name: "site1.jpg", type: "image/jpeg", size: 111 }]);
  fireEvent(input, "change");
  await wait(30);
}

test("weekly-report-form.html: the plot dropdown on a photo card lists the project's plots (ordered 1, 2, 10 — never lexicographic) with 'General / not plot-specific' as the first, default option", async () => {
  const { document } = await runForm();
  await wait(50);
  await uploadOnePhoto(document);

  const select = document.querySelector(".pc-plot-id");
  assert.ok(select, "a plot <select> must exist on the photo card");
  const options = Array.from(select.querySelectorAll("option"));
  assert.equal(options[0].value, "", "the first option must be the General/unlinked one");
  assert.equal(options[0].textContent, "General / not plot-specific");
  assert.equal(select.value, "", "General must be selected by default for a brand-new photo");
  assert.deepEqual(options.slice(1).map((o) => o.textContent), ["Plot 1", "Plot 2", "Plot 10"], "plots must be listed in natural (digit) order, not lexicographic");
  assert.deepEqual(options.slice(1).map((o) => o.value), ["plot-1-uuid", "plot-2-uuid", "plot-10-uuid"]);
});

test("weekly-report-form.html: saving a photo with a plot picked sends plot_id as that plot's real uuid, and leaves the freetext Plot/Area tag untouched", async () => {
  const updateCalls = [];
  const { document } = await runForm({ updateCalls });
  await wait(50);
  await uploadOnePhoto(document);

  const plotAreaInput = document.querySelector(".pc-plot");
  plotAreaInput.value = "Crane base";
  fireEvent(plotAreaInput, "change");

  const select = document.querySelector(".pc-plot-id");
  select.value = "plot-2-uuid";
  fireEvent(select, "change");

  fireEvent(document.getElementById("reportForm"), "submit");
  await wait(50);

  const photosUpdate = updateCalls.find((c) => c.table === "weekly_reports" && c.payload.photos);
  assert.ok(photosUpdate, "the photos array must be saved");
  assert.equal(photosUpdate.payload.photos[0].plot_id, "plot-2-uuid");
  assert.equal(photosUpdate.payload.photos[0].plot_area, "Crane base", "the freetext Plot/Area tag must never be overwritten by the plot picker");
});

test("weekly-report-form.html: saving a photo with 'General / not plot-specific' selected sends plot_id: null, never an empty string", async () => {
  const updateCalls = [];
  const { document } = await runForm({ updateCalls });
  await wait(50);
  await uploadOnePhoto(document);

  // Explicitly pick a real plot first, then switch back to General —
  // proves the handler actively clears it rather than just never
  // having set it (a true regression test for the "" vs null bug).
  const select = document.querySelector(".pc-plot-id");
  select.value = "plot-1-uuid";
  fireEvent(select, "change");
  select.value = "";
  fireEvent(select, "change");

  fireEvent(document.getElementById("reportForm"), "submit");
  await wait(50);

  const photosUpdate = updateCalls.find((c) => c.table === "weekly_reports" && c.payload.photos);
  assert.ok(photosUpdate);
  assert.strictEqual(photosUpdate.payload.photos[0].plot_id, null, "plot_id must be null, not an empty string, when General is selected");
});

test("weekly-report-form.html: a newly-uploaded photo (never saved yet) defaults to plot_id: null before any selection is made", async () => {
  const updateCalls = [];
  const { document } = await runForm({ updateCalls });
  await wait(50);
  await uploadOnePhoto(document);

  fireEvent(document.getElementById("reportForm"), "submit");
  await wait(50);

  const photosUpdate = updateCalls.find((c) => c.table === "weekly_reports" && c.payload.photos);
  assert.strictEqual(photosUpdate.payload.photos[0].plot_id, null);
});

test("weekly-report-form.html: reloading a report whose photo has a saved plot_id pre-selects that plot in the dropdown", async () => {
  const existingReport = {
    id: "r1", project_id: "p1", week_starting: "2026-09-07", week_ending: "2026-09-11",
    status: "draft", prepared_by: "Jane", programme_status: "on-track",
    weather_days: [], commercial_items: [], labour_records: [], risk_items: [], statutory_milestones: [],
    photos: [{ id: "photo-1", url: "https://example.com/already-saved.jpg", plot_area: "", plot_id: "plot-10-uuid", category: "", compliance_status: "", caption: "" }],
    system_position: samplePosition(),
  };
  const { document } = await runForm({ existingReport, reportId: "r1" });
  await wait(50);

  const select = document.querySelector(".pc-plot-id");
  assert.equal(select.value, "plot-10-uuid", "the dropdown must pre-select the photo's saved plot_id");
});

test("weekly-report-form.html: reloading a report whose photo has no plot_id (null or absent) pre-selects 'General / not plot-specific'", async () => {
  const existingReport = {
    id: "r1", project_id: "p1", week_starting: "2026-09-07", week_ending: "2026-09-11",
    status: "draft", prepared_by: "Jane", programme_status: "on-track",
    weather_days: [], commercial_items: [], labour_records: [], risk_items: [], statutory_milestones: [],
    photos: [
      { id: "photo-1", url: "https://example.com/a.jpg", plot_area: "Crane base", plot_id: null, category: "", compliance_status: "", caption: "" },
      { id: "photo-2", url: "https://example.com/b.jpg", plot_area: "", category: "", compliance_status: "", caption: "" },
    ],
    system_position: samplePosition(),
  };
  const { document } = await runForm({ existingReport, reportId: "r1" });
  await wait(50);

  const selects = document.querySelectorAll(".pc-plot-id");
  assert.equal(selects.length, 2);
  assert.equal(selects[0].value, "", "an explicit null plot_id must select General");
  assert.equal(selects[1].value, "", "a photo saved before this feature existed (no plot_id key at all) must also default to General");
});

test("weekly-report-form.html: removing a photo does not corrupt the remaining photo's plot_id association", async () => {
  const updateCalls = [];
  const { document } = await runForm({ updateCalls });
  await wait(50);

  const input = document.getElementById("photoInput");
  setInputFiles(input, [{ name: "a.jpg", type: "image/jpeg", size: 1 }, { name: "b.jpg", type: "image/jpeg", size: 2 }]);
  fireEvent(input, "change");
  await wait(30);

  const selects = document.querySelectorAll(".pc-plot-id");
  selects[1].value = "plot-2-uuid";
  fireEvent(selects[1], "change");

  fireEvent(document.querySelectorAll(".remove")[0], "click");
  await wait(20);

  const remainingSelect = document.querySelector(".pc-plot-id");
  assert.equal(remainingSelect.value, "plot-2-uuid", "the surviving photo's plot_id selection must not be lost when an earlier card is removed");

  fireEvent(document.getElementById("reportForm"), "submit");
  await wait(50);
  const photosUpdate = updateCalls.find((c) => c.table === "weekly_reports" && c.payload.photos);
  assert.equal(photosUpdate.payload.photos.length, 1);
  assert.equal(photosUpdate.payload.photos[0].plot_id, "plot-2-uuid");
});
