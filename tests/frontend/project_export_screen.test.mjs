// Per-project Export, PR 3 of 4: the Export card on project.html.
//
// project.html's REAL inline script runs under jsdom (tests/lib/
// jsdom-harness.mjs), wired to the REAL tracker/js/project-export.js and
// export-planner.js, the real self-hosted JSZip and SheetJS, and a mocked
// Supabase client. Each finished zip is read back and checked: the
// manifest, the workbook and the files inside it.
//
// The database is the real boundary (log_project_export() in v116, RLS,
// storage policies; see tests/security/v116_project_export_audit.test.mjs).
// What's shown here is the screen: who sees the card, the defaults, what
// gets sent to log_project_export(), parts, progress, Cancel, missing files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { progressHelpers } from "../lib/progress_helpers.mjs";
import { extractScript, runPage, wait } from "../lib/jsdom-harness.mjs";
import * as projectExport from "../../tracker/js/project-export.js";
import { commercialCapabilities } from "../../tracker/js/app.js";

const PROJECT_HTML = new URL("../../tracker/project.html", import.meta.url).pathname;
const { default: JSZip } = await import("../../tracker/js/vendor/jszip/jszip.min.mjs");
const XLSX = await import("../../tracker/js/vendor/xlsx/xlsx.mjs");

const P = "11111111-1111-4111-8111-111111111111";
const MB = 1024 * 1024;

function baseTables(extra = {}) {
  return {
    projects: [{ id: "p1", name: "Tudor Inn", org_id: "o1", invite_code: "SECRET-INVITE", snagging_invite_code: "SECRET-SNAG" }],
    weekly_reports: [{
      id: "w1", project_id: "p1", week_starting: "2026-12-07", prepared_by: "=HYPERLINK(\"http://evil\",\"x\")",
      progress_summary: "+44 7000 000000", commercial_items: [{ amount: 100 }],
      photos: [{ url: `https://abc.supabase.co/storage/v1/object/public/site-photos/${P}/reports/a.jpg`, caption: "@SUM(A1)" }, { url: `${P}/reports/b.jpg` }],
    }],
    documents: [{ id: "doc1", project_id: "p1", document_type: "other", title: "Programme", doc_number: null, current_revision_id: "r2", status: "current" }],
    document_revisions: [
      { id: "r1", project_id: "p1", document_id: "doc1", revision_number: 1, storage_bucket: "controlled-documents", file_url: `${P}/doc1/r1.pdf`, file_name: "prog.pdf", file_size: 3 },
      { id: "r2", project_id: "p1", document_id: "doc1", revision_number: 2, storage_bucket: "controlled-documents", file_url: `${P}/doc1/r2.pdf`, file_name: "prog.pdf", file_size: 3 },
    ],
    personal_diary_entries: [
      { id: "d-me", project_id: "p1", user_id: "u1", entry_date: "2026-12-01", body: "mine", photos: [] },
      { id: "d-other", project_id: "p1", user_id: "u2", entry_date: "2026-12-01", body: "someone else's", photos: [] },
    ],
    ...extra,
  };
}

function baseStored(extra = []) {
  return [
    { bucket: "site-photos", name: `${P}/reports/a.jpg`, size: 4, content: "AAAA" },
    { bucket: "site-photos", name: `${P}/reports/b.jpg`, size: 4, content: "BBBB" },
    { bucket: "controlled-documents", name: `${P}/doc1/r1.pdf`, size: 3, content: "R1!" },
    { bucket: "controlled-documents", name: `${P}/doc1/r2.pdf`, size: 3, content: "R2!" },
    ...extra,
  ];
}

const dirOf = (n) => (n.includes("/") ? n.slice(0, n.lastIndexOf("/")) : "");
const baseOf = (n) => n.slice(n.lastIndexOf("/") + 1);

function mockSupabase({ role = "owner", isAdmin = false, tables = baseTables(), stored = baseStored(), logError = null, download = null } = {}) {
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
        download: async (name, _opts, params) => {
          calls.download.push({ bucket, name, signal: params?.signal });
          calls.order.push("download");
          if (download) return download(bucket, name, params);
          const o = stored.find((x) => x.bucket === bucket && x.name === name);
          if (!o || o.downloadFails) return { data: null, error: { message: "Object not found" } };
          return { data: new Blob([o.content ?? "x"]), error: null };
        },
      }),
    },
  };
  return { supabase, calls };
}

async function runProjectPage({ role = "owner", isAdmin = false, commercialRole = null, tables, stored, logError, download } = {}) {
  const { supabase, calls } = mockSupabase({ role, isAdmin, tables, stored, logError, download });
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
  return { zip, names, text: (n) => zip.file(n).async("string"), bytes: (n) => zip.file(n).async("uint8array") };
}

function manifestRows(csv) {
  const [header, ...lines] = csv.split("\r\n");
  const cols = header.split(",");
  return lines.map((l) => {
    const cells = l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((c) => c.replace(/,$/, "").replace(/^"|"$/g, "").replace(/""/g, '"'));
    return Object.fromEntries(cols.map((c, i) => [c, cells[i]]));
  });
}

const $ = (document, id) => document.getElementById(id);
const logCalls = (calls) => calls.rpc.filter((c) => c.name === "log_project_export");

// ─── Who sees it ──────────────────────────────────────────────────

test("export card: shown to the project owner", async () => {
  const { document } = await runProjectPage({ role: "owner" });
  assert.equal($(document, "exportCard").style.display, "block");
});

test("export card: shown to an organisation admin who is a project member (collaborator)", async () => {
  const { document, calls } = await runProjectPage({ role: "collaborator", isAdmin: true });
  assert.equal($(document, "exportCard").style.display, "block");
  assert.equal(JSON.stringify(calls.rpc.find((c) => c.name === "is_org_admin").args), JSON.stringify({ p_org_id: "o1" }));
});

test("export card: shown to an organisation admin who is a snagging-only member", async () => {
  const { document } = await runProjectPage({ role: "snagging", isAdmin: true });
  assert.equal($(document, "exportCard").style.display, "block");
});

test("export card: hidden from an organisation admin who isn't a member of the project", async () => {
  // get_my_role() returns null when the user has no project_members row.
  const { document } = await runProjectPage({ role: null, isAdmin: true });
  assert.equal($(document, "exportCard").style.display, "none");
});

test("export card: hidden for a non-member with an unexpected role value", async () => {
  const { document } = await runProjectPage({ role: "viewer", isAdmin: true });
  assert.equal($(document, "exportCard").style.display, "none");
});

test("export card: hidden from a collaborator who isn't an org admin", async () => {
  const { document } = await runProjectPage({ role: "collaborator", isAdmin: false });
  assert.equal($(document, "exportCard").style.display, "none");
});

test("export card: hidden from a snagging-only member", async () => {
  const { document } = await runProjectPage({ role: "snagging", isAdmin: false });
  assert.equal($(document, "exportCard").style.display, "none");
});

test("export card: only a literal true from is_org_admin counts (an unexpected reply keeps it hidden)", async () => {
  const { document } = await runProjectPage({ role: "collaborator", isAdmin: [] });
  assert.equal($(document, "exportCard").style.display, "none");
});

// ─── Commercial box ───────────────────────────────────────────────

test("Commercial box: hidden when the user can't see commercial data", async () => {
  const { document } = await runProjectPage({ commercialRole: null });
  assert.equal($(document, "exportCommercialWrap").style.display, "none");
});

test("Commercial box: shown to a commercial viewer or contributor", async () => {
  for (const commercialRole of ["viewer", "contributor"]) {
    const { document } = await runProjectPage({ commercialRole });
    assert.equal($(document, "exportCommercialWrap").style.display, "", commercialRole);
  }
});

// ─── Defaults and what's sent ─────────────────────────────────────

test("defaults: Everything, nothing extra ticked; log_project_export gets the converted options with diaries, commercial and superseded off", async () => {
  const { document, calls, downloads } = await runProjectPage({ commercialRole: "contributor" });
  assert.equal($(document, "exportModeEverything").checked, true);
  assert.equal($(document, "exportScopes").disabled, true);
  for (const id of ["exportCommercial", "exportSuperseded", "exportOwnDiary"]) assert.equal($(document, id).checked, false, id);

  $(document, "exportStartBtn").click();
  await waitFor(() => downloads.length === 1);
  assert.deepEqual(logCalls(calls).map((c) => c.args), [{
    p_project_id: "p1",
    p_options: { photos: true, reports: true, snags: true, documents: true, records: true, commercial: false, include_superseded: false, include_own_diary: false, plots: "all" },
  }]);
  assert.ok(!calls.from.includes("personal_diary_entries"), "no diary rows are even fetched without the opt-in");
  const { names } = await unzip(downloads[0]);
  assert.ok(names.some((n) => n.endsWith("Programme - Rev 2.pdf")));
  assert.ok(!names.some((n) => n.includes("Rev 1")), "superseded revision left out by default");
});

test('"everything" never reaches log_project_export, in either mode, and it is called exactly once before any file download', async () => {
  for (const choose of [false, true]) {
    const { document, calls, downloads } = await runProjectPage({ commercialRole: "viewer" });
    if (choose) {
      $(document, "exportModeChoose").click();
      document.querySelector('[data-export-scope="photos"]').checked = true;
    }
    $(document, "exportCommercial").checked = true;
    $(document, "exportStartBtn").click();
    await waitFor(() => downloads.length === 1);
    const logs = logCalls(calls);
    assert.equal(logs.length, 1);
    assert.ok(!("everything" in logs[0].args.p_options), JSON.stringify(logs[0].args.p_options));
    assert.equal(logs[0].args.p_options.commercial, true);
    assert.deepEqual(Object.keys(logs[0].args.p_options).sort(), ["commercial", "documents", "include_own_diary", "include_superseded", "photos", "plots", "records", "reports", "snags"]);
    if (choose) assert.equal(logs[0].args.p_options.documents, false);
    const logAt = calls.order.indexOf("rpc:log_project_export");
    const firstDownloadAt = calls.order.indexOf("download");
    assert.ok(logAt >= 0 && firstDownloadAt > logAt, calls.order.join(", "));
  }
});

test("a Commercial tick can't be smuggled in by someone who can't see commercial data", async () => {
  const { document, calls, downloads } = await runProjectPage({ commercialRole: null });
  $(document, "exportCommercial").checked = true; // box is hidden, but force it
  $(document, "exportStartBtn").click();
  await waitFor(() => downloads.length === 1);
  assert.equal(logCalls(calls)[0].args.p_options.commercial, false);
  assert.ok(!calls.from.includes("dayworks") && !calls.from.includes("commercial_events"));
});

test("if recording the export fails, an error is shown and nothing is fetched or downloaded", async () => {
  const { document, calls, downloads } = await runProjectPage({ logError: { message: "Only a project owner or an organisation admin can export a project" } });
  const fromBefore = calls.from.length;
  $(document, "exportStartBtn").click();
  await waitFor(() => $(document, "exportErrorBox").textContent !== "");
  assert.match($(document, "exportErrorBox").textContent, /couldn't be recorded.*Only a project owner/);
  await wait(30);
  assert.equal(calls.from.length, fromBefore, "no table read after the refusal");
  assert.equal(calls.download.length, 0);
  assert.equal(downloads.length, 0);
  assert.equal($(document, "exportForm").style.display, "");
});

test("personal diary opt-in: only the exporter's own entries are fetched and written", async () => {
  const { document, downloads, calls } = await runProjectPage();
  $(document, "exportOwnDiary").checked = true;
  $(document, "exportStartBtn").click();
  await waitFor(() => downloads.length === 1);
  assert.equal(logCalls(calls)[0].args.p_options.include_own_diary, true);
  const { text, names } = await unzip(downloads[0]);
  const wbName = names.find((n) => n.endsWith("Records.xlsx"));
  const wb = XLSX.read(await (await unzip(downloads[0])).bytes(wbName), { type: "array" });
  const diary = XLSX.utils.sheet_to_json(wb.Sheets["My Diary"]);
  assert.deepEqual(diary.map((r) => r.id), ["d-me"]);
  assert.ok(text);
});

// ─── Workbook ─────────────────────────────────────────────────────

test("workbook: every text cell is formula-guarded, and secrets and legacy money columns stay out", async () => {
  const { document, downloads } = await runProjectPage();
  $(document, "exportStartBtn").click();
  await waitFor(() => downloads.length === 1);
  const z = await unzip(downloads[0]);
  const wb = XLSX.read(await z.bytes(z.names.find((n) => n.endsWith("Tudor Inn - Records.xlsx"))), { type: "array" });
  let textCells = 0;
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    for (const [addr, cell] of Object.entries(ws)) {
      if (addr.startsWith("!")) continue;
      assert.equal(cell.f, undefined, `${name}!${addr} must not be a formula`);
      if (cell.t === "s") {
        textCells++;
        assert.doesNotMatch(cell.v, /^[=+\-@\t\r]/, `${name}!${addr} = ${cell.v}`);
      }
    }
  }
  assert.ok(textCells > 20, `expected plenty of text cells, saw ${textCells}`);
  const weekly = XLSX.utils.sheet_to_json(wb.Sheets["Weekly Reports"]);
  assert.equal(weekly[0].prepared_by, "'=HYPERLINK(\"http://evil\",\"x\")");
  assert.equal(weekly[0].progress_summary, "'+44 7000 000000");
  assert.match(weekly[0].photos, /^\[\{"url"/);
  assert.ok(!("commercial_items" in weekly[0]), "legacy money column only with Commercial ticked");
  const project = XLSX.utils.sheet_to_json(wb.Sheets.Project);
  assert.ok(!("invite_code" in project[0]) && !("snagging_invite_code" in project[0]));
});

// ─── Parts and sizes ──────────────────────────────────────────────

test("sizes come from storage listings, one list() per folder holding a referenced file", async () => {
  const { document, downloads, calls } = await runProjectPage();
  $(document, "exportStartBtn").click();
  await waitFor(() => downloads.length === 1);
  assert.deepEqual(calls.list.map((l) => `${l.bucket}:${l.dir}`).sort(), [`controlled-documents:${P}/doc1`, `site-photos:${P}/reports`]);
});

test("a file whose size storage doesn't report gets a part of its own; parts download one at a time", async () => {
  const stored = baseStored().map((o) => (o.name.endsWith("b.jpg") ? { ...o, size: undefined } : o));
  const { document, downloads } = await runProjectPage({ stored });
  $(document, "exportStartBtn").click();
  await waitFor(() => downloads.length === 1);
  await waitFor(() => $(document, "exportNextPartBtn").style.display === "");
  assert.match($(document, "exportSummary").textContent, /1 of unknown size/);
  const parts = Number($(document, "exportNextPartBtn").textContent.match(/of (\d+)/)[1]);
  assert.ok(parts >= 2);
  assert.equal(downloads[0].filename, `Tudor Inn - Export - ${projectExport.ukDateISO()} - Part 1 of ${parts}.zip`);
  const first = await unzip(downloads[0]);
  assert.ok(!first.names.some((n) => n.includes("- 02.jpg")), "the unknown-size photo is not in part 1");

  const seen = [first];
  for (let n = 2; n <= parts; n++) {
    $(document, "exportNextPartBtn").click();
    await waitFor(() => downloads.length === n);
    seen.push(await unzip(downloads[n - 1]));
    if (n < parts) await waitFor(() => $(document, "exportNextPartBtn").style.display === "");
  }
  const holder = seen.find((z) => z.names.some((n) => n.endsWith("- 02.jpg")));
  assert.ok(holder, "the unknown-size photo is in a later part");
  assert.equal(holder.names.filter((n) => !/README|manifest/.test(n)).length, 1, "alone in its part");
  assert.ok(seen.every((z) => z.names.some((n) => n.endsWith("manifest.csv")) && z.names.some((n) => n.endsWith("README.txt"))));
  assert.equal(seen.filter((z) => z.names.some((n) => n.endsWith(".xlsx"))).length, 1, "workbook only in part 1");
  await waitFor(() => /Export complete/.test($(document, "exportProgressText").textContent));
});

test("progress: files done/total, current part and MB are shown while downloading, then completion", async () => {
  let seenTexts = [];
  let documentRef = null;
  const { document, downloads } = await runProjectPage({
    download: async (bucket, name) => {
      seenTexts.push(documentRef.getElementById("exportProgressText").textContent);
      return { data: new Blob(["xxxx"]), error: null };
    },
  });
  documentRef = document;
  $(document, "exportStartBtn").click();
  await waitFor(() => downloads.length === 1);
  assert.ok(seenTexts.includes("Part 1 of 1: 0 of 3 files · 0.0 of 0.0 MB"), seenTexts.join(" | "));
  assert.ok(seenTexts.some((t) => /^Part 1 of 1: 2 of 3 files/.test(t)), seenTexts.join(" | "));
  await waitFor(() => /Export complete: 1 part downloaded/.test($(document, "exportProgressText").textContent));
  assert.equal($(document, "exportProgressBar").value, 100);
  assert.equal($(document, "exportDoneBtn").style.display, "");
});

test("Cancel stops further downloads and zip building, downloads nothing, and resets the screen", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let started = 0;
  const { document, downloads, calls } = await runProjectPage({
    download: (bucket, name, params) => {
      started++;
      return new Promise((resolve, reject) => {
        params.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        gate.then(() => resolve({ data: new Blob(["x"]), error: null }));
      });
    },
  });
  $(document, "exportStartBtn").click();
  await waitFor(() => started === 1);
  $(document, "exportCancelBtn").click();
  assert.equal(calls.download[0].signal.aborted, true, "the in-flight download is aborted");
  release();
  await wait(80);
  assert.equal(started, 1, "no further files are fetched");
  assert.equal(downloads.length, 0, "nothing is downloaded");
  assert.equal($(document, "exportForm").style.display, "");
  assert.equal($(document, "exportRun").style.display, "none");
  assert.equal($(document, "exportErrorBox").textContent, "");
});

test("Cancel during zip building stops it before anything is downloaded", async () => {
  const controller = new AbortController();
  const prepared = {
    plan: { rootFolder: "Tudor Inn - Export - 2026-12-16", parts: [{ part: 1 }], files: Array.from({ length: 40 }, (_, i) => ({ bucket: "site-photos", name: `${P}/r/${i}.jpg`, zip_path: `Photos/${i}.jpg`, part: 1, status: "ok", bytes: 200000, referenced_by: [] })), unreadable: [] },
    options: { photos: true }, project: { name: "Tudor Inn" }, exporter: {}, exportedAt: new Date(), workbook: null, workbookName: "x.xlsx", appVersion: "",
  };
  const supabase = { storage: { from: () => ({ download: async () => ({ data: new Blob([new Uint8Array(200000)]), error: null }) }) } };
  let zipping = 0;
  const p = projectExport.buildProjectExportPart(prepared, 1, {
    supabase, signal: controller.signal,
    onProgress: (e) => { if (e.stage === "zipping" && e.percent > 0 && ++zipping === 3) controller.abort(); },
  });
  await assert.rejects(p, (err) => err.name === "AbortError");
  assert.ok(zipping >= 3);
});

// ─── Missing files ────────────────────────────────────────────────

test("missing files become 'missing' manifest rows and don't stop the export", async () => {
  // b.jpg isn't in storage at all; r2.pdf is listed but its download fails.
  const stored = baseStored()
    .filter((o) => !o.name.endsWith("b.jpg"))
    .map((o) => (o.name.endsWith("r2.pdf") ? { ...o, downloadFails: true } : o));
  const { document, downloads } = await runProjectPage({ stored });
  $(document, "exportStartBtn").click();
  await waitFor(() => downloads.length === 1);
  await waitFor(() => /Export complete/.test($(document, "exportProgressText").textContent));
  assert.match($(document, "exportProgressText").textContent, /1 file couldn't be downloaded/);
  assert.match($(document, "exportSummary").textContent, /1 missing/);
  const z = await unzip(downloads[0]);
  const rows = manifestRows(await z.text(z.names.find((n) => n.endsWith("manifest.csv"))));
  const byName = Object.fromEntries(rows.map((r) => [r.object_name, r]));
  assert.equal(byName[`${P}/reports/b.jpg`].status, "missing");
  assert.equal(byName[`${P}/reports/b.jpg`].zip_path, "");
  assert.equal(byName[`${P}/doc1/r2.pdf`].status, "missing");
  assert.equal(byName[`${P}/reports/a.jpg`].status, "ok");
  assert.match(byName[`${P}/reports/a.jpg`].sha256, /^[0-9a-f]{64}$/);
  assert.ok(z.names.some((n) => n.endsWith("2026-12-07 - Week 2026-12-07 - 01.jpg")), "the good photo is still in the zip");
  assert.equal(await z.text(z.names.find((n) => n.endsWith("- 01.jpg"))), "AAAA");
  assert.match(await z.text(z.names.find((n) => n.endsWith("README.txt"))), /Missing files: 2/);
});

// ─── Small pure helpers ───────────────────────────────────────────

test("workbookCell: numbers and booleans stay as they are; text and JSON are guarded; long text is cut to Excel's limit", () => {
  assert.equal(projectExport.workbookCell(5), 5);
  assert.equal(projectExport.workbookCell(false), false);
  assert.equal(projectExport.workbookCell(null), "");
  assert.equal(projectExport.workbookCell("=1"), "'=1");
  assert.equal(projectExport.workbookCell({ a: 1 }), '{"a":1}');
  assert.ok(projectExport.workbookCell("x".repeat(40000)).length < 32767);
});

test("describeExportProgress: each stage has plain wording", () => {
  assert.equal(projectExport.describeExportProgress({ stage: "downloading", part: 2, parts: 3, filesDone: 5, filesTotal: 9, bytesDone: 10 * MB, bytesTotal: 140 * MB }), "Part 2 of 3: 5 of 9 files · 10.0 of 140.0 MB");
  assert.equal(projectExport.describeExportProgress({ stage: "zipping", part: 1, parts: 1, percent: 42.4 }), "Part 1 of 1: building the zip… 42%");
  assert.equal(projectExport.describeExportProgress({ stage: "records", done: 3, total: 40 }), "Gathering records (3 of 40)…");
});
