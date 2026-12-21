// In-app Photo Annotation PR 2 — the opt-in "Annotate" button wired into
// inspection-detail.html's finding photos. Annotating always ADDS a new
// inspection_finding_photos row via the existing addFindingPhoto() (same
// "delete and re-add" convention as every other photo here — there's no
// UPDATE path) and only removes the old row once the new one is safely
// in, preserving the old row's description/plot_id. addFindingPhoto()
// itself cleans up its own upload if the insert fails (tested separately
// in app.js's own unit test, if any — here we just confirm the page
// never deletes the old row/photo on that failure).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, fireEvent, wait, loadFillSitePhotoImages } from "../lib/jsdom-harness.mjs";

const HTML = new URL("../../tracker/inspection-detail.html", import.meta.url).pathname;

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");
function extractConst(name) {
  const m = APP_JS.match(new RegExp(`(?:export )?const ${name} = [\\s\\S]*?;\\n`));
  assert.ok(m, `${name} not found in app.js`);
  return new Function(`${m[0].replace(/^export /, "")} return ${name};`)();
}
const INSPECTION_TYPES = extractConst("INSPECTION_TYPES");
const INSPECTION_TYPE_LABEL = extractConst("INSPECTION_TYPE_LABEL");
const INSPECTION_STATUSES = extractConst("INSPECTION_STATUSES");
const INSPECTION_STATUS_LABEL = extractConst("INSPECTION_STATUS_LABEL");
const INSPECTION_STATUS_BADGE = extractConst("INSPECTION_STATUS_BADGE");
const INSPECTION_OVERALL_RESULTS = extractConst("INSPECTION_OVERALL_RESULTS");
const INSPECTION_OVERALL_RESULT_LABEL = extractConst("INSPECTION_OVERALL_RESULT_LABEL");
const INSPECTION_OVERALL_RESULT_BADGE = extractConst("INSPECTION_OVERALL_RESULT_BADGE");
const WEATHER_CONDITIONS = extractConst("WEATHER_CONDITIONS");
const RESOURCE_ADEQUACY = extractConst("RESOURCE_ADEQUACY");
const RESOURCE_ADEQUACY_BADGE = extractConst("RESOURCE_ADEQUACY_BADGE");
const PLANT_RECORD_COLUMNS = extractConst("PLANT_RECORD_COLUMNS");
const FINDING_SEVERITIES = extractConst("FINDING_SEVERITIES");
const FINDING_SEVERITY_LABEL = extractConst("FINDING_SEVERITY_LABEL");
const FINDING_SEVERITY_BADGE = extractConst("FINDING_SEVERITY_BADGE");
const FINDING_STATUSES = extractConst("FINDING_STATUSES");
const FINDING_STATUS_LABEL = extractConst("FINDING_STATUS_LABEL");
const FINDING_STATUS_BADGE = extractConst("FINDING_STATUS_BADGE");
const ACTION_PRIORITIES = extractConst("ACTION_PRIORITIES");
const ACTION_PRIORITY_LABEL = extractConst("ACTION_PRIORITY_LABEL");
const ACTION_STATUS_LABEL = extractConst("ACTION_STATUS_LABEL");
const ACTION_STATUS_BADGE = extractConst("ACTION_STATUS_BADGE");
const SNAG_PRIORITIES = extractConst("SNAG_PRIORITIES");
const SNAG_PRIORITY_LABEL = extractConst("SNAG_PRIORITY_LABEL");
const SNAG_STATUS_LABEL = extractConst("SNAG_STATUS_LABEL");
const SNAG_STATUS_BADGE = extractConst("SNAG_STATUS_BADGE");

const PROJECT_ID = "5fca74f2-976a-47f1-9cd3-f68e655d5e41";
const OLD_PHOTO_URL = `${PROJECT_ID}/inspections/78b4346f-11c5-45ce-81af-400000000001.jpg`;
const ANNOTATED_PATH = `${PROJECT_ID}/inspections/78b4346f-11c5-45ce-81af-400000000099.jpg`;

const fillSitePhotoImages = loadFillSitePhotoImages(async (refs) => new Map(refs.map((r) => [r, `https://signed.example.com/${r}`])));

function isOutstanding(f) { return !["resolved", "accepted", "cancelled"].includes(f.status); }

function makeStore() {
  const inspection = { id: "insp1", project_id: PROJECT_ID, title: "Roofing walk-round", inspection_type: "quality", status: "draft", inspection_date: "2026-09-01", conducted_by: "Jane", description: null, projects: { name: "Test Site" } };
  const findings = [{ id: "f1", inspection_id: "insp1", project_id: PROJECT_ID, title: "Loose handrail", description: null, severity: "high", status: "open", action_id: null, plot_id: null }];
  const photos = [{ id: "photo1", finding_id: "f1", project_id: PROJECT_ID, photo_url: OLD_PHOTO_URL, description: "Close-up of the crack", plot_id: "plotA" }];
  return { inspection, findings, photos, deletedPhotoIds: [], addedPhotoCalls: [], removedStoragePaths: [] };
}

async function run(store, overrides = {}) {
  const supabase = {
    rpc: async () => ({ data: [], error: null }),
    from() {
      const api = { select() { return api; }, eq() { return api; }, in() { return api; }, single: async () => ({ data: null, error: null }), then(resolve) { resolve({ data: [], error: null }); } };
      return api;
    },
  };
  return runPage(HTML, extractScript(HTML), {
    __url: "https://example.com/inspection-detail.html?id=insp1",
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "insp1",
    escapeHtml: (s) => String(s ?? ""),
    formatDate: (d) => d || "",
    showError: (el, err) => { el.textContent = err?.message || String(err); },
    clearError: (el) => { el.textContent = ""; },
    fillSitePhotoImages,
    getInspection: async () => ({ ...store.inspection }),
    updateInspection: async () => {},
    deleteInspection: async () => {},
    getFindings: async () => store.findings.map((f) => ({ ...f })),
    createFinding: async () => {},
    updateFinding: async () => {},
    resolveFinding: async () => {},
    deleteFinding: async () => {},
    createActionFromFinding: async () => {},
    getFindingPhotos: async (findingId) => store.photos.filter((p) => p.finding_id === findingId).map((p) => ({ ...p })),
    addFindingPhoto: overrides.addFindingPhoto || (async (findingId, projectId, file, opts) => {
      store.addedPhotoCalls.push({ findingId, projectId, file, opts });
      const photo = { id: "newPhoto1", finding_id: findingId, project_id: projectId, photo_url: ANNOTATED_PATH, description: opts?.description ?? null, plot_id: opts?.plotId ?? null };
      store.photos.push(photo);
      return photo;
    }),
    deleteFindingPhoto: overrides.deleteFindingPhoto || (async (photoId) => { store.deletedPhotoIds.push(photoId); }),
    getSitePhotoUrl: overrides.getSitePhotoUrl || (async (ref) => `https://signed.example.com/${ref}`),
    removeSitePhoto: overrides.removeSitePhoto || (async (path) => { store.removedStoragePaths.push(path); }),
    openPhotoAnnotator: overrides.openPhotoAnnotator || (async () => new File([new Uint8Array([9])], "annotated.jpg", { type: "image/jpeg" })),
    createSnagFromFinding: async () => {},
    INSPECTION_TYPES, INSPECTION_TYPE_LABEL, INSPECTION_STATUSES, INSPECTION_STATUS_LABEL, INSPECTION_STATUS_BADGE,
    FINDING_SEVERITIES, FINDING_SEVERITY_LABEL, FINDING_SEVERITY_BADGE, FINDING_STATUSES, FINDING_STATUS_LABEL, FINDING_STATUS_BADGE, isFindingOutstanding: isOutstanding,
    ACTION_PRIORITIES, ACTION_PRIORITY_LABEL, ACTION_STATUS_LABEL, ACTION_STATUS_BADGE,
    SNAG_PRIORITIES, SNAG_PRIORITY_LABEL, SNAG_STATUS_LABEL, SNAG_STATUS_BADGE,
    comparePlotNumbers: (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }),
    alert: () => {}, confirm: overrides.confirm || (() => true),
    saveFileToDevice: overrides.saveFileToDevice || (async () => ({ method: "share", status: "saved" })),
    deviceSavePhotoFilename: () => "site-photo-test.jpg",
    deviceSaveStatusLabel: (s) => (s ? `STATUS:${s}` : ""),
    INSPECTION_OVERALL_RESULTS, INSPECTION_OVERALL_RESULT_LABEL, INSPECTION_OVERALL_RESULT_BADGE,
    WEATHER_CONDITIONS, RESOURCE_ADEQUACY, RESOURCE_ADEQUACY_BADGE, PLANT_RECORD_COLUMNS,
    mountTableEditor: () => ({ getRows: () => [] }),
    fetchWeatherConditions: async () => new Map(),
  });
}

test("inspection-detail.html: an Annotate button appears on each finding photo", async () => {
  const store = makeStore();
  const { document } = await run(store);
  await wait(30);
  assert.equal(document.querySelectorAll('[onclick^="annotateFindingPhoto"]').length, 1);
});

test("inspection-detail.html: cancelling the annotator leaves the photo untouched — no upload, no insert, no delete", async () => {
  const store = makeStore();
  const { window } = await run(store, { openPhotoAnnotator: async () => null });
  await wait(30);

  await window.annotateFindingPhoto("f1", "photo1");
  await wait(30);

  assert.equal(store.addedPhotoCalls.length, 0);
  assert.deepEqual(store.deletedPhotoIds, []);
  assert.deepEqual(store.removedStoragePaths, []);
});

test("inspection-detail.html: annotating a finding photo inserts a new row (preserving description + plot_id), deletes the old row, removes its storage object, and updates photoDeviceState", async () => {
  const store = makeStore();
  const saveCalls = [];
  const { document, window } = await run(store, {
    saveFileToDevice: async (file, filename) => { saveCalls.push({ file, filename }); return { method: "share", status: "saved" }; },
  });
  await wait(30);

  await window.annotateFindingPhoto("f1", "photo1");
  await wait(30);

  assert.equal(store.addedPhotoCalls.length, 1);
  assert.equal(store.addedPhotoCalls[0].findingId, "f1");
  assert.equal(store.addedPhotoCalls[0].projectId, PROJECT_ID);
  assert.equal(store.addedPhotoCalls[0].opts.description, "Close-up of the crack");
  assert.equal(store.addedPhotoCalls[0].opts.plotId, "plotA");
  assert.deepEqual(store.deletedPhotoIds, ["photo1"]);
  assert.deepEqual(store.removedStoragePaths, [OLD_PHOTO_URL]);

  const html = document.getElementById("findingsWrap").innerHTML;
  assert.match(html, new RegExp(ANNOTATED_PATH.replace(/[/.]/g, "\\$&")));
  assert.doesNotMatch(html, new RegExp(OLD_PHOTO_URL.replace(/[/.]/g, "\\$&")));

  // photoDeviceState must have been updated to the new annotated File.
  await window.saveFindingPhotoToDevice("f1", "newPhoto1");
  await wait(30);
  assert.equal(saveCalls.length, 1);
  assert.equal(saveCalls[0].file.name, "annotated.jpg");
});

test("inspection-detail.html: if addFindingPhoto fails, the old photo is kept and nothing is deleted", async () => {
  const store = makeStore();
  const { document, window } = await run(store, {
    addFindingPhoto: async () => { throw new Error("insert failed"); },
  });
  await wait(30);

  await window.annotateFindingPhoto("f1", "photo1");
  await wait(30);

  assert.deepEqual(store.deletedPhotoIds, [], "the old row must never be deleted when the new insert fails");
  const html = document.getElementById("findingsWrap").innerHTML;
  assert.match(html, new RegExp(OLD_PHOTO_URL.replace(/[/.]/g, "\\$&")), "the old photo must still be shown");
});

test("inspection-detail.html: if the old photo's delete fails, the NEW photo is kept (appended, never removed) and its storage object is never cleaned up", async () => {
  const store = makeStore();
  const { document, window } = await run(store, {
    deleteFindingPhoto: async () => { throw new Error("delete failed"); },
  });
  await wait(30);

  await window.annotateFindingPhoto("f1", "photo1");
  await wait(30);

  assert.deepEqual(store.removedStoragePaths, [], "the old storage object must never be removed when its row's delete failed");
  const html = document.getElementById("findingsWrap").innerHTML;
  assert.match(html, new RegExp(ANNOTATED_PATH.replace(/[/.]/g, "\\$&")), "the new photo must still render even though the old row's delete failed");
  assert.match(html, new RegExp(OLD_PHOTO_URL.replace(/[/.]/g, "\\$&")), "the old photo must still render too, since its row was never actually removed");
});
