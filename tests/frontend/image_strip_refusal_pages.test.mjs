// When an image can't have its location data removed, uploadImage() /
// uploadDrawing() throw ImageStripError. Every page that calls them has
// to show that message in its normal error box (never fail silently,
// never carry on to save a row pointing at a file that was never
// uploaded) and leave its controls usable. Representative pages that
// cover both helpers; my-diary.html and settings.html have their own
// refusal tests in my_diary_ui / settings_organisation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";

const MESSAGE = "Couldn't remove location data from this photo — save it as JPEG and try again.";
const refusal = () => Object.assign(new Error(MESSAGE), { name: "ImageStripError" });

function chain(table, writes) {
  const api = {
    select() { return api; }, eq() { return api; }, order() { return api; }, single() { return api; },
    insert(row) { writes.push([table, row]); return api; },
    then(resolve) { resolve({ data: table === "projects" ? { name: "County Flats" } : [], error: null }); },
  };
  return api;
}

test("hs-audits.html: refusing an uploaded audit photo shows the message, saves no audit row, and re-enables + clears the file input", async () => {
  const PAGE = new URL("../../tracker/hs-audits.html", import.meta.url).pathname;
  const writes = [];
  const ctx = {
    __url: "https://example.com/hs-audits.html?project=p1",
    supabase: { from: (t) => chain(t, writes), auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) } },
    requireAuth: async () => ({ id: "u1" }),
    getParam: () => "p1",
    renderHeader: () => {},
    escapeHtml: (s) => String(s ?? ""),
    formatDate: (d) => d,
    showError: (el, err) => { el.textContent = err.message; el.style.display = "block"; },
    clearError: (el) => { el.textContent = ""; el.style.display = "none"; },
    uploadImage: async () => { throw refusal(); },
    prompt: () => "",
    todayISO: () => "2026-12-11",
    monthStartISO: () => "2026-12-01",
    HS_CHECKLIST: [],
    hsAuditScore: () => ({ scorePct: null, flaggedCount: 0 }),
  };
  const { document, window } = await runPage(PAGE, extractScript(PAGE), ctx);
  await wait(30);
  const input = document.getElementById("externalFileInput");
  Object.defineProperty(input, "files", { value: [new window.File(["x"], "audit.heic", { type: "image/heic" })], writable: true, configurable: true });
  const valueWrites = [];
  Object.defineProperty(input, "value", { get: () => "", set: (v) => valueWrites.push(v), configurable: true });
  fireEvent(input, "change");
  await wait(30);

  const box = document.getElementById("errorBox");
  assert.equal(box.textContent, MESSAGE);
  assert.equal(box.style.display, "block");
  assert.equal(writes.length, 0, "no hs_audits row is inserted for a photo that was never stored");
  assert.equal(input.disabled, false);
  assert.deepEqual(valueWrites, [""]);
});

test("drawings.html: refusing a specification image shows the message in the spec error box, saves no specification, and re-enables Save", async () => {
  const PAGE = new URL("../../tracker/drawings.html", import.meta.url).pathname;
  const writes = [];
  const supabase = {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    from: (t) => chain(t, writes),
  };
  const body = extractScript(PAGE).replace(/^\s*import\s*\{[\s\S]*?\}\s*from\s*"[^"]+";\s*$/m, "");
  const { document, window } = await runPage(PAGE, body, {
    __url: "https://example.com/tracker/drawings.html?project=p1",
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    getParam: () => "p1",
    renderHeader: () => {},
    escapeHtml: (s) => String(s ?? ""),
    formatDate: (d) => d || "",
    todayISO: () => "2026-12-11",
    showError: (el, err) => { el.textContent = err?.message || String(err); el.style.display = "block"; },
    clearError: (el) => { el.textContent = ""; el.style.display = "none"; },
    DRAWING_STOREYS: [{ value: "GF", label: "Ground Floor" }],
    getProjectDrawings: async () => [],
    getSitePhotoUrls: async () => new Map(),
    uploadAndRasterizeDrawing: async () => ({ pages: [] }),
    assignDrawingPage: async () => {},
    uploadDrawing: async () => { throw refusal(); },
  });
  await wait(50);
  if (window.__err) throw window.__err;
  document.getElementById("specName").value = "Spec";
  Object.defineProperty(document.getElementById("specFile"), "files", { value: [new window.File(["x"], "spec.heic", { type: "image/heic" })], writable: true, configurable: true });
  fireEvent(document.getElementById("specForm"), "submit");
  await wait(30);

  assert.equal(document.getElementById("specErrorBox").textContent, MESSAGE);
  assert.equal(writes.filter(([t]) => t === "specifications").length, 0);
  assert.equal(document.getElementById("saveSpecBtn").disabled, false);
});
