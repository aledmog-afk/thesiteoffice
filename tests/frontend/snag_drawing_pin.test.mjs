// v87/v89: snag-list-edit.html's "Drawing Pin" section — placing a pin
// on a drawing when raising OR editing a snag. app.js's own
// drawing_pins helpers (getProjectDrawings, getSnagDrawingPin,
// getDrawing, createDrawingPin) are already proven against a real
// database with real RLS in tests/database/v74_drawing_pins.test.mjs —
// mocked here so this file can focus purely on what the PAGE does:
// which drawing(s) it offers by default (plot-list vs general-list,
// with or without the item's own plot tag), that tapping + Save Pin
// calls createDrawingPin with the right snag id and coordinates on
// Edit, that a brand-new item's tap only STAGES a pin (v89 — no
// snag_items.id exists yet for the FK) and is only turned into a real
// pin once the new item is actually saved, and that an already-pinned
// snag shows read-only status rather than a second picker (v74 has no
// "move a pin" policy).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";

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

function makeSupabase(store) {
  return {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    rpc: async (name) => {
      if (name === "get_project_members") return { data: [], error: null };
      if (name === "get_my_role") return { data: "owner", error: null };
      if (name === "get_project_parties") return { data: null, error: { code: "PGRST202", message: "Could not find the function" } };
      return { data: null, error: null };
    },
    from(table) {
      const api = {
        select() { return api; },
        eq(col, val) { api._eq = { ...api._eq, [col]: val }; return api; },
        neq() { return api; },
        order() { return api; },
        in() { return api; },
        // v89: snagForm's submit on a brand-new item does
        // .insert(payload).select("id").single() to get the new row's
        // id back (needed for the deferred pin's FK) — mirrors the
        // exact chain snag_room_dropdown.test.mjs's own mock uses.
        insert(payload) {
          store.inserted = payload;
          return { select: () => ({ single: async () => ({ data: { id: store.newSnagId || "newsnag1" }, error: null }) }) };
        },
        single: async () => (table === "snag_lists" ? { data: store.snagList, error: null } : { data: null, error: null }),
        then(resolve) {
          if (table === "snag_items") return resolve({ data: store.snags, error: null });
          if (table === "plots") return resolve({ data: store.plots || [], error: null });
          resolve({ data: [], error: null });
        },
      };
      return api;
    },
  };
}

function plotSpecificList(plotId = "plotA") {
  return { id: "list1", project_id: "p1", plot_id: plotId, title: "Plot 5", projects: { id: "p1", name: "Test Site" }, plots: { id: plotId, plot_number: "5" } };
}
function generalList() {
  return { id: "list1", project_id: "p1", plot_id: null, title: "Site Walk", projects: { id: "p1", name: "Test Site" }, plots: null };
}

function drawing({ id, scope, plotId = null, blockId = null, storey = null, title, hasPage = true }) {
  return { id, scope, plot_id: plotId, block_id: blockId, storey, title, current_page: hasPage ? { id: `page-${id}`, image_url: `path/to/${id}.jpg` } : null };
}

async function run(store, overrides = {}) {
  return runPage(HTML, extractScript(HTML), {
    __url: "https://example.com/snag-list-edit.html?id=list1",
    supabase: makeSupabase(store),
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "list1",
    escapeHtml: (s) => String(s ?? ""),
    formatDate: (d) => d || "",
    showError: (el, err) => { el.textContent = err?.message || String(err); },
    clearError: (el) => { el.textContent = ""; },
    uploadImage: async () => "",
    todayISO: () => "2026-01-01",
    comparePlotNumbers: (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }),
    SNAG_PRIORITIES, SNAG_PRIORITY_LABEL, SNAG_PRIORITY_BADGE, SNAG_STATUS_LABEL, SNAG_STATUS_BADGE, SNAG_ROOMS, SNAG_TRADES, DRAWING_STOREYS,
    categoriseSnag: () => ({ overdue: false, dueToday: false, dueSoon: false, highPriority: false }),
    assignSnag: async () => {}, verifySnag: async () => {}, unverifySnag: async () => {},
    completeSnagWithPhoto: async () => {}, closeSnagWithEvidence: async () => {},
    submitSnagForReview: async () => {}, approveSnagReview: async () => {}, rejectSnagReview: async () => {},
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
    createDrawingPin: overrides.createDrawingPin || (async () => "pin1"),
    getSitePhotoUrl: overrides.getSitePhotoUrl || (async (ref) => `https://signed.example/${ref}?token=t`),
  });
}

test("Drawing Pin: v89 — shown while adding a brand-new item too, when pinnable drawings exist; Save Pin is hidden since the pin saves together with the item", async () => {
  const store = { snagList: plotSpecificList(), snags: [] };
  const { document } = await run(store, {
    getProjectDrawings: async () => [drawing({ id: "dGF", scope: "plot_storey", plotId: "plotA", storey: "GF", title: "Plot 5" })],
  });
  await wait(30);
  document.getElementById("newSnagBtn").click();
  await wait(10);

  assert.equal(document.getElementById("pinWrap").style.display, "block");
  assert.equal(document.getElementById("pinPicker").style.display, "block");
  assert.equal(document.getElementById("noDrawingsHint").style.display, "none");
  assert.equal(document.getElementById("savePinBtn").style.display, "none", "Save Pin has no role while adding — the tap is staged and saved together with the new item");
  const options = [...document.getElementById("pinDrawingSelect").options];
  assert.equal(options.length, 1);
  assert.equal(options[0].value, "dGF");
});

test("Drawing Pin: v89 — adding a brand-new item with no pinnable drawings at all shows the same graceful hint as editing", async () => {
  const store = { snagList: plotSpecificList(), snags: [] };
  const { document } = await run(store, { getProjectDrawings: async () => [] });
  await wait(30);
  document.getElementById("newSnagBtn").click();
  await wait(10);

  assert.equal(document.getElementById("noDrawingsHint").style.display, "block");
  assert.equal(document.getElementById("pinPicker").style.display, "none");
});

test("Drawing Pin: v89 — tapping while adding only stages the pin; createDrawingPin is never called until the item is actually saved", async () => {
  const store = { snagList: plotSpecificList(), snags: [] };
  const calls = [];
  const { document, window } = await run(store, {
    getProjectDrawings: async () => [drawing({ id: "dGF", scope: "plot_storey", plotId: "plotA", storey: "GF", title: "Plot 5" })],
    createDrawingPin: async (...args) => { calls.push(args); return "newpin"; },
  });
  await wait(30);
  document.getElementById("newSnagBtn").click();
  await wait(10);

  const img = document.getElementById("pinCanvasImg");
  img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
  document.getElementById("pinCanvas").dispatchEvent(new window.MouseEvent("click", { bubbles: true, clientX: 100, clientY: 25 }));
  await wait(10);

  assert.equal(calls.length, 0, "a tap while adding must never call createDrawingPin directly");
});

test("Drawing Pin: v89 — saving a brand-new item with a staged pin creates it afterward, using the new snag's real id and the selected drawing", async () => {
  const store = { snagList: plotSpecificList(), snags: [], newSnagId: "newsnag1" };
  const calls = [];
  const { document, window } = await run(store, {
    getProjectDrawings: async () => [drawing({ id: "dGF", scope: "plot_storey", plotId: "plotA", storey: "GF", title: "Plot 5" })],
    createDrawingPin: async (pageId, x, y, owner, drawingId) => { calls.push({ pageId, x, y, owner, drawingId }); return "newpin"; },
  });
  await wait(30);
  document.getElementById("newSnagBtn").click();
  await wait(10);

  const img = document.getElementById("pinCanvasImg");
  img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
  document.getElementById("pinCanvas").dispatchEvent(new window.MouseEvent("click", { bubbles: true, clientX: 100, clientY: 25 }));
  await wait(10);

  document.getElementById("location").value = "Kitchen";
  document.getElementById("description").value = "Crack in wall";
  fireEvent(document.getElementById("snagForm"), "submit");
  await wait(30);

  assert.equal(calls.length, 1, "createDrawingPin must fire exactly once, after the snag was created");
  assert.equal(calls[0].pageId, "page-dGF");
  assert.equal(calls[0].owner.snagItemId, "newsnag1", "must use the id the insert actually returned, not a stale/empty editingId");
  assert.equal(calls[0].drawingId, "dGF");
  assert.equal(calls[0].x, 50, "100/200 width = 50%");
  assert.equal(calls[0].y, 25, "25/100 height = 25%");
});

test("Drawing Pin: v89 — saving a brand-new item with nothing tapped never calls createDrawingPin at all", async () => {
  const store = { snagList: plotSpecificList(), snags: [], newSnagId: "newsnag2" };
  const calls = [];
  const { document } = await run(store, {
    getProjectDrawings: async () => [drawing({ id: "dGF", scope: "plot_storey", plotId: "plotA", storey: "GF", title: "Plot 5" })],
    createDrawingPin: async (...args) => { calls.push(args); return "newpin"; },
  });
  await wait(30);
  document.getElementById("newSnagBtn").click();
  await wait(10);

  document.getElementById("location").value = "Kitchen";
  document.getElementById("description").value = "No pin on this one";
  fireEvent(document.getElementById("snagForm"), "submit");
  await wait(30);

  assert.equal(calls.length, 0, "no tap, no pin — createDrawingPin must not be called just because drawings exist");
});

test("Drawing Pin: v89 — a pin failure after a successful add is reported but never blocks the snag from being saved", async () => {
  const store = { snagList: plotSpecificList(), snags: [], newSnagId: "newsnag3" };
  const alerts = [];
  const { document, window } = await run(store, {
    getProjectDrawings: async () => [drawing({ id: "dGF", scope: "plot_storey", plotId: "plotA", storey: "GF", title: "Plot 5" })],
    createDrawingPin: async () => { throw new Error("permission denied for table drawing_pins"); },
    alert: (msg) => alerts.push(msg),
  });
  await wait(30);
  document.getElementById("newSnagBtn").click();
  await wait(10);

  const img = document.getElementById("pinCanvasImg");
  img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
  document.getElementById("pinCanvas").dispatchEvent(new window.MouseEvent("click", { bubbles: true, clientX: 100, clientY: 25 }));
  await wait(10);

  document.getElementById("location").value = "Kitchen";
  document.getElementById("description").value = "Crack in wall";
  fireEvent(document.getElementById("snagForm"), "submit");
  await wait(30);

  assert.equal(document.getElementById("errorBox").textContent, "", "the primary save succeeded — showError must not fire for a pin-only failure");
  assert.equal(alerts.length, 1, "the pin failure must still be surfaced, just not as a blocking form error");
  assert.match(alerts[0], /pin couldn't be placed/);
  assert.equal(document.getElementById("snagCard").style.display, "none", "the form must still close — the snag itself was saved successfully");
});

test("Drawing Pin: a plot-specific list with exactly one storey drawing auto-selects it", async () => {
  const snag = { id: "s1", item_no: 1, location: "Kitchen", description: "Crack in wall", priority: "medium", status: "open" };
  const store = { snagList: plotSpecificList(), snags: [snag] };
  const { document, window } = await run(store, {
    getProjectDrawings: async () => [drawing({ id: "dGF", scope: "plot_storey", plotId: "plotA", storey: "GF", title: "Plot 5" })],
  });
  await wait(30);
  await window.editSnag("s1");
  await wait(30);

  assert.equal(document.getElementById("pinWrap").style.display, "block");
  assert.equal(document.getElementById("pinPicker").style.display, "block");
  assert.equal(document.getElementById("noDrawingsHint").style.display, "none");
  const options = [...document.getElementById("pinDrawingSelect").options];
  assert.equal(options.length, 1);
  assert.equal(options[0].value, "dGF");
  assert.equal(document.getElementById("pinCanvasImg").src.includes("dGF"), true, "the auto-selected drawing's image must already be showing");
});

test("Drawing Pin: a plot-specific list with multiple storeys offers a storey picker, all under 'This plot', with the site drawing under 'Site-wide'", async () => {
  const snag = { id: "s1", item_no: 1, location: "Kitchen", description: "Crack in wall", priority: "medium", status: "open" };
  const store = { snagList: plotSpecificList(), snags: [snag] };
  const { document, window } = await run(store, {
    getProjectDrawings: async () => [
      drawing({ id: "dGF", scope: "plot_storey", plotId: "plotA", storey: "GF", title: "Plot 5" }),
      drawing({ id: "dFF", scope: "plot_storey", plotId: "plotA", storey: "FF", title: "Plot 5" }),
      drawing({ id: "dSite", scope: "site", title: "Site Layout" }), // covers every plot — offered, but after the plot's own
      drawing({ id: "dOther", scope: "plot_storey", plotId: "plotZ", storey: "GF", title: "Plot 99" }), // another plot — never offered
    ],
  });
  await wait(30);
  await window.editSnag("s1");
  await wait(30);

  const select = document.getElementById("pinDrawingSelect");
  const thisPlotGroup = [...select.querySelectorAll("optgroup")].find((g) => g.label === "This plot");
  assert.ok(thisPlotGroup, "a 'This plot' group must exist");
  assert.deepEqual([...thisPlotGroup.querySelectorAll("option")].map((o) => o.value).sort(), ["dFF", "dGF"]);
  const siteGroup = [...select.querySelectorAll("optgroup")].find((g) => g.label === "Site-wide");
  assert.ok(siteGroup, "the site drawing must still be offered, just not preferred");
  assert.deepEqual([...siteGroup.querySelectorAll("option")].map((o) => o.value), ["dSite"]);
  assert.ok(![...select.options].some((o) => o.value === "dOther"), "another plot's drawing must never be offered");
  assert.equal(select.querySelectorAll("optgroup[label='Other drawings']").length, 0);
});

test("Drawing Pin: general list, item has its own plot tag — offers only that plot's drawings, never another plot's", async () => {
  const snag = { id: "s1", item_no: 1, location: "External", description: "Fence damaged", priority: "medium", status: "open", plot_id: "plotB" };
  const store = { snagList: generalList(), snags: [snag] };
  const { document, window } = await run(store, {
    getProjectDrawings: async () => [
      drawing({ id: "dPlotB", scope: "plot_storey", plotId: "plotB", storey: "GF", title: "Plot 9" }),
      drawing({ id: "dPlotC", scope: "plot_storey", plotId: "plotC", storey: "GF", title: "Plot 10" }),
    ],
  });
  await wait(30);
  await window.editSnag("s1");
  await wait(30);

  const select = document.getElementById("pinDrawingSelect");
  const thisPlotGroup = [...select.querySelectorAll("optgroup")].find((g) => g.label === "This plot");
  assert.deepEqual([...thisPlotGroup.querySelectorAll("option")].map((o) => o.value), ["dPlotB"]);
  assert.deepEqual([...select.options].map((o) => o.value), ["dPlotB"], "a different plot's drawing must not be offered");
});

test("Drawing Pin: general list, item has no plot tag at all — offers the site-wide drawing only, with no 'This plot' group", async () => {
  const snag = { id: "s1", item_no: 1, location: "External", description: "General site issue", priority: "medium", status: "open", plot_id: null };
  const store = { snagList: generalList(), snags: [snag] };
  const { document, window } = await run(store, {
    getProjectDrawings: async () => [
      drawing({ id: "dSite", scope: "site", title: "Site Layout" }),
      drawing({ id: "dPlot1", scope: "plot_storey", plotId: "plot1", storey: "GF", title: "Plot 1" }),
    ],
  });
  await wait(30);
  await window.editSnag("s1");
  await wait(30);

  const select = document.getElementById("pinDrawingSelect");
  assert.equal(select.querySelectorAll("optgroup[label='This plot']").length, 0);
  assert.deepEqual([...select.querySelectorAll("option")].map((o) => o.value), ["dSite"]);
});

test("Drawing Pin: no drawings uploaded for the project at all — shows the graceful hint, not an error", async () => {
  const snag = { id: "s1", item_no: 1, location: "Kitchen", description: "Crack in wall", priority: "medium", status: "open" };
  const store = { snagList: plotSpecificList(), snags: [snag] };
  const { document, window } = await run(store, { getProjectDrawings: async () => [] });
  await wait(30);
  await window.editSnag("s1");
  await wait(30);

  assert.equal(document.getElementById("noDrawingsHint").style.display, "block");
  assert.equal(document.getElementById("pinPicker").style.display, "none");
  assert.equal(document.getElementById("errorBox").textContent, "");
});

test("Drawing Pin: tapping the drawing then Save Pin calls createDrawingPin with this snag's id and the tapped coordinates", async () => {
  const snag = { id: "s1", item_no: 1, location: "Kitchen", description: "Crack in wall", priority: "medium", status: "open" };
  const store = { snagList: plotSpecificList(), snags: [snag] };
  const calls = [];
  const { document, window } = await run(store, {
    getProjectDrawings: async () => [drawing({ id: "dGF", scope: "plot_storey", plotId: "plotA", storey: "GF", title: "Plot 5" })],
    createDrawingPin: async (pageId, x, y, owner, drawingId) => { calls.push({ pageId, x, y, owner, drawingId }); return "newpin"; },
  });
  await wait(30);
  await window.editSnag("s1");
  await wait(30);

  const img = document.getElementById("pinCanvasImg");
  img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
  const saveBtn = document.getElementById("savePinBtn");
  assert.equal(saveBtn.disabled, true, "Save Pin must start disabled — nothing tapped yet");

  document.getElementById("pinCanvas").dispatchEvent(new window.MouseEvent("click", { bubbles: true, clientX: 100, clientY: 25 }));
  await wait(10);
  assert.equal(saveBtn.disabled, false, "a valid tap must enable Save Pin");

  saveBtn.click();
  await wait(30);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].pageId, "page-dGF");
  assert.equal(calls[0].x, 50, "100/200 width = 50%");
  assert.equal(calls[0].y, 25, "25/100 height = 25%");
  assert.equal(calls[0].owner.snagItemId, "s1");
  assert.equal(calls[0].drawingId, "dGF", "the drawing the user actually selected must be passed through, not inferred from the page");
});

test("Drawing Pin: an already-pinned snag shows read-only pinned status, never a second picker", async () => {
  const snag = { id: "s1", item_no: 1, location: "Kitchen", description: "Crack in wall", priority: "medium", status: "open" };
  const store = { snagList: plotSpecificList(), snags: [snag] };
  const { document, window } = await run(store, {
    getProjectDrawings: async () => [drawing({ id: "dGF", scope: "plot_storey", plotId: "plotA", storey: "GF", title: "Plot 5" })],
    getSnagDrawingPin: async (id) => (id === "s1" ? { id: "pinX", x_pct: 50, y_pct: 50, drawing_page_id: "page-dGF", drawing_id: "dGF" } : null),
    getDrawing: async (id) => (id === "dGF" ? { id: "dGF", title: "Plot 5" } : null),
  });
  await wait(30);
  await window.editSnag("s1");
  await wait(30);

  assert.match(document.getElementById("pinStatus").textContent, /Pinned on Plot 5/);
  assert.equal(document.getElementById("pinPicker").style.display, "none", "an already-pinned snag must not offer a new pin picker — v74 has no move/replace policy");
});

// v109: a plot with no drawings of its own must never preselect another
// plot's drawing — the default is a "No drawings for this plot" option,
// with other drawings still listed under "Other drawings" to pick by hand.
test("Drawing Pin (batch A): plot-specific list whose plot has no drawings, and only other plots do — shows 'No drawings for this plot yet.', never another plot's drawing", async () => {
  const snag = { id: "s1", item_no: 1, location: "Kitchen", description: "Crack in wall", priority: "medium", status: "open" };
  const store = { snagList: plotSpecificList("plot13"), snags: [snag] };
  const signed = [];
  const { document, window } = await run(store, {
    getProjectDrawings: async () => [
      drawing({ id: "dPlot1", scope: "plot_storey", plotId: "plot1", storey: "GF", title: "Plot 1" }),
      drawing({ id: "dPlot2", scope: "plot_storey", plotId: "plot2", storey: "FF", title: "Plot 2" }),
    ],
    getSitePhotoUrl: async (ref) => { signed.push(ref); return `https://signed.example/${ref}`; },
  });
  await wait(30);
  await window.editSnag("s1");
  await wait(30);

  assert.equal(document.getElementById("pinPicker").style.display, "none", "nothing to choose from, so no picker");
  assert.equal(document.getElementById("noDrawingsHint").style.display, "block");
  assert.equal(document.getElementById("noDrawingsHint").textContent, "No drawings for this plot yet.");
  assert.equal([...document.getElementById("pinDrawingSelect").options].some((o) => o.value === "dPlot1" || o.value === "dPlot2"), false);
  assert.equal(document.getElementById("pinCanvasImg").hasAttribute("src"), false, "no other plot's drawing may be shown");
  assert.deepEqual(signed, []);
});

test("Drawing Pin (batch A): a plot with no drawings of its own still offers the site-wide drawing, with 'No drawings for this plot' preselected", async () => {
  const snag = { id: "s1", item_no: 1, location: "Kitchen", description: "Crack in wall", priority: "medium", status: "open" };
  const store = { snagList: plotSpecificList("plot13"), snags: [snag] };
  const signed = [];
  const { document, window } = await run(store, {
    getProjectDrawings: async () => [
      drawing({ id: "dPlot1", scope: "plot_storey", plotId: "plot1", storey: "GF", title: "Plot 1" }),
      drawing({ id: "dSite", scope: "site", title: "Site Layout" }),
    ],
    getSitePhotoUrl: async (ref) => { signed.push(ref); return `https://signed.example/${ref}`; },
  });
  await wait(30);
  await window.editSnag("s1");
  await wait(30);

  const select = document.getElementById("pinDrawingSelect");
  assert.equal(document.getElementById("pinPicker").style.display, "block");
  assert.equal(select.value, "", "no drawing may be preselected");
  assert.equal(select.selectedOptions[0].textContent, "No drawings for this plot");
  assert.deepEqual([...select.options].map((o) => o.value), ["", "dSite"], "only the site-wide drawing, never Plot 1's");
  assert.equal(document.getElementById("pinCanvasImg").hasAttribute("src"), false);
  assert.deepEqual(signed, []);

  document.getElementById("pinCanvas").dispatchEvent(new window.MouseEvent("click", { bubbles: true, clientX: 5, clientY: 5 }));
  assert.equal(document.getElementById("savePinBtn").disabled, true, "nothing to pin on until a drawing is chosen");

  select.value = "dSite";
  fireEvent(select, "change");
  await wait(10);
  assert.equal(document.getElementById("pinCanvasImg").getAttribute("src"), "https://signed.example/path/to/dSite.jpg");
});

test("Drawing Pin (batch A): a plot in a block is offered its block's storey drawings too, but not another block's", async () => {
  const snag = { id: "s1", item_no: 1, location: "Hall", description: "Scuff", priority: "low", status: "open" };
  const list = plotSpecificList("plotF1");
  list.plots.block_id = "blockA";
  const store = { snagList: list, snags: [snag] };
  const { document, window } = await run(store, {
    getProjectDrawings: async () => [
      drawing({ id: "dBlockA", scope: "block_storey", blockId: "blockA", storey: "GF", title: "Block A" }),
      drawing({ id: "dBlockB", scope: "block_storey", blockId: "blockB", storey: "GF", title: "Block B" }),
    ],
  });
  await wait(30);
  await window.editSnag("s1");
  await wait(30);
  const select = document.getElementById("pinDrawingSelect");
  const blockGroup = select.querySelector("optgroup[label=\"This plot's block\"]");
  assert.ok(blockGroup);
  assert.deepEqual([...blockGroup.querySelectorAll("option")].map((o) => o.value), ["dBlockA"]);
  assert.ok(![...select.options].some((o) => o.value === "dBlockB"), "another block's drawing must not be offered");
});

test("Drawing Pin (batch A): general list — changing the item's plot while adding re-filters the drawings to the new plot", async () => {
  const store = { snagList: generalList(), snags: [], plots: [{ id: "plot1", plot_number: "1", block_id: null }, { id: "plot2", plot_number: "2", block_id: null }] };
  const { document } = await run(store, {
    getProjectDrawings: async () => [
      drawing({ id: "dPlot1", scope: "plot_storey", plotId: "plot1", storey: "GF", title: "Plot 1" }),
      drawing({ id: "dPlot2", scope: "plot_storey", plotId: "plot2", storey: "GF", title: "Plot 2" }),
    ],
  });
  await wait(30);
  document.getElementById("newSnagBtn").click();
  await wait(10);
  assert.equal(document.getElementById("noDrawingsHint").style.display, "block", "no plot chosen yet and no site drawing");
  const itemPlot = document.getElementById("itemPlot");
  itemPlot.value = "plot2";
  fireEvent(itemPlot, "change");
  await wait(10);
  assert.equal(document.getElementById("pinPicker").style.display, "block");
  assert.deepEqual([...document.getElementById("pinDrawingSelect").options].map((o) => o.value), ["dPlot2"]);
  itemPlot.value = "plot1";
  fireEvent(itemPlot, "change");
  await wait(10);
  assert.deepEqual([...document.getElementById("pinDrawingSelect").options].map((o) => o.value), ["dPlot1"]);
});

test("Drawing Pin (v109): adding to a plot with no drawings doesn't stage a pin on another plot's drawing", async () => {
  const store = { snagList: plotSpecificList("plot13"), snags: [] };
  const created = [];
  const { document } = await run(store, {
    getProjectDrawings: async () => [drawing({ id: "dPlot1", scope: "plot_storey", plotId: "plot1", storey: "GF", title: "Plot 1" })],
    createDrawingPin: async (...args) => { created.push(args); return "pin1"; },
  });
  await wait(30);
  document.getElementById("newSnagBtn").click();
  await wait(10);
  assert.equal(document.getElementById("noDrawingsHint").textContent, "No drawings for this plot yet.");
  assert.equal(document.getElementById("pinPicker").style.display, "none");
  assert.equal([...document.getElementById("pinDrawingSelect").options].some((o) => o.value === "dPlot1"), false);
  assert.equal(document.getElementById("pinCanvasImg").hasAttribute("src"), false);
});

test("Drawing Pin (v109): a plot that has its own drawing still preselects it, shown through its signed URL, never the bare storage key", async () => {
  const key = "drawings/11111111-2222-3333-4444-555555555555/uploads/66666666-7777-8888-9999-000000000000/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.webp";
  const snag = { id: "s1", item_no: 1, location: "Kitchen", description: "Crack in wall", priority: "medium", status: "open" };
  const store = { snagList: plotSpecificList(), snags: [snag] };
  const d = drawing({ id: "dGF", scope: "plot_storey", plotId: "plotA", storey: "GF", title: "Plot 5" });
  d.current_page.image_url = key;
  let resolveSign;
  const { document, window } = await run(store, {
    getProjectDrawings: async () => [d],
    getSitePhotoUrl: (ref) => new Promise((r) => { resolveSign = () => r(`https://signed.example/sign/${ref}?token=t`); }),
  });
  await wait(30);
  const img = document.getElementById("pinCanvasImg");
  const seen = [];
  new window.MutationObserver(() => seen.push(img.getAttribute("src"))).observe(img, { attributes: true, attributeFilter: ["src"] });
  await window.editSnag("s1");
  await wait(20);

  assert.equal(document.getElementById("pinDrawingSelect").value, "dGF", "the plot's own drawing is still preselected");
  assert.equal(img.hasAttribute("src"), false, "no src at all until the signed URL is ready");
  resolveSign();
  await wait(10);
  assert.equal(img.getAttribute("src"), `https://signed.example/sign/${key}?token=t`);
  assert.ok(!seen.includes(key), "the bare storage key must never be put in src");
});

test("Drawing Pin (v109): if the drawing can't be signed, the canvas shows nothing rather than the bare key", async () => {
  const snag = { id: "s1", item_no: 1, location: "Kitchen", description: "Crack in wall", priority: "medium", status: "open" };
  const store = { snagList: plotSpecificList(), snags: [snag] };
  const { document, window } = await run(store, {
    getProjectDrawings: async () => [drawing({ id: "dGF", scope: "plot_storey", plotId: "plotA", storey: "GF", title: "Plot 5" })],
    getSitePhotoUrl: async () => null,
  });
  await wait(30);
  await window.editSnag("s1");
  await wait(30);
  assert.equal(document.getElementById("pinCanvasImg").hasAttribute("src"), false);
});
