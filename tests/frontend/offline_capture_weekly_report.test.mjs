// Offline Capture Stage 2: tracker/weekly-report-form.html's offline
// photo queue (kind: "weekly_report_photo") and safe local draft backup
// (kind: "weekly_report_draft"), both reusing tracker/js/offline-queue.js
// shipped for snagging in Stage 1. Runs the page's real inline script
// under jsdom with a mocked supabase, modelled on
// tests/frontend/weekly_report_workflow.test.mjs's own formSupabaseMock
// — plus the REAL isNetworkError/isAuthError from offline-queue.js,
// wired into a small in-memory fake queue standing in for the rest of
// that module (its own IndexedDB behaviour is fully covered by
// tests/frontend/offline_queue.test.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";
import { isNetworkError, isAuthError } from "../../tracker/js/offline-queue.js";

const FORM_HTML = new URL("../../tracker/weekly-report-form.html", import.meta.url).pathname;

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");
function extractConst(name) {
  const m = APP_JS.match(new RegExp(`(?:export )?const ${name} = [\\s\\S]*?;\\n`));
  assert.ok(m, `${name} not found in app.js`);
  return new Function(`${m[0].replace(/^export /, "")} return ${name};`)();
}
const WEEKLY_REPORT_STATUS_LABEL = extractConst("WEEKLY_REPORT_STATUS_LABEL");
const WEEKLY_REPORT_STATUS_BADGE = extractConst("WEEKLY_REPORT_STATUS_BADGE");
const CONTROL_LEVEL_BADGE = extractConst("CONTROL_LEVEL_BADGE");

const SAMPLE_PROJECT = { id: "p1", name: "Test Site", org_id: "org1" };

function samplePosition() {
  return {
    period: { weekStarting: "2026-09-07", weekEnding: "2026-09-11" },
    generatedAt: "2026-09-11T12:00:00Z",
    exceptions: { counts: {}, status: { level: "ok", label: "OK", reason: "" } },
    activity: { actionsCreated: [], actionsCompleted: [], snagsRaised: [], snagsClosed: [], snagsVerified: [], findingsResolved: [], inspectionsCompleted: [] },
    actionsSummary: { overdue: [], dueDuringPeriod: [], blocked: [], highCriticalOpen: [] },
    snagsSummary: { overdue: [], highPriorityOpen: [] },
    inspectionsSummary: { openFindings: [], criticalFindings: [], highSeverityFindings: [] },
    hsSummary: { auditLoggedThisMonth: true, highSeverityOpenCount: 0 },
  };
}

function existingReport(overrides = {}) {
  return {
    id: "r1", project_id: "p1", week_starting: "2026-09-07", week_ending: "2026-09-11",
    status: "draft", prepared_by: "Jane", programme_status: "on-track", weather: "",
    weather_days: [], progress_items: [], next_week_items: [], programme_comments: "", health_safety_notes: "",
    site_housekeeping: "", drawings_received: "", visitors: "", other_comments: "",
    commercial_items: [], labour_records: [], risk_items: [], statutory_milestones: [], photos: [],
    system_position: samplePosition(),
    ...overrides,
  };
}

// A PostgREST stand-in modelled on weekly_report_workflow.test.mjs's own
// formSupabaseMock, plus auth.getUser() and network/validation-error
// switches for the weekly_reports insert/update calls that
// submitWeeklyReport() makes.
function formSupabaseMock(opts = {}) {
  const { existingReport: report = null, onUpdate = () => {}, onInsert = () => {}, authFails = false, authNetworkFails = false, insertNetworkError = false, updateNetworkError = false, insertError = null, updateError = null } = opts;
  return {
    auth: {
      getUser: async () => {
        if (authFails) return { data: { user: null }, error: { message: "invalid JWT", status: 401 } };
        if (authNetworkFails) return { data: { user: null }, error: { name: "AuthRetryableFetchError", message: "fetch failed" } };
        return { data: { user: { id: "u1" } }, error: null };
      },
    },
    from(table) {
      const api = {
        select() { return api; },
        eq() { return api; },
        order() { return api; },
        limit() { return api; },
        single: async () => {
          if (table === "projects") return { data: SAMPLE_PROJECT, error: null };
          if (table === "weekly_reports" && report) return { data: report, error: null };
          return { data: null, error: null };
        },
        insert(payload) {
          if (table === "weekly_reports") onInsert(payload);
          return {
            select: () => ({
              single: async () => {
                if (table !== "weekly_reports") return { data: { id: "new-id" }, error: null };
                if (insertNetworkError) throw new TypeError("Failed to fetch");
                if (insertError) return { data: null, error: insertError };
                return { data: { id: "new-report-id", ...payload }, error: null };
              },
            }),
          };
        },
        update(payload) {
          if (table === "weekly_reports") onUpdate(payload);
          return {
            eq: async () => {
              if (table !== "weekly_reports") return { error: null };
              if (updateNetworkError) throw new TypeError("Failed to fetch");
              if (updateError) return { error: updateError };
              return { error: null };
            },
          };
        },
        then(resolve) { resolve({ data: [], error: null }); },
      };
      return api;
    },
  };
}

// A minimal in-memory stand-in for the rest of offline-queue.js's
// contract — see tests/frontend/offline_capture_snag.test.mjs and
// offline_capture_plot_photos.test.mjs for the identical pattern.
function makeFakeQueue() {
  let items = [];
  let seq = 0;
  async function listOfflineItems({ userId, kind, targetId } = {}) {
    return items
      .filter((i) => userId === undefined || i.userId === userId)
      .filter((i) => kind === undefined || i.kind === kind)
      .filter((i) => targetId === undefined || i.targetId === targetId)
      .slice()
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  }
  async function enqueueOfflineItem(record) {
    const item = { id: `off${++seq}`, status: "pending", lastError: null, blobs: [], payload: {}, createdAt: new Date().toISOString(), ...record };
    items.push(item);
    return item;
  }
  async function removeOfflineItem(id) { items = items.filter((i) => i.id !== id); }
  async function updateOfflineItem(id, patch) {
    const item = items.find((i) => i.id === id);
    if (item) Object.assign(item, patch);
    return item || null;
  }
  async function flushOfflineQueue({ userId, kind, targetId, replayItem }) {
    const matching = await listOfflineItems({ userId, kind, targetId });
    const result = { synced: 0, errored: 0, pending: 0, authRequired: false };
    for (let i = 0; i < matching.length; i++) {
      const item = matching[i];
      try {
        await replayItem(item);
        items = items.filter((x) => x.id !== item.id);
        result.synced++;
      } catch (err) {
        if (isAuthError(err)) { result.authRequired = true; result.pending += matching.length - i; return result; }
        if (isNetworkError(err)) { result.pending += matching.length - i; return result; }
        item.status = "error";
        item.lastError = (err && err.message) || String(err);
        result.errored++;
      }
    }
    return result;
  }
  return { isNetworkError, enqueueOfflineItem, listOfflineItems, removeOfflineItem, updateOfflineItem, flushOfflineQueue, _items: () => items };
}

class FakeFileReader {
  readAsDataURL(blob) {
    blob.arrayBuffer().then((buf) => {
      this.result = `data:${blob.type || "application/octet-stream"};base64,${Buffer.from(buf).toString("base64")}`;
      this.onload?.();
    }).catch((err) => { this.error = err; this.onerror?.(); });
  }
}

async function runForm(store = {}, queue, overrides = {}) {
  const { reportId = null, existingReport: report = null } = store;
  const nav = overrides.nav || { onLine: true };
  const supabase = formSupabaseMock({ existingReport: report, ...store });
  const result = await runPage(FORM_HTML, extractScript(FORM_HTML), {
    __url: `https://example.com/weekly-report-form.html?project=p1${reportId ? `&id=${reportId}` : ""}`,
    navigator: nav,
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: (name) => (name === "project" ? "p1" : reportId),
    escapeHtml: (s) => String(s ?? ""),
    showError: (el, err) => { el.textContent = (err && err.message) || String(err); el.style.display = "block"; },
    clearError: (el) => { el.textContent = ""; el.style.display = "none"; },
    showSavedToast: () => {},
    confirm: overrides.confirm || (() => true),
    alert: overrides.alert || (() => {}),
    mondayOf: () => "2026-09-07",
    uploadImage: overrides.uploadImage || (async () => { throw new Error("uploadImage should not be called in these tests"); }),
    uploadPhoto: overrides.uploadPhoto || (async (file, path) => {
      store.uploadPhotoCalls = (store.uploadPhotoCalls || 0) + 1;
      store.lastUploadPath = path;
      return store.uploadedUrl || "uploaded/report-photo.jpg";
    }),
    removeSitePhoto: overrides.removeSitePhoto || (async () => {}),
    compressImage: overrides.compressImage || (async (file) => file),
    getSitePhotoUrl: overrides.getSitePhotoUrl || (async (ref) => `https://signed.example/${ref}`),
    todayISO: () => "2026-09-10",
    mountItemListEditor: overrides.mountItemListEditor || ((container, items) => ({ getItems: () => items || [] })),
    mountTableEditor: overrides.mountTableEditor || ((container, rows) => ({ getRows: () => rows || [] })),
    formatGBP: () => null,
    toLocalISODate: (d) => (typeof d === "string" ? d : "2026-09-11"),
    WEATHER_CONDITIONS: [],
    fetchWeatherConditions: async () => new Map(),
    londonTodayISO: () => "2026-09-10",
    comparePlotNumbers: (a, b) => String(a).localeCompare(String(b)),
    normalisePlotToken: (s) => String(s).toLowerCase(),
    syncGateStatusFromMilestones: async () => {},
    EXTERNAL_WORKS_TAG: "External / Engineering Works",
    PHOTO_COMPLIANCE_STATUS: [],
    RESOURCE_ADEQUACY: [], RESOURCE_ADEQUACY_BADGE: {},
    RISK_IMPACT_LEVELS: [], RISK_IMPACT_BADGE: {},
    RISK_OWNER_SUGGESTIONS: [],
    STATUTORY_MILESTONE_TYPES: [], STATUTORY_OUTCOMES: [], STATUTORY_OUTCOME_BADGE: {},
    getWeeklyReportPosition: overrides.getWeeklyReportPosition || (async () => samplePosition()),
    reviseWeeklyReport: overrides.reviseWeeklyReport || (async () => ({ ...report, status: "draft" })),
    WEEKLY_REPORT_STATUS_LABEL, WEEKLY_REPORT_STATUS_BADGE, CONTROL_LEVEL_BADGE,
    FINDING_SEVERITY_LABEL: { critical: "Critical" },
    openPhotoAnnotator: overrides.openPhotoAnnotator || (async () => new globalThis.File([new Uint8Array([9])], "annotated.jpg", { type: "image/jpeg" })),
    File: globalThis.File,
    FileReader: FakeFileReader,
    ...queue,
  });
  result.nav = nav;
  return result;
}

function setOffline(nav, offline = true) { nav.onLine = !offline; }
async function setFiles(input, files) { Object.defineProperty(input, "files", { value: files, configurable: true }); fireEvent(input, "change"); }

// ─── Offline photo queue (2a) ──────────────────────────────────────

test("weekly-report-form.html: offline photo pick enqueues weekly_report_photo and previews via a data: URL, never a blob: URL or uploadImage", async () => {
  const store = {};
  const queue = makeFakeQueue();
  const uploadCalls = [];
  const { document, window, nav } = await runForm(store, queue, { uploadImage: async () => { uploadCalls.push("called"); return "nope"; } });
  await wait(30);
  setOffline(nav, true);

  const input = document.getElementById("photoInput");
  Object.defineProperty(input, "files", { value: [new globalThis.File(["bytes"], "photo.jpg", { type: "image/jpeg" })], writable: true, configurable: true });
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
  await wait(40);

  assert.deepEqual(uploadCalls, [], "must never call uploadImage while offline");
  const queued = await queue.listOfflineItems({ userId: "u1" });
  assert.equal(queued.length, 1);
  assert.equal(queued[0].kind, "weekly_report_photo");
  assert.equal(queued[0].targetId, "p1:new");
  assert.equal(queued[0].blobs[0].key, "photo");

  const img = document.querySelector("#reportOfflinePhotoList img");
  assert.ok(img, "a thumbnail is shown in the offline banner");
  assert.match(img.getAttribute("src"), /^data:image\/jpeg;base64,/);
  assert.doesNotMatch(img.getAttribute("src"), /^blob:/);
});

test("weekly-report-form.html: clicking Annotate on a queued offline photo passes a Blob (not a string) to openPhotoAnnotator", async () => {
  const store = {};
  const queue = makeFakeQueue();
  let sourcePassed;
  const { document, window, nav } = await runForm(store, queue, {
    openPhotoAnnotator: async (source) => { sourcePassed = source; return new globalThis.File([new Uint8Array([9])], "annotated.jpg", { type: "image/jpeg" }); },
  });
  await wait(30);
  setOffline(nav, true);

  const input = document.getElementById("photoInput");
  Object.defineProperty(input, "files", { value: [new globalThis.File(["bytes"], "photo.jpg", { type: "image/jpeg" })], writable: true, configurable: true });
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
  await wait(40);

  const annotateBtn = document.querySelector("[data-annotate-offline-photo]");
  assert.ok(annotateBtn);
  fireEvent(annotateBtn, "click");
  await wait(30);

  assert.ok(sourcePassed, "openPhotoAnnotator must have been called");
  assert.notEqual(typeof sourcePassed, "string", "must never pass a data: URL string — photo-annotator.js fetch()es a string source, which connect-src does not allow for data:");
  assert.ok(sourcePassed instanceof globalThis.Blob);
});

test("weekly-report-form.html: syncing queued photos uploads them via uploadPhoto, appends them to photos, and clears them from IndexedDB", async () => {
  const store = {};
  const queue = makeFakeQueue();
  await queue.enqueueOfflineItem({
    kind: "weekly_report_photo", userId: "u1", projectId: "p1", targetId: "p1:new",
    payload: { filename: "a.jpg", plot_area: "Plot 5", plot_id: null, category: "Roof", compliance_status: "", caption: "Looks good" },
    blobs: [{ key: "photo", blob: new globalThis.File(["bytes"], "a.jpg", { type: "image/jpeg" }), name: "a.jpg", type: "image/jpeg" }],
  });

  const { document } = await runForm(store, queue, { uploadedUrl: "p1/reports/synced.jpg" });
  await wait(50);

  assert.equal(store.uploadPhotoCalls, 1);
  assert.equal(store.lastUploadPath, "p1/reports");
  const remaining = await queue.listOfflineItems({ userId: "u1" });
  assert.equal(remaining.length, 0, "the queue must be emptied once synced");
  const gallery = document.getElementById("photoGallery").innerHTML;
  assert.match(gallery, /value="Plot 5"/);
  assert.match(gallery, /value="Roof"/);
  assert.match(gallery, /value="Looks good"/);
});

// ─── Safe local draft backup (2b) ──────────────────────────────────

test("weekly-report-form.html: submitting while offline saves a weekly_report_draft in IndexedDB without calling weekly_reports insert/update", async () => {
  const store = { reportId: "r1", existingReport: existingReport() };
  const queue = makeFakeQueue();
  const { document, nav } = await runForm(store, queue);
  await wait(30);
  setOffline(nav, true);

  document.getElementById("weekStarting").value = "2026-09-07";
  document.getElementById("weekEnding").value = "2026-09-11";
  fireEvent(document.getElementById("reportForm"), "submit");
  await wait(40);

  assert.equal(store.updateCalls || 0, 0);
  const drafts = await queue.listOfflineItems({ userId: "u1", kind: "weekly_report_draft" });
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].targetId, "p1:r1");
  assert.equal(drafts[0].payload.week_starting, "2026-09-07");
});

test("weekly-report-form.html: a network error while saving online also saves a weekly_report_draft (never left unsaved)", async () => {
  const store = { reportId: "r1", existingReport: existingReport(), updateNetworkError: true };
  const queue = makeFakeQueue();
  const { document } = await runForm(store, queue);
  await wait(30);

  fireEvent(document.getElementById("reportForm"), "submit");
  await wait(40);

  const drafts = await queue.listOfflineItems({ userId: "u1", kind: "weekly_report_draft" });
  assert.equal(drafts.length, 1, "a network drop mid-save must still leave a local backup, not nothing");
});

test("weekly-report-form.html: a real server/RLS/validation error on save shows errorBox and does NOT save an offline draft", async () => {
  const store = { reportId: "r1", existingReport: existingReport(), updateError: { message: "permission denied", code: "42501" } };
  const queue = makeFakeQueue();
  const { document } = await runForm(store, queue);
  await wait(30);

  fireEvent(document.getElementById("reportForm"), "submit");
  await wait(40);

  assert.match(document.getElementById("errorBox").textContent, /permission denied/);
  const drafts = await queue.listOfflineItems({ userId: "u1", kind: "weekly_report_draft" });
  assert.equal(drafts.length, 0, "a genuine server/RLS error must never be saved as an offline draft");
});

test("weekly-report-form.html: reloading with a saved weekly_report_draft shows Restore/Discard controls, and Restore populates the form fields", async () => {
  const store = { reportId: "r1", existingReport: existingReport() };
  const queue = makeFakeQueue();
  await queue.enqueueOfflineItem({
    kind: "weekly_report_draft", userId: "u1", projectId: "p1", targetId: "p1:r1",
    payload: { week_starting: "2026-09-14", week_ending: "2026-09-18", prepared_by: "Offline Jane", programme_status: "behind", weather: "Rain", weather_days: [], progress_items: [], next_week_items: [], programme_comments: "", health_safety_notes: "", site_housekeeping: "", drawings_received: "", visitors: "", other_comments: "Saved offline notes", commercial_items: [], labour_records: [], risk_items: [], statutory_milestones: [], photos: [], pendingEarlyWarningNotes: {} },
    blobs: [],
  });

  const { document } = await runForm(store, queue, { confirm: () => true });
  await wait(30);

  assert.equal(document.getElementById("reportOfflineDraftActions").style.display, "block");
  const restoreBtn = document.getElementById("reportOfflineRestoreDraftBtn");
  assert.ok(restoreBtn);
  fireEvent(restoreBtn, "click");
  await wait(30);

  assert.equal(document.getElementById("weekStarting").value, "2026-09-14");
  assert.equal(document.getElementById("preparedBy").value, "Offline Jane");
  assert.equal(document.getElementById("otherComments").value, "Saved offline notes");
});

test("weekly-report-form.html: a successful online save clears the stored offline draft", async () => {
  const store = { reportId: "r1", existingReport: existingReport() };
  const queue = makeFakeQueue();
  await queue.enqueueOfflineItem({
    kind: "weekly_report_draft", userId: "u1", projectId: "p1", targetId: "p1:r1",
    payload: { week_starting: "2026-09-07" }, blobs: [],
  });

  const { document } = await runForm(store, queue);
  await wait(30);
  document.getElementById("weekStarting").value = "2026-09-07";
  document.getElementById("weekEnding").value = "2026-09-11";
  fireEvent(document.getElementById("reportForm"), "submit");
  await wait(50);

  const drafts = await queue.listOfflineItems({ userId: "u1", kind: "weekly_report_draft" });
  assert.equal(drafts.length, 0, "a successful save must clear any stale local draft");
});

// ─── Locked reports: Stage 2 never applies ─────────────────────────

test("weekly-report-form.html: a locked (approved) report never queues an offline draft when submitted offline", async () => {
  const store = { reportId: "r1", existingReport: existingReport({ status: "approved" }) };
  const queue = makeFakeQueue();
  const { document, nav } = await runForm(store, queue);
  await wait(30);
  setOffline(nav, true);

  fireEvent(document.getElementById("reportForm"), "submit");
  await wait(40);

  const drafts = await queue.listOfflineItems({ userId: "u1", kind: "weekly_report_draft" });
  assert.equal(drafts.length, 0, "Stage 2 is for editable reports only");
});

test("weekly-report-form.html: a locked (approved) report never queues an offline photo", async () => {
  const store = { reportId: "r1", existingReport: existingReport({ status: "approved" }) };
  const queue = makeFakeQueue();
  const { document, window, nav } = await runForm(store, queue, { uploadImage: async () => { throw new TypeError("Failed to fetch"); } });
  await wait(30);
  setOffline(nav, true);

  const input = document.getElementById("photoInput");
  Object.defineProperty(input, "files", { value: [new globalThis.File(["bytes"], "photo.jpg", { type: "image/jpeg" })], writable: true, configurable: true });
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
  await wait(40);

  const queued = await queue.listOfflineItems({ userId: "u1", kind: "weekly_report_photo" });
  assert.equal(queued.length, 0, "Stage 2 is for editable reports only");
});
