// Offline Capture Stage 1: tracker/snag-list-edit.html's offline-queue
// wiring for NEW snag items only (editingId out of scope — see the
// page's own submit handler comment). Runs the page's real inline
// script under jsdom with a mocked supabase, exactly like
// tests/frontend/snag_drawing_pin.test.mjs — and the REAL isNetworkError/
// isAuthError from tracker/js/offline-queue.js (pure, no IndexedDB
// dependency), wired into a small in-memory fake queue standing in for
// the rest of that module (its own IndexedDB behaviour is already
// fully covered by tests/frontend/offline_queue.test.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";
import { isNetworkError, isAuthError } from "../../tracker/js/offline-queue.js";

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
const DRAWING_STOREYS = extractConst("DRAWING_STOREYS");

function plotSpecificList(plotId = "plotA") {
  return { id: "list1", project_id: "p1", plot_id: plotId, block_id: null, title: "Plot 5", projects: { id: "p1", name: "Test Site", org_id: "org1" }, plots: { id: plotId, plot_number: "5" } };
}
function drawing({ id, scope, plotId = null, blockId = null, storey = null, title }) {
  return { id, scope, plot_id: plotId, block_id: blockId, storey, title, current_page: { id: `page-${id}`, image_url: `path/to/${id}.jpg` } };
}

// A small PostgREST stand-in, modelled on snag_drawing_pin.test.mjs's
// own makeSupabase — plus store.insertError/updateError/authFails
// switches so a test can make the "server" fail exactly the way it
// wants (a thrown network TypeError vs a resolved PostgREST error
// object, which is how a real 4xx/RLS/validation failure actually
// comes back from supabase-js).
function makeSupabase(store) {
  return {
    auth: {
      getUser: async () => {
        store.getUserCalls = (store.getUserCalls || 0) + 1;
        if (store.authFails) return { data: { user: null }, error: { message: "invalid JWT", status: 401 } };
        if (store.authNetworkFails) return { data: { user: null }, error: { name: "AuthRetryableFetchError", message: "fetch failed" } };
        return { data: { user: { id: "u1" } }, error: null };
      },
    },
    rpc: async (name) => {
      if (name === "get_project_members") return { data: [], error: null };
      if (name === "get_my_role") return { data: "owner", error: null };
      return { data: null, error: { code: "PGRST202", message: "Could not find the function" } };
    },
    from(table) {
      const api = {
        select() { return api; },
        eq() { return api; },
        neq() { return api; },
        order() { return api; },
        in() { return api; },
        insert(payload) {
          store.insertCalls = (store.insertCalls || 0) + 1;
          store.lastInsertPayload = payload;
          return {
            select: () => ({
              single: async () => {
                if (table !== "snag_items") return { data: { id: "row1" }, error: null };
                if (store.insertError) {
                  if (store.insertError.network) throw new TypeError("Failed to fetch");
                  return { data: null, error: store.insertError };
                }
                return { data: { id: store.newSnagId || "newsnag1" }, error: null };
              },
            }),
          };
        },
        update(payload) {
          store.updateCalls = (store.updateCalls || 0) + 1;
          store.lastUpdatePayload = payload;
          return {
            eq: async () => {
              if (store.updateError) {
                if (store.updateError.network) throw new TypeError("Failed to fetch");
                return { error: store.updateError };
              }
              return { error: null };
            },
          };
        },
        single: async () => (table === "snag_lists" ? { data: store.snagList, error: null } : { data: null, error: null }),
        then(resolve) {
          if (table === "snag_items") return resolve({ data: store.snags || [], error: null });
          if (table === "plots") return resolve({ data: store.plots || [], error: null });
          resolve({ data: [], error: null });
        },
      };
      return api;
    },
  };
}

// A minimal in-memory stand-in for the rest of offline-queue.js's
// contract (enqueue/list/remove/update/flush) — its own real IndexedDB
// implementation is covered by offline_queue.test.mjs; this lets THIS
// file focus on whether the PAGE wires into that contract correctly.
// Reuses the real isNetworkError/isAuthError so classification is
// never duplicated/drifted between the two test files.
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

// Node's own global File/Blob (no jsdom window needed) — vm.createContext()
// gives the page script a fresh realm with none of the browser's Web
// API globals, so File (used by stageOfflinePhoto/replaySnagItem) has
// to be supplied explicitly, exactly like every other binding below.
class FakeFileReader {
  readAsDataURL(blob) {
    blob.arrayBuffer().then((buf) => {
      this.result = `data:${blob.type || "application/octet-stream"};base64,${Buffer.from(buf).toString("base64")}`;
      this.onload?.();
    }).catch((err) => { this.error = err; this.onerror?.(); });
  }
}

// A standalone mutable stand-in for `navigator` — vm.createContext()'s
// fresh realm has no Web API globals at all (no navigator, no File, no
// FileReader; confirmed empirically, same reason File/FileReader are
// supplied below), and jsdom's own `window.navigator` isn't reachable
// from here until AFTER runPage() has already run the page's init() to
// completion. A plain object passed by reference sidesteps that: the
// page's bare `navigator.onLine` reads resolve to this object, and the
// test flips `nav.onLine` directly, from outside, at any point.
async function run(store, queue, overrides = {}) {
  const nav = overrides.nav || { onLine: true };
  const result = await runPage(HTML, extractScript(HTML), {
    __url: "https://example.com/snag-list-edit.html?id=list1",
    navigator: nav,
    supabase: makeSupabase(store),
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "list1",
    escapeHtml: (s) => String(s ?? ""),
    formatDate: (d) => d || "",
    showError: (el, err) => { el.textContent = (err && err.message) || String(err); },
    clearError: (el) => { el.textContent = ""; },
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
    todayISO: () => "2026-01-01",
    comparePlotNumbers: (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }),
    SNAG_PRIORITIES, SNAG_PRIORITY_LABEL, SNAG_PRIORITY_BADGE, SNAG_STATUS_LABEL, SNAG_STATUS_BADGE, SNAG_ROOMS, SNAG_TRADES, DRAWING_STOREYS,
    categoriseSnag: () => ({ overdue: false, dueToday: false, dueSoon: false, highPriority: false }),
    assignSnag: async () => {}, verifySnag: async () => {}, unverifySnag: async () => {},
    completeSnagWithPhoto: async () => {}, closeSnagWithEvidence: async () => {},
    submitSnagForReview: async () => {}, approveSnagReview: async () => {}, rejectSnagReview: async () => {},
    getOrgCustomTrades: async () => [], addOrgCustomTrade: async () => {}, getOrgCustomSnagDescriptions: async () => [], addOrgCustomSnagDescription: async () => {},
    getSnagPhotos: async () => [], addSnagPhoto: async () => ({}), deleteSnagPhoto: async () => {},
    getSnagCompletionPhotoCounts: async () => ({}),
    createActionFromSnag: async () => ({}),
    ACTION_STATUS_LABEL: {}, ACTION_STATUS_BADGE: {},
    saveFileToDevice: async () => ({ method: "share", status: "saved" }),
    deviceSavePhotoFilename: () => "", deviceSaveStatusLabel: () => "",
    alert: overrides.alert || (() => {}), confirm: () => true, prompt: () => "",
    moveSnagItemsToPlot: async () => {},
    getProjectDrawings: overrides.getProjectDrawings || (async () => []),
    getSnagDrawingPin: overrides.getSnagDrawingPin || (async () => null),
    getDrawing: overrides.getDrawing || (async () => null),
    createDrawingPin: overrides.createDrawingPin || (async (...args) => { store.pinCalls = store.pinCalls || []; store.pinCalls.push(args); return "pin1"; }),
    getSitePhotoUrl: overrides.getSitePhotoUrl || (async (ref) => `https://signed.example/${ref}?token=t`),
    openPhotoAnnotator: overrides.openPhotoAnnotator || (async () => new File([new Uint8Array([9])], "annotated.jpg", { type: "image/jpeg" })),
    File: globalThis.File,
    FileReader: FakeFileReader,
    ...queue,
  });
  result.nav = nav;
  return result;
}

function setOffline(nav, offline = true) {
  nav.onLine = !offline;
}

test("offline photo pick: compresses locally and previews via a data: URL, never a blob: URL or uploadImage", async () => {
  const store = { snagList: plotSpecificList(), snags: [] };
  const queue = makeFakeQueue();
  const uploadCalls = [];
  const { document, window, nav } = await run(store, queue, { uploadImage: async () => { uploadCalls.push("called"); return "should-not-upload"; } });
  setOffline(nav, true);
  document.getElementById("newSnagBtn").click();
  await wait(10);

  const input = document.getElementById("photoInput");
  Object.defineProperty(input, "files", { value: [new globalThis.File(["bytes"], "photo.jpg", { type: "image/jpeg" })], writable: true, configurable: true });
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
  await wait(30);

  assert.deepEqual(uploadCalls, [], "must never call uploadImage while offline");
  const img = document.querySelector("#photoGrid img");
  assert.ok(img, "a thumbnail is shown");
  assert.match(img.getAttribute("src"), /^data:image\/jpeg;base64,/);
  assert.doesNotMatch(img.getAttribute("src"), /^blob:/);
  assert.match(document.getElementById("photoGrid").textContent, /Queued offline/);
});

test("offline photo pick: Annotate passes the staged Blob to openPhotoAnnotator, never the data: URL string (CSP: data: is allowed for img-src only, not connect-src/fetch)", async () => {
  const store = { snagList: plotSpecificList(), snags: [] };
  const queue = makeFakeQueue();
  let sourcePassed;
  const { document, window, nav } = await run(store, queue, {
    openPhotoAnnotator: async (source) => { sourcePassed = source; return new globalThis.File([new Uint8Array([9])], "annotated.jpg", { type: "image/jpeg" }); },
  });
  setOffline(nav, true);
  document.getElementById("newSnagBtn").click();
  await wait(10);

  const input = document.getElementById("photoInput");
  Object.defineProperty(input, "files", { value: [new globalThis.File(["bytes"], "photo.jpg", { type: "image/jpeg" })], writable: true, configurable: true });
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
  await wait(30);

  document.getElementById("annotatePrimaryPhotoBtn").click();
  await wait(30);

  assert.ok(sourcePassed, "openPhotoAnnotator must have been called");
  assert.notEqual(typeof sourcePassed, "string", "must never pass a data: URL string — photo-annotator.js fetch()es a string source, and data: fetches are governed by connect-src, which _headers does not allow");
  assert.ok(sourcePassed instanceof globalThis.Blob, "must pass the staged Blob/File directly");
});

test("offline new snag submit: queues to IndexedDB with the staged photo and a tapped pin, without calling getUser() or insert()", async () => {
  const store = { snagList: plotSpecificList(), snags: [] };
  const queue = makeFakeQueue();
  const { document, window, nav } = await run(store, queue, {
    getProjectDrawings: async () => [drawing({ id: "dGF", scope: "plot_storey", plotId: "plotA", storey: "GF", title: "Plot 5" })],
  });
  setOffline(nav, true);
  document.getElementById("newSnagBtn").click();
  await wait(10);

  const input = document.getElementById("photoInput");
  Object.defineProperty(input, "files", { value: [new globalThis.File(["bytes"], "photo.jpg", { type: "image/jpeg" })], writable: true, configurable: true });
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
  await wait(30);

  const img = document.getElementById("pinCanvasImg");
  img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
  document.getElementById("pinCanvas").dispatchEvent(new window.MouseEvent("click", { bubbles: true, clientX: 100, clientY: 25 }));
  await wait(10);

  document.getElementById("location").value = "Kitchen";
  document.getElementById("description").value = "Crack in wall";
  fireEvent(document.getElementById("snagForm"), "submit");
  await wait(30);

  assert.equal(store.getUserCalls || 0, 0, "must never call supabase.auth.getUser() while queueing offline");
  assert.equal(store.insertCalls || 0, 0, "must never call snag_items.insert while queueing offline");

  const queued = await queue.listOfflineItems({ userId: "u1" });
  assert.equal(queued.length, 1);
  const item = queued[0];
  assert.equal(item.kind, "snag_item");
  assert.equal(item.userId, "u1");
  assert.equal(item.targetId, "list1");
  assert.equal(item.projectId, "p1");
  assert.equal(item.payload.location, "Kitchen");
  assert.equal(item.payload.description, "Crack in wall");
  assert.equal(item.blobs.length, 1);
  assert.equal(item.blobs[0].key, "primary");
  assert.deepEqual(JSON.parse(JSON.stringify(item.payload.pendingPin)), { pageId: "page-dGF", drawingId: "dGF", x: 50, y: 25 });
  assert.equal(document.getElementById("snagCard").style.display, "none", "the form closes after queueing");
});

test("online submit that hits a network error queues safely instead of showing an error", async () => {
  const store = { snagList: plotSpecificList(), snags: [], insertError: { network: true } };
  const queue = makeFakeQueue();
  const { document } = await run(store, queue);
  document.getElementById("newSnagBtn").click();
  await wait(10);
  document.getElementById("location").value = "Kitchen";
  document.getElementById("description").value = "Loose tile";
  fireEvent(document.getElementById("snagForm"), "submit");
  await wait(30);

  assert.equal(document.getElementById("errorBox").textContent, "", "a network drop must never show as an error");
  const queued = await queue.listOfflineItems({ userId: "u1" });
  assert.equal(queued.length, 1);
  assert.equal(queued[0].payload.location, "Kitchen");
});

test("online submit that hits an RLS/validation error shows errorBox and does NOT queue", async () => {
  const store = { snagList: plotSpecificList(), snags: [], insertError: { message: "That value isn't valid.", code: "23514" } };
  const queue = makeFakeQueue();
  const { document } = await run(store, queue);
  document.getElementById("newSnagBtn").click();
  await wait(10);
  document.getElementById("location").value = "Kitchen";
  document.getElementById("description").value = "Loose tile";
  fireEvent(document.getElementById("snagForm"), "submit");
  await wait(30);

  assert.match(document.getElementById("errorBox").textContent, /isn't valid/);
  assert.equal((await queue.listOfflineItems({ userId: "u1" })).length, 0, "a real validation error must never be queued");
});

test("editing an existing snag while offline is never queued — it just shows the normal error", async () => {
  const existing = { id: "s1", item_no: 1, snag_list_id: "list1", plot_id: null, location: "Hallway", description: "Old snag", status: "open", priority: "medium", project_id: "p1" };
  const store = { snagList: plotSpecificList(), snags: [existing], updateError: { network: true } };
  const queue = makeFakeQueue();
  const { document, window, nav } = await run(store, queue);
  window.editSnag("s1");
  await wait(10);
  setOffline(nav, true);
  document.getElementById("description").value = "Old snag, edited";
  fireEvent(document.getElementById("snagForm"), "submit");
  await wait(30);

  assert.equal((await queue.listOfflineItems({ userId: "u1" })).length, 0, "Stage 1 never queues an edit to an existing shared snag");
  assert.notEqual(document.getElementById("errorBox").textContent, "", "an edit offline just shows the normal error");
});

test("sync replay on page load: uploads the staged photo, inserts snag_items, places the pin, empties the queue, and reloads", async () => {
  const store = { snagList: plotSpecificList(), snags: [], newSnagId: "newsnag9" };
  const queue = makeFakeQueue();
  await queue.enqueueOfflineItem({
    kind: "snag_item", userId: "u1", projectId: "p1", targetId: "list1",
    payload: {
      location: "Kitchen", trade: null, description: "Crack in wall", photo_url: null,
      priority: "medium", due_date: null, assigned_to: null, raised_date: "2025-12-31",
      pendingPin: { pageId: "page-dGF", drawingId: "dGF", x: 50, y: 25 },
    },
    blobs: [{ key: "primary", blob: new globalThis.Blob(["bytes"], { type: "image/jpeg" }), name: "photo.jpg", type: "image/jpeg" }],
  });

  const { document } = await run(store, queue); // navigator.onLine defaults to true in jsdom
  await wait(30);

  assert.equal(store.uploadPhotoCalls, 1, "the staged photo is uploaded during sync");
  assert.equal(store.lastUploadPath, "p1/snags");
  assert.equal(store.insertCalls, 1);
  assert.equal(store.lastInsertPayload.location, "Kitchen");
  assert.equal(store.lastInsertPayload.photo_url, "uploaded/path.jpg");
  assert.equal(store.lastInsertPayload.created_by, "u1");
  assert.equal(store.lastInsertPayload.snag_list_id, "list1");
  assert.equal(store.pinCalls.length, 1, "the pin is placed once the snag has a real id");
  assert.deepEqual(JSON.parse(JSON.stringify(store.pinCalls[0])), ["page-dGF", 50, 25, { snagItemId: "newsnag9" }, "dGF"]);
  assert.equal((await queue.listOfflineItems({ userId: "u1" })).length, 0, "the queue is empty once synced");
  assert.equal(document.getElementById("offlineBanner").style.display, "none", "nothing left to show once synced");
});

test("sync replay via the Sync now button syncs items queued after page load", async () => {
  const store = { snagList: plotSpecificList(), snags: [] };
  const queue = makeFakeQueue();
  const { document } = await run(store, queue);
  await wait(20);

  await queue.enqueueOfflineItem({
    kind: "snag_item", userId: "u1", projectId: "p1", targetId: "list1",
    payload: { location: "Landing", description: "Scuffed wall", photo_url: null, priority: "low", due_date: null, assigned_to: null, raised_date: "2025-12-31", pendingPin: null },
    blobs: [],
  });

  document.getElementById("offlineSyncBtn").click();
  await wait(30);

  assert.equal(store.insertCalls, 1);
  assert.equal(store.lastInsertPayload.location, "Landing");
  assert.equal((await queue.listOfflineItems({ userId: "u1" })).length, 0);
});

test("sync replay failure ordering: an insert failure after a successful upload cleans up the orphan and marks the item errored, not removed", async () => {
  const store = { snagList: plotSpecificList(), snags: [], insertError: { message: "That value isn't valid.", code: "23514" } };
  const queue = makeFakeQueue();
  await queue.enqueueOfflineItem({
    kind: "snag_item", userId: "u1", projectId: "p1", targetId: "list1",
    payload: { location: "Kitchen", description: "Crack in wall", photo_url: null, priority: "medium", due_date: null, assigned_to: null, raised_date: "2025-12-31", pendingPin: null },
    blobs: [{ key: "primary", blob: new globalThis.Blob(["bytes"], { type: "image/jpeg" }), name: "photo.jpg", type: "image/jpeg" }],
  });

  await run(store, queue);
  await wait(30);

  assert.equal(store.uploadPhotoCalls, 1, "the photo uploads before the insert is attempted");
  assert.deepEqual(store.removedPaths, ["uploaded/path.jpg"], "the orphan upload is cleaned up once the insert fails");
  const remaining = await queue.listOfflineItems({ userId: "u1" });
  assert.equal(remaining.length, 1, "a real validation error marks the item, it does not drop it");
  assert.equal(remaining[0].status, "error");
  assert.match(remaining[0].lastError, /isn't valid/);
});

test("sync replay failure ordering: an expired session pauses the sync, prompts sign-in, and leaves the queue intact", async () => {
  const store = { snagList: plotSpecificList(), snags: [], authFails: true };
  const queue = makeFakeQueue();
  await queue.enqueueOfflineItem({
    kind: "snag_item", userId: "u1", projectId: "p1", targetId: "list1",
    payload: { location: "Kitchen", description: "Crack in wall", photo_url: null, priority: "medium", due_date: null, assigned_to: null, raised_date: "2025-12-31", pendingPin: null },
    blobs: [],
  });

  const { document } = await run(store, queue);
  await wait(30);

  assert.equal(store.insertCalls || 0, 0, "never attempts the insert without a live session");
  assert.equal(store.uploadPhotoCalls || 0, 0);
  const remaining = await queue.listOfflineItems({ userId: "u1" });
  assert.equal(remaining.length, 1, "nothing is lost while the user signs back in");
  assert.equal(remaining[0].status, "pending", "an auth pause must never mark the item errored");
  assert.match(document.getElementById("errorBox").textContent, /sign in again/i);
});

test("sync replay failure ordering: a transient network drop in getUser() itself pauses the sync like any other network error, not a false 'session expired' prompt", async () => {
  const store = { snagList: plotSpecificList(), snags: [], authNetworkFails: true };
  const queue = makeFakeQueue();
  await queue.enqueueOfflineItem({
    kind: "snag_item", userId: "u1", projectId: "p1", targetId: "list1",
    payload: { location: "Kitchen", description: "Crack in wall", photo_url: null, priority: "medium", due_date: null, assigned_to: null, raised_date: "2025-12-31", pendingPin: null },
    blobs: [],
  });

  const { document } = await run(store, queue);
  await wait(30);

  assert.equal(store.insertCalls || 0, 0, "never attempts the insert without a confirmed live session");
  assert.equal(store.uploadPhotoCalls || 0, 0);
  const remaining = await queue.listOfflineItems({ userId: "u1" });
  assert.equal(remaining.length, 1, "nothing is lost on a transient getUser() network drop");
  assert.equal(remaining[0].status, "pending", "a network pause must never mark the item errored");
  assert.doesNotMatch(document.getElementById("errorBox").textContent, /sign in again/i, "a dropped fetch is not an expired session — must not falsely prompt re-login");
});
