// Plot Photos PR 5 of 5: pure matcher for the weekly report photo
// plot_area -> plot_id backfill proposal.
//
// Strictly read-only and strictly advisory: this module never writes
// anything anywhere. It only turns { plots, weeklyReports } into a list
// of candidate rows for a human (Aled) to approve or reject in a
// spreadsheet. Applying approved rows to the database is a separate,
// future step that does not exist yet.
//
// Conservative by design: anything that isn't unambiguously a single
// plot in the SAME project is left for a human to decide (confidence
// "ambiguous" or "none"), never guessed.

export const CONFIDENCE = { HIGH: "high", AMBIGUOUS: "ambiguous", NONE: "none" };

// A single plot token: an optional word (Plot, Flat, Unit, No/No., or
// just P) then digits with an optional single letter suffix — "Plot 1",
// "1", "22", "Plot 23", "P4", "Flat 7", "Unit 12", "12A". Deliberately
// narrow: a bare "P" with no digits, or any letters that aren't one of
// these exact words right before the number, never matches, so "Phase 1",
// "Stage 1", "Zone 1", "Floor 1", "Level 1", "Area 1" and "Section 1" all
// fall through to "no match" rather than being mistaken for a plot.
const SINGLE_TOKEN_RE = /^(?:plot|flat|unit|no\.?|p)?[\s.#]*([0-9]+)([a-z]?)$/i;

// Ranges and lists of plots ("1-2", "10-13", "14-19", "Flats 14-19",
// "4,5", "1,2,3", "Plots 1 & 2") and block references ("Block 1", which
// can span several plots in this app's own Blocks model) are never a
// single plot, so they are always "ambiguous", never guessed at.
const RANGE_RE = /^(?:plots?|flats?|units?)?[\s.#]*([0-9]+)\s*-\s*([0-9]+)$/i;
const LIST_RE = /^(?:plots?|flats?|units?)?[\s.#]*([0-9]+(?:\s*[,&]\s*[0-9]+)+)$/i;
const BLOCK_RE = /^block[\s.#]*([0-9]+)([a-z]?)$/i;

function parseSingleToken(raw) {
  const m = SINGLE_TOKEN_RE.exec(raw);
  if (!m) return null;
  return { number: String(Number(m[1])), suffix: (m[2] || "").toLowerCase() };
}

function tokenKey(number, suffix) {
  return `${number}${suffix}`;
}

// One index per project: parsed-plot-number -> the plots in THAT project
// whose own plot_number parses to the same token. Matching never crosses
// a project_id boundary, and a plot_number this parser can't make sense
// of (unusual naming) simply can't be matched against — safe for a
// human-review tool, since nothing is ever written from it directly.
function buildPlotIndex(plots) {
  const byProject = new Map();
  for (const p of plots || []) {
    const parsed = parseSingleToken(String(p.plot_number ?? "").trim());
    if (!parsed) continue;
    let index = byProject.get(p.project_id);
    if (!index) { index = new Map(); byProject.set(p.project_id, index); }
    const key = tokenKey(parsed.number, parsed.suffix);
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(p);
  }
  return byProject;
}

// Classifies one trimmed, non-blank plot_area string against the plots
// of its own project only.
export function classifyPlotArea(plotArea, projectId, plotIndex) {
  const trimmed = String(plotArea ?? "").trim();
  if (BLOCK_RE.test(trimmed)) {
    return { confidence: CONFIDENCE.AMBIGUOUS, plot: null, reason: `"${trimmed}" is a block reference, which can span more than one plot.` };
  }
  if (RANGE_RE.test(trimmed) || LIST_RE.test(trimmed)) {
    return { confidence: CONFIDENCE.AMBIGUOUS, plot: null, reason: `"${trimmed}" names a range or list of plots, not a single plot.` };
  }
  const parsed = parseSingleToken(trimmed);
  if (!parsed) {
    return { confidence: CONFIDENCE.NONE, plot: null, reason: `"${trimmed}" does not look like a reference to a single plot.` };
  }
  const index = plotIndex.get(projectId);
  const matches = (index && index.get(tokenKey(parsed.number, parsed.suffix))) || [];
  if (matches.length === 0) {
    return { confidence: CONFIDENCE.NONE, plot: null, reason: `No plot numbered "${trimmed}" exists in this project.` };
  }
  if (matches.length > 1) {
    return { confidence: CONFIDENCE.AMBIGUOUS, plot: null, reason: `"${trimmed}" matches ${matches.length} plots in this project.` };
  }
  return { confidence: CONFIDENCE.HIGH, plot: matches[0], reason: `Matches plot "${matches[0].plot_number}" in this project.` };
}

function reportLabel(report) {
  const date = report.week_ending || report.week_starting || "";
  return date ? `Week ending ${date}` : `Report ${report.id}`;
}

// Builds one candidate row per weekly report photo that is worth asking
// a human about: already-linked photos (a non-empty plot_id) and
// blank/whitespace-only plot_area are skipped entirely, as they need no
// decision. Matching is always scoped to the photo's own report's
// project_id — a plot from another project can never be proposed.
export function buildBackfillRows({ plots = [], weeklyReports = [] } = {}) {
  const plotIndex = buildPlotIndex(plots);
  const rows = [];
  for (const report of weeklyReports) {
    const photos = Array.isArray(report.photos) ? report.photos : [];
    photos.forEach((photo, i) => {
      if (!photo || typeof photo !== "object") return;
      if (photo.plot_id != null && String(photo.plot_id).trim() !== "") return;
      const plotArea = String(photo.plot_area ?? "").trim();
      if (!plotArea) return;

      const { confidence, plot, reason } = classifyPlotArea(plotArea, report.project_id, plotIndex);
      rows.push({
        project_id: report.project_id,
        weekly_report_id: report.id,
        report_label: reportLabel(report),
        report_status: report.status || "",
        photo_id: `${report.id}:${i + 1}`,
        storage_path: photo.url || "",
        plot_area: plotArea,
        proposed_plot_id: confidence === CONFIDENCE.HIGH ? plot.id : "",
        proposed_plot_label: confidence === CONFIDENCE.HIGH ? plot.plot_number : "",
        confidence,
        reason,
        approved: "",
      });
    });
  }
  return rows;
}

const CONFIDENCE_ORDER = { [CONFIDENCE.HIGH]: 0, [CONFIDENCE.AMBIGUOUS]: 1, [CONFIDENCE.NONE]: 2 };

// Deterministic order: high confidence first (the rows Aled will spend
// the least time on), then ambiguous, then none; within each, by report
// then by photo, so two runs over the same data always produce byte-
// identical output.
export function sortBackfillRows(rows) {
  return [...rows].sort((a, b) =>
    CONFIDENCE_ORDER[a.confidence] - CONFIDENCE_ORDER[b.confidence]
    || a.report_label.localeCompare(b.report_label)
    || a.photo_id.localeCompare(b.photo_id));
}

export const BACKFILL_CSV_COLUMNS = [
  "project_id", "weekly_report_id", "report_label", "report_status", "photo_id", "storage_path",
  "plot_area", "proposed_plot_id", "proposed_plot_label", "confidence", "reason", "approved",
];

// Stops spreadsheet formula injection the same way export-planner.js's
// own guardFormulaText does: text a spreadsheet would read as a formula
// (=, +, -, @, tab, CR) gets a leading apostrophe.
export function guardFormulaText(v) {
  const s = v == null ? "" : String(v);
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

export function csvCell(v) {
  const s = guardFormulaText(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function buildBackfillCsv(rows) {
  const lines = [BACKFILL_CSV_COLUMNS.join(",")];
  for (const r of rows) lines.push(BACKFILL_CSV_COLUMNS.map((c) => csvCell(r[c])).join(","));
  return lines.join("\r\n");
}

// counts by confidence, in the same order as sortBackfillRows.
export function summariseBackfillRows(rows) {
  const counts = { [CONFIDENCE.HIGH]: 0, [CONFIDENCE.AMBIGUOUS]: 0, [CONFIDENCE.NONE]: 0 };
  for (const r of rows) counts[r.confidence] = (counts[r.confidence] || 0) + 1;
  return counts;
}
