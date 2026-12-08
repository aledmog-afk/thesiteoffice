// PR4 review fix: Undo on a gate-status/document-status "Saved" toast
// used to blindly re-save the previous value with a plain
// .eq("id", ...) update — if someone else had already changed the
// status in the meantime, Undo would silently stomp on their change
// instead of either succeeding correctly or saying it couldn't. The
// fix adds .eq("status", newValue) (an optimistic-concurrency check:
// only revert if the row is still exactly what WE set it to) and
// checks the returned row count via .select(), showing an error if
// nothing came back. Exercises the REAL inline scripts of
// plot-detail.html and block-detail.html under jsdom, following the
// same conventions as plot_control_ui.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";
import { progressHelpers } from "../lib/progress_helpers.mjs";

const PLOT_DETAIL_HTML = new URL("../../tracker/plot-detail.html", import.meta.url).pathname;
const BLOCK_DETAIL_HTML = new URL("../../tracker/block-detail.html", import.meta.url).pathname;

function escapeHtml(str) { return String(str ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function formatDate(d) { return d || ""; }
function formatDateTime(d) { return d || ""; }
function showError(el, err) { el.textContent = err?.message || String(err); }
function clearError(el) { el.textContent = ""; }

// A gate/doc row whose UPDATE is conditioned on `.eq("status", X)` —
// unlike the page's plain data queries, this models the real
// optimistic-concurrency semantics: the update only "takes" (and only
// then does .select() return the row) when the row's CURRENT stored
// status still matches the status the update's own .eq() filter asks
// for. `store.gates`/`store.docs` hold the live server-side state,
// which a test can mutate between actions to simulate another user's
// concurrent change.
function makeStore({ gates = [], docs = [] } = {}) {
  return { gates, docs, alerts: [] };
}

function statusUpdateApi(rows, updates, store) {
  let filters = {};
  const api = {
    eq(field, value) { filters[field] = value; return api; },
    select: async () => {
      // A store with blockSaveOnce set stands in for RLS silently
      // blocking the write (no DB error, just zero rows affected) —
      // consumed after one use so later calls in the same test behave
      // normally again.
      if (store && store.blockSaveOnce) { store.blockSaveOnce = false; return { data: [], error: null }; }
      const row = rows.find((r) => Object.entries(filters).every(([k, v]) => String(r[k]) === String(v)));
      if (!row) return { data: [], error: null };
      Object.assign(row, updates);
      return { data: [row], error: null };
    },
    then(resolve) {
      // A plain (non-.select()) update — the page's own SAVE path uses
      // this shape; always "succeeds" against a matching id, same as
      // the real quality_gates/handover_documents tables have no other
      // write-blocking constraint for a simple status change.
      const row = rows.find((r) => Object.entries(filters).every(([k, v]) => String(r[k]) === String(v)));
      if (row) Object.assign(row, updates);
      resolve({ error: null });
    },
  };
  return api;
}

function plotOrBlockSupabaseMock(store, { plotRow, blockId } = {}) {
  return {
    from(table) {
      if (table === "quality_gates") {
        const api = {
          select() { return api; },
          eq(field, value) {
            if (field === "plot_id" || field === "block_id") this._scoped = true;
            return api;
          },
          order() { return api; },
          update(updates) { return statusUpdateApi(store.gates, updates, store); },
          then(resolve) { resolve({ data: store.gates, error: null }); },
        };
        return api;
      }
      if (table === "handover_documents") {
        const api = {
          select() { return api; },
          eq() { return api; },
          order() { return api; },
          update(updates) { return statusUpdateApi(store.docs, updates, store); },
          then(resolve) { resolve({ data: store.docs, error: null }); },
        };
        return api;
      }
      const api = {
        select() { return api; },
        eq() { return api; },
        not() { return api; },
        is() { return api; },
        order() { return api; },
        single: async () => ({ data: plotRow || { id: "plot1", project_id: "p1", plot_number: "5", block_id: blockId || null, progress_pct: 40, handed_over_at: null, projects: { id: "p1", name: "Test Site" }, blocks: blockId ? { id: blockId, name: "Block A" } : null }, error: null }),
        maybeSingle: async () => ({ data: null, error: null }),
        then(resolve) { resolve({ data: [], error: null }); },
      };
      return api;
    },
  };
}

async function runPlotDetail(store) {
  const supabase = plotOrBlockSupabaseMock(store);
  return runPage(PLOT_DETAIL_HTML, extractScript(PLOT_DETAIL_HTML), {
    ...progressHelpers,
    __url: "https://example.com/plot-detail.html?id=plot1",
    supabase,
    getParam: () => "plot1",
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    escapeHtml, showError, clearError, formatDate, formatDateTime,
    uploadImage: async () => "https://example.com/file.pdf",
    suggestPlotProgress: async () => 50,
    recalculateActualProgress: async () => {},
    getPlotHandoverReadiness: async () => ({ plot: null, readiness: null }),
    PLOT_READINESS_LABEL: {}, PLOT_READINESS_BADGE: {},
    confirmPlotHandover: async () => ({ id: "conf1" }),
    getPlotHandoverConfirmation: async () => null,
    requestPlotHandoverShare: async () => ({ id: "share1", token: "tok", expires_at: "2026-02-01T00:00:00Z" }),
    revokePlotHandoverShare: async () => {},
    getPlotHandoverShares: async () => [],
    buildPlotHandoverShareUrl: (token) => `https://example.com/plot-handover-share.html?token=${token}`,
    PLOT_HANDOVER_SHARE_STATUS_LABEL: {}, PLOT_HANDOVER_SHARE_STATUS_BADGE: {},
    generatePlotHandoverPdfBlob: async () => ({ blob: new Blob(), filename: "handover.pdf" }),
    saveFileToDevice: async () => ({ status: "downloaded" }),
    deviceSaveStatusLabel: () => "Downloaded",
    alert: (msg) => { store.alerts.push(msg); },
    confirm: () => true,
  });
}

async function runBlockDetail(store) {
  const supabase = plotOrBlockSupabaseMock(store, { blockId: "block1" });
  return runPage(BLOCK_DETAIL_HTML, extractScript(BLOCK_DETAIL_HTML), {
    __url: "https://example.com/block-detail.html?id=block1",
    supabase,
    getParam: () => "block1",
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    escapeHtml, showError, clearError, formatDate, formatDateTime,
    uploadImage: async () => "https://example.com/file.pdf",
    comparePlotNumbers: (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }),
    generateFlatsFromSpec: async () => [],
    blockProgressMode: () => "stages",
    BLOCK_STAGE_SOURCE_LABEL: {},
    historyActorName: async () => "A team member",
    alert: (msg) => { store.alerts.push(msg); },
    confirm: () => true,
  });
}

test("plot-detail.html: Undo on a gate status toast reverts it when nobody else has touched it since", async () => {
  const store = makeStore({ gates: [{ id: "g1", plot_id: "plot1", title: "Groundworks", status: "not_started", checklist: [] }] });
  const { document, window } = await runPlotDetail(store);
  await wait(40);

  const select = document.querySelector('select.gate-status-select[data-gate-id="g1"]');
  select.value = "approved";
  fireEvent(select, "change");
  await wait(30);
  assert.equal(store.gates[0].status, "approved");

  const undoBtn = document.querySelector(".saved-toast button");
  assert.ok(undoBtn, "a Saved toast with Undo must appear");
  fireEvent(undoBtn, "click");
  await wait(30);

  assert.equal(store.gates[0].status, "not_started", "Undo must revert the status");
  assert.equal(store.alerts.length, 0, "no error should be shown on a clean undo");
});

test("plot-detail.html: Undo on a gate status toast refuses and shows an error if someone else changed it in the meantime", async () => {
  const store = makeStore({ gates: [{ id: "g1", plot_id: "plot1", title: "Groundworks", status: "not_started", checklist: [] }] });
  const { document, window } = await runPlotDetail(store);
  await wait(40);

  const select = document.querySelector('select.gate-status-select[data-gate-id="g1"]');
  select.value = "approved";
  fireEvent(select, "change");
  await wait(30);
  assert.equal(store.gates[0].status, "approved");

  // Someone else changes it to "under_review" before Undo is clicked —
  // the Undo's own .eq("status", "approved") condition no longer
  // matches the row's real current status.
  store.gates[0].status = "under_review";

  const undoBtn = document.querySelector(".saved-toast button");
  fireEvent(undoBtn, "click");
  await wait(30);

  assert.equal(store.gates[0].status, "under_review", "Undo must NOT overwrite someone else's concurrent change");
  assert.equal(store.alerts.length, 1, "an error must be shown instead of silently doing nothing");
  assert.match(store.alerts[0], /someone else has already changed/i);
});

test("block-detail.html: Undo on a gate status toast refuses and shows an error if someone else changed it in the meantime", async () => {
  const store = makeStore({ gates: [{ id: "g1", block_id: "block1", title: "Groundworks", status: "not_started", checklist: [] }] });
  const { document } = await runBlockDetail(store);
  await wait(40);

  const select = document.querySelector('select.gate-status-select[data-gate-id="g1"]');
  select.value = "approved";
  fireEvent(select, "change");
  await wait(30);
  assert.equal(store.gates[0].status, "approved");

  store.gates[0].status = "under_review";

  const undoBtn = document.querySelector(".saved-toast button");
  fireEvent(undoBtn, "click");
  await wait(30);

  assert.equal(store.gates[0].status, "under_review");
  assert.equal(store.alerts.length, 1);
  assert.match(store.alerts[0], /someone else has already changed/i);
});

test("plot-detail.html: Undo on a document status toast refuses and shows an error if someone else changed it in the meantime", async () => {
  const store = makeStore({ docs: [{ id: "d1", plot_id: "plot1", title: "NHBC Certificate", status: "missing", is_custom: false, file_url: null, file_name: null }] });
  const { document } = await runPlotDetail(store);
  await wait(40);

  const select = document.querySelector('select.status-select[data-doc-id="d1"]');
  select.value = "approved_final";
  fireEvent(select, "change");
  await wait(30);
  assert.equal(store.docs[0].status, "approved_final");

  store.docs[0].status = "draft_received";

  const undoBtn = document.querySelector(".saved-toast button");
  fireEvent(undoBtn, "click");
  await wait(30);

  assert.equal(store.docs[0].status, "draft_received", "Undo must NOT overwrite someone else's concurrent change");
  assert.equal(store.alerts.length, 1);
  assert.match(store.alerts[0], /someone else has already changed/i);
});

test("plot-detail.html: a gate status save that RLS silently blocks shows an error, not a false 'saved' toast", async () => {
  const store = makeStore({ gates: [{ id: "g1", plot_id: "plot1", title: "Groundworks", status: "not_started", checklist: [] }] });
  const { document } = await runPlotDetail(store);
  await wait(40);

  store.blockSaveOnce = true;
  const select = document.querySelector('select.gate-status-select[data-gate-id="g1"]');
  select.value = "approved";
  fireEvent(select, "change");
  await wait(30);

  assert.equal(store.gates[0].status, "not_started", "the row must not end up looking changed when the write never took");
  assert.equal(document.querySelectorAll(".saved-toast").length, 0, "no 'Saved' toast for a blocked save");
  assert.equal(store.alerts.length, 1, "an error must be shown");
  assert.match(store.alerts[0], /didn't take effect/i);
});

test("plot-detail.html: a document status save that RLS silently blocks shows an error, not a false 'saved' toast", async () => {
  const store = makeStore({ docs: [{ id: "d1", plot_id: "plot1", title: "NHBC Certificate", status: "missing", is_custom: false, file_url: null, file_name: null }] });
  const { document } = await runPlotDetail(store);
  await wait(40);

  store.blockSaveOnce = true;
  const select = document.querySelector('select.status-select[data-doc-id="d1"]');
  select.value = "approved_final";
  fireEvent(select, "change");
  await wait(30);

  assert.equal(store.docs[0].status, "missing", "the row must not end up looking changed when the write never took");
  assert.equal(document.querySelectorAll(".saved-toast").length, 0, "no 'Saved' toast for a blocked save");
  assert.equal(store.alerts.length, 1, "an error must be shown");
  assert.match(store.alerts[0], /didn't take effect/i);
});

test("block-detail.html: a gate status save that RLS silently blocks shows an error, not a false 'saved' toast", async () => {
  const store = makeStore({ gates: [{ id: "g1", block_id: "block1", title: "Groundworks", status: "not_started", checklist: [] }] });
  const { document } = await runBlockDetail(store);
  await wait(40);

  store.blockSaveOnce = true;
  const select = document.querySelector('select.gate-status-select[data-gate-id="g1"]');
  select.value = "approved";
  fireEvent(select, "change");
  await wait(30);

  assert.equal(store.gates[0].status, "not_started", "the row must not end up looking changed when the write never took");
  assert.equal(document.querySelectorAll(".saved-toast").length, 0, "no 'Saved' toast for a blocked save");
  assert.equal(store.alerts.length, 1, "an error must be shown");
  assert.match(store.alerts[0], /didn't take effect/i);
});

test("block-detail.html: a document status save that RLS silently blocks shows an error, not a false 'saved' toast", async () => {
  const store = makeStore({ docs: [{ id: "d1", block_id: "block1", title: "NHBC Certificate", status: "missing", is_custom: false, file_url: null, file_name: null }] });
  const { document } = await runBlockDetail(store);
  await wait(40);

  store.blockSaveOnce = true;
  const select = document.querySelector('select.status-select[data-doc-id="d1"]');
  select.value = "approved_final";
  fireEvent(select, "change");
  await wait(30);

  assert.equal(store.docs[0].status, "missing", "the row must not end up looking changed when the write never took");
  assert.equal(document.querySelectorAll(".saved-toast").length, 0, "no 'Saved' toast for a blocked save");
  assert.equal(store.alerts.length, 1, "an error must be shown");
  assert.match(store.alerts[0], /didn't take effect/i);
});

test("block-detail.html: Undo on a document status toast refuses and shows an error if someone else changed it in the meantime", async () => {
  const store = makeStore({ docs: [{ id: "d1", block_id: "block1", title: "NHBC Certificate", status: "missing", is_custom: false, file_url: null, file_name: null }] });
  const { document } = await runBlockDetail(store);
  await wait(40);

  const select = document.querySelector('select.status-select[data-doc-id="d1"]');
  select.value = "approved_final";
  fireEvent(select, "change");
  await wait(30);
  assert.equal(store.docs[0].status, "approved_final");

  store.docs[0].status = "draft_received";

  const undoBtn = document.querySelector(".saved-toast button");
  fireEvent(undoBtn, "click");
  await wait(30);

  assert.equal(store.docs[0].status, "draft_received");
  assert.equal(store.alerts.length, 1);
  assert.match(store.alerts[0], /someone else has already changed/i);
});
