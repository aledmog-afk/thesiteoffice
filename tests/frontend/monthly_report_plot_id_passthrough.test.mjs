// Plot Photos PR 2 of 5 — monthly report generation (tracker/
// monthly-reports.html's generateReport()) must inherit each copied
// weekly report photo's plot_id untouched, the same way it already
// inherits plot_area and every other photo key: `photos` is built as
// `reports.flatMap((r) => r.photos)`, a verbatim copy with no key
// whitelist, so plot_id passes through automatically with no code
// change needed — this test proves that against the REAL inline page
// script, not just by reading the source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";

const MONTHLY_HTML = new URL("../../tracker/monthly-reports.html", import.meta.url).pathname;

const SAMPLE_PROJECT = { id: "p1", name: "Test Site", org_id: "org1" };

const WEEKLY_REPORTS = [
  {
    id: "wr1", project_id: "p1", week_starting: "2026-09-07", week_ending: "2026-09-11",
    progress_items: [], risk_items: [], commercial_items: [], next_week_items: [], weather_days: [],
    photos: [
      { id: "photo-1", url: "https://example.com/a.jpg", plot_area: "", plot_id: "plot-2-uuid", category: "", compliance_status: "", caption: "" },
      { id: "photo-2", url: "https://example.com/b.jpg", plot_area: "Crane base", plot_id: null, category: "", compliance_status: "", caption: "" },
    ],
  },
];

// Minimal generic chainable mock — a single object standing in for
// every `.select().eq().gte().lte().order()...` call, dispatching only
// on which table it's for and whether a `{count: 'exact', head: true}`
// select was used (the two snag_items lookups).
function chain(table, data, { isCount = false } = {}) {
  const api = {
    select(_cols, opts) {
      if (opts && opts.count) api.__count = true;
      return api;
    },
    eq() { return api; },
    gte() { return api; },
    lte() { return api; },
    lt() { return api; },
    order() { return api; },
    limit() { return api; },
    single: async () => ({ data: Array.isArray(data) ? data[0] ?? null : data, error: null }),
    maybeSingle: async () => ({ data: Array.isArray(data) ? data[0] ?? null : data ?? null, error: null }),
    insert(payload) { api.__insertedPayload = payload; return { select: () => ({ single: async () => ({ data: { id: "monthly-1", ...payload }, error: null }) }) }; },
    then(resolve) {
      if (api.__count || isCount) return resolve({ count: Array.isArray(data) ? data.length : 0, data: null, error: null });
      resolve({ data, error: null });
    },
  };
  return api;
}

function monthlySupabaseMock({ weeklyReports = WEEKLY_REPORTS, onInsert } = {}) {
  return {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    from(table) {
      switch (table) {
        case "projects": return chain(table, SAMPLE_PROJECT);
        case "monthly_reports": {
          const c = chain(table, null);
          const realInsert = c.insert.bind(c);
          c.insert = (payload) => { onInsert?.(payload); return realInsert(payload); };
          return c;
        }
        case "weekly_reports": return chain(table, weeklyReports);
        case "hs_audits": return chain(table, []);
        case "snag_items": return chain(table, [], { isCount: true });
        case "plots": return chain(table, []);
        default: return chain(table, []);
      }
    },
  };
}

async function runMonthly({ weeklyReports } = {}) {
  let insertedPayload = null;
  const supabase = monthlySupabaseMock({ weeklyReports, onInsert: (p) => { insertedPayload = p; } });
  const result = await runPage(MONTHLY_HTML, extractScript(MONTHLY_HTML), {
    __url: "https://example.com/monthly-reports.html?project=p1",
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "p1",
    escapeHtml: (s) => String(s ?? ""),
    showError: (el, err) => { el.textContent = err?.message || String(err); },
    clearError: () => {},
    formatDate: (d) => d || "",
    RAG_LABEL: { red: "Red", amber: "Amber", green: "Green" },
    BUILD_MILESTONES: [],
    MONTHLY_PROGRESS_BASIS_NOTE: "Progress is now stage-based.",
    toLocalISODate: (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d)),
    comparePlotNumbers: (a, b) => String(a).localeCompare(String(b)),
    hsAuditScore: () => ({ scorePct: null, flaggedCount: null }),
    attachReportCommercialNotes: async () => true,
  });
  await wait(30);
  fireEvent(result.document.getElementById("generateBtn"), "click");
  await wait(50);
  return { ...result, insertedPayload: () => insertedPayload };
}

test("monthly-reports.html: generateReport() copies every weekly report photo verbatim, plot_id included", async () => {
  const { insertedPayload } = await runMonthly();
  const payload = insertedPayload();
  assert.ok(payload, "monthly_reports insert must have been attempted");
  assert.equal(payload.photos.length, 2);
  assert.equal(payload.photos[0].plot_id, "plot-2-uuid", "a photo's real plot_id must survive the roll-up unchanged");
  assert.strictEqual(payload.photos[1].plot_id, null, "a photo with no plot (General) must stay null, not be invented");
  assert.equal(payload.photos[1].plot_area, "Crane base", "plot_area must also survive, unchanged, alongside plot_id");
});
