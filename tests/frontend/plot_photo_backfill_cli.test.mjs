// Plot Photos PR 5 of 5: the read-only CLI runner
// (scripts/propose-weekly-photo-plot-backfill.mjs). Covers --input ->
// --output end to end, stdout/stderr behaviour, and argument handling.
// --db is exercised only for its argument validation here: it needs a
// real DATABASE_URL, which the DB-backed tests under tests/security/
// already cover for every other v116/v118 behaviour this data comes
// from — this file never opens a database connection.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run, readInputFile } from "../../scripts/propose-weekly-photo-plot-backfill.mjs";

function tmpFile(name) {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "backfill-cli-")), name);
}

function fakeStreams() {
  const out = [];
  const err = [];
  return {
    stdout: { write: (s) => out.push(s) },
    stderr: { write: (s) => err.push(s) },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

const PROJECT = "aaaaaaaa-0000-4000-8000-000000000001";

function fixture() {
  return {
    plots: [{ id: "pl1", project_id: PROJECT, plot_number: "Plot 1" }, { id: "pl2", project_id: PROJECT, plot_number: "Plot 2" }],
    weekly_reports: [{
      id: "r1", project_id: PROJECT, week_starting: "2026-12-01", week_ending: "2026-12-07", status: "issued",
      photos: [
        { url: "p/a.jpg", plot_area: "Plot 1", plot_id: null },
        { url: "p/b.jpg", plot_area: "1-2", plot_id: null },
        { url: "p/c.jpg", plot_area: "", plot_id: null },
        { url: "p/d.jpg", plot_area: "Plot 2", plot_id: "already-linked" },
      ],
    }],
  };
}

test("readInputFile: maps the JSON file's weekly_reports to weeklyReports, and plots through as given", () => {
  const file = tmpFile("in.json");
  fs.writeFileSync(file, JSON.stringify(fixture()));
  const data = readInputFile(file);
  assert.equal(data.plots.length, 2);
  assert.equal(data.weeklyReports.length, 1);
  assert.equal(data.weeklyReports[0].id, "r1");
});

test("--input -> --output: writes a CSV file and a confidence summary to stderr, nothing unexpected on stdout", async () => {
  const inFile = tmpFile("in.json");
  const outFile = tmpFile("out.csv");
  fs.writeFileSync(inFile, JSON.stringify(fixture()));
  const streams = fakeStreams();
  const code = await run(["--input", inFile, "--output", outFile], streams);
  assert.equal(code, 0);
  assert.equal(streams.out(), "", "stdout is untouched when --output is a file");
  assert.match(streams.err(), /2 candidate photo\(s\): 1 high, 1 ambiguous, 0 none\./);
  const csv = fs.readFileSync(outFile, "utf8");
  assert.match(csv, /^project_id,weekly_report_id,report_label,report_status,photo_id,storage_path,plot_area,proposed_plot_id,proposed_plot_label,confidence,reason,approved\r\n/);
  assert.match(csv, /Plot 1.*,pl1,Plot 1,high/);
  assert.ok(!csv.includes("already-linked"), "the already-linked photo never appears");
  assert.equal(csv.split("\r\n").filter(Boolean).length, 3, "header + 2 candidate rows, the blank plot_area photo is skipped");
});

test("--input with no --output: the CSV goes to stdout", async () => {
  const inFile = tmpFile("in.json");
  fs.writeFileSync(inFile, JSON.stringify(fixture()));
  const streams = fakeStreams();
  await run(["--input", inFile], streams);
  assert.match(streams.out(), /^project_id,weekly_report_id/);
  assert.ok(streams.err().length > 0, "the summary still goes to stderr");
});

test("neither --input nor --db: rejects with a usage message, writes nothing", async () => {
  const streams = fakeStreams();
  await assert.rejects(() => run([], streams), /Exactly one of --input or --db is required/);
  assert.match(streams.err(), /Usage:/);
  assert.equal(streams.out(), "");
});

test("--input and --db together: rejected as mutually exclusive", async () => {
  const inFile = tmpFile("in.json");
  fs.writeFileSync(inFile, JSON.stringify(fixture()));
  await assert.rejects(() => run(["--input", inFile, "--db"], fakeStreams()), /mutually exclusive/);
});

test("--db without DATABASE_URL set: rejected before any connection is attempted", async () => {
  const saved = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    await assert.rejects(() => run(["--db"], fakeStreams()), /DATABASE_URL must be set/);
  } finally {
    if (saved !== undefined) process.env.DATABASE_URL = saved;
  }
});

test("--help: prints usage and exits cleanly without requiring --input or --db", async () => {
  const streams = fakeStreams();
  const code = await run(["--help"], streams);
  assert.equal(code, 0);
  assert.match(streams.err(), /Usage:/);
});

test("an unknown argument is rejected", async () => {
  await assert.rejects(() => run(["--nope"], fakeStreams()), /Unknown argument: --nope/);
});
