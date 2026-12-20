// Per-project Export, PR 3 of 4: fetches what the export needs, builds the
// workbook and the zip parts, and hands each part to the browser.
//
// Every read here runs as the signed-in user, so RLS and the storage
// policies decide what comes back; nothing in this file grants or checks
// access. Who may export at all is enforced by log_project_export() (v116),
// which runs first: if it refuses, nothing is fetched.
//
// The pure planning (options, file references, naming, dedupe, parts,
// manifest, README) is in export-planner.js. JSZip and SheetJS are the
// self-hosted copies in js/vendor/, loaded on demand like
// exportDocumentsZip() in app.js.
import { fetchAllRows, sanitizeExportFilename } from "./app.js?v=3be2d528b8";
import {
  normaliseExportOptions,
  planProjectExport,
  planWorkbookSheets,
  buildProjectExportManifestCsv,
  buildExportReadme,
  stripNeverExportColumns,
  guardFormulaText,
} from "./export-planner.js?v=3be2d528b8";

// Tables the planner reads file references from, by its data key.
export const EXPORT_PLANNER_TABLES = {
  plots: "plots",
  plotPhotos: "plot_photos",
  weeklyReports: "weekly_reports",
  monthlyReports: "monthly_reports",
  snagLists: "snag_lists",
  snagItems: "snag_items",
  snagPhotos: "snag_photos",
  hsAudits: "hs_audits",
  hsAuditItems: "hs_audit_items",
  inspectionFindings: "inspection_findings",
  inspections: "inspections",
  inspectionFindingPhotos: "inspection_finding_photos",
  handoverDocuments: "handover_documents",
  specifications: "specifications",
  drawingUploads: "drawing_uploads",
  drawingPages: "drawing_pages",
  drawings: "drawings",
  drawingPageAssignments: "drawing_page_assignments",
  documents: "documents",
  documentRevisions: "document_revisions",
};

// Workbook sheet (named by planWorkbookSheets) -> the table it lists.
// "Photo Index" is built from the plan, "Project Members" from the
// existing get_project_members() RPC (emails only where the exporter can
// already see them).
export const EXPORT_SHEET_TABLES = {
  "Weekly Reports": "weekly_reports",
  "Monthly Reports": "monthly_reports",
  "Weekly Report Diary": "weekly_report_diary_entries",
  "HS Audits": "hs_audits",
  "HS Audit Items": "hs_audit_items",
  "My Diary": "personal_diary_entries",
  "Snag Lists": "snag_lists",
  "Snag Items": "snag_items",
  "Snag Photos": "snag_photos",
  "Drawing Pins": "drawing_pins",
  "Documents": "documents",
  "Document Revisions": "document_revisions",
  "Drawings": "drawings",
  "Drawing Pages": "drawing_pages",
  "Drawing Uploads": "drawing_uploads",
  "Specifications": "specifications",
  "Project": "projects",
  "Plots": "plots",
  "Blocks": "blocks",
  "Block Milestones": "block_milestones",
  "Internal Milestones": "internal_milestones",
  "Progress Events": "progress_stage_events",
  "Progress Overrides": "plot_progress_overrides",
  "Progress Snapshots": "progress_snapshots",
  "External Works": "external_works_packages",
  "Quality Gates": "quality_gates",
  "Handover Documents": "handover_documents",
  "Plot Handover Confirmations": "plot_handover_confirmations",
  "RFIs": "rfis",
  "RFI Evidence": "rfi_evidence_links",
  "Inspections": "inspections",
  "Inspection Findings": "inspection_findings",
  "Actions": "actions",
  "General Queries": "general_queries",
  "Meeting Notes": "project_meeting_notes",
  "Toolbox Talks": "toolbox_talks",
  "Toolbox Talk Attendees": "toolbox_talk_attendees",
  "Programmes": "programmes",
  "Programme Activities": "programme_activities",
  "Project Members": "rpc:get_project_members",
  "Project Parties": "project_parties",
  "Commercial Items": "commercial_items",
  "Commercial Events": "commercial_events",
  "Dayworks": "dayworks",
  "Variations": "variations",
  "Commercial Line Items": "commercial_line_items",
  "Commercial Signatures": "commercial_signatures",
  "Report Commercial Notes": "report_commercial_notes",
};

// Room kept in every part for the manifest and README (and, in part 1,
// on top of the workbook's own measured size).
export const EXPORT_PART_OVERHEAD_BYTES = 1024 * 1024;

const MB = 1024 * 1024;
const LIST_PAGE = 1000;
const FETCH_CONCURRENCY = 4;
const EXCEL_CELL_MAX = 32000; // Excel's hard limit is 32,767 characters

// The ?v= stamp this module was loaded with: the deployed app version.
const APP_VERSION = (() => {
  try { return new URL(import.meta.url).searchParams.get("v") || ""; } catch { return ""; }
})();

const defaultLoadJSZip = () => import("./vendor/jszip/jszip.min.mjs");
const defaultLoadXLSX = () => import("./vendor/xlsx/xlsx.mjs");

export function exportAbortError() {
  return new DOMException("Export cancelled", "AbortError");
}
export function isExportAbort(err, signal) {
  return Boolean(signal?.aborted) || err?.name === "AbortError";
}
function throwIfAborted(signal) {
  if (signal?.aborted) throw exportAbortError();
}

// Today's date in the UK, as YYYY-MM-DD.
export function ukDateISO(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

export function exportPartCount(plan) {
  return Math.max(1, plan.parts.length);
}

export function exportZipFilename(plan, part) {
  const parts = exportPartCount(plan);
  return `${plan.rootFolder}${parts > 1 ? ` - Part ${part} of ${parts}` : ""}.zip`;
}

// ─── Records ──────────────────────────────────────────────────────

async function fetchExportTable(supabase, table, projectId, { exporterId, signal }) {
  if (table === "rpc:get_project_members") {
    const { data, error } = await supabase.rpc("get_project_members", { p_project_id: projectId });
    if (error) throw error;
    return data || [];
  }
  const orderColumn = table === "report_commercial_notes" ? "report_id" : "id";
  return fetchAllRows(() => {
    let q = supabase.from(table).select("*").eq(table === "projects" ? "id" : "project_id", projectId);
    // Personal diaries: only ever the exporter's own entries.
    if (table === "personal_diary_entries") q = q.eq("user_id", exporterId);
    q = q.order(orderColumn, { ascending: true });
    return signal ? q.abortSignal(signal) : q;
  });
}

async function fetchExportTables(supabase, tables, projectId, { exporterId, signal, onProgress }) {
  const rowsByTable = {};
  const list = [...tables];
  let done = 0;
  onProgress({ stage: "records", done, total: list.length });
  for (let i = 0; i < list.length; i += FETCH_CONCURRENCY) {
    throwIfAborted(signal);
    await Promise.all(list.slice(i, i + FETCH_CONCURRENCY).map(async (table) => {
      try {
        rowsByTable[table] = await fetchExportTable(supabase, table, projectId, { exporterId, signal });
      } catch (err) {
        if (isExportAbort(err, signal)) throw exportAbortError();
        const label = table.replace(/^rpc:/, "");
        throw new Error(`The export couldn't read ${label}: ${err?.message || err}`);
      }
      done += 1;
      onProgress({ stage: "records", done, total: list.length });
    }));
  }
  return rowsByTable;
}

// ─── File sizes ───────────────────────────────────────────────────

// Real sizes from storage metadata: one list() per folder that holds a
// referenced file. A file that isn't in its own folder's listing is
// missing; a listed file with no size reported keeps size null, which the
// planner treats as a full part of its own.
export async function listStoredObjectSizes(supabase, files, { signal } = {}) {
  const folders = new Map();
  for (const f of files) {
    const slash = f.name.lastIndexOf("/");
    const dir = slash >= 0 ? f.name.slice(0, slash) : "";
    folders.set(`${f.bucket}\n${dir}`, { bucket: f.bucket, dir });
  }
  const stored = [];
  for (const { bucket, dir } of folders.values()) {
    for (let offset = 0; ; offset += LIST_PAGE) {
      throwIfAborted(signal);
      const { data, error } = await supabase.storage.from(bucket).list(dir, { limit: LIST_PAGE, offset, sortBy: { column: "name", order: "asc" } }, { signal });
      if (error) {
        if (isExportAbort(error, signal)) throw exportAbortError();
        throw new Error(`The export couldn't check file sizes in ${bucket}: ${error.message || error}`);
      }
      for (const entry of data || []) {
        if (entry.id == null) continue; // a sub-folder, not a file
        const size = entry.metadata?.size;
        stored.push({ bucket, name: dir ? `${dir}/${entry.name}` : entry.name, size: size == null ? null : size });
      }
      if (!data || data.length < LIST_PAGE) break;
    }
  }
  return stored;
}

// ─── Workbook ─────────────────────────────────────────────────────

// Every text cell goes through the formula guard; objects (photo lists,
// JSON columns) are written as JSON text, then guarded too.
export function workbookCell(v) {
  if (v == null) return "";
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : guardFormulaText(String(v));
  let s = typeof v === "object" ? JSON.stringify(v) : String(v);
  if (s.length > EXCEL_CELL_MAX) s = `${s.slice(0, EXCEL_CELL_MAX)} …(truncated)`;
  return guardFormulaText(s);
}

export function workbookSheetRows(rows) {
  if (!rows.length) return [["No records"]];
  const columns = [];
  const seen = new Set();
  for (const r of rows) for (const k of Object.keys(r)) if (!seen.has(k)) { seen.add(k); columns.push(k); }
  return [columns.map(workbookCell), ...rows.map((r) => columns.map((c) => workbookCell(r[c])))];
}

function photoIndexRows(plan) {
  return plan.files.map((f) => ({
    zip_path: f.status === "missing" ? "" : f.zip_path,
    record_date: f.record_date,
    source_table: f.source_table,
    source_id: f.source_id,
    referenced_by: f.referenced_by.join("; "),
    bucket: f.bucket,
    object_name: f.name,
    bytes: f.bytes,
    status: f.status,
  }));
}

function rowsForSheet(table, rowsByTable, opts) {
  const tableName = table.replace(/^rpc:/, "");
  let rows = stripNeverExportColumns(tableName, rowsByTable[table] || []);
  // Legacy money columns on reports only go out with Commercial ticked.
  if (!opts.commercial && (tableName === "weekly_reports" || tableName === "monthly_reports")) {
    rows = rows.map(({ commercial_items, ...rest }) => rest);
  }
  return rows;
}

export function buildExportSheets(plan, rowsByTable) {
  return plan.sheets.map((name) => {
    if (name === "Photo Index") return { name, rows: workbookSheetRows(photoIndexRows(plan)) };
    const table = EXPORT_SHEET_TABLES[name];
    return { name, rows: workbookSheetRows(table ? rowsForSheet(table, rowsByTable, plan.options) : []) };
  });
}

export async function buildExportWorkbook(sheets, { loadXLSX = defaultLoadXLSX } = {}) {
  const XLSX = await loadXLSX();
  const wb = XLSX.utils.book_new();
  for (const s of sheets) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s.rows), s.name.slice(0, 31));
  return new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx", compression: true }));
}

// ─── Prepare ──────────────────────────────────────────────────────

// Records the export, then gathers everything needed to build the parts.
// `options` are the raw choices from the screen; only the planner's
// converted options (never "everything") reach log_project_export().
// If recording fails, nothing is fetched and the error is thrown.
export async function prepareProjectExport({
  supabase, projectId, project = {}, exporter = {}, options, canSeeCommercial = false,
  signal = null, onProgress = () => {}, exportedAt = new Date(), loadXLSX = defaultLoadXLSX,
} = {}) {
  const opts = normaliseExportOptions(options, { canSeeCommercial });
  throwIfAborted(signal);

  onProgress({ stage: "logging" });
  const { error: logError } = await supabase.rpc("log_project_export", { p_project_id: projectId, p_options: opts });
  if (logError) throw new Error(`The export couldn't be recorded, so it hasn't started: ${logError.message || logError}`);
  throwIfAborted(signal);

  const tables = new Set(Object.values(EXPORT_PLANNER_TABLES));
  for (const sheet of planWorkbookSheets(opts)) if (EXPORT_SHEET_TABLES[sheet]) tables.add(EXPORT_SHEET_TABLES[sheet]);
  tables.delete("personal_diary_entries");
  if (opts.include_own_diary && exporter.id) tables.add("personal_diary_entries");

  const rowsByTable = await fetchExportTables(supabase, tables, projectId, { exporterId: exporter.id, signal, onProgress });
  const data = Object.fromEntries(Object.entries(EXPORT_PLANNER_TABLES).map(([key, table]) => [key, rowsByTable[table] || []]));
  data.diaryEntries = rowsByTable.personal_diary_entries || [];

  const exportedOn = ukDateISO(exportedAt);
  const planArgs = { project, exporter, options: opts, canSeeCommercial, data, exportedOn };
  const draft = planProjectExport(planArgs);

  onProgress({ stage: "sizes" });
  const storedObjects = await listStoredObjectSizes(supabase, draft.files.filter((f) => f.status === "ok"), { signal });
  throwIfAborted(signal);
  const sized = planProjectExport({ ...planArgs, storedObjects });

  onProgress({ stage: "workbook" });
  const sheets = buildExportSheets(sized, rowsByTable);
  const workbook = sheets.length ? await buildExportWorkbook(sheets, { loadXLSX }) : null;
  throwIfAborted(signal);

  const plan = planProjectExport({ ...planArgs, storedObjects, reserveBytes: (workbook ? workbook.byteLength : 0) + EXPORT_PART_OVERHEAD_BYTES });
  return {
    options: opts,
    plan,
    project,
    exporter,
    exportedAt,
    workbook,
    workbookName: `${sanitizeExportFilename(`${project.name || "Project"} - Records`)}.xlsx`,
    appVersion: APP_VERSION,
  };
}

// ─── Parts ────────────────────────────────────────────────────────

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// JSZip's own stream, so Cancel can pause it mid-way rather than waiting
// for a 150 MB zip to finish.
function generateZipBlob(zip, signal, onPercent) {
  return new Promise((resolve, reject) => {
    const helper = zip.generateInternalStream({ type: "blob" });
    const onAbort = () => { helper.pause(); reject(exportAbortError()); };
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    helper.accumulate((meta) => {
      if (signal?.aborted) { helper.pause(); return; }
      onPercent(meta.percent || 0);
    }).then((blob) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) reject(exportAbortError());
      else resolve(blob);
    }, (err) => {
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
  });
}

// Downloads one part's files (one by one), adds manifest and README (and
// the workbook in part 1), and returns the zip as a Blob. A file that
// can't be downloaded becomes a "missing" row in that part's manifest and
// the export carries on.
export async function buildProjectExportPart(prepared, partNumber, { supabase, signal = null, onProgress = () => {}, loadJSZip = defaultLoadJSZip } = {}) {
  const { plan } = prepared;
  const parts = exportPartCount(plan);
  const files = plan.files.filter((f) => f.part === partNumber && f.status === "ok");
  const bytesTotal = files.reduce((sum, f) => sum + (f.bytes || 0), 0);
  const { default: JSZip } = await loadJSZip();
  let zip = new JSZip();
  try {
    const root = zip.folder(plan.rootFolder);
    const hashes = new Map();
    const results = new Map();
    const failed = [];
    let filesDone = 0;
    let bytesDone = 0;
    const report = (extra = {}) => onProgress({ stage: "downloading", part: partNumber, parts, filesDone, filesTotal: files.length, bytesDone, bytesTotal, ...extra });

    for (const f of files) {
      throwIfAborted(signal);
      report({ current: f.zip_path });
      const key = `${f.bucket}/${f.name}`;
      let bytes = null;
      try {
        const { data, error } = await supabase.storage.from(f.bucket).download(f.name, undefined, { signal });
        if (error) throw error;
        bytes = new Uint8Array(await data.arrayBuffer());
      } catch (err) {
        if (isExportAbort(err, signal)) throw exportAbortError();
        results.set(key, "missing");
        failed.push({ zip_path: f.zip_path, message: err?.message || String(err) });
      }
      if (bytes) {
        hashes.set(key, await sha256Hex(bytes));
        root.file(f.zip_path, bytes);
        bytesDone += bytes.byteLength;
      }
      filesDone += 1;
      report();
    }
    throwIfAborted(signal);

    if (partNumber === 1 && prepared.workbook) root.file(prepared.workbookName, prepared.workbook);
    root.file("manifest.csv", buildProjectExportManifestCsv(plan, { hashes, results, part: partNumber }));
    const partFiles = plan.files.filter((f) => f.part === partNumber);
    root.file("README.txt", buildExportReadme({
      project: prepared.project,
      exporter: prepared.exporter,
      options: prepared.options,
      exportedAt: prepared.exportedAt,
      part: partNumber,
      parts,
      appVersion: prepared.appVersion,
      counts: {
        files: partFiles.length - failed.length,
        missing: failed.length + (partNumber === 1 ? plan.files.filter((f) => f.status === "missing").length : 0),
        deduplicated: partFiles.reduce((sum, f) => sum + Math.max(0, f.referenced_by.length - 1), 0),
      },
    }));

    onProgress({ stage: "zipping", part: partNumber, parts, percent: 0 });
    const blob = await generateZipBlob(zip, signal, (percent) => onProgress({ stage: "zipping", part: partNumber, parts, percent }));
    return { blob, filename: exportZipFilename(plan, partNumber), failed };
  } finally {
    zip = null; // let the browser free the downloaded files as soon as it can
  }
}

// Same download approach as exportDocumentsZip() in app.js. The object
// URL is revoked a moment later rather than at once, so a slow browser
// has started reading a large blob before it goes.
export function downloadExportBlob(doc, blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = doc.createElement("a");
  a.href = url;
  a.download = filename;
  doc.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ─── Progress text ────────────────────────────────────────────────

const mb = (bytes) => (bytes / MB).toFixed(1);

export function describeExportProgress(p) {
  switch (p.stage) {
    case "logging": return "Recording the export…";
    case "records": return `Gathering records (${p.done} of ${p.total})…`;
    case "sizes": return "Checking file sizes…";
    case "workbook": return "Building the spreadsheet…";
    case "downloading": return `Part ${p.part} of ${p.parts}: ${p.filesDone} of ${p.filesTotal} files · ${mb(p.bytesDone)} of ${mb(p.bytesTotal)} MB`;
    case "zipping": return `Part ${p.part} of ${p.parts}: building the zip… ${Math.round(p.percent || 0)}%`;
    default: return "";
  }
}

// 0-100 for the progress bar, or null when there's no sensible figure.
export function exportProgressPercent(p) {
  if (p.stage === "records") return p.total ? Math.round((p.done / p.total) * 100) : 0;
  if (p.stage === "downloading") {
    if (p.bytesTotal > 0) return Math.min(100, Math.round((p.bytesDone / p.bytesTotal) * 100));
    return p.filesTotal ? Math.round((p.filesDone / p.filesTotal) * 100) : 100;
  }
  if (p.stage === "zipping") return Math.round(p.percent || 0);
  return null;
}

// One line describing the plan before part 1 starts.
export function describeExportPlan(plan) {
  const ok = plan.files.filter((f) => f.status === "ok");
  const missing = plan.files.length - ok.length;
  const known = ok.reduce((sum, f) => sum + (f.bytes || 0), 0);
  const unknown = ok.filter((f) => f.bytes == null).length;
  const parts = exportPartCount(plan);
  const bits = [`${ok.length} file${ok.length === 1 ? "" : "s"}, ${mb(known)} MB${unknown ? ` plus ${unknown} of unknown size` : ""}`, `${parts} part${parts === 1 ? "" : "s"}`];
  if (missing) bits.push(`${missing} missing (listed in manifest.csv)`);
  if (plan.parts.some((p) => p.oversized)) bits.push("one or more files are larger than 150 MB and get a part of their own");
  return bits.join(" · ");
}
