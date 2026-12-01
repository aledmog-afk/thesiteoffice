// v112: block snag lists in the UI. Runs each page's real inline script
// under jsdom with a mocked supabase; app.js's real drawingCoversPlot()
// and blockSnagLabel() come from the harness defaults.
//   - snagging.html offers each block as "Flats 14-19 (Plots 14–19)" and
//     makes the block's one list on first open;
//   - snag-list-edit.html titles a block list by its block, limits the
//     item Plot dropdown to the block's plots ("Whole block" = none), and
//     pins on the block's drawings + the site drawing (plus a tagged
//     plot's own drawings);
//   - drawing-view.html offers a block drawing's block list;
//   - snag-list-view.html (the PDF) and snagging-report.html show the
//     block name and each item's plot.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, wait, loadBlockSnagLabel } from "../lib/jsdom-harness.mjs";

const page = (name) => new URL(`../../tracker/${name}`, import.meta.url).pathname;
const APP_JS = fs.readFileSync(page("js/app.js"), "utf8");
function extractConst(name) {
  const m = APP_JS.match(new RegExp(`(?:export )?const ${name} = [\\s\\S]*?;\\n`));
  assert.ok(m, `${name} not found in app.js`);
  return new Function(`${m[0].replace(/^export /, "")} return ${name};`)();
}
const drawingCoversPlot = (() => {
  const m = APP_JS.match(/export function drawingCoversPlot\([\s\S]*?\n\}/);
  return new Function(`${m[0].replace(/^export /, "")} return drawingCoversPlot;`)();
})();
const comparePlotNumbers = (() => {
  const m = APP_JS.match(/export function comparePlotNumbers\([\s\S]*?\n\}/);
  return new Function(`${m[0].replace(/^export /, "")} return comparePlotNumbers;`)();
})();
const blockSnagLabel = loadBlockSnagLabel();

const PROJECT = "proj1";
const BLOCK = { id: "B1", block_name: "Flats 14-19", project_id: PROJECT, created_at: "2026-11-01T00:00:00Z" };
const BLOCK2 = { id: "B2", block_name: "Flats 1-2", project_id: PROJECT, created_at: "2026-11-01T00:00:00Z" };
const PLOTS = [
  ...["19", "14", "15", "16", "17", "18"].map((n) => ({ id: `p${n}`, plot_number: n, block_id: "B1", project_id: PROJECT, created_at: "2026-11-01T00:00:00Z" })),
  { id: "p1", plot_number: "1", block_id: "B2", project_id: PROJECT, created_at: "2026-11-01T00:00:00Z" },
  { id: "p20", plot_number: "Plot 20", block_id: null, project_id: PROJECT, created_at: "2026-11-01T00:00:00Z" },
];
const BLOCK_LIST = { id: "LB", project_id: PROJECT, plot_id: null, block_id: "B1", title: "Flats 14-19", created_at: "2026-12-01T10:00:00Z", party_id: null };

// A small PostgREST stand-in: per-table rows, honouring eq/is/or/in.
function makeSupabase(tables, log = {}) {
  log.inserts = [];
  return {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    rpc: async (name) => {
      if (name === "get_my_role") return { data: tables.__role || "owner", error: null };
      if (name === "get_project_members") return { data: [], error: null };
      return { data: null, error: { code: "PGRST202", message: "no such function" } };
    },
    from(table) {
      const f = { eq: {}, is: {}, neq: {}, or: null };
      const rows = () => {
        let r = (tables[table] || []).slice();
        for (const [k, v] of Object.entries(f.eq)) r = r.filter((x) => x[k] === v);
        for (const [k, v] of Object.entries(f.is)) r = r.filter((x) => (x[k] ?? null) === v);
        for (const [k, v] of Object.entries(f.neq)) r = r.filter((x) => x[k] !== v);
        if (f.or) {
          const parts = [...f.or.matchAll(/(\w+)\.in\.\(([^)]*)\)/g)].map((m) => [m[1], m[2].split(",")]);
          r = r.filter((s) => parts.some(([c, vals]) => vals.includes(s[c])));
        }
        return r;
      };
      const api = {
        select() { return api; },
        eq(c, v) { f.eq[c] = v; return api; }, is(c, v) { f.is[c] = v; return api; }, neq(c, v) { f.neq[c] = v; return api; },
        in() { return api; }, order() { return api; }, limit() { return api; }, ilike() { return api; }, not() { return api; },
        or(e) { f.or = e; return api; },
        insert(payload) {
          log.inserts.push({ table, payload });
          const row = { id: `new-${table}`, ...payload };
          return { select: () => ({ single: async () => ({ data: row, error: null }) }), then: (res) => res({ data: null, error: null }) };
        },
        update(payload) { log.update = { table, payload }; return { eq: async () => ({ error: null }) }; },
        single: async () => { const r = rows(); return r.length ? { data: r[0], error: null } : { data: null, error: { message: "not found" } }; },
        maybeSingle: async () => ({ data: rows()[0] || null, error: null }),
        then(resolve) { resolve({ data: rows(), error: null }); },
      };
      return api;
    },
  };
}

const common = {
  requireAuth: async () => ({ id: "u1" }), renderHeader: () => {},
  escapeHtml: (s) => String(s ?? ""), formatDate: (d) => d || "", todayISO: () => "2026-12-01",
  showError: (el, e) => { el.textContent = e?.message || String(e); }, clearError: (el) => { el.textContent = ""; },
  comparePlotNumbers, drawingCoversPlot, blockSnagLabel,
  categoriseSnag: () => ({ overdue: false, dueToday: false, dueSoon: false, highPriority: false }),
};

// ─── snagging.html ───────────────────────────────────────────────
async function runSnagging(tables, log = {}) {
  const loc = { href: "" };
  const { document, window } = await runPage(page("snagging.html"), extractScript(page("snagging.html")), {
    ...common, __url: `https://example.com/tracker/snagging.html?project=${PROJECT}`,
    getParam: () => PROJECT, supabase: makeSupabase(tables, log), alert: () => {}, prompt: () => null,
  });
  await wait(30);
  return { document, window, loc };
}

test("snagging.html: each block is offered as 'Flats 14-19 (Plots 14–19)' from its real plot numbers, and a block list isn't shown as a general list", async () => {
  const { document } = await runSnagging({
    projects: [{ id: PROJECT, name: "Tudor Inn" }], plots: PLOTS, blocks: [BLOCK, BLOCK2],
    snag_lists: [BLOCK_LIST, { id: "LG", project_id: PROJECT, plot_id: null, block_id: null, title: "Site walk", created_at: "2026-12-01T09:00:00Z" }],
    snag_items: [{ project_id: PROJECT, snag_list_id: "LB", status: "open", due_date: null }, { project_id: PROJECT, snag_list_id: "LB", status: "closed", due_date: null }],
  });
  assert.equal(document.getElementById("blockListsSection").style.display, "block");
  const rows = [...document.querySelectorAll("#blockListRows tr")];
  assert.deepEqual(rows.map((r) => r.querySelector("td").textContent.trim()), ["Flats 1-2 (Plot 1)", "Flats 14-19 (Plots 14–19)"]);
  const b1 = rows[1].querySelectorAll("td");
  assert.equal(b1[1].textContent.trim(), "1", "open count from the block list");
  assert.equal(b1[2].textContent.trim(), "1", "closed count from the block list");
  assert.match(rows[1].getAttribute("onclick"), /snag-list-edit\.html\?id=LB/, "a block with a list opens it");
  assert.match(rows[0].getAttribute("onclick"), /openBlockList\('B2'\)/, "a block without one makes it on first open");
  assert.deepEqual([...document.querySelectorAll("#generalListRows tr td strong")].map((e) => e.textContent), ["Site walk"]);
});

test("snagging.html: opening a block with no list yet creates its one list — block_id set, no plot, titled with the block's name", async () => {
  const log = {};
  const { window } = await runSnagging({ projects: [{ id: PROJECT, name: "Tudor Inn" }], plots: PLOTS, blocks: [BLOCK], snag_lists: [], snag_items: [] }, log);
  await window.openBlockList("B1");
  const ins = log.inserts.find((i) => i.table === "snag_lists");
  assert.deepEqual({ ...ins.payload, created_by: undefined }, { project_id: PROJECT, plot_id: null, block_id: "B1", title: "Flats 14-19", created_by: undefined });
});

test("snagging.html: a snagging-only member (can't read blocks) still sees an existing block list, by its title", async () => {
  const { document } = await runSnagging({ projects: [{ id: PROJECT, name: "Tudor Inn" }], plots: PLOTS, blocks: [], snag_lists: [BLOCK_LIST], snag_items: [] });
  const rows = [...document.querySelectorAll("#blockListRows tr")];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].querySelector("td").textContent.trim(), "Flats 14-19 (Plots 14–19)");
  assert.match(rows[0].getAttribute("onclick"), /id=LB/);
});

test("snagging.html: a site with no blocks shows no Blocks section", async () => {
  const { document } = await runSnagging({ projects: [{ id: PROJECT, name: "Site" }], plots: PLOTS.filter((p) => !p.block_id), blocks: [], snag_lists: [], snag_items: [] });
  assert.equal(document.getElementById("blockListsSection").style.display, "none");
});

// ─── snag-list-edit.html ─────────────────────────────────────────
const drawingRow = (id, scope, { plotId = null, blockId = null, storey = "GF", title = id } = {}) =>
  ({ id, scope, plot_id: plotId, block_id: blockId, storey, title, current_page: { id: `pg-${id}`, image_url: `drawings/${id}.webp` } });
const DRAWINGS = [
  drawingRow("dBlockGF", "block_storey", { blockId: "B1", title: "Flats 14-19 – GF" }),
  drawingRow("dBlockFF", "block_storey", { blockId: "B1", storey: "FF", title: "Flats 14-19 – FF" }),
  drawingRow("dBlock2", "block_storey", { blockId: "B2", title: "Flats 1-2 – GF" }),
  drawingRow("dPlot15", "plot_storey", { plotId: "p15", title: "Plot 15 – GF" }),
  drawingRow("dPlot20", "plot_storey", { plotId: "p20", title: "Plot 20 – GF" }),
  drawingRow("dSite", "site", { storey: null, title: "Site plan" }),
];

async function runEdit(tables, log = {}) {
  const { document, window } = await runPage(page("snag-list-edit.html"), extractScript(page("snag-list-edit.html")), {
    ...common, __url: "https://example.com/tracker/snag-list-edit.html?id=LB",
    getParam: () => "LB", supabase: makeSupabase(tables, log), uploadImage: async () => "",
    SNAG_PRIORITIES: extractConst("SNAG_PRIORITIES"), SNAG_PRIORITY_LABEL: extractConst("SNAG_PRIORITY_LABEL"), SNAG_PRIORITY_BADGE: extractConst("SNAG_PRIORITY_BADGE"),
    SNAG_STATUS_LABEL: extractConst("SNAG_STATUS_LABEL"), SNAG_STATUS_BADGE: extractConst("SNAG_STATUS_BADGE"), SNAG_ROOMS: extractConst("SNAG_ROOMS"), SNAG_TRADES: extractConst("SNAG_TRADES"), DRAWING_STOREYS: extractConst("DRAWING_STOREYS"),
    getOrgCustomTrades: async () => [], addOrgCustomTrade: async () => {}, getOrgCustomSnagDescriptions: async () => [], addOrgCustomSnagDescription: async () => {},
    assignSnag: async () => {}, verifySnag: async () => {}, unverifySnag: async () => {}, completeSnagWithPhoto: async () => {}, closeSnagWithEvidence: async () => {},
    submitSnagForReview: async () => {}, approveSnagReview: async () => {}, rejectSnagReview: async () => {},
    getSnagPhotos: async () => [], addSnagPhoto: async () => ({}), deleteSnagPhoto: async () => {}, getSnagCompletionPhotoCounts: async () => ({}),
    createActionFromSnag: async () => ({}), ACTION_STATUS_LABEL: {}, ACTION_STATUS_BADGE: {},
    saveFileToDevice: async () => ({}), deviceSavePhotoFilename: () => "", deviceSaveStatusLabel: () => "",
    alert: () => {}, confirm: () => true, prompt: () => "", moveSnagItemsToPlot: async () => {},
    getProjectDrawings: async () => DRAWINGS, getSnagDrawingPin: async () => null, getDrawing: async () => null, createDrawingPin: async () => "pin1",
    getSitePhotoUrl: async (r) => `https://signed.example/${r}?t=1`,
  });
  await wait(40);
  return { document, window };
}
const blockListRow = { ...BLOCK_LIST, projects: { id: PROJECT, name: "Tudor Inn", org_id: "org1" }, plots: null };
const editTables = (extra = {}) => ({
  snag_lists: [blockListRow], blocks: [BLOCK, BLOCK2], plots: PLOTS,
  snag_items: [
    { id: "s1", item_no: 1, snag_list_id: "LB", plot_id: null, location: "External", description: "Gutter joint", status: "open", priority: "medium", project_id: PROJECT },
    { id: "s2", item_no: 2, snag_list_id: "LB", plot_id: "p15", location: "Bedroom", description: "Window seal", status: "open", priority: "medium", project_id: PROJECT },
  ],
  ...extra,
});
const pinOptions = (document) => [...document.getElementById("pinDrawingSelect").options].map((o) => o.value).filter(Boolean);

test("snag-list-edit.html: a block list is titled by its block and plots, and lists each item's plot ('Whole block' when untagged)", async () => {
  const { document } = await runEdit(editTables());
  assert.equal(document.getElementById("listTitle").textContent, "Flats 14-19 (Plots 14–19) – Snag List");
  assert.match(document.getElementById("tableHead").textContent, /Plot/);
  const plotCells = [...document.querySelectorAll("#snagRows tr")].map((r) => r.querySelectorAll("td")[2].textContent.trim());
  assert.deepEqual(plotCells, ["Whole block", "15"]);
  assert.equal(document.getElementById("deleteListBtn").style.display, "inline-block");
  assert.equal(document.getElementById("moveToPlotBtn").style.display, "none", "Move to Plot is a plot-list action only");
});

test("snag-list-edit.html: a block list item's Plot dropdown offers only that block's plots, in order, plus 'Whole block'", async () => {
  const { document } = await runEdit(editTables());
  assert.equal(document.getElementById("plotFieldWrap").style.display, "block");
  const opts = [...document.getElementById("itemPlot").options].map((o) => [o.value, o.textContent]);
  assert.deepEqual(opts, [["", "Whole block"], ["p14", "14"], ["p15", "15"], ["p16", "16"], ["p17", "17"], ["p18", "18"], ["p19", "19"]]);
});

test("snag-list-edit.html: pinning a whole-block item offers the block's drawings and the site drawing only; tagging Plot 15 adds Plot 15's own drawing", async () => {
  const { document, window } = await runEdit(editTables());
  document.getElementById("newSnagBtn").click();
  await wait(20);
  assert.deepEqual(pinOptions(document), ["dBlockGF", "dBlockFF", "dSite"], "no other block's drawing, no plot's drawing");
  assert.deepEqual([...document.querySelectorAll("#pinDrawingSelect optgroup")].map((g) => g.label), ["This block", "Site-wide"]);
  const sel = document.getElementById("itemPlot");
  sel.value = "p15";
  sel.dispatchEvent(new window.Event("change", { bubbles: true }));
  await wait(20);
  assert.deepEqual(pinOptions(document), ["dPlot15", "dBlockGF", "dBlockFF", "dSite"]);
});

test("snag-list-edit.html: saving a block list item sends its plot tag (or null for the whole block)", async () => {
  const log = {};
  const { document, window } = await runEdit(editTables(), log);
  document.getElementById("newSnagBtn").click();
  await wait(20);
  document.getElementById("location").value = "Kitchen";
  document.getElementById("description").value = "Window seal";
  document.getElementById("itemPlot").value = "p16";
  document.getElementById("snagForm").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await wait(30);
  const ins = log.inserts.find((i) => i.table === "snag_items");
  assert.equal(ins.payload.plot_id, "p16");
  assert.equal(ins.payload.snag_list_id, "LB");
});

test("snag-list-edit.html: a member who can't read blocks still gets the block's name from the list title", async () => {
  const { document } = await runEdit(editTables({ blocks: [] }));
  assert.equal(document.getElementById("listTitle").textContent, "Flats 14-19 (Plots 14–19) – Snag List");
});

// ─── drawing-view.html ───────────────────────────────────────────
async function openPanel(drawing, lists, snags) {
  const body = extractScript(page("drawing-view.html")).replace(/^\s*import\s*\{[\s\S]*?\}\s*from\s*"[^"]+";\s*$/m, "");
  const { document, window } = await runPage(page("drawing-view.html"), body, {
    ...common, __url: `https://example.com/tracker/drawing-view.html?id=${drawing.id}`,
    formatDateTime: (d) => d || "", getParam: () => drawing.id, uploadImage: async () => "",
    SNAG_PRIORITY_LABEL: {}, SNAG_PRIORITY_BADGE: {}, SNAG_STATUS_LABEL: {}, SNAG_STATUS_BADGE: {},
    supabase: makeSupabase({ plots: PLOTS, snag_lists: lists, snag_items: snags, projects: [{ id: PROJECT, name: "Tudor Inn" }] }),
    getDrawing: async () => drawing, getDrawingRevisionHistory: async () => [], getDrawingPins: async () => [],
    createDrawingPin: async () => "pin1", uploadAndRasterizeDrawing: async () => ({ pages: [] }), assignDrawingPage: async () => {},
    DRAWING_STOREYS: extractConst("DRAWING_STOREYS"),
    getSitePhotoUrl: async (r) => `https://signed/${r}`, getSitePhotoUrls: async (refs) => new Map(refs.map((r) => [r, `https://signed/${r}`])),
  });
  await wait(20);
  window.HTMLElement.prototype.scrollIntoView = () => {};
  document.getElementById("drawingImg").getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 });
  document.getElementById("canvas").dispatchEvent(new window.MouseEvent("click", { bubbles: true, clientX: 40, clientY: 40 }));
  await wait(40);
  const opts = (id) => [...document.getElementById(id).options].map((o) => o.value);
  return { lists: opts("snagList"), snags: opts("snagExisting").filter(Boolean) };
}
const VIEW_LISTS = [
  BLOCK_LIST,
  { id: "L15", project_id: PROJECT, plot_id: "p15", block_id: null, title: "15" },
  { id: "L20", project_id: PROJECT, plot_id: "p20", block_id: null, title: "Plot 20" },
  { id: "LB2", project_id: PROJECT, plot_id: null, block_id: "B2", title: "Flats 1-2" },
];
const VIEW_SNAGS = [
  { id: "sb0", project_id: PROJECT, status: "open", snag_list_id: "LB", plot_id: null, location: "Whole block", description: "x" },
  { id: "sb15", project_id: PROJECT, status: "open", snag_list_id: "LB", plot_id: "p15", location: "Block, plot 15", description: "x" },
  { id: "s15", project_id: PROJECT, status: "open", snag_list_id: "L15", plot_id: null, location: "Plot 15 list", description: "x" },
  { id: "s20", project_id: PROJECT, status: "open", snag_list_id: "L20", plot_id: null, location: "Plot 20 list", description: "x" },
  { id: "sb2", project_id: PROJECT, status: "open", snag_list_id: "LB2", plot_id: null, location: "Other block", description: "x" },
];
const pg = { id: "pg", image_url: "drawings/x.webp" };

test("drawing-view.html: a block drawing offers its block list (and that list's snags) alongside its plots' lists — not another block's", async () => {
  const { lists, snags } = await openPanel({ id: "dB", project_id: PROJECT, scope: "block_storey", block_id: "B1", plot_id: null, storey: "GF", title: "Flats 14-19 – GF", current_page: pg }, VIEW_LISTS, VIEW_SNAGS);
  assert.deepEqual(lists, ["LB", "L15"]);
  assert.deepEqual(snags.sort(), ["s15", "sb0", "sb15"]);
});

test("drawing-view.html: a plot drawing doesn't offer the block list, but does offer a block-list snag tagged to that plot", async () => {
  const { lists, snags } = await openPanel({ id: "dP", project_id: PROJECT, scope: "plot_storey", plot_id: "p15", block_id: null, storey: "GF", title: "Plot 15 – GF", current_page: pg }, VIEW_LISTS, VIEW_SNAGS);
  assert.deepEqual(lists, ["L15"]);
  assert.deepEqual(snags.sort(), ["s15", "sb15"]);
});

test("drawingCoversPlot (app.js): the whole-block scope (no plot, a block) is covered by that block's drawings and the site drawing only; #109 behaviour is unchanged", () => {
  assert.equal(drawingCoversPlot({ scope: "block_storey", block_id: "B1" }, null, "B1"), true);
  assert.equal(drawingCoversPlot({ scope: "block_storey", block_id: "B2" }, null, "B1"), false);
  assert.equal(drawingCoversPlot({ scope: "plot_storey", plot_id: "p15" }, null, "B1"), false);
  assert.equal(drawingCoversPlot({ scope: "site" }, null, "B1"), true);
  assert.equal(drawingCoversPlot({ scope: "block_storey", block_id: "B1" }, null, null), false, "no plot, no block → still only the site drawing");
  assert.equal(drawingCoversPlot({ scope: "block_storey", block_id: null }, null, null), false);
});

test("blockSnagLabel (app.js): consecutive, scattered, long and empty plot sets", () => {
  assert.equal(blockSnagLabel("Flats 14-19", ["19", "14", "15", "16", "17", "18"]), "Flats 14-19 (Plots 14–19)");
  assert.equal(blockSnagLabel("Block A", ["Plot 1", "Plot 3", "Plot 5"]), "Block A (Plots 1, 3, 5)");
  assert.equal(blockSnagLabel("Block 1", Array.from({ length: 22 }, (_, i) => `Plot ${i + 1}`)), "Block 1 (Plots 1–22)");
  assert.equal(blockSnagLabel("Block 2", Array.from({ length: 8 }, (_, i) => `Plot ${i * 2}`)), "Block 2 (8 plots)");
  assert.equal(blockSnagLabel("Block 3", ["7"]), "Block 3 (Plot 7)");
  assert.equal(blockSnagLabel("Block 4", []), "Block 4");
});

// ─── snag-list-view.html (the PDF) ───────────────────────────────
test("snag-list-view.html: a block list's sheet is headed by its block and plots, with a Plot column per item", async () => {
  const { document } = await runPage(page("snag-list-view.html"), extractScript(page("snag-list-view.html")), {
    ...common, __url: "https://example.com/tracker/snag-list-view.html?id=LB", getParam: () => "LB",
    getOrgLogoUrl: async () => null, isSnagOutstanding: (s) => s.status === "open",
    SNAG_STATUS_LABEL: { open: "Open" }, SNAG_STATUS_BADGE: { open: "badge-red" },
    getDrawingPinsForSnagItems: async () => [], buildPinnedDrawingsHtml: () => "", getSitePhotoUrls: async () => new Map(),
    supabase: makeSupabase(editTables()),
  });
  await wait(30);
  const doc = document.getElementById("doc");
  assert.equal(doc.querySelector("h1").textContent, "Flats 14-19 (Plots 14–19) – Snag List");
  assert.equal(document.title, "Tudor Inn - Flats 14-19 (Plots 14–19)");
  assert.deepEqual([...doc.querySelectorAll("thead th")].map((t) => t.textContent).slice(0, 2), ["#", "Plot"]);
  assert.deepEqual([...doc.querySelectorAll("tbody tr")].map((r) => r.querySelectorAll("td")[1].textContent.trim()), ["Whole block", "15"]);
});

// ─── snagging-report.html ────────────────────────────────────────
test("snagging-report.html: block-list rows read as the block's name, plus the item's plot when tagged", async () => {
  const items = [
    { id: "r1", item_no: 1, status: "open", plot_id: null, location: "Roof", description: "Ridge", raised_date: "2026-12-01", snag_lists: { title: "Flats 14-19", plot_id: null, block_id: "B1", plots: null }, project_id: PROJECT },
    { id: "r2", item_no: 2, status: "open", plot_id: "p15", location: "Bed", description: "Seal", raised_date: "2026-12-01", snag_lists: { title: "Flats 14-19", plot_id: null, block_id: "B1", plots: null }, project_id: PROJECT },
    { id: "r3", item_no: 1, status: "open", plot_id: null, location: "Hall", description: "Scuff", raised_date: "2026-12-01", snag_lists: { title: "Plot 20", plot_id: "p20", block_id: null, plots: { plot_number: "Plot 20" } }, project_id: PROJECT },
  ];
  const { document } = await runPage(page("snagging-report.html"), extractScript(page("snagging-report.html")), {
    ...common, __url: `https://example.com/tracker/snagging-report.html?project=${PROJECT}`, getParam: () => PROJECT,
    getOrgLogoUrl: async () => null, SNAG_STATUS_LABEL: { open: "Open" },
    getDrawingPinsForSnagItems: async () => [], buildPinnedDrawingsHtml: () => "", getSitePhotoUrls: async () => new Map(),
    supabase: makeSupabase({ projects: [{ id: PROJECT, name: "Tudor Inn" }], snag_items: items, blocks: [{ ...BLOCK, block_name: "Flats 14-19 (renamed)" }], plots: PLOTS }),
  });
  await wait(30);
  const labels = [...document.querySelectorAll("#doc tbody tr")].map((r) => r.querySelector("td").textContent.trim());
  assert.deepEqual(labels, ["Plot 20", "Flats 14-19 (renamed)", "Flats 14-19 (renamed) — Plot 15"]);
});
