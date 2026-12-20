// Per-project Export, PR 2 of 4: the pure export planner
// (tracker/js/export-planner.js). Node's built-in test runner, real
// module source, no network, no DOM — the planner is pure by design.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normaliseStorageRef,
  normaliseExportOptions,
  planProjectExport,
  splitIntoParts,
  dedupeNamesCaseInsensitive,
  buildProjectExportManifestCsv,
  buildExportReadme,
  stripNeverExportColumns,
  guardFormulaText,
  EXPORT_PART_MAX_BYTES,
} from "../../tracker/js/export-planner.js";

const P = "11111111-1111-4111-8111-111111111111";
const MB = 1024 * 1024;

// ─── normaliseStorageRef ──────────────────────────────────────────

test("normaliseStorageRef: bare site-photos path stays as it is", () => {
  assert.deepEqual(normaliseStorageRef(`${P}/reports/a.jpg`), { bucket: "site-photos", name: `${P}/reports/a.jpg` });
  assert.deepEqual(normaliseStorageRef(`drawings/${P}/uploads/a.webp`), { bucket: "site-photos", name: `drawings/${P}/uploads/a.webp` });
});

test("normaliseStorageRef: bare path uses the bucket hint (document_revisions.storage_bucket)", () => {
  assert.deepEqual(normaliseStorageRef(`${P}/d1/r1.xlsx`, "controlled-documents"), { bucket: "controlled-documents", name: `${P}/d1/r1.xlsx` });
});

test("normaliseStorageRef: legacy public URL", () => {
  assert.deepEqual(
    normaliseStorageRef(`https://abc.supabase.co/storage/v1/object/public/site-photos/${P}/reports/a.jpg`),
    { bucket: "site-photos", name: `${P}/reports/a.jpg` }
  );
});

test("normaliseStorageRef: signed URL drops the token query string", () => {
  assert.deepEqual(
    normaliseStorageRef(`https://abc.supabase.co/storage/v1/object/sign/site-photos/${P}/snags/a.jpg?token=eyJ.x.y`),
    { bucket: "site-photos", name: `${P}/snags/a.jpg` }
  );
});

test("normaliseStorageRef: authenticated URL, and render/image URLs, including controlled-documents", () => {
  assert.deepEqual(
    normaliseStorageRef(`https://abc.supabase.co/storage/v1/object/authenticated/controlled-documents/${P}/d1/r1.pdf`),
    { bucket: "controlled-documents", name: `${P}/d1/r1.pdf` }
  );
  assert.deepEqual(
    normaliseStorageRef(`https://abc.supabase.co/storage/v1/render/image/public/site-photos/${P}/reports/a.jpg?width=200`),
    { bucket: "site-photos", name: `${P}/reports/a.jpg` }
  );
});

test("normaliseStorageRef: percent-encoded names are decoded; malformed escapes are kept as stored", () => {
  assert.deepEqual(
    normaliseStorageRef(`https://abc.supabase.co/storage/v1/object/public/site-photos/${P}/reports/a%20b%C3%A9.jpg`),
    { bucket: "site-photos", name: `${P}/reports/a bé.jpg` }
  );
  assert.deepEqual(normaliseStorageRef(`${P}/reports/100%.jpg`), { bucket: "site-photos", name: `${P}/reports/100%.jpg` });
});

test("normaliseStorageRef: fragments and queries on bare paths are dropped", () => {
  assert.deepEqual(normaliseStorageRef(`${P}/reports/a.jpg?x=1#y`), { bucket: "site-photos", name: `${P}/reports/a.jpg` });
});

test("normaliseStorageRef: non-references return null", () => {
  for (const v of [null, undefined, "", 42, "data:image/png;base64,AAAA", "blob:https://x/1", "https://example.com/a.jpg", "/tracker/a.jpg"]) {
    assert.equal(normaliseStorageRef(v), null, `${v} must not be treated as a storage reference`);
  }
});

// ─── options and defaults ─────────────────────────────────────────

test("options: everything turns on every scope, but not commercial unless the user can see it", () => {
  assert.deepEqual(normaliseExportOptions({ everything: true }), {
    photos: true, reports: true, snags: true, documents: true, records: true,
    commercial: false, include_superseded: false, include_own_diary: false, plots: "all",
  });
  assert.equal(normaliseExportOptions({ everything: true }, { canSeeCommercial: true }).commercial, true);
});

test("options: plots defaults to \"all\" when omitted, and is carried through verbatim otherwise", () => {
  assert.equal(normaliseExportOptions({ photos: true }).plots, "all");
  assert.deepEqual(normaliseExportOptions({ photos: true, plots: [P] }).plots, [P]);
});

test("options: itemised scopes select exactly what was ticked", () => {
  const o = normaliseExportOptions({ photos: true });
  assert.equal(o.photos, true);
  for (const k of ["reports", "snags", "documents", "records", "commercial", "include_superseded", "include_own_diary"]) assert.equal(o[k], false, k);
});

test("options: with everything, an unticked Commercial box (commercial: false) keeps commercial out", () => {
  assert.equal(normaliseExportOptions({ everything: true, commercial: false }, { canSeeCommercial: true }).commercial, false);
  assert.equal(normaliseExportOptions({ everything: true, commercial: true }, { canSeeCommercial: true }).commercial, true);
});

test("options: commercial requested without commercial visibility is refused", () => {
  assert.throws(() => normaliseExportOptions({ reports: true, commercial: true }), /Commercial data can only be exported/);
  assert.equal(normaliseExportOptions({ commercial: true }, { canSeeCommercial: true }).commercial, true);
});

test("options: unknown keys, non-booleans, and an empty selection are refused", () => {
  assert.throws(() => normaliseExportOptions({ photos: true, zip: true }), /Unknown export option "zip"/);
  assert.throws(() => normaliseExportOptions({ photos: "yes" }), /must be true or false/);
  assert.throws(() => normaliseExportOptions({}), /at least one/);
  assert.throws(() => normaliseExportOptions(null), /must be an object/);
});

const diaryData = {
  diaryEntries: [
    { id: "d-own", user_id: "me", entry_date: "2026-12-01", photos: [{ path: `${P}/diary/own.jpg` }] },
    { id: "d-other", user_id: "someone", entry_date: "2026-12-02", photos: [{ path: `${P}/diary/other.jpg` }] },
  ],
};

test("defaults: personal diary photos are excluded unless include_own_diary, and then only the exporter's own", () => {
  const base = planProjectExport({ exporter: { id: "me" }, options: { reports: true }, data: diaryData });
  assert.equal(base.files.length, 0);
  assert.ok(!base.sheets.includes("My Diary"));

  const optIn = planProjectExport({ exporter: { id: "me" }, options: { reports: true, include_own_diary: true }, data: diaryData });
  assert.deepEqual(optIn.files.map((f) => f.name), [`${P}/diary/own.jpg`]);
  assert.ok(optIn.sheets.includes("My Diary"));

  const noExporter = planProjectExport({ options: { reports: true, include_own_diary: true }, data: diaryData });
  assert.equal(noExporter.files.length, 0, "without an exporter id no diary photo is included");
});

const docData = {
  documents: [{ id: "doc1", document_type: "drawing", title: "GA Plan", doc_number: "D-001", current_revision_id: "rev2" }],
  documentRevisions: [
    { id: "rev1", document_id: "doc1", revision_number: 1, storage_bucket: "controlled-documents", file_url: `${P}/doc1/rev1.pdf`, file_name: "ga.pdf", file_size: 10, uploaded_at: "2026-10-01T10:00:00Z" },
    { id: "rev2", document_id: "doc1", revision_number: 2, storage_bucket: "controlled-documents", file_url: `${P}/doc1/rev2.pdf`, file_name: "ga.pdf", file_size: 20, uploaded_at: "2026-11-01T10:00:00Z" },
  ],
};

test("defaults: documents export the current revision only; superseded revisions only with include_superseded", () => {
  const cur = planProjectExport({ options: { documents: true }, data: docData });
  assert.deepEqual(cur.files.map((f) => f.zip_path), ["Documents/01 Drawings/D-001 - GA Plan - Rev 2.pdf"]);
  assert.equal(cur.files[0].bucket, "controlled-documents");

  const hist = planProjectExport({ options: { documents: true, include_superseded: true }, data: docData });
  assert.deepEqual(hist.files.map((f) => f.zip_path).sort(), [
    "Documents/01 Drawings/D-001 - GA Plan/Current/D-001 - GA Plan - Rev 2.pdf",
    "Documents/01 Drawings/D-001 - GA Plan/Revision History/D-001 - GA Plan - Rev 1.pdf",
  ]);
});

test("defaults: superseded drawing pages are left out unless include_superseded", () => {
  const data = {
    drawings: [{ id: "dr1", title: "Plot 1 GF", current_page_id: "pg2" }],
    drawingPages: [
      { id: "pg1", drawing_upload_id: "u1", page_number: 1, image_url: `drawings/${P}/uploads/u1/pg1.webp`, created_at: "2026-10-01" },
      { id: "pg2", drawing_upload_id: "u2", page_number: 1, image_url: `drawings/${P}/uploads/u2/pg2.webp`, created_at: "2026-11-01" },
    ],
    drawingPageAssignments: [
      { drawing_id: "dr1", drawing_page_id: "pg1", superseded_at: "2026-11-01" },
      { drawing_id: "dr1", drawing_page_id: "pg2", superseded_at: null },
    ],
  };
  const cur = planProjectExport({ options: { documents: true }, data });
  assert.deepEqual(cur.files.map((f) => f.name), [`drawings/${P}/uploads/u2/pg2.webp`]);
  const all = planProjectExport({ options: { documents: true, include_superseded: true }, data });
  assert.equal(all.files.length, 2);
  assert.ok(all.files.some((f) => f.zip_path.includes("Revision History")));
});

test("scopes: photos only does not pull in documents; documents only does not pull in photos", () => {
  const data = { ...docData, weeklyReports: [{ id: "w1", week_starting: "2026-12-07", photos: [{ url: `${P}/reports/a.jpg` }] }] };
  assert.deepEqual(planProjectExport({ options: { photos: true }, data }).files.map((f) => f.name), [`${P}/reports/a.jpg`]);
  assert.deepEqual(planProjectExport({ options: { documents: true }, data }).files.map((f) => f.bucket), ["controlled-documents"]);
});

// ─── dedupe ───────────────────────────────────────────────────────

test("dedupe: a snag photo that is a weekly report photo is stored once, under the weekly report's (plot-aware) folder, listing both references", () => {
  const data = {
    weeklyReports: [{ id: "w1", week_starting: "2026-12-07", photos: [{ url: `https://abc.supabase.co/storage/v1/object/public/site-photos/${P}/reports/a.jpg` }] }],
    monthlyReports: [{ id: "m1", month: "2026-12-01", photos: [{ url: `${P}/reports/a.jpg` }] }],
    snagItems: [{ id: "s1", item_no: 4, raised_date: "2026-12-08", photo_url: `${P}/reports/a.jpg` }],
  };
  const plan = planProjectExport({ options: { everything: true }, data });
  assert.equal(plan.files.length, 1);
  // None of the three sources here carries a plot_id, so the winning
  // (lowest-priority) weekly-report entry lands it in the unlinked bucket.
  assert.match(plan.files[0].zip_path, /^Photos by plot\/Not linked to a plot\//);
  assert.deepEqual(plan.files[0].referenced_by, ["monthly_reports:m1:photos", "snag_items:s1:photo_url", "weekly_reports:w1:photos"]);
});

test("dedupe: the same object in two buckets is two files", () => {
  const data = {
    weeklyReports: [{ id: "w1", week_starting: "2026-12-07", photos: [{ url: `${P}/x/same.pdf` }] }],
    documents: [{ id: "doc1", document_type: "other", title: "Same", current_revision_id: "r1" }],
    documentRevisions: [{ id: "r1", document_id: "doc1", revision_number: 1, storage_bucket: "controlled-documents", file_url: `${P}/x/same.pdf`, file_name: "same.pdf" }],
  };
  const plan = planProjectExport({ options: { everything: true }, data });
  assert.equal(plan.files.length, 2);
});

// ─── naming ───────────────────────────────────────────────────────

test("naming: unsafe characters in a plot number (used as its export folder name) are replaced, and names are deterministic", () => {
  const data = {
    plots: [{ id: "pl1", plot_number: 'Plot 1: "Kitchen"/Bath?*' }],
    snagItems: [{ id: "s1", item_no: 1, plot_id: "pl1", raised_date: "2026-12-08", photo_url: `${P}/snags/a.jpg` }],
  };
  const a = planProjectExport({ options: { snags: true }, data });
  const b = planProjectExport({ options: { snags: true }, data });
  const path = a.files[0].zip_path;
  assert.deepEqual(a.files.map((f) => f.zip_path), b.files.map((f) => f.zip_path));
  for (const ch of '<>:"|?*') assert.ok(!path.split("/").slice(2).join("/").includes(ch) || ch === "/", `unsafe ${ch}`);
  assert.ok(!/[:*?"<>|]/.test(path), path);
  assert.equal(path.split("/").length, 4, path);
});

test("naming: unsafe characters in a snag list title no longer feature in the export path, since snag photos file under their plot instead", () => {
  const data = {
    snagLists: [{ id: "l1", title: 'Plot 1: "Kitchen"/Bath?*' }],
    snagItems: [{ id: "s1", item_no: 1, snag_list_id: "l1", raised_date: "2026-12-08", photo_url: `${P}/snags/a.jpg` }],
  };
  const plan = planProjectExport({ options: { snags: true }, data });
  assert.equal(plan.files[0].zip_path, "Photos by plot/Not linked to a plot/2026-12-08 - Snag 1 - 01.jpg");
});

test("naming: two different objects that would get the same name in one folder get ' (2)'", () => {
  const data = {
    drawingUploads: [
      { id: "u1", source_file_url: `drawings/${P}/uploads/u1.pdf`, source_file_name: "Plan.pdf", uploaded_at: "2026-10-01" },
      { id: "u2", source_file_url: `drawings/${P}/uploads/u2.pdf`, source_file_name: "plan.pdf", uploaded_at: "2026-10-02" },
      { id: "u3", source_file_url: `drawings/${P}/uploads/u3.pdf`, source_file_name: "PLAN.pdf", uploaded_at: "2026-10-03" },
    ],
  };
  const plan = planProjectExport({ options: { documents: true }, data });
  assert.deepEqual(plan.files.map((f) => f.zip_path), [
    "Drawings/Source/Plan.pdf",
    "Drawings/Source/plan (2).pdf",
    "Drawings/Source/PLAN (3).pdf",
  ]);
});

test("dedupeNamesCaseInsensitive: matches app.js numbering and avoids clashing with an existing ' (2)' name", () => {
  assert.deepEqual(dedupeNamesCaseInsensitive(["a.jpg", "a.jpg", "a.jpg"]), ["a.jpg", "a (2).jpg", "a (3).jpg"]);
  assert.deepEqual(dedupeNamesCaseInsensitive(["A.jpg", "a.jpg", "a (2).jpg"]), ["A.jpg", "a (3).jpg", "a (2).jpg"]);
  // Whatever the input, the output is unique ignoring case.
  const out = dedupeNamesCaseInsensitive(["x.pdf", "X (2).pdf", "x.pdf", "x.PDF", "x (2).pdf"]).map((n) => n.toLowerCase());
  assert.equal(new Set(out).size, out.length, out.join(", "));
});

test("naming: traversal and reserved names can't escape the folder", () => {
  const data = {
    drawingUploads: [
      { id: "u1", source_file_url: `drawings/${P}/uploads/u1.pdf`, source_file_name: "../../etc/passwd", uploaded_at: "2026-10-01" },
      { id: "u2", source_file_url: `drawings/${P}/uploads/u2.txt`, source_file_name: "CON.txt", uploaded_at: "2026-10-02" },
    ],
  };
  const paths = planProjectExport({ options: { documents: true }, data }).files.map((f) => f.zip_path);
  for (const p of paths) {
    assert.ok(!p.split("/").includes(".."), p);
    assert.equal(p.split("/").length, 3, p);
  }
  assert.ok(paths.some((p) => p.endsWith("/_CON.txt")), paths.join(", "));
});

// ─── missing and unreadable ───────────────────────────────────────

test("missing: a referenced object absent from storedObjects is planned as missing and not put in any part", () => {
  const data = { weeklyReports: [{ id: "w1", week_starting: "2026-12-07", photos: [{ url: `${P}/reports/a.jpg` }, { url: `${P}/reports/gone.jpg` }] }] };
  const plan = planProjectExport({
    options: { photos: true }, data,
    storedObjects: [{ bucket: "site-photos", name: `${P}/reports/a.jpg`, size: 5 }],
  });
  const gone = plan.files.find((f) => f.name.endsWith("gone.jpg"));
  assert.equal(gone.status, "missing");
  assert.equal(gone.part, null);
  assert.equal(plan.parts.length, 1);
  const csv = buildProjectExportManifestCsv(plan);
  assert.match(csv, /gone\.jpg,weekly_reports,w1,photos,.*missing/);
});

test("unreadable: a reference that isn't a storage reference becomes an 'unreadable' manifest row, not a failure", () => {
  const data = { snagItems: [{ id: "s1", item_no: 1, raised_date: "2026-12-08", photo_url: "data:image/png;base64,AAAA" }] };
  const plan = planProjectExport({ options: { snags: true }, data });
  assert.equal(plan.files.length, 0);
  assert.equal(plan.unreadable.length, 1);
  assert.match(buildProjectExportManifestCsv(plan), /unreadable/);
});

test("manifest: CSV cells that look like formulas are neutralised", () => {
  const data = { weeklyReports: [{ id: "=cmd", week_starting: "2026-12-07", photos: [{ url: `${P}/reports/a.jpg` }] }] };
  const csv = buildProjectExportManifestCsv(planProjectExport({ options: { photos: true }, data }));
  assert.ok(csv.includes("'=cmd"), csv);
});

test("README: lists UK export time, exporter, options and part", () => {
  const txt = buildExportReadme({ project: { name: "Tudor" }, exporter: { name: "Aled", email: "a@example.com" }, options: { photos: true, reports: false }, exportedAt: new Date("2026-12-16T10:00:00Z"), part: 1, parts: 2 });
  assert.match(txt, /Project export: Tudor/);
  assert.match(txt, /10:00 \(UK time\)/);
  assert.match(txt, /Options: photos/);
  assert.match(txt, /Part: 1 of 2/);
});

test("never-export columns are stripped from workbook rows", () => {
  const rows = stripNeverExportColumns("projects", [{ id: "p", name: "Tudor", invite_code: "SECRET", snagging_invite_code: "S2" }]);
  assert.deepEqual(rows, [{ id: "p", name: "Tudor" }]);
});

// ─── part splitting ───────────────────────────────────────────────

const f = (name, bytes) => ({ name, bytes });

test("parts: the limit is the existing 150 MB Documents export cap", () => {
  assert.equal(EXPORT_PART_MAX_BYTES, 150 * MB);
});

test("parts: files that total exactly the limit stay in one part; one byte more starts a new part", () => {
  const exact = splitIntoParts([f("a", 100 * MB), f("b", 50 * MB)], 150 * MB);
  assert.equal(exact.length, 1);
  assert.equal(exact[0].bytes, 150 * MB);
  const over = splitIntoParts([f("a", 100 * MB), f("b", 50 * MB + 1)], 150 * MB);
  assert.equal(over.length, 2);
  assert.deepEqual(over.map((p) => p.part), [1, 2]);
});

test("parts: a single file larger than the limit gets its own part, flagged oversized, without disturbing neighbours", () => {
  const parts = splitIntoParts([f("a", 10 * MB), f("big", 200 * MB), f("b", 10 * MB)], 150 * MB);
  assert.deepEqual(parts.map((p) => p.files.map((x) => x.name)), [["a"], ["big"], ["b"]]);
  assert.deepEqual(parts.map((p) => p.oversized), [false, true, false]);
});

test("parts: empty input gives no parts", () => {
  assert.deepEqual(splitIntoParts([]), []);
});

// Adam's review of #132: an unknown size must never count as 0, or a
// part could silently go over the limit.
test("parts: a file with an unknown size gets a part of its own, flagged unknownSize, never counted as 0", () => {
  const parts = splitIntoParts([f("a", 10 * MB), f("u1", null), f("b", 10 * MB), f("u2", undefined), f("c", 5 * MB)], 150 * MB);
  assert.deepEqual(parts.map((p) => p.files.map((x) => x.name)), [["a"], ["u1"], ["b"], ["u2"], ["c"]]);
  assert.deepEqual(parts.map((p) => p.unknownSize), [false, true, false, true, false]);
  assert.deepEqual(parts.map((p) => p.oversized), [false, false, false, false, false]);
  assert.equal(parts[1].bytes, null);
});

test("parts: a stored object with no size reported is planned with bytes null and its own part", () => {
  const data = { weeklyReports: [{ id: "w1", week_starting: "2026-12-07", photos: [{ url: `${P}/reports/a.jpg` }, { url: `${P}/reports/b.jpg` }] }] };
  const plan = planProjectExport({
    options: { photos: true }, data,
    storedObjects: [{ bucket: "site-photos", name: `${P}/reports/a.jpg`, size: 5 }, { bucket: "site-photos", name: `${P}/reports/b.jpg`, size: null }],
  });
  assert.deepEqual(plan.files.map((x) => x.bytes), [5, null]);
  assert.equal(plan.parts.length, 2);
  assert.equal(plan.parts[1].unknownSize, true);
});

test("parts: reserveBytes keeps room in every part for the workbook, manifest and README", () => {
  const data = { weeklyReports: [{ id: "w1", week_starting: "2026-12-07", photos: [{ url: `${P}/reports/a.jpg` }, { url: `${P}/reports/b.jpg` }] }] };
  const storedObjects = [{ bucket: "site-photos", name: `${P}/reports/a.jpg`, size: 75 * MB }, { bucket: "site-photos", name: `${P}/reports/b.jpg`, size: 75 * MB }];
  assert.equal(planProjectExport({ options: { photos: true }, data, storedObjects }).parts.length, 1);
  assert.equal(planProjectExport({ options: { photos: true }, data, storedObjects, reserveBytes: 1 }).parts.length, 2);
});

test("parts: planned files carry their part number, and parts list zip paths", () => {
  const data = { weeklyReports: [{ id: "w1", week_starting: "2026-12-07", photos: [{ url: `${P}/reports/a.jpg` }, { url: `${P}/reports/b.jpg` }] }] };
  const plan = planProjectExport({
    options: { photos: true }, data,
    storedObjects: [{ bucket: "site-photos", name: `${P}/reports/a.jpg`, size: 100 * MB }, { bucket: "site-photos", name: `${P}/reports/b.jpg`, size: 100 * MB }],
  });
  assert.equal(plan.parts.length, 2);
  assert.deepEqual(plan.files.map((f) => f.part), [1, 2]);
});

// ─── Plan alignment ───────────────────────────────────────────────

test("normaliseStorageRef: a stray '%' next to valid escapes is decoded like the SQL (kept as '%'), not left undecoded", () => {
  assert.deepEqual(
    normaliseStorageRef(`https://abc.supabase.co/storage/v1/object/public/site-photos/${P}/reports/100%%20done.jpg`),
    { bucket: "site-photos", name: `${P}/reports/100% done.jpg` }
  );
});

test("scopes: records includes drawing page images but not drawing source files", () => {
  const data = {
    drawingUploads: [{ id: "u1", source_file_url: `drawings/${P}/uploads/u1.pdf`, source_file_name: "Plan.pdf", uploaded_at: "2026-10-01" }],
    drawings: [{ id: "dr1", title: "Plot 1 GF", current_page_id: "pg1" }],
    drawingPages: [{ id: "pg1", drawing_upload_id: "u1", page_number: 1, image_url: `drawings/${P}/uploads/u1/pg1.webp`, created_at: "2026-10-01" }],
    drawingPageAssignments: [],
  };
  assert.deepEqual(planProjectExport({ options: { records: true }, data }).files.map((f) => f.name), [`drawings/${P}/uploads/u1/pg1.webp`]);
  assert.equal(planProjectExport({ options: { documents: true }, data }).files.length, 2);
});

test("scopes: specifications are named after the specification, keeping the stored extension", () => {
  const data = { specifications: [{ id: "sp1", spec_name: "M&E Spec", spec_url: `${P}/specifications/8f2c.pdf`, created_at: "2026-10-01" }] };
  const plan = planProjectExport({ options: { documents: true }, data });
  assert.deepEqual(plan.files.map((f) => f.zip_path), ["Documents/02 Specifications/M&E Spec.pdf"]);
});

test("root folder follows the plan: '<Project> - Export - YYYY-MM-DD'", () => {
  const plan = planProjectExport({ project: { name: "Tudor Inn" }, options: { photos: true }, exportedOn: "2026-12-16" });
  assert.equal(plan.rootFolder, "Tudor Inn - Export - 2026-12-16");
});

test("sheets: 'My Diary' is added with the diary opt-in under photos or reports, never without it", () => {
  assert.ok(planProjectExport({ exporter: { id: "me" }, options: { photos: true, include_own_diary: true } }).sheets.includes("My Diary"));
  assert.ok(!planProjectExport({ exporter: { id: "me" }, options: { photos: true } }).sheets.includes("My Diary"));
  assert.ok(!planProjectExport({ exporter: { id: "me" }, options: { snags: true, include_own_diary: true } }).sheets.includes("My Diary"));
});

test("parts: a single file of exactly the limit is not oversized and stays in one part", () => {
  const parts = splitIntoParts([f("a", 150 * MB)], 150 * MB);
  assert.equal(parts.length, 1);
  assert.equal(parts[0].oversized, false);
  const over = splitIntoParts([f("a", 150 * MB + 1)], 150 * MB);
  assert.equal(over[0].oversized, true);
});

test("parts: many files are packed greedily without any part exceeding the limit", () => {
  const files = Array.from({ length: 10 }, (_, i) => f(`f${i}`, 40 * MB));
  const parts = splitIntoParts(files, 150 * MB);
  assert.deepEqual(parts.map((p) => p.files.length), [3, 3, 3, 1]);
  for (const p of parts) assert.ok(p.bytes <= 150 * MB);
});

test("guardFormulaText: formula-like text gets a leading apostrophe; other values are unchanged text", () => {
  for (const v of ["=1+1", "+44 1234", "-5", "@SUM(A1)", "\tx", "\rx"]) assert.equal(guardFormulaText(v), `'${v}`);
  assert.equal(guardFormulaText("Plot 1"), "Plot 1");
  assert.equal(guardFormulaText(null), "");
});
