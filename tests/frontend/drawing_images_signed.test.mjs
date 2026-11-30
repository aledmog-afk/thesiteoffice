// v107: drawings.html and drawing-view.html resolve every drawing image
// to its signed URL BEFORE it goes into <img src>. A bare storage key
// (drawings/<project>/uploads/<upload>/<uuid>.webp) in src makes the
// browser request /tracker/drawings/... and get a 404 before the
// site-photos watcher can swap it — so no img may ever carry one.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, wait } from "../lib/jsdom-harness.mjs";

const DRAWINGS_HTML = new URL("../../tracker/drawings.html", import.meta.url).pathname;
const VIEW_HTML = new URL("../../tracker/drawing-view.html", import.meta.url).pathname;

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");
const DRAWING_STOREYS = (() => {
  const m = APP_JS.match(/export const DRAWING_STOREYS = [\s\S]*?;\n/);
  assert.ok(m, "DRAWING_STOREYS not found in app.js");
  return new Function(`${m[0].replace(/^export /, "")} return DRAWING_STOREYS;`)();
})();

const PROJECT = "11111111-2222-3333-4444-555555555555";
const key = (n) => `drawings/${PROJECT}/uploads/66666666-7777-8888-9999-00000000000${n}/aaaaaaaa-bbbb-cccc-dddd-00000000000${n}.webp`;
const signedFor = (ref) => `https://project.supabase.co/storage/v1/object/sign/site-photos/${ref}?token=t`;
const isBareKey = (src) => typeof src === "string" && /^drawings\//.test(src);

function supabaseMock({ project = { id: PROJECT, name: "Red Dragon" }, plots = [], blocks = [] } = {}) {
  return {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    from(table) {
      const api = {
        select() { return api; }, eq() { return api; }, neq() { return api; }, in() { return api; },
        order() { return api; }, limit() { return api; },
        single: async () => (table === "projects" ? { data: project, error: null } : { data: null, error: null }),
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

// Records every src any <img> ever carries, from the moment the page
// script starts — not just the final DOM state.
function recordImgSrcs(window) {
  const seen = [];
  const note = (el) => { if (el.tagName === "IMG" && el.hasAttribute("src")) seen.push(el.getAttribute("src")); };
  new window.MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "attributes") note(r.target);
      for (const n of r.addedNodes || []) {
        if (n.nodeType !== 1) continue;
        note(n);
        n.querySelectorAll("img").forEach(note);
      }
    }
  }).observe(window.document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["src"] });
  return seen;
}

const common = {
  requireAuth: async () => ({ id: "u1" }),
  renderHeader: () => {},
  escapeHtml: (s) => String(s ?? ""),
  showError: (el, err) => { el.textContent = err?.message || String(err); },
  clearError: (el) => { el.textContent = ""; },
  formatDate: (d) => d || "",
  formatDateTime: (d) => d || "",
  todayISO: () => "2026-11-30",
  DRAWING_STOREYS,
};

const siteDrawing = { id: "dSite", scope: "site", plot_id: null, block_id: null, storey: null, title: "Site Layout", current_page: { id: "pg1", image_url: key(1) } };
const plotDrawing = { id: "dGF", scope: "plot_storey", plot_id: "plotA", block_id: null, storey: "GF", title: "Plot 1", current_page: { id: "pg2", image_url: key(2) } };

test("drawings.html: site layout and plot tiles use the signed URLs, signed in one batch, and never a bare storage key", async () => {
  const calls = [];
  const { document, seen: seenSrcs } = await runPageWithRecorder(DRAWINGS_HTML, {
    ...common,
    __url: `https://example.com/tracker/drawings.html?project=${PROJECT}`,
    supabase: supabaseMock({ plots: [{ id: "plotA", plot_number: "1" }] }),
    getParam: () => PROJECT,
    uploadDrawing: async () => "",
    getProjectDrawings: async () => [siteDrawing, plotDrawing],
    uploadAndRasterizeDrawing: async () => ({ pages: [] }),
    assignDrawingPage: async () => {},
    getSitePhotoUrls: async (refs) => { calls.push(refs); return new Map(refs.map((r) => [r, signedFor(r)])); },
  });

  assert.deepEqual(calls, [[key(1), key(2)]], "every drawing image is signed in one batched call");
  const srcs = [...document.querySelectorAll("img")].map((i) => i.getAttribute("src"));
  assert.ok(srcs.includes(signedFor(key(1))), "site layout uses its signed URL");
  assert.ok(srcs.includes(signedFor(key(2))), "the plot tile uses its signed URL");
  assert.equal(seenSrcs.filter(isBareKey).length, 0, `no img may ever get a bare key as src, saw: ${seenSrcs.join(", ")}`);
  assert.ok(seenSrcs.length >= 2);
});

test("drawings.html: a drawing that can't be signed shows 'Image unavailable', never the bare key", async () => {
  const { document, seen } = await runPageWithRecorder(DRAWINGS_HTML, {
    ...common,
    __url: `https://example.com/tracker/drawings.html?project=${PROJECT}`,
    supabase: supabaseMock({ plots: [{ id: "plotA", plot_number: "1" }] }),
    getParam: () => PROJECT,
    uploadDrawing: async () => "",
    getProjectDrawings: async () => [siteDrawing, plotDrawing],
    uploadAndRasterizeDrawing: async () => ({ pages: [] }),
    assignDrawingPage: async () => {},
    getSitePhotoUrls: async () => new Map(),
  });
  assert.equal(document.querySelectorAll("img").length, 0);
  assert.equal(seen.length, 0);
  assert.match(document.getElementById("siteWrap").textContent, /image unavailable/);
  assert.match(document.getElementById("plotGrid").textContent, /Image unavailable/);
});

function viewContext({ drawing, getSitePhotoUrl, getSitePhotoUrls, history = [] }) {
  return {
    ...common,
    __url: "https://example.com/tracker/drawing-view.html?id=dGF",
    supabase: supabaseMock(),
    getParam: () => "dGF",
    uploadImage: async () => "",
    SNAG_PRIORITY_LABEL: {}, SNAG_PRIORITY_BADGE: {}, SNAG_STATUS_LABEL: {}, SNAG_STATUS_BADGE: {},
    getDrawing: async () => drawing,
    getDrawingRevisionHistory: async () => history,
    getDrawingPins: async () => [],
    createDrawingPin: async () => "pin1",
    uploadAndRasterizeDrawing: async () => ({ pages: [] }),
    assignDrawingPage: async () => {},
    getSitePhotoUrl,
    getSitePhotoUrls: getSitePhotoUrls || (async (refs) => new Map(refs.map((r) => [r, signedFor(r)]))),
  };
}

test("drawing-view.html: the main drawing image gets its signed URL, never the bare key", async () => {
  const drawing = { ...plotDrawing, project_id: PROJECT };
  const asked = [];
  const { document, seen } = await runPageWithRecorder(VIEW_HTML, viewContext({
    drawing,
    getSitePhotoUrl: async (ref) => { asked.push(ref); return signedFor(ref); },
  }));
  assert.deepEqual(asked, [key(2)]);
  assert.equal(document.getElementById("drawingImg").getAttribute("src"), signedFor(key(2)));
  assert.equal(seen.filter(isBareKey).length, 0, `saw: ${seen.join(", ")}`);
});

test("drawing-view.html: if the image can't be signed, it says so and leaves src empty", async () => {
  const drawing = { ...plotDrawing, project_id: PROJECT };
  const { document, seen } = await runPageWithRecorder(VIEW_HTML, viewContext({ drawing, getSitePhotoUrl: async () => null }));
  assert.equal(document.getElementById("drawingImg").hasAttribute("src"), false);
  assert.equal(seen.length, 0);
  assert.match(document.getElementById("errorBox").textContent, /Couldn't load this drawing's image/);
});

test("drawing-view.html: revision history images use signed URLs, never bare keys", async () => {
  const drawing = { ...plotDrawing, project_id: PROJECT };
  const history = [
    { id: "a1", assigned_at: "2026-11-01", superseded_at: null, drawing_page: { id: "pg2", image_url: key(2), page_number: 1 } },
    { id: "a0", assigned_at: "2026-10-01", superseded_at: "2026-11-01", drawing_page: { id: "pg3", image_url: key(3), page_number: 1 } },
  ];
  const { document, seen } = await runPageWithRecorder(VIEW_HTML, viewContext({
    drawing, history,
    getSitePhotoUrl: async (ref) => signedFor(ref),
    getSitePhotoUrls: async (refs) => new Map(refs.filter((r) => r !== key(3)).map((r) => [r, signedFor(r)])),
  }));
  document.getElementById("historyBtn").click();
  await wait(30);
  const imgs = [...document.getElementById("historyModalBody").querySelectorAll("img")].map((i) => i.getAttribute("src"));
  assert.deepEqual(imgs, [signedFor(key(2))]);
  assert.match(document.getElementById("historyModalBody").textContent, /Image unavailable/, "an unsignable revision shows a note instead");
  assert.equal(seen.filter(isBareKey).length, 0, `saw: ${seen.join(", ")}`);
});

// runPage() with a recorder attached to the page's own document before
// any of the page script runs.
async function runPageWithRecorder(htmlPath, context) {
  let seen = [];
  // These two pages split their app.js import over several lines, which
  // extractScript() (single-line imports only) leaves behind.
  const body = extractScript(htmlPath).replace(/^\s*import\s*\{[\s\S]*?\}\s*from\s*"[^"]+";\s*$/m, "");
  const script = `__startRecorder(window);\n${body}`;
  const { document } = await runPage(htmlPath, script, {
    ...context,
    __startRecorder: (win) => { seen = recordImgSrcs(win); },
  });
  await wait(20);
  return { document, seen };
}
