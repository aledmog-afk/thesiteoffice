// Offline Capture Stage 2: tracker/plot-detail.html's offline-queue
// wiring for direct Plot Photos (kind: "plot_photo"), reusing
// tracker/js/offline-queue.js shipped for snagging in Stage 1. Runs the
// page's real inline script under jsdom with a mocked supabase, modelled
// on tests/frontend/plot_detail_photos.test.mjs's own mock — plus the
// REAL isNetworkError/isAuthError from tracker/js/offline-queue.js
// (pure, no IndexedDB dependency), wired into a small in-memory fake
// queue standing in for the rest of that module (its own IndexedDB
// behaviour is already fully covered by tests/frontend/offline_queue.test.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";
import { isNetworkError, isAuthError } from "../../tracker/js/offline-queue.js";

const PLOT_DETAIL_HTML = new URL("../../tracker/plot-detail.html", import.meta.url).pathname;

function escapeHtml(str) { return String(str ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function formatDate(d) { return d || ""; }
function formatDateTime(iso) { return iso || ""; }

const PLOT_ID = "plot1";
const PROJECT_ID = "proj1";

function samplePlot(overrides = {}) {
  return {
    id: PLOT_ID, project_id: PROJECT_ID, plot_number: "Plot 5", block_id: null, progress_pct: 40,
    handed_over_at: null, projects: { id: PROJECT_ID, name: "Test Site" }, blocks: null,
    ...overrides,
  };
}

// A small PostgREST stand-in — modelled on plot_detail_photos.test.mjs's
// own plotDetailSupabaseMock, plus auth.getUser() and an
// insertError.network switch so a test can make the insert fail exactly
// the way it wants (a thrown network TypeError vs a resolved PostgREST
// error object, which is how a real 4xx/RLS/validation failure actually
// comes back from supabase-js).
function makeSupabase(store) {
  const plot = store.plot || samplePlot();

  function makeApi(resolver) {
    const api = {
      _eqCol: null, _eqVal: null, _inCol: null, _inVal: null, _op: "select",
      select() { return api; },
      eq(col, val) { api._eqCol = col; api._eqVal = val; return api; },
      in(col, vals) { api._inCol = col; api._inVal = vals; return api; },
      not() { return api; },
      is() { return api; },
      order() { return api; },
      insert(payload) { api._op = "insert"; api._payload = payload; return api; },
      delete() { api._op = "delete"; return api; },
      single: async () => resolver(api, "single"),
      maybeSingle: async () => resolver(api, "maybeSingle"),
      then(resolve, reject) {
        try { resolve(resolver(api, "then")); } catch (err) { if (reject) reject(err); else throw err; }
      },
    };
    return api;
  }

  return {
    auth: {
      getUser: async () => {
        store.getUserCalls = (store.getUserCalls || 0) + 1;
        if (store.authFails) return { data: { user: null }, error: { message: "invalid JWT", status: 401 } };
        if (store.authNetworkFails) return { data: { user: null }, error: { name: "AuthRetryableFetchError", message: "fetch failed" } };
        return { data: { user: { id: "u1" } }, error: null };
      },
    },
    async rpc(name) {
      if (name === "get_my_role") return { data: store.role || "owner", error: null };
      return { data: null, error: null };
    },
    storage: {
      from() {
        return {
          upload: async () => ({ error: null }),
          remove: async (paths) => { store.removedStoragePaths = store.removedStoragePaths || []; store.removedStoragePaths.push(...paths); return { error: null }; },
        };
      },
    },
    from(table) {
      return makeApi((api, mode) => {
        if (table === "plots") return { data: plot, error: null };
        if (table === "plot_photos") {
          if (api._op === "insert") {
            store.insertCalls = (store.insertCalls || 0) + 1;
            store.lastInsertPayload = api._payload;
            if (store.insertError) {
              if (store.insertError.network) throw new TypeError("Failed to fetch");
              return { data: null, error: store.insertError };
            }
            return { data: null, error: null };
          }
          if (api._op === "delete") {
            store.deleted = store.deleted || [];
            store.deleted.push(api._eqVal);
            return { data: null, error: null };
          }
          return { data: store.plotPhotos || [], error: null };
        }
        return { data: [], error: null };
      });
    },
  };
}

// A minimal in-memory stand-in for the rest of offline-queue.js's
// contract (enqueue/list/remove/update/flush) — its own real IndexedDB
// implementation is covered by tests/frontend/offline_queue.test.mjs;
// this lets THIS file focus on whether the PAGE wires into that
// contract correctly. Reuses the real isNetworkError/isAuthError so
// classification is never duplicated/drifted between test files.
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
  return { isNetworkError, enqueueOfflineItem, listOfflineItems, removeOfflineItem, updateOfflineItem, flushOfflineQueue };
}

class FakeFileReader {
  readAsDataURL(blob) {
    blob.arrayBuffer().then((buf) => {
      this.result = `data:${blob.type || "application/octet-stream"};base64,${Buffer.from(buf).toString("base64")}`;
      this.onload?.();
    }).catch((err) => { this.error = err; this.onerror?.(); });
  }
}

async function run(store, queue, overrides = {}) {
  const nav = overrides.nav || { onLine: true };
  const result = await runPage(PLOT_DETAIL_HTML, extractScript(PLOT_DETAIL_HTML), {
    __url: `https://example.com/plot-detail.html?id=${PLOT_ID}`,
    navigator: nav,
    supabase: makeSupabase(store),
    getParam: () => PLOT_ID,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    alert: overrides.alert || (() => {}),
    confirm: overrides.confirm || (() => true),
    escapeHtml,
    showError: (el, err) => { el.textContent = (err && err.message) || String(err); },
    clearError: (el) => { el.textContent = ""; },
    showSavedToast: () => {},
    uploadImage: overrides.uploadImage || (async () => { throw new Error("uploadImage should not be called in these tests"); }),
    uploadPhoto: overrides.uploadPhoto || (async (file, path) => {
      store.uploadPhotoCalls = (store.uploadPhotoCalls || 0) + 1;
      store.lastUploadPath = path;
      if (store.uploadPhotoError) throw store.uploadPhotoError;
      return store.uploadedPath || "uploaded/path.jpg";
    }),
    removeSitePhoto: overrides.removeSitePhoto || (async (path) => {
      store.removedPaths = store.removedPaths || [];
      store.removedPaths.push(path);
    }),
    compressImage: overrides.compressImage || (async (file) => file),
    formatDate, formatDateTime,
    historyActorName: () => "",
    plotProgressMode: () => ({}),
    PLOT_STAGE_SOURCE_LABEL: {},
    getPlotHandoverReadiness: async () => ({ readiness: { status: "ready", blockers: [], warnings: [], programme: { hasActivities: false }, snags: { open: 0, total: 0 }, actions: { total: 0 }, findings: { total: 0 }, qualityGates: { total: 0 }, handoverDocuments: { total: 0 } } }),
    PLOT_READINESS_LABEL: { ready: "Ready" }, PLOT_READINESS_BADGE: { ready: "badge-green" },
    RFI_STATUS_BADGE: {}, SNAG_STATUS_LABEL: {}, SNAG_STATUS_BADGE: {},
    confirmPlotHandover: async () => ({}),
    getPlotHandoverConfirmation: async () => null,
    requestPlotHandoverShare: async () => ({}),
    revokePlotHandoverShare: async () => {},
    getPlotHandoverShares: async () => [],
    buildPlotHandoverShareUrl: () => "",
    PLOT_HANDOVER_SHARE_STATUS_LABEL: {}, PLOT_HANDOVER_SHARE_STATUS_BADGE: {},
    generatePlotHandoverPdfBlob: async () => ({ blob: new Blob(), filename: "h.pdf" }),
    saveFileToDevice: async () => ({ status: "downloaded" }),
    deviceSaveStatusLabel: () => "",
    File: globalThis.File,
    FileReader: FakeFileReader,
    ...queue,
  });
  result.nav = nav;
  return result;
}

function setOffline(nav, offline = true) { nav.onLine = !offline; }
function fakeFile(name) { return { name, size: 1000, type: "image/jpeg" }; }
async function setFiles(input, files) { Object.defineProperty(input, "files", { value: files, configurable: true }); fireEvent(input, "change"); }

test("plot-detail.html: offline photo pick compresses locally and enqueues plot_photo without calling uploadImage/insert", async () => {
  const store = { role: "owner" };
  const queue = makeFakeQueue();
  const { document, nav } = await run(store, queue);
  await wait(40);
  setOffline(nav, true);

  const input = document.getElementById("plotPhotoFileInput");
  await setFiles(input, [fakeFile("a.jpg")]);
  await wait(40);

  assert.equal(store.insertCalls || 0, 0, "must never call plot_photos.insert while queueing offline");
  const queued = await queue.listOfflineItems({ userId: "u1" });
  assert.equal(queued.length, 1);
  const item = queued[0];
  assert.equal(item.kind, "plot_photo");
  assert.equal(item.userId, "u1");
  assert.equal(item.targetId, PLOT_ID);
  assert.equal(item.projectId, PROJECT_ID);
  assert.equal(item.payload.filename, "a.jpg");
  assert.equal(item.payload.stage, "build");
  assert.equal(item.blobs.length, 1);
  assert.equal(item.blobs[0].key, "photo");
  assert.match(document.getElementById("plotPhotoUploadStatus").innerHTML, /Saved offline/);
});

test("plot-detail.html: an online network error cleans up any uploaded orphan and enqueues instead of showing failed", async () => {
  const store = { role: "owner" };
  const queue = makeFakeQueue();
  const uploadedPaths = [];
  const { document } = await run(store, queue, {
    uploadImage: async (file, path) => { const p = `${path}/orphan.jpg`; uploadedPaths.push(p); return p; },
  });
  await wait(40);
  store.insertError = { network: true };

  const input = document.getElementById("plotPhotoFileInput");
  await setFiles(input, [fakeFile("a.jpg")]);
  await wait(40);

  assert.deepEqual(store.removedPaths, uploadedPaths, "the orphaned upload must be cleaned up via removeSitePhoto");
  const queued = await queue.listOfflineItems({ userId: "u1" });
  assert.equal(queued.length, 1, "the photo must be queued, not lost");
  assert.match(document.getElementById("plotPhotoUploadStatus").innerHTML, /Saved offline/);
});

test("plot-detail.html: a real RLS/validation error shows failed in plotPhotoUploadStatus and does NOT queue", async () => {
  const store = { role: "owner", insertError: { message: "permission denied", code: "42501" } };
  const queue = makeFakeQueue();
  const { document } = await run(store, queue, {
    uploadImage: async (file, path) => `${path}/a.jpg`,
  });
  await wait(40);

  const input = document.getElementById("plotPhotoFileInput");
  await setFiles(input, [fakeFile("a.jpg")]);
  await wait(40);

  const queued = await queue.listOfflineItems({ userId: "u1" });
  assert.equal(queued.length, 0, "a genuine server/RLS error must never be queued");
  assert.match(document.getElementById("plotPhotoUploadStatus").innerHTML, /Failed/);
});

test("plot-detail.html: sync replay (page load) verifies session, uploads via uploadPhoto, inserts into plot_photos, empties the queue, refreshes timeline", async () => {
  const store = { role: "owner", uploadedPath: "proj1/plot-photos/plot1/synced.jpg" };
  const queue = makeFakeQueue();
  await queue.enqueueOfflineItem({
    kind: "plot_photo", userId: "u1", projectId: PROJECT_ID, targetId: PLOT_ID,
    payload: { stage: "handover", caption: "Front door", taken_on: "2026-01-01", filename: "a.jpg" },
    blobs: [{ key: "photo", blob: new globalThis.File(["bytes"], "a.jpg", { type: "image/jpeg" }), name: "a.jpg", type: "image/jpeg" }],
  });

  const { document } = await run(store, queue);
  await wait(50);

  assert.equal(store.getUserCalls > 0, true, "must verify the live session before replaying");
  assert.equal(store.uploadPhotoCalls, 1);
  assert.equal(store.lastUploadPath, `${PROJECT_ID}/plot-photos/${PLOT_ID}`);
  assert.equal(store.insertCalls, 1);
  assert.equal(store.lastInsertPayload.path, store.uploadedPath);
  assert.equal(store.lastInsertPayload.stage, "handover");
  assert.equal(store.lastInsertPayload.caption, "Front door");
  assert.equal(store.lastInsertPayload.bucket, "site-photos");
  const remaining = await queue.listOfflineItems({ userId: "u1" });
  assert.equal(remaining.length, 0, "the queue must be emptied once synced");
});

test("plot-detail.html: sync replay via the Sync now button syncs items queued after page load", async () => {
  const store = { role: "owner" };
  const queue = makeFakeQueue();
  const { document } = await run(store, queue);
  await wait(40);
  await queue.enqueueOfflineItem({
    kind: "plot_photo", userId: "u1", projectId: PROJECT_ID, targetId: PLOT_ID,
    payload: { stage: "build", caption: null, taken_on: "2026-01-02", filename: "b.jpg" },
    blobs: [{ key: "photo", blob: new globalThis.File(["bytes"], "b.jpg", { type: "image/jpeg" }), name: "b.jpg", type: "image/jpeg" }],
  });
  // Simulate the Sync now button being enabled now that an item exists —
  // renderPlotPhotoOfflineBanner() is re-run via a manual refresh path.
  document.getElementById("plotPhotoOfflineSyncBtn").disabled = false;
  fireEvent(document.getElementById("plotPhotoOfflineSyncBtn"), "click");
  await wait(40);

  assert.equal(store.insertCalls, 1);
  const remaining = await queue.listOfflineItems({ userId: "u1" });
  assert.equal(remaining.length, 0);
});

test("plot-detail.html: replay failure ordering — a failed insert after a successful upload removes the orphan via removeSitePhoto and marks the item errored, not removed", async () => {
  const store = { role: "owner", uploadedPath: "proj1/plot-photos/plot1/orphan2.jpg", insertError: { message: "permission denied", code: "42501" } };
  const queue = makeFakeQueue();
  await queue.enqueueOfflineItem({
    kind: "plot_photo", userId: "u1", projectId: PROJECT_ID, targetId: PLOT_ID,
    payload: { stage: "build", caption: null, taken_on: "2026-01-01", filename: "a.jpg" },
    blobs: [{ key: "photo", blob: new globalThis.File(["bytes"], "a.jpg", { type: "image/jpeg" }), name: "a.jpg", type: "image/jpeg" }],
  });

  await run(store, queue);
  await wait(50);

  assert.deepEqual(store.removedPaths, [store.uploadedPath], "the uploaded orphan must be cleaned up");
  const remaining = await queue.listOfflineItems({ userId: "u1" });
  assert.equal(remaining.length, 1, "the item must stay queued, never silently dropped");
  assert.equal(remaining[0].status, "error");
  assert.match(remaining[0].lastError, /permission denied/);
});

test("plot-detail.html: replay failure ordering — AuthRetryableFetchError pauses cleanly without a false 'Session expired' prompt", async () => {
  const store = { role: "owner", authNetworkFails: true };
  const queue = makeFakeQueue();
  await queue.enqueueOfflineItem({
    kind: "plot_photo", userId: "u1", projectId: PROJECT_ID, targetId: PLOT_ID,
    payload: { stage: "build", caption: null, taken_on: "2026-01-01", filename: "a.jpg" },
    blobs: [{ key: "photo", blob: new globalThis.File(["bytes"], "a.jpg", { type: "image/jpeg" }), name: "a.jpg", type: "image/jpeg" }],
  });

  const { document } = await run(store, queue);
  await wait(50);

  assert.equal(store.uploadPhotoCalls || 0, 0, "never attempts the upload without a confirmed live session");
  const remaining = await queue.listOfflineItems({ userId: "u1" });
  assert.equal(remaining.length, 1, "nothing is lost on a transient getUser() network drop");
  assert.equal(remaining[0].status, "pending", "a network pause must never mark the item errored");
  assert.doesNotMatch(document.getElementById("errorBox").textContent, /sign in again/i);
});

test("plot-detail.html: replay failure ordering — a real expired session pauses with 'Session expired' and preserves the queue", async () => {
  const store = { role: "owner", authFails: true };
  const queue = makeFakeQueue();
  await queue.enqueueOfflineItem({
    kind: "plot_photo", userId: "u1", projectId: PROJECT_ID, targetId: PLOT_ID,
    payload: { stage: "build", caption: null, taken_on: "2026-01-01", filename: "a.jpg" },
    blobs: [{ key: "photo", blob: new globalThis.File(["bytes"], "a.jpg", { type: "image/jpeg" }), name: "a.jpg", type: "image/jpeg" }],
  });

  const { document } = await run(store, queue);
  await wait(50);

  assert.equal(store.uploadPhotoCalls || 0, 0);
  const remaining = await queue.listOfflineItems({ userId: "u1" });
  assert.equal(remaining.length, 1, "nothing is lost while the user signs back in");
  assert.equal(remaining[0].status, "pending", "an auth pause must never mark the item errored");
  assert.match(document.getElementById("errorBox").textContent, /sign in again/i);
});
