// v107: Weather Report — a new, page-only (no migration) printable
// per-site report (tracker/weather-report.html) over weekly_reports'
// own weather_days (the same data the weekly report form's weather
// tracker already writes — see weekly-report-form.html). Runs the REAL
// inline page script under jsdom against fixture weekly_reports rows,
// proving: only ISSUED reports count (drafts are excluded by the
// page's own query — this mock actually applies .eq() filters, unlike
// most of this app's other jsdom mocks, specifically so this is a real
// check and not just "the fixture happened not to include a draft");
// weekends are ignored entirely even when a row carries real data;
// a weekday with no record (or a record with a still-blank condition)
// shows as "Not recorded", never as "Dry"; the same date appearing in
// more than one issued report keeps the one from the report with the
// latest created_at ("latest report wins"); and fetchAllRows() pages
// past PostgREST's 1,000-row cap.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";

const PAGE_HTML = new URL("../../tracker/weather-report.html", import.meta.url).pathname;
const WEATHER_CONDITIONS = ["Dry", "Light Rain", "Heavy Rain", "Snow / Ice"];

// No shared default for this in jsdom-harness.mjs on this branch (that
// convenience lives only on the still-open, not-yet-merged PR #100) —
// extract the REAL implementation from app.js directly, same as
// site_progress_report.test.mjs's own fetchAllRows, so the >1,000-row
// paging test below exercises the actual .range()-looping logic.
const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");
const fetchAllRowsMatch = APP_JS.match(/export async function fetchAllRows\([\s\S]*?\n\}/);
const fetchAllRows = new Function(`${fetchAllRowsMatch[0].replace(/^export /, "")}\nreturn fetchAllRows;`)();

// A reasonably faithful PostgREST-style mock: eq() filters really
// apply (so a query that omits .eq("status","issued") would be caught
// by a test asserting drafts are excluded), and range() pages exactly
// like fetchAllRows() expects.
function supabaseMockFor({ project, reports = [] } = {}) {
  const tables = { projects: [project], weekly_reports: reports };
  return {
    from(table) {
      const all = tables[table] || [];
      let filtered = all;
      const api = {
        select() { return api; },
        eq(col, val) { filtered = filtered.filter((r) => r[col] === val); return api; },
        order() { return api; },
        range(start, end) { return { then(resolve) { resolve({ data: filtered.slice(start, end + 1), error: null }); } }; },
        single: async () => (table === "projects" ? { data: project, error: null } : { data: null, error: null }),
        then(resolve) { resolve({ data: filtered, error: null }); },
      };
      return api;
    },
  };
}

function report({ status = "issued", projectId = "p1", weatherDays = [], createdAt = "2026-01-01T00:00:00Z" } = {}) {
  return { project_id: projectId, status, weather_days: weatherDays, created_at: createdAt, id: Math.random().toString(36).slice(2) };
}
function day(date, condition, lostHours = 0, notes = "") {
  return { date, condition, lost_hours: lostHours, notes };
}

async function runReportPage({ project = { id: "p1", name: "Test Site", contract_ref: "REF-1" }, reports = [], today = "2026-11-26" } = {}) {
  const supabase = supabaseMockFor({ project, reports });
  return runPage(PAGE_HTML, extractScript(PAGE_HTML), {
    __url: "https://example.com/weather-report.html?id=p1",
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "p1",
    escapeHtml: (s) => String(s ?? "").replace(/</g, "&lt;"),
    formatDate: (d) => d || "",
    todayISO: () => today,
    toLocalISODate: (date) => {
      const d = new Date(date);
      const offsetMs = d.getTimezoneOffset() * 60000;
      return new Date(d.getTime() - offsetMs).toISOString().slice(0, 10);
    },
    showError: (el, err) => { el.textContent = (err && err.message) || String(err); el.style.display = "block"; },
    clearError: (el) => { el.textContent = ""; el.style.display = "none"; },
    WEATHER_CONDITIONS,
    fetchAllRows,
  });
}

function totalsFromDoc(document) {
  const facts = {};
  document.querySelectorAll("#doc .doc-facts > div").forEach((div) => {
    facts[div.querySelector("dt").textContent] = Number(div.querySelector("dd").textContent);
  });
  return facts;
}
function lostRows(document) {
  return [...document.querySelectorAll("#doc table tbody tr")].filter((tr) => tr.closest("#monthlyBreakdownSection") == null);
}

test("weather-report.html: a custom range covering one full week counts weekdays only — a Saturday/Sunday row with real data is ignored entirely, not counted anywhere", async () => {
  // Mon 2026-11-02 .. Sun 2026-11-08
  const reports = [report({ weatherDays: [
    day("2026-11-02", "Dry"), day("2026-11-03", "Dry"), day("2026-11-04", "Light Rain"),
    day("2026-11-05", "Dry"), day("2026-11-06", "Dry"),
    day("2026-11-07", "Heavy Rain", 8, "weekend storm — must never be counted"),
    day("2026-11-08", "Dry", 8, "weekend — must never be counted"),
  ] })];
  const { document } = await runReportPage({ reports });
  await wait(20);

  document.getElementById("periodSelect").value = "custom";
  document.getElementById("customStart").value = "2026-11-02";
  document.getElementById("customEnd").value = "2026-11-08";
  fireEvent(document.getElementById("applyCustomBtn"), "click");
  await wait(20);

  const totals = totalsFromDoc(document);
  assert.equal(totals["Dry"], 4, "Mon, Tue, Thu, Fri — 4 dry weekdays");
  assert.equal(totals["Light Rain"], 1, "Wed");
  assert.equal(totals["Not recorded"], 0);
  assert.equal(document.getElementById("weekdayCountHint").textContent, "5 weekdays in this period (weekends are not counted).");
  assert.equal(totalsFromDoc(document)["Heavy Rain"] || 0, 0, "the Saturday Heavy Rain row must contribute nothing");
  assert.ok(!document.getElementById("doc").textContent.includes("weekend storm"), "a weekend day's own lost-time note must never appear in the lost-time list");
});

test("weather-report.html: a draft report's weather_days never appear — only ISSUED reports count, enforced by the page's own query filter, not just a clean fixture", async () => {
  const reports = [
    report({ status: "draft", weatherDays: [day("2026-11-02", "Heavy Rain", 8, "DRAFT — must never appear")] }),
    report({ status: "issued", weatherDays: [day("2026-11-03", "Dry")] }),
  ];
  const { document } = await runReportPage({ reports });
  await wait(20);
  document.getElementById("periodSelect").value = "custom";
  document.getElementById("customStart").value = "2026-11-02";
  document.getElementById("customEnd").value = "2026-11-03";
  fireEvent(document.getElementById("applyCustomBtn"), "click");
  await wait(20);

  const totals = totalsFromDoc(document);
  assert.equal(totals["Dry"], 1, "only the issued Tuesday counts");
  assert.equal(totals["Not recorded"], 1, "Monday (the draft's own day) must read as not recorded, not Heavy Rain");
  assert.ok(!document.getElementById("doc").textContent.includes("DRAFT"), "a draft's own note must never reach the page");
});

test("weather-report.html: a weekday with no weather_days entry, or one whose condition is still blank, shows as 'Not recorded' — never counted as Dry", async () => {
  const reports = [report({ weatherDays: [
    day("2026-11-02", "Dry"),
    day("2026-11-03", ""), // the real shape a never-touched day takes — blank, not absent
    // 2026-11-04 (Wed) has no entry at all
  ] })];
  const { document } = await runReportPage({ reports });
  await wait(20);
  document.getElementById("periodSelect").value = "custom";
  document.getElementById("customStart").value = "2026-11-02";
  document.getElementById("customEnd").value = "2026-11-04";
  fireEvent(document.getElementById("applyCustomBtn"), "click");
  await wait(20);

  const totals = totalsFromDoc(document);
  assert.equal(totals["Dry"], 1);
  assert.equal(totals["Not recorded"], 2, "the blank-condition day AND the missing day both read as not recorded");
});

test("weather-report.html: the same date in two issued reports — the LATEST report (by created_at) wins", async () => {
  const reports = [
    report({ createdAt: "2026-01-01T00:00:00Z", weatherDays: [day("2026-11-02", "Dry", 0, "older report — must be superseded")] }),
    report({ createdAt: "2026-06-01T00:00:00Z", weatherDays: [day("2026-11-02", "Heavy Rain", 6, "newer report — must win")] }),
  ];
  const { document } = await runReportPage({ reports });
  await wait(20);
  document.getElementById("periodSelect").value = "custom";
  document.getElementById("customStart").value = "2026-11-02";
  document.getElementById("customEnd").value = "2026-11-02";
  fireEvent(document.getElementById("applyCustomBtn"), "click");
  await wait(20);

  const totals = totalsFromDoc(document);
  assert.equal(totals["Heavy Rain"], 1, "the newer report's condition must win");
  assert.equal(totals["Dry"], 0, "the older report's conflicting entry for the same date must not also be counted");
  const rows = lostRows(document);
  assert.equal(rows.length, 1);
  assert.match(rows[0].textContent, /newer report — must win/);
  assert.ok(!document.getElementById("doc").textContent.includes("older report"), "the superseded entry's own note must never appear");
});

test("weather-report.html: Snow / Ice is only shown when at least one day was actually recorded as Snow / Ice", async () => {
  const noSnow = [report({ weatherDays: [day("2026-11-02", "Dry")] })];
  let { document } = await runReportPage({ reports: noSnow });
  await wait(20);
  document.getElementById("periodSelect").value = "custom";
  document.getElementById("customStart").value = "2026-11-02";
  document.getElementById("customEnd").value = "2026-11-02";
  fireEvent(document.getElementById("applyCustomBtn"), "click");
  await wait(20);
  assert.ok(![...document.querySelectorAll("#doc .doc-facts dt")].some((dt) => dt.textContent === "Snow / Ice"), "no Snow / Ice fact when none was recorded");

  const withSnow = [report({ weatherDays: [day("2026-11-02", "Snow / Ice", 4)] })];
  ({ document } = await runReportPage({ reports: withSnow }));
  await wait(20);
  document.getElementById("periodSelect").value = "custom";
  document.getElementById("customStart").value = "2026-11-02";
  document.getElementById("customEnd").value = "2026-11-02";
  fireEvent(document.getElementById("applyCustomBtn"), "click");
  await wait(20);
  assert.equal(totalsFromDoc(document)["Snow / Ice"], 1);
});

test("weather-report.html: total hours lost and the equivalent working-days figure (8hrs/day) are both shown, and the lost-time list is sorted date-ascending", async () => {
  const reports = [report({ weatherDays: [
    day("2026-11-03", "Heavy Rain", 6, "Tuesday"),
    day("2026-11-02", "Light Rain", 4, "Monday"),
  ] })];
  const { document } = await runReportPage({ reports });
  await wait(20);
  document.getElementById("periodSelect").value = "custom";
  document.getElementById("customStart").value = "2026-11-02";
  document.getElementById("customEnd").value = "2026-11-03";
  fireEvent(document.getElementById("applyCustomBtn"), "click");
  await wait(20);

  assert.match(document.getElementById("doc").textContent, /Total lost time: 10 hours \(1\.3 equivalent working days? at 8hrs\/day\)/);
  const rows = lostRows(document);
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /Monday/, "Monday (the earlier date) must come first");
  assert.match(rows[1].textContent, /Tuesday/);
});

test("weather-report.html: a month-by-month breakdown only appears once the period spans more than one calendar month", async () => {
  // "Last week" and "last month" both resolve to a span the function
  // under test treats as a single month here; force a genuinely
  // cross-month custom range to prove the breakdown appears, and a
  // same-month range to prove it doesn't.
  const reports = [report({ weatherDays: [day("2026-10-30", "Dry"), day("2026-11-02", "Dry")] })];
  let { document } = await runReportPage({ reports });
  await wait(20);
  document.getElementById("periodSelect").value = "custom";
  document.getElementById("customStart").value = "2026-10-30";
  document.getElementById("customEnd").value = "2026-11-02";
  fireEvent(document.getElementById("applyCustomBtn"), "click");
  await wait(20);
  assert.ok(document.getElementById("monthlyBreakdownSection"), "spans October and November — must show a breakdown");
  const monthRows = document.querySelectorAll("#monthlyBreakdownSection tbody tr");
  assert.equal(monthRows.length, 2);

  document.getElementById("customStart").value = "2026-11-02";
  document.getElementById("customEnd").value = "2026-11-03";
  fireEvent(document.getElementById("applyCustomBtn"), "click");
  await wait(20);
  assert.equal(document.getElementById("monthlyBreakdownSection"), null, "entirely within November — no breakdown needed");
});

test("weather-report.html: fetchAllRows pages past PostgREST's 1,000-row cap — a day only present past row 1,000 still counts", async () => {
  // 1,100 issued reports, each covering a distinct early date so they
  // don't collide with the one date that actually matters for this
  // test, plus one further report (fetched only on a second page)
  // carrying the day actually being checked.
  const filler = Array.from({ length: 1100 }, (_, i) => report({ weatherDays: [day(`2020-01-${String((i % 27) + 1).padStart(2, "0")}`, "Dry")] }));
  const reports = [...filler, report({ weatherDays: [day("2026-11-02", "Heavy Rain", 5, "only visible if paging actually happened")] })];
  assert.ok(reports.length > 1000, "sanity check: genuinely over the 1,000-row single-page cap");

  const { document } = await runReportPage({ reports });
  await wait(30);
  document.getElementById("periodSelect").value = "custom";
  document.getElementById("customStart").value = "2026-11-02";
  document.getElementById("customEnd").value = "2026-11-02";
  fireEvent(document.getElementById("applyCustomBtn"), "click");
  await wait(20);

  const totals = totalsFromDoc(document);
  assert.equal(totals["Heavy Rain"], 1, "the 1,101st report's own day must still be counted — proves fetchAllRows() paged past the 1,000-row cap rather than silently truncating");
  assert.match(document.getElementById("doc").textContent, /only visible if paging actually happened/);
});
