// Batch A item 5 — friendly messages for programme_activities CHECK
// violations (Postgres 23514). Runs the REAL app.js helpers and data-
// access wrappers (extracted, with a mocked supabase in scope), the same
// convention as the rest of tests/frontend. The real constraint names
// and the real errors a signed-in editor gets back are covered against
// Postgres in tests/security/programme.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");
const grab = (re, name) => { const m = APP_JS.match(re); assert.ok(m, `${name} not found in app.js`); return m[0].replace(/^export /, ""); };
const SRC = [
  grab(/export const PROGRAMME_ACTIVITY_CHECK_MESSAGES = [\s\S]*?\n\};\n/, "PROGRAMME_ACTIVITY_CHECK_MESSAGES"),
  grab(/export const PROGRAMME_ACTIVITY_CHECK_FALLBACK = .*\n/, "PROGRAMME_ACTIVITY_CHECK_FALLBACK"),
  grab(/export function friendlyProgrammeActivityError\([\s\S]*?\n\}\n/, "friendlyProgrammeActivityError"),
  grab(/export function validateProgrammeActivityDates\([\s\S]*?\n\}\n/, "validateProgrammeActivityDates"),
  grab(/export async function createProgrammeActivity\([\s\S]*?\n\}\n/, "createProgrammeActivity"),
  grab(/export async function updateProgrammeActivity\([\s\S]*?\n\}\n/, "updateProgrammeActivity"),
  grab(/export async function importProgrammeActivities\([\s\S]*?\n\}\n/, "importProgrammeActivities"),
].join("\n");

function load(supabase) {
  return new Function("supabase", `
    function todayISO() { return "2026-06-15"; }
    ${SRC}
    return { PROGRAMME_ACTIVITY_CHECK_MESSAGES, PROGRAMME_ACTIVITY_CHECK_FALLBACK, friendlyProgrammeActivityError, validateProgrammeActivityDates, createProgrammeActivity, updateProgrammeActivity, importProgrammeActivities };
  `)(supabase);
}

const pgCheck = (constraint) => ({ code: "23514", message: `new row for relation "programme_activities" violates check constraint "${constraint}"`, details: "Failing row contains (...)." });

function failingSupabase(error) {
  const chain = { select() { return chain; }, eq() { return chain; }, single: async () => ({ data: null, error }) };
  return {
    from: () => ({ insert: () => chain, update: () => chain }),
    rpc: async () => ({ data: null, error }),
  };
}

test("friendlyProgrammeActivityError: each known constraint gets its own message", () => {
  const h = load(null);
  const expected = {
    programme_activities_check: "Planned finish can't be before planned start.",
    programme_activities_check1: "Forecast finish can't be before forecast start.",
    programme_activities_check2: "Actual finish can't be before actual start.",
    programme_activities_percent_complete_check: "% complete must be between 0 and 100.",
  };
  for (const [name, msg] of Object.entries(expected)) {
    const out = h.friendlyProgrammeActivityError(pgCheck(name));
    assert.equal(out.message, msg);
    assert.equal(out.code, "23514");
    assert.equal(out.constraint, name);
  }
});

test("friendlyProgrammeActivityError: unknown check -> generic message; other errors untouched", () => {
  const h = load(null);
  assert.equal(h.friendlyProgrammeActivityError(pgCheck("brand_new_check")).message, h.PROGRAMME_ACTIVITY_CHECK_FALLBACK);
  assert.equal(h.friendlyProgrammeActivityError({ code: "23514", message: "check failed" }).message, h.PROGRAMME_ACTIVITY_CHECK_FALLBACK);
  const trig = { code: "P0001", message: "assigned_to must be a member of this project" };
  assert.equal(h.friendlyProgrammeActivityError(trig), trig);
});

test("validateProgrammeActivityDates: catches each out-of-order pair, allows same-day and blanks", () => {
  const { validateProgrammeActivityDates: v } = load(null);
  assert.equal(v({ planned_start: "2026-01-10", planned_finish: "2026-01-09" }), "Planned finish can't be before planned start.");
  assert.equal(v({ forecast_start: "2026-01-10", forecast_finish: "2026-01-09" }), "Forecast finish can't be before forecast start.");
  assert.equal(v({ actual_start: "2026-01-10", actual_finish: "2026-01-09" }), "Actual finish can't be before actual start.");
  assert.equal(v({ planned_start: "2026-01-10", planned_finish: "2026-01-10", actual_start: "2026-01-10" }), null);
  assert.equal(v({}), null);
});

test("validateProgrammeActivityDates: on a new activity the planned dates stand in for blank forecast dates (the insert trigger's default)", () => {
  const { validateProgrammeActivityDates: v } = load(null);
  const fields = { planned_start: "2026-01-10", planned_finish: "2026-01-20", forecast_finish: "2026-01-05" };
  assert.equal(v(fields, { isNew: true }), "Forecast finish can't be before forecast start.");
  assert.equal(v(fields, { isNew: false }), null, "an existing row keeps its own stored forecast start");
});

test("validateProgrammeActivityDates: becoming complete with no actual finish uses today, so a future actual start is caught", () => {
  const { validateProgrammeActivityDates: v } = load(null);
  assert.match(v({ actual_start: "2026-07-01" }, { becomingComplete: true, today: "2026-06-15" }), /can't be marked complete today/);
  assert.equal(v({ actual_start: "2026-06-01" }, { becomingComplete: true, today: "2026-06-15" }), null);
});

test("createProgrammeActivity / updateProgrammeActivity throw the friendly message for a real-shaped 23514", async () => {
  const h = load(failingSupabase(pgCheck("programme_activities_check")));
  await assert.rejects(h.createProgrammeActivity("prog1", {}), { message: "Planned finish can't be before planned start." });
  const h2 = load(failingSupabase(pgCheck("programme_activities_check2")));
  await assert.rejects(h2.updateProgrammeActivity("a1", {}), { message: "Actual finish can't be before actual start." });
});

test("updateProgrammeActivity: a non-check error (e.g. RLS) is rethrown exactly as it was", async () => {
  const rls = { code: "42501", message: "new row violates row-level security policy" };
  const h = load(failingSupabase(rls));
  await assert.rejects(h.updateProgrammeActivity("a1", {}), (e) => e === rls);
});

test("importProgrammeActivities: a 23514 inside the import says nothing was imported, plus what's wrong", async () => {
  const h = load(failingSupabase(pgCheck("programme_activities_check2")));
  await assert.rejects(h.importProgrammeActivities("prog1", []), (e) => {
    assert.match(e.message, /^Nothing was imported\. Actual finish can't be before actual start\. Fix the dates/);
    assert.doesNotMatch(e.message, /violates check constraint/);
    return true;
  });
  const other = { code: "P0001", message: "import_programme_activities: not authorized for this project" };
  await assert.rejects(load(failingSupabase(other)).importProgrammeActivities("prog1", []), (e) => e === other);
});
