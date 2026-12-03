// v113: drawings.html shows Third and Fourth floor tiles for a plot
// only once a drawing exists for that storey (houses stay uncluttered),
// always shows all five for a block, and the upload destinations still
// offer Ground to Fourth for every plot and block so a plot TF/4F can
// be assigned in the first place.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, wait } from "../lib/jsdom-harness.mjs";

const DRAWINGS_HTML = new URL("../../tracker/drawings.html", import.meta.url).pathname;
const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");
const DRAWING_STOREYS = (() => {
  const m = APP_JS.match(/export const DRAWING_STOREYS = [\s\S]*?;\n/);
  assert.ok(m, "DRAWING_STOREYS not found in app.js");
  return new Function(`${m[0].replace(/^export /, "")} return DRAWING_STOREYS;`)();
})();

test("DRAWING_STOREYS lists Ground to Fourth in floor order", () => {
  assert.deepEqual(DRAWING_STOREYS.map((s) => s.value), ["GF", "FF", "SF", "TF", "4F"]);
  assert.deepEqual(DRAWING_STOREYS.map((s) => s.label), [
    "Ground Floor", "First Floor", "Second Floor", "Third Floor", "Fourth Floor",
  ]);
});

const PROJECT = "11111111-2222-3333-4444-555555555555";
const PLOT = { id: "plotA", plot_number: "1" };
const BLOCK = { id: "blockA", block_name: "Flats 14-19" };

function supabaseMock({ plots = [PLOT], blocks = [BLOCK] } = {}) {
  return {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    from(table) {
      const api = {
        select() { return api; }, eq() { return api; }, neq() { return api; }, in() { return api; },
        order() { return api; }, limit() { return api; },
        single: async () => (table === "projects" ? { data: { id: PROJECT, name: "Tudor Inn" }, error: null } : { data: null, error: null }),
        then(resolve) {
          if (table === "plots") return resolve({ data: plots, error: null });
          if (table === "blocks") return resolve({ data: blocks, error: null });
          return resolve({ data: [], error: null });
        },
      };
      return api;
    },
  };
}

const common = {
  requireAuth: async () => ({ id: "u1" }),
  renderHeader: () => {},
  escapeHtml: (s) => String(s ?? ""),
  showError: (el, err) => { el.textContent = err?.message || String(err); },
  clearError: (el) => { el.textContent = ""; },
  formatDate: (d) => d || "",
  todayISO: () => "2026-12-03",
  DRAWING_STOREYS,
  uploadDrawing: async () => "",
  getSitePhotoUrls: async (refs) => new Map(refs.map((r) => [r, `https://signed.example/${r}`])),
};

function drawing({ id, scope, plotId = null, blockId = null, storey = null, title = id }) {
  return {
    id, scope, plot_id: plotId, block_id: blockId, storey, title,
    current_page: { id: `pg-${id}`, image_url: `drawings/${id}.webp` },
  };
}

async function loadDrawingsPage({ drawings = [], assignDrawingPage = async () => {}, uploadAndRasterizeDrawing }) {
  const body = extractScript(DRAWINGS_HTML).replace(/^\s*import\s*\{[\s\S]*?\}\s*from\s*"[^"]+";\s*$/m, "");
  const { document, window } = await runPage(DRAWINGS_HTML, body, {
    ...common,
    __url: `https://example.com/tracker/drawings.html?project=${PROJECT}`,
    supabase: supabaseMock(),
    getParam: () => PROJECT,
    getProjectDrawings: async () => drawings,
    uploadAndRasterizeDrawing: uploadAndRasterizeDrawing || (async () => ({ pages: [] })),
    assignDrawingPage,
  });
  await wait(30);
  return { document, window };
}

function tileNames(root) {
  return [...root.querySelectorAll(".tile-name")].map((el) => el.textContent.trim());
}

test("drawings.html: a plot without TF/4F drawings only shows Ground to Second tiles", async () => {
  const { document } = await loadDrawingsPage({
    drawings: [drawing({ id: "dGF", scope: "plot_storey", plotId: "plotA", storey: "GF", title: "Plot 1" })],
  });
  const plotCard = document.querySelector('#plotGrid [data-plot-id="plotA"]');
  assert.ok(plotCard, "the plot card is rendered");
  assert.deepEqual(tileNames(plotCard), ["GF", "FF", "SF"]);
});

test("drawings.html: a plot's Third and Fourth tiles appear once a drawing exists for that storey", async () => {
  const { document } = await loadDrawingsPage({
    drawings: [
      drawing({ id: "dGF", scope: "plot_storey", plotId: "plotA", storey: "GF" }),
      drawing({ id: "dTF", scope: "plot_storey", plotId: "plotA", storey: "TF" }),
      drawing({ id: "d4F", scope: "plot_storey", plotId: "plotA", storey: "4F" }),
    ],
  });
  const plotCard = document.querySelector('#plotGrid [data-plot-id="plotA"]');
  assert.deepEqual(tileNames(plotCard), ["GF", "FF", "SF", "TF", "4F"]);
});

test("drawings.html: a block always shows Ground to Fourth tiles, even with nothing uploaded", async () => {
  const { document } = await loadDrawingsPage({ drawings: [] });
  const blockCard = document.querySelector('#blockGrid [data-block-id="blockA"]');
  assert.ok(blockCard, "the block card is rendered");
  assert.deepEqual(tileNames(blockCard), ["GF", "FF", "SF", "TF", "4F"]);
  assert.match(blockCard.textContent, /Not uploaded/);
});

test("drawings.html: the upload screen offers Ground to Fourth for every plot and block, so a plot TF can be assigned", async () => {
  const assigned = [];
  const { document, window } = await loadDrawingsPage({
    drawings: [],
    uploadAndRasterizeDrawing: async () => ({
      pages: [{ pageId: "page1", pageNumber: 1, previewUrl: "https://example.com/preview.png" }],
    }),
    assignDrawingPage: async (_projectId, pageId, dest) => {
      assigned.push({ pageId, ...dest });
    },
  });

  const input = document.getElementById("uploadFile");
  assert.ok(input, "the file input is on the page");
  const file = new window.File(["plan"], "fourth-floor.pdf", { type: "application/pdf" });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
  await wait(40);

  const values = [...document.querySelectorAll("#pageAssignList input[type=checkbox]")].map((el) => el.value);
  const labels = [...document.querySelectorAll("#pageAssignList input[type=checkbox] + label")].map((el) => el.textContent.trim());
  assert.ok(values.includes("plot|plotA||TF"), `plot TF destination missing, got: ${values.join(", ")}`);
  assert.ok(values.includes("plot|plotA||4F"), `plot 4F destination missing, got: ${values.join(", ")}`);
  assert.ok(values.includes("block||blockA|TF"), `block TF destination missing, got: ${values.join(", ")}`);
  assert.ok(values.includes("block||blockA|4F"), `block 4F destination missing, got: ${values.join(", ")}`);
  assert.ok(labels.includes("Plot 1 – Third Floor"));
  assert.ok(labels.includes("Plot 1 – Fourth Floor"));
  assert.ok(labels.includes("Block Flats 14-19 – Third Floor"));
  assert.ok(labels.includes("Block Flats 14-19 – Fourth Floor"));
  // Ground to Second remain available too.
  assert.ok(values.includes("plot|plotA||GF"));
  assert.ok(values.includes("block||blockA|GF"));

  document.querySelector('#pageAssignList input[value="plot|plotA||TF"]').checked = true;
  document.querySelector('#pageAssignList [data-assign]').click();
  await wait(40);
  assert.equal(assigned.length, 1);
  assert.equal(assigned[0].pageId, "page1");
  assert.equal(assigned[0].scope, "plot_storey");
  assert.equal(assigned[0].plotId, "plotA");
  assert.equal(assigned[0].storey, "TF");
});
