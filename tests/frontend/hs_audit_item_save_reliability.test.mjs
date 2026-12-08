// Follow-up from PR4 (safer delete and status changes): the H&S audit
// finding status and severity saves used a plain .eq("id", ...) update
// with no .select() — if RLS silently blocked the write, the page had
// no way to tell and just updated its own local copy anyway. Same fix
// as the gate/document status saves: add .select(), and show an error
// with no local update when no row comes back. Exercises the real
// inline script of hs-audit-detail.html under jsdom.
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";

const HS_DETAIL = new URL("../../tracker/hs-audit-detail.html", import.meta.url).pathname;
const HS_STATUS_LABEL = { compliant: "Compliant", non_compliant: "Non-Compliant", na: "N/A", good_practice: "Good Practice" };
const HS_STATUS_BADGE = { compliant: "badge-green", non_compliant: "badge-red", na: "badge-grey", good_practice: "badge-blue" };
const HS_SEVERITY_LABEL = { low: "Low", medium: "Medium", high: "High" };
const HS_SEVERITY_BADGE = { low: "badge-green", medium: "badge-amber", high: "badge-red" };

function makeStore() {
  return {
    audit: { id: "a1", project_id: "p1", audit_type: "internal", month: "2026-11-01", conducted_date: "2026-11-20", conducted_by: "Jane", notes: "", projects: { id: "p1", name: "Red Dragon" } },
    items: [{ id: "i1", audit_id: "a1", section: "Site Setup", item_name: "Fire extinguishers in place", status: "compliant", severity: null, notes: "", photo_url: null }],
    errors: [],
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
              eq() {
                return {
                  select: async () => {
                    if (store.failSaveOnce) { store.failSaveOnce = false; return { data: null, error: { message: "network error saving item" } }; }
                    if (store.blockSaveOnce) { store.blockSaveOnce = false; return { data: [], error: null }; }
                    const row = store.items.find((i) => i.id === "i1");
                    Object.assign(row, updates);
                    return { data: [{ ...row }], error: null };
                  },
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
  };
}

async function runHsAuditDetail(store) {
  const supabase = hsSupabaseMock(store);
  return runPage(HS_DETAIL, extractScript(HS_DETAIL), {
    __url: "https://example.com/hs-audit-detail.html?id=a1",
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "a1",
    escapeHtml: (s) => String(s ?? ""),
    showError: (el, err) => { el.textContent = err?.message || String(err); store.errors.push(el.textContent); },
    clearError: (el) => { el.textContent = ""; },
    uploadImage: async () => "https://example.com/file.jpg",
    HS_STATUS_LABEL, HS_STATUS_BADGE, HS_SEVERITY_LABEL, HS_SEVERITY_BADGE,
    hsAuditScore: () => ({ scorePct: null, flaggedCount: 0 }),
  });
}

test("hs-audit-detail.html: a successful finding status save persists and re-renders", async () => {
  const store = makeStore();
  const { document } = await runHsAuditDetail(store);
  await wait(30);

  const select = document.querySelector('select[data-field="status"][data-item-id="i1"]');
  select.value = "non_compliant";
  fireEvent(select, "change");
  await wait(30);

  assert.equal(store.items[0].status, "non_compliant");
  assert.equal(store.errors.length, 0);
});

test("hs-audit-detail.html: a finding status save RLS silently blocks shows an error and does NOT update the local copy", async () => {
  const store = makeStore();
  const { document } = await runHsAuditDetail(store);
  await wait(30);

  store.blockSaveOnce = true;
  const select = document.querySelector('select[data-field="status"][data-item-id="i1"]');
  select.value = "non_compliant";
  fireEvent(select, "change");
  await wait(30);

  assert.equal(store.items[0].status, "compliant", "the row must not look changed when the write never took");
  assert.equal(store.errors.length, 1, "an error must be shown");
  assert.match(store.errors[0], /didn't take effect/i);
  assert.equal(select.value, "compliant", "the dropdown must revert to the previous status, not keep looking saved");
});

// Round 3 review fix: the error was shown but the dropdown itself kept
// whatever the user had just picked, so the row looked saved even
// though it visibly wasn't (an error banner above a dropdown still
// showing the new value reads as "saved, but something else also went
// wrong" rather than "not saved"). Same revert-on-failure pattern
// block-detail.html's gate status handler already uses.
test("hs-audit-detail.html: a finding status save that errors reverts the dropdown to the previous status", async () => {
  const store = makeStore();
  const { document } = await runHsAuditDetail(store);
  await wait(30);

  store.failSaveOnce = true;
  const select = document.querySelector('select[data-field="status"][data-item-id="i1"]');
  select.value = "non_compliant";
  fireEvent(select, "change");
  await wait(30);

  assert.equal(store.items[0].status, "compliant");
  assert.equal(store.errors.length, 1);
  assert.equal(select.value, "compliant", "the dropdown must revert to the previous status after a genuine save error");
});

test("hs-audit-detail.html: a successful finding severity save persists", async () => {
  const store = makeStore();
  store.items[0].status = "non_compliant";
  const { document } = await runHsAuditDetail(store);
  await wait(30);

  const select = document.querySelector('select[data-field="severity"][data-item-id="i1"]');
  select.value = "high";
  fireEvent(select, "change");
  await wait(30);

  assert.equal(store.items[0].severity, "high");
  assert.equal(store.errors.length, 0);
});

test("hs-audit-detail.html: a finding severity save RLS silently blocks shows an error and does NOT update the local copy", async () => {
  const store = makeStore();
  store.items[0].status = "non_compliant";
  const { document } = await runHsAuditDetail(store);
  await wait(30);

  store.blockSaveOnce = true;
  const select = document.querySelector('select[data-field="severity"][data-item-id="i1"]');
  select.value = "high";
  fireEvent(select, "change");
  await wait(30);

  assert.equal(store.items[0].severity, null, "the row must not look changed when the write never took");
  assert.equal(store.errors.length, 1, "an error must be shown");
  assert.match(store.errors[0], /didn't take effect/i);
  assert.equal(select.value, "", "the dropdown must revert to the previous (blank) severity, not keep looking saved");
});

test("hs-audit-detail.html: a finding severity save that errors reverts the dropdown to the previous severity", async () => {
  const store = makeStore();
  store.items[0].status = "non_compliant";
  store.items[0].severity = "low";
  const { document } = await runHsAuditDetail(store);
  await wait(30);

  store.failSaveOnce = true;
  const select = document.querySelector('select[data-field="severity"][data-item-id="i1"]');
  select.value = "high";
  fireEvent(select, "change");
  await wait(30);

  assert.equal(store.items[0].severity, "low");
  assert.equal(store.errors.length, 1);
  assert.equal(select.value, "low", "the dropdown must revert to the previous severity after a genuine save error");
});
