// In-app Photo Annotation PR 1 — the opt-in "Annotate" button wired into
// snag-list-edit.html: one on the primary pending snag photo (swaps
// photoUrl + the in-memory File used by Save to Device), and one per
// saved snag_photos row (uploads a new object + inserts a new row,
// deleting the old row only after the insert succeeds — snag_photos has
// no UPDATE RLS policy, so an annotation can never be an in-place edit).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, fireEvent, wait, loadFillSitePhotoImages } from "../lib/jsdom-harness.mjs";

const HTML = new URL("../../tracker/snag-list-edit.html", import.meta.url).pathname;

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");
function extractConst(name) {
  const m = APP_JS.match(new RegExp(`(?:export )?const ${name} = [\\s\\S]*?;\\n`));
  assert.ok(m, `${name} not found in app.js`);
  return new Function(`${m[0].replace(/^export /, "")} return ${name};`)();
}
const SNAG_PRIORITIES = extractConst("SNAG_PRIORITIES");
const SNAG_PRIORITY_LABEL = extractConst("SNAG_PRIORITY_LABEL");
const SNAG_PRIORITY_BADGE = extractConst("SNAG_PRIORITY_BADGE");
const SNAG_STATUS_LABEL = extractConst("SNAG_STATUS_LABEL");
const SNAG_STATUS_BADGE = extractConst("SNAG_STATUS_BADGE");
const SNAG_ROOMS = extractConst("SNAG_ROOMS");
const SNAG_TRADES = extractConst("SNAG_TRADES");

const fillSitePhotoImages = loadFillSitePhotoImages(async (refs) => new Map(refs.map((r) => [r, `https://signed.example.com/${r}`])));

const PROJECT_ID = "5fca74f2-976a-47f1-9cd3-f68e655d5e41";
const PRIMARY_PATH = `${PROJECT_ID}/snags/78b4346f-11c5-45ce-81af-400000000001.jpg`;
const EXTRA_PATH = `${PROJECT_ID}/snags/78b4346f-11c5-45ce-81af-400000000002.jpg`;
const ANNOTATED_PATH = `${PROJECT_ID}/snags/78b4346f-11c5-45ce-81af-400000000099.jpg`;

function setInputFile(input, file) {
  Object.defineProperty(input, "files", { value: [file], configurable: true });
}

function makeStore() {
  return {
    snagList: { id: "list1", project_id: PROJECT_ID, plot_id: "plotA", title: "Snag List", projects: { id: PROJECT_ID, name: "Test Site" }, plots: { id: "plotA", plot_number: "5" } },
    snags: [],
    deletedPhotoIds: [],
    addedPhotos: [],
    removedStoragePaths: [],
  };
}

function makeSupabase(store) {
  return {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    rpc: async (name) => {
      if (name === "get_project_members") return { data: [], error: null };
      if (name === "get_my_role") return { data: "owner", error: null };
      return { data: null, error: null };
    },
    storage: {
      from() {
        return {
          upload: async () => ({ error: null }),
          remove: async (paths) => { store.removedStoragePaths.push(...paths); return { error: null }; },
        };
      },
    },
    from(table) {
      const api = {
        select() { return api; },
        eq() { return api; },
        neq() { return api; },
        order() { return api; },
        in() { return api; },
        single: async () => (table === "snag_lists" ? { data: store.snagList, error: null } : { data: null, error: null }),
        then(resolve) {
          if (table === "snag_items") return resolve({ data: store.snags, error: null });
          resolve({ data: [], error: null });
        },
        insert: async (payload) => {
          store.snags.push({ id: `s${store.snags.length + 1}`, item_no: store.snags.length + 1, ...payload });
          return { error: null };
        },
        update: async () => ({ error: null }),
        delete() { return api; },
      };
      return api;
    },
  };
}

async function run(store, overrides = {}) {
  const uploadCalls = [];
  const result = await runPage(HTML, extractScript(HTML), {
    __url: "https://example.com/snag-list-edit.html?id=list1",
    supabase: makeSupabase(store),
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "list1",
    escapeHtml: (s) => String(s ?? ""),
    formatDate: (d) => d || "",
    showError: (el, err) => { el.textContent = err?.message || String(err); },
    clearError: (el) => { el.textContent = ""; },
    alert: overrides.alert || (() => {}),
    fillSitePhotoImages,
    uploadImage: overrides.uploadImage || (async (file, path) => { uploadCalls.push({ file, path }); return ANNOTATED_PATH; }),
    getSitePhotoUrl: overrides.getSitePhotoUrl || (async (ref) => `https://signed.example.com/${ref}`),
    openPhotoAnnotator: overrides.openPhotoAnnotator || (async () => new File([new Uint8Array([9])], "annotated.jpg", { type: "image/jpeg" })),
    todayISO: () => "2026-01-01",
    comparePlotNumbers: (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }),
    SNAG_PRIORITIES, SNAG_PRIORITY_LABEL, SNAG_PRIORITY_BADGE, SNAG_STATUS_LABEL, SNAG_STATUS_BADGE, SNAG_ROOMS, SNAG_TRADES,
    categoriseSnag: () => ({ overdue: false, dueToday: false, dueSoon: false, highPriority: false }),
    assignSnag: async () => {}, verifySnag: async () => {}, unverifySnag: async () => {},
    completeSnagWithPhoto: async () => {}, closeSnagWithEvidence: async () => {},
    submitSnagForReview: async () => {}, approveSnagReview: async () => {}, rejectSnagReview: async () => {},
    getSnagPhotos: overrides.getSnagPhotos || (async () => []),
    addSnagPhoto: overrides.addSnagPhoto || (async (snagId, url, kind) => {
      const photo = { id: `extra-${store.addedPhotos.length + 1}`, snag_id: snagId, kind, photo_url: url };
      store.addedPhotos.push(photo);
      return photo;
    }),
    deleteSnagPhoto: overrides.deleteSnagPhoto || (async (photoId) => { store.deletedPhotoIds.push(photoId); }),
    getSnagCompletionPhotoCounts: async () => ({}),
    createActionFromSnag: async () => ({}),
    ACTION_STATUS_LABEL: {}, ACTION_STATUS_BADGE: {},
    saveFileToDevice: overrides.saveFileToDevice || (async () => ({ method: "share", status: "saved" })),
    confirm: overrides.confirm || (() => true),
    deviceSavePhotoFilename: () => "site-photo-test.jpg",
    deviceSaveStatusLabel: (s) => (s ? `STATUS:${s}` : ""),
  });
  return { ...result, uploadCalls };
}

// ─── Primary (pending) photo ─────────────────────────────────────────

test("snag-list-edit.html: an Annotate button appears on the primary photo once one is uploaded", async () => {
  const store = makeStore();
  const { document } = await run(store);
  await wait(30);
  fireEvent(document.getElementById("newSnagBtn"), "click");
  setInputFile(document.getElementById("photoInput"), { name: "IMG_1.jpg", type: "image/jpeg", size: 1 });
  fireEvent(document.getElementById("photoInput"), "change");
  await wait(30);
  assert.ok(document.getElementById("annotatePrimaryPhotoBtn"));
});

test("snag-list-edit.html: annotating the primary photo swaps photoUrl and updates the Save to Device File", async () => {
  const store = makeStore();
  const signedUrls = [];
  const saveCalls = [];
  const { document } = await run(store, {
    getSitePhotoUrl: async (ref) => { signedUrls.push(ref); return `https://signed.example.com/${ref}`; },
    openPhotoAnnotator: async (source, opts) => {
      assert.equal(opts.title, "Annotate photo");
      return new File([new Uint8Array([9])], "annotated.jpg", { type: "image/jpeg" });
    },
    saveFileToDevice: async (file, filename) => { saveCalls.push({ file, filename }); return { method: "share", status: "saved" }; },
  });
  await wait(30);
  fireEvent(document.getElementById("newSnagBtn"), "click");
  setInputFile(document.getElementById("photoInput"), { name: "IMG_1.jpg", type: "image/jpeg", size: 1 });
  fireEvent(document.getElementById("photoInput"), "change");
  await wait(30);

  fireEvent(document.getElementById("annotatePrimaryPhotoBtn"), "click");
  await wait(30);

  const grid = document.getElementById("photoGrid").innerHTML;
  assert.match(grid, new RegExp(ANNOTATED_PATH.replace(/[/.]/g, "\\$&")));

  const saveBtn = document.getElementById("savePhotoDeviceBtn");
  assert.ok(saveBtn, "Save to Device must still be offered after annotating");
  fireEvent(saveBtn, "click");
  await wait(30);
  assert.equal(saveCalls.length, 1);
  assert.equal(saveCalls[0].file.name, "annotated.jpg");
});

test("snag-list-edit.html: cancelling the annotator on the primary photo leaves photoUrl untouched", async () => {
  const store = makeStore();
  const { document, uploadCalls } = await run(store, { openPhotoAnnotator: async () => null });
  await wait(30);
  fireEvent(document.getElementById("newSnagBtn"), "click");
  setInputFile(document.getElementById("photoInput"), { name: "IMG_1.jpg", type: "image/jpeg", size: 1 });
  fireEvent(document.getElementById("photoInput"), "change");
  await wait(30);
  const callsAfterInitialUpload = uploadCalls.length;

  fireEvent(document.getElementById("annotatePrimaryPhotoBtn"), "click");
  await wait(30);
  assert.equal(uploadCalls.length, callsAfterInitialUpload, "cancelling the annotator must not trigger a re-upload");
});

// ─── Saved snag_photos rows ───────────────────────────────────────────

test("snag-list-edit.html: an Annotate button appears on each saved snag_photos thumbnail", async () => {
  const store = makeStore();
  store.snags.push({ id: "s1", item_no: 1, location: "Bathroom", description: "Leak", priority: "high", photo_url: null, plot_id: null });
  const { document, window } = await run(store, {
    getSnagPhotos: async () => [{ id: "p1", snag_id: "s1", kind: "problem", photo_url: EXTRA_PATH, created_at: "2026-01-01T00:00:00Z" }],
  });
  await wait(30);
  window.editSnag("s1");
  await wait(20);
  assert.equal(document.querySelectorAll('[onclick^="annotateExtraPhoto"]').length, 1);
});

test("snag-list-edit.html: annotating a saved snag_photos row uploads + inserts a new row, then deletes the old one, preserving kind", async () => {
  const store = makeStore();
  store.snags.push({ id: "s1", item_no: 1, location: "Bathroom", description: "Leak", priority: "high", photo_url: null, plot_id: null });
  const addCalls = [];
  const { document, window } = await run(store, {
    getSnagPhotos: async () => [{ id: "p1", snag_id: "s1", kind: "completion", photo_url: EXTRA_PATH, created_at: "2026-01-01T00:00:00Z" }],
    addSnagPhoto: async (snagId, url, kind) => { addCalls.push({ snagId, url, kind }); const photo = { id: "new1", snag_id: snagId, kind, photo_url: url }; store.addedPhotos.push(photo); return photo; },
  });
  await wait(30);
  window.editSnag("s1");
  await wait(20);

  window.annotateExtraPhoto("p1", "completion");
  await wait(30);

  assert.equal(addCalls.length, 1);
  assert.equal(addCalls[0].snagId, "s1");
  assert.equal(addCalls[0].kind, "completion");
  assert.equal(addCalls[0].url, ANNOTATED_PATH);
  assert.deepEqual(store.deletedPhotoIds, ["p1"]);

  const grid = document.getElementById("completionEvidenceGrid").innerHTML;
  assert.match(grid, new RegExp(ANNOTATED_PATH.replace(/[/.]/g, "\\$&")));
  assert.doesNotMatch(grid, new RegExp(EXTRA_PATH.replace(/[/.]/g, "\\$&")));
});

test("snag-list-edit.html: if the new snag_photos insert fails, the OLD row is kept (never deleted)", async () => {
  const store = makeStore();
  store.snags.push({ id: "s1", item_no: 1, location: "Bathroom", description: "Leak", priority: "high", photo_url: null, plot_id: null });
  const { document, window } = await run(store, {
    getSnagPhotos: async () => [{ id: "p1", snag_id: "s1", kind: "problem", photo_url: EXTRA_PATH, created_at: "2026-01-01T00:00:00Z" }],
    addSnagPhoto: async () => { throw new Error("insert failed"); },
  });
  await wait(30);
  window.editSnag("s1");
  await wait(20);

  window.annotateExtraPhoto("p1", "problem");
  await wait(30);

  assert.deepEqual(store.deletedPhotoIds, [], "the old row must never be deleted when the new insert fails");
  const grid = document.getElementById("problemPhotoGrid").innerHTML;
  assert.match(grid, new RegExp(EXTRA_PATH.replace(/[/.]/g, "\\$&")), "the old photo must still be shown");
});

test("snag-list-edit.html: if the upload itself fails, neither addSnagPhoto nor deleteSnagPhoto is called", async () => {
  const store = makeStore();
  store.snags.push({ id: "s1", item_no: 1, location: "Bathroom", description: "Leak", priority: "high", photo_url: null, plot_id: null });
  const addCalls = [];
  const { window } = await run(store, {
    getSnagPhotos: async () => [{ id: "p1", snag_id: "s1", kind: "problem", photo_url: EXTRA_PATH, created_at: "2026-01-01T00:00:00Z" }],
    uploadImage: async () => { throw new Error("network down"); },
    addSnagPhoto: async (snagId, url, kind) => { addCalls.push({ snagId, url, kind }); return {}; },
  });
  await wait(30);
  window.editSnag("s1");
  await wait(20);

  window.annotateExtraPhoto("p1", "problem");
  await wait(30);

  assert.equal(addCalls.length, 0);
  assert.deepEqual(store.deletedPhotoIds, []);
});

test("snag-list-edit.html: if the upload succeeds but addSnagPhoto fails, the newly-uploaded storage object is removed", async () => {
  const store = makeStore();
  store.snags.push({ id: "s1", item_no: 1, location: "Bathroom", description: "Leak", priority: "high", photo_url: null, plot_id: null });
  const { window } = await run(store, {
    getSnagPhotos: async () => [{ id: "p1", snag_id: "s1", kind: "problem", photo_url: EXTRA_PATH, created_at: "2026-01-01T00:00:00Z" }],
    uploadImage: async (file, path) => ANNOTATED_PATH,
    addSnagPhoto: async () => { throw new Error("insert failed"); },
  });
  await wait(30);
  window.editSnag("s1");
  await wait(20);

  window.annotateExtraPhoto("p1", "problem");
  await wait(30);

  assert.deepEqual(store.removedStoragePaths, [ANNOTATED_PATH], "the orphaned upload must be cleaned up when addSnagPhoto fails");
  assert.deepEqual(store.deletedPhotoIds, [], "the old row must never be deleted when the new insert failed");
});

test("snag-list-edit.html: if addSnagPhoto SUCCEEDS but deleteSnagPhoto FAILS, the new upload is kept (never removed) and the new photo still renders", async () => {
  const store = makeStore();
  store.snags.push({ id: "s1", item_no: 1, location: "Bathroom", description: "Leak", priority: "high", photo_url: null, plot_id: null });
  const { document, window } = await run(store, {
    getSnagPhotos: async () => [{ id: "p1", snag_id: "s1", kind: "completion", photo_url: EXTRA_PATH, created_at: "2026-01-01T00:00:00Z" }],
    addSnagPhoto: async (snagId, url, kind) => { const photo = { id: "new1", snag_id: snagId, kind, photo_url: url }; store.addedPhotos.push(photo); return photo; },
    deleteSnagPhoto: async (photoId) => { throw new Error("delete failed"); },
  });
  await wait(30);
  window.editSnag("s1");
  await wait(20);

  window.annotateExtraPhoto("p1", "completion");
  await wait(30);

  assert.deepEqual(store.removedStoragePaths, [], "the new upload must never be removed once addSnagPhoto succeeded");
  const grid = document.getElementById("completionEvidenceGrid").innerHTML;
  assert.match(grid, new RegExp(ANNOTATED_PATH.replace(/[/.]/g, "\\$&")), "the new photo must still be shown even though the old row's delete failed");
});
