// Shared harness for testing a tracker/*.html page's real inline
// <script type="module"> body under jsdom — never a reimplementation of
// the page's logic. Extracts the exact script text, drops its `import`
// line (the test supplies those bindings directly, e.g. a mock
// `supabase`), and runs it inside a vm context standing in for `window`.
import fs from "node:fs";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { isNetworkError as REAL_IS_NETWORK_ERROR } from "../../tracker/js/offline-queue.js";

// Extracts a page's module script body, with its `import { ... } from`
// line(s) removed — the caller provides equivalent bindings via `context`.
export function extractScript(htmlPath) {
  const html = fs.readFileSync(htmlPath, "utf8");
  const match = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  if (!match) throw new Error(`No <script type="module"> found in ${htmlPath}`);
  return match[1]
    .split("\n")
    .filter((line) => !/^\s*import\s.*from\s/.test(line))
    .join("\n");
}

export function bodyWithoutScript(htmlPath) {
  return fs.readFileSync(htmlPath, "utf8").replace(/<script type="module">[\s\S]*?<\/script>/, "");
}

// Runs `scriptSrc` (from extractScript) against a fresh JSDOM built from
// `htmlPath`'s markup (minus its own script tag), inside a vm context
// pre-wired with the platform globals a vm.createContext() does NOT
// provide by default (URL, setTimeout/clearTimeout) plus whatever the
// caller passes in `context` (mocked supabase, app.js helpers, etc).
// Waits for the script's own top-level async IIFE to finish, then
// returns { document, window } for the test to interact with further.
export async function runPage(htmlPath, scriptSrc, context = {}) {
  const dom = new JSDOM(bodyWithoutScript(htmlPath), { url: context.__url || "https://example.com/", runScripts: "outside-only" });
  const { window } = dom;
  const document = window.document;

  const { wireRowMenus, closeAllRowMenus } = loadRowMenuHelpers(document, window);
  const fullContext = {
    window,
    document,
    console,
    URL,
    setTimeout,
    clearTimeout,
    crypto: globalThis.crypto,
    // PR4 default: the real wireRowMenus()/closeAllRowMenus()/showSavedToast(),
    // bound to THIS call's own document (see loadRowMenuHelpers/
    // loadShowSavedToast above — unlike the other defaults here, these
    // reach for document/setTimeout directly rather than taking a root).
    wireRowMenus,
    closeAllRowMenus,
    showSavedToast: loadShowSavedToast(document, setTimeout, clearTimeout),
    // v62 default: report pages behave as for the owner side (commercial
    // notes shown, report objects untouched) unless a test overrides it.
    attachReportCommercialNotes: async () => true,
    // v85 default: no diary entries attached/pullable unless a test
    // overrides it — keeps every pre-existing weekly-report-form.html/
    // weekly-report-view.html test working without having to know
    // about this feature at all.
    getWeeklyReportDiaryEntries: async () => [],
    getUnattachedDiaryEntries: async () => [],
    attachDiaryEntryToReport: async () => ({}),
    updateAttachedDiaryEntry: async () => ({}),
    removeAttachedDiaryEntry: async () => {},
    // v93 defaults: "no active programme" everywhere until a test says
    // otherwise, and the real computeProgrammeComplete() (see above) so
    // calling it against an empty/default activities list behaves
    // exactly as the real page does.
    getActiveProgramme: async () => null,
    listProgrammeActivities: async () => [],
    computeProgrammeComplete: DEFAULT_COMPUTE_PROGRAMME_COMPLETE,
    countableProgrammeActivities: DEFAULT_COUNTABLE_PROGRAMME_ACTIVITIES,
    describeProgrammeActivityCounting: DEFAULT_DESCRIBE_PROGRAMME_ACTIVITY_COUNTING,
    programmeCountingNote: DEFAULT_PROGRAMME_COUNTING_NOTE,
    siteUnitsSummaryFromCounts: DEFAULT_SITE_UNITS_SUMMARY_FROM_COUNTS,
    siteUnitsSummary: DEFAULT_SITE_UNITS_SUMMARY,
    WEEKLY_REPORT_PROGRAMME_STATUS_LABEL: DEFAULT_WEEKLY_REPORT_PROGRAMME_STATUS_LABEL,
    WEEKLY_REPORT_PROGRAMME_STATUS_BADGE: DEFAULT_WEEKLY_REPORT_PROGRAMME_STATUS_BADGE,
    weeklyReportProgrammeStatusLabel: DEFAULT_WEEKLY_REPORT_PROGRAMME_STATUS_LABEL_FN,
    fillSitePhotoImages: DEFAULT_FILL_SITE_PHOTO_IMAGES,
    validateProgrammeActivityDates: DEFAULT_VALIDATE_PROGRAMME_ACTIVITY_DATES,
    // v94: dashboard.html's own tile drill-down needs this directly.
    categoriseProgrammeActivity: DEFAULT_CATEGORISE_PROGRAMME_ACTIVITY,
    // v104/v105: any page that pages a query past PostgREST's 1,000-row
    // cap needs this directly (dashboard.html, site-progress-report.html).
    fetchAllRows: DEFAULT_FETCH_ALL_ROWS,
    // v97: weekly-report-form.html/weekly-report-view.html need this
    // directly whenever they render any system position.
    isWeeklyReportEarlyWarningsCalculated: DEFAULT_IS_EARLY_WARNINGS_CALCULATED,
    // v98: weekly-report-form.html needs this directly on every save.
    buildEarlyWarningNotes: DEFAULT_BUILD_EARLY_WARNING_NOTES,
    // v100: weekly-report-form.html/weekly-report-view.html need this
    // directly whenever they render any system position.
    isWeeklyReportProgrammeRevisionsCalculated: DEFAULT_IS_PROGRAMME_REVISIONS_CALCULATED,
    // weekly-report-view.html hides Edit on a locked report, so it now
    // needs this directly too — same one-liner as app.js's own.
    isWeeklyReportLocked: (report) => report.status === "approved" || report.status === "issued",
    // The real drawingCoversPlot() — snag-list-edit.html's pin picker and
    // drawing-view.html's snag choices both call it directly.
    drawingCoversPlot: DEFAULT_DRAWING_COVERS_PLOT,
    // v112: the real blockSnagLabel() ("Flats 14-19 (Plots 14–19)") —
    // every page that shows a block snag list calls it directly.
    blockSnagLabel: DEFAULT_BLOCK_SNAG_LABEL,
    // Offline Capture Stage 1: vm.createContext()'s fresh realm has no
    // Web API globals at all — snag-list-edit.html's offline-queue
    // wiring reads bare `navigator.onLine` unconditionally on every
    // load (to decide whether to show the offline banner), so every
    // pre-existing test of that page needs a default here, exactly
    // like every other default above. "online, nothing queued" keeps
    // every test written before this feature existed passing without
    // having to know about it; a test exercising offline capture
    // itself overrides `navigator` and the offline-queue.js bindings
    // below via its own context (see tests/frontend/offline_capture_snag.test.mjs).
    navigator: { onLine: true },
    isNetworkError: REAL_IS_NETWORK_ERROR, // pure, no IndexedDB — safe to use for real
    listOfflineItems: async () => [],
    enqueueOfflineItem: async (record) => ({ id: "offline-default", status: "pending", lastError: null, blobs: [], payload: {}, createdAt: new Date().toISOString(), ...record }),
    removeOfflineItem: async () => {},
    updateOfflineItem: async () => null,
    flushOfflineQueue: async () => ({ synced: 0, errored: 0, pending: 0, authRequired: false }),
    ...context,
  };
  const ctx = vm.createContext(fullContext);
  const wrapped = `(async () => {\n${scriptSrc}\n})().then(() => { window.__done = true; }).catch((e) => { window.__err = e; });`;
  vm.runInContext(wrapped, ctx);

  for (let i = 0; i < 100 && !window.__done && !window.__err; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  if (window.__err) throw window.__err;
  await new Promise((r) => setTimeout(r, 20));
  return { document, window };
}

export function fireEvent(el, type, opts = {}) {
  const win = el.ownerDocument.defaultView;
  el.dispatchEvent(new win.Event(type, { bubbles: true, cancelable: true, ...opts }));
}

export async function wait(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

// The real safeNextPage() body from tracker/js/app.js (pages that read
// ?next= import it; the harness strips imports, so tests hand it in).
// Returns null if app.js has no such function.
export function loadSafeNextPage() {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const m = src.match(/export function safeNextPage\([\s\S]*?\n\}/);
  return m ? new Function(`return ${m[0].replace(/^export /, "")}`)() : null;
}

// The real computeProgrammeComplete() (v93) from tracker/js/app.js,
// extracted the same way loadSafeNextPage() is above, plus its private
// dependencies (programmeActivityDurationWeight/diffCalendarDays, and
// — PR2 — countableProgrammeActivities, factored out so
// describeProgrammeActivityCounting() shares the exact same filter
// rather than a second copy that could drift) — never a
// reimplementation that could drift from the real one. Used as
// runPage()'s default binding below so every pre-existing test of a
// page that now imports computeProgrammeComplete (dashboard.html,
// project.html, programme.html) keeps working without having to know
// about this feature at all, the same reasoning the v85 diary
// defaults above already established.
function loadComputeProgrammeComplete() {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const diffFn = src.match(/function diffCalendarDays\([\s\S]*?\n\}/);
  const weightFn = src.match(/function programmeActivityDurationWeight\([\s\S]*?\n\}/);
  const countableFn = src.match(/export function countableProgrammeActivities\([\s\S]*?\n\}/);
  const mainFn = src.match(/export function computeProgrammeComplete\([\s\S]*?\n\}/);
  if (!diffFn || !weightFn || !countableFn || !mainFn) return () => null;
  return new Function(`
    ${diffFn[0]}
    ${weightFn[0]}
    ${countableFn[0].replace(/^export /, "")}
    ${mainFn[0].replace(/^export /, "")}
    return computeProgrammeComplete;
  `)();
}
const DEFAULT_COMPUTE_PROGRAMME_COMPLETE = loadComputeProgrammeComplete();

// PR2: countableProgrammeActivities()/describeProgrammeActivityCounting()
// — project.html's "Programme" tile and its "Programme complete"
// display both call these directly now, alongside computeProgrammeComplete()
// above. Same extraction convention, own small loader each since
// neither shares computeProgrammeComplete()'s own dependency on
// diffCalendarDays/programmeActivityDurationWeight.
function loadCountableProgrammeActivities() {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const m = src.match(/export function countableProgrammeActivities\([\s\S]*?\n\}/);
  return m ? new Function(`return ${m[0].replace(/^export /, "")}`)() : () => [];
}
const DEFAULT_COUNTABLE_PROGRAMME_ACTIVITIES = loadCountableProgrammeActivities();

function loadDescribeProgrammeActivityCounting() {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const countableFn = src.match(/export function countableProgrammeActivities\([\s\S]*?\n\}/);
  const mainFn = src.match(/export function describeProgrammeActivityCounting\([\s\S]*?\n\}/);
  if (!countableFn || !mainFn) return () => ({ total: 0, counted: 0, excluded: 0 });
  return new Function(`
    ${countableFn[0].replace(/^export /, "")}
    ${mainFn[0].replace(/^export /, "")}
    return describeProgrammeActivityCounting;
  `)();
}
const DEFAULT_DESCRIBE_PROGRAMME_ACTIVITY_COUNTING = loadDescribeProgrammeActivityCounting();

// Review fix on PR2: dashboard.html and programme.html now call the
// shared programmeCountingNote() too (alongside countableProgrammeActivities()/
// describeProgrammeActivityCounting() above), instead of each only
// showing the raw counted/total numbers with no explanation.
function loadProgrammeCountingNote() {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const m = src.match(/export function programmeCountingNote\([\s\S]*?\n\}/);
  return m ? new Function(`return ${m[0].replace(/^export /, "")}`)() : () => "";
}
const DEFAULT_PROGRAMME_COUNTING_NOTE = loadProgrammeCountingNote();

// PR2: siteUnitsSummary()/siteUnitsSummaryFromCounts() — project.html's
// Plot Handovers tile calls both directly now.
function loadSiteUnitsSummary() {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const fromCountsFn = src.match(/export function siteUnitsSummaryFromCounts\([\s\S]*?\n\}/);
  const mainFn = src.match(/export function siteUnitsSummary\([\s\S]*?\n\}/);
  if (!fromCountsFn || !mainFn) return { siteUnitsSummaryFromCounts: () => "", siteUnitsSummary: () => "" };
  return new Function(`
    ${fromCountsFn[0].replace(/^export /, "")}
    ${mainFn[0].replace(/^export /, "")}
    return { siteUnitsSummaryFromCounts, siteUnitsSummary };
  `)();
}
const { siteUnitsSummaryFromCounts: DEFAULT_SITE_UNITS_SUMMARY_FROM_COUNTS, siteUnitsSummary: DEFAULT_SITE_UNITS_SUMMARY } = loadSiteUnitsSummary();

// PR2: WEEKLY_REPORT_PROGRAMME_STATUS_LABEL/_BADGE — weekly-reports.html
// and weekly-report-view.html both need these directly now, for the
// Weekly Report's own hand-picked "Programme status" field.
function loadConst(name) {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const m = src.match(new RegExp(`export const ${name} = [\\s\\S]*?;\\n`));
  return m ? new Function(`${m[0].replace(/^export /, "")} return ${name};`)() : {};
}
const DEFAULT_WEEKLY_REPORT_PROGRAMME_STATUS_LABEL = loadConst("WEEKLY_REPORT_PROGRAMME_STATUS_LABEL");
const DEFAULT_WEEKLY_REPORT_PROGRAMME_STATUS_BADGE = loadConst("WEEKLY_REPORT_PROGRAMME_STATUS_BADGE");

// Review fix on PR2: weekly-reports.html/weekly-report-view.html now
// call the real weeklyReportProgrammeStatusLabel() directly (issued
// reports freeze to the pre-unification wording) instead of indexing
// WEEKLY_REPORT_PROGRAMME_STATUS_LABEL themselves.
function loadWeeklyReportProgrammeStatusLabel() {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const a = src.match(/export const WEEKLY_REPORT_PROGRAMME_STATUS_LABEL = [\s\S]*?;\n/);
  const b = src.match(/export const WEEKLY_REPORT_PROGRAMME_STATUS_LABEL_ISSUED = [\s\S]*?;\n/);
  const fn = src.match(/export function weeklyReportProgrammeStatusLabel\([\s\S]*?\n\}\n/);
  if (!a || !b || !fn) return (programmeStatus) => programmeStatus;
  return new Function(`
    ${a[0].replace(/^export /, "")}
    ${b[0].replace(/^export /, "")}
    ${fn[0].replace(/^export /, "")}
    return weeklyReportProgrammeStatusLabel;
  `)();
}
const DEFAULT_WEEKLY_REPORT_PROGRAMME_STATUS_LABEL_FN = loadWeeklyReportProgrammeStatusLabel();

// The real fillSitePhotoImages() (batch A item 7) and the real
// sitePhotoPath() it relies on, extracted from tracker/js/app.js, with
// getSitePhotoUrls() swapped for `sign` — by default a fake signer that
// "signs" every path to https://signed.example/<path>?token=t. Pages
// that show stored photos call it after rendering; a test that wants
// signing to fail passes loadFillSitePhotoImages(async () => new Map()).
export function loadFillSitePhotoImages(sign = async (refs) => new Map(refs.map((r) => [r, `https://signed.example/${r}?token=t`]))) {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const pick = (re) => { const m = src.match(re); return m ? m[0].replace(/^export /, "") : null; };
  const parts = [
    pick(/const SITE_PHOTO_PUBLIC_MARKER = .*\n/),
    pick(/const SITE_PHOTO_BARE_PATH_RE =\n.*\n/),
    pick(/export function sitePhotoPath\([\s\S]*?\n\}\n/),
    pick(/export const IMAGE_UNAVAILABLE_TEXT = .*\n/),
    pick(/const DIRECT_IMAGE_URL_RE = .*\n/),
    pick(/export async function fillSitePhotoImages\([\s\S]*?\n\}\n/),
  ];
  if (parts.some((p) => !p)) return async () => {};
  const fill = new Function("getSitePhotoUrls", `${parts.join("\n")}\nreturn fillSitePhotoImages;`)(sign);
  return (root) => fill(root, null);
}
const DEFAULT_FILL_SITE_PHOTO_IMAGES = loadFillSitePhotoImages();

// The real validateProgrammeActivityDates() (batch A item 5) plus the
// message map it reads — programme.html imports it, so every existing
// programme.html test gets the real check by default. Callers always
// pass `today`, so the todayISO() stub here is only a safety net.
export function loadValidateProgrammeActivityDates() {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const map = src.match(/export const PROGRAMME_ACTIVITY_CHECK_MESSAGES = [\s\S]*?\n\};\n/);
  const fn = src.match(/export function validateProgrammeActivityDates\([\s\S]*?\n\}\n/);
  if (!map || !fn) return () => null;
  return new Function(`
    function todayISO() { return new Date().toISOString().slice(0, 10); }
    ${map[0].replace(/^export /, "")}
    ${fn[0].replace(/^export /, "")}
    return validateProgrammeActivityDates;
  `)();
}
const DEFAULT_VALIDATE_PROGRAMME_ACTIVITY_DATES = loadValidateProgrammeActivityDates();

// The real fetchAllRows() (v104/v105 pagination helper) — extracted the
// same way, no private dependencies. Used as runPage()'s default
// binding below so every pre-existing test of a page that now imports
// it (dashboard.html, site-progress-report.html) keeps working against
// its REAL paging loop (against whatever mock supabase client the test
// itself provides, which must support .range() the same way a real
// PostgREST response does) without every such test having to know
// about this helper at all — the same reasoning the v93/v94 defaults
// above already established. A test that wants to stub it directly
// still can, the same override pattern every other default here
// supports.
function loadFetchAllRows() {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const mainFn = src.match(/export async function fetchAllRows\([\s\S]*?\n\}/);
  if (!mainFn) return async (buildQuery) => { const { data } = await buildQuery(); return data || []; };
  return new Function(`
    ${mainFn[0].replace(/^export /, "")}
    return fetchAllRows;
  `)();
}
const DEFAULT_FETCH_ALL_ROWS = loadFetchAllRows();

// The real categoriseProgrammeActivity() (v94 dashboard tile drill-down
// needs it directly, not just via countProgrammeSignals()) — extracted
// the same way, plus its const/private dependencies. todayISO() here is
// the real implementation too (toLocalISODate(new Date())), not a fixed
// test date, since this is a general-purpose default for whichever
// "today" the test actually runs on — a test that needs a fixed date
// for determinism passes its own categoriseProgrammeActivity binding,
// the same override pattern every other default here already supports.
function loadCategoriseProgrammeActivity() {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const toLocalISODateFn = src.match(/export function toLocalISODate\([\s\S]*?\n\}/);
  const todayISOFn = src.match(/export function todayISO\([\s\S]*?\n\}/);
  const dueSoonConst = src.match(/export const DUE_SOON_DAYS = [\s\S]*?;\n/);
  const materialDelayConst = src.match(/export const PROGRAMME_MATERIAL_DELAY_DAYS = [\s\S]*?;\n/);
  const diffFn = src.match(/function diffCalendarDays\([\s\S]*?\n\}/);
  const mainFn = src.match(/export function categoriseProgrammeActivity\([\s\S]*?\n\}/);
  if (!toLocalISODateFn || !todayISOFn || !dueSoonConst || !materialDelayConst || !diffFn || !mainFn) return () => ({});
  return new Function(`
    ${toLocalISODateFn[0].replace(/^export /, "")}
    ${todayISOFn[0].replace(/^export /, "")}
    ${dueSoonConst[0].replace(/^export /, "")}
    ${materialDelayConst[0].replace(/^export /, "")}
    ${diffFn[0]}
    ${mainFn[0].replace(/^export /, "")}
    return categoriseProgrammeActivity;
  `)();
}
const DEFAULT_CATEGORISE_PROGRAMME_ACTIVITY = loadCategoriseProgrammeActivity();

// The real isWeeklyReportEarlyWarningsCalculated() (v97) — weekly-report-
// form.html/weekly-report-view.html both call it unconditionally while
// rendering ANY system position, so every pre-existing test of either
// page needs this default (trivially small, but still extracted, never
// reimplemented, same rule as every other default here).
function loadIsWeeklyReportEarlyWarningsCalculated() {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const mainFn = src.match(/export function isWeeklyReportEarlyWarningsCalculated\([\s\S]*?\n\}/);
  if (!mainFn) return () => false;
  return new Function(`
    ${mainFn[0].replace(/^export /, "")}
    return isWeeklyReportEarlyWarningsCalculated;
  `)();
}
const DEFAULT_IS_EARLY_WARNINGS_CALCULATED = loadIsWeeklyReportEarlyWarningsCalculated();

// The real buildEarlyWarningNotes() (v98) — weekly-report-form.html
// calls it unconditionally on every save, so every pre-existing test
// of that page needs this default too, same reasoning as every other
// default here.
function loadBuildEarlyWarningNotes() {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const mainFn = src.match(/export function buildEarlyWarningNotes\([\s\S]*?\n\}/);
  if (!mainFn) return () => ({});
  return new Function(`
    ${mainFn[0].replace(/^export /, "")}
    return buildEarlyWarningNotes;
  `)();
}
const DEFAULT_BUILD_EARLY_WARNING_NOTES = loadBuildEarlyWarningNotes();

// The real isWeeklyReportProgrammeRevisionsCalculated() (v100) —
// weekly-report-form.html/weekly-report-view.html both call it
// unconditionally while rendering ANY system position, exactly like
// isWeeklyReportEarlyWarningsCalculated() above, so every pre-existing
// test of either page needs this default too.
function loadIsWeeklyReportProgrammeRevisionsCalculated() {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const mainFn = src.match(/export function isWeeklyReportProgrammeRevisionsCalculated\([\s\S]*?\n\}/);
  if (!mainFn) return () => false;
  return new Function(`
    ${mainFn[0].replace(/^export /, "")}
    return isWeeklyReportProgrammeRevisionsCalculated;
  `)();
}
const DEFAULT_IS_PROGRAMME_REVISIONS_CALCULATED = loadIsWeeklyReportProgrammeRevisionsCalculated();

// The real drawingCoversPlot() — extracted, never reimplemented, same
// rule as every other default here.
function loadDrawingCoversPlot() {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const mainFn = src.match(/export function drawingCoversPlot\([\s\S]*?\n\}/);
  if (!mainFn) return () => false;
  return new Function(`
    ${mainFn[0].replace(/^export /, "")}
    return drawingCoversPlot;
  `)();
}
const DEFAULT_DRAWING_COVERS_PLOT = loadDrawingCoversPlot();

// The real blockSnagLabel() (v112) plus the real comparePlotNumbers() it
// sorts with, extracted from tracker/js/app.js the same way.
export function loadBlockSnagLabel() {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const cmp = src.match(/export function comparePlotNumbers\([\s\S]*?\n\}/);
  const mainFn = src.match(/export function blockSnagLabel\([\s\S]*?\n\}/);
  if (!cmp || !mainFn) return (name) => name;
  return new Function(`
    ${cmp[0].replace(/^export /, "")}
    ${mainFn[0].replace(/^export /, "")}
    return blockSnagLabel;
  `)();
}
const DEFAULT_BLOCK_SNAG_LABEL = loadBlockSnagLabel();

// PR4: the real wireRowMenus()/closeAllRowMenus() and showSavedToast(),
// extracted from tracker/js/app.js — never reimplemented. Unlike the
// defaults above, these reach for the module-level `document`/`setTimeout`/
// `clearTimeout` directly rather than taking a root/param, so a single
// shared instance computed once at file load (like DEFAULT_FILL_SITE_
// PHOTO_IMAGES) would end up bound to whichever test's jsdom document
// happened to load this file first. loadRowMenuHelpers()/loadShowSavedToast()
// take the document/timer functions to bind to and are called fresh,
// once per runPage(), inside runPage() itself below.
export function loadRowMenuHelpers(doc, win = doc.defaultView) {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const bound = src.match(/let rowMenuDocumentListenerBound = false;\n/);
  const closeFn = src.match(/export function closeAllRowMenus\(\)[\s\S]*?\n\}\n/);
  const positionFn = src.match(/function positionRowMenuList\(menu\)[\s\S]*?\n\}\n/);
  const wireFn = src.match(/export function wireRowMenus\(container\)[\s\S]*?\n\}\n/);
  if (!bound || !closeFn || !positionFn || !wireFn) return { wireRowMenus: () => {}, closeAllRowMenus: () => {} };
  return new Function("document", "window", `
    ${bound[0]}
    ${closeFn[0].replace(/^export /, "")}
    ${positionFn[0]}
    ${wireFn[0].replace(/^export /, "")}
    return { wireRowMenus, closeAllRowMenus };
  `)(doc, win);
}

// Review fix: updateFinding()/updateSnag()/assignSnag() gained an
// optional optimistic-concurrency guard (used by their pages' Undo
// toasts) — extracted the same way as every other real app.js helper
// here, with `supabase` injected as the one dependency they need.
export function loadUpdateFinding(supabase) {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const fn = src.match(/export async function updateFinding\([\s\S]*?\n\}\n/);
  if (!fn) return async () => { throw new Error("updateFinding not found"); };
  return new Function("supabase", `${fn[0].replace(/^export /, "")}\nreturn updateFinding;`)(supabase);
}

export function loadUpdateSnag(supabase) {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const fn = src.match(/export async function updateSnag\([\s\S]*?\n\}\n/);
  if (!fn) return async () => { throw new Error("updateSnag not found"); };
  return new Function("supabase", `${fn[0].replace(/^export /, "")}\nreturn updateSnag;`)(supabase);
}

export function loadAssignSnag(supabase) {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const updateFn = src.match(/export async function updateSnag\([\s\S]*?\n\}\n/);
  const assignFn = src.match(/export async function assignSnag\([\s\S]*?\n\}\n/);
  if (!updateFn || !assignFn) return async () => { throw new Error("assignSnag not found"); };
  return new Function("supabase", `
    ${updateFn[0].replace(/^export /, "")}
    ${assignFn[0].replace(/^export /, "")}
    return assignSnag;
  `)(supabase);
}

// Review fix on In-app Photo Annotation PR 2: removeSitePhoto() now
// normalises through sitePhotoPath() first, so a legacy pre-v58 public
// URL is cleaned up by its real storage key, not left behind because
// the whole URL was passed to storage.remove() as if it were one. The
// real sitePhotoPath() and its two private consts are extracted
// alongside it, the same way every other real app.js helper here is.
export function loadRemoveSitePhoto(supabase) {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const marker = src.match(/const SITE_PHOTO_PUBLIC_MARKER = [\s\S]*?;\n/);
  const bareRe = src.match(/const SITE_PHOTO_BARE_PATH_RE =\n[\s\S]*?;\n/);
  const pathFn = src.match(/export function sitePhotoPath\([\s\S]*?\n\}\n/);
  const removeFn = src.match(/export async function removeSitePhoto\([\s\S]*?\n\}\n/);
  if (!marker || !bareRe || !pathFn || !removeFn) return async () => { throw new Error("removeSitePhoto not found"); };
  return new Function("supabase", `
    ${marker[0]}
    ${bareRe[0]}
    ${pathFn[0].replace(/^export /, "")}
    ${removeFn[0].replace(/^export /, "")}
    return removeSitePhoto;
  `)(supabase);
}

export function loadShowSavedToast(doc, timeoutFn = setTimeout, clearFn = clearTimeout) {
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const el = src.match(/let activeSavedToastEl = null;\n/);
  const timer = src.match(/let activeSavedToastTimer = null;\n/);
  const fn = src.match(/export function showSavedToast\([\s\S]*?\n\}\n/);
  if (!el || !timer || !fn) return () => {};
  return new Function("document", "setTimeout", "clearTimeout", `
    ${el[0]}
    ${timer[0]}
    ${fn[0].replace(/^export /, "")}
    return showSavedToast;
  `)(doc, timeoutFn, clearFn);
}
