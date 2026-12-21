// In-app Photo Annotation PR 2 — the opt-in "Annotate" button wired into
// my-diary.html's photo thumbnails. Diary photos require a project_id
// (same reason the photos field itself only shows once a site is
// picked), so annotating re-uploads under the entry's own project,
// persists the WHOLE photos array with just that one path swapped
// (preserving each entry's original shape), and only then best-effort
// removes the old now-unreferenced storage object.
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";

const PAGE = new URL("../../tracker/my-diary.html", import.meta.url).pathname;

const PROJECT_ID = "p1";
const OLD_PATH = `${PROJECT_ID}/diary/old-photo.jpg`;
const ANNOTATED_PATH = `${PROJECT_ID}/diary/annotated-photo.jpg`;

function ctx(overrides = {}) {
  const calls = [];
  const supabase = {
    auth: { getSession: async () => ({ data: { session: { user: { id: "u1" } } } }) },
    from(table) {
      const api = {
        select() { return api; }, order() { return api; }, eq() { return api; },
        then(resolve) { resolve({ data: table === "projects" ? [{ id: PROJECT_ID, name: "County Flats" }] : [], error: null }); },
      };
      return api;
    },
  };
  return {
    calls,
    ctx: {
      __url: "https://example.com/my-diary.html",
      supabase,
      requireAuth: async () => ({ id: "u1" }),
      renderHeader: () => {},
      escapeHtml: (s) => String(s ?? "").replace(/</g, "&lt;"),
      formatDate: (d) => d || "",
      showError: (el, err) => { el.textContent = (err && err.message) || String(err); el.style.display = "block"; },
      clearError: (el) => { el.textContent = ""; el.style.display = "none"; },
      getMyDiaryEntries: async () => [],
      createDiaryEntry: async (fields) => { calls.push(["create", fields]); return { id: "d1", ...fields }; },
      updateDiaryEntry: overrides.updateDiaryEntry || (async (id, fields) => { calls.push(["update", id, fields]); return { id, ...fields }; }),
      deleteDiaryEntry: async (id) => { calls.push(["delete", id]); },
      uploadPhoto: async (file, path) => { calls.push(["upload", path]); return `${path}/x.jpg`; },
      uploadImage: overrides.uploadImage || (async (file, path) => { calls.push(["uploadImage", path]); return ANNOTATED_PATH; }),
      getSitePhotoUrl: overrides.getSitePhotoUrl || (async (ref) => `https://signed.example.com/${ref}`),
      getSitePhotoUrls: overrides.getSitePhotoUrls || (async (refs) => new Map(refs.map((r) => [r, `https://signed.example.com/${r}`]))),
      removeSitePhoto: overrides.removeSitePhoto || (async (path) => { calls.push(["removeSitePhoto", path]); }),
      openPhotoAnnotator: overrides.openPhotoAnnotator || (async () => new File([new Uint8Array([9])], "annotated.jpg", { type: "image/jpeg" })),
      getActionsForDiaryEntry: async () => [],
      createAction: async () => ({ id: "a1" }),
      compressImage: async (f) => f,
      ...overrides.ctxOverrides,
    },
  };
}

test("my-diary.html: an Annotate button appears on a site-assigned entry's photo thumbnail", async () => {
  const siteEntry = { id: "d1", entry_date: "2026-11-01", project_id: PROJECT_ID, body: "Site note", photos: [{ path: OLD_PATH }] };
  const { ctx: c } = ctx();
  c.getMyDiaryEntries = async () => [siteEntry];
  const { document } = await runPage(PAGE, extractScript(PAGE), c);
  await wait(30);
  const btn = document.querySelector('[data-annotate-photo="d1"]');
  assert.ok(btn, "an Annotate button must appear on the site-assigned entry's photo");
  assert.equal(btn.dataset.path, OLD_PATH);
});

test("my-diary.html: a personal (no-site) entry never gets photos or an Annotate button", async () => {
  const personalEntry = { id: "d2", entry_date: "2026-11-02", project_id: null, body: "Personal note", photos: [] };
  const { ctx: c } = ctx();
  c.getMyDiaryEntries = async () => [personalEntry];
  const { document } = await runPage(PAGE, extractScript(PAGE), c);
  await wait(30);
  assert.equal(document.querySelectorAll("[data-annotate-photo]").length, 0);
});

test("my-diary.html: cancelling the annotator makes no upload and no save", async () => {
  const siteEntry = { id: "d1", entry_date: "2026-11-01", project_id: PROJECT_ID, body: "Site note", photos: [{ path: OLD_PATH }] };
  const { ctx: c, calls } = ctx({ openPhotoAnnotator: async () => null });
  c.getMyDiaryEntries = async () => [siteEntry];
  const { document } = await runPage(PAGE, extractScript(PAGE), c);
  await wait(30);

  fireEvent(document.querySelector('[data-annotate-photo="d1"]'), "click");
  await wait(30);

  assert.deepEqual(calls, []);
});

test("my-diary.html: annotating uploads the new photo, persists the WHOLE photos array with just that path swapped (preserving its object shape), and best-effort removes the old object", async () => {
  const siteEntry = { id: "d1", entry_date: "2026-11-01", project_id: PROJECT_ID, body: "Site note", weather: null, labour_count: null, visitors: null, delay_flag: false, delay_reason: null, photos: [{ path: OLD_PATH, caption: "Crack in the slab" }] };
  const { ctx: c, calls } = ctx();
  c.getMyDiaryEntries = async () => [siteEntry];
  const { document } = await runPage(PAGE, extractScript(PAGE), c);
  await wait(30);

  fireEvent(document.querySelector('[data-annotate-photo="d1"]'), "click");
  await wait(30);

  const uploadCall = calls.find((x) => x[0] === "uploadImage");
  assert.ok(uploadCall, "uploadImage must be called");
  assert.equal(uploadCall[1], `${PROJECT_ID}/diary`);

  const updateCall = calls.find((x) => x[0] === "update");
  assert.ok(updateCall, "updateDiaryEntry must be called");
  assert.equal(updateCall[1], "d1");
  const nextPhotos = updateCall[2].photos;
  assert.equal(nextPhotos.length, 1);
  assert.equal(nextPhotos[0].path, ANNOTATED_PATH);
  assert.equal(nextPhotos[0].caption, "Crack in the slab", "the rest of the photo object's shape must be preserved, not just its path");

  const removeCall = calls.find((x) => x[0] === "removeSitePhoto");
  assert.ok(removeCall, "the old storage object must be removed once the update has committed");
  assert.equal(removeCall[1], OLD_PATH);
});

test("my-diary.html: a legacy plain-string photo entry is replaced with a { path } object, per the brief's own fallback shape", async () => {
  const siteEntry = { id: "d1", entry_date: "2026-11-01", project_id: PROJECT_ID, body: "Site note", photos: [OLD_PATH] };
  const { ctx: c, calls } = ctx();
  c.getMyDiaryEntries = async () => [siteEntry];
  const { document } = await runPage(PAGE, extractScript(PAGE), c);
  await wait(30);

  fireEvent(document.querySelector('[data-annotate-photo="d1"]'), "click");
  await wait(30);

  const updateCall = calls.find((x) => x[0] === "update");
  const nextPhotos = updateCall[2].photos;
  assert.equal(nextPhotos.length, 1);
  assert.equal(nextPhotos[0].path, ANNOTATED_PATH);
});

test("my-diary.html: if updateDiaryEntry fails, the orphaned new upload is removed and the old photo is left in place", async () => {
  const siteEntry = { id: "d1", entry_date: "2026-11-01", project_id: PROJECT_ID, body: "Site note", photos: [{ path: OLD_PATH }] };
  const { ctx: c, calls } = ctx({ updateDiaryEntry: async () => { throw new Error("save failed"); } });
  c.getMyDiaryEntries = async () => [siteEntry];
  const { document } = await runPage(PAGE, extractScript(PAGE), c);
  await wait(30);

  fireEvent(document.querySelector('[data-annotate-photo="d1"]'), "click");
  await wait(30);

  const removeCalls = calls.filter((x) => x[0] === "removeSitePhoto");
  assert.deepEqual(removeCalls, [["removeSitePhoto", ANNOTATED_PATH]], "the orphaned new upload must be cleaned up when the save fails");
  assert.equal(document.getElementById("errorBox").style.display, "block");
});

test("my-diary.html: if the entry's site assignment was cleared (in another tab) between opening the annotator and saving, no upload and no DB write occur", async () => {
  const siteEntry = { id: "d1", entry_date: "2026-11-01", project_id: PROJECT_ID, body: "Site note", photos: [{ path: OLD_PATH }] };
  const clearedEntry = { ...siteEntry, project_id: null };
  let fetchCount = 0;
  const { ctx: c, calls } = ctx();
  // annotateDiaryPhoto() re-fetches entries AFTER the annotator closes —
  // the first call (page load, rendering the Annotate button) still
  // sees the site-assigned entry; the second (inside the handler) sees
  // it with project_id cleared, simulating a change made elsewhere
  // between the button rendering and the user clicking Save.
  c.getMyDiaryEntries = async () => { fetchCount += 1; return [fetchCount === 1 ? siteEntry : clearedEntry]; };
  const { document } = await runPage(PAGE, extractScript(PAGE), c);
  await wait(30);

  fireEvent(document.querySelector('[data-annotate-photo="d1"]'), "click");
  await wait(30);

  assert.deepEqual(calls.filter((x) => x[0] === "uploadImage"), [], "uploadImage must never be called with a null project_id (which would upload under \"null/diary\")");
  assert.deepEqual(calls.filter((x) => x[0] === "update"), []);
  assert.deepEqual(calls.filter((x) => x[0] === "removeSitePhoto"), []);
});

test("my-diary.html: if the upload itself fails, no save and no removal happen", async () => {
  const siteEntry = { id: "d1", entry_date: "2026-11-01", project_id: PROJECT_ID, body: "Site note", photos: [{ path: OLD_PATH }] };
  const { ctx: c, calls } = ctx({ uploadImage: async () => { throw new Error("network down"); } });
  c.getMyDiaryEntries = async () => [siteEntry];
  const { document } = await runPage(PAGE, extractScript(PAGE), c);
  await wait(30);

  fireEvent(document.querySelector('[data-annotate-photo="d1"]'), "click");
  await wait(30);

  assert.deepEqual(calls.filter((x) => x[0] === "update"), []);
  assert.deepEqual(calls.filter((x) => x[0] === "removeSitePhoto"), []);
});

test("my-diary.html: annotating a photo on the entry currently open for editing keeps editingPhotos in sync", async () => {
  const siteEntry = { id: "d1", entry_date: "2026-11-01", project_id: PROJECT_ID, body: "Site note", weather: null, labour_count: null, visitors: null, delay_flag: false, delay_reason: null, photos: [{ path: OLD_PATH }] };
  const { ctx: c, calls } = ctx();
  c.getMyDiaryEntries = async () => [siteEntry];
  const { document } = await runPage(PAGE, extractScript(PAGE), c);
  await wait(30);

  // Open the entry for editing first, so editingId === "d1".
  document.querySelector('[data-edit="d1"]').click();
  await wait(20);
  assert.equal(document.getElementById("entryBody").value, "Site note");

  fireEvent(document.querySelector('[data-annotate-photo="d1"]'), "click");
  await wait(30);

  // Saving the still-open edit form must now persist the ANNOTATED path,
  // not the stale OLD_PATH — proving editingPhotos itself was updated,
  // not just the re-rendered list.
  fireEvent(document.getElementById("entryForm"), "submit");
  await wait(30);

  const updateCalls = calls.filter((x) => x[0] === "update");
  assert.equal(updateCalls.length, 2, "one update from annotating, one from the form submit");
  const finalPhotos = updateCalls[1][2].photos;
  assert.equal(finalPhotos.length, 1);
  assert.equal(finalPhotos[0].path, ANNOTATED_PATH, "the open edit form's own editingPhotos must reflect the just-annotated path");
});
