// PR4 review fix (round 2): the remaining Undo paths that re-saved a
// previous value with a plain .eq("id", ...) update, the same class of
// bug already fixed for the gate/document status Undos (see
// gate_and_document_status_undo.test.mjs) — Undo could silently stomp
// on a change someone else made in the meantime. Each now guards its
// own update with .eq(<field>, newValue)/.is(<field>, newValue).select(),
// and shows an error instead of silently doing nothing when no row
// comes back. Exercises each page's REAL inline script (or, for
// inspection-detail.html/snag-list-edit.html, the REAL shared
// updateFinding()/assignSnag() from app.js) under jsdom — never
// reimplemented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractScript, runPage, fireEvent, wait, loadUpdateFinding, loadAssignSnag } from "../lib/jsdom-harness.mjs";

// ─── shared: a concurrency-aware update() for a plain table mock ────
// Supports both the real app.js update shapes used here: a plain
// `.eq("id", id)` save (.select().single()) and a guarded Undo
// (.eq("id", id).eq/.is(field, value).select()).
function concurrencyUpdateApi(rows, updates) {
  let filters = {};
  const api = {
    eq(field, value) { filters[field] = value; return api; },
    is(field, value) { filters[field] = value; return api; },
    select() {
      // Clones on the way out — a real Supabase client always hands
      // back a freshly-deserialized object, never the same reference
      // the caller already held, so a test mutating the "server" row
      // afterwards must NOT retroactively change what the page already
      // cached from an earlier read/write.
      return {
        single: async () => {
          const row = rows.find((r) => Object.entries(filters).every(([k, v]) => String(r[k]) === String(v)));
          if (!row) return { data: null, error: { message: "no rows found" } };
          Object.assign(row, updates);
          return { data: { ...row }, error: null };
        },
        then(resolve) {
          const row = rows.find((r) => Object.entries(filters).every(([k, v]) => String(r[k]) === String(v)));
          if (!row) return resolve({ data: [], error: null });
          Object.assign(row, updates);
          resolve({ data: [{ ...row }], error: null });
        },
      };
    },
    // A plain (non-.select()) update, used by hs-audit-detail.html's
    // own normal save path (unaffected by this round's fix).
    then(resolve) {
      const row = rows.find((r) => Object.entries(filters).every(([k, v]) => String(r[k]) === String(v)));
      if (row) Object.assign(row, updates);
      resolve({ error: null });
    },
  };
  return api;
}

// ─── hs-audit-detail.html: finding status + severity Undo ───────────

const HS_DETAIL = new URL("../../tracker/hs-audit-detail.html", import.meta.url).pathname;
const HS_STATUS_LABEL = { compliant: "Compliant", non_compliant: "Non-Compliant", na: "N/A", good_practice: "Good Practice" };
const HS_STATUS_BADGE = { compliant: "badge-green", non_compliant: "badge-red", na: "badge-grey", good_practice: "badge-blue" };
const HS_SEVERITY_LABEL = { low: "Low", medium: "Medium", high: "High" };
const HS_SEVERITY_BADGE = { low: "badge-green", medium: "badge-amber", high: "badge-red" };

function hsStore() {
  return {
    audit: { id: "a1", project_id: "p1", audit_type: "internal", month: "2026-11-01", conducted_date: "2026-11-20", conducted_by: "Jane", notes: "", projects: { id: "p1", name: "Red Dragon" } },
    items: [{ id: "i1", audit_id: "a1", section: "Site Setup", item_name: "Fire extinguishers in place", status: "compliant", severity: null, notes: "", photo_url: null }],
    alerts: [],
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
          update(updates) { return concurrencyUpdateApi(store.items, updates); },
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
    showError: (el, err) => { el.textContent = err?.message || String(err); store.alerts.push(el.textContent); },
    clearError: (el) => { el.textContent = ""; },
    uploadImage: async () => "https://example.com/file.jpg",
    HS_STATUS_LABEL, HS_STATUS_BADGE, HS_SEVERITY_LABEL, HS_SEVERITY_BADGE,
    hsAuditScore: () => ({ scorePct: null, flaggedCount: 0 }),
  });
}

test("hs-audit-detail.html: Undo on a finding status toast refuses and shows an error if someone else changed it in the meantime", async () => {
  const store = hsStore();
  const { document } = await runHsAuditDetail(store);
  await wait(40);

  const select = document.querySelector('select[data-field="status"][data-item-id="i1"]');
  select.value = "non_compliant";
  fireEvent(select, "change");
  await wait(30);
  assert.equal(store.items[0].status, "non_compliant");

  // Someone else changes it before Undo is clicked.
  store.items[0].status = "na";

  const undoBtn = document.querySelector(".saved-toast button");
  assert.ok(undoBtn, "a Saved toast with Undo must appear");
  fireEvent(undoBtn, "click");
  await wait(30);

  assert.equal(store.items[0].status, "na", "Undo must NOT overwrite someone else's concurrent change");
  assert.ok(store.alerts.some((m) => /someone else has already changed/i.test(m)), `expected a concurrency error, got: ${store.alerts.join(" | ")}`);
});

test("hs-audit-detail.html: Undo on a finding severity toast refuses and shows an error if someone else changed it in the meantime", async () => {
  const store = hsStore();
  store.items[0].status = "non_compliant";
  store.items[0].severity = "low";
  const { document } = await runHsAuditDetail(store);
  await wait(40);

  const select = document.querySelector('select[data-field="severity"][data-item-id="i1"]');
  select.value = "high";
  fireEvent(select, "change");
  await wait(30);
  assert.equal(store.items[0].severity, "high");

  store.items[0].severity = "medium";

  const undoBtn = document.querySelector(".saved-toast button");
  assert.ok(undoBtn, "a Saved toast with Undo must appear");
  fireEvent(undoBtn, "click");
  await wait(30);

  assert.equal(store.items[0].severity, "medium", "Undo must NOT overwrite someone else's concurrent change");
  assert.ok(store.alerts.some((m) => /someone else has already changed/i.test(m)), `expected a concurrency error, got: ${store.alerts.join(" | ")}`);
});

// ─── inspection-detail.html: finding status Undo (via updateFinding) ─

const APP_JS_PATH = new URL("../../tracker/js/app.js", import.meta.url);
function extractConst(src, name) {
  const m = src.match(new RegExp(`(?:export )?const ${name} = [\\s\\S]*?;\\n`));
  assert.ok(m, `${name} not found in app.js`);
  return new Function(`${m[0].replace(/^export /, "")} return ${name};`)();
}
const fs = await import("node:fs");
const APP_JS_SRC = fs.readFileSync(APP_JS_PATH, "utf8");
const INSPECTION_TYPES = extractConst(APP_JS_SRC, "INSPECTION_TYPES");
const INSPECTION_TYPE_LABEL = extractConst(APP_JS_SRC, "INSPECTION_TYPE_LABEL");
const INSPECTION_STATUSES = extractConst(APP_JS_SRC, "INSPECTION_STATUSES");
const INSPECTION_STATUS_LABEL = extractConst(APP_JS_SRC, "INSPECTION_STATUS_LABEL");
const INSPECTION_STATUS_BADGE = extractConst(APP_JS_SRC, "INSPECTION_STATUS_BADGE");
const INSPECTION_OVERALL_RESULTS = extractConst(APP_JS_SRC, "INSPECTION_OVERALL_RESULTS");
const INSPECTION_OVERALL_RESULT_LABEL = extractConst(APP_JS_SRC, "INSPECTION_OVERALL_RESULT_LABEL");
const INSPECTION_OVERALL_RESULT_BADGE = extractConst(APP_JS_SRC, "INSPECTION_OVERALL_RESULT_BADGE");
const WEATHER_CONDITIONS = extractConst(APP_JS_SRC, "WEATHER_CONDITIONS");
const RESOURCE_ADEQUACY = extractConst(APP_JS_SRC, "RESOURCE_ADEQUACY");
const RESOURCE_ADEQUACY_BADGE = extractConst(APP_JS_SRC, "RESOURCE_ADEQUACY_BADGE");
const PLANT_RECORD_COLUMNS = extractConst(APP_JS_SRC, "PLANT_RECORD_COLUMNS");
const FINDING_SEVERITIES = extractConst(APP_JS_SRC, "FINDING_SEVERITIES");
const FINDING_SEVERITY_LABEL = extractConst(APP_JS_SRC, "FINDING_SEVERITY_LABEL");
const FINDING_SEVERITY_BADGE = extractConst(APP_JS_SRC, "FINDING_SEVERITY_BADGE");
const FINDING_STATUSES = extractConst(APP_JS_SRC, "FINDING_STATUSES");
const FINDING_STATUS_LABEL = extractConst(APP_JS_SRC, "FINDING_STATUS_LABEL");
const FINDING_STATUS_BADGE = extractConst(APP_JS_SRC, "FINDING_STATUS_BADGE");
const ACTION_PRIORITIES = extractConst(APP_JS_SRC, "ACTION_PRIORITIES");
const ACTION_PRIORITY_LABEL = extractConst(APP_JS_SRC, "ACTION_PRIORITY_LABEL");
const ACTION_STATUS_LABEL = extractConst(APP_JS_SRC, "ACTION_STATUS_LABEL");
const ACTION_STATUS_BADGE = extractConst(APP_JS_SRC, "ACTION_STATUS_BADGE");
const SNAG_PRIORITIES = extractConst(APP_JS_SRC, "SNAG_PRIORITIES");
const SNAG_PRIORITY_LABEL = extractConst(APP_JS_SRC, "SNAG_PRIORITY_LABEL");
const SNAG_STATUS_LABEL = extractConst(APP_JS_SRC, "SNAG_STATUS_LABEL");
const SNAG_STATUS_BADGE = extractConst(APP_JS_SRC, "SNAG_STATUS_BADGE");

const INSPECTION_DETAIL = new URL("../../tracker/inspection-detail.html", import.meta.url).pathname;

function inspectionSupabaseMock(store) {
  return {
    rpc: async () => ({ data: null, error: null }),
    from(table) {
      if (table === "inspection_findings") {
        const api = { update(updates) { return concurrencyUpdateApi(store.findings, updates); } };
        return api;
      }
      const api = {
        select() { return api; }, eq() { return api; }, in() { return api; },
        single: async () => ({ data: null, error: null }),
        then(resolve) { resolve({ data: [], error: null }); },
      };
      return api;
    },
  };
}

async function runInspectionDetail(store) {
  const supabase = inspectionSupabaseMock(store);
  return runPage(INSPECTION_DETAIL, extractScript(INSPECTION_DETAIL), {
    __url: "https://example.com/inspection-detail.html?id=insp1",
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "insp1",
    escapeHtml: (s) => String(s ?? ""),
    formatDate: (d) => d || "",
    showError: (el, err) => { el.textContent = err?.message || String(err); store.errors.push(el.textContent); },
    clearError: (el) => { el.textContent = ""; },
    getInspection: async () => ({ ...store.inspection }),
    updateInspection: async () => ({ ...store.inspection }),
    deleteInspection: async () => {},
    getFindings: async () => store.findings.map((f) => ({ ...f })),
    createFinding: async () => ({}),
    updateFinding: loadUpdateFinding(supabase),
    resolveFinding: async (id) => { const f = store.findings.find((x) => x.id === id); f.status = "resolved"; return { ...f }; },
    deleteFinding: async () => {},
    createActionFromFinding: async () => ({}),
    getFindingPhotos: async () => [],
    addFindingPhoto: async () => ({}),
    deleteFindingPhoto: async () => {},
    createSnagFromFinding: async () => ({}),
    INSPECTION_TYPES, INSPECTION_TYPE_LABEL, INSPECTION_STATUSES, INSPECTION_STATUS_LABEL, INSPECTION_STATUS_BADGE,
    INSPECTION_OVERALL_RESULTS, INSPECTION_OVERALL_RESULT_LABEL, INSPECTION_OVERALL_RESULT_BADGE,
    WEATHER_CONDITIONS, RESOURCE_ADEQUACY, RESOURCE_ADEQUACY_BADGE, PLANT_RECORD_COLUMNS,
    FINDING_SEVERITIES, FINDING_SEVERITY_LABEL, FINDING_SEVERITY_BADGE, FINDING_STATUSES, FINDING_STATUS_LABEL, FINDING_STATUS_BADGE,
    isFindingOutstanding: (f) => !["resolved", "accepted", "cancelled"].includes(f.status),
    ACTION_PRIORITIES, ACTION_PRIORITY_LABEL, ACTION_STATUS_LABEL, ACTION_STATUS_BADGE,
    SNAG_PRIORITIES, SNAG_PRIORITY_LABEL, SNAG_STATUS_LABEL, SNAG_STATUS_BADGE,
    comparePlotNumbers: (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }),
    alert: () => {}, confirm: () => true,
    mountTableEditor: () => ({ getRows: () => [] }),
    fetchWeatherConditions: async () => new Map(),
  });
}

test("inspection-detail.html: Undo on a finding status toast refuses and shows an error if someone else changed it in the meantime", async () => {
  const store = {
    inspection: { id: "insp1", project_id: "p1", title: "Roofing walk-round", inspection_type: "quality", status: "draft", inspection_date: "2026-09-01", conducted_by: "Jane", description: null, projects: { name: "Test Site" } },
    findings: [{ id: "f1", inspection_id: "insp1", project_id: "p1", title: "Loose tile", description: null, severity: "medium", status: "open", action_id: null, plot_id: null }],
    errors: [],
  };
  const { window } = await runInspectionDetail(store);
  await wait(30);

  await window.setFindingStatus("f1", "action_required");
  await wait(20);
  assert.equal(store.findings[0].status, "action_required");

  // Someone else changes it before Undo is clicked.
  store.findings[0].status = "resolved";

  const toast = window.document.querySelector(".saved-toast");
  assert.ok(toast, "a Saved toast with Undo must appear");
  await window.setFindingStatus("f1", "open", true); // simulate clicking the toast's own Undo closure path
  await wait(20);

  assert.equal(store.findings[0].status, "resolved", "Undo must NOT overwrite someone else's concurrent change");
  assert.ok(store.errors.some((m) => /someone else has already changed/i.test(m)), `expected a concurrency error, got: ${store.errors.join(" | ")}`);
});

// ─── snag-list-edit.html: assignee Undo (via assignSnag) ─────────────

const SNAG_LIST_EDIT = new URL("../../tracker/snag-list-edit.html", import.meta.url).pathname;
const SNAG_APP_JS_SRC = APP_JS_SRC;
const SNAG_PRIORITIES2 = extractConst(SNAG_APP_JS_SRC, "SNAG_PRIORITIES");
const SNAG_PRIORITY_LABEL2 = extractConst(SNAG_APP_JS_SRC, "SNAG_PRIORITY_LABEL");
const SNAG_PRIORITY_BADGE2 = extractConst(SNAG_APP_JS_SRC, "SNAG_PRIORITY_BADGE");
const SNAG_STATUS_LABEL2 = extractConst(SNAG_APP_JS_SRC, "SNAG_STATUS_LABEL");
const SNAG_STATUS_BADGE2 = extractConst(SNAG_APP_JS_SRC, "SNAG_STATUS_BADGE");
const SNAG_ROOMS2 = extractConst(SNAG_APP_JS_SRC, "SNAG_ROOMS");
const SNAG_TRADES2 = extractConst(SNAG_APP_JS_SRC, "SNAG_TRADES");

function snagListSupabaseMock(store) {
  return {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    rpc: async (name) => {
      if (name === "get_project_members") return { data: [{ user_id: "u1", email: "owner@example.com", role: "owner" }, { user_id: "u2", email: "collab@example.com", role: "collaborator" }], error: null };
      return { data: null, error: null };
    },
    from(table) {
      if (table === "snag_items") {
        const api = {
          select() { return api; }, eq() { return api; }, order() { return api; }, in() { return api; }, neq() { return api; },
          update(updates) { return concurrencyUpdateApi(store.snags, updates); },
          // Cloned rows — see the comment on concurrencyUpdateApi above.
          then(resolve) { resolve({ data: store.snags.map((r) => ({ ...r })), error: null }); },
        };
        return api;
      }
      const api = {
        select() { return api; }, eq() { return api; }, order() { return api; }, in() { return api; }, neq() { return api; },
        single: async () => (table === "snag_lists" ? { data: store.snagList, error: null } : { data: null, error: null }),
        then(resolve) { resolve({ data: [], error: null }); },
      };
      return api;
    },
  };
}

async function runSnagListEdit(store) {
  const supabase = snagListSupabaseMock(store);
  return runPage(SNAG_LIST_EDIT, extractScript(SNAG_LIST_EDIT), {
    __url: "https://example.com/snag-list-edit.html?id=list1",
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "list1",
    escapeHtml: (s) => String(s ?? ""),
    formatDate: (d) => d || "",
    showError: (el, err) => { el.textContent = err?.message || String(err); },
    clearError: (el) => { el.textContent = ""; },
    uploadImage: async () => "",
    todayISO: () => "2026-01-01",
    comparePlotNumbers: (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }),
    SNAG_PRIORITIES: SNAG_PRIORITIES2, SNAG_PRIORITY_LABEL: SNAG_PRIORITY_LABEL2, SNAG_PRIORITY_BADGE: SNAG_PRIORITY_BADGE2,
    SNAG_STATUS_LABEL: SNAG_STATUS_LABEL2, SNAG_STATUS_BADGE: SNAG_STATUS_BADGE2, SNAG_ROOMS: SNAG_ROOMS2, SNAG_TRADES: SNAG_TRADES2,
    categoriseSnag: () => ({ overdue: false, dueToday: false, dueSoon: false, highPriority: false }),
    assignSnag: loadAssignSnag(supabase),
    verifySnag: async () => {}, unverifySnag: async () => {},
    completeSnagWithPhoto: async () => {}, closeSnagWithEvidence: async () => {},
    submitSnagForReview: async () => {}, approveSnagReview: async () => {}, rejectSnagReview: async () => {},
    getSnagPhotos: async () => [], addSnagPhoto: async () => ({}), deleteSnagPhoto: async () => {},
    getSnagCompletionPhotoCounts: async () => ({}),
    createActionFromSnag: async () => ({}),
    ACTION_STATUS_LABEL: {}, ACTION_STATUS_BADGE: {},
    saveFileToDevice: async () => ({ method: "share", status: "saved" }),
    deviceSavePhotoFilename: () => "",
    deviceSaveStatusLabel: () => "",
    alert: (msg) => { store.alerts.push(msg); },
    confirm: () => true,
    prompt: () => "",
  });
}

test("snag-list-edit.html: quickAssign() Undo refuses and shows an error if someone else changed the assignee in the meantime", async () => {
  const store = {
    snagList: { id: "list1", project_id: "p1", plot_id: "plotA", title: "Snag List", projects: { id: "p1", name: "Test Site" }, plots: { id: "plotA", plot_number: "5" } },
    snags: [{ id: "s1", item_no: 1, location: "Kitchen", description: "Cracked tile", priority: "high", status: "open", plot_id: null, assigned_to: null }],
    alerts: [],
  };
  const { window } = await runSnagListEdit(store);
  await wait(30);

  await window.quickAssign("s1", "u2");
  await wait(20);
  assert.equal(store.snags[0].assigned_to, "u2");

  // Someone else reassigns it before Undo is clicked.
  store.snags[0].assigned_to = "u1";

  const toast = window.document.querySelector(".saved-toast");
  assert.ok(toast, "a Saved toast with Undo must appear");
  toast.querySelector("button").dispatchEvent(new window.Event("click", { bubbles: true }));
  await wait(20);

  assert.equal(store.snags[0].assigned_to, "u1", "Undo must NOT overwrite someone else's concurrent reassignment");
  assert.ok(store.alerts.some((m) => /someone else has already changed/i.test(m)), `expected a concurrency error, got: ${store.alerts.join(" | ")}`);
});

// ─── project.html: project status Undo ───────────────────────────────

const PROJECT_HTML = new URL("../../tracker/project.html", import.meta.url).pathname;

function projectSupabaseMock(store) {
  return {
    from(table) {
      if (table === "projects") {
        const api = {
          select() { return api; }, eq() { return api; }, order() { return api; },
          update(updates) { return concurrencyUpdateApi([store.project], updates); },
          single: async () => ({ data: store.project, error: null }),
          then(resolve) { resolve({ data: [store.project], error: null }); },
        };
        return api;
      }
      const api = {
        select() { return api; }, eq() { return api; }, order() { return api; }, not() { return api; }, is() { return api; }, in() { return api; },
        single: async () => ({ data: null, error: null }),
        maybeSingle: async () => ({ data: null, error: null }),
        then(resolve) { resolve({ data: [], error: null }); },
      };
      return api;
    },
  };
}

const RAG_LABEL = extractConst(APP_JS_SRC, "RAG_LABEL");
const CONTROL_LEVEL_BADGE = extractConst(APP_JS_SRC, "CONTROL_LEVEL_BADGE");
const PROJECT_ACTION_PRIORITY_LABEL = extractConst(APP_JS_SRC, "ACTION_PRIORITY_LABEL");
const PROJECT_ACTION_PRIORITY_BADGE = extractConst(APP_JS_SRC, "ACTION_PRIORITY_BADGE");
const PROJECT_ACTION_STATUS_LABEL = extractConst(APP_JS_SRC, "ACTION_STATUS_LABEL");
const PROJECT_ACTION_STATUS_BADGE = extractConst(APP_JS_SRC, "ACTION_STATUS_BADGE");
const ACTION_DUE_LABEL = extractConst(APP_JS_SRC, "ACTION_DUE_LABEL");
const ACTION_DUE_BADGE = extractConst(APP_JS_SRC, "ACTION_DUE_BADGE");
const EXTERNAL_WORKS_TAG = extractConst(APP_JS_SRC, "EXTERNAL_WORKS_TAG");

test("project.html: project status Undo refuses and shows an error if someone else changed it in the meantime", async () => {
  const store = {
    project: { id: "p1", name: "Red Dragon", status: "active", contract_ref: null, rag_status: "green", baseline_progress_pct: 10, actual_progress_pct: 10, total_plots: 0 },
    errors: [],
  };
  const supabase = projectSupabaseMock(store);
  supabase.auth = { getUser: async () => ({ data: { user: { id: "u1" } } }) };
  supabase.rpc = async (name) => {
    if (name === "get_my_role") return { data: "owner", error: null };
    if (name === "get_project_members") return { data: [{ member_id: "m1", user_id: "u1", email: "owner@example.com", role: "owner", joined_at: "2026-01-01T00:00:00Z" }], error: null };
    return { data: null, error: null };
  };
  const { window, document } = await runPage(PROJECT_HTML, extractScript(PROJECT_HTML), {
    __url: "https://example.com/project.html?id=p1",
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "p1",
    escapeHtml: (s) => String(s ?? ""),
    formatDate: (d) => d || "",
    showError: (el, err) => { el.textContent = err?.message || String(err); store.errors.push(el.textContent); },
    clearError: (el) => { el.textContent = ""; },
    RAG_LABEL,
    renderProgressBlock: () => "",
    geocodePostcode: async () => null,
    recalculateActualProgress: async () => store.project.actual_progress_pct,
    generateMissingPlots: async () => 0,
    suggestPlotProgress: async () => 0,
    EXTERNAL_WORKS_TAG,
    BUILD_MILESTONES: [],
    normalisedPackageShare: () => 0,
    externalWorksStale: () => false,
    externalWorksShareSet: () => new Set(),
    externalWorksSuggestions: () => [],
    EXTERNAL_WORKS_STALE_DAYS: 21,
    historyActorName: async () => "A team member",
    monthStartISO: () => "2026-09-01",
    getProjectControlSummary: async () => ({ status: { level: "on_track", label: "On Track", reason: "" }, counts: { openActions: 0, overdue: 0, dueToday: 0, dueSoon: 0, blocked: 0, highCritical: 0, overdueProgrammeActivities: 0, overdueProgrammeMilestones: 0, materialForecastLateProgrammeActivities: 0, forecastLateProgrammeMilestones: 0 } }),
    getAttentionActions: async () => [],
    getMemberEmailMap: async () => ({}),
    CONTROL_LEVEL_BADGE, ACTION_PRIORITY_LABEL: PROJECT_ACTION_PRIORITY_LABEL, ACTION_PRIORITY_BADGE: PROJECT_ACTION_PRIORITY_BADGE, ACTION_STATUS_LABEL: PROJECT_ACTION_STATUS_LABEL, ACTION_STATUS_BADGE: PROJECT_ACTION_STATUS_BADGE, ACTION_DUE_LABEL, ACTION_DUE_BADGE,
    isFindingOutstanding: () => false,
    categoriseSnag: () => ({ overdue: false }),
    isSnagOutstanding: () => false,
    getProjectPlotReadiness: async () => [],
    getMyCommercialRole: async () => null,
    commercialCapabilities: () => ({ canView: false }),
    getMyToolboxTalkRole: async () => null,
    toolboxTalkCapabilities: () => ({ canView: false }),
    getModuleRolesCatalog: async () => [],
    getProjectModuleRoles: async () => [],
    setProjectModuleRole: async () => {},
    getCommercialOwnerAccessUserIds: async () => new Set(),
  });
  await wait(40);

  const select = document.getElementById("statusSelect");
  assert.ok(select, "project.html must render a statusSelect");
  select.value = "on hold";
  fireEvent(select, "change");
  await wait(30);
  assert.equal(store.project.status, "on hold");

  // Someone else changes it before Undo is clicked.
  store.project.status = "complete";

  const undoBtn = document.querySelector(".saved-toast button");
  assert.ok(undoBtn, "a Saved toast with Undo must appear");
  fireEvent(undoBtn, "click");
  await wait(30);

  assert.equal(store.project.status, "complete", "Undo must NOT overwrite someone else's concurrent change");
  assert.ok(store.errors.some((m) => /someone else has already changed/i.test(m)), `expected a concurrency error, got: ${store.errors.join(" | ")}`);
});
