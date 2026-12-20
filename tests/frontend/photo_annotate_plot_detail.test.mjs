// In-app Photo Annotation PR 1 — the opt-in "Annotate" button wired into
// plot-detail.html's direct plot_photos cards only (never weekly/snag/
// inspection timeline entries from other modules), editors-only, with
// insert-before-delete failure safety: a successful annotation uploads
// a new object, inserts a new plot_photos row preserving caption/
// taken_on/stage, and only then deletes the old row; a failed insert
// removes the newly-uploaded storage object and keeps the old row.
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";

const PLOT_DETAIL_HTML = new URL("../../tracker/plot-detail.html", import.meta.url).pathname;

function escapeHtml(str) { return String(str ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function formatDate(d) {
  if (!d) return "";
  const date = new Date(d + "T00:00:00");
  if (isNaN(date)) return d;
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}
function formatDateTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d)) return "";
  return d.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

const PLOT_ID = "plot1";
const PROJECT_ID = "proj1";

function samplePlot(overrides = {}) {
  return {
    id: PLOT_ID, project_id: PROJECT_ID, plot_number: "Plot 5", block_id: null, progress_pct: 40,
    handed_over_at: null, projects: { id: PROJECT_ID, name: "Test Site" }, blocks: null,
    ...overrides,
  };
}

function plotDetailSupabaseMock(opts = {}) {
  const {
    plot = samplePlot(),
    plotPhotos = [],
    weeklyReports = [],
    snagItemsDirect = [],
    snagList = null,
    snagItemsByList = [],
    snagPhotos = [],
    findingPhotosDirect = [],
    findingsForPlot = [],
    role = "owner",
    uploadImpl = async (file, path) => `${path}/new-${file.name}`,
    failInsert = false,
    failDelete = false,
  } = opts;

  const inserted = [];
  const deleted = [];
  const removedStoragePaths = [];
  const counts = { plotPhotosSelect: 0 };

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
      then(resolve) { resolve(resolver(api, "then")); },
    };
    return api;
  }

  const supabase = {
    async rpc(name) {
      if (name === "get_my_role") return { data: role, error: null };
      return { data: null, error: null };
    },
    storage: {
      from() {
        return {
          upload: async () => ({ error: null }),
          remove: async (paths) => { removedStoragePaths.push(...paths); return { error: null }; },
        };
      },
    },
    from(table) {
      return makeApi((api, mode) => {
        if (table === "plots") return { data: plot, error: null };

        if (table === "plot_photos") {
          if (api._op === "insert") {
            inserted.push(api._payload);
            if (failInsert) return { data: null, error: { message: "insert failed" } };
            return { data: [{ id: `new-${inserted.length}`, ...api._payload }], error: null };
          }
          if (api._op === "delete") {
            deleted.push(api._eqVal);
            if (failDelete) return { data: null, error: { message: "delete failed" } };
            return { data: null, error: null };
          }
          counts.plotPhotosSelect += 1;
          return { data: plotPhotos, error: null };
        }

        if (table === "weekly_reports") return { data: weeklyReports, error: null };

        if (table === "snag_items") {
          if (api._eqCol === "snag_list_id") return { data: snagItemsByList, error: null };
          return { data: snagItemsDirect, error: null };
        }

        if (table === "snag_lists") {
          if (mode === "maybeSingle") return { data: snagList, error: null };
          return { data: snagList ? [snagList] : [], error: null };
        }

        if (table === "snag_photos") return { data: snagPhotos, error: null };

        if (table === "inspection_finding_photos") return { data: findingPhotosDirect, error: null };
        if (table === "inspection_findings") return { data: findingsForPlot, error: null };

        return { data: [], error: null };
      });
    },
  };

  return { supabase, inserted, deleted, removedStoragePaths, uploadImpl, counts };
}

async function runPlotDetail({ confirmImpl = () => true, alertImpl = () => {}, getSitePhotoUrlImpl, openPhotoAnnotatorImpl, ...opts } = {}) {
  const { supabase, inserted, deleted, removedStoragePaths, uploadImpl, counts } = plotDetailSupabaseMock(opts);
  const result = await runPage(PLOT_DETAIL_HTML, extractScript(PLOT_DETAIL_HTML), {
    __url: `https://example.com/plot-detail.html?id=${PLOT_ID}`,
    supabase,
    getParam: () => PLOT_ID,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    alert: alertImpl,
    confirm: confirmImpl,
    escapeHtml, showError: (el, err) => { el.textContent = err?.message || String(err); }, clearError: (el) => { el.textContent = ""; },
    showSavedToast: () => {},
    uploadImage: uploadImpl,
    getSitePhotoUrl: getSitePhotoUrlImpl || (async (ref) => `https://signed.example.com/${ref}`),
    openPhotoAnnotator: openPhotoAnnotatorImpl || (async () => new File([new Uint8Array([9])], "annotated.jpg", { type: "image/jpeg" })),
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
  });
  return { ...result, inserted, deleted, removedStoragePaths, counts };
}

function directPhoto(overrides = {}) {
  return { id: "pp1", path: "proj1/plot-photos/plot1/a.jpg", caption: "Before", taken_on: "2026-06-01", stage: "build", plot_id: PLOT_ID, project_id: PROJECT_ID, created_at: "2026-06-01T10:00:00Z", ...overrides };
}

test("plot-detail.html: an editor sees an Annotate button on a direct photo; a non-editor does not", async () => {
  const { document: editorDoc } = await runPlotDetail({ role: "owner", plotPhotos: [directPhoto()] });
  await wait(40);
  assert.equal(editorDoc.querySelectorAll("[data-annotate-plot-photo]").length, 1);

  const { document: snaggingDoc } = await runPlotDetail({ role: "snagging", plotPhotos: [directPhoto()] });
  await wait(40);
  assert.equal(snaggingDoc.querySelectorAll("[data-annotate-plot-photo]").length, 0);
});

test("plot-detail.html: a non-direct (weekly/snag/inspection) photo never gets an Annotate button, even for an editor", async () => {
  const { document } = await runPlotDetail({
    role: "owner",
    weeklyReports: [{ id: "wr1", week_starting: "2026-05-25", week_ending: "2026-05-31", photos: [{ id: "ph1", url: "p/weekly.jpg", plot_id: PLOT_ID, caption: "Weekly photo" }] }],
    snagItemsDirect: [{ id: "s1", description: "Snag A", snag_list_id: "list1" }],
    snagPhotos: [{ id: "sp1", snag_id: "s1", kind: "problem", photo_url: "p/snag.jpg", created_at: "2026-06-05T09:00:00Z" }],
  });
  await wait(40);
  assert.equal(document.querySelectorAll("[data-annotate-plot-photo]").length, 0);
});

test("plot-detail.html: annotating a direct photo uploads via <project>/plot-photos/<plot>, inserts preserving caption/taken_on/stage, then deletes the old row", async () => {
  const signedUrls = [];
  const { document, inserted, deleted, uploadImpl } = await runPlotDetail({
    role: "owner",
    plotPhotos: [directPhoto({ caption: "Crack in wall", taken_on: "2026-06-02", stage: "handover" })],
    getSitePhotoUrlImpl: async (ref) => { signedUrls.push(ref); return `https://signed.example.com/${ref}`; },
    uploadImpl: async (file, path) => { return `${path}/new-annotated.jpg`; },
  });
  await wait(40);

  const btn = document.querySelector('[data-annotate-plot-photo="pp1"]');
  assert.ok(btn);
  fireEvent(btn, "click");
  await wait(40);

  assert.deepEqual(signedUrls, ["proj1/plot-photos/plot1/a.jpg"]);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].project_id, PROJECT_ID);
  assert.equal(inserted[0].plot_id, PLOT_ID);
  assert.equal(inserted[0].caption, "Crack in wall");
  assert.equal(inserted[0].taken_on, "2026-06-02");
  assert.equal(inserted[0].stage, "handover");
  assert.equal(inserted[0].path, `${PROJECT_ID}/plot-photos/${PLOT_ID}/new-annotated.jpg`);
  assert.deepEqual(deleted, ["pp1"]);
});

test("plot-detail.html: cancelling the annotator leaves the plot_photos row untouched (no insert, no delete)", async () => {
  const { document, inserted, deleted } = await runPlotDetail({
    role: "owner",
    plotPhotos: [directPhoto()],
    openPhotoAnnotatorImpl: async () => null,
  });
  await wait(40);
  fireEvent(document.querySelector('[data-annotate-plot-photo="pp1"]'), "click");
  await wait(40);
  assert.equal(inserted.length, 0);
  assert.equal(deleted.length, 0);
});

test("plot-detail.html: if the plot_photos insert fails, the OLD row is kept and the newly-uploaded storage object is removed", async () => {
  const { document, deleted, removedStoragePaths } = await runPlotDetail({
    role: "owner",
    plotPhotos: [directPhoto()],
    failInsert: true,
    uploadImpl: async (file, path) => `${path}/orphan.jpg`,
  });
  await wait(40);
  fireEvent(document.querySelector('[data-annotate-plot-photo="pp1"]'), "click");
  await wait(40);
  assert.equal(deleted.length, 0, "the old row must never be deleted when the new insert fails");
  assert.deepEqual(removedStoragePaths, [`${PROJECT_ID}/plot-photos/${PLOT_ID}/orphan.jpg`]);
});

test("plot-detail.html: if the upload itself fails, neither an insert nor a delete happens", async () => {
  const { document, inserted, deleted } = await runPlotDetail({
    role: "owner",
    plotPhotos: [directPhoto()],
    uploadImpl: async () => { throw new Error("network down"); },
  });
  await wait(40);
  fireEvent(document.querySelector('[data-annotate-plot-photo="pp1"]'), "click");
  await wait(40);
  assert.equal(inserted.length, 0);
  assert.equal(deleted.length, 0);
});

test("plot-detail.html: if the insert SUCCEEDS but the old row's delete FAILS, the new storage object is kept (never removed) and the timeline still reloads", async () => {
  const { document, inserted, deleted, removedStoragePaths, counts } = await runPlotDetail({
    role: "owner",
    plotPhotos: [directPhoto()],
    failDelete: true,
    uploadImpl: async (file, path) => `${path}/kept.jpg`,
  });
  await wait(40);
  const selectsBeforeAnnotate = counts.plotPhotosSelect;
  fireEvent(document.querySelector('[data-annotate-plot-photo="pp1"]'), "click");
  await wait(40);

  assert.equal(inserted.length, 1, "the new row must have been inserted");
  assert.equal(deleted.length, 1, "the delete must still have been attempted");
  assert.deepEqual(removedStoragePaths, [], "the newly-committed row's storage object must never be removed once the insert succeeded");
  assert.ok(counts.plotPhotosSelect > selectsBeforeAnnotate, "the timeline must still reload even though the old row's delete failed");
});
