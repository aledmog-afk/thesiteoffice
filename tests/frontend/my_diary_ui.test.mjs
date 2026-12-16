// v85: tracker/my-diary.html — personal diary create/edit/delete, and
// the UI-level rule that photos only appear once a site is picked
// (the database enforces the same thing — see
// tests/database/v85_personal_diary_entries.test.mjs — this just
// proves the page doesn't even show the control when it would fail).
//
// v86: raising a follow-up Action from a site-assigned entry — see
// tests/database/v86_diary_raise_action.test.mjs for the real
// actions.source_diary_entry_id authorization/privacy rules. This
// file just proves the follow-up control only appears for a
// site-assigned entry (Actions require project_id) and wires
// createAction correctly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";

const PAGE = new URL("../../tracker/my-diary.html", import.meta.url).pathname;

function ctx(overrides = {}) {
  const calls = [];
  const supabase = {
    auth: { getSession: async () => ({ data: { session: { user: { id: "u1" } } } }) },
    from(table) {
      const api = {
        select() { return api; }, order() { return api; }, eq() { return api; },
        then(resolve) { resolve({ data: table === "projects" ? [{ id: "p1", name: "County Flats" }] : [], error: null }); },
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
      updateDiaryEntry: async (id, fields) => { calls.push(["update", id, fields]); return { id, ...fields }; },
      deleteDiaryEntry: async (id) => { calls.push(["delete", id]); },
      uploadPhoto: async (file, path) => { calls.push(["upload", path]); return `${path}/x.jpg`; },
      getSitePhotoUrls: async () => new Map(),
      getActionsForDiaryEntry: async () => [],
      createAction: async (projectId, fields) => { calls.push(["createAction", projectId, fields]); return { id: "a1" }; },
      compressImage: async (f) => { calls.push(["compress", f.name]); return { name: `compressed-${f.name}`, type: "image/jpeg" }; },
      ...overrides,
    },
  };
}

test("my-diary.html: photo upload is hidden until a site is picked, and appears once one is", async () => {
  const { ctx: c } = ctx();
  const { document } = await runPage(PAGE, extractScript(PAGE), c);
  await wait(30);
  assert.equal(document.getElementById("photosField").style.display, "none");
  document.getElementById("entrySite").value = "p1";
  fireEvent(document.getElementById("entrySite"), "change");
  await wait(10);
  assert.equal(document.getElementById("photosField").style.display, "block");
});

test("my-diary.html: saving a plain entry (no site) calls createDiaryEntry with project_id null, no photos possible", async () => {
  const { ctx: c, calls } = ctx();
  const { document } = await runPage(PAGE, extractScript(PAGE), c);
  await wait(30);
  document.getElementById("entryBody").value = "Quiet day, no issues.";
  fireEvent(document.getElementById("entryForm"), "submit");
  await wait(30);
  const created = calls.find((x) => x[0] === "create");
  assert.ok(created, "createDiaryEntry must have been called");
  assert.equal(created[1].project_id, null);
  assert.equal(created[1].body, "Quiet day, no issues.");
  assert.equal(created[1].photos.length, 0);
});

test("my-diary.html: delay_reason is only sent when the delay checkbox is ticked", async () => {
  const { ctx: c, calls } = ctx();
  const { document } = await runPage(PAGE, extractScript(PAGE), c);
  await wait(30);
  document.getElementById("entryBody").value = "No delay today";
  document.getElementById("entryDelayReason").value = "left over text, should be ignored";
  fireEvent(document.getElementById("entryForm"), "submit");
  await wait(30);
  assert.equal(calls[0][1].delay_flag, false);
  assert.equal(calls[0][1].delay_reason, null);
});

test("my-diary.html: editing an existing entry calls updateDiaryEntry, not createDiaryEntry", async () => {
  const entry = { id: "d9", entry_date: "2026-11-01", project_id: null, body: "Original note", weather: null, labour_count: null, visitors: null, delay_flag: false, delay_reason: null, photos: [] };
  const { ctx: c, calls } = ctx({ getMyDiaryEntries: async () => [entry] });
  const { document } = await runPage(PAGE, extractScript(PAGE), c);
  await wait(30);
  document.querySelector('[data-edit="d9"]').click();
  await wait(10);
  assert.equal(document.getElementById("entryBody").value, "Original note");
  document.getElementById("entryBody").value = "Edited note";
  fireEvent(document.getElementById("entryForm"), "submit");
  await wait(30);
  assert.deepEqual(calls.map((x) => x[0]), ["update"]);
  assert.equal(calls[0][1], "d9");
  assert.equal(calls[0][2].body, "Edited note");
});

test("my-diary.html: delete asks for confirmation then calls deleteDiaryEntry", async () => {
  const entry = { id: "d9", entry_date: "2026-11-01", project_id: null, body: "To be deleted", photos: [] };
  const { ctx: c, calls } = ctx({ getMyDiaryEntries: async () => [entry] });
  const { document, window } = await runPage(PAGE, extractScript(PAGE), c);
  await wait(30);
  window.confirm = () => false;
  document.querySelector('[data-delete="d9"]').click();
  await wait(20);
  assert.equal(calls.length, 0);
  window.confirm = () => true;
  document.querySelector('[data-delete="d9"]').click();
  await wait(20);
  assert.deepEqual(calls[0], ["delete", "d9"]);
});

test("my-diary.html: a site-assigned entry shows its follow-up actions and an add-follow-up control; a personal entry shows neither", async () => {
  const siteEntry = { id: "d1", entry_date: "2026-11-01", project_id: "p1", body: "Site note", photos: [] };
  const personalEntry = { id: "d2", entry_date: "2026-11-02", project_id: null, body: "Personal note", photos: [] };
  const { ctx: c } = ctx({
    getMyDiaryEntries: async () => [siteEntry, personalEntry],
    getActionsForDiaryEntry: async (id) => (id === "d1" ? [{ title: "Fix the fence", status: "open" }] : []),
  });
  const { document } = await runPage(PAGE, extractScript(PAGE), c);
  await wait(30);
  const siteCard = document.querySelector('[data-entry="d1"]');
  const personalCard = document.querySelector('[data-entry="d2"]');
  assert.match(siteCard.textContent, /Fix the fence/);
  assert.ok(siteCard.querySelector('[data-add-followup="d1"]'), "a site-assigned entry must show the add-follow-up control");
  assert.ok(!personalCard.querySelector('[data-add-followup="d2"]'), "a personal (no-site) entry must never show the add-follow-up control — Actions require project_id");
  assert.doesNotMatch(personalCard.textContent, /Follow-ups/);
});

test("my-diary.html: adding a follow-up calls createAction with the entry's own project_id and sourceDiaryEntryId — nothing copied from the note itself", async () => {
  const siteEntry = { id: "d1", entry_date: "2026-11-01", project_id: "p1", body: "Site note that must never be copied", photos: [] };
  const { ctx: c, calls } = ctx({ getMyDiaryEntries: async () => [siteEntry] });
  const { document } = await runPage(PAGE, extractScript(PAGE), c);
  await wait(30);
  const wrap = document.querySelector('[data-followup-form="d1"]');
  wrap.querySelector("input").value = "Order more hi-vis";
  document.querySelector('[data-add-followup="d1"]').click();
  await wait(30);
  const created = calls.find((x) => x[0] === "createAction");
  assert.ok(created);
  assert.equal(created[1], "p1");
  assert.equal(created[2].title, "Order more hi-vis", "the title is exactly what the user typed, never the diary note's own body");
  assert.equal(created[2].sourceDiaryEntryId, "d1");
});

// Compliance fix: every diary photo goes through the same downsize-and-
// strip step as every other site photo (compressImage — the first half
// of uploadImage) before it reaches uploadPhoto(). A raw
// uploadPhoto(f, ...) used to ship a phone photo's location data, at
// full resolution, straight to storage.
async function pickSiteAndPhotos(c, window, files) {
  const { document } = await runPage(PAGE, extractScript(PAGE), c);
  await wait(30);
  document.getElementById("entrySite").value = "p1";
  fireEvent(document.getElementById("entrySite"), "change");
  await wait(10);
  document.getElementById("entryDate").value = "2026-11-01";
  const input = document.getElementById("entryPhotos");
  Object.defineProperty(input, "files", { value: files(document.defaultView), writable: true, configurable: true });
  return document;
}

test("my-diary.html: a selected photo is compressed/stripped BEFORE uploadPhoto() ever sees it, and the stored paths keep their shape", async () => {
  const { ctx: c, calls } = ctx();
  const document = await pickSiteAndPhotos(c, null, (w) => [new w.File(["a"], "site-photo.jpg", { type: "image/jpeg" })]);
  fireEvent(document.getElementById("entryForm"), "submit");
  await wait(30);

  const compressIdx = calls.findIndex((x) => x[0] === "compress" && x[1] === "site-photo.jpg");
  const uploadIdx = calls.findIndex((x) => x[0] === "upload");
  assert.ok(compressIdx !== -1, "compressImage must be called with the selected file");
  assert.ok(uploadIdx !== -1, "uploadPhoto must be called");
  assert.ok(compressIdx < uploadIdx, "compressImage must run BEFORE uploadPhoto, not after");
  assert.equal(calls[uploadIdx][1], "p1/diary", "photos still land under <project>/diary");
  const created = calls.find((x) => x[0] === "create");
  assert.deepEqual(JSON.parse(JSON.stringify(created[1].photos)), [{ path: "p1/diary/x.jpg" }], "the entry still stores [{ path }] objects, as before");
});

test("my-diary.html: several photos are all prepared before ANY is uploaded — a refusal on the second leaves nothing in storage", async () => {
  const { ctx: c, calls } = ctx({
    compressImage: async (f) => {
      if (f.name === "second.heic") throw Object.assign(new Error("Couldn't remove location data from this photo — save it as JPEG and try again."), { name: "ImageStripError" });
      return f;
    },
  });
  const document = await pickSiteAndPhotos(c, null, (w) => [
    new w.File(["a"], "first.jpg", { type: "image/jpeg" }),
    new w.File(["b"], "second.heic", { type: "image/heic" }),
  ]);
  fireEvent(document.getElementById("entryForm"), "submit");
  await wait(30);
  assert.equal(calls.filter((x) => x[0] === "upload").length, 0, "no photo may be uploaded when one of them can't be stripped");
  assert.equal(calls.filter((x) => x[0] === "create").length, 0, "no diary entry is saved with a half-uploaded photo set");
});

test("my-diary.html: a photo that can't be stripped shows the refusal in the page's error box, uploads nothing, clears the selection and the form still works afterwards", async () => {
  const MESSAGE = "Couldn't remove location data from this photo — save it as JPEG and try again.";
  let refuse = true;
  const { ctx: c, calls } = ctx({
    compressImage: async (f) => {
      if (refuse) throw Object.assign(new Error(MESSAGE), { name: "ImageStripError" });
      return f;
    },
  });
  const document = await pickSiteAndPhotos(c, null, (w) => [new w.File(["x"], "IMG_0001.HEIC", { type: "image/heic" })]);
  const valueWrites = [];
  Object.defineProperty(document.getElementById("entryPhotos"), "value", { get: () => "", set: (v) => valueWrites.push(v), configurable: true });
  document.getElementById("entryBody").value = "Pour started 8am";
  fireEvent(document.getElementById("entryForm"), "submit");
  await wait(30);

  const errorBox = document.getElementById("errorBox");
  assert.equal(errorBox.textContent, MESSAGE);
  assert.equal(errorBox.style.display, "block");
  assert.equal(calls.filter((x) => x[0] === "upload").length, 0, "nothing is uploaded");
  assert.equal(calls.filter((x) => x[0] === "create").length, 0, "the entry is not saved with a missing photo");
  assert.equal(document.getElementById("entryBody").value, "Pour started 8am", "what the user typed is kept");
  assert.deepEqual(valueWrites, [""], "the refused photo selection is cleared so the same file can't be resubmitted by accident");

  // The form recovers: with the photo removed it saves normally.
  refuse = false;
  Object.defineProperty(document.getElementById("entryPhotos"), "files", { value: [], writable: true, configurable: true });
  fireEvent(document.getElementById("entryForm"), "submit");
  await wait(30);
  assert.equal(calls.filter((x) => x[0] === "create").length, 1);
  assert.equal(errorBox.style.display, "none", "the error clears on the next successful save");
});
