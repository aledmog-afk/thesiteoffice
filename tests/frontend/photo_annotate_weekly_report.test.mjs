// In-app Photo Annotation PR 1 — the opt-in "Annotate" button wired into
// weekly-report-form.html's photo cards. Exercised against the real
// inline page script under jsdom; openPhotoAnnotator() itself is faked
// here (it has its own dedicated tests in photo_annotator.test.mjs) so
// these tests focus purely on the wiring: calling it with a signed URL,
// uploading the result, swapping p.url in place while preserving every
// other field, refreshing the "Save to Device" File, and hiding the
// button on a locked (issued/approved) report.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, fireEvent, wait, loadFillSitePhotoImages } from "../lib/jsdom-harness.mjs";

const fillSitePhotoImages = loadFillSitePhotoImages(async (refs) => new Map(refs.map((r) => [r, `https://signed.example.com/${r}`])));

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

const PROJECT_ID = "5fca74f2-976a-47f1-9cd3-f68e655d5e41";
const SAMPLE_PROJECT = { id: PROJECT_ID, name: "Test Site", org_id: "org1", main_contractor_name: "ACME", main_contractor_email: "acme@example.com" };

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

const ORIGINAL_PATH = `${PROJECT_ID}/reports/78b4346f-11c5-45ce-81af-400000000001.jpg`;
const ANNOTATED_PATH = `${PROJECT_ID}/reports/78b4346f-11c5-45ce-81af-400000000002.jpg`;

function existingReport(overrides = {}) {
  return {
    id: "r1", project_id: PROJECT_ID, week_starting: "2026-09-07", week_ending: "2026-09-11",
    status: "draft", prepared_by: "Jane", programme_status: "on-track",
    weather_days: [], commercial_items: [], labour_records: [], risk_items: [], statutory_milestones: [],
    photos: [{ url: ORIGINAL_PATH, plot_area: "Plot 5", plot_id: "plotA", category: "Kitchen", compliance_status: "RFI Required", caption: "Before photo", snag_item_id: null, snag_list_id: null }],
    system_position: samplePosition(),
    ...overrides,
  };
}

function formSupabaseMock(report) {
  return {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    from(table) {
      const api = {
        select() { return api; }, eq() { return api; }, order() { return api; }, limit() { return api; },
        single: async () => {
          if (table === "projects") return { data: SAMPLE_PROJECT, error: null };
          if (table === "weekly_reports") return { data: report, error: null };
          return { data: null, error: null };
        },
        insert() { return { select: () => ({ single: async () => ({ data: {}, error: null }) }) }; },
        update() { return { eq: async () => ({ error: null }) }; },
        then(resolve) { resolve({ data: [], error: null }); },
      };
      return api;
    },
  };
}

async function runForm({ report, getSitePhotoUrlImpl, openPhotoAnnotatorImpl, uploadImpl, saveFileToDevice } = {}) {
  const rep = report || existingReport();
  const uploadCalls = [];
  const result = await runPage(FORM_HTML, extractScript(FORM_HTML), {
    __url: `https://example.com/weekly-report-form.html?project=${PROJECT_ID}&id=${rep.id}`,
    supabase: formSupabaseMock(rep),
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: (name) => (name === "project" ? PROJECT_ID : rep.id),
    escapeHtml: (s) => String(s ?? ""),
    showError: (el, err) => { el.textContent = err?.message || String(err); el.style.display = "block"; },
    clearError: (el) => { el.textContent = ""; el.style.display = "none"; },
    mondayOf: () => "2026-09-07",
    uploadImage: uploadImpl || (async (file, path) => { uploadCalls.push({ file, path }); return ANNOTATED_PATH; }),
    fillSitePhotoImages,
    getSitePhotoUrl: getSitePhotoUrlImpl || (async (ref) => `https://signed.example.com/${ref}`),
    openPhotoAnnotator: openPhotoAnnotatorImpl || (async () => new File([new Uint8Array([1])], "annotated.jpg", { type: "image/jpeg" })),
    todayISO: () => "2026-09-10",
    toLocalISODate: (d) => (typeof d === "string" ? d : "2026-09-11"),
    mountItemListEditor: () => ({ getItems: () => [] }),
    mountTableEditor: () => ({ getRows: () => [] }),
    formatGBP: () => null,
    WEATHER_CONDITIONS: [],
    fetchWeatherConditions: async () => new Map(),
    comparePlotNumbers: (a, b) => String(a).localeCompare(String(b)),
    normalisePlotToken: (s) => String(s).toLowerCase(),
    syncGateStatusFromMilestones: async () => {},
    EXTERNAL_WORKS_TAG: "External / Engineering Works",
    PHOTO_COMPLIANCE_STATUS: [],
    RESOURCE_ADEQUACY: [], RESOURCE_ADEQUACY_BADGE: {},
    RISK_IMPACT_LEVELS: [], RISK_IMPACT_BADGE: {},
    RISK_OWNER_SUGGESTIONS: [],
    STATUTORY_MILESTONE_TYPES: [], STATUTORY_OUTCOMES: [], STATUTORY_OUTCOME_BADGE: {},
    getWeeklyReportPosition: async () => samplePosition(),
    isWeeklyReportLocked,
    reviseWeeklyReport: async () => ({ ...rep, status: "draft" }),
    WEEKLY_REPORT_STATUS_LABEL, WEEKLY_REPORT_STATUS_BADGE, CONTROL_LEVEL_BADGE, controlStatusReasonDetail, weeklyReportPositionCaveats,
    FINDING_SEVERITY_LABEL: { critical: "Critical" },
    saveFileToDevice: saveFileToDevice || (async () => ({ method: "share", status: "saved" })),
    confirm: () => true,
    deviceSavePhotoFilename: () => "site-photo-test.jpg",
    deviceSaveStatusLabel: (s) => (s ? `STATUS:${s}` : ""),
  });
  return { ...result, uploadCalls };
}

test("weekly-report-form.html: an Annotate button appears on every photo card", async () => {
  const { document } = await runForm();
  await wait(40);
  assert.equal(document.querySelectorAll(".annotate-photo").length, 1);
});

test("weekly-report-form.html: clicking Annotate loads a signed URL, swaps p.url on save, and preserves every other field on the photo", async () => {
  const signedUrls = [];
  const { document, uploadCalls } = await runForm({
    getSitePhotoUrlImpl: async (ref) => { signedUrls.push(ref); return `https://signed.example.com/${ref}`; },
    openPhotoAnnotatorImpl: async (source, opts) => {
      assert.equal(source, `https://signed.example.com/${ORIGINAL_PATH}`);
      assert.equal(opts.title, "Annotate photo");
      return new File([new Uint8Array([9])], "annotated.jpg", { type: "image/jpeg" });
    },
  });
  await wait(40);

  fireEvent(document.querySelector(".annotate-photo"), "click");
  await wait(40);

  assert.deepEqual(signedUrls, [ORIGINAL_PATH]);
  assert.equal(uploadCalls.length, 1);
  assert.equal(uploadCalls[0].path, `${PROJECT_ID}/reports`);

  const gallery = document.getElementById("photoGallery").innerHTML;
  assert.match(gallery, new RegExp(ANNOTATED_PATH.replace(/[/.]/g, "\\$&")));
  assert.match(gallery, /Kitchen/, "category must be preserved");
  assert.match(gallery, /Before photo/, "caption must be preserved");
});

test("weekly-report-form.html: cancelling the annotator (null) leaves the photo untouched and never calls uploadImage", async () => {
  const { document, uploadCalls } = await runForm({ openPhotoAnnotatorImpl: async () => null });
  await wait(40);

  fireEvent(document.querySelector(".annotate-photo"), "click");
  await wait(40);

  assert.equal(uploadCalls.length, 0);
  const gallery = document.getElementById("photoGallery").innerHTML;
  assert.match(gallery, new RegExp(ORIGINAL_PATH.replace(/[/.]/g, "\\$&")));
});

test("weekly-report-form.html: after annotating, Save to Device offers the ANNOTATED file, not the original", async () => {
  const saveCalls = [];
  const { document } = await runForm({
    openPhotoAnnotatorImpl: async () => new File([new Uint8Array([9])], "annotated.jpg", { type: "image/jpeg" }),
    saveFileToDevice: async (file, filename) => { saveCalls.push({ file, filename }); return { method: "share", status: "saved" }; },
  });
  await wait(40);

  fireEvent(document.querySelector(".annotate-photo"), "click");
  await wait(40);

  const saveBtn = document.querySelector(".save-device");
  assert.ok(saveBtn, "Save to Device must now be offered since the annotated File is held in memory");
  fireEvent(saveBtn, "click");
  await wait(40);

  assert.equal(saveCalls.length, 1);
  assert.equal(saveCalls[0].file.name, "annotated.jpg");
});

test("weekly-report-form.html: the Annotate button is hidden on a LOCKED (issued/approved) report", async () => {
  const { document, window } = await runForm({ report: existingReport({ status: "issued" }) });
  await wait(40);
  assert.equal(window.getComputedStyle(document.querySelector(".annotate-photo")).display, "none");
});

test("weekly-report-form.html: the Annotate button is visible on a draft (unlocked) report", async () => {
  const { document, window } = await runForm({ report: existingReport({ status: "draft" }) });
  await wait(40);
  assert.notEqual(window.getComputedStyle(document.querySelector(".annotate-photo")).display, "none");
});

test("weekly-report-form.html: a failed upload after annotating shows the error and does not corrupt the existing photo", async () => {
  const { document } = await runForm({
    openPhotoAnnotatorImpl: async () => new File([new Uint8Array([9])], "annotated.jpg", { type: "image/jpeg" }),
    uploadImpl: async () => { throw new Error("network down"); },
  });
  await wait(40);

  fireEvent(document.querySelector(".annotate-photo"), "click");
  await wait(40);

  assert.match(document.getElementById("errorBox").textContent, /network down/);
  const gallery = document.getElementById("photoGallery").innerHTML;
  assert.match(gallery, new RegExp(ORIGINAL_PATH.replace(/[/.]/g, "\\$&")), "the original photo must remain untouched when the re-upload fails");
});
