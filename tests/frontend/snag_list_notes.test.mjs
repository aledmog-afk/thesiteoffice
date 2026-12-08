// v114: a "General notes" field on each snag list. snag-list-edit.html's
// and snag-list-view.html's real inline scripts under jsdom (same
// conventions as snag_move_to_plot.test.mjs and
// snag_list_view_pinned_drawings.test.mjs). Who may actually write the
// column is proven against a real database in
// tests/security/v114_snag_list_notes.test.mjs; this file proves what the
// PAGE does: an editor can save (and the page checks a row really came
// back before saying "saved"), a blocked save shows an error and never a
// saved message, a viewer only reads, and the printed sheet carries the
// notes above the items with line breaks kept and nothing injected.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, wait } from "../lib/jsdom-harness.mjs";

const EDIT = new URL("../../tracker/snag-list-edit.html", import.meta.url).pathname;
const VIEW = new URL("../../tracker/snag-list-view.html", import.meta.url).pathname;

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");
function extractConst(name) {
  const m = APP_JS.match(new RegExp(`(?:export )?const ${name} = [\\s\\S]*?;\\n`));
  assert.ok(m, `${name} not found in app.js`);
  return new Function(`${m[0].replace(/^export /, "")} return ${name};`)();
}
function extractFn(name) {
  const m = APP_JS.match(new RegExp(`export function ${name}\\([\\s\\S]*?\\n\\}\\n`));
  assert.ok(m, `${name} not found in app.js`);
  return new Function(`${m[0].replace(/^export /, "")} return ${name};`)();
}
const escapeHtml = extractFn("escapeHtml");
const SNAG_PRIORITIES = extractConst("SNAG_PRIORITIES");
const SNAG_PRIORITY_LABEL = extractConst("SNAG_PRIORITY_LABEL");
const SNAG_PRIORITY_BADGE = extractConst("SNAG_PRIORITY_BADGE");
const SNAG_STATUS_LABEL = extractConst("SNAG_STATUS_LABEL");
const SNAG_STATUS_BADGE = extractConst("SNAG_STATUS_BADGE");
const SNAG_ROOMS = extractConst("SNAG_ROOMS");
const SNAG_TRADES = extractConst("SNAG_TRADES");

const PROJECT = { id: "p1", name: "Test Site", org_id: "org1", main_contractor_email: "mc@test.com", main_contractor_name: "Main Co", contract_ref: null };
const plotList = (extra = {}) => ({ id: "list1", project_id: "p1", plot_id: "plotA", block_id: null, title: "Plot 5", notes: null, projects: PROJECT, plots: { id: "plotA", plot_number: "5" }, ...extra });
const blockList = (extra = {}) => ({ id: "list1", project_id: "p1", plot_id: null, block_id: "blockA", title: "1st fix", notes: null, projects: PROJECT, plots: null, ...extra });

// A stand-in for the real database's update path: `rowsBack` is what the
// RLS-filtered `update ... returning` would hand back (an empty array when
// the policy matched no row), `updateError` a hard error.
function makeSupabase(store) {
  return {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    rpc: async (name) => {
      if (name === "get_project_members") return { data: [], error: null };
      if (name === "get_my_role") return { data: store.role, error: null };
      if (name === "get_project_parties") return { data: null, error: { code: "PGRST202", message: "Could not find the function" } };
      return { data: null, error: null };
    },
    from(table) {
      const api = {
        select() { return api; },
        eq(col, val) { api._eq = { ...api._eq, [col]: val }; return api; },
        neq() { return api; },
        order() { return api; },
        in() { return api; },
        maybeSingle: async () => ({ data: null, error: null }),
        single: async () => (table === "snag_lists" ? { data: store.snagList, error: null } : { data: null, error: null }),
        then(resolve) {
          if (table === "snag_items") return resolve({ data: [], error: null });
          resolve({ data: [], error: null });
        },
        update(payload) {
          if (table !== "snag_lists") return { eq: async () => ({ error: null }) };
          const call = { payload: { ...payload }, eq: {}, selected: false }; // copied: the page runs in a vm realm, so deepEqual needs a same-realm object
          store.updates.push(call);
          const chain = {
            eq(col, val) { call.eq[col] = val; return chain; },
            select() {
              call.selected = true;
              return Promise.resolve(store.updateError
                ? { data: null, error: store.updateError }
                : { data: store.rowsBack(payload), error: null });
            },
            then(resolve, reject) { // an un-.select()ed update: PostgREST returns no rows at all
              return Promise.resolve({ data: null, error: null }).then(resolve, reject);
            },
          };
          return chain;
        },
        insert: async () => ({ error: null }),
        delete() { return api; },
      };
      return api;
    },
  };
}

function makeStore({ snagList, role = "owner", rowsBack, updateError = null }) {
  return {
    snagList, role, updateError, updates: [],
    rowsBack: rowsBack || ((payload) => [{ id: "list1", ...payload }]),
  };
}

async function runEdit(store) {
  return runPage(EDIT, extractScript(EDIT), {
    __url: "https://example.com/snag-list-edit.html?id=list1",
    supabase: makeSupabase(store),
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "list1",
    escapeHtml,
    formatDate: (d) => d || "",
    showError: (el, err) => { el.textContent = err?.message || String(err); el.style.display = "block"; },
    clearError: (el) => { el.textContent = ""; el.style.display = "none"; },
    uploadImage: async () => "",
    todayISO: () => "2026-01-01",
    comparePlotNumbers: (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }),
    SNAG_PRIORITIES, SNAG_PRIORITY_LABEL, SNAG_PRIORITY_BADGE, SNAG_STATUS_LABEL, SNAG_STATUS_BADGE, SNAG_ROOMS, SNAG_TRADES,
    categoriseSnag: () => ({ overdue: false, dueToday: false, dueSoon: false, highPriority: false }),
    assignSnag: async () => {}, verifySnag: async () => {}, unverifySnag: async () => {},
    completeSnagWithPhoto: async () => {}, closeSnagWithEvidence: async () => {},
    submitSnagForReview: async () => {}, approveSnagReview: async () => {}, rejectSnagReview: async () => {},
    getSnagPhotos: async () => [], addSnagPhoto: async () => ({}), deleteSnagPhoto: async () => {},
    getSnagCompletionPhotoCounts: async () => ({}),
    createActionFromSnag: async () => ({}),
    ACTION_STATUS_LABEL: {}, ACTION_STATUS_BADGE: {},
    saveFileToDevice: async () => ({ method: "share", status: "saved" }),
    deviceSavePhotoFilename: () => "",
    deviceSaveStatusLabel: () => "",
    alert: () => {}, confirm: () => true, prompt: () => "",
    moveSnagItemsToPlot: async () => 0,
  });
}

const visible = (el) => el.style.display !== "none";

test("edit page: an editor sees the notes box filled with the list's current notes", async () => {
  const store = makeStore({ snagList: plotList({ notes: "Access via the side gate." }) });
  const { document } = await runEdit(store);
  await wait(30);
  assert.ok(visible(document.getElementById("notesCard")));
  assert.ok(visible(document.getElementById("notesInput")));
  assert.equal(document.getElementById("notesInput").value, "Access via the side gate.");
  assert.ok(visible(document.getElementById("saveNotesBtn").parentElement));
  assert.equal(document.getElementById("notesReadOnly").style.display, "none");
});

test("edit page: saving sends only the notes, scoped to this list, and asks for the row back; a saved toast follows", async () => {
  const store = makeStore({ snagList: blockList() });
  const { document } = await runEdit(store);
  await wait(30);
  document.getElementById("notesInput").value = "  Flats 14-16 only.\nSecond line.  ";
  document.getElementById("saveNotesBtn").click();
  await wait(30);

  assert.equal(store.updates.length, 1);
  assert.deepEqual(store.updates[0].payload, { notes: "Flats 14-16 only.\nSecond line." }, "only the notes column, trimmed, line break kept");
  assert.deepEqual(store.updates[0].eq, { id: "list1" });
  assert.equal(store.updates[0].selected, true, "must use .select() so a policy-filtered (zero-row) update is detectable");
  assert.equal(document.getElementById("notesError").style.display, "none");
  assert.equal(document.getElementById("notesError").textContent, "");
  assert.match(document.querySelector(".saved-toast")?.textContent || "", /Notes saved/);
  assert.equal(document.getElementById("saveNotesBtn").disabled, false);
});

test("edit page: clearing the box saves null, not an empty string", async () => {
  const store = makeStore({ snagList: plotList({ notes: "Old note" }) });
  const { document } = await runEdit(store);
  await wait(30);
  document.getElementById("notesInput").value = "   ";
  document.getElementById("saveNotesBtn").click();
  await wait(30);
  assert.deepEqual(store.updates[0].payload, { notes: null });
  assert.equal(document.getElementById("notesInput").value, "");
  assert.match(document.querySelector(".saved-toast")?.textContent || "", /Notes saved/);
});

test("edit page: a save that returns no row (blocked by the database) shows an error and NEVER a saved toast", async () => {
  const store = makeStore({ snagList: plotList({ notes: "Original" }), rowsBack: () => [] });
  const { document } = await runEdit(store);
  await wait(30);
  document.getElementById("notesInput").value = "Changed";
  document.getElementById("saveNotesBtn").click();
  await wait(30);

  assert.equal(store.updates.length, 1);
  assert.match(document.getElementById("notesError").textContent, /weren't saved/i);
  assert.ok(visible(document.getElementById("notesError")));
  assert.equal(document.querySelector(".saved-toast"), null, "no saved toast when nothing was saved");
  assert.equal(document.getElementById("notesInput").value, "Changed", "the typed text is kept so it isn't lost");
  assert.equal(document.getElementById("saveNotesBtn").disabled, false);
});

test("edit page: a database error is shown as the error, with no saved toast", async () => {
  const store = makeStore({ snagList: plotList(), updateError: { message: "new row for relation \"snag_lists\" violates check constraint \"snag_lists_notes_length_check\"" } });
  const { document } = await runEdit(store);
  await wait(30);
  document.getElementById("notesInput").value = "x";
  document.getElementById("saveNotesBtn").click();
  await wait(30);
  assert.match(document.getElementById("notesError").textContent, /snag_lists_notes_length_check/);
  assert.equal(document.querySelector(".saved-toast"), null);
});

test("edit page: the notes box carries a 10,000 character limit matching the database check", async () => {
  const store = makeStore({ snagList: plotList() });
  const { document } = await runEdit(store);
  await wait(30);
  assert.equal(document.getElementById("notesInput").getAttribute("maxlength"), "10000");
});

for (const role of ["snagging", null]) {
  test(`edit page: a ${role ?? "role-less"} viewer sees the notes as read-only text — no textarea, no Save button, nothing written`, async () => {
    const store = makeStore({ snagList: plotList({ notes: "Line one\n<b>not bold</b>" }), role });
    const { document } = await runEdit(store);
    await wait(30);
    assert.ok(visible(document.getElementById("notesCard")));
    assert.equal(document.getElementById("notesInput").style.display, "none");
    assert.equal(document.getElementById("notesActions").style.display, "none");
    const ro = document.getElementById("notesReadOnly");
    assert.ok(visible(ro));
    assert.equal(ro.textContent, "Line one\n<b>not bold</b>");
    assert.equal(ro.querySelector("b"), null, "notes are text, never parsed as HTML");
    assert.equal(store.updates.length, 0);
  });
}

test("edit page: a viewer sees no notes card at all when the list has no notes", async () => {
  const store = makeStore({ snagList: plotList({ notes: null }), role: "snagging" });
  const { document } = await runEdit(store);
  await wait(30);
  assert.equal(document.getElementById("notesCard").style.display, "none");
});

test("edit page: on a database without v114 (no notes column in the row) the card stays hidden, even for an editor", async () => {
  const list = plotList();
  delete list.notes;
  const store = makeStore({ snagList: list });
  const { document } = await runEdit(store);
  await wait(30);
  assert.equal(document.getElementById("notesCard").style.display, "none");
});

// ─── The printed sheet (snag-list-view.html) ──────────────────────────

function viewCtx(list) {
  const snags = [
    { id: "s1", item_no: 1, location: "Kitchen", description: "Crack in wall", trade: "Plasterer", status: "open", photo_url: null, raised_date: "2026-11-01", delay_flag: false },
  ];
  const supabase = {
    from(table) {
      const api = {
        select() { return api; }, eq() { return api; }, order() { return api; },
        maybeSingle: async () => ({ data: null, error: null }),
        single: async () => (table === "snag_lists" ? { data: list, error: null } : { data: null, error: null }),
        then(resolve) { resolve(table === "snag_items" ? { data: snags, error: null } : { data: [], error: null }); },
      };
      return api;
    },
  };
  return {
    __url: "https://example.com/snag-list-view.html?id=list1",
    getParam: () => "list1",
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    escapeHtml,
    formatDate: (d) => d || "",
    todayISO: () => "2026-11-05",
    getOrgLogoUrl: async () => null,
    isSnagOutstanding: (s) => s.status === "open",
    SNAG_STATUS_LABEL: { open: "Open", closed: "Closed" },
    SNAG_STATUS_BADGE: { open: "badge-red", closed: "badge-green" },
    supabase,
    getDrawingPinsForSnagItems: async () => [],
    buildPinnedDrawingsHtml: () => "",
    getSitePhotoUrls: async () => new Map(),
  };
}

async function runView(list) {
  const { document } = await runPage(VIEW, extractScript(VIEW), viewCtx(list));
  await wait(30);
  return document.getElementById("doc");
}

test("PDF/print: notes appear above the items table under a General Notes heading, line breaks preserved", async () => {
  const doc = await runView(plotList({ notes: "Access via the side gate.\nKeys from the site cabin." }));
  const section = [...doc.querySelectorAll(".doc-section")].find((s) => /General Notes/.test(s.querySelector("h3")?.textContent || ""));
  assert.ok(section, "a General Notes section must be rendered");
  const body = section.querySelector(".body-text");
  assert.equal(body.textContent, "Access via the side gate.\nKeys from the site cabin.", "the stored line break must survive into the markup (the .body-text rule is white-space: pre-wrap)");
  const table = doc.querySelector("table.snag-table");
  assert.ok(section.compareDocumentPosition(table) & 4, "the notes come BEFORE the items table (DOCUMENT_POSITION_FOLLOWING)");
  assert.match(doc.textContent, /Crack in wall/, "the items still print");
});

test("PDF/print: notes on a block list print too", async () => {
  const doc = await runView(blockList({ notes: "Whole block: scaffold still up." }));
  assert.match(doc.textContent, /General Notes/);
  assert.match(doc.textContent, /scaffold still up/);
});

for (const [label, notes] of [["null", null], ["empty", ""], ["whitespace-only", "  \n "]]) {
  test(`PDF/print: the General Notes section is omitted entirely when notes are ${label}`, async () => {
    const doc = await runView(plotList({ notes }));
    assert.doesNotMatch(doc.textContent, /General Notes/);
    assert.match(doc.textContent, /Crack in wall/);
  });
}

test("PDF/print: a database without v114 (no notes column) prints exactly as before", async () => {
  const list = plotList();
  delete list.notes;
  const doc = await runView(list);
  assert.doesNotMatch(doc.textContent, /General Notes/);
  assert.match(doc.textContent, /Crack in wall/);
});

test("PDF/print: markup in notes is escaped, never injected", async () => {
  const doc = await runView(plotList({ notes: `<img src=x onerror="alert(1)"><script>alert(2)</script> & more` }));
  assert.equal(doc.querySelector('img[src="x"]'), null);
  assert.equal(doc.querySelector("script"), null);
  assert.match(doc.querySelector(".body-text").textContent, /<img src=x onerror="alert\(1\)"><script>alert\(2\)<\/script> & more/);
});
