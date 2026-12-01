// drawing-view.html's "new pin" panel only offers the snag lists and
// open snags the drawing actually covers — the same coverage rule as
// snag-list-edit.html's pin picker (#109), shared via app.js's
// drawingCoversPlot(): plot drawing → that plot, block drawing → the
// plots in its block, site drawing → everything. Runs the page's real
// inline script; app.js's real drawingCoversPlot() comes from the
// harness default.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, wait } from "../lib/jsdom-harness.mjs";

const VIEW_HTML = new URL("../../tracker/drawing-view.html", import.meta.url).pathname;
const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");
const DRAWING_STOREYS = (() => {
  const m = APP_JS.match(/export const DRAWING_STOREYS = [\s\S]*?;\n/);
  return new Function(`${m[0].replace(/^export /, "")} return DRAWING_STOREYS;`)();
})();
const drawingCoversPlot = (() => {
  const m = APP_JS.match(/export function drawingCoversPlot\([\s\S]*?\n\}/);
  assert.ok(m, "drawingCoversPlot not found in app.js");
  return new Function(`${m[0].replace(/^export /, "")} return drawingCoversPlot;`)();
})();

const PROJECT = "proj1";
// Block B1 holds plots p1 + p2; p3 is in block B2; p4 has no block.
const PLOTS = [
  { id: "p1", block_id: "B1" }, { id: "p2", block_id: "B1" },
  { id: "p3", block_id: "B2" }, { id: "p4", block_id: null },
];
const LISTS = [
  { id: "L1", title: "Plot 1", plot_id: "p1" }, { id: "L2", title: "Plot 2", plot_id: "p2" },
  { id: "L3", title: "Plot 3", plot_id: "p3" }, { id: "L4", title: "Plot 4", plot_id: "p4" },
  { id: "LG", title: "General / site-wide", plot_id: null },
];
const SNAGS = [
  { id: "s1", location: "Snag on plot 1", description: "x", plot_id: null, snag_list_id: "L1" },
  { id: "s2", location: "Snag on plot 2", description: "x", plot_id: null, snag_list_id: "L2" },
  { id: "s3", location: "Snag on plot 3", description: "x", plot_id: null, snag_list_id: "L3" },
  { id: "sg1", location: "General, tagged plot 1", description: "x", plot_id: "p1", snag_list_id: "LG" },
  { id: "sg0", location: "General, untagged", description: "x", plot_id: null, snag_list_id: "LG" },
];

function supabaseMock(log) {
  return {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    from(table) {
      const q = { table, eq: {}, or: null, limit: null };
      log.push(q);
      const api = {
        select() { return api; },
        eq(c, v) { q.eq[c] = v; return api; },
        neq() { return api; }, in() { return api; }, order() { return api; },
        or(expr) { q.or = expr; return api; },
        limit(n) { q.limit = n; return api; },
        single: async () => (table === "projects" ? { data: { id: PROJECT, name: "Red Dragon" }, error: null } : { data: null, error: null }),
        then(resolve) {
          if (table === "plots") return resolve({ data: PLOTS, error: null });
          if (table === "snag_lists") return resolve({ data: LISTS, error: null });
          if (table === "snag_items") {
            // Honour the server-side .or() narrowing the way PostgREST would.
            let rows = SNAGS;
            if (q.or) {
              const parts = [...q.or.matchAll(/(\w+)\.in\.\(([^)]*)\)/g)].map((m) => [m[1], m[2].split(",")]);
              rows = rows.filter((s) => parts.some(([col, vals]) => vals.includes(s[col])));
            }
            return resolve({ data: rows, error: null });
          }
          return resolve({ data: [], error: null });
        },
      };
      return api;
    },
  };
}

async function openPanel(drawing) {
  const log = [];
  const body = extractScript(VIEW_HTML).replace(/^\s*import\s*\{[\s\S]*?\}\s*from\s*"[^"]+";\s*$/m, "");
  const { document, window } = await runPage(VIEW_HTML, body, {
    __url: `https://example.com/tracker/drawing-view.html?id=${drawing.id}`,
    requireAuth: async () => ({ id: "u1" }), renderHeader: () => {},
    escapeHtml: (s) => String(s ?? ""), showError: (el, e) => { el.textContent = e?.message || String(e); }, clearError: (el) => { el.textContent = ""; },
    formatDate: (d) => d || "", formatDateTime: (d) => d || "", todayISO: () => "2026-12-01",
    getParam: () => drawing.id, uploadImage: async () => "",
    SNAG_PRIORITY_LABEL: {}, SNAG_PRIORITY_BADGE: {}, SNAG_STATUS_LABEL: {}, SNAG_STATUS_BADGE: {},
    supabase: supabaseMock(log),
    getDrawing: async () => drawing, getDrawingRevisionHistory: async () => [], getDrawingPins: async () => [],
    createDrawingPin: async () => "pin1", uploadAndRasterizeDrawing: async () => ({ pages: [] }), assignDrawingPage: async () => {},
    DRAWING_STOREYS, drawingCoversPlot,
    getSitePhotoUrl: async (r) => `https://signed/${r}`, getSitePhotoUrls: async (refs) => new Map(refs.map((r) => [r, `https://signed/${r}`])),
  });
  await wait(20);
  window.HTMLElement.prototype.scrollIntoView = () => {}; // jsdom has no layout
  const img = document.getElementById("drawingImg");
  img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 });
  document.getElementById("canvas").dispatchEvent(new window.MouseEvent("click", { bubbles: true, clientX: 40, clientY: 40 }));
  await wait(40);
  const opts = (id) => [...document.getElementById(id).options].map((o) => o.value);
  return { document, log, lists: opts("snagList"), snags: opts("snagExisting").filter(Boolean) };
}

const page = { id: "pg1", image_url: "drawings/proj1/x.webp" };
const plotDrawing = { id: "dP1", project_id: PROJECT, scope: "plot_storey", plot_id: "p1", block_id: null, storey: "GF", title: "Plot 1 GF", current_page: page };
const blockDrawing = { id: "dB1", project_id: PROJECT, scope: "block_storey", plot_id: null, block_id: "B1", storey: "GF", title: "Block 1 GF", current_page: page };
const siteDrawing = { id: "dS", project_id: PROJECT, scope: "site", plot_id: null, block_id: null, storey: null, title: "Site", current_page: page };

test("drawing-view pin panel: a plot drawing offers only that plot's list and that plot's open snags (incl. general-list snags tagged to it)", async () => {
  const { lists, snags } = await openPanel(plotDrawing);
  assert.deepEqual(lists, ["L1"], "only plot 1's list — no other plots, no general list, no '+ New snag list' (a new list would have no plot)");
  assert.deepEqual(snags.sort(), ["s1", "sg1"]);
});

test("drawing-view pin panel: a block drawing offers the lists/snags of every plot in that block, and nothing outside it", async () => {
  const { lists, snags, log } = await openPanel(blockDrawing);
  assert.deepEqual(lists, ["L1", "L2"]);
  assert.deepEqual(snags.sort(), ["s1", "s2", "sg1"]);
  const snagQuery = log.find((q) => q.table === "snag_items");
  assert.equal(snagQuery.eq.project_id, PROJECT);
  assert.equal(snagQuery.eq.status, "open");
  assert.match(snagQuery.or, /snag_list_id\.in\.\(L1,L2\)/, "narrowed server-side before the row limit, not just filtered after");
  assert.match(snagQuery.or, /plot_id\.in\.\(p1,p2\)/);
});

test("drawing-view pin panel: a site drawing still offers every list (plus '+ New snag list…') and every open snag", async () => {
  const { lists, snags, log } = await openPanel(siteDrawing);
  assert.deepEqual(lists, ["L1", "L2", "L3", "L4", "LG", "__new__"]);
  assert.deepEqual(snags.sort(), ["s1", "s2", "s3", "sg0", "sg1"]);
  const snagQuery = log.find((q) => q.table === "snag_items");
  assert.equal(snagQuery.or, null);
  assert.equal(snagQuery.limit, 50);
});

test("drawing-view pin panel: a block drawing for a block with no plots offers no list and no snags, and says why", async () => {
  const { lists, snags, document, log } = await openPanel({ ...blockDrawing, block_id: "B-empty" });
  assert.deepEqual(lists, [""]);
  assert.match(document.getElementById("snagList").textContent, /No snag list for this drawing's plot/);
  assert.deepEqual(snags, []);
  assert.equal(log.filter((q) => q.table === "snag_items").length, 0, "no unscoped query is ever made");
  document.getElementById("snagLocation").value = "Hall";
  document.getElementById("snagDescription").value = "Scuff";
  document.getElementById("savePinBtn").click();
  await wait(20);
  assert.match(document.getElementById("pinErrorBox").textContent, /no snag list for this drawing's plot/i);
});

test("drawingCoversPlot (app.js): site covers all, plot its own plot, block its block's plots, nothing covers a missing plot except site", () => {
  assert.equal(drawingCoversPlot(siteDrawing, null, null), true);
  assert.equal(drawingCoversPlot(plotDrawing, "p1", "B1"), true);
  assert.equal(drawingCoversPlot(plotDrawing, "p2", "B1"), false);
  assert.equal(drawingCoversPlot(blockDrawing, "p2", "B1"), true);
  assert.equal(drawingCoversPlot(blockDrawing, "p3", "B2"), false);
  assert.equal(drawingCoversPlot(blockDrawing, "p4", null), false);
  assert.equal(drawingCoversPlot(plotDrawing, null, null), false);
  assert.equal(drawingCoversPlot({ ...blockDrawing, block_id: null }, "p4", null), false);
});
