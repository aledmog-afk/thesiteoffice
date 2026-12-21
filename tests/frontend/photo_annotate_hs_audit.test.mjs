// In-app Photo Annotation PR 2 — the opt-in "Annotate" button wired into
// hs-audit-detail.html's checklist item photos (hs_audit_items.photo_url).
// There's no insert/delete here — just a straight UPDATE — so the
// ordering that matters is upload-before-DB-write, and only cleaning up
// the OLD storage object once the new one has actually been persisted.
// The external Audit Document (audit.file_url) is untouched by this
// feature and not exercised here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";

const HS_DETAIL = new URL("../../tracker/hs-audit-detail.html", import.meta.url).pathname;
const HS_STATUS_LABEL = { compliant: "Compliant", non_compliant: "Non-Compliant", na: "N/A", good_practice: "Good Practice" };
const HS_STATUS_BADGE = { compliant: "badge-green", non_compliant: "badge-red", na: "badge-grey", good_practice: "badge-blue" };
const HS_SEVERITY_LABEL = { low: "Low", medium: "Medium", high: "High" };
const HS_SEVERITY_BADGE = { low: "badge-green", medium: "badge-amber", high: "badge-red" };

const PROJECT_ID = "5fca74f2-976a-47f1-9cd3-f68e655d5e41";
const OLD_URL = `${PROJECT_ID}/hs-audits/78b4346f-11c5-45ce-81af-400000000001.jpg`;
const ANNOTATED_PATH = `${PROJECT_ID}/hs-audits/78b4346f-11c5-45ce-81af-400000000099.jpg`;

function makeStore() {
  return {
    audit: { id: "a1", project_id: PROJECT_ID, audit_type: "internal", month: "2026-11-01", conducted_date: "2026-11-20", conducted_by: "Jane", notes: "", projects: { id: PROJECT_ID, name: "Red Dragon" } },
    items: [
      { id: "i1", audit_id: "a1", section: "Site Setup", item_name: "Fire extinguishers in place", status: "compliant", severity: null, notes: "", photo_url: OLD_URL },
      { id: "i2", audit_id: "a1", section: "Site Setup", item_name: "First aid kit stocked", status: "compliant", severity: null, notes: "", photo_url: null },
    ],
    removedStoragePaths: [],
    failUpdateOnce: false,
    blockUpdateOnce: false,
  };
}

function hsSupabaseMock(store) {
  return {
    from(table) {
      if (table === "hs_audits") {
        const api = { select() { return api; }, eq() { return api; }, single: async () => ({ data: store.audit, error: null }) };
        return api;
      }
      if (table === "hs_audit_items") {
        const api = {
          select() { return api; }, eq() { return api; }, order() { return api; },
          update(updates) {
            return {
              eq(field, value) {
                const row = store.items.find((i) => (field === "id" ? i.id === value : i[field] === value));
                let error = null;
                // A silent 0-row UPDATE — RLS denied it, or the item was
                // deleted by someone else in the meantime — PostgREST
                // reports this as { error: null, data: [] }, never an
                // error, so annotateItemPhoto() must check the row count
                // itself (same guard the status/severity handlers use).
                let blocked = false;
                if (store.failUpdateOnce) {
                  store.failUpdateOnce = false;
                  error = { message: "network error saving item" };
                } else if (store.blockUpdateOnce) {
                  store.blockUpdateOnce = false;
                  blocked = true;
                } else if (row) {
                  Object.assign(row, updates);
                }
                return {
                  error,
                  select: async () => (error ? { data: null, error } : { data: blocked ? [] : [{ ...row }], error: null }),
                };
              },
            };
          },
          then(resolve) { resolve({ data: store.items, error: null }); },
        };
        return api;
      }
      const api = { select() { return api; }, eq() { return api; }, order() { return api; }, then(resolve) { resolve({ data: [], error: null }); } };
      return api;
    },
    storage: {
      from() {
        return { remove: async (paths) => { store.removedStoragePaths.push(...paths); return { error: null }; } };
      },
    },
  };
}

async function run(store, overrides = {}) {
  const supabase = hsSupabaseMock(store);
  const toasts = [];
  const result = await runPage(HS_DETAIL, extractScript(HS_DETAIL), {
    __url: "https://example.com/hs-audit-detail.html?id=a1",
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "a1",
    escapeHtml: (s) => String(s ?? ""),
    showError: (el, err) => { el.textContent = err?.message || String(err); },
    clearError: (el) => { el.textContent = ""; },
    showSavedToast: (msg, undoFn) => { toasts.push(msg); },
    uploadImage: overrides.uploadImage || (async () => ANNOTATED_PATH),
    getSitePhotoUrl: overrides.getSitePhotoUrl || (async (ref) => `https://signed.example.com/${ref}`),
    removeSitePhoto: overrides.removeSitePhoto || (async (path) => { store.removedStoragePaths.push(path); }),
    openPhotoAnnotator: overrides.openPhotoAnnotator || (async () => new File([new Uint8Array([9])], "annotated.jpg", { type: "image/jpeg" })),
    HS_STATUS_LABEL, HS_STATUS_BADGE, HS_SEVERITY_LABEL, HS_SEVERITY_BADGE,
    hsAuditScore: () => ({ scorePct: null, flaggedCount: 0 }),
  });
  return { ...result, toasts };
}

test("hs-audit-detail.html: an Annotate button appears only on checklist items that already have a photo", async () => {
  const store = makeStore();
  const { document } = await run(store);
  await wait(30);
  assert.equal(document.querySelectorAll(".annotate-item-photo").length, 1);
  assert.equal(document.querySelector('tr[data-item-id="i1"] .annotate-item-photo').dataset.itemId, "i1");
  assert.equal(document.querySelectorAll('tr[data-item-id="i2"] .annotate-item-photo').length, 0);
});

test("hs-audit-detail.html: cancelling the annotator makes no upload, no DB write, and no storage removal", async () => {
  const store = makeStore();
  const uploadCalls = [];
  const { document } = await run(store, {
    openPhotoAnnotator: async () => null,
    uploadImage: async (file, path) => { uploadCalls.push({ file, path }); return ANNOTATED_PATH; },
  });
  await wait(30);

  fireEvent(document.querySelector('tr[data-item-id="i1"] .annotate-item-photo'), "click");
  await wait(30);

  assert.equal(uploadCalls.length, 0);
  assert.deepEqual(store.removedStoragePaths, []);
  assert.equal(store.items.find((i) => i.id === "i1").photo_url, OLD_URL);
});

test("hs-audit-detail.html: annotating uploads first, then updates photo_url, then removes the old storage object and shows a saved toast", async () => {
  const store = makeStore();
  const uploadCalls = [];
  const { document, toasts } = await run(store, {
    uploadImage: async (file, path) => { uploadCalls.push({ file, path }); return ANNOTATED_PATH; },
  });
  await wait(30);

  fireEvent(document.querySelector('tr[data-item-id="i1"] .annotate-item-photo'), "click");
  await wait(30);

  assert.equal(uploadCalls.length, 1);
  assert.equal(uploadCalls[0].path, `${PROJECT_ID}/hs-audits`);
  assert.equal(store.items.find((i) => i.id === "i1").photo_url, ANNOTATED_PATH);
  assert.deepEqual(store.removedStoragePaths, [OLD_URL]);
  assert.ok(toasts.some((t) => /updated/i.test(t)));

  const html = document.getElementById("itemRows").innerHTML;
  assert.match(html, new RegExp(ANNOTATED_PATH.replace(/[/.]/g, "\\$&")));
  assert.doesNotMatch(html, new RegExp(OLD_URL.replace(/[/.]/g, "\\$&")));
});

test("hs-audit-detail.html: if the DB update fails, the orphaned new upload is removed and the old photo is left untouched", async () => {
  const store = makeStore();
  store.failUpdateOnce = true;
  const { document } = await run(store);
  await wait(30);

  fireEvent(document.querySelector('tr[data-item-id="i1"] .annotate-item-photo'), "click");
  await wait(30);

  assert.deepEqual(store.removedStoragePaths, [ANNOTATED_PATH], "the orphaned new upload must be cleaned up when the DB update fails");
  assert.equal(store.items.find((i) => i.id === "i1").photo_url, OLD_URL, "the old photo_url must be untouched when the DB update fails");
  const html = document.getElementById("itemRows").innerHTML;
  assert.match(html, new RegExp(OLD_URL.replace(/[/.]/g, "\\$&")));
});

test("hs-audit-detail.html: if the update affects 0 rows (RLS denial or a concurrent delete), the orphaned new upload is removed and oldUrl is left untouched", async () => {
  const store = makeStore();
  store.blockUpdateOnce = true;
  const { document } = await run(store);
  await wait(30);

  fireEvent(document.querySelector('tr[data-item-id="i1"] .annotate-item-photo'), "click");
  await wait(30);

  assert.deepEqual(store.removedStoragePaths, [ANNOTATED_PATH], "a 0-row update must be treated as a failure — the orphaned new upload must be cleaned up");
  assert.equal(store.items.find((i) => i.id === "i1").photo_url, OLD_URL, "oldUrl must be untouched when the update silently affected 0 rows");
  assert.ok(document.getElementById("errorBox").textContent, "an error must be shown instead of a saved toast");
});

test("hs-audit-detail.html: if the upload itself fails, no DB update and no storage removal happen", async () => {
  const store = makeStore();
  const { document } = await run(store, { uploadImage: async () => { throw new Error("network down"); } });
  await wait(30);

  fireEvent(document.querySelector('tr[data-item-id="i1"] .annotate-item-photo'), "click");
  await wait(30);

  assert.equal(store.items.find((i) => i.id === "i1").photo_url, OLD_URL);
  assert.deepEqual(store.removedStoragePaths, []);
});
