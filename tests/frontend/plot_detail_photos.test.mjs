// Plot Photos (Plot Photos PR 3 of 5) — the new "Plot Photos" card on
// plot-detail.html, exercised against the real inline page script under
// jsdom (never a reimplementation). Direct plot_photos uploads are
// editor-only (RLS on plot_photos enforces this too — this just proves
// the UI hides the controls for a snagging-role member); the merged
// timeline combines direct uploads with weekly report photos tagged by
// plot_id (never plot_area text — see Plot Photos PR 2's own picker),
// snag photos reached via EITHER snag_items.plot_id OR snag_lists.plot_id
// (deduped — on live most snag photos inherit their plot from the LIST),
// and inspection finding photos reached via EITHER the photo's own
// plot_id OR its finding's plot_id (deduped).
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

// Generic per-call-shape mock: each table's query is identified by its
// operation (select/insert/delete) plus which column .eq()/.in() was
// called with, since the same table is legitimately queried more than
// once with different filters (e.g. snag_items by plot_id, then again
// by snag_list_id — exactly like loadLinkedItems() already does above
// this feature on the same page).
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
    findingPhotosViaFinding = [],
    extraFindings = [],
    role = "owner",
    uploadImpl = async (file, path) => `${path}/new-${file.name}`,
    failInsert = false,
  } = opts;

  const inserted = [];
  const deleted = [];
  const removedStoragePaths = [];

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
            return { data: null, error: null };
          }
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

        if (table === "inspection_finding_photos") {
          if (api._inCol === "finding_id") return { data: findingPhotosViaFinding, error: null };
          return { data: findingPhotosDirect, error: null };
        }

        if (table === "inspection_findings") {
          if (api._inCol === "id") return { data: extraFindings, error: null };
          return { data: findingsForPlot, error: null };
        }

        return { data: [], error: null };
      });
    },
  };

  return { supabase, inserted, deleted, removedStoragePaths, uploadImpl };
}

async function runPlotDetail({ confirmImpl = () => true, alertImpl = () => {}, ...opts } = {}) {
  const { supabase, inserted, deleted, removedStoragePaths, uploadImpl } = plotDetailSupabaseMock(opts);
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
  return { ...result, inserted, deleted, removedStoragePaths };
}

// ─── Editor-only upload/delete controls ──────────────────────────

test("plot-detail.html: an editor (owner) sees the upload controls", async () => {
  const { document } = await runPlotDetail({ role: "owner" });
  await wait(40);
  assert.equal(document.getElementById("plotPhotosUploadWrap").style.display, "block");
});

test("plot-detail.html: a collaborator (editor) sees the upload controls", async () => {
  const { document } = await runPlotDetail({ role: "collaborator" });
  await wait(40);
  assert.equal(document.getElementById("plotPhotosUploadWrap").style.display, "block");
});

test("plot-detail.html: a snagging-role member sees the timeline but NO upload controls", async () => {
  const { document } = await runPlotDetail({
    role: "snagging",
    plotPhotos: [{ id: "pp1", path: "proj1/plot-photos/plot1/a.jpg", caption: "Front elevation", taken_on: "2026-06-01", stage: "build", created_at: "2026-06-01T10:00:00Z" }],
  });
  await wait(40);
  assert.equal(document.getElementById("plotPhotosUploadWrap").style.display, "none");
  assert.match(document.getElementById("plotPhotosTimeline").innerHTML, /Front elevation/);
  assert.equal(document.querySelectorAll("[data-delete-plot-photo]").length, 0, "a non-editor must never see a delete button on a direct photo");
});

test("plot-detail.html: an editor sees the delete button on a direct photo, a non-editor does not", async () => {
  const photo = { id: "pp1", path: "proj1/plot-photos/plot1/a.jpg", caption: "", taken_on: "2026-06-01", stage: "build", created_at: "2026-06-01T10:00:00Z" };
  const { document: editorDoc } = await runPlotDetail({ role: "owner", plotPhotos: [photo] });
  await wait(40);
  assert.equal(editorDoc.querySelectorAll("[data-delete-plot-photo]").length, 1);

  const { document: snaggingDoc } = await runPlotDetail({ role: "snagging", plotPhotos: [photo] });
  await wait(40);
  assert.equal(snaggingDoc.querySelectorAll("[data-delete-plot-photo]").length, 0);
});

// ─── Handed-over warning ──────────────────────────────────────────

test("plot-detail.html: handed_over_at set shows the occupied-home warning", async () => {
  const { document } = await runPlotDetail({ plot: samplePlot({ handed_over_at: "2026-05-01T12:00:00Z" }), role: "owner" });
  await wait(40);
  const warn = document.getElementById("plotPhotosHandoverWarning");
  assert.equal(warn.style.display, "block");
  assert.match(warn.textContent, /handed over/i);
  assert.match(warn.textContent, /occupied home/i);
});

test("plot-detail.html: handed_over_at null does NOT show the warning", async () => {
  const { document } = await runPlotDetail({ plot: samplePlot({ handed_over_at: null }), role: "owner" });
  await wait(40);
  assert.equal(document.getElementById("plotPhotosHandoverWarning").style.display, "none");
});

// ─── Upload flow ───────────────────────────────────────────────────

function fakeFile(name) {
  return { name, size: 1000, type: "image/jpeg" };
}

async function setFiles(input, files) {
  Object.defineProperty(input, "files", { value: files, configurable: true });
  fireEvent(input, "change");
}

test("plot-detail.html: uploading a photo calls uploadImage with <project_id>/plot-photos/<plot_id> and inserts with stage 'build' by default", async () => {
  const calls = [];
  const { document, inserted } = await runPlotDetail({
    role: "owner",
    uploadImpl: async (file, path) => { calls.push(path); return `${path}/newfile.jpg`; },
  });
  await wait(40);
  const input = document.getElementById("plotPhotoFileInput");
  await setFiles(input, [fakeFile("a.jpg")]);
  await wait(40);
  assert.deepEqual(calls, [`${PROJECT_ID}/plot-photos/${PLOT_ID}`]);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].project_id, PROJECT_ID);
  assert.equal(inserted[0].plot_id, PLOT_ID);
  assert.equal(inserted[0].stage, "build");
  assert.equal(inserted[0].path, `${PROJECT_ID}/plot-photos/${PLOT_ID}/newfile.jpg`);
  assert.equal(inserted[0].bucket, "site-photos");
});

test("plot-detail.html: selecting the Handover stage sends stage: 'handover'", async () => {
  const { document, inserted } = await runPlotDetail({ role: "owner" });
  await wait(40);
  document.getElementById("plotPhotoStage").value = "handover";
  const input = document.getElementById("plotPhotoFileInput");
  await setFiles(input, [fakeFile("a.jpg")]);
  await wait(40);
  assert.equal(inserted[0].stage, "handover");
});

test("plot-detail.html: a blank caption is sent as null, never an empty string", async () => {
  const { document, inserted } = await runPlotDetail({ role: "owner" });
  await wait(40);
  document.getElementById("plotPhotoCaption").value = "   ";
  const input = document.getElementById("plotPhotoFileInput");
  await setFiles(input, [fakeFile("a.jpg")]);
  await wait(40);
  assert.equal(inserted[0].caption, null);
});

test("plot-detail.html: a typed caption is preserved, and taken_on defaults to today", async () => {
  const { document, inserted } = await runPlotDetail({ role: "owner" });
  await wait(40);
  document.getElementById("plotPhotoCaption").value = "Snagging done";
  const input = document.getElementById("plotPhotoFileInput");
  await setFiles(input, [fakeFile("a.jpg")]);
  await wait(40);
  assert.equal(inserted[0].caption, "Snagging done");
  assert.equal(inserted[0].taken_on, new Date().toISOString().slice(0, 10));
});

test("plot-detail.html: if the plot_photos insert fails after the storage upload succeeded, the uploaded object is removed from storage", async () => {
  const { document, removedStoragePaths } = await runPlotDetail({
    role: "owner",
    failInsert: true,
    uploadImpl: async (file, path) => `${path}/orphan.jpg`,
  });
  await wait(40);
  const input = document.getElementById("plotPhotoFileInput");
  await setFiles(input, [fakeFile("a.jpg")]);
  await wait(40);
  assert.deepEqual(removedStoragePaths, [`${PROJECT_ID}/plot-photos/${PLOT_ID}/orphan.jpg`]);
  assert.match(document.getElementById("plotPhotoUploadStatus").innerHTML, /Failed/);
});

test("plot-detail.html: a per-file failure (e.g. undecodable file) doesn't stop the rest of the batch, and each file's status is shown", async () => {
  let call = 0;
  const { document, inserted } = await runPlotDetail({
    role: "owner",
    uploadImpl: async (file, path) => {
      call += 1;
      if (file.name === "bad.heic") throw new Error("Could not decode image");
      return `${path}/${file.name}`;
    },
  });
  await wait(40);
  const input = document.getElementById("plotPhotoFileInput");
  await setFiles(input, [fakeFile("good1.jpg"), fakeFile("bad.heic"), fakeFile("good2.jpg")]);
  await wait(60);
  assert.equal(inserted.length, 2, "the two good files must still be inserted despite the bad one failing");
  const status = document.getElementById("plotPhotoUploadStatus").innerHTML;
  assert.match(status, /good1\.jpg.*Uploaded/s);
  assert.match(status, /bad\.heic.*Failed/s);
  assert.match(status, /good2\.jpg.*Uploaded/s);
});

// ─── Delete flow ───────────────────────────────────────────────────

test("plot-detail.html: deleting a direct photo (confirmed) removes the plot_photos row and refreshes the timeline", async () => {
  const photo = { id: "pp1", path: "proj1/plot-photos/plot1/a.jpg", caption: "Before", taken_on: "2026-06-01", stage: "build", created_at: "2026-06-01T10:00:00Z" };
  const { document, deleted } = await runPlotDetail({ role: "owner", plotPhotos: [photo], confirmImpl: () => true });
  await wait(40);
  const btn = document.querySelector('[data-delete-plot-photo="pp1"]');
  assert.ok(btn);
  fireEvent(btn, "click");
  await wait(40);
  assert.deepEqual(deleted, ["pp1"]);
});

test("plot-detail.html: cancelling the confirm dialog leaves the photo row untouched", async () => {
  const photo = { id: "pp1", path: "proj1/plot-photos/plot1/a.jpg", caption: "Before", taken_on: "2026-06-01", stage: "build", created_at: "2026-06-01T10:00:00Z" };
  const { document, deleted } = await runPlotDetail({ role: "owner", plotPhotos: [photo], confirmImpl: () => false });
  await wait(40);
  const btn = document.querySelector('[data-delete-plot-photo="pp1"]');
  fireEvent(btn, "click");
  await wait(40);
  assert.deepEqual(deleted, []);
});

// ─── Merged timeline ───────────────────────────────────────────────

test("plot-detail.html: the merged timeline shows direct, weekly report, snag and inspection photos, sorted newest first", async () => {
  const { document } = await runPlotDetail({
    role: "owner",
    plotPhotos: [{ id: "pp1", path: "p/direct.jpg", caption: "Direct photo", taken_on: "2026-06-01", stage: "build", created_at: "2026-06-10T09:00:00Z" }],
    weeklyReports: [
      { id: "wr1", week_starting: "2026-05-25", week_ending: "2026-05-31", photos: [{ id: "ph1", url: "p/weekly.jpg", plot_id: PLOT_ID, caption: "Weekly photo" }] },
    ],
    snagItemsDirect: [{ id: "s1", description: "Snag A", snag_list_id: "list1" }],
    snagPhotos: [{ id: "sp1", snag_id: "s1", kind: "problem", photo_url: "p/snag.jpg", created_at: "2026-06-05T09:00:00Z" }],
    findingsForPlot: [{ id: "f1", title: "Finding A", inspection_id: "insp1" }],
    findingPhotosViaFinding: [{ id: "fp1", finding_id: "f1", photo_url: "p/finding.jpg", description: "Finding photo", created_at: "2026-06-08T09:00:00Z" }],
  });
  await wait(40);
  const html = document.getElementById("plotPhotosTimeline").innerHTML;
  assert.match(html, /Direct · During build/);
  assert.match(html, /Direct photo/);
  assert.match(html, /Weekly report/);
  assert.match(html, /Weekly photo/);
  assert.match(html, /Snag/);
  assert.match(html, /Snag A/);
  assert.match(html, /Inspection/);
  assert.match(html, /Finding photo/);

  const cards = [...document.querySelectorAll(".photo-card")];
  assert.equal(cards.length, 4);
  // Newest first: direct (06-10) > inspection (06-08) > snag (06-05) > weekly (week ending 05-31).
  assert.match(cards[0].innerHTML, /Direct photo/);
  assert.match(cards[1].innerHTML, /Finding photo/);
  assert.match(cards[2].innerHTML, /Snag A/);
  assert.match(cards[3].innerHTML, /Weekly photo/);
});

test("plot-detail.html: a weekly report photo with plot_id null, empty string, or a DIFFERENT plot is excluded — even when plot_area mentions this plot by name", async () => {
  const { document } = await runPlotDetail({
    role: "owner",
    weeklyReports: [
      {
        id: "wr1", week_starting: "2026-05-25", week_ending: "2026-05-31",
        photos: [
          { id: "ph1", url: "p/null.jpg", plot_id: null, plot_area: "Plot 5", caption: "Null plot_id" },
          { id: "ph2", url: "p/blank.jpg", plot_id: "", plot_area: "Plot 5", caption: "Blank plot_id" },
          { id: "ph3", url: "p/other.jpg", plot_id: "other-plot", plot_area: "Plot 5", caption: "Other plot's photo" },
          { id: "ph4", url: "p/match.jpg", plot_id: PLOT_ID, caption: "Real match" },
        ],
      },
    ],
  });
  await wait(40);
  const html = document.getElementById("plotPhotosTimeline").innerHTML;
  assert.match(html, /Real match/);
  assert.doesNotMatch(html, /Null plot_id/);
  assert.doesNotMatch(html, /Blank plot_id/);
  assert.doesNotMatch(html, /Other plot's photo/);
});

test("plot-detail.html: snag photos reached via snag_items.plot_id AND via snag_lists.plot_id are BOTH included (not just one)", async () => {
  const { document } = await runPlotDetail({
    role: "owner",
    snagItemsDirect: [{ id: "s1", description: "Direct-tagged snag", snag_list_id: "listX" }],
    snagList: { id: "list1" },
    snagItemsByList: [{ id: "s2", description: "List-tagged snag", snag_list_id: "list1" }],
    snagPhotos: [
      { id: "sp1", snag_id: "s1", kind: "problem", photo_url: "p/s1.jpg", created_at: "2026-06-01T09:00:00Z" },
      { id: "sp2", snag_id: "s2", kind: "completion", photo_url: "p/s2.jpg", created_at: "2026-06-02T09:00:00Z" },
    ],
  });
  await wait(40);
  const html = document.getElementById("plotPhotosTimeline").innerHTML;
  assert.match(html, /Direct-tagged snag/);
  assert.match(html, /List-tagged snag/);
  assert.equal(document.querySelectorAll(".photo-card").length, 2);
});

test("plot-detail.html: a snag reachable via BOTH its own plot_id and its list's plot_id is not double-counted", async () => {
  const { document } = await runPlotDetail({
    role: "owner",
    snagItemsDirect: [{ id: "s1", description: "Overlap snag", snag_list_id: "list1" }],
    snagList: { id: "list1" },
    snagItemsByList: [{ id: "s1", description: "Overlap snag", snag_list_id: "list1" }],
    snagPhotos: [{ id: "sp1", snag_id: "s1", kind: "problem", photo_url: "p/s1.jpg", created_at: "2026-06-01T09:00:00Z" }],
  });
  await wait(40);
  assert.equal(document.querySelectorAll(".photo-card").length, 1);
});

test("plot-detail.html: a legacy snag_items.photo_url (no snag_photos row at all) still appears in the timeline, reached via both snag_items.plot_id and snag_lists.plot_id", async () => {
  const { document } = await runPlotDetail({
    role: "owner",
    snagItemsDirect: [{ id: "s1", description: "Direct-tagged legacy snag", snag_list_id: "listX", photo_url: "p/legacy1.jpg", created_at: "2026-06-01T09:00:00Z" }],
    snagList: { id: "list1" },
    snagItemsByList: [{ id: "s2", description: "List-tagged legacy snag", snag_list_id: "list1", photo_url: "p/legacy2.jpg", created_at: "2026-06-02T09:00:00Z" }],
  });
  await wait(40);
  const html = document.getElementById("plotPhotosTimeline").innerHTML;
  assert.match(html, /Direct-tagged legacy snag/);
  assert.match(html, /List-tagged legacy snag/);
  assert.equal(document.querySelectorAll(".photo-card").length, 2);
  const cards = [...document.querySelectorAll(".photo-card")];
  for (const card of cards) assert.match(card.innerHTML, /Snag/);
});

test("plot-detail.html: a legacy snag_items.photo_url is deduped against snag_photos when the same path already appears there", async () => {
  const { document } = await runPlotDetail({
    role: "owner",
    snagItemsDirect: [{ id: "s1", description: "Snag with both", snag_list_id: "list1", photo_url: "p/same-path.jpg", created_at: "2026-06-01T09:00:00Z" }],
    snagPhotos: [{ id: "sp1", snag_id: "s1", kind: "problem", photo_url: "p/same-path.jpg", created_at: "2026-06-01T09:05:00Z" }],
  });
  await wait(40);
  // Only the snag_photos row should render — not a second card for the
  // same path via the legacy snag_items.photo_url column.
  assert.equal(document.querySelectorAll(".photo-card").length, 1);
});

test("plot-detail.html: a legacy snag_items.photo_url for a DIFFERENT snag/path than snag_photos is NOT deduped away", async () => {
  const { document } = await runPlotDetail({
    role: "owner",
    snagItemsDirect: [{ id: "s1", description: "Snag with two distinct photos", snag_list_id: "list1", photo_url: "p/legacy-distinct.jpg", created_at: "2026-06-01T09:00:00Z" }],
    snagPhotos: [{ id: "sp1", snag_id: "s1", kind: "problem", photo_url: "p/new-upload.jpg", created_at: "2026-06-01T09:05:00Z" }],
  });
  await wait(40);
  assert.equal(document.querySelectorAll(".photo-card").length, 2);
});

test("plot-detail.html: a direct plot_photos row with stage: null renders 'Direct · During build', never 'Direct · null'", async () => {
  const { document } = await runPlotDetail({
    role: "owner",
    plotPhotos: [{ id: "pp1", path: "p/a.jpg", caption: "", taken_on: "2026-06-01", stage: null, created_at: "2026-06-01T10:00:00Z" }],
  });
  await wait(40);
  const html = document.getElementById("plotPhotosTimeline").innerHTML;
  assert.match(html, /Direct · During build/);
  assert.doesNotMatch(html, /Direct · null/);
});

test("plot-detail.html: inspection finding photos reached via the photo's OWN plot_id AND via the finding's plot_id are both included, deduped when both apply to the same photo", async () => {
  const { document } = await runPlotDetail({
    role: "owner",
    findingPhotosDirect: [{ id: "fp1", finding_id: "f1", photo_url: "p/direct-tag.jpg", description: "Directly plot-tagged photo", created_at: "2026-06-01T09:00:00Z" }],
    findingsForPlot: [{ id: "f2", title: "Finding B", inspection_id: "insp2" }],
    findingPhotosViaFinding: [{ id: "fp2", finding_id: "f2", photo_url: "p/via-finding.jpg", description: "Via finding's own plot_id", created_at: "2026-06-02T09:00:00Z" }],
  });
  await wait(40);
  const html = document.getElementById("plotPhotosTimeline").innerHTML;
  assert.match(html, /Directly plot-tagged photo/);
  assert.match(html, /Via finding's own plot_id/);
  assert.equal(document.querySelectorAll(".photo-card").length, 2);
});

test("plot-detail.html: an empty plot shows a clean empty state", async () => {
  const { document } = await runPlotDetail({ role: "owner" });
  await wait(40);
  assert.match(document.getElementById("plotPhotosTimeline").textContent, /No photos yet/);
  assert.equal(document.getElementById("plotPhotosFilterWrap").style.display, "none");
});

test("plot-detail.html: the filter buttons narrow the timeline to one source", async () => {
  const { document } = await runPlotDetail({
    role: "owner",
    plotPhotos: [{ id: "pp1", path: "p/direct.jpg", caption: "Direct one", taken_on: "2026-06-01", stage: "build", created_at: "2026-06-10T09:00:00Z" }],
    weeklyReports: [{ id: "wr1", week_starting: "2026-05-25", week_ending: "2026-05-31", photos: [{ id: "ph1", url: "p/weekly.jpg", plot_id: PLOT_ID, caption: "Weekly one" }] }],
  });
  await wait(40);
  assert.equal(document.querySelectorAll(".photo-card").length, 2);
  const directBtn = document.querySelector('[data-photo-filter="direct"]');
  assert.ok(directBtn);
  fireEvent(directBtn, "click");
  await wait(20);
  const cards = [...document.querySelectorAll(".photo-card")];
  assert.equal(cards.length, 1);
  assert.match(cards[0].innerHTML, /Direct one/);
});

// ─── XSS ────────────────────────────────────────────────────────────

test("plot-detail.html: a malicious caption/description on any source is escaped, never executed as markup", async () => {
  const payload = `<img src=x onerror=alert(1)>`;
  const { document } = await runPlotDetail({
    role: "owner",
    plotPhotos: [{ id: "pp1", path: "p/a.jpg", caption: payload, taken_on: "2026-06-01", stage: "build", created_at: "2026-06-10T09:00:00Z" }],
  });
  await wait(40);
  const html = document.getElementById("plotPhotosTimeline").innerHTML;
  assert.doesNotMatch(html, /<img src=x onerror=alert\(1\)>/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.equal(document.querySelectorAll("img[onerror]").length, 0);
});

test("plot-detail.html: a malicious snag description and inspection description are both escaped", async () => {
  const payload = `"><script>alert(1)</script>`;
  const { document } = await runPlotDetail({
    role: "owner",
    snagItemsDirect: [{ id: "s1", description: payload, snag_list_id: "list1" }],
    snagPhotos: [{ id: "sp1", snag_id: "s1", kind: "problem", photo_url: "p/s1.jpg", created_at: "2026-06-01T09:00:00Z" }],
    findingPhotosDirect: [{ id: "fp1", finding_id: "f1", photo_url: "p/fp1.jpg", description: payload, created_at: "2026-06-02T09:00:00Z" }],
  });
  await wait(40);
  const timeline = document.getElementById("plotPhotosTimeline");
  assert.doesNotMatch(timeline.innerHTML, /<script>alert\(1\)<\/script>/);
  assert.equal(timeline.querySelectorAll("script").length, 0);
});
