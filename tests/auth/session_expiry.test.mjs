// v59 — expired / lost sessions. Since v59 the `anon` role can no longer
// EXECUTE the RLS helper functions (is_project_member() & co.), so a
// request that goes out WITHOUT a user session (supabase-js silently
// falls back to the public anon key when getSession() has nothing
// usable) fails with a raw "permission denied for function ..." instead
// of quietly returning nothing. These tests exercise the REAL showError()
// / commercialErrorMessage() from tracker/js/app.js (extracted verbatim,
// same convention as tests/auth/login_logout.test.mjs) and check that
// such an error turns into a sign-in prompt + redirect, never a raw
// database message — while a genuine error for a signed-in user is
// still shown exactly as before.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");

function section(startMarker, endMarker) {
  const start = APP_JS.indexOf(startMarker);
  assert.ok(start !== -1, `${startMarker} not found in app.js`);
  const end = APP_JS.indexOf(endMarker, start);
  assert.ok(end !== -1, `${endMarker} not found in app.js`);
  return APP_JS.slice(start, end).replace(/^export /gm, "");
}

const SHOW_ERROR_SRC = section("const SESSION_LOST_ERROR_RE", "export function clearError");
// commercialErrorMessage() now delegates its RLS/foreign-key/check-
// constraint/network translation to the shared friendlyDbErrorMessage()
// (also used by showError() above, via SHOW_ERROR_SRC) rather than
// duplicating those regexes — pull both so the extracted function has
// everything it calls in scope.
const FRIENDLY_DB_MSG_SRC = section("export function friendlyDbErrorMessage", "export function clearError");
const COMMERCIAL_MSG_SRC = FRIENDLY_DB_MSG_SRC + "\n" + section("export function commercialErrorMessage", "export function showCommercialError");

function loadShowError(window, supabase) {
  return new Function("window", "supabase", "console", `${SHOW_ERROR_SRC}\nreturn showError;`)(window, supabase, { error() {} });
}

const fakeEl = () => ({ textContent: "", style: { display: "none" } });
const settle = () => new Promise((r) => setTimeout(r, 10));

const ANON_RPC_ERROR = { code: "42501", message: "permission denied for function is_project_member" };

test("showError(): 'permission denied for function' with NO session -> friendly sign-in message, then redirect to login.html", async () => {
  const window = { location: { href: "" } };
  const supabase = { auth: { getSession: async () => ({ data: { session: null } }) } };
  const el = fakeEl();
  loadShowError(window, supabase)(el, ANON_RPC_ERROR);
  assert.equal(el.style.display, "block");
  assert.doesNotMatch(el.textContent, /permission denied/i, "the raw database error must never be shown");
  assert.match(el.textContent, /session has expired/i);
  await settle();
  assert.equal(window.location.href, "login.html");
});

test("showError(): an expired-JWT 401 from PostgREST (PGRST301 / 'JWT expired') with no session also redirects", async () => {
  const window = { location: { href: "" } };
  const supabase = { auth: { getSession: async () => ({ data: { session: null } }) } };
  const el = fakeEl();
  loadShowError(window, supabase)(el, { code: "PGRST301", message: "JWT expired" });
  await settle();
  assert.equal(window.location.href, "login.html");
});

test("showError(): the same error while still genuinely signed in is shown as-is and does NOT redirect", async () => {
  const window = { location: { href: "" } };
  const supabase = { auth: { getSession: async () => ({ data: { session: { user: { id: "u1" } } } }) } };
  const el = fakeEl();
  loadShowError(window, supabase)(el, ANON_RPC_ERROR);
  await settle();
  assert.equal(window.location.href, "");
  assert.equal(el.textContent, ANON_RPC_ERROR.message);
});

test("showError(): a plain string error is shown exactly as-is (no session lookup, no redirect)", async () => {
  const window = { location: { href: "" } };
  let looked = false;
  const supabase = { auth: { getSession: async () => { looked = true; return { data: { session: null } }; } } };
  const el = fakeEl();
  const showError = loadShowError(window, supabase);
  showError(el, "Those passwords don't match.");
  await settle();
  assert.equal(looked, false);
  assert.equal(window.location.href, "");
  assert.equal(el.textContent, "Those passwords don't match.");
  assert.equal(el.style.display, "block");
});

// PR1 (open bugs): raw Postgres error shapes used to reach the screen
// verbatim on every form except programme activities (which already
// had its own friendlyProgrammeActivityError()) and the Commercial
// module (commercialErrorMessage()). showError() — called by nearly
// every other form in the app — now applies the same baseline
// translation via the shared friendlyDbErrorMessage(), so e.g. a
// snag/plot/gate/finding form hitting a CHECK constraint shows a
// plain-English message too, not "violates check constraint ...".
test("showError(): a raw RLS/check-constraint/foreign-key error is translated, not shown verbatim", async () => {
  const window = { location: { href: "" } };
  const supabase = { auth: { getSession: async () => ({ data: { session: null } }) } };
  const showError = loadShowError(window, supabase);

  const rls = fakeEl();
  showError(rls, { message: "new row violates row-level security policy for table \"snag_items\"" });
  assert.equal(rls.textContent, "You don't have permission to do that.");

  const check = fakeEl();
  showError(check, { code: "23514", message: "new row for relation \"plots\" violates check constraint \"plots_progress_pct_check\"" });
  assert.equal(check.textContent, "That value isn't valid — please check what you've entered and try again.");

  const fk = fakeEl();
  showError(fk, { message: "insert or update on table \"snag_items\" violates foreign key constraint \"snag_items_plot_id_fkey\"" });
  assert.equal(fk.textContent, "That record couldn't be found — it may have been deleted or is no longer available.");

  const net = fakeEl();
  showError(net, { message: "Failed to fetch" });
  assert.equal(net.textContent, "Network error — please check your connection and try again.");
});

// Review fix on PR4 follow-up: the network check used to be a bare
// /network/i, which swallowed any ordinary error that happens to
// mention the word "network" (e.g. a column or feature actually named
// that) into the generic "check your connection" message, hiding the
// real problem. Narrowed to the specific phrases a real network
// failure actually produces.
test("friendlyDbErrorMessage(): an ordinary error that merely mentions the word 'network' shows its real message, not the generic network-error one", async () => {
  const window = { location: { href: "" } };
  const supabase = { auth: { getSession: async () => ({ data: { session: null } }) } };
  const showError = loadShowError(window, supabase);

  const el = fakeEl();
  showError(el, { message: "The network_zone column is required for this site." });
  assert.equal(el.textContent, "The network_zone column is required for this site.");

  const el2 = fakeEl();
  showError(el2, { message: "This project already has a network diagram attached." });
  assert.equal(el2.textContent, "This project already has a network diagram attached.");
});

test("friendlyDbErrorMessage(): real network failures (fetch failure, NetworkError, a dropped request, Chrome's net:: codes) are still caught", async () => {
  const window = { location: { href: "" } };
  const supabase = { auth: { getSession: async () => ({ data: { session: null } }) } };
  const showError = loadShowError(window, supabase);
  const expected = "Network error — please check your connection and try again.";

  for (const message of [
    "Failed to fetch",
    "NetworkError when attempting to fetch resource.",
    "network request failed",
    "Network error",
    "net::ERR_INTERNET_DISCONNECTED",
    "Load failed",
    "net::ERR_NETWORK_CHANGED",
    "The network connection was lost.",
  ]) {
    const el = fakeEl();
    showError(el, { message });
    assert.equal(el.textContent, expected, `expected "${message}" to be treated as a network error`);
  }
});

// Round 3 review fix: Safari/iOS reports a dropped fetch as "Load
// failed" (no "network" or "fetch" wording at all), and Chrome/Edge
// also report ERR_NETWORK_CHANGED (distinct from the already-caught
// ERR_INTERNET_* codes) and "The network connection was lost." —
// none of these matched the previous regex.
test("friendlyDbErrorMessage(): a plain unrelated error is never mistaken for a network failure", async () => {
  const window = { location: { href: "" } };
  const supabase = { auth: { getSession: async () => ({ data: { session: null } }) } };
  const showError = loadShowError(window, supabase);

  const el = fakeEl();
  showError(el, { message: "Invalid date format." });
  assert.equal(el.textContent, "Invalid date format.");
});

// Review fix on PR1: a foreign key error has two very different real
// causes with the same "violates foreign key constraint" phrase —
// inserting/updating a row that points at something that doesn't
// exist ("insert or update on table ...", tested above), and trying
// to DELETE something another row still points at ("update or delete
// on table ..."). The first is "that record is gone"; the second is
// "you can't delete this because something else needs it" — a very
// different instruction to the user, so each needs its own wording.
test("friendlyDbErrorMessage(): deleting a record something else still references gets its own 'still in use' wording, distinct from the orphan-reference case", async () => {
  const window = { location: { href: "" } };
  const supabase = { auth: { getSession: async () => ({ data: { session: null } }) } };
  const showError = loadShowError(window, supabase);

  const inUse = fakeEl();
  showError(inUse, { message: "update or delete on table \"plots\" violates foreign key constraint \"quality_gates_plot_id_fkey\" on table \"quality_gates\"" });
  assert.equal(inUse.textContent, "This is still in use elsewhere, so it can't be deleted.");
});

test("friendlyDbErrorMessage(): a duplicate-key violation gets its own plain-English wording", async () => {
  const window = { location: { href: "" } };
  const supabase = { auth: { getSession: async () => ({ data: { session: null } }) } };
  const showError = loadShowError(window, supabase);

  const dup = fakeEl();
  showError(dup, { message: "duplicate key value violates unique constraint \"snag_items_reference_key\"" });
  assert.equal(dup.textContent, "That already exists.");
});

test("showError(): the raw error is still logged to the console for diagnosis even though the screen shows a friendly message", () => {
  const window = { location: { href: "" } };
  const supabase = { auth: { getSession: async () => ({ data: { session: null } }) } };
  let logged = null;
  const showError = new Function("window", "supabase", "console", `${SHOW_ERROR_SRC}\nreturn showError;`)(window, supabase, { error: (e) => { logged = e; } });
  const err = { message: "violates check constraint \"x\"" };
  showError(fakeEl(), err);
  assert.equal(logged, err);
});

test("commercialErrorMessage(): 'permission denied for function' becomes a session-expired message, not raw SQL", () => {
  const fn = new Function("console", `${COMMERCIAL_MSG_SRC}\nreturn commercialErrorMessage;`)({ error() {} });
  assert.match(fn({ message: "permission denied for function can_view_commercial" }), /session has expired/i);
  assert.equal(fn({ message: "permission denied for table commercial_events" }), "You don't have permission to do that.");
});

test("commercialErrorMessage(): a check-constraint violation is translated the same way friendlyDbErrorMessage() translates it for every other form", () => {
  const fn = new Function("console", `${COMMERCIAL_MSG_SRC}\nreturn commercialErrorMessage;`)({ error() {} });
  assert.equal(fn({ message: "violates check constraint \"commercial_events_cost_impact_check\"" }), "That value isn't valid — please check what you've entered and try again.");
});

test("every protected page awaits requireAuth() before its own queries (so requireAuth()'s never-resolving no-session path really halts the page)", () => {
  const dir = new URL("../../tracker/", import.meta.url);
  const pages = fs.readdirSync(dir).filter((f) => f.endsWith(".html"));
  const PUBLIC_PAGES = new Set(["index.html", "login.html", "join.html", "reset-password.html", "invite-password.html", "commercial-approval.html", "plot-handover-share.html"]);
  for (const page of pages) {
    if (PUBLIC_PAGES.has(page)) continue;
    const html = fs.readFileSync(new URL(page, dir), "utf8");
    const script = (html.match(/<script type="module">([\s\S]*?)<\/script>/) || [])[1] || "";
    const body = script.split("\n").filter((l) => !/^\s*import\s/.test(l)).join("\n");
    const authAt = body.search(/await requireAuth\(\)/);
    assert.ok(authAt !== -1, `${page} must await requireAuth()`);
    const firstQuery = body.search(/supabase\s*\.\s*(rpc|from|storage)\b/);
    assert.ok(firstQuery === -1 || firstQuery > authAt, `${page} queries Supabase before requireAuth() has run`);
  }
});
