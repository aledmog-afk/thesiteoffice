#!/usr/bin/env node
// Plot Photos PR 5 of 5: read-only CLI that turns weekly report photos'
// free-text plot_area into a CSV of proposed plot_id links, for Aled to
// review row by row. Never writes to the database — applying approved
// rows is a separate, future step.
//
// Usage:
//   node scripts/propose-weekly-photo-plot-backfill.mjs --input data.json [--output out.csv]
//   node scripts/propose-weekly-photo-plot-backfill.mjs --db [--output out.csv]
//
// --input reads an offline JSON file shaped { "plots": [...], "weekly_reports": [...] }
//   (e.g. a read-only export, or a hand-built fixture for testing).
// --db reads live data straight from DATABASE_URL, inside an explicit
//   BEGIN TRANSACTION READ ONLY ... ROLLBACK block, so even a mistake in
//   this script cannot write anything — Postgres itself refuses any
//   write statement for the life of that transaction.
// --output writes the CSV to a file; omitted, the CSV goes to stdout.
// A one-line summary (counts by confidence) always goes to stderr, so
// stdout stays pure CSV when piped or redirected.
import fs from "node:fs";
import { buildBackfillRows, sortBackfillRows, buildBackfillCsv, summariseBackfillRows, CONFIDENCE } from "./plot-photo-backfill-matcher.mjs";

function parseArgs(argv) {
  const args = { input: null, output: null, db: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--input") args.input = argv[++i];
    else if (a === "--output") args.output = argv[++i];
    else if (a === "--db") args.db = true;
    else if (a === "--help" || a === "-h") args.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

const USAGE = `Usage:
  node scripts/propose-weekly-photo-plot-backfill.mjs --input data.json [--output out.csv]
  node scripts/propose-weekly-photo-plot-backfill.mjs --db [--output out.csv]

Read-only. Never writes to the database. --input and --db are mutually
exclusive; exactly one is required.`;

// Reads { plots, weekly_reports } from a local JSON file. No network, no
// database — kept available even where DATABASE_URL isn't, and useful
// for testing against a hand-built fixture.
export function readInputFile(path) {
  const parsed = JSON.parse(fs.readFileSync(path, "utf8"));
  return { plots: parsed.plots || [], weeklyReports: parsed.weekly_reports || [] };
}

// Reads the same shape straight from Postgres, inside a read-only
// transaction that is always rolled back (never committed) — belt and
// braces alongside READ ONLY itself, which already makes Postgres
// reject any INSERT/UPDATE/DELETE for the whole transaction.
export async function readFromDatabase(databaseUrl) {
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    try {
      const plots = (await client.query("select id, project_id, plot_number from public.plots")).rows;
      const weeklyReports = (await client.query(
        "select id, project_id, week_starting, week_ending, status, photos from public.weekly_reports"
      )).rows;
      return { plots, weeklyReports };
    } finally {
      await client.query("ROLLBACK");
    }
  } finally {
    await client.end();
  }
}

export async function run(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const args = parseArgs(argv);
  if (args.help || (!args.input && !args.db)) {
    stderr.write(`${USAGE}\n`);
    if (args.help) return 0;
    throw new Error("Exactly one of --input or --db is required.");
  }
  if (args.input && args.db) throw new Error("--input and --db are mutually exclusive.");

  const data = args.db ? await readFromDatabase(requireDatabaseUrl()) : readInputFile(args.input);
  const rows = sortBackfillRows(buildBackfillRows(data));
  const csv = buildBackfillCsv(rows);

  if (args.output) fs.writeFileSync(args.output, csv);
  else stdout.write(`${csv}\n`);

  const counts = summariseBackfillRows(rows);
  stderr.write(
    `${rows.length} candidate photo(s): ${counts[CONFIDENCE.HIGH]} high, ${counts[CONFIDENCE.AMBIGUOUS]} ambiguous, ${counts[CONFIDENCE.NONE]} none.\n`
  );
  return 0;
}

function requireDatabaseUrl() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set to use --db.");
  return url;
}

import { fileURLToPath } from "node:url";
import path from "node:path";
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => { process.stderr.write(`${err.message}\n`); process.exit(1); }
  );
}
