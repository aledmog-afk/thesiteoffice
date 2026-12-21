// Per-project Export, PR 2 of 4: the pure export planner.
//
// Everything here is a pure function over data the caller has already
// fetched as the signed-in user (so RLS has already decided what is
// visible). No network, no DOM, no JSZip, no xlsx: PR 3 fetches the rows
// and the bytes, builds the workbook and the zips, and downloads them.
//
// Reused from app.js rather than re-implemented: sanitizeExportFilename,
// planDocumentExport (which itself uses exportFilenameFor and
// dedupeExportFilenames) and
// EXPORT_MAX_TOTAL_BYTES (the existing 150 MB Documents export cap).
import {
  sanitizeExportFilename,
  planDocumentExport,
  EXPORT_MAX_TOTAL_BYTES,
  EXPORT_FOLDER_BY_TYPE,
} from "./app.js?v=d04c344035";

export const EXPORT_PART_MAX_BYTES = EXPORT_MAX_TOTAL_BYTES; // 150 MB per zip part
export const SITE_PHOTOS_BUCKET = "site-photos";
export const CONTROLLED_DOCUMENTS_BUCKET = "controlled-documents";

// ─── Options ──────────────────────────────────────────────────────

export const EXPORT_SCOPES = ["photos", "reports", "snags", "documents", "records"];
export const EXPORT_BOOLEAN_OPTIONS = [...EXPORT_SCOPES, "everything", "commercial", "include_superseded", "include_own_diary"];

// Resolves the UI choices into the exact booleans the export runs with
// and log_project_export() records (v116 accepts every key below except
// "everything", which is expanded here and never sent).
//
//   everything: true  -> every scope on. Commercial comes on only if the
//                        user can already see commercial data.
//   otherwise         -> exactly the scopes ticked.
//   personal diary    -> excluded unless include_own_diary, and then only
//                        the exporter's own entries.
//   superseded        -> excluded unless include_superseded.
//   commercial        -> refused (throws) if asked for by a user who
//                        can't see commercial data.
// A UUID string, case-insensitive (matches whatever case Postgres
// happens to hand back from a uuid column, never assumes lowercase).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const EXPORT_PLOTS_MAX = 500;

// Format-only validation here — "every uuid belongs to a plot in this
// project" is the database's own job (log_project_export, v118), the
// one place that can actually check that server-side. A plot id this
// never matches any photo just yields an empty "Photos by plot"
// sub-folder for it, never an error.
function validatePlotsOption(value) {
  if (value === "all") return;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('Export option "plots" must be "all" or a non-empty array of plot ids.');
  }
  if (value.length > EXPORT_PLOTS_MAX) {
    throw new Error(`Export option "plots" cannot list more than ${EXPORT_PLOTS_MAX} plots.`);
  }
  for (const v of value) {
    if (typeof v !== "string" || !UUID_RE.test(v)) {
      throw new Error('Export option "plots" must contain only plot id strings.');
    }
  }
}

export function normaliseExportOptions(options = {}, { canSeeCommercial = false } = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("Export options must be an object.");
  }
  for (const [key, value] of Object.entries(options)) {
    if (key === "plots") { validatePlotsOption(value); continue; }
    if (!EXPORT_BOOLEAN_OPTIONS.includes(key)) throw new Error(`Unknown export option "${key}".`);
    if (typeof value !== "boolean") throw new Error(`Export option "${key}" must be true or false.`);
  }
  const everything = options.everything === true;
  const out = {};
  for (const scope of EXPORT_SCOPES) out[scope] = everything || options[scope] === true;

  if (options.commercial === true && !canSeeCommercial) {
    throw new Error("Commercial data can only be exported by someone who can already see it.");
  }
  // With "everything", an explicit commercial: false (the separate
  // Commercial tick box left unticked) still keeps commercial out.
  out.commercial = canSeeCommercial && (options.commercial === true || (everything && options.commercial !== false));
  out.include_superseded = options.include_superseded === true;
  out.include_own_diary = options.include_own_diary === true;
  out.plots = options.plots === undefined ? "all" : options.plots;

  if (!EXPORT_SCOPES.some((s) => out[s]) && !out.commercial) {
    throw new Error("Choose at least one thing to export.");
  }
  return out;
}

// ─── Storage references ───────────────────────────────────────────

// Turns any stored file reference into { bucket, name }, or null if it
// isn't a storage reference. A faithful port of the normalisation in the
// stray-file review (it existed only as SQL, used read-only against the
// live database): full URLs of the form
//   /storage/v1/object/public|sign|authenticated/<bucket>/<name>
//   /storage/v1/render/image/public|sign|authenticated/<bucket>/<name>
// give their own bucket and name (query string and fragment dropped);
// a bare path belongs to bucketHint, or site-photos when none is given;
// anything with a scheme (data:, blob:, https: elsewhere) or starting
// with "/" is not a reference. The name is percent-decoded.
const STORAGE_URL_RE = /\/storage\/v1\/(?:object|render\/image)\/(?:public|sign|authenticated)\/([^/?#]+)\/([^?#]+)/;

function decodeName(enc) {
  if (!/%[0-9A-Fa-f]{2}/.test(enc)) return enc;
  try {
    return decodeURIComponent(enc.replace(/%(?![0-9A-Fa-f]{2})/g, "%25"));
  } catch {
    return enc; // malformed escape: keep as stored rather than fail the export
  }
}

export function normaliseStorageRef(ref, bucketHint = null) {
  if (typeof ref !== "string" || ref === "") return null;
  const m = STORAGE_URL_RE.exec(ref);
  let bucket;
  let enc;
  if (m) {
    bucket = m[1];
    enc = m[2];
  } else {
    if (/^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith("/")) return null;
    bucket = bucketHint || SITE_PHOTOS_BUCKET;
    enc = ref.split("?")[0].split("#")[0];
  }
  if (!bucket || !enc) return null;
  return { bucket, name: decodeName(enc) };
}

// ─── Naming ───────────────────────────────────────────────────────

function dateOnly(value) {
  if (!value) return "";
  const s = String(value);
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : "";
}
function monthOf(value) {
  const d = dateOnly(value);
  return d ? d.slice(0, 7) : "Undated";
}
function extOf(name) {
  const base = String(name || "").split("/").pop();
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, "") : "";
}
function safeSegment(value, fallback = "Untitled") {
  return sanitizeExportFilename(value) || fallback;
}

// Windows reserved device names can't be files even with an extension.
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
function safeFileName(value) {
  const s = safeSegment(value);
  return WINDOWS_RESERVED_RE.test(s) ? `_${s}` : s;
}

// ─── Collecting references ────────────────────────────────────────

// Folder priority when one object is referenced from several places: the
// lowest number wins, so a snag photo that is really a weekly report
// photo is stored once, under Weekly Reports.
const SOURCE_PRIORITY = {
  plot_photo: 1,
  weekly_report: 2,
  monthly_report: 3,
  snag: 4,
  diary: 5,
  hs_audit: 6,
  inspection: 7,
  handover: 8,
  document: 9,
  drawing: 10,
  specification: 11,
};

const arr = (v) => (Array.isArray(v) ? v : []);
const byId = (rows) => new Map(arr(rows).map((r) => [r.id, r]));

// ─── Photos by plot (Plot Photos PR 4 of 5) ───────────────────────
// Every plot-linkable photo source — direct plot_photos uploads,
// weekly report photos (plot_id only, never plot_area text), snag
// photos (coalesce(snag_items.plot_id, snag_lists.plot_id), same as
// plot-detail.html's own merged timeline), and inspection finding
// photos (coalesce(photo's own plot_id, finding's plot_id)) — files
// under "Photos by plot/<plot>/During build|Handover/", or
// "Photos by plot/Not linked to a plot/" when there's no valid
// plot_id at all. Monthly report photos are never re-added here: they
// are a verbatim copy of a weekly report photo (same stored object),
// so the existing object-key dedup below already collapses them onto
// the weekly report's own (plot-aware) entry — nothing to do.

// One folder name per plot, sanitized and deduped case-insensitively
// (Windows/macOS treat "Plot 5" and "PLOT 5" as the same folder) —
// same dedupe rule as file names within a folder, just applied to the
// plot folder names themselves, in a stable (plot_number) order.
function buildPlotFolderNames(plots) {
  const sorted = [...arr(plots)].sort((a, b) =>
    String(a.plot_number ?? "").localeCompare(String(b.plot_number ?? ""), undefined, { numeric: true }));
  const names = dedupeNamesCaseInsensitive(sorted.map((p) => safeSegment(p.plot_number, "Plot")));
  const map = new Map();
  sorted.forEach((p, i) => map.set(p.id, names[i]));
  return map;
}

// null/undefined/"" all mean "no plot" — never matched against a real
// plot id, same "blank means unlinked" rule as everywhere else in this
// feature.
function plotPhotoFolder(plotId, stageFolder, plotFolderNames) {
  if (!plotId) return ["Photos by plot", "Not linked to a plot"];
  return ["Photos by plot", plotFolderNames.get(plotId) || "Unknown plot", stageFolder];
}

// opts.plots is "all" (no filter) or an array of selected plot ids. An
// unlinked photo always passes — the filter only ever excludes photos
// linked to a plot the user didn't pick, never touches the "Not linked
// to a plot" bucket.
function plotIncluded(plotId, plotFilterSet) {
  if (!plotFilterSet) return true;
  if (!plotId) return true;
  return plotFilterSet.has(plotId);
}

function diaryPhotoRef(p) {
  if (typeof p === "string") return p;
  if (p && typeof p === "object") return p.path || p.url || null;
  return null;
}

// Gathers every file reference the chosen scopes include, as
// { ref, bucketHint, source, table, id, column, date, label, folder }.
function collectReferences(data, opts, exporterId) {
  const refs = [];
  const add = (r) => { if (r.ref) refs.push(r); };

  const plotFolderNames = buildPlotFolderNames(data.plots);
  const plotFilterSet = Array.isArray(opts.plots) ? new Set(opts.plots) : null; // null = "all"

  if (opts.photos) {
    for (const pp of arr(data.plotPhotos)) {
      const plotId = pp.plot_id || null;
      if (!plotIncluded(plotId, plotFilterSet)) continue;
      add({
        ref: pp.path, source: "plot_photo", table: "plot_photos", id: pp.id, column: "path",
        date: pp.taken_on || pp.created_at, label: pp.caption || "Plot photo", index: 1,
        folder: plotPhotoFolder(plotId, pp.stage === "handover" ? "Handover" : "During build", plotFolderNames),
      });
    }
  }

  if (opts.photos || opts.reports) {
    for (const wr of arr(data.weeklyReports)) {
      arr(wr.photos).forEach((p, i) => {
        const plotId = p && typeof p === "object" ? (p.plot_id || null) : null;
        if (!plotIncluded(plotId, plotFilterSet)) return;
        add({
          ref: p && typeof p === "object" ? p.url : p,
          source: "weekly_report", table: "weekly_reports", id: wr.id, column: "photos",
          date: wr.week_starting, label: `Week ${dateOnly(wr.week_starting)}`, index: i + 1,
          folder: plotPhotoFolder(plotId, "During build", plotFolderNames),
        });
      });
    }
    // Monthly report photos are a verbatim copy of a weekly report
    // photo (same stored object) — the plot filter is applied here too
    // so an excluded plot's photo can never slip back in through this
    // second reference to the very same file, but the folder itself
    // stays the old generic "Monthly Reports" one: it only matters if
    // this object is somehow NOT already deduped onto its weekly
    // report entry above (the normal case always dedupes, since
    // monthly report generation copies the photo object, url included,
    // verbatim — see Plot Photos PR 2).
    for (const mr of arr(data.monthlyReports)) {
      arr(mr.photos).forEach((p, i) => {
        const plotId = p && typeof p === "object" ? (p.plot_id || null) : null;
        if (!plotIncluded(plotId, plotFilterSet)) return;
        add({
          ref: p && typeof p === "object" ? p.url : p,
          source: "monthly_report", table: "monthly_reports", id: mr.id, column: "photos",
          date: mr.month, label: `Month ${monthOf(mr.month)}`, index: i + 1,
          folder: ["Photos", "Monthly Reports", monthOf(mr.month)],
        });
      });
    }
  }

  if (opts.photos || opts.snags) {
    const lists = byId(data.snagLists);
    const snags = byId(data.snagItems);
    // coalesce(snag_items.plot_id, snag_lists.plot_id) — same fallback
    // as plot-detail.html's own merged timeline (Plot Photos PR 3).
    const snagPlotId = (s) => {
      if (!s) return null;
      if (s.plot_id) return s.plot_id;
      const list = lists.get(s.snag_list_id);
      return list ? (list.plot_id || null) : null;
    };
    for (const s of arr(data.snagItems)) {
      const plotId = snagPlotId(s);
      if (!plotIncluded(plotId, plotFilterSet)) continue;
      add({
        ref: s.photo_url, source: "snag", table: "snag_items", id: s.id, column: "photo_url",
        date: s.raised_date, label: s.item_no != null ? `Snag ${s.item_no}` : "Snag", index: 1,
        folder: plotPhotoFolder(plotId, "During build", plotFolderNames),
      });
    }
    for (const sp of arr(data.snagPhotos)) {
      const s = snags.get(sp.snag_id);
      const plotId = snagPlotId(s);
      if (!plotIncluded(plotId, plotFilterSet)) continue;
      add({
        ref: sp.photo_url, source: "snag", table: "snag_photos", id: sp.id, column: "photo_url",
        date: sp.created_at, label: `${s && s.item_no != null ? `Snag ${s.item_no}` : "Snag"} ${sp.kind || ""}`.trim(), index: 1,
        folder: plotPhotoFolder(plotId, "During build", plotFolderNames),
      });
    }
  }

  // Personal diary: only with the opt-in, and only the exporter's own entries.
  if (opts.include_own_diary && (opts.photos || opts.reports) && exporterId) {
    for (const d of arr(data.diaryEntries)) {
      if (d.user_id !== exporterId) continue;
      arr(d.photos).forEach((p, i) => add({
        ref: diaryPhotoRef(p), source: "diary", table: "personal_diary_entries", id: d.id, column: "photos",
        date: d.entry_date, label: `Diary ${dateOnly(d.entry_date)}`, index: i + 1,
        folder: ["Photos", "Diary", monthOf(d.entry_date)],
      }));
    }
  }

  if (opts.photos || opts.reports || opts.records) {
    const audits = byId(data.hsAudits);
    for (const a of arr(data.hsAudits)) {
      add({
        ref: a.file_url, source: "hs_audit", table: "hs_audits", id: a.id, column: "file_url",
        date: a.conducted_date || a.month, label: `HS Audit ${dateOnly(a.conducted_date || a.month)}`, index: 1,
        originalName: a.file_name, folder: null,
      });
    }
    for (const it of arr(data.hsAuditItems)) {
      const a = audits.get(it.audit_id);
      add({
        ref: it.photo_url, source: "hs_audit", table: "hs_audit_items", id: it.id, column: "photo_url",
        date: a ? (a.conducted_date || a.month) : null, label: `HS Audit ${a ? dateOnly(a.conducted_date || a.month) : ""} ${it.item_name || ""}`.trim(), index: 1,
        folder: null,
      });
    }
  }

  if (opts.photos || opts.records) {
    const findings = byId(data.inspectionFindings);
    const inspections = byId(data.inspections);
    for (const fp of arr(data.inspectionFindingPhotos)) {
      const f = findings.get(fp.finding_id);
      const insp = f ? inspections.get(f.inspection_id) : null;
      // coalesce(the photo's own plot_id, its finding's plot_id) — same
      // fallback as plot-detail.html's own merged timeline.
      const plotId = fp.plot_id || (f ? f.plot_id : null) || null;
      if (!plotIncluded(plotId, plotFilterSet)) continue;
      add({
        ref: fp.photo_url, source: "inspection", table: "inspection_finding_photos", id: fp.id, column: "photo_url",
        date: insp ? insp.inspection_date : fp.created_at, label: `Inspection ${insp ? dateOnly(insp.inspection_date) : ""}`.trim(), index: 1,
        folder: plotPhotoFolder(plotId, "During build", plotFolderNames),
      });
    }
  }

  if (opts.photos || opts.records) {
    for (const h of arr(data.handoverDocuments)) {
      add({
        ref: h.file_url, source: "handover", table: "handover_documents", id: h.id, column: "file_url",
        date: h.updated_at, label: h.title || h.doc_key || "Handover document", index: 1,
        originalName: h.file_name, folder: null,
      });
    }
  }

  if (opts.documents) {
    for (const s of arr(data.specifications)) {
      const ext = extOf(String(s.spec_url || "").split("?")[0]);
      const title = safeSegment(s.spec_name || "Specification");
      add({
        ref: s.spec_url, source: "specification", table: "specifications", id: s.id, column: "spec_url",
        date: s.created_at, label: s.spec_name || "Specification", index: 1,
        originalName: ext ? `${title}.${ext}` : title, keepOriginalName: true,
        folder: ["Documents", EXPORT_FOLDER_BY_TYPE.specification],
      });
    }
  }
  // Plan §1: drawing page images are part of both "Documents & drawings"
  // and "Records"; drawing source files only of "Documents & drawings".
  const uploads = byId(data.drawingUploads);
  if (opts.documents) {
    for (const u of arr(data.drawingUploads)) {
      add({
        ref: u.source_file_url, source: "drawing", table: "drawing_uploads", id: u.id, column: "source_file_url",
        date: u.uploaded_at, label: u.source_file_name || "Drawing source", index: 1, originalName: u.source_file_name,
        folder: ["Drawings", "Source"], keepOriginalName: true,
      });
    }
  }
  if (opts.documents || opts.records) {
    const drawings = arr(data.drawings);
    const assignments = arr(data.drawingPageAssignments);
    for (const pg of arr(data.drawingPages)) {
      const current = drawings.find((d) => d.current_page_id === pg.id);
      const assigned = assignments.filter((a) => a.drawing_page_id === pg.id);
      const isHistory = !current && assigned.length > 0 && assigned.every((a) => a.superseded_at);
      if (isHistory && !opts.include_superseded) continue;
      const drawing = current || drawings.find((d) => assigned.some((a) => a.drawing_id === d.id));
      const title = drawing ? drawing.title : (uploads.get(pg.drawing_upload_id) || {}).source_file_name || "Drawing";
      add({
        ref: pg.image_url, source: "drawing", table: "drawing_pages", id: pg.id, column: "image_url",
        date: pg.created_at, label: `${title} page ${pg.page_number || 1}`, index: 1,
        folder: isHistory ? ["Drawings", safeSegment(title), "Revision History"] : ["Drawings", safeSegment(title)],
      });
    }
  }

  return refs;
}

// H&S and handover files can be photos or PDFs: photos go under Photos/,
// anything else under Attachments/, keeping the same grouping.
function folderForGeneric(r, name) {
  if (r.folder) return r.folder;
  const isImage = ["jpg", "jpeg", "png", "webp", "gif"].includes(extOf(name));
  const top = isImage ? "Photos" : "Attachments";
  if (r.source === "hs_audit") return [top, "HS Audits", monthOf(r.date)];
  if (r.source === "handover") return [top, "Handover"];
  return [top, "Other"];
}

// ─── Planning ─────────────────────────────────────────────────────

function compareRefs(a, b) {
  return SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source]
    || String(a.date || "").localeCompare(String(b.date || ""))
    || String(a.id || "").localeCompare(String(b.id || ""))
    || (a.index || 0) - (b.index || 0);
}

function refLabel(r) {
  return `${r.table}:${r.id}:${r.column}`;
}

// storedObjects: optional array or Map of known storage objects with
// sizes, as { bucket, name, size } (PR 3 builds it from storage listing
// or download results). When given, a referenced object not in it is
// planned as "missing". A size that storage didn't report stays null
// (unknown), never 0. When omitted, sizes come from
// document_revisions.file_size where known, else null, and nothing is
// marked missing until download time.
function knownSize(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function storedIndex(storedObjects) {
  if (!storedObjects) return null;
  const m = new Map();
  const entries = storedObjects instanceof Map ? [...storedObjects].map(([k, v]) => ({ key: k, ...(typeof v === "object" ? v : { size: v }) })) : storedObjects;
  for (const o of entries) {
    const key = o.key || `${o.bucket || SITE_PHOTOS_BUCKET}/${o.name}`;
    m.set(key, knownSize(o.size));
  }
  return m;
}

// exportedOn: the export date as "YYYY-MM-DD" (UK date), used in the root
// folder name. Passed in rather than read from the clock so the planner
// stays deterministic.
// reserveBytes: room kept free in every part for what PR 3 adds beside
// the files (workbook in part 1, manifest and README in each part), so
// no finished zip goes over EXPORT_PART_MAX_BYTES.
export function planProjectExport({ project = {}, exporter = {}, options = {}, canSeeCommercial = false, data = {}, storedObjects = null, exportedOn = null, reserveBytes = 0 } = {}) {
  const opts = normaliseExportOptions(options, { canSeeCommercial });
  const stored = storedIndex(storedObjects);
  const objects = new Map(); // `${bucket}/${name}` -> planned file

  const refs = collectReferences(data, opts, exporter.id).sort(compareRefs);
  const unreadable = [];

  for (const r of refs) {
    const norm = normaliseStorageRef(r.ref);
    if (!norm) {
      unreadable.push({ source_table: r.table, source_id: r.id, source_column: r.column, ref: String(r.ref) });
      continue;
    }
    const key = `${norm.bucket}/${norm.name}`;
    let obj = objects.get(key);
    if (!obj) {
      obj = { bucket: norm.bucket, name: norm.name, refs: [], primary: r };
      objects.set(key, obj);
    }
    obj.refs.push(r);
  }

  // Documents: reuse the existing Documents export planning for naming,
  // folders, current-vs-history layout and de-duplication.
  const documentEntries = new Map();
  if (opts.documents) {
    const revisionsByDoc = new Map();
    for (const rev of arr(data.documentRevisions)) {
      if (!revisionsByDoc.has(rev.document_id)) revisionsByDoc.set(rev.document_id, []);
      revisionsByDoc.get(rev.document_id).push(rev);
    }
    const docs = arr(data.documents).map((d) => {
      const revisions = revisionsByDoc.get(d.id) || [];
      return { ...d, revisions, currentRevision: revisions.find((r) => r.id === d.current_revision_id) || null };
    });
    const plan = planDocumentExport(docs, { includeHistory: opts.include_superseded });
    for (const entry of plan) {
      const rev = entry.revision;
      const norm = normaliseStorageRef(rev.file_url, rev.storage_bucket || CONTROLLED_DOCUMENTS_BUCKET);
      const ref = {
        ref: rev.file_url, source: "document", table: "document_revisions", id: rev.id, column: "file_url",
        date: rev.uploaded_at, label: entry.filename, index: 1,
      };
      if (!norm) {
        unreadable.push({ source_table: ref.table, source_id: ref.id, source_column: ref.column, ref: String(rev.file_url) });
        continue;
      }
      const key = `${norm.bucket}/${norm.name}`;
      let obj = objects.get(key);
      if (!obj) {
        obj = { bucket: norm.bucket, name: norm.name, refs: [], primary: ref };
        objects.set(key, obj);
      } else if (SOURCE_PRIORITY.document < SOURCE_PRIORITY[obj.primary.source]) {
        obj.primary = ref;
      }
      obj.refs.push(ref);
      if (!documentEntries.has(key)) {
        documentEntries.set(key, {
          folder: ["Documents", ...entry.folderPath],
          filename: entry.filename,
          size: rev.file_size,
          revision: rev,
          isCurrent: entry.isCurrent,
        });
      }
    }
  }

  // Name each object once, in a deterministic order.
  const files = [];
  const ordered = [...objects.values()].sort((a, b) => compareRefs(a.primary, b.primary) || `${a.bucket}/${a.name}`.localeCompare(`${b.bucket}/${b.name}`));
  const counters = new Map();
  for (const obj of ordered) {
    const key = `${obj.bucket}/${obj.name}`;
    const p = obj.primary;
    let folder;
    let filename;
    const doc = documentEntries.get(key);
    if (doc) {
      folder = doc.folder;
      filename = doc.filename;
    } else {
      folder = folderForGeneric(p, obj.name);
      const ext = extOf(obj.name);
      if (p.keepOriginalName && p.originalName) {
        filename = safeFileName(p.originalName);
      } else {
        const group = folder.join("/");
        const n = (counters.get(group) || 0) + 1;
        counters.set(group, n);
        const date = dateOnly(p.date);
        filename = safeFileName(`${date ? `${date} - ` : ""}${p.label} - ${String(n).padStart(2, "0")}${ext ? `.${ext}` : ""}`);
      }
    }
    let bytes = null;
    let status = "ok";
    if (stored) {
      if (stored.has(key)) bytes = stored.get(key);
      else status = "missing";
    }
    if (bytes == null && doc) bytes = knownSize(doc.size);
    files.push({
      bucket: obj.bucket,
      name: obj.name,
      folder,
      filename,
      bytes,
      status,
      source_table: p.table,
      source_id: p.id,
      source_column: p.column,
      record_date: dateOnly(p.date) || null,
      referenced_by: [...new Set(obj.refs.map(refLabel))].sort(),
    });
  }

  // De-duplicate names within each folder, case-insensitively (Windows
  // and macOS treat "A.jpg" and "a.jpg" as the same file).
  const byFolder = new Map();
  for (const f of files) {
    const k = f.folder.join("/");
    if (!byFolder.has(k)) byFolder.set(k, []);
    byFolder.get(k).push(f);
  }
  for (const group of byFolder.values()) {
    const names = dedupeNamesCaseInsensitive(group.map((f) => f.filename));
    group.forEach((f, i) => {
      f.filename = names[i];
      f.zip_path = [...f.folder, f.filename].join("/");
    });
  }

  const parts = splitIntoParts(files.filter((f) => f.status !== "missing"), EXPORT_PART_MAX_BYTES - Math.max(0, Number(reserveBytes) || 0));
  const partOf = new Map();
  parts.forEach((part) => part.files.forEach((f) => partOf.set(`${f.bucket}/${f.name}`, part.part)));
  files.forEach((f) => { f.part = partOf.get(`${f.bucket}/${f.name}`) || null; });

  return {
    options: opts,
    rootFolder: safeSegment(`${project.name || "Project"} - Export`) + (dateOnly(exportedOn) ? ` - ${dateOnly(exportedOn)}` : ""),
    files,
    parts: parts.map((p) => ({ part: p.part, bytes: p.bytes, oversized: p.oversized, unknownSize: p.unknownSize, files: p.files.map((f) => f.zip_path) })),
    unreadable,
    sheets: planWorkbookSheets(opts),
  };
}

// Same rule as app.js dedupeExportFilenames (" (2)", " (3)", ... in input
// order), but names that differ only by case count as the same name,
// because Windows and macOS treat them as the same file.
export function dedupeNamesCaseInsensitive(filenames) {
  const seen = new Map();
  const taken = new Set(filenames.map((n) => n.toLowerCase()));
  return filenames.map((name) => {
    const key = name.toLowerCase();
    let count = (seen.get(key) || 0) + 1;
    seen.set(key, count);
    if (count === 1) return name;
    const dot = name.lastIndexOf(".");
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    let candidate = `${base} (${count})${ext}`;
    while (taken.has(candidate.toLowerCase())) {
      count += 1;
      candidate = `${base} (${count})${ext}`;
    }
    taken.add(candidate.toLowerCase());
    return candidate;
  });
}

// Greedy first-fit in planned order. A part never exceeds maxBytes unless
// it holds a single file that is itself larger than maxBytes; that file
// gets a part of its own, flagged oversized. A file whose size is unknown
// (null) is treated as a full part: it gets a part of its own, flagged
// unknownSize, and never counts as 0. A total exactly equal to maxBytes
// stays in one part.
export function splitIntoParts(files, maxBytes = EXPORT_PART_MAX_BYTES) {
  const parts = [];
  let current = null;
  for (const f of files) {
    const size = knownSize(f.bytes);
    if (size == null || size > maxBytes) {
      if (current && current.files.length) parts.push(current);
      parts.push({ files: [f], bytes: size, oversized: size != null, unknownSize: size == null });
      current = null;
      continue;
    }
    if (!current || current.bytes + size > maxBytes) {
      if (current) parts.push(current);
      current = { files: [], bytes: 0, oversized: false, unknownSize: false };
    }
    current.files.push(f);
    current.bytes += size;
  }
  if (current && current.files.length) parts.push(current);
  return parts.map((p, i) => ({ ...p, part: i + 1 }));
}

// ─── Workbook sheets ──────────────────────────────────────────────

// Which Excel sheets PR 3 should build, in order, for the chosen options.
// Sheet rows themselves come straight from the RLS-scoped queries.
export const RECORD_SHEETS = [
  "Project", "Plots", "Blocks", "Block Milestones", "Internal Milestones", "Progress Events", "Progress Overrides",
  "Progress Snapshots", "External Works", "Quality Gates", "Handover Documents", "Plot Handover Confirmations",
  "RFIs", "RFI Evidence", "Inspections", "Inspection Findings", "Actions", "General Queries", "Meeting Notes",
  "Toolbox Talks", "Toolbox Talk Attendees", "Programmes", "Programme Activities", "Project Members", "Project Parties",
];
export const COMMERCIAL_SHEETS = [
  "Commercial Items", "Commercial Events", "Dayworks", "Variations", "Commercial Line Items", "Commercial Signatures",
  "Report Commercial Notes",
];

export function planWorkbookSheets(opts) {
  const sheets = [];
  if (opts.photos) sheets.push("Photo Index");
  if (opts.reports) sheets.push("Weekly Reports", "Monthly Reports", "Weekly Report Diary", "HS Audits", "HS Audit Items");
  // Personal diary rows only with the opt-in, and only when the diary
  // photos would be included too (photos or reports scope).
  if (opts.include_own_diary && (opts.photos || opts.reports)) sheets.push("My Diary");
  if (opts.snags) sheets.push("Snag Lists", "Snag Items", "Snag Photos", "Drawing Pins");
  if (opts.documents) sheets.push("Documents", "Document Revisions", "Drawings", "Drawing Pages", "Drawing Uploads", "Specifications");
  if (opts.records) sheets.push(...RECORD_SHEETS);
  if (opts.commercial) sheets.push(...COMMERCIAL_SHEETS);
  return sheets;
}

// Columns that must never be written to the workbook.
export const NEVER_EXPORT_COLUMNS = {
  projects: ["invite_code", "snagging_invite_code"],
  plot_handover_shares: ["token_hash"],
  project_party_invites: ["token_hash"],
  commercial_approval_requests: ["token_hash"],
  plot_handover_confirmations: ["signature_data"],
  commercial_signatures: ["signature_data"],
  commercial_events: ["pending_signature_data"],
  toolbox_talk_attendees: ["signature_data"],
};

export function stripNeverExportColumns(table, rows) {
  const drop = NEVER_EXPORT_COLUMNS[table];
  if (!drop) return arr(rows).map((r) => ({ ...r }));
  return arr(rows).map((r) => {
    const copy = { ...r };
    for (const c of drop) delete copy[c];
    return copy;
  });
}

// ─── Manifest and README ──────────────────────────────────────────

export const MANIFEST_COLUMNS = ["zip_path", "bucket", "object_name", "source_table", "source_id", "source_column", "referenced_by", "record_date", "bytes", "sha256", "status", "part"];

// Stops spreadsheet formula injection: text that a spreadsheet would
// read as a formula (=, +, -, @, tab, CR) gets a leading apostrophe.
// Used for every manifest cell and every workbook text cell.
export function guardFormulaText(v) {
  const s = v == null ? "" : String(v);
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

export function csvCell(v) {
  const s = guardFormulaText(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// hashes: optional Map/object keyed `${bucket}/${name}` -> sha256 hex,
// filled in by PR 3 after download. results: optional map of download
// outcomes, `${bucket}/${name}` -> "missing" | "skipped".
export function buildProjectExportManifestCsv(plan, { hashes = {}, results = {}, part = null } = {}) {
  const get = (m, k) => (m instanceof Map ? m.get(k) : m[k]);
  const lines = [MANIFEST_COLUMNS.join(",")];
  for (const f of plan.files) {
    if (part != null && f.part !== part && !(f.status === "missing" && part === 1)) continue;
    const key = `${f.bucket}/${f.name}`;
    const status = get(results, key) || f.status;
    lines.push([
      status === "missing" ? "" : f.zip_path, f.bucket, f.name, f.source_table, f.source_id, f.source_column,
      f.referenced_by.join("; "), f.record_date || "", f.bytes ?? "", get(hashes, key) || "", status, f.part ?? "",
    ].map(csvCell).join(","));
  }
  for (const u of plan.unreadable) {
    if (part != null && part !== 1) continue;
    lines.push(["", "", u.ref, u.source_table, u.source_id, u.source_column, "", "", "", "", "unreadable", ""].map(csvCell).join(","));
  }
  return lines.join("\r\n");
}

export function buildExportReadme({ project = {}, exporter = {}, options = {}, exportedAt = new Date(), part = 1, parts = 1, appVersion = "", counts = {} } = {}) {
  const when = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", dateStyle: "medium", timeStyle: "short" }).format(exportedAt);
  const chosen = Object.entries(options).filter(([, v]) => v === true).map(([k]) => k);
  return [
    `Project export: ${project.name || ""}`,
    `Exported: ${when} (UK time)`,
    `Exported by: ${[exporter.name, exporter.email].filter(Boolean).join(" ")}`.trim(),
    `Options: ${chosen.join(", ") || "none"}`,
    `Part: ${part} of ${parts}`,
    appVersion ? `App version: ${appVersion}` : null,
    `Files: ${counts.files ?? ""}`,
    `Missing files: ${counts.missing ?? ""}`,
    `Duplicate references stored once: ${counts.deduplicated ?? ""}`,
  ].filter((l) => l !== null).join("\r\n");
}
