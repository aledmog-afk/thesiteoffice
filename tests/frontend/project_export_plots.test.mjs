// Per-plot photo export, PR 4 of 5 (Plot Photos): the plot picker added
// to the Export card on project.html, and the "plots" option threaded
// through project-export.js into log_project_export() and the planner.
//
// Same real-page-under-jsdom approach as
// tests/frontend/project_export_screen.test.mjs (PR 3), trimmed to just
// what's new here: who sees the picker, its default, the radio toggle,
// and what reaches log_project_export() and the planned files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { progressHelpers } from "../lib/progress_helpers.mjs";
import { extractScript, runPage, wait } from "../lib/jsdom-harness.mjs";
import * as projectExport from "../../tracker/js/project-export.js";
import { commercialCapabilities, comparePlotNumbers } from "../../tracker/js/app.js";

const PROJECT_HTML = new URL("../../tracker/project.html", import.meta.url).pathname;
const { default: JSZip } = await import("../../tracker/js/vendor/jszip/jszip.min.mjs");

const P = "11111111-1111-4111-8111-111111111111";
const PLOT1 = "22222222-2222-4222-8222-222222222221";
const PLOT2 = "22222222-2222-4222-8222-222222222222";
const PLOT10 = "22222222-2222-4222-8222-222222222210";

function baseTables(extra = {}) {
  return {
    projects: [{ id: "p1", name: "Tudor Inn", org_id: "o1", invite_code: "SECRET-INVITE", snagging_invite_code: "SECRET-SNAG" }],
    plots: [
      { id: PLOT2, project_id: "p1", plot_number: "Plot 2" },
      { id: PLOT10, project_id: "p1", plot_number: "Plot 10" },
      { id: PLOT1, project_id: "p1", plot_number: "Plot 1" },
    ],
    plot_photos: [
      { id: "pp1", project_id: "p1", plot_id: PLOT1, stage: "during_build", path: `${P}/plots/pp1.jpg`, taken_on: "2026-12-01" },
      { id: "pp2", project_id: "p1", plot_id: PLOT2, stage: "handover", path: `${P}/plots/pp2.jpg`, taken_on: "2026-12-02" },
    ],
    ...extra,
  };
}

function baseStored(extra = []) {
  return [
    { bucket: "site-photos", name: `${P}/plots/pp1.jpg`, size: 4, content: "AAAA" },
    { bucket: "site-photos", name: `${P}/plots/pp2.jpg`, size: 4, content: "BBBB" },
    ...extra,
  ];
}

const dirOf = (n) => (n.includes("/") ? n.slice(0, n.lastIndexOf("/")) : "");
const baseOf = (n) => n.slice(n.lastIndexOf("/") + 1);

function mockSupabase({ role = "owner", isAdmin = false, tables = baseTables(), stored = baseStored(), logError = null } = {}) {
  const calls = { rpc: [], from: [], list: [], download: [], order: [] };
  const from = (table) => {
    calls.from.push(table);
    const filters = [];
    let head = false;
    const rows = () => (tables[table] || []).filter((r) => filters.every(([c, v]) => !(c in r) || r[c] === v));
    const api = {
      select(_cols, opts) { if (opts && opts.head) head = true; return api; },
      eq(c, v) { filters.push([c, v]); return api; },
      in() { return api; },
      order() { return api; },
      abortSignal() { return api; },
      range(a, b) { return Promise.resolve({ data: rows().slice(a, b + 1), error: null }); },
      single: async () => ({ data: rows()[0] || null, error: null }),
      maybeSingle: async () => ({ data: rows()[0] || null, error: null }),
      then(resolve, reject) { return Promise.resolve(head ? { count: rows().length, error: null } : { data: rows(), error: null }).then(resolve, reject); },
    };
    return api;
  };
  const supabase = {
    from,
    rpc: async (name, args) => {
      calls.rpc.push({ name, args });
      calls.order.push(`rpc:${name}`);
      if (name === "get_my_role") return { data: role, error: null };
      if (name === "is_org_admin") return { data: isAdmin, error: null };
      if (name === "log_project_export") return logError ? { data: null, error: logError } : { data: "audit-1", error: null };
      return { data: [], error: null };
    },
    auth: { getUser: async () => ({ data: { user: { id: "u1", email: "owner@example.com" } } }) },
    storage: {
      from: (bucket) => ({
        list: async (dir, opts) => {
          calls.list.push({ bucket, dir });
          const entries = stored.filter((o) => o.bucket === bucket && dirOf(o.name) === dir)
            .map((o) => ({ id: `id-${o.name}`, name: baseOf(o.name), metadata: o.size === undefined ? null : { size: o.size } }));
          return { data: entries.slice(opts.offset, opts.offset + opts.limit), error: null };
        },
        download: async (name) => {
          calls.download.push({ bucket, name });
          calls.order.push("download");
          const o = stored.find((x) => x.bucket === bucket && x.name === name);
          if (!o) return { data: null, error: { message: "Object not found" } };
          return { data: new Blob([o.content ?? "x"]), error: null };
        },
      }),
    },
  };
  return { supabase, calls };
}

async function runProjectPage({ role = "owner", isAdmin = false, commercialRole = null, tables, stored, logError } = {}) {
  const { supabase, calls } = mockSupabase({ role, isAdmin, tables, stored, logError });
  const page = await runPage(PROJECT_HTML, extractScript(PROJECT_HTML), {
    ...progressHelpers,
    ...projectExport,
    AbortController,
    __url: "https://example.com/project.html?id=p1",
    supabase,
    getParam: () => "p1",
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    escapeHtml: (s) => String(s ?? ""),
    formatDate: (d) => d || "",
    showError: (el, err) => { el.textContent = (err && err.message) || String(err); },
    clearError: (el) => { el.textContent = ""; },
    RAG_LABEL: { red: "Red", amber: "Amber", green: "Green" },
    renderProgressBlock: () => "",
    getProjectControlSummary: async () => ({ actions: [], counts: { openActions: 0, overdue: 0, dueToday: 0, dueSoon: 0, blocked: 0, highCritical: 0, overdueProgrammeActivities: 0, overdueProgrammeMilestones: 0, materialForecastLateProgrammeActivities: 0, forecastLateProgrammeMilestones: 0 }, status: { level: "on_track", label: "On Track", reason: "test" } }),
    getAttentionActions: async () => [],
    getMemberEmailMap: async () => ({}),
    getProjectPlotReadiness: async () => [],
    CONTROL_LEVEL_BADGE: { attention: "badge-red", watch: "badge-amber", on_track: "badge-green" },
    ACTION_PRIORITY_LABEL: {}, ACTION_PRIORITY_BADGE: {}, ACTION_STATUS_LABEL: {}, ACTION_STATUS_BADGE: {}, ACTION_DUE_LABEL: {}, ACTION_DUE_BADGE: {},
    geocodePostcode: async () => null,
    generateMissingPlots: async () => {},
    EXTERNAL_WORKS_TAG: "external-works",
    monthStartISO: () => "2026-12-01",
    isFindingOutstanding: () => false,
    isSnagOutstanding: () => false,
    categoriseSnag: () => ({ overdue: false }),
    getMyCommercialRole: async () => commercialRole,
    commercialCapabilities,
    comparePlotNumbers,
    getMyToolboxTalkRole: async () => null,
    toolboxTalkCapabilities: () => ({ canView: false }),
  });
  await wait(30);
  const downloads = [];
  page.window.HTMLAnchorElement.prototype.click = function () {
    downloads.push({ filename: this.download, blob: resolveObjectURL(this.href) });
  };
  return { ...page, calls, downloads };
}

async function waitFor(cond, ms = 3000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting");
    await wait(10);
  }
}

async function unzip(download) {
  const zip = await JSZip.loadAsync(new Uint8Array(await download.blob.arrayBuffer()));
  const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
  return { names };
}

const $ = (document, id) => document.getElementById(id);
const logCalls = (calls) => calls.rpc.filter((c) => c.name === "log_project_export");

test("plot picker: loaded with the project's plots in natural plot-number order, defaulting to 'All plots' with the select disabled", async () => {
  const { document } = await runProjectPage();
  await waitFor(() => $(document, "exportPlotsSelect").options.length === 3);
  assert.deepEqual([...$(document, "exportPlotsSelect").options].map((o) => o.textContent), ["Plot 1", "Plot 2", "Plot 10"]);
  assert.equal($(document, "exportPlotsAll").checked, true);
  assert.equal($(document, "exportPlotsSelect").disabled, true);
});

test("plot picker: choosing 'Choose specific plots' enables the select; switching back to 'All plots' disables it again", async () => {
  const { document } = await runProjectPage();
  await waitFor(() => $(document, "exportPlotsSelect").options.length === 3);
  $(document, "exportPlotsChoose").click();
  assert.equal($(document, "exportPlotsSelect").disabled, false);
  $(document, "exportPlotsAll").click();
  assert.equal($(document, "exportPlotsSelect").disabled, true);
});

test("default export sends plots: \"all\" to log_project_export", async () => {
  const { document, calls, downloads } = await runProjectPage();
  $(document, "exportStartBtn").click();
  await waitFor(() => downloads.length === 1);
  assert.equal(logCalls(calls)[0].args.p_options.plots, "all");
});

test("choosing specific plots sends exactly those plot ids, and only those plots' photos are planned", async () => {
  const { document, calls, downloads } = await runProjectPage();
  await waitFor(() => $(document, "exportPlotsSelect").options.length === 3);
  $(document, "exportPlotsChoose").click();
  const select = $(document, "exportPlotsSelect");
  [...select.options].find((o) => o.value === PLOT1).selected = true;
  $(document, "exportStartBtn").click();
  await waitFor(() => downloads.length === 1);
  assert.equal(JSON.stringify(logCalls(calls)[0].args.p_options.plots), JSON.stringify([PLOT1]));
  const { names } = await unzip(downloads[0]);
  assert.ok(names.some((n) => n.includes("Photos by plot/Plot 1/")), names.join(", "));
  assert.ok(!names.some((n) => n.includes("Photos by plot/Plot 2/")), names.join(", "));
});

test("plots: plot_photos, like every other table, is always fetched (not gated behind a chosen scope)", async () => {
  const { document, calls, downloads } = await runProjectPage();
  $(document, "exportStartBtn").click();
  await waitFor(() => downloads.length === 1);
  assert.ok(calls.from.includes("plots"));
  assert.ok(calls.from.includes("plot_photos"));
});
