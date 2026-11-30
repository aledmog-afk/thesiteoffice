// XSS regression tests. Not an exhaustive sweep (see the Priority 2
// report for that — every innerHTML sink in the app was reviewed by
// hand) — this is a permanent regression net over the highest-value
// user-controlled rendering points, so a future edit that drops an
// escapeHtml() call gets caught automatically instead of by another
// manual audit.
//
// The strong assertion used throughout: after rendering, the element's
// .textContent reads back the EXACT original malicious string (proving
// it was HTML-entity-escaped then correctly un-escaped by the browser's
// own parser) AND no live <script> element or executable event-handler
// attribute exists anywhere in the rendered subtree. A payload that was
// merely stripped, truncated, or silently dropped would fail the first
// check; a payload that was insufficiently escaped would fail the second.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { progressHelpers } from "../lib/progress_helpers.mjs";
import { extractScript, runPage, wait } from "../lib/jsdom-harness.mjs";

const SCRIPT_PAYLOAD = "<script>alert(1)</script>";
const IMG_PAYLOAD = '<img src=x onerror=alert(1)>';

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");
function extractConst(name) {
  const m = APP_JS.match(new RegExp(`(?:export )?const ${name} = [\\s\\S]*?;\\n`));
  if (!m) throw new Error(`${name} not found in app.js`);
  return new Function(`${m[0].replace(/^export /, "")} return ${name};`)();
}
const SNAG_PRIORITIES = extractConst("SNAG_PRIORITIES");
const SNAG_PRIORITY_LABEL = extractConst("SNAG_PRIORITY_LABEL");
const SNAG_PRIORITY_BADGE = extractConst("SNAG_PRIORITY_BADGE");
const SNAG_STATUS_LABEL = extractConst("SNAG_STATUS_LABEL");
const SNAG_STATUS_BADGE = extractConst("SNAG_STATUS_BADGE");
const SNAG_ROOMS = extractConst("SNAG_ROOMS");
const SNAG_TRADES = extractConst("SNAG_TRADES");

function assertRenderedSafely(container, payload, fieldDescription) {
  assert.ok(
    container.innerHTML.includes(payload) === false || container.textContent.includes(payload),
    `${fieldDescription}: payload should appear as text`
  );
  assert.equal(container.querySelector("script"), null, `${fieldDescription}: must not create a live <script> element`);
  container.querySelectorAll("[onerror]").forEach((el) => {
    assert.fail(`${fieldDescription}: found a live onerror attribute — ${el.outerHTML}`);
  });
  assert.ok(container.textContent.includes(payload), `${fieldDescription}: the original text should still be readable via textContent (proves it was escaped, not stripped)`);
}

// ─── Unit level: escapeHtml() itself ──────────────────────────────
const escapeHtmlSrc = APP_JS.match(/export function escapeHtml\(str\)[\s\S]*?\n\}/)[0]
  .replace(/^export function escapeHtml\(str\)\s*\{/, "")
  .replace(/\}$/, "");
const escapeHtml = new Function(`return function escapeHtml(str) {\n${escapeHtmlSrc}\n}`)();

test("escapeHtml(): neutralises <script> and event-handler payloads at the character level", () => {
  const scriptOut = escapeHtml(SCRIPT_PAYLOAD);
  assert.ok(!scriptOut.includes("<script>"), "raw <script> tag must not survive escaping");
  assert.ok(scriptOut.includes("&lt;script&gt;"));

  const imgOut = escapeHtml(IMG_PAYLOAD);
  assert.ok(!imgOut.includes("<img"), "raw <img tag must not survive escaping");
  assert.ok(imgOut.includes("&lt;img"));
});

// ─── dashboard.html: site name + main contractor name ─────────────
test("dashboard.html: a malicious site name and contractor name render as inert text", async () => {
  const htmlPath = new URL("../../tracker/dashboard.html", import.meta.url).pathname;
  const project = {
    id: "p1", name: SCRIPT_PAYLOAD, main_contractor_name: IMG_PAYLOAD,
    rag_status: "green", status: "active", baseline_progress_pct: 0, actual_progress_pct: 0,
  };
  const supabase = {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    from(table) {
      const rows = table === "projects" ? [project] : [];
      const api = {
        select() { return api; }, eq() { return api; }, order() { return api; }, in() { return api; },
        range(start, end) { return { then(resolve) { resolve({ data: rows.slice(start, end + 1), error: null }); } }; },
        then(resolve) { resolve({ data: rows, error: null }); },
      };
      return api;
    },
  };
  const { document } = await runPage(htmlPath, extractScript(htmlPath), {
    ...progressHelpers,
    __url: "https://example.com/dashboard.html",
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    escapeHtml,
    formatDate: (d) => d || "",
    showError: () => {}, clearError: () => {},
    RAG_LABEL: { red: "Red", amber: "Amber", green: "Green" },
    renderProgressBlock: () => "",
    ACTION_PRIORITIES: ["low", "medium", "high", "critical"],
    ACTION_PRIORITY_LABEL: { low: "Low", medium: "Medium", high: "High", critical: "Critical" },
    createAction: async () => ({}),
    isPlatformAdmin: async () => false,
  });
  await wait(30);
  const grid = document.getElementById("grid");
  assertRenderedSafely(grid, SCRIPT_PAYLOAD, "dashboard.html site name");
  assertRenderedSafely(grid, IMG_PAYLOAD, "dashboard.html contractor name");
});

// ─── commercials.html: item title ──────────────────────────────────
test("commercials.html: a malicious commercial item title renders as inert text", async () => {
  const htmlPath = new URL("../../tracker/commercials.html", import.meta.url).pathname;
  const item = { id: "c1", title: SCRIPT_PAYLOAD, type: "early_warning", cost_impact: null, time_impact_days: null, status: "pending_client_review", weekly_report_id: null };
  const supabase = {
    from(table) {
      const api = {
        select() { return api; }, eq() { return api; }, order() { return api; }, single: async () => ({ data: { id: "p1", name: "Site" }, error: null }),
        then(resolve) {
          if (table === "commercial_items") resolve({ data: [item], error: null });
          else resolve({ data: [], error: null });
        },
      };
      return api;
    },
  };
  const { document } = await runPage(htmlPath, extractScript(htmlPath), {
    ...progressHelpers,
    __url: "https://example.com/commercials.html?project=p1",
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "p1",
    escapeHtml,
    formatGBP: () => null,
    showError: () => {}, clearError: () => {},
  });
  await wait(30);
  const rows = document.getElementById("itemRows");
  assertRenderedSafely(rows, SCRIPT_PAYLOAD, "commercials.html item title");
});

// ─── snag-list-edit.html: description, location, trade ─────────────
test("snag-list-edit.html: malicious snag description/location/trade render as inert text", async () => {
  const htmlPath = new URL("../../tracker/snag-list-edit.html", import.meta.url).pathname;
  const snag = {
    id: "s1", item_no: 1, plot_id: null, location: SCRIPT_PAYLOAD, description: IMG_PAYLOAD,
    trade: SCRIPT_PAYLOAD, status: "open", photo_url: null, delay_flag: false, delay_reason: null,
  };
  const snagList = { id: "l1", plot_id: null, title: "General", projects: { id: "p1", name: "Site", main_contractor_email: null }, plots: null };
  const supabase = {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    rpc: (name) => {
      if (name === "get_project_members") return { then: (resolve) => resolve({ data: [], error: null }) };
      if (name === "get_my_role") return { then: (resolve) => resolve({ data: "owner", error: null }) };
      return { then: (resolve) => resolve({ data: null, error: null }) };
    },
    from(table) {
      const api = {
        select() { return api; }, eq() { return api; }, order() { return api; }, in() { return api; },
        single: async () => (table === "snag_lists" ? { data: snagList, error: null } : { data: null, error: null }),
        then(resolve) {
          if (table === "snag_items") resolve({ data: [snag], error: null });
          else resolve({ data: [], error: null });
        },
      };
      return api;
    },
  };
  const { document } = await runPage(htmlPath, extractScript(htmlPath), {
    ...progressHelpers,
    __url: "https://example.com/snag-list-edit.html?id=l1",
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "l1",
    escapeHtml,
    formatDate: (d) => d || "",
    todayISO: () => "2026-01-01",
    comparePlotNumbers: (a, b) => String(a).localeCompare(String(b)),
    categoriseSnag: () => ({ overdue: false, dueToday: false, dueSoon: false, highPriority: false }),
    assignSnag: async () => {}, verifySnag: async () => {}, unverifySnag: async () => {}, createActionFromSnag: async () => {},
    SNAG_PRIORITIES, SNAG_PRIORITY_LABEL, SNAG_PRIORITY_BADGE, SNAG_STATUS_LABEL, SNAG_STATUS_BADGE, SNAG_ROOMS, SNAG_TRADES,
    showError: () => {}, clearError: () => {},
  });
  await wait(30);
  const rows = document.getElementById("snagRows");
  assertRenderedSafely(rows, IMG_PAYLOAD, "snag-list-edit.html description");
  assertRenderedSafely(rows, SCRIPT_PAYLOAD, "snag-list-edit.html location/trade");
});

// ─── snag-list-view.html: photo round-up caption (location/description) ─
test("snag-list-view.html: malicious location/description in the Photo Round-Up render as inert text", async () => {
  const htmlPath = new URL("../../tracker/snag-list-view.html", import.meta.url).pathname;
  const snag = {
    id: "s1", item_no: 1, location: SCRIPT_PAYLOAD, description: IMG_PAYLOAD,
    trade: "General", status: "open", photo_url: "https://example.com/photo.jpg",
    raised_date: "2026-01-01", delay_flag: false, delay_reason: null,
  };
  const snagList = { id: "l1", plot_id: null, title: "General", projects: { id: "p1", name: "Site", org_id: "org1", main_contractor_email: null, main_contractor_name: null, contract_ref: null }, plots: null };
  const supabase = {
    from(table) {
      const api = {
        select() { return api; }, eq() { return api; }, order() { return api; },
        single: async () => (table === "snag_lists" ? { data: snagList, error: null } : { data: null, error: null }),
        then(resolve) {
          if (table === "snag_items") resolve({ data: [snag], error: null });
          else resolve({ data: [], error: null });
        },
      };
      return api;
    },
  };
  const { document } = await runPage(htmlPath, extractScript(htmlPath), {
    ...progressHelpers,
    __url: "https://example.com/snag-list-view.html?id=l1",
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "l1",
    escapeHtml,
    formatDate: (d) => d || "",
    todayISO: () => "2026-01-01",
    getOrgLogoUrl: async () => null,
    isSnagOutstanding: (s) => !["closed", "rejected"].includes(s.status),
    SNAG_STATUS_LABEL, SNAG_STATUS_BADGE,
  });
  await wait(30);
  const doc = document.getElementById("doc");
  assertRenderedSafely(doc, IMG_PAYLOAD, "snag-list-view.html round-up description");
  assertRenderedSafely(doc, SCRIPT_PAYLOAD, "snag-list-view.html round-up location");
});

// ─── settings.html: organisation name goes through a safe sink by
// construction (an <input>'s .value property), never innerHTML ──────
test("settings.html: a malicious organisation name is set via .value (never interpreted as HTML)", async () => {
  const htmlPath = new URL("../../tracker/settings.html", import.meta.url).pathname;
  const supabase = {
    from(table) {
      const api = {
        select() { return api; }, eq() { return api; },
        single: async () => (table === "organisations" ? { data: { name: SCRIPT_PAYLOAD }, error: null } : { data: null, error: null }),
        maybeSingle: async () => ({ data: null, error: null }),
      };
      return api;
    },
  };
  const { document } = await runPage(htmlPath, extractScript(htmlPath), {
    ...progressHelpers,
    __url: "https://example.com/settings.html",
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getPrimaryOrganisation: async () => "org1",
    showError: () => {}, clearError: () => {},
    uploadPhoto: async () => "",
    THEME_OPTIONS: [], getTheme: () => "default", setTheme: () => {},
  });
  await wait(30);
  const input = document.getElementById("orgName");
  assert.equal(input.value, SCRIPT_PAYLOAD, "the raw name should be readable back from .value");
  // The page's own static <script src="js/theme-init.js"> (loaded in
  // every page's <head> for the colour-scheme picker) is expected here
  // — the real security property is that the malicious payload itself
  // never becomes a live script's content, not that zero <script>
  // elements exist on the page at all.
  const scripts = [...document.querySelectorAll("script")];
  assert.ok(scripts.every((s) => !s.textContent.includes("alert(1)")), "setting .value must never create a live <script> element containing the payload");
});
