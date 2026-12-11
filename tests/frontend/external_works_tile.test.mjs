// External / Engineering Works tile in project.html's Progress section —
// runs the page's REAL inline script under jsdom, with the real
// externalWorksStale() helper from app.js (via progressHelpers).
import { test } from "node:test";
import assert from "node:assert/strict";
import { progressHelpers } from "../lib/progress_helpers.mjs";
import { extractScript, runPage, wait } from "../lib/jsdom-harness.mjs";

const PROJECT_HTML = new URL("../../tracker/project.html", import.meta.url).pathname;

function mockSupabase({ project, role = "owner" }) {
  return {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    async rpc(name) {
      return name === "get_my_role" ? { data: role, error: null } : { data: [], error: null };
    },
    from(table) {
      const rows = table === "projects" ? [project] : [];
      const api = new Proxy({}, {
        get(_, prop) {
          if (prop === "then") return (resolve) => resolve({ data: rows, error: null, count: rows.length });
          if (prop === "single" || prop === "maybeSingle") return async () => ({ data: rows[0] || null, error: null });
          return () => api;
        },
      });
      return api;
    },
  };
}

async function runProjectPage(project, { role = "owner" } = {}) {
  const r = await runPage(PROJECT_HTML, extractScript(PROJECT_HTML), {
    ...progressHelpers,
    __url: "https://example.com/project.html?id=p1",
    supabase: mockSupabase({ project, role }),
    requireAuth: async () => ({ id: "u1" }), renderHeader: () => {}, getParam: () => "p1",
    escapeHtml: (s) => String(s ?? ""), formatDate: (d) => d || "",
    showError: (el, err) => { el.textContent = (err && err.message) || String(err); },
    clearError: (el) => { el.textContent = ""; },
    RAG_LABEL: { green: "Green", amber: "Amber", red: "Red" }, renderProgressBlock: () => "",
    geocodePostcode: async () => null, generateMissingPlots: async () => 0, monthStartISO: () => "2026-10-01",
    getProjectControlSummary: async () => ({ status: { level: "on_track", label: "On Track", reason: "" }, counts: {} }),
    getAttentionActions: async () => [], getMemberEmailMap: async () => ({}),
    CONTROL_LEVEL_BADGE: {}, ACTION_PRIORITY_LABEL: {}, ACTION_PRIORITY_BADGE: {}, ACTION_STATUS_LABEL: {}, ACTION_STATUS_BADGE: {}, ACTION_DUE_LABEL: {}, ACTION_DUE_BADGE: {},
    isFindingOutstanding: () => false, categoriseSnag: () => ({ overdue: false }), isSnagOutstanding: () => false,
    getProjectPlotReadiness: async () => [], getMyCommercialRole: async () => null, commercialCapabilities: () => ({ canView: false }),
    getMyToolboxTalkRole: async () => null, toolboxTalkCapabilities: () => ({ canView: false }),
  });
  await wait(40);
  return r;
}

const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
const BASE = { id: "p1", name: "Test Site", status: "active", rag_status: "green", external_works_pct: 35, external_works_share: 15, external_works_share_set_at: daysAgo(3), external_works_updated_at: daysAgo(3) };

test("project.html: the External / Engineering Works tile sits in the Progress section after Programme, as the same kind of anchor tile", async () => {
  const { document } = await runProjectPage(BASE);
  const tile = document.getElementById("externalWorksTile");
  assert.ok(tile, "tile exists");
  assert.equal(tile.tagName, "A");
  assert.equal(tile.className, "tile");
  assert.equal(tile.previousElementSibling.id, "programmeTile");
  assert.equal(tile.parentElement.previousElementSibling.textContent, "Progress");
  assert.equal(tile.querySelector(".tile-name").textContent, "External / Engineering Works");
});

test("project.html: the tile shows the project's external works percentage, formatted like the External Works card", async () => {
  const { document } = await runProjectPage({ ...BASE, external_works_pct: 35.25 });
  assert.equal(document.getElementById("externalWorksTilePct").textContent, "35.3%");
  assert.match(document.getElementById("externalWorksFacts").textContent, /35\.3%/);
});

test("project.html: a missing external works percentage shows the same '–' placeholder the other tiles start with", async () => {
  const { document } = await runProjectPage({ ...BASE, external_works_pct: null });
  assert.equal(document.getElementById("externalWorksTilePct").textContent, "–");
});

test("project.html: the amber 'Needs update' badge shows when externalWorksStale() says the figure is stale", async () => {
  const old = daysAgo(30);
  const { document } = await runProjectPage({ ...BASE, external_works_share_set_at: old, external_works_updated_at: old });
  const badge = document.getElementById("externalWorksTileStale");
  assert.equal(badge.textContent, "Needs update");
  assert.ok(badge.classList.contains("badge-amber"));
  assert.notEqual(badge.style.display, "none");
  assert.ok(document.getElementById("ewStale"), "the card's own stale flag agrees");
});

test("project.html: no badge when the figure is fresh, or when the stale check doesn't apply (share never set, site complete)", async () => {
  const fresh = await runProjectPage(BASE);
  assert.equal(fresh.document.getElementById("externalWorksTileStale").style.display, "none");

  const old = daysAgo(30);
  const neverSet = await runProjectPage({ ...BASE, external_works_share_set_at: null, external_works_updated_at: old });
  assert.equal(neverSet.document.getElementById("externalWorksTileStale").style.display, "none");

  const done = await runProjectPage({ ...BASE, status: "complete", external_works_share_set_at: old, external_works_updated_at: old });
  assert.equal(done.document.getElementById("externalWorksTileStale").style.display, "none");
});

test("project.html: the tile links to the existing #externalWorksCard on the same page, and clicking it lands on that hash", async () => {
  const { document, window } = await runProjectPage(BASE);
  const tile = document.getElementById("externalWorksTile");
  assert.equal(tile.getAttribute("href"), "#externalWorksCard");
  assert.ok(document.getElementById("externalWorksCard"), "the target card exists");
  // jsdom doesn't follow fragment links, so check the browser's own
  // preconditions for a same-page jump: an <a> whose href resolves to
  // an element on this page, and a plain click nothing cancels.
  assert.equal(new URL(tile.href, window.location.href).hash, "#externalWorksCard");
  assert.equal(new URL(tile.href, window.location.href).pathname, window.location.pathname);
  const click = new window.MouseEvent("click", { bubbles: true, cancelable: true });
  tile.dispatchEvent(click);
  assert.equal(click.defaultPrevented, false);
});

test("project.html: a snagging-only member sees neither the tile nor the External Works card; the owner sees both", async () => {
  const { document } = await runProjectPage(BASE, { role: "snagging" });
  assert.equal(document.getElementById("externalWorksTile").style.display, "none");
  assert.equal(document.getElementById("progressSectionWrap").style.display, "none");
  assert.equal(document.getElementById("externalWorksCard").style.display, "none");

  const owner = await runProjectPage(BASE, { role: "owner" });
  assert.notEqual(owner.document.getElementById("externalWorksTile").style.display, "none");
  assert.notEqual(owner.document.getElementById("progressSectionWrap").style.display, "none");
  assert.notEqual(owner.document.getElementById("externalWorksCard").style.display, "none");
});
