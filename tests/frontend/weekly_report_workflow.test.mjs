// Weekly Reporting (Priority 9) — the critical frontend workflow, run
// against weekly-report-form.html's and weekly-report-view.html's REAL
// inline scripts under jsdom. Data-access functions are mocked here
// (getWeeklyReportPosition/reviseWeeklyReport/etc are thin Supabase
// wrappers already exercised for real, against the actual RLS/trigger
// boundary, in tests/security/weekly_reports.test.mjs, and the pure
// calculation functions they wrap are exercised for real in
// tests/frontend/weekly_report_helpers.test.mjs); this file proves the
// PAGE wires them up correctly — a new report auto-generates a
// position, an existing locked report disables the form and offers
// Revise, and weekly-report-view.html's lifecycle buttons show the
// correct next step and call through to the right function.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, fireEvent, wait, loadFillSitePhotoImages } from "../lib/jsdom-harness.mjs";

const FORM_HTML = new URL("../../tracker/weekly-report-form.html", import.meta.url).pathname;
const VIEW_HTML = new URL("../../tracker/weekly-report-view.html", import.meta.url).pathname;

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
// Audit batch 1 (4c/4e) — both pages now call these unconditionally
// wherever they render a saved System Position.
const controlStatusReasonDetail = extractFn("controlStatusReasonDetail");
const weeklyReportPositionCaveats = extractFn("weeklyReportPositionCaveats");

function isWeeklyReportLocked(report) { return report.status === "approved" || report.status === "issued"; }
function validWeeklyReportStatusTransitions(status) {
  return { draft: ["reviewed"], reviewed: ["approved", "draft"], approved: ["issued", "draft"], issued: ["draft"] }[status] || [];
}

const SAMPLE_PROJECT = { id: "p1", name: "Test Site", org_id: "org1", main_contractor_name: "ACME", main_contractor_email: "acme@example.com" };

function samplePosition() {
  return {
    period: { weekStarting: "2026-09-07", weekEnding: "2026-09-11" },
    generatedAt: "2026-09-11T12:00:00Z",
    exceptions: { counts: { overdue: 1 }, status: { level: "attention", label: "Attention", reason: "Attention — 1 overdue action." } },
    activity: { actionsCreated: [], actionsCompleted: [], snagsRaised: [], snagsClosed: [], snagsVerified: [], findingsResolved: [], inspectionsCompleted: [] },
    actionsSummary: { overdue: [{ id: "a1", title: "Chase permit" }], dueDuringPeriod: [], blocked: [], highCriticalOpen: [] },
    snagsSummary: { overdue: [], highPriorityOpen: [] },
    inspectionsSummary: { openFindings: [], criticalFindings: [], highSeverityFindings: [] },
    hsSummary: { auditLoggedThisMonth: true, highSeverityOpenCount: 0 },
  };
}

// ─── weekly-report-form.html ────────────────────────────────────────

function formSupabaseMock({ existingReport = null, onUpdate = () => {} } = {}) {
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
          if (table === "weekly_reports" && existingReport) return { data: existingReport, error: null };
          return { data: null, error: null };
        },
        insert(payload) {
          return { select: () => ({ single: async () => ({ data: { id: "new-report-id", ...payload }, error: null }) }) };
        },
        update(payload) {
          if (table === "weekly_reports") onUpdate(payload);
          return { eq: async () => ({ error: null }) };
        },
        then(resolve) { resolve({ data: [], error: null }); },
      };
      return api;
    },
  };
}

// v98: `onUpdate` is called with every weekly_reports update() payload
// (the report save, then the separate commercial_items/photos follow-
// up updates the real save handler also issues) — a test that cares
// about early_warning_notes specifically reads it off the FIRST call
// (the main report save), not a later one.
async function runForm({ reportId = null, existingReport = null, getWeeklyReportPosition, reviseWeeklyReport, onUpdate = () => {}, extra = {} } = {}) {
  const supabase = formSupabaseMock({ existingReport, onUpdate });
  return runPage(FORM_HTML, extractScript(FORM_HTML), {
    __url: `https://example.com/weekly-report-form.html?project=p1${reportId ? `&id=${reportId}` : ""}`,
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: (name) => (name === "project" ? "p1" : reportId),
    escapeHtml: (s) => String(s ?? ""),
    showError: (el, err) => { el.textContent = err?.message || String(err); el.style.display = "block"; },
    clearError: (el) => { el.textContent = ""; el.style.display = "none"; },
    mondayOf: () => "2026-09-07",
    uploadImage: async () => "https://example.com/photo.jpg",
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
    getWeeklyReportPosition: getWeeklyReportPosition || (async () => samplePosition()),
    isWeeklyReportLocked,
    reviseWeeklyReport: reviseWeeklyReport || (async (id) => ({ ...existingReport, status: "draft" })),
    WEEKLY_REPORT_STATUS_LABEL, WEEKLY_REPORT_STATUS_BADGE, CONTROL_LEVEL_BADGE, controlStatusReasonDetail, weeklyReportPositionCaveats,
    FINDING_SEVERITY_LABEL: { critical: "Critical" },
    ...extra,
  });
}

test("weekly-report-form.html: a new report auto-generates a system position on load", async () => {
  const { document } = await runForm();
  await wait(30);
  assert.equal(document.getElementById("weekStarting").value, "2026-09-07");
  await wait(20);
  assert.equal(document.getElementById("positionCard").style.display, "block");
  assert.ok(document.getElementById("positionBody").innerHTML.includes("Attention"), "the generated position's exceptions status should render");
  assert.equal(document.getElementById("formFieldset").disabled, false, "a brand-new (draft) report must not be locked");
  assert.equal(document.getElementById("lockedBanner").style.display, "none");
});

test("weekly-report-form.html: Refresh Position calls getWeeklyReportPosition with the current period and re-renders", async () => {
  let calledWith = null;
  const { document, window } = await runForm({
    getWeeklyReportPosition: async (projectId, period) => { calledWith = { projectId, period }; return samplePosition(); },
  });
  await wait(30);
  fireEvent(document.getElementById("refreshPositionBtn"), "click");
  await wait(30);
  assert.equal(calledWith.projectId, "p1");
  assert.equal(calledWith.period.weekStarting, document.getElementById("weekStarting").value);
});

// ─── Early warnings (v97) ───────────────────────────────────────
test("weekly-report-form.html: generating a position passes the CURRENT form state (progress items, programme status, labour, weather) as the 3rd argument", async () => {
  let receivedCurrentReport = null;
  const { document } = await runForm({
    getWeeklyReportPosition: async (projectId, period, currentReport) => { receivedCurrentReport = currentReport; return samplePosition(); },
    extra: {
      mountItemListEditor: (container, items) => ({ getItems: () => (items && items.length ? items : [{ id: "x1", text: "Groundworks", plot: "Plot 1", percent: 40 }]) }),
      mountTableEditor: (container, rows) => ({ getRows: () => (rows && rows.length ? rows : [{ trade: "Groundworkers", headcount: 8 }]) }),
    },
  });
  await wait(30);
  document.getElementById("programmeStatus").value = "behind";
  fireEvent(document.getElementById("refreshPositionBtn"), "click");
  await wait(30);

  assert.deepEqual(receivedCurrentReport.progress_items, [{ id: "x1", text: "Groundworks", plot: "Plot 1", percent: 40 }]);
  assert.equal(receivedCurrentReport.programme_status, "behind");
  assert.deepEqual(receivedCurrentReport.labour_records, [{ trade: "Groundworkers", headcount: 8 }]);
  assert.ok(Array.isArray(receivedCurrentReport.weather_days), "weather_days comes straight from the real mountWeatherTracker(), not a mock");
});

// ─── Audit batch 1 (4c/4e): System Position badge/reason dedupe + caveats ──
test("weekly-report-form.html: the System Position badge and its reason text never duplicate the same word (no 'Watch Watch')", async () => {
  const position = { ...samplePosition(), exceptions: { counts: {}, status: { level: "watch", label: "Watch", reason: "Watch — 2 due today." } } };
  const { document } = await runForm({ getWeeklyReportPosition: async () => position });
  await wait(30);
  const body = document.getElementById("positionBody").textContent;
  assert.match(body, /Watch/);
  assert.match(body, /2 due today/);
  assert.doesNotMatch(body, /Watch\s*Watch/i, "the label must never be repeated at the start of the reason text next to the badge");
});

test("weekly-report-form.html: an 'On Track' position with real overdue programme activities and an unlinked high-severity finding shows a caveat line naming them", async () => {
  const position = {
    ...samplePosition(),
    exceptions: { counts: {}, status: { level: "on_track", label: "On Track", reason: "On track — no open actions." } },
    programmeSummary: { hasActiveProgramme: true, programmeName: "Main Programme", overdueProgrammeActivities: 2, overdueProgrammeMilestones: 0, materialForecastLateProgrammeActivities: 0, totalActivities: 10, forecastLateProgrammeActivities: 0, forecastLateProgrammeMilestones: 0, completedLateProgrammeActivities: 0, upcomingProgrammeActivities: 0 },
    inspectionsSummary: { openFindings: [], criticalFindings: [], highSeverityFindings: [{ id: "f1", action_id: null }] },
  };
  const { document } = await runForm({ getWeeklyReportPosition: async () => position, extra: { formatDate: (d) => d || "" } });
  await wait(30);
  const body = document.getElementById("positionBody").textContent;
  assert.match(body, /also open:/);
  assert.match(body, /2 overdue programme activities/);
  assert.match(body, /1 open high-severity inspection finding/);
});

test("weekly-report-form.html: an 'On Track' position with no such exceptions shows no caveat line", async () => {
  const { document } = await runForm({ getWeeklyReportPosition: async () => ({ ...samplePosition(), exceptions: { counts: {}, status: { level: "on_track", label: "On Track", reason: "On track — no open actions." } } }) });
  await wait(30);
  assert.doesNotMatch(document.getElementById("positionBody").textContent, /also open:/);
});

test("weekly-report-form.html: the Early Warnings section lists each warning returned by getWeeklyReportPosition", async () => {
  const { document } = await runForm({
    getWeeklyReportPosition: async () => ({ ...samplePosition(), earlyWarnings: [{ type: "behind_two_weeks", message: "Behind programme for the second week running." }, { type: "weather_lost_time", message: "Weather lost time this week: 2 days affected." }] }),
  });
  await wait(30);
  const box = document.querySelector(".early-warnings-box");
  assert.ok(box, "an Early Warnings box must render");
  assert.match(box.textContent, /Behind programme for the second week running\./);
  assert.match(box.textContent, /Weather lost time this week: 2 days affected\./);
});

test("weekly-report-form.html: the Early Warnings section says 'No early warnings this week' when the array is genuinely empty", async () => {
  const { document } = await runForm({ getWeeklyReportPosition: async () => ({ ...samplePosition(), earlyWarnings: [] }) });
  await wait(30);
  assert.match(document.querySelector(".early-warnings-box").textContent, /No early warnings this week\./);
});

test("weekly-report-form.html: an existing report saved before v97 (no earlyWarnings key at all) shows 'not calculated', never a false 'none'", async () => {
  const existingReport = {
    id: "r1", project_id: "p1", week_starting: "2026-09-07", week_ending: "2026-09-11",
    status: "draft", prepared_by: "Jane", programme_status: "on-track",
    weather_days: [], commercial_items: [], labour_records: [], risk_items: [], statutory_milestones: [], photos: [],
    system_position: samplePosition(), // no earlyWarnings key — exactly a pre-v97 saved position
  };
  const { document } = await runForm({ reportId: "r1", existingReport });
  await wait(30);
  const text = document.querySelector(".early-warnings-box").textContent;
  assert.match(text, /Not calculated for this report/);
  assert.ok(!text.includes("No early warnings this week"), "must never show the calculated-zero message for an uncalculated position");
});

// ─── Programme revisions this week (v100) — live while draft ──────
function sampleRevisions(overrides = {}) {
  return {
    runIds: ["run-1"], createdCount: 1, updatedCount: 2, unchangedCount: 3, notInImportCount: 1,
    topMoves: [{ activity_id: "a1", title: "Roof Covering", old_planned_finish: "2026-02-01", new_planned_finish: "2026-02-15", finish_slip_days: 14 }],
    ...overrides,
  };
}

test("weekly-report-form.html: the Programme Revisions section shows the counts and top moves returned by getWeeklyReportPosition", async () => {
  const { document } = await runForm({
    getWeeklyReportPosition: async () => ({ ...samplePosition(), programmeRevisions: sampleRevisions() }),
  });
  await wait(30);
  const box = document.querySelector(".programme-revisions-box");
  assert.ok(box, "a Programme Revisions box must render");
  assert.match(box.textContent, /Created: 1/);
  assert.match(box.textContent, /Updated: 2/);
  assert.match(box.textContent, /Unchanged: 3/);
  assert.match(box.textContent, /Not in import: 1/);
  assert.match(box.textContent, /Roof Covering/);
  assert.match(box.textContent, /\+14d/);
});

test("weekly-report-form.html: the Programme Revisions section says 'No programme revisions this week' when genuinely empty", async () => {
  const { document } = await runForm({
    getWeeklyReportPosition: async () => ({ ...samplePosition(), programmeRevisions: sampleRevisions({ runIds: [], createdCount: 0, updatedCount: 0, unchangedCount: 0, notInImportCount: 0, topMoves: [] }) }),
  });
  await wait(30);
  assert.match(document.querySelector(".programme-revisions-box").textContent, /No programme revisions this week\./);
});

test("weekly-report-form.html: an existing report saved before v100 (no programmeRevisions key at all) shows 'not calculated', never a false 'none'", async () => {
  const existingReport = {
    id: "r1", project_id: "p1", week_starting: "2026-09-07", week_ending: "2026-09-11",
    status: "draft", prepared_by: "Jane", programme_status: "on-track",
    weather_days: [], commercial_items: [], labour_records: [], risk_items: [], statutory_milestones: [], photos: [],
    system_position: samplePosition(), // no programmeRevisions key — exactly a pre-v100 saved position
  };
  const { document } = await runForm({ reportId: "r1", existingReport });
  await wait(30);
  const text = document.querySelector(".programme-revisions-box").textContent;
  assert.match(text, /Not calculated for this report/);
  assert.ok(!text.includes("No programme revisions this week"), "must never show the calculated-zero message for an uncalculated position");
});

test("weekly-report-form.html: Download changes (PDF) inside the Programme Revisions box calls generateProgrammeChangesPdfBlob with that run's id and saves the file", async () => {
  let generatedForRunId = null;
  let savedBlob = null;
  const { document } = await runForm({
    getWeeklyReportPosition: async () => ({ ...samplePosition(), programmeRevisions: sampleRevisions({ runIds: ["run-abc"] }) }),
    extra: {
      generateProgrammeChangesPdfBlob: async (runId) => { generatedForRunId = runId; return { blob: "fake-blob", filename: "Programme changes.pdf" }; },
      saveFileToDevice: async (blob) => { savedBlob = blob; return { status: "saved" }; },
      deviceSaveStatusLabel: (status) => `Saved (${status})`,
    },
  });
  await wait(30);
  const btn = document.querySelector(".pr-download-pdf-btn");
  assert.ok(btn, "a Download changes (PDF) button must render for the run returned");
  assert.equal(btn.dataset.runId, "run-abc");
  fireEvent(btn, "click");
  await wait(30);
  assert.equal(generatedForRunId, "run-abc");
  assert.equal(savedBlob, "fake-blob");
  assert.match(document.getElementById("prPdfStatusText").textContent, /Saved \(saved\)/);
  assert.equal(btn.disabled, false, "the button must re-enable once the download finishes");
});

test("weekly-report-form.html: a week with more than one re-import gets one Download button per run, never a single button covering more than one PDF", async () => {
  const { document } = await runForm({
    getWeeklyReportPosition: async () => ({ ...samplePosition(), programmeRevisions: sampleRevisions({ runIds: ["run-1", "run-2"] }) }),
  });
  await wait(30);
  const buttons = document.querySelectorAll(".pr-download-pdf-btn");
  assert.equal(buttons.length, 2);
  assert.deepEqual([...buttons].map((b) => b.dataset.runId), ["run-1", "run-2"]);
});

test("weekly-report-form.html: an approved (locked) existing report disables the form and offers Revise", async () => {
  const existingReport = {
    id: "r1", project_id: "p1", week_starting: "2026-09-07", week_ending: "2026-09-11",
    status: "approved", prepared_by: "Jane", programme_status: "on-track",
    weather_days: [], commercial_items: [], labour_records: [], risk_items: [], statutory_milestones: [], photos: [],
    system_position: samplePosition(),
  };
  const { document } = await runForm({ reportId: "r1", existingReport });
  await wait(30);
  assert.equal(document.getElementById("formFieldset").disabled, true, "content must be disabled while the report is approved");
  assert.equal(document.getElementById("lockedBanner").style.display, "block");
  assert.equal(document.getElementById("lockedStatusText").textContent, "Approved");
  const badge = document.getElementById("statusBadge");
  assert.equal(badge.textContent, "Approved");
});

test("weekly-report-form.html: Revise unlocks the form again", async () => {
  const existingReport = {
    id: "r1", project_id: "p1", week_starting: "2026-09-07", week_ending: "2026-09-11",
    status: "issued", prepared_by: "Jane", programme_status: "on-track",
    weather_days: [], commercial_items: [], labour_records: [], risk_items: [], statutory_milestones: [], photos: [],
    system_position: samplePosition(),
  };
  const { document } = await runForm({
    reportId: "r1",
    existingReport,
    reviseWeeklyReport: async () => ({ ...existingReport, status: "draft" }),
  });
  await wait(30);
  assert.equal(document.getElementById("formFieldset").disabled, true);
  fireEvent(document.getElementById("reviseBtn"), "click");
  await wait(30);
  assert.equal(document.getElementById("formFieldset").disabled, false, "Revise must unlock the form");
  assert.equal(document.getElementById("lockedBanner").style.display, "none");
});

// ─── Locked reports hide Edit/Delete (batch A item 1) ───────────────

function lockedReport(status, extra = {}) {
  return {
    id: "r1", project_id: "p1", week_starting: "2026-09-07", week_ending: "2026-09-11",
    status, prepared_by: "Jane", programme_status: "on-track",
    weather_days: [], labour_records: [], risk_items: [], statutory_milestones: [], photos: [],
    commercial_items: [{ id: "ci1", title: "Extra drainage", type: "early_warning", cost_impact: null, time_impact_days: null }],
    system_position: samplePosition(),
    ...extra,
  };
}
const ATTACHED_DIARY = [{ id: "d1", entry_date: "2026-09-08", body: "Scaffold up" }];

function isHidden(window, el) {
  return window.getComputedStyle(el).display === "none";
}

for (const status of ["approved", "issued"]) {
  test(`weekly-report-form.html: an ${status} report hides Save, every Edit/Delete, diary Remove and the add rows, not just greys them out`, async () => {
    const { document, window } = await runForm({
      reportId: "r1",
      existingReport: lockedReport(status),
      extra: { getWeeklyReportDiaryEntries: async () => ATTACHED_DIARY, formatDate: (d) => d || "" },
    });
    await wait(40);
    assert.ok(document.getElementById("reportForm").classList.contains("report-locked"));
    assert.ok(isHidden(window, document.getElementById("saveBtn")), "Save Report must be hidden");
    const edit = document.querySelector('#commercialItems [data-edit="ci1"]');
    const del = document.querySelector('#commercialItems [data-delete="ci1"]');
    assert.ok(edit && del, "the commercial item row still renders (read-only)");
    assert.ok(isHidden(window, edit), "Edit must be hidden");
    assert.ok(isHidden(window, del), "Delete must be hidden");
    const remove = document.querySelector('[data-remove-diary="d1"]');
    assert.ok(remove, "the attached diary entry still renders");
    assert.ok(isHidden(window, remove), "diary Remove must be hidden");
    assert.ok(isHidden(window, document.querySelector("#commercialItems .item-add-row")), "+ Add row must be hidden");
    assert.ok(isHidden(window, document.getElementById("photoInput")), "photo upload must be hidden");
    assert.ok(!isHidden(window, document.getElementById("reviseBtn")), "Revise stays visible — it's the way back to a draft");
    assert.ok(!isHidden(window, document.getElementById("cancelBtn")), "Cancel (leave the page) stays visible");
  });
}

test("weekly-report-form.html: a draft report keeps Save, Edit and Delete visible", async () => {
  const { document, window } = await runForm({ reportId: "r1", existingReport: lockedReport("draft") });
  await wait(40);
  assert.ok(!document.getElementById("reportForm").classList.contains("report-locked"));
  assert.ok(!isHidden(window, document.getElementById("saveBtn")));
  assert.ok(!isHidden(window, document.querySelector('#commercialItems [data-edit="ci1"]')));
  assert.ok(!isHidden(window, document.querySelector('#commercialItems [data-delete="ci1"]')));
});

test("weekly-report-form.html: Revise on a locked report brings Save and Edit/Delete back", async () => {
  const existingReport = lockedReport("issued");
  const { document, window } = await runForm({ reportId: "r1", existingReport, reviseWeeklyReport: async () => ({ ...existingReport, status: "draft" }) });
  await wait(40);
  assert.ok(isHidden(window, document.getElementById("saveBtn")));
  fireEvent(document.getElementById("reviseBtn"), "click");
  await wait(30);
  assert.ok(!isHidden(window, document.getElementById("saveBtn")), "Save must come back after Revise");
  assert.ok(!isHidden(window, document.querySelector('#commercialItems [data-delete="ci1"]')), "Delete must come back after Revise");
});

// ─── Early warning reasons (v98) ────────────────────────────────────

test("weekly-report-form.html: an existing report's saved early_warning_notes pre-fills the matching warning's textarea", async () => {
  const existingReport = {
    id: "r1", project_id: "p1", week_starting: "2026-09-07", week_ending: "2026-09-11",
    status: "draft", prepared_by: "Jane", programme_status: "on-track",
    weather_days: [], commercial_items: [], labour_records: [], risk_items: [], statutory_milestones: [], photos: [],
    system_position: { ...samplePosition(), earlyWarnings: [{ type: "labour_drop", key: "labour_drop", message: "Labour on site is down to 10 from 20 last week (50% drop)." }] },
    early_warning_notes: { labour_drop: { text: "Two groundworkers off sick", updated_at: "2026-09-10T00:00:00Z", updated_by: "u2" } },
  };
  const { document } = await runForm({ reportId: "r1", existingReport });
  await wait(30);
  const textarea = document.querySelector('.ew-reason-textarea[data-key="labour_drop"]');
  assert.ok(textarea, "the matching warning's reason textarea must render");
  assert.equal(textarea.value, "Two groundworkers off sick");
});

test("weekly-report-form.html: a reason textarea is disabled when the report is locked (approved/issued)", async () => {
  const existingReport = {
    id: "r1", project_id: "p1", week_starting: "2026-09-07", week_ending: "2026-09-11",
    status: "approved", prepared_by: "Jane", programme_status: "on-track",
    weather_days: [], commercial_items: [], labour_records: [], risk_items: [], statutory_milestones: [], photos: [],
    system_position: { ...samplePosition(), earlyWarnings: [{ type: "weather_lost_time", key: "weather_lost_time", message: "Weather lost time this week: 2 days affected." }] },
    early_warning_notes: {},
  };
  const { document } = await runForm({ reportId: "r1", existingReport });
  await wait(30);
  const textarea = document.querySelector('.ew-reason-textarea[data-key="weather_lost_time"]');
  assert.ok(textarea, "the warning's reason textarea must still render, read-only");
  assert.equal(textarea.disabled, true, "editing a reason on a locked report must be disabled, same as every other field");
});

test("weekly-report-form.html: Revise re-enables an already-rendered reason textarea without needing a fresh position render", async () => {
  const existingReport = {
    id: "r1", project_id: "p1", week_starting: "2026-09-07", week_ending: "2026-09-11",
    status: "issued", prepared_by: "Jane", programme_status: "on-track",
    weather_days: [], commercial_items: [], labour_records: [], risk_items: [], statutory_milestones: [], photos: [],
    system_position: { ...samplePosition(), earlyWarnings: [{ type: "labour_drop", key: "labour_drop", message: "Labour down." }] },
    early_warning_notes: {},
  };
  const { document } = await runForm({ reportId: "r1", existingReport, reviseWeeklyReport: async () => ({ ...existingReport, status: "draft" }) });
  await wait(30);
  assert.equal(document.querySelector('.ew-reason-textarea[data-key="labour_drop"]').disabled, true);
  fireEvent(document.getElementById("reviseBtn"), "click");
  await wait(30);
  assert.equal(document.querySelector('.ew-reason-textarea[data-key="labour_drop"]').disabled, false, "Revise must unlock the reason textarea too, the same as the rest of the form");
});

test("weekly-report-form.html: typing a reason and saving writes it into early_warning_notes, keyed and stamped with the signed-in user", async () => {
  const existingReport = {
    id: "r1", project_id: "p1", week_starting: "2026-09-07", week_ending: "2026-09-11",
    status: "draft", prepared_by: "Jane", programme_status: "on-track",
    weather_days: [], commercial_items: [], labour_records: [], risk_items: [], statutory_milestones: [], photos: [],
    system_position: samplePosition(),
    early_warning_notes: {},
  };
  let savedPayload = null;
  const { document } = await runForm({
    reportId: "r1", existingReport,
    getWeeklyReportPosition: async () => ({ ...samplePosition(), earlyWarnings: [{ type: "behind_two_weeks", key: "behind_two_weeks", message: "Behind programme for the second week running." }] }),
    onUpdate: (payload) => { if (!savedPayload) savedPayload = payload; },
  });
  await wait(30);
  fireEvent(document.getElementById("refreshPositionBtn"), "click");
  await wait(30);
  const textarea = document.querySelector('.ew-reason-textarea[data-key="behind_two_weeks"]');
  assert.ok(textarea);
  textarea.value = "Crane breakdown held up the frame";
  fireEvent(textarea, "input");
  fireEvent(document.getElementById("reportForm"), "submit");
  await wait(30);

  assert.ok(savedPayload, "the report save must have gone through update()");
  const note = savedPayload.early_warning_notes.behind_two_weeks;
  assert.equal(note.text, "Crane breakdown held up the frame");
  assert.equal(note.updated_by, "u1", "stamped with the signed-in user's own id");
  assert.ok(typeof note.updated_at === "string" && note.updated_at.length > 0, "stamped with a real timestamp");
});

test("weekly-report-form.html: saving never drops a note for a warning that's no longer in the current list — it's carried over untouched", async () => {
  const existingReport = {
    id: "r1", project_id: "p1", week_starting: "2026-09-07", week_ending: "2026-09-11",
    status: "draft", prepared_by: "Jane", programme_status: "on-track",
    weather_days: [], commercial_items: [], labour_records: [], risk_items: [], statutory_milestones: [], photos: [],
    // Saved with a labour_drop warning + its reason, but THIS recalculation
    // (below) returns no warnings at all — labour_drop has disappeared.
    system_position: { ...samplePosition(), earlyWarnings: [{ type: "labour_drop", key: "labour_drop", message: "Labour down." }] },
    early_warning_notes: { labour_drop: { text: "Resolved by Monday", updated_at: "2026-09-08T00:00:00Z", updated_by: "u2" } },
  };
  let savedPayload = null;
  const { document } = await runForm({
    reportId: "r1", existingReport,
    getWeeklyReportPosition: async () => ({ ...samplePosition(), earlyWarnings: [] }),
    onUpdate: (payload) => { if (!savedPayload) savedPayload = payload; },
  });
  await wait(30);
  fireEvent(document.getElementById("refreshPositionBtn"), "click");
  await wait(30);
  fireEvent(document.getElementById("reportForm"), "submit");
  await wait(30);

  assert.deepEqual(savedPayload.early_warning_notes.labour_drop, { text: "Resolved by Monday", updated_at: "2026-09-08T00:00:00Z", updated_by: "u2" }, "a vanished warning's reason must survive the save unchanged");
});

// ─── weekly-report-view.html ────────────────────────────────────────

function viewSupabaseMock(report) {
  return {
    from(table) {
      const api = {
        select() { return api; },
        eq() { return api; },
        lte() { return api; },
        single: async () => (table === "weekly_reports" ? { data: report, error: null } : { data: null, error: null }),
        then(resolve) { resolve({ count: 1, data: [], error: null }); },
      };
      return api;
    },
  };
}

async function runView(report, { reviewWeeklyReport, approveWeeklyReport, issueWeeklyReport, reviseWeeklyReport, ...extra } = {}) {
  const supabase = viewSupabaseMock(report);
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
    reviewWeeklyReport: reviewWeeklyReport || (async () => ({ ...report, status: "reviewed" })),
    approveWeeklyReport: approveWeeklyReport || (async () => ({ ...report, status: "approved" })),
    issueWeeklyReport: issueWeeklyReport || (async () => ({ ...report, status: "issued" })),
    reviseWeeklyReport: reviseWeeklyReport || (async () => ({ ...report, status: "draft" })),
    CONTROL_LEVEL_BADGE, controlStatusReasonDetail, weeklyReportPositionCaveats,
    ...extra,
  });
}

test("weekly-report-view.html: a draft report offers only 'Mark Reviewed', a locked report offers 'Revise'", async () => {
  const draft = { id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "draft", programme_status: "on-track", projects: SAMPLE_PROJECT };
  const { document } = await runView(draft);
  await wait(30);
  assert.equal(document.getElementById("reviewBtn").style.display, "inline-flex");
  assert.equal(document.getElementById("approveBtn").style.display, "none");
  assert.equal(document.getElementById("issueBtn").style.display, "none");
  assert.equal(document.getElementById("reviseBtn").style.display, "none");
});

test("weekly-report-view.html: an approved report offers Issue and Revise, and clicking Issue calls through and re-renders", async () => {
  const approved = { id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "approved", programme_status: "on-track", projects: SAMPLE_PROJECT };
  let issueCalled = false;
  const { document } = await runView(approved, {
    issueWeeklyReport: async () => { issueCalled = true; return { ...approved, status: "issued" }; },
  });
  await wait(30);
  assert.equal(document.getElementById("issueBtn").style.display, "inline-flex");
  assert.equal(document.getElementById("reviseBtn").style.display, "inline-flex");
  fireEvent(document.getElementById("issueBtn"), "click");
  await wait(30);
  assert.ok(issueCalled, "clicking Issue must call issueWeeklyReport");
  assert.equal(document.getElementById("statusBadge").textContent, "Issued");
  assert.equal(document.getElementById("issueBtn").style.display, "none", "once issued, Issue itself is no longer a valid next step");
});

test("weekly-report-view.html: Edit is hidden on an approved or issued report and shown on a draft/reviewed one", async () => {
  for (const [status, hidden] of [["draft", false], ["reviewed", false], ["approved", true], ["issued", true]]) {
    const r = { id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status, programme_status: "on-track", projects: SAMPLE_PROJECT };
    const { document } = await runView(r);
    await wait(30);
    assert.equal(document.getElementById("editLink").style.display === "none", hidden, `Edit hidden=${hidden} for ${status}`);
  }
});

test("weekly-report-view.html: Issue hides Edit straight away, and Revise brings it back", async () => {
  const approved = { id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "reviewed", programme_status: "on-track", projects: SAMPLE_PROJECT };
  const { document } = await runView(approved, { approveWeeklyReport: async () => ({ ...approved, status: "approved" }), reviseWeeklyReport: async () => ({ ...approved, status: "draft" }) });
  await wait(30);
  assert.notEqual(document.getElementById("editLink").style.display, "none");
  fireEvent(document.getElementById("approveBtn"), "click");
  await wait(30);
  assert.equal(document.getElementById("editLink").style.display, "none", "approving locks the report, so Edit goes");
  fireEvent(document.getElementById("reviseBtn"), "click");
  await wait(30);
  assert.notEqual(document.getElementById("editLink").style.display, "none", "Revise reopens it, so Edit comes back");
});

// Audit batch 1 (4b): "Email to Contractor" only makes sense once a
// report is actually issued — a draft/reviewed/approved report has
// nothing final to send yet.
test("weekly-report-view.html: 'Email to Contractor' is hidden for every status except issued", async () => {
  for (const status of ["draft", "reviewed", "approved"]) {
    const r = { id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status, programme_status: "on-track", projects: SAMPLE_PROJECT };
    const { document } = await runView(r);
    await wait(30);
    assert.equal(document.getElementById("emailLink").style.display, "none", `emailLink must be hidden for status=${status}`);
  }
  const issued = { id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT };
  const { document } = await runView(issued);
  await wait(30);
  assert.notEqual(document.getElementById("emailLink").style.display, "none", "emailLink must show once the report is issued");
});

test("weekly-report-view.html: Issuing a report reveals 'Email to Contractor', and Revise hides it again", async () => {
  const approved = { id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "approved", programme_status: "on-track", projects: SAMPLE_PROJECT };
  const { document } = await runView(approved, { issueWeeklyReport: async () => ({ ...approved, status: "issued" }), reviseWeeklyReport: async () => ({ ...approved, status: "draft" }) });
  await wait(30);
  assert.equal(document.getElementById("emailLink").style.display, "none");
  fireEvent(document.getElementById("issueBtn"), "click");
  await wait(30);
  assert.notEqual(document.getElementById("emailLink").style.display, "none", "issuing reveals it");
  fireEvent(document.getElementById("reviseBtn"), "click");
  await wait(30);
  assert.equal(document.getElementById("emailLink").style.display, "none", "Revise (back to draft) hides it again");
});

test("weekly-report-view.html: the status badge and doc both reflect the real report status", async () => {
  const issued = { id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT, system_position: samplePosition() };
  const { document } = await runView(issued);
  await wait(30);
  assert.equal(document.getElementById("statusBadge").textContent, "Issued");
  assert.ok(document.getElementById("doc").innerHTML.includes("Issued"), "the printable document itself must also show the real status");
});

// Review fix on PR2: the new unified "On Programme" wording must not
// retroactively change what an already-issued report says — someone
// may have a printed/emailed copy that said "On track". A live
// (not yet issued) report always gets the new wording; an issued one
// is frozen to the old wording it always had.
test("weekly-report-view.html: a live (reviewed) report shows the new 'On Programme' wording", async () => {
  const live = { id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "reviewed", programme_status: "on-track", projects: SAMPLE_PROJECT, system_position: samplePosition() };
  const { document } = await runView(live);
  await wait(30);
  assert.match(document.getElementById("doc").innerHTML, /On Programme/);
  assert.doesNotMatch(document.getElementById("doc").innerHTML, />On track</);
});

test("weekly-report-view.html: an ISSUED report keeps the old 'On track' wording, never the new 'On Programme'", async () => {
  const issued = { id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT, system_position: samplePosition() };
  const { document } = await runView(issued);
  await wait(30);
  assert.match(document.getElementById("doc").innerHTML, />On track</);
  assert.doesNotMatch(document.getElementById("doc").innerHTML, /On Programme/);
});

// ─── Audit batch 1 (4c): System Position badge/reason dedupe ─────
test("weekly-report-view.html: the System Position badge and its reason text never duplicate the same word (no 'Watch Watch')", async () => {
  const position = { ...samplePosition(), exceptions: { counts: {}, status: { level: "watch", label: "Watch", reason: "Watch — 2 due today." } } };
  const r = { id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT, system_position: position };
  const { document } = await runView(r);
  await wait(30);
  const section = [...document.querySelectorAll(".doc-section")].find((s) => s.querySelector("h3")?.textContent === "System Position");
  assert.match(section.textContent, /Watch/);
  assert.match(section.textContent, /2 due today/);
  assert.doesNotMatch(section.textContent, /Watch\s*Watch/i, "the label must never be repeated at the start of the reason text next to the badge");
});

// ─── Audit batch 1 (4e): "On Track" caveats for exceptions it never counts ──
test("weekly-report-view.html: an 'On Track' position with real overdue programme activities/milestones and an unlinked high-severity finding shows a caveat line naming them", async () => {
  const position = {
    ...samplePosition(),
    exceptions: { counts: {}, status: { level: "on_track", label: "On Track", reason: "On track — no open actions." } },
    programmeSummary: { hasActiveProgramme: true, programmeName: "Main Programme", overdueProgrammeActivities: 2, overdueProgrammeMilestones: 1, materialForecastLateProgrammeActivities: 1, totalActivities: 10, forecastLateProgrammeActivities: 0, forecastLateProgrammeMilestones: 0, completedLateProgrammeActivities: 0, upcomingProgrammeActivities: 0 },
    inspectionsSummary: { openFindings: [], criticalFindings: [], highSeverityFindings: [{ id: "f1", action_id: null }, { id: "f2", action_id: "a1" }] },
  };
  const r = { id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT, system_position: position };
  const { document } = await runView(r);
  await wait(30);
  const section = [...document.querySelectorAll(".doc-section")].find((s) => s.querySelector("h3")?.textContent === "System Position");
  assert.match(section.textContent, /On Track/);
  assert.match(section.textContent, /2 overdue programme activities/);
  assert.match(section.textContent, /1 overdue programme milestone/);
  assert.match(section.textContent, /1 programme activity forecast materially late/);
  assert.match(section.textContent, /1 open high-severity inspection finding/, "only the finding with no action_id counts");
});

test("weekly-report-view.html: an 'On Track' position with genuinely no such exceptions shows no caveat line", async () => {
  const position = {
    ...samplePosition(),
    exceptions: { counts: {}, status: { level: "on_track", label: "On Track", reason: "On track — no open actions." } },
    programmeSummary: { hasActiveProgramme: true, programmeName: "Main Programme", overdueProgrammeActivities: 0, overdueProgrammeMilestones: 0, materialForecastLateProgrammeActivities: 0, totalActivities: 10, forecastLateProgrammeActivities: 0, forecastLateProgrammeMilestones: 0, completedLateProgrammeActivities: 0, upcomingProgrammeActivities: 0 },
    inspectionsSummary: { openFindings: [], criticalFindings: [], highSeverityFindings: [] },
  };
  const r = { id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT, system_position: position };
  const { document } = await runView(r);
  await wait(30);
  const section = [...document.querySelectorAll(".doc-section")].find((s) => s.querySelector("h3")?.textContent === "System Position");
  assert.doesNotMatch(section.textContent, /also open:/);
});

test("weekly-report-view.html: an 'Attention' position's overdue programme activities are never shown as an extra caveat line (already reflected in the real status)", async () => {
  const position = {
    ...samplePosition(),
    exceptions: { counts: {}, status: { level: "attention", label: "Attention", reason: "Attention — 1 overdue action." } },
    programmeSummary: { hasActiveProgramme: true, programmeName: "Main Programme", overdueProgrammeActivities: 3, overdueProgrammeMilestones: 0, materialForecastLateProgrammeActivities: 0, totalActivities: 10, forecastLateProgrammeActivities: 0, forecastLateProgrammeMilestones: 0, completedLateProgrammeActivities: 0, upcomingProgrammeActivities: 0 },
  };
  const r = { id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT, system_position: position };
  const { document } = await runView(r);
  await wait(30);
  const section = [...document.querySelectorAll(".doc-section")].find((s) => s.querySelector("h3")?.textContent === "System Position");
  assert.doesNotMatch(section.textContent, /also open:/, "the caveat line is only for a badge that otherwise looks all-clear");
});

// ─── Early warnings (v97) — frozen snapshot, read-only ───────────
test("weekly-report-view.html: renders the SAVED earlyWarnings snapshot verbatim — this is the same page used for print/PDF, no separate template", async () => {
  const issued = {
    id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT,
    system_position: { ...samplePosition(), earlyWarnings: [{ type: "labour_drop", message: "Labour on site is down to 10 from 20 last week (50% drop)." }] },
  };
  const { document } = await runView(issued);
  await wait(30);
  const doc = document.getElementById("doc").innerHTML;
  assert.match(doc, /Early Warnings/);
  assert.match(doc, /Labour on site is down to 10 from 20 last week \(50% drop\)\./);
});

test("weekly-report-view.html: a genuinely empty earlyWarnings snapshot shows 'No early warnings this week', never silence", async () => {
  const issued = { id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT, system_position: { ...samplePosition(), earlyWarnings: [] } };
  const { document } = await runView(issued);
  await wait(30);
  assert.match(document.getElementById("doc").innerHTML, /No early warnings this week\./);
});

test("weekly-report-view.html: a report saved before v97 (no earlyWarnings key) shows 'not calculated', never a false 'none' or a 0", async () => {
  const issued = { id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT, system_position: samplePosition() };
  const { document } = await runView(issued);
  await wait(30);
  const doc = document.getElementById("doc").innerHTML;
  assert.match(doc, /Not calculated for this report\./);
  assert.ok(!doc.includes("No early warnings this week"));
});

// ─── Programme revisions this week (v100) — frozen snapshot, read-only ──
test("weekly-report-view.html: renders the SAVED programmeRevisions snapshot verbatim, including the Download button for its run id", async () => {
  const issued = {
    id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT,
    system_position: { ...samplePosition(), programmeRevisions: sampleRevisions({ runIds: ["run-xyz"] }) },
  };
  const { document } = await runView(issued);
  await wait(30);
  const doc = document.getElementById("doc").innerHTML;
  assert.match(doc, /Programme Revisions This Week/);
  assert.match(doc, /Created: 1/);
  assert.match(doc, /Roof Covering/);
  const btn = document.querySelector(".pr-download-pdf-btn");
  assert.ok(btn);
  assert.equal(btn.dataset.runId, "run-xyz");
});

test("weekly-report-view.html: a genuinely empty programmeRevisions snapshot shows 'No programme revisions this week', never silence", async () => {
  const issued = {
    id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT,
    system_position: { ...samplePosition(), programmeRevisions: sampleRevisions({ runIds: [], createdCount: 0, updatedCount: 0, unchangedCount: 0, notInImportCount: 0, topMoves: [] }) },
  };
  const { document } = await runView(issued);
  await wait(30);
  assert.match(document.getElementById("doc").innerHTML, /No programme revisions this week\./);
});

test("weekly-report-view.html: a report saved before v100 (no programmeRevisions key) shows 'not calculated', never a false 'none' or a 0", async () => {
  const issued = { id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT, system_position: samplePosition() };
  const { document } = await runView(issued);
  await wait(30);
  const doc = document.getElementById("doc").innerHTML;
  assert.match(doc, /Programme Revisions This Week/);
  assert.match(doc, /Not calculated for this report\./);
  assert.ok(!doc.includes("No programme revisions this week"));
});

test("weekly-report-view.html: an ISSUED report's programmeRevisions never changes even though a NEWER import run exists now — the snapshot is frozen, not recalculated on view", async () => {
  // getWeeklyReportPosition is never called by weekly-report-view.html
  // at all (no "extra" override needed here) — the whole point of this
  // test is that the view page has no live-recalculation path for an
  // already-issued report; it only ever reads system_position back.
  const frozenRevisions = sampleRevisions({ runIds: ["old-run"], createdCount: 1 });
  const issued = {
    id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT,
    system_position: { ...samplePosition(), programmeRevisions: frozenRevisions },
  };
  const { document } = await runView(issued);
  await wait(30);
  const btn = document.querySelector(".pr-download-pdf-btn");
  assert.equal(btn.dataset.runId, "old-run", "only the frozen run id from the time of issue must ever appear, never a run that happened afterwards");
});

test("weekly-report-view.html: Download changes (PDF) inside the Programme Revisions section calls generateProgrammeChangesPdfBlob and saves the file", async () => {
  let generatedForRunId = null;
  const issued = {
    id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT,
    system_position: { ...samplePosition(), programmeRevisions: sampleRevisions({ runIds: ["run-view-1"] }) },
  };
  const { document } = await runView(issued, {
    generateProgrammeChangesPdfBlob: async (runId) => { generatedForRunId = runId; return { blob: "fake-blob", filename: "Programme changes.pdf" }; },
    saveFileToDevice: async () => ({ status: "saved" }),
    deviceSaveStatusLabel: (status) => `Saved (${status})`,
  });
  await wait(30);
  fireEvent(document.querySelector(".pr-download-pdf-btn"), "click");
  await wait(30);
  assert.equal(generatedForRunId, "run-view-1");
  assert.match(document.getElementById("prPdfStatusText").textContent, /Saved \(saved\)/);
});

// A progress item added via "Add an item…" can carry BOTH a milestone
// (from the dropdown) and its own free-text description — the item-list
// editor on the form shows both side by side. The "Verified Quality &
// Works Audit" table on the view page used to show only the milestone,
// silently dropping the typed description whenever a milestone was also
// set — the exact case for e.g. several "Groundworks"-tagged items each
// with their own distinct description ("Crane base", "Site entrance
// work", "Muck away"), which all collapsed to the single word
// "Groundworks" on the report with no way to tell them apart.
test("weekly-report-view.html: a progress item with BOTH a milestone and typed text shows both on the Verified Quality & Works Audit table, not just the milestone", async () => {
  const report = {
    id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued",
    programme_status: "on-track", projects: SAMPLE_PROJECT,
    progress_items: [
      { id: "1", plot: "", milestone: "Groundworks", text: "Crane base", percent: 0 },
      { id: "2", plot: "", milestone: "Foundations (Foots)", text: "", percent: 0 },
      { id: "3", plot: "", milestone: "", text: "Tarmac", percent: 100 },
    ],
  };
  const { document } = await runView(report);
  await wait(30);
  const auditHtml = document.getElementById("doc").innerHTML;
  assert.match(auditHtml, /Groundworks/, "the milestone must still show");
  assert.match(auditHtml, /Crane base/, "the item's own typed description must ALSO show, not be replaced by the milestone");
  assert.match(auditHtml, /Foundations \(Foots\)/, "a milestone-only item (no text) still renders correctly");
  assert.match(auditHtml, /Tarmac/, "a text-only item (no milestone) still renders correctly");
});

test("weekly-report-view.html (v62): commercial notes are left out of the page (and so the print/PDF) for a company user", async () => {
  const report = {
    id: "r1", project_id: "p1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "draft", prepared_by: "Jane", programme_status: "on-track",
    weather_days: [], commercial_items: [{ type: "instruction", title: "VO SECRET 4000" }], labour_records: [], risk_items: [], statutory_milestones: [], photos: [],
    projects: { id: "p1", name: "County Flats", org_id: "o1" },
  };
  let r = await runView(structuredClone(report));
  await wait(30);
  assert.match(r.document.body.textContent, /VO SECRET 4000/, "owner side sees them");
  r = await runView(structuredClone(report), { attachReportCommercialNotes: async (kind, list) => { list.forEach((x) => { x.commercial_items = []; }); return false; } });
  await wait(30);
  assert.doesNotMatch(r.document.body.textContent, /VO SECRET/);
});

// ─── Early warning reasons (v98) ────────────────────────────────────

test("weekly-report-view.html: shows the saved reason under its matching warning", async () => {
  const issued = {
    id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT,
    system_position: { ...samplePosition(), earlyWarnings: [{ type: "labour_drop", key: "labour_drop", message: "Labour on site is down to 10 from 20 last week (50% drop)." }] },
    early_warning_notes: { labour_drop: { text: "Two groundworkers off sick, agency cover booked for Monday", updated_at: "2026-09-10T00:00:00Z", updated_by: "u2" } },
  };
  const { document } = await runView(issued);
  await wait(30);
  const doc = document.getElementById("doc").innerHTML;
  assert.match(doc, /Labour on site is down to 10 from 20 last week/);
  assert.match(doc, /Two groundworkers off sick, agency cover booked for Monday/);
});

test("weekly-report-view.html: a warning with no stored reason shows nothing extra under it — never an empty line or placeholder", async () => {
  const issued = {
    id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT,
    system_position: { ...samplePosition(), earlyWarnings: [{ type: "weather_lost_time", key: "weather_lost_time", message: "Weather lost time this week: 1 day affected." }] },
    early_warning_notes: {},
  };
  const { document } = await runView(issued);
  await wait(30);
  const doc = document.getElementById("doc").innerHTML;
  assert.match(doc, /Weather lost time this week: 1 day affected\./);
  // the warning's own <li> must not carry a trailing empty reason paragraph
  assert.doesNotMatch(doc, /<p class="hint" style="margin:0\.2rem 0 0;"><\/p>/);
});

test("weekly-report-view.html: a reason kept for a warning no longer in the current list stays hidden, never shown loose", async () => {
  const issued = {
    id: "r1", week_starting: "2026-09-07", week_ending: "2026-09-11", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT,
    system_position: { ...samplePosition(), earlyWarnings: [] }, // labour_drop has since disappeared
    early_warning_notes: { labour_drop: { text: "Should stay hidden — its warning is gone", updated_at: "2026-09-08T00:00:00Z", updated_by: "u2" } },
  };
  const { document } = await runView(issued);
  await wait(30);
  const doc = document.getElementById("doc").innerHTML;
  assert.doesNotMatch(doc, /Should stay hidden/, "a note for a warning that's no longer listed must never render on its own");
});

// ─── Report photos are signed, never a raw key (batch A item 7) ───

// The three photos on Red Dragon's issued report f244c517 (23-27 Nov)
// are stored as raw site-photos keys like these.
const RD_KEYS = ["78b4346f", "61fedf51", "cce22502"].map((u, i) => `5fca74f2-976a-47f1-9cd3-f68e655d5e41/reports/${u}-11c5-45ce-81af-40000000000${i}.jpg`);
const RD_PHOTOS = RD_KEYS.map((url, i) => ({ id: `ph${i}`, url, plot_area: "Plot 3", category: "Brickwork", compliance_status: "", caption: `Photo ${i}` }));

test("weekly-report-view.html: stored photo keys are signed before display — no <img> ever has the raw key (Red Dragon 23-27 Nov)", async () => {
  const issued = { id: "r1", project_id: "p1", week_starting: "2026-11-23", week_ending: "2026-11-27", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT, photos: RD_PHOTOS };
  const { document } = await runView(issued, { getRfiLinksForWeeklyReport: async () => new Map(), normalisePlotToken: (s) => String(s).toLowerCase() });
  await wait(40);
  const imgs = [...document.querySelectorAll("#doc .photo-card img")];
  assert.equal(imgs.length, 3);
  imgs.forEach((img, i) => assert.equal(img.getAttribute("src"), `https://signed.example/${RD_KEYS[i]}?token=t`));
  assert.ok(![...document.querySelectorAll("img")].some((img) => (img.getAttribute("src") || "").startsWith("5fca74f2")), "never a raw key in src");
});

test("weekly-report-view.html: a photo that can't be signed shows 'Image unavailable' instead", async () => {
  const issued = { id: "r1", project_id: "p1", week_starting: "2026-11-23", week_ending: "2026-11-27", status: "issued", programme_status: "on-track", projects: SAMPLE_PROJECT, photos: RD_PHOTOS };
  const { document } = await runView(issued, { getRfiLinksForWeeklyReport: async () => new Map(), normalisePlotToken: (s) => String(s).toLowerCase(), fillSitePhotoImages: loadFillSitePhotoImages(async () => new Map()) });
  await wait(40);
  assert.equal(document.querySelectorAll("#doc .photo-card img").length, 0);
  assert.deepEqual([...document.querySelectorAll("#doc .photo-card .image-unavailable")].map((e) => e.textContent), ["Image unavailable", "Image unavailable", "Image unavailable"]);
  assert.ok(document.querySelectorAll("#doc .photo-card-caption").length === 3, "the captions/tags still show");
});

test("weekly-report-form.html: an existing report's stored photo keys are signed in the editor too, never put raw into src", async () => {
  const existingReport = {
    id: "r1", project_id: "p1", week_starting: "2026-11-23", week_ending: "2026-11-27",
    status: "draft", prepared_by: "Jane", programme_status: "on-track",
    weather_days: [], commercial_items: [], labour_records: [], risk_items: [], statutory_milestones: [], photos: RD_PHOTOS,
    system_position: samplePosition(),
  };
  const { document } = await runForm({ reportId: "r1", existingReport, extra: { getRfiLinksForWeeklyReport: async () => new Map(), escapeHtml: (s) => String(s ?? "").replace(/"/g, "&quot;") } });
  await wait(40);
  const imgs = [...document.querySelectorAll("#photoGallery img")];
  assert.equal(imgs.length, 3);
  imgs.forEach((img, i) => assert.equal(img.getAttribute("src"), `https://signed.example/${RD_KEYS[i]}?token=t`));
});

test("weekly-report-form.html: a stored photo that can't be signed shows 'Image unavailable' in the editor", async () => {
  const existingReport = {
    id: "r1", project_id: "p1", week_starting: "2026-11-23", week_ending: "2026-11-27",
    status: "draft", prepared_by: "Jane", programme_status: "on-track",
    weather_days: [], commercial_items: [], labour_records: [], risk_items: [], statutory_milestones: [], photos: RD_PHOTOS.slice(0, 1),
    system_position: samplePosition(),
  };
  const { document } = await runForm({ reportId: "r1", existingReport, extra: { getRfiLinksForWeeklyReport: async () => new Map(), fillSitePhotoImages: loadFillSitePhotoImages(async () => new Map()) } });
  await wait(40);
  assert.equal(document.querySelectorAll("#photoGallery img").length, 0);
  assert.equal(document.querySelector("#photoGallery .image-unavailable").textContent, "Image unavailable");
});
