import { supabase } from "./supabase-client.js?v=ded2fa770e";

// ─── Pagination ─────────────────────────────────────────────────
// PostgREST (Supabase's own query layer) caps a single response at
// 1,000 rows by default — a query against a genuinely large site
// (Heol Crwys' own internal_milestones is already past that) silently
// comes back short rather than erroring, so this has to be paged
// explicitly rather than trusted to "just work" for one plain select().
// `buildQuery` must return a FRESH, not-yet-awaited query builder each
// time it's called (a postgrest builder is single-use once awaited) —
// ordered by a stable, tie-free column, since .range() pages by
// position under whatever ORDER BY is currently in effect.
export async function fetchAllRows(buildQuery, pageSize = 1000) {
  const rows = [];
  let offset = 0;
  for (;;) {
    const { data, error } = await buildQuery().range(offset, offset + pageSize - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
    offset += pageSize;
  }
  return rows;
}

// ─── Auth guard ─────────────────────────────────────────────────
// Call at the top of every protected page. Redirects to login if no
// session, and returns the signed-in user.
//
// v59 (anon can no longer EXECUTE the RLS helper functions): when there
// is no usable session, supabase-js silently sends every request with
// the public anon key instead, and since v59 any table read whose RLS
// policy calls is_project_member() & co. — and any helper RPC — fails
// with a raw "permission denied for function ..." rather than quietly
// returning nothing. So a signed-out visitor must never get as far as
// the page's own queries:
//   - No session at load (never signed in, OR getSession() found an
//     expired access token and the refresh failed — supabase-js then
//     returns session: null): redirect, and NEVER resolve, so the
//     calling page's script stops at `await requireAuth()` instead of
//     carrying on and firing its queries as anon while the browser is
//     still navigating away.
//   - Session ends while the page is open (refresh token revoked or
//     expired, signed out in another tab): supabase-js emits SIGNED_OUT
//     and from then on every request would go out as anon — bounce to
//     login instead of letting the next click show a raw error.
export async function requireAuth() {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    window.location.href = "login.html";
    return new Promise(() => {});
  }
  supabase.auth.onAuthStateChange((event) => {
    if (event === "SIGNED_OUT") window.location.href = "login.html";
  });
  startSitePhotoHydration();
  return session.user;
}

export async function signOut() {
  await supabase.auth.signOut();
  window.location.href = "login.html";
}

// ─── Small helpers ──────────────────────────────────────────────
export function getParam(name) {
  return new URLSearchParams(window.location.search).get(name);
}

// Where a ?next= (or any similar "go here afterwards") parameter may send
// the browser. Only a page of this app is allowed: a bare page name ending
// in .html, optionally followed by a ?query or #hash, e.g.
// "project.html?id=1". Anything else - a scheme (javascript:, data:,
// https:), a protocol-relative "//host", a backslash, a colon, leading or
// trailing whitespace or a control character, in the raw value or after
// any number of rounds of URL-decoding - falls back to `fallback`. Every
// page that navigates to a URL taken from the query string or hash must
// pass it through here first.
export function safeNextPage(raw, fallback = "dashboard.html") {
  if (typeof raw !== "string" || raw === "") return fallback;
  const bad = (v) => v !== v.trim() || /[\u0000-\u001f\u007f-\u009f]/.test(v) || v.includes(":") || v.includes("\\") || v.includes("//");
  let current = raw;
  for (let i = 0; i < 10; i++) {
    if (bad(current)) return fallback;
    let decoded;
    try { decoded = decodeURIComponent(current); } catch { return fallback; }
    if (decoded === current) break;
    if (i === 9) return fallback;
    current = decoded;
  }
  return /^[A-Za-z0-9_-]+\.html(?:[?#][^\s]*)?$/.test(raw) ? raw : fallback;
}

// Checks a password against Have I Been Pwned's "Pwned Passwords" list
// using its k-anonymity range API: only the first 5 hex characters of the
// password's SHA-1 are sent; the full hash and the password never leave
// the browser, and the matching suffix is looked for locally. The
// `Add-Padding` header makes the API pad each response with fake
// zero-count rows so the response size doesn't hint at the prefix; those
// rows are ignored here (count 0 is never a match).
// Returns { status: "breached", count } | { status: "ok" } |
// { status: "unchecked" }. "unchecked" (offline, blocked, timeout,
// non-200, no Web Crypto) is deliberately NOT an error: the caller
// decides, and the password pages fail open with a warning, because a
// third-party outage must not lock people out of setting a password.
// Client-side only: it does not stop someone calling the Auth API directly.
export async function checkPasswordBreached(password, { fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  try {
    const digest = await globalThis.crypto.subtle.digest("SHA-1", new TextEncoder().encode(password));
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
    const prefix = hex.slice(0, 5);
    const suffix = hex.slice(5);
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    let res;
    try {
      res = await fetchImpl(`https://api.pwnedpasswords.com/range/${prefix}`, {
        headers: { "Add-Padding": "true" },
        signal: controller ? controller.signal : undefined,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!res || !res.ok) return { status: "unchecked" };
    const body = await res.text();
    for (const line of body.split("\n")) {
      const [lineSuffix, rawCount] = line.trim().split(":");
      if (lineSuffix && lineSuffix.toUpperCase() === suffix) {
        const count = parseInt(rawCount, 10) || 0;
        if (count > 0) return { status: "breached", count };
      }
    }
    return { status: "ok" };
  } catch {
    return { status: "unchecked" };
  }
}

export function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Sorts plot_number values numerically ("Plot 2" before "Plot 10")
// rather than as plain text, which would otherwise put "Plot 10" before
// "Plot 2". Falls back to a locale-aware string compare for plot names
// with no digits in them, and numeric-vs-non-numeric names sort the
// numeric ones first.
export function comparePlotNumbers(a, b) {
  const numA = (a.match(/\d+/) || [])[0];
  const numB = (b.match(/\d+/) || [])[0];
  if (numA && numB) return Number(numA) - Number(numB) || a.localeCompare(b);
  if (numA) return -1;
  if (numB) return 1;
  return a.localeCompare(b);
}

export function formatDate(d) {
  if (!d) return "";
  const date = new Date(d + "T00:00:00");
  if (isNaN(date)) return d;
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

// Formats a Date as YYYY-MM-DD using its LOCAL calendar date. Prefer this
// over `date.toISOString().slice(0, 10)`, which converts through UTC first
// and silently shifts the date back a day for anyone in a UTC-ahead
// timezone (e.g. the UK during BST) — every date field in this app means
// a calendar date, never a UTC instant.
export function toLocalISODate(date) {
  const d = new Date(date);
  const offsetMs = d.getTimezoneOffset() * 60000;
  return new Date(d.getTime() - offsetMs).toISOString().slice(0, 10);
}

export function todayISO() {
  return toLocalISODate(new Date());
}

// First-of-month ISO date for a given Date (defaults to today) — the
// bucket key hs_audits.month and monthly_reports.month both use, so
// "does this calendar month have one yet" is one equality match
// instead of a date-range query.
export function monthStartISO(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-01`;
}

// Given a Date, return the Monday of that week as an ISO date string.
export function mondayOf(date) {
  const d = new Date(date);
  const day = d.getDay();
  const diff = (day === 0 ? -6 : 1) - day;
  d.setDate(d.getDate() + diff);
  return toLocalISODate(d);
}

// v59: a "permission denied for function ..." (or an expired-JWT 401)
// only ever reaches a page when the request went out WITHOUT a user
// session — every helper function is still executable by
// `authenticated`. That happens if the session died in a way that
// didn't raise SIGNED_OUT (e.g. a token refresh that failed on a
// network error). If there's genuinely no session any more, send the
// user to sign in rather than leaving a raw database error on screen.
const SESSION_LOST_ERROR_RE = /permission denied for function|JWT expired|PGRST301|PGRST303/i;

export function showError(el, err) {
  console.error(err);
  const msg = (err && err.message) ? err.message : String(err);
  const code = (err && err.code) ? String(err.code) : "";
  if (SESSION_LOST_ERROR_RE.test(`${msg} ${code}`)) {
    el.textContent = "Your session has expired. Please sign in again.";
    el.style.display = "block";
    supabase.auth.getSession().then(({ data: { session } }) => {
      if (session) {
        el.textContent = msg; // signed in after all: show the real error
      } else {
        window.location.href = "login.html";
      }
    }).catch(() => { el.textContent = msg; });
    return;
  }
  el.textContent = friendlyDbErrorMessage(err);
  el.style.display = "block";
}

// A feature with its own more specific per-constraint wording (e.g.
// programme activities' friendlyProgrammeActivityError below, which
// names the actual date rule a 23514 tripped) still translates its
// own error FIRST — this is only the baseline every other call to
// showError() above falls back to, so a raw Postgres shape never
// reaches the screen just because a form's own save handler doesn't
// have a bespoke translator. Covers the same raw shapes
// commercialErrorMessage() already handled for the Commercial module
// alone (RLS silently blocking access, a broken foreign key, ANY
// check constraint or invalid-input-syntax error — not just
// programme_activities' three date ones, since plenty of other
// tables have their own CHECK constraints too — and a dropped network
// request), generalised so every other form gets the same baseline.
export function friendlyDbErrorMessage(err) {
  const msg = (err && err.message) ? err.message : String(err);
  if (/row-level security|permission denied for (table|relation)/i.test(msg)) {
    return "You don't have permission to do that.";
  }
  if (/update or delete on table/i.test(msg) && /violates foreign key constraint/i.test(msg)) {
    return "This is still in use elsewhere, so it can't be deleted.";
  }
  if (/violates foreign key constraint/i.test(msg)) {
    return "That record couldn't be found — it may have been deleted or is no longer available.";
  }
  if (/duplicate key value violates unique constraint/i.test(msg)) {
    return "That already exists.";
  }
  if (/violates check constraint|invalid input syntax/i.test(msg)) {
    return "That value isn't valid — please check what you've entered and try again.";
  }
  if (/Failed to fetch|Load failed|NetworkError|ERR_INTERNET|ERR_NETWORK|network request failed|network error|network connection was lost/i.test(msg)) {
    return "Network error — please check your connection and try again.";
  }
  return msg;
}

export function clearError(el) {
  el.textContent = "";
  el.style.display = "none";
}

// ─── Row "More" menu ─────────────────────────────────────────────
// Keeps Delete out of a plain row of buttons sitting right next to
// Edit, where a misclick deletes instead of edits. Pages keep their
// own onclick="..."/data-* attributes on the buttons inside — this
// only toggles which menu is open. One open at a time; closes on an
// outside click, Escape, or opening another menu.
let rowMenuDocumentListenerBound = false;
export function closeAllRowMenus() {
  document.querySelectorAll(".row-menu.open").forEach((m) => {
    m.classList.remove("open");
    const list = m.querySelector(".row-menu-list");
    if (list) { list.style.top = ""; list.style.bottom = ""; list.style.left = ""; list.style.right = ""; }
  });
}
// Review fix: a plain CSS position (relative to the row-menu button)
// got clipped inside a table — .table-wrap's own overflow-x: auto
// clips the other axis too, hiding Delete. The menu is position:
// fixed in CSS now, so this computes its real on-screen coordinates
// from the button's own getBoundingClientRect(), opening upward near
// the bottom of the viewport and flipping to the left if there's not
// enough room on the right, so it's always fully visible regardless
// of where its row sits.
function positionRowMenuList(menu) {
  const btn = menu.querySelector(".row-menu-btn");
  const list = menu.querySelector(".row-menu-list");
  if (!btn || !list) return;
  const btnRect = btn.getBoundingClientRect();
  const listRect = list.getBoundingClientRect();
  const spaceBelow = window.innerHeight - btnRect.bottom;
  if (spaceBelow < listRect.height && btnRect.top > listRect.height) {
    list.style.bottom = `${window.innerHeight - btnRect.top + 4}px`;
    list.style.top = "";
  } else {
    list.style.top = `${btnRect.bottom + 4}px`;
    list.style.bottom = "";
  }
  let left;
  if (window.innerWidth - btnRect.right >= listRect.width) {
    left = btnRect.left; // room to open rightward from the button's own left edge
  } else if (btnRect.right >= listRect.width) {
    left = btnRect.right - listRect.width; // no room on the right — open leftward instead
  } else {
    left = Math.max(0, Math.min(btnRect.left, window.innerWidth - listRect.width)); // fits neither way — clamp on-screen
  }
  list.style.left = `${left}px`;
  list.style.right = "auto";
}
export function wireRowMenus(container) {
  container.querySelectorAll(".row-menu-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const menu = btn.closest(".row-menu");
      const wasOpen = menu.classList.contains("open");
      closeAllRowMenus();
      if (!wasOpen) {
        menu.classList.add("open");
        positionRowMenuList(menu);
      }
    });
  });
  if (!rowMenuDocumentListenerBound) {
    rowMenuDocumentListenerBound = true;
    document.addEventListener("click", closeAllRowMenus);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeAllRowMenus(); });
    // A fixed-position menu doesn't move with a scrolling ancestor
    // (e.g. .table-wrap's own horizontal/vertical scroll) the way an
    // absolutely-positioned one would have — closing on any scroll
    // (capture: true, since an inner element's own scroll event never
    // bubbles) avoids it visually detaching from its button.
    document.addEventListener("scroll", closeAllRowMenus, true);
    window.addEventListener("resize", closeAllRowMenus);
  }
}

// ─── Saved/Undo toast ────────────────────────────────────────────
// Feedback for the dropdowns that save the instant they change (snag
// assignee, quality gate status, inspection finding status, ...) —
// those used to save silently on success, with no visible sign the
// change actually went through. Pass a fixed, non-interpolated
// message (never raw user/DB text — this is set via innerHTML) and,
// where the previous value can be restored, an undoFn that re-saves it.
let activeSavedToastEl = null;
let activeSavedToastTimer = null;
export function showSavedToast(message, undoFn) {
  if (activeSavedToastEl) activeSavedToastEl.remove();
  if (activeSavedToastTimer) clearTimeout(activeSavedToastTimer);
  const el = document.createElement("div");
  el.className = "saved-toast";
  el.innerHTML = `<span>${message}</span>${undoFn ? `<button type="button">Undo</button>` : ""}`;
  document.body.appendChild(el);
  activeSavedToastEl = el;
  const dismiss = () => {
    el.remove();
    if (activeSavedToastEl === el) activeSavedToastEl = null;
  };
  if (undoFn) {
    el.querySelector("button").addEventListener("click", () => { dismiss(); undoFn(); });
  }
  activeSavedToastTimer = setTimeout(dismiss, 6000);
}

// ─── Colour scheme (Settings → Appearance) ──────────────────────
// A per-browser preference, stored in localStorage only — this app has
// no existing per-user preference table/column anywhere, and a theme
// pick is conventionally a local, per-device thing (it doesn't follow
// you to a different browser any more than, say, your OS's own dark-
// mode setting does). Applied via a data-theme attribute on <html>:
// no attribute (or "default") means the default scheme in
// tracker/css/app.css; any other value selects that scheme's
// :root[data-theme="..."] override block there.
//
// The actual anti-flash application on page LOAD happens in
// tracker/js/theme-init.js — a separate, deliberately non-module
// script loaded first in every page's <head>, which can't import these
// (a module's execution is deferred, which is exactly the flash that
// file exists to avoid). setTheme()/getTheme() here are for once the
// page is already interactive — right now, only the Settings picker
// itself, which needs to re-apply the scheme live as soon as someone
// clicks a different swatch. The localStorage key name ("theme") and
// the "no value or 'default' means the default scheme" rule are the
// one piece of contract shared between the two files.
export const THEME_OPTIONS = [
  { value: "default", label: "Site Office", swatch: "#e8a020" },
  { value: "dark", label: "Dark", swatch: "#1c1f27" },
  { value: "ocean", label: "Ocean", swatch: "#1a4fa0" },
  { value: "forest", label: "Forest", swatch: "#1e6b3c" },
];

export function getTheme() {
  try {
    return localStorage.getItem("theme") || "default";
  } catch {
    return "default";
  }
}

export function setTheme(value) {
  try {
    localStorage.setItem("theme", value);
  } catch {
    // Storage blocked — the scheme still applies for this page view via
    // the attribute set below, it just won't be remembered next visit.
  }
  if (value && value !== "default") {
    document.documentElement.setAttribute("data-theme", value);
  } else {
    document.documentElement.removeAttribute("data-theme");
  }
}

// ─── Photo upload helper ────────────────────────────────────────
// Mirrors the "site-photos" bucket's real limits (sql/schema.sql, v27) —
// this is a fast client-side check for a friendly error before spending
// time on an upload that the server would reject anyway; the actual
// enforcement lives in Supabase Storage's bucket config, not here.
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB
const ALLOWED_UPLOAD_MIME_TYPES = new Set([
  "image/jpeg", "image/png", "image/webp", "image/gif", "image/heic", "image/heif",
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "text/plain", "text/csv",
]);

// Uploads a File to the (private, since v58) "site-photos" bucket under
// the given path and returns its object PATH — never a URL. A stored
// path is turned into a short-lived signed URL at display time by
// hydrateSitePhotos()/getSitePhotoUrls() below; a stored signed URL
// would just expire, and the old public URL form no longer serves.
export async function uploadPhoto(file, path) {
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error(`"${file.name}" is ${(file.size / 1024 / 1024).toFixed(1)} MB — the limit is 50 MB.`);
  }
  // An empty file.type (some browsers omit it for less common extensions)
  // is let through client-side rather than guessed at — the bucket's own
  // MIME allow-list is the real, authoritative check either way.
  if (file.type && !ALLOWED_UPLOAD_MIME_TYPES.has(file.type)) {
    throw new Error(`"${file.name}" is a ${file.type} file, which isn't a supported type here.`);
  }
  const ext = file.name.split(".").pop();
  const key = `${path}/${crypto.randomUUID()}.${ext}`;
  const { error } = await supabase.storage.from("site-photos").upload(key, file, {
    cacheControl: "3600",
    upsert: false,
  });
  if (error) throw error;
  return key;
}

// Best-effort cleanup of a "site-photos" object — used when a newly
// uploaded replacement photo's DB write fails (orphan cleanup) or when
// an old photo's replacement row/update has safely committed (the old
// object is no longer referenced by anything). Never throws: the DB
// state is always the source of truth, a leftover storage object is
// harmless, and callers already decide what to do about the error.
export async function removeSitePhoto(path, client = supabase) {
  // sitePhotoPath() strips a legacy pre-v58 public URL down to its bare
  // storage key — without this, a row still carrying that old shape
  // would call .remove() with the whole URL as the "key" and silently
  // no-op, leaving the object behind forever.
  const key = sitePhotoPath(path);
  if (!key) return;
  try {
    await client.storage.from("site-photos").remove([key]);
  } catch {}
}

// ─── Private site-photos: references → signed URLs (v58) ──────────
// Since v58 the "site-photos" bucket is private (sql/schema.sql — the
// anon key could previously LIST and fetch every object). The database
// holds two shapes of reference, and both keep working with NO data
// migration:
//   - new rows: a bare object path, as returned by uploadPhoto() above
//     ("<project_id>/<area>/<uuid>.<ext>", "drawings/<project_id>/...",
//     or "org-logo/<uuid>.<ext>");
//   - rows written before v58: the full public URL
//     ".../storage/v1/object/public/site-photos/<path>", which no longer
//     serves anything but still carries the path.
// sitePhotoPath() normalises either to the path (mirrored server-side
// by site_photos_ref_to_path()), and getSitePhotoUrls() batch-signs
// paths with ONE createSignedUrls() call. Access is still decided by
// the storage.objects SELECT policy ("project members read
// site-photos"): signing a path you can't read fails, it never leaks.
//
// Pages don't need to know any of this: requireAuth() starts a single
// MutationObserver (startSitePhotoHydration) that rewrites any
// <img src>/<a href>/<source src> holding a site-photos reference to a
// signed URL as soon as it appears in the DOM. Code that fetches a photo
// itself (PDF logo embedding, document download) calls
// getSitePhotoUrl() explicitly.
export const SITE_PHOTOS_BUCKET = "site-photos";
// Long enough that a printable report left open for a while still
// prints with its photos (already-loaded images are not re-fetched).
export const SITE_PHOTO_URL_TTL_SECONDS = 3600;
const SITE_PHOTO_PUBLIC_MARKER = "/storage/v1/object/public/site-photos/";
const SITE_PHOTO_BARE_PATH_RE =
  /^(?:(?:drawings\/)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[^/?#]+(?:\/[^/?#]+)*|org-logo\/[^/?#]+)$/i;

// Returns the bare object path for a site-photos reference (a bare path
// or a legacy public URL), or null for anything else — data: URLs,
// already-signed URLs, other buckets, ordinary page links.
export function sitePhotoPath(ref) {
  if (typeof ref !== "string" || !ref) return null;
  const markerAt = ref.indexOf(SITE_PHOTO_PUBLIC_MARKER);
  if (markerAt !== -1) {
    const rest = ref.slice(markerAt + SITE_PHOTO_PUBLIC_MARKER.length).split(/[?#]/)[0];
    try {
      return decodeURIComponent(rest) || null;
    } catch {
      return rest || null;
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith("/")) return null;
  return SITE_PHOTO_BARE_PATH_RE.test(ref) ? ref : null;
}

const sitePhotoSignedCache = new Map(); // path -> { url, expiresAt }
const sitePhotoDenied = new Map(); // path -> retryAfter (ms epoch)
const SITE_PHOTO_DENIED_RETRY_MS = 60 * 1000;
const SITE_PHOTO_SIGN_BATCH = 100;

// Resolves many references at once. Returns a Map(ref -> signed URL);
// a reference that couldn't be signed (not a site-photos ref, no access,
// object missing) is simply absent from the Map.
export async function getSitePhotoUrls(refs, client = supabase) {
  const out = new Map();
  const now = Date.now();
  const toSign = new Set();
  for (const ref of refs || []) {
    const path = sitePhotoPath(ref);
    if (!path) continue;
    const cached = sitePhotoSignedCache.get(path);
    if (cached && cached.expiresAt - 60 * 1000 > now) continue;
    const deniedUntil = sitePhotoDenied.get(path);
    if (deniedUntil && deniedUntil > now) continue;
    toSign.add(path);
  }
  const paths = [...toSign];
  for (let i = 0; i < paths.length; i += SITE_PHOTO_SIGN_BATCH) {
    const chunk = paths.slice(i, i + SITE_PHOTO_SIGN_BATCH);
    const { data, error } = await client.storage.from(SITE_PHOTOS_BUCKET).createSignedUrls(chunk, SITE_PHOTO_URL_TTL_SECONDS);
    if (error) {
      for (const p of chunk) sitePhotoDenied.set(p, now + SITE_PHOTO_DENIED_RETRY_MS);
      continue;
    }
    const signed = new Set();
    for (const row of data || []) {
      if (row && row.signedUrl && !row.error) {
        sitePhotoSignedCache.set(row.path, { url: row.signedUrl, expiresAt: now + SITE_PHOTO_URL_TTL_SECONDS * 1000 });
        signed.add(row.path);
      }
    }
    for (const p of chunk) if (!signed.has(p)) sitePhotoDenied.set(p, now + SITE_PHOTO_DENIED_RETRY_MS);
  }
  for (const ref of refs || []) {
    const path = sitePhotoPath(ref);
    const cached = path && sitePhotoSignedCache.get(path);
    if (cached) out.set(ref, cached.url);
  }
  return out;
}

// Single-reference convenience. A value that isn't a site-photos
// reference at all (data: URL, external URL) is returned unchanged; a
// site-photos reference that can't be signed returns null.
export async function getSitePhotoUrl(ref, client = supabase) {
  if (!sitePhotoPath(ref)) return ref || null;
  const map = await getSitePhotoUrls([ref], client);
  return map.get(ref) || null;
}

const SITE_PHOTO_HYDRATE_SELECTOR = "img[src], source[src], a[href]";

// Rewrites every site-photos reference under `root` to a signed URL, in
// one batched signing call. The original reference is kept in
// data-site-photo-ref for debugging/tests.
export async function hydrateSitePhotos(root = document, client = supabase) {
  if (!root) return;
  const targets = [];
  const consider = (el) => {
    for (const attr of ["src", "href"]) {
      const value = el.getAttribute && el.getAttribute(attr);
      if (value && sitePhotoPath(value)) targets.push([el, attr, value]);
    }
  };
  if (root.matches && root.matches(SITE_PHOTO_HYDRATE_SELECTOR)) consider(root);
  if (root.querySelectorAll) root.querySelectorAll(SITE_PHOTO_HYDRATE_SELECTOR).forEach(consider);
  if (!targets.length) return;
  const urls = await getSitePhotoUrls(targets.map((t) => t[2]), client);
  for (const [el, attr, value] of targets) {
    const signed = urls.get(value);
    if (signed && el.getAttribute(attr) === value) {
      el.setAttribute("data-site-photo-ref", value);
      el.setAttribute(attr, signed);
    }
  }
}

// Batch A item 7: render-time signing that never puts a raw key in the
// DOM. hydrateSitePhotos() above rewrites a src AFTER it's been
// inserted, by which point the browser has already requested the raw
// key relative to the page (/tracker/<project>/reports/<uuid>.jpg ->
// 404), and if signing fails the raw key just stays there. Instead, a
// page renders <img data-site-photo-src="<stored ref>" alt=""> (no src
// at all) and/or <a data-site-photo-href="<stored ref>">, then calls
// this once: every reference under `root` is signed in one batch
// (getSitePhotoUrls), and each element gets its signed URL. A non-
// site-photos https:/data:image/blob: URL is used as it is. Anything
// that can't be resolved shows "Image unavailable" (link: left without
// an href), never the raw key. Same outcome as #104's drawings fix.
export const IMAGE_UNAVAILABLE_TEXT = "Image unavailable";
const DIRECT_IMAGE_URL_RE = /^(?:https:|data:image\/|blob:)/i;
export async function fillSitePhotoImages(root = document, client = supabase) {
  if (!root || !root.querySelectorAll) return;
  const imgs = [...root.querySelectorAll("img[data-site-photo-src]")];
  const links = [...root.querySelectorAll("a[data-site-photo-href]")];
  if (!imgs.length && !links.length) return;
  const refs = [
    ...imgs.map((el) => el.getAttribute("data-site-photo-src")),
    ...links.map((el) => el.getAttribute("data-site-photo-href")),
  ].filter((r) => sitePhotoPath(r));
  const signed = refs.length ? await getSitePhotoUrls(refs, client).catch(() => new Map()) : new Map();
  const resolve = (ref) => (sitePhotoPath(ref) ? signed.get(ref) || null : (ref && DIRECT_IMAGE_URL_RE.test(ref) ? ref : null));
  for (const img of imgs) {
    const ref = img.getAttribute("data-site-photo-src");
    if (ref === null) continue; // already filled by an overlapping call
    img.removeAttribute("data-site-photo-src");
    const src = resolve(ref);
    if (src) {
      img.setAttribute("data-site-photo-ref", ref);
      img.setAttribute("src", src);
    } else {
      const box = img.ownerDocument.createElement("div");
      box.className = "image-unavailable";
      box.textContent = IMAGE_UNAVAILABLE_TEXT;
      img.replaceWith(box);
    }
  }
  for (const a of links) {
    const ref = a.getAttribute("data-site-photo-href");
    if (ref === null) continue;
    a.removeAttribute("data-site-photo-href");
    const href = resolve(ref);
    if (href) {
      a.setAttribute("data-site-photo-ref", ref);
      a.setAttribute("href", href);
    } else {
      // Never fall back to the raw key in href (it 404s against the page's
      // own origin). A file link (data-unavailable-text) also says so in
      // its visible text, not only on hover.
      const text = a.getAttribute("data-unavailable-text");
      a.removeAttribute("href");
      a.classList.add("link-unavailable");
      a.setAttribute("title", text || IMAGE_UNAVAILABLE_TEXT);
      if (text) {
        const note = a.ownerDocument.createElement("span");
        note.className = "hint";
        note.textContent = ` (${text})`;
        a.appendChild(note);
      }
    }
  }
}

let sitePhotoObserverStarted = false;
let sitePhotoHydrateQueued = false;
export function startSitePhotoHydration(doc = typeof document !== "undefined" ? document : null, client = supabase) {
  if (sitePhotoObserverStarted || !doc || !doc.documentElement) return;
  const MO = doc.defaultView && doc.defaultView.MutationObserver;
  if (!MO) return;
  sitePhotoObserverStarted = true;
  const schedule = () => {
    if (sitePhotoHydrateQueued) return;
    sitePhotoHydrateQueued = true;
    Promise.resolve().then(() => {
      sitePhotoHydrateQueued = false;
      hydrateSitePhotos(doc, client).catch(() => {});
    });
  };
  new MO(schedule).observe(doc.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["src", "href"],
  });
  schedule();
}

// ─── Image compression and metadata stripping ───────────────────
// Every image that reaches storage is decoded and redrawn through a
// <canvas>, which can never carry EXIF/GPS forward (Canvas 2D has no way
// to write it). That only protects us if the redraw actually happens, so
// the rule here is fail CLOSED: an image the browser can't decode or
// re-encode is refused with IMAGE_STRIP_FAILED_MESSAGE, never uploaded
// as the original. Non-images (PDF, Office, SVG) pass through unchanged.
export const IMAGE_STRIP_FAILED_MESSAGE = "Couldn't remove location data from this photo — save it as JPEG and try again.";

export class ImageStripError extends Error {
  constructor() {
    super(IMAGE_STRIP_FAILED_MESSAGE);
    this.name = "ImageStripError";
  }
}

const IMAGE_EXTENSION_MIME = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif",
  heic: "image/heic", heif: "image/heif", avif: "image/avif", tif: "image/tiff", tiff: "image/tiff",
};
// What a canvas can actually write, and the file extension for each.
const WRITABLE_IMAGE_EXTENSION = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
// Output format for stripImageMetadata(): keep JPEG/PNG/WebP as they are,
// PNG for formats with transparency or animation (GIF, AVIF), JPEG for
// camera formats (HEIC/HEIF/TIFF). Anything else falls back to JPEG.
const STRIP_OUTPUT_MIME = {
  "image/jpeg": "image/jpeg", "image/png": "image/png", "image/webp": "image/webp",
  "image/gif": "image/png", "image/avif": "image/png",
};
// Files stripImageMetadata() has already produced, so a second call on the
// same File (e.g. createDocument() strips up front, then uploadControlledDocument()
// strips again) doesn't re-encode the image a second time.
const ALREADY_STRIPPED_FILES = new WeakSet();

// Names the image format from a file's first bytes, or null. Used when the
// browser gives a file no type (some do for .heic, e.g. Windows without
// the HEIF extension).
async function sniffImageMime(file) {
  let b;
  try { b = new Uint8Array(await file.slice(0, 32).arrayBuffer()); } catch { return null; }
  const ascii = (from, to) => String.fromCharCode(...b.slice(from, to));
  if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return "image/jpeg";
  if (b[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png";
  if (ascii(0, 3) === "GIF") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(0, 4) === "II*\0" || ascii(0, 4) === "MM\0*") return "image/tiff";
  if (ascii(4, 8) === "ftyp") {
    const brand = ascii(8, 12);
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (/^(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|msf1)$/.test(brand)) return "image/heic";
  }
  return null;
}

// { isImage, mime } — an image is anything typed image/* (except SVG), or
// a file with no usable type whose bytes or extension say it is one.
async function classifyImageFile(file) {
  const type = (file.type || "").toLowerCase();
  const name = file.name || "";
  if (type === "image/svg+xml") return { isImage: false };
  if (type.startsWith("image/")) return { isImage: true, mime: type };
  if (type === "" || type === "application/octet-stream") {
    if (!type && /\.svg$/i.test(name)) return { isImage: false };
    const sniffed = await sniffImageMime(file);
    if (sniffed) return { isImage: true, mime: sniffed };
    const ext = /\.([^.]+)$/.exec(name);
    const byExt = ext && IMAGE_EXTENSION_MIME[ext[1].toLowerCase()];
    if (byExt) return { isImage: true, mime: byExt };
  }
  return { isImage: false };
}

// Shared resize + re-encode step used by compressImage/compressDrawing/
// stripImageMetadata. The stored file's type and extension always match
// the format the canvas actually wrote (a browser that can't encode the
// requested mimeType silently writes PNG instead).
async function resizeAndEncode(file, { maxDimension, quality, mimeType }) {
  const kind = await classifyImageFile(file);
  if (!kind.isImage) return file;

  let bitmap = null;
  try { bitmap = await createImageBitmap(file); } catch { bitmap = null; }
  if (!bitmap) throw new ImageStripError();

  let { width, height } = bitmap;
  if (width > maxDimension || height > maxDimension) {
    const scale = maxDimension / Math.max(width, height);
    width = Math.round(width * scale);
    height = Math.round(height * scale);
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) { bitmap.close?.(); throw new ImageStripError(); }
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, mimeType, quality)).catch(() => null);
  const writtenType = blob && (blob.type || "").toLowerCase();
  if (!blob || !blob.size || !WRITABLE_IMAGE_EXTENSION[writtenType]) throw new ImageStripError();

  const newName = (file.name || "image").replace(/\.[^.]+$/, "") + "." + WRITABLE_IMAGE_EXTENSION[writtenType];
  return new File([blob], newName, { type: writtenType, lastModified: Date.now() });
}

// Resizes an image file to fit within maxDimension (longest side) and
// re-encodes it as JPEG at the given quality, to keep storage usage down.
export async function compressImage(file, { maxDimension = 1920, quality = 0.78 } = {}) {
  return resizeAndEncode(file, { maxDimension, quality, mimeType: "image/jpeg" });
}

// Resizes a drawing/blueprint image to fit within maxDimension and
// re-encodes it as WebP — smaller than JPEG at equivalent quality, and
// still sharp enough for line work/text. PDFs can't be rasterised with
// the Canvas API (no native browser support), so PDF drawings upload
// unchanged; everything else (PNG, JPEG, WebP, ...) gets converted.
// (A browser that can't write WebP, e.g. Safari, stores PNG instead and
// the file is named and typed as PNG.)
export async function compressDrawing(file, { maxDimension = 2560, quality = 0.75 } = {}) {
  return resizeAndEncode(file, { maxDimension, quality, mimeType: "image/webp" });
}

// Strips EXIF/GPS metadata from an image file WITHOUT resizing — for
// paths that deliberately don't want compressImage's downsizing (a logo
// needing PNG transparency, a controlled document needing to stay
// visually faithful) but still must never let a phone photo's location
// data reach storage. Same canvas round-trip as compressImage/
// compressDrawing, so the same fail-closed rule applies: an image that
// can't be decoded throws ImageStripError. Non-image files (PDFs,
// Office documents, SVG) pass through completely unchanged, including
// files with no type whose bytes/extension don't say "image".
export async function stripImageMetadata(file) {
  if (ALREADY_STRIPPED_FILES.has(file)) return file;
  const kind = await classifyImageFile(file);
  if (!kind.isImage) return file;
  const out = await resizeAndEncode(file, { maxDimension: Infinity, quality: 0.95, mimeType: STRIP_OUTPUT_MIME[kind.mime] || "image/jpeg" });
  ALREADY_STRIPPED_FILES.add(out);
  return out;
}

// Compresses (if it's an image) then uploads to the "site-photos" bucket.
// Used for weekly report / snag / handover photos, where storage volume
// adds up. The logo upload deliberately skips this — see settings.html.
export async function uploadImage(file, path) {
  const compressed = await compressImage(file);
  return uploadPhoto(compressed, path);
}

// Compresses (if it's an image) then uploads to the "drawings/" folder of
// the "site-photos" bucket. Used for site layouts and plot floor plans.
export async function uploadDrawing(file, path) {
  const compressed = await compressDrawing(file);
  return uploadPhoto(compressed, `drawings/${path}`);
}

// ─── Save to Device (Priority 18) ────────────────────────────────
// Lets the user keep the ORIGINAL captured photo on their own device
// (their normal Photos/Gallery) alongside the compressed copy that
// uploadImage() already sends to Supabase Storage above. These are two
// independent outputs from the same original File — a page gets this
// for free simply by holding onto the `file` it already has before
// passing it into uploadImage(); nothing above this section changes.
//
// No web API lets a page write into the OS Photos/Gallery silently —
// every browser requires an explicit user action. The best available
// mechanism is the Web Share API (file sharing, "Level 2"), which
// hands the file to the native OS share sheet where the user picks
// "Save Image"/"Save to Photos" themselves; where that isn't
// supported, a plain user-triggered browser download is the fallback.
// Both are always the direct result of the user's own tap — never
// automatic, never silent.

// True only when this browser can genuinely share THIS file — checks
// both navigator.share and navigator.canShare explicitly rather than
// assuming either exists (canShare() can exist in browsers that still
// don't support sharing files specifically).
export function canShareFile(file) {
  return typeof navigator !== "undefined"
    && typeof navigator.share === "function"
    && typeof navigator.canShare === "function"
    && navigator.canShare({ files: [file] });
}

// A generic, non-identifying filename for the device copy — never a
// project id, database id, or anything else that could name a client
// or site. The original File's own name is deliberately NOT reused:
// these file inputs also allow picking an existing photo from the
// library, not only a fresh camera capture, so the original name isn't
// guaranteed to be free of anything a user has typed into it (a client
// name, a plot reference) — a fixed generic name removes that
// possibility entirely, at no real cost.
export function deviceSavePhotoFilename(file) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const ext = file?.type === "image/png" ? "png" : "jpg";
  return `site-photo-${stamp}.${ext}`;
}

// Human-readable status text for the result of saveFileToDevice() —
// kept in one place so the wording is identical everywhere this
// feature appears. Deliberately never claims a save happened unless it
// genuinely did: a cancelled share and a real failure both read as a
// neutral "try again", and a plain download (no completion signal
// exists for it) is described as a download, never as a gallery save.
export function deviceSaveStatusLabel(status) {
  switch (status) {
    case "saving": return "Saving…";
    case "saved": return "Saved to Device ✓";
    case "downloaded": return "Download started";
    case "cancelled": return "Not saved to device — you can try again.";
    case "failed": return "Not saved to device — you can try again.";
    default: return "";
  }
}

// Attempts to get `file` onto the user's own device, using whichever
// mechanism this browser actually supports. `filename` should come
// from deviceSavePhotoFilename() (or be equally generic). The file is
// wrapped in a new File with that name — the exact same bytes, not
// re-encoded or re-compressed — so the shared/downloaded copy is still
// the untouched original.
//
// Returns one of:
//   { method: "share",    status: "saved" }        - share completed
//   { method: "share",    status: "cancelled" }     - user dismissed the share sheet
//   { method: "share",    status: "failed", error } - a real share error
//   { method: "download", status: "downloaded" }    - a browser download was
//                                                      triggered (there is no
//                                                      completion signal for
//                                                      this — callers must not
//                                                      describe it as a
//                                                      confirmed gallery save)
//   { method: "download", status: "failed", error }
export async function saveFileToDevice(file, filename) {
  const named = new File([file], filename, { type: file.type, lastModified: file.lastModified });
  if (canShareFile(named)) {
    try {
      await navigator.share({ files: [named] });
      return { method: "share", status: "saved" };
    } catch (err) {
      if (err && err.name === "AbortError") return { method: "share", status: "cancelled" };
      return { method: "share", status: "failed", error: err };
    }
  }
  try {
    const url = URL.createObjectURL(named);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    return { method: "download", status: "downloaded" };
  } catch (err) {
    return { method: "download", status: "failed", error: err };
  }
}

// ─── Shared header ──────────────────────────────────────────────
// Renders the top nav bar into #site-header. `crumbs` is an array of
// {label, href} — href omitted on the last (current page) crumb.
export function renderHeader(crumbs = []) {
  const el = document.getElementById("site-header");
  if (!el) return;
  const crumbHtml = crumbs
    .map((c, i) =>
      c.href && i < crumbs.length - 1
        ? `<a href="${c.href}">${escapeHtml(c.label)}</a>`
        : `<span>${escapeHtml(c.label)}</span>`
    )
    .join('<span class="crumb-sep">/</span>');

  el.innerHTML = `
    <div class="header-inner">
      <a href="dashboard.html" class="brand">THE SITE <span>OFFICE</span></a>
      <nav class="crumbs">${crumbHtml}</nav>
      <a href="help.html" id="helpLink" class="btn btn-ghost btn-sm">Help</a>
      <a href="settings.html" class="btn btn-ghost btn-sm">Settings</a>
      <button id="signOutBtn" class="btn btn-ghost btn-sm">Sign out</button>
    </div>
  `;
  document.getElementById("signOutBtn").addEventListener("click", signOut);
}

// ─── RAG / progress helpers ──────────────────────────────────────
export const RAG_LABEL = { red: "Red", amber: "Amber", green: "Green" };

export function formatGBP(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (Number.isNaN(n)) return null;
  return n.toLocaleString("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 });
}

// Renders the dual baseline-vs-actual progress bar + slippage line used on
// dashboard site cards and the site detail page.
//
// PR2 (make the figures agree): this slip is purely
// actual_progress_pct minus baseline_progress_pct — two numbers with
// no connection to the Programme module at all (a site can show
// "ahead"/"behind" here with no programme ever created — baseline is
// just a hand-typed figure on Site Details). It used to say "Ahead of
// /Behind/On Programme", the exact same wording the Weekly Report's
// own hand-picked programme-status field uses for a genuinely
// different, human judgement call — "Baseline" names what this one
// actually compares against, so the two can't read as the same thing.
export function renderProgressBlock(baselinePct, actualPct, ragStatus) {
  const baseline = Number(baselinePct) || 0;
  const actual = Number(actualPct) || 0;
  const slip = actual - baseline;
  let slipHtml;
  if (slip > 0) slipHtml = `<span class="slip-green">+${slip.toFixed(0)}% Ahead of Baseline</span>`;
  else if (slip < 0) slipHtml = `<span class="slip-red">${slip.toFixed(0)}% Behind Baseline</span>`;
  else slipHtml = `<span class="slip-grey">On Baseline</span>`;

  return `
    <div class="progress-block">
      <div class="progress-track">
        <div class="progress-fill-baseline" style="width:${baseline}%;"></div>
        <div class="progress-fill-actual rag-${ragStatus}" style="width:${actual}%;"></div>
      </div>
      <div class="progress-legend">
        <span title="Typed by hand on Site Details — never calculated from the Programme module or anywhere else.">Baseline ${baseline.toFixed(0)}%</span> · <span>Actual ${actual.toFixed(0)}%</span>
        ${slipHtml}
      </div>
    </div>
  `;
}

// PR2 (make the figures agree): the Weekly Report's own hand-picked
// "Programme status" field (programmeStatus on the form, the Clerk of
// Works' own weekly judgement call, not computed from anything) had
// three different labels for the same three values depending on which
// page showed them — weekly-reports.html's own list injected the raw
// stored value ("on-track") straight into the badge text, which its
// shared .badge{text-transform:uppercase} CSS rule then rendered as
// "ON-TRACK" (the hyphen survives uppercasing) right next to
// weekly-report-view.html's own differently-worded "On track" for the
// very same report. One shared label/badge pair now, used by every
// page that shows this field, each wording sharing the same "X of
// Programme" shape (no stray hyphen) — deliberately still a distinct
// vocabulary from renderProgressBlock()'s own Baseline wording above,
// since this one really is about the Programme, a weekly human
// judgement rather than a baseline-vs-actual number.
export const WEEKLY_REPORT_PROGRAMME_STATUS_LABEL = { ahead: "Ahead of Programme", "on-track": "On Programme", behind: "Behind Programme" };
export const WEEKLY_REPORT_PROGRAMME_STATUS_BADGE = { ahead: "badge-blue", "on-track": "badge-green", behind: "badge-red" };

// Review fix: once a report is actually issued (sent out to
// stakeholders), its wording must stop moving — someone may have a
// printed/emailed copy that said "On track", and the report re-opened
// later on screen must say the same thing, not retroactively relabel
// itself to the new "On Programme" wording. The badge COLOUR is
// unchanged either way (it always matched between the two wordings);
// only the ISSUED-report label text is frozen to what the app used to
// show before this unification. New/live (not-yet-issued) reports
// always get the new, unified wording above.
export const WEEKLY_REPORT_PROGRAMME_STATUS_LABEL_ISSUED = { ahead: "Ahead of programme", "on-track": "On track", behind: "Behind programme" };
export function weeklyReportProgrammeStatusLabel(programmeStatus, reportStatus) {
  const map = reportStatus === "issued" ? WEEKLY_REPORT_PROGRAMME_STATUS_LABEL_ISSUED : WEEKLY_REPORT_PROGRAMME_STATUS_LABEL;
  return map[programmeStatus] || programmeStatus;
}

// ─── Organisation ───────────────────────────────────────────────
// Returns the id of an organisation the signed-in user is an ADMIN of
// (their earliest), or null if they don't administer one — see the v60
// ensure_organisation() in sql/schema.sql. Used to decide where a NEW
// project goes: null means "set up your own company first"
// (onboarding.html?reason=create_project). Never creates anything.
// (Against a database without v60 the old function still returns the
// earliest membership / lazily creates one, so callers just get an id.)
export async function ensureOrganisation() {
  const { data, error } = await supabase.rpc("ensure_organisation");
  if (error) throw error;
  return data || null;
}

// The caller's "primary" organisation for display (Settings): their
// earliest membership of ANY role, or null. RLS on organisation_members
// limits this to the caller's own rows.
export async function getPrimaryOrganisation() {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  const { data, error } = await supabase.from("organisation_members").select("org_id")
    .eq("user_id", user.id).order("created_at", { ascending: true }).limit(1);
  if (error) throw error;
  return data?.[0]?.org_id || null;
}

// Returns the company logo URL for the given organisation (from
// org_settings) or null if none is set.
export async function getOrgLogoUrl(orgId) {
  if (!orgId) return null;
  const { data } = await supabase.from("org_settings").select("logo_url").eq("org_id", orgId).maybeSingle();
  return data?.logo_url || null;
}

// ─── Organisation onboarding & membership requests (Phase 0) ──────
// Onboarding/defaults/analytics classification only — never read by any
// RLS policy or permission check (see sql/schema.sql, v42).
export const ORGANISATION_TYPES = [
  { value: "main_contractor", label: "Main Contractor" },
  { value: "subcontractor", label: "Subcontractor" },
  { value: "developer_client", label: "Developer / Client" },
  { value: "consultant", label: "Consultant" },
  { value: "supplier", label: "Supplier" },
  { value: "other", label: "Other" },
];

// The independent-use signup path ("Create my own organisation"). Unlike
// ensureOrganisation() (unchanged — still resolves/lazily creates THE
// org for the existing project-creation flow), this ALWAYS creates a
// brand-new organisation the caller becomes admin of immediately, no
// approval needed. A user may belong to more than one organisation, so
// "they already have one" is never a reason to refuse this.
export async function createOrganisation(name, type = "other") {
  const { data, error } = await supabase.rpc("create_organisation", { p_name: name, p_type: type });
  if (error) throw error;
  return data;
}

// Finds organisations to request membership of. Returns only
// id/name/type — see search_organisations() in sql/schema.sql for why
// that's the real (server-side) boundary, not just this function's shape.
export async function searchOrganisations(q) {
  const { data, error } = await supabase.rpc("search_organisations", { q });
  if (error) throw error;
  return data || [];
}

// The "Join an existing organisation" signup path. Creates (or, if one is
// already pending, returns the existing) pending request — never grants
// access by itself. Resolved only once an admin of that organisation
// calls approveOrganisationMembership() below.
export async function requestOrganisationMembership(organisationId) {
  const { data, error } = await supabase.rpc("request_organisation_membership", { p_organisation_id: organisationId });
  if (error) throw error;
  return data;
}

// The signed-in user's own membership requests (any status), each with
// the requested organisation's name attached — used to show "pending"/
// "rejected" state back to the requester themselves.
export async function getMyOrganisationRequests() {
  const { data, error } = await supabase.rpc("get_my_organisation_requests");
  if (error) throw error;
  return data || [];
}

// Member list with emails, for an organisation's Settings page — same
// reasoning as get_project_members(): clients can't query auth.users
// directly, so this does the join server-side, scoped to members of that
// one organisation only.
export async function getOrganisationMembers(orgId) {
  const { data, error } = await supabase.rpc("get_organisation_members", { p_org_id: orgId });
  if (error) throw error;
  return data || [];
}

// Admin-only pending-requests inbox for an organisation's Settings page.
// Returns nothing for a caller who isn't that organisation's admin —
// enforced inside get_organisation_membership_requests() itself, not by
// this wrapper.
export async function getOrganisationMembershipRequests(orgId, status = "pending") {
  const { data, error } = await supabase.rpc("get_organisation_membership_requests", { p_org_id: orgId, p_status: status });
  if (error) throw error;
  return data || [];
}

export async function approveOrganisationMembership(requestId) {
  const { error } = await supabase.rpc("approve_organisation_membership", { p_request_id: requestId });
  if (error) throw error;
}

export async function rejectOrganisationMembership(requestId, reason = null) {
  const { error } = await supabase.rpc("reject_organisation_membership", { p_request_id: requestId, p_rejection_reason: reason });
  if (error) throw error;
}

// ─── v106: invite your own staff to your organisation by email ────
// Admin-initiated, the OTHER direction from requestOrganisationMembership()
// above (staff asks, admin approves) — here the admin invites directly,
// no request half of the round trip. Same create/resend/cancel/get/accept
// shape as the project-party-invite functions just below createPartyInvite().
export async function createStaffInvite(orgId, email) {
  const rows = await rpcOrThrow("create_staff_invite", { p_org_id: orgId, p_email: email });
  return Array.isArray(rows) ? rows[0] : rows;
}
export async function resendStaffInvite(inviteId) {
  const rows = await rpcOrThrow("resend_staff_invite", { p_invite_id: inviteId });
  return Array.isArray(rows) ? rows[0] : rows;
}
export const cancelStaffInvite = (inviteId) => rpcOrThrow("cancel_staff_invite", { p_invite_id: inviteId });
export async function getStaffInvite(token) {
  const rows = await rpcOrThrow("get_staff_invite", { p_token: token });
  return (Array.isArray(rows) ? rows[0] : rows) || null;
}
export const acceptStaffInvite = (token) => rpcOrThrow("accept_staff_invite", { p_token: token });
// Fires the real Supabase account-invite email for a staff-invite
// recipient who may not have an account yet (see
// supabase/functions/invite-org-staff/ for the why and the
// authorization it re-checks server-side). Deliberately non-fatal by
// design from the caller's side, same convention as
// sendPartyInviteAccountEmail() above.
export async function sendStaffInviteAccountEmail(inviteId, token) {
  const { data, error } = await supabase.functions.invoke("invite-org-staff", { body: { invite_id: inviteId, token } });
  if (error) throw error;
  return data;
}
export async function getPendingStaffInvites(orgId) {
  const { data, error } = await supabase.from("organisation_staff_invites")
    .select("id, invited_email, status, expires_at, sent_count")
    .eq("org_id", orgId).eq("status", "pending").order("created_at", { ascending: true });
  if (error) throw error;
  return data || [];
}
export function staffInviteLink(token) {
  return new URL(`staff-invite.html#t=${token}`, window.location.href).href;
}

// ─── Companies on a project (v61, organisation tiers stage 2) ─────
// See the v61 section of sql/schema.sql. Every check is server-side;
// these only wrap the RPCs so pages share one call shape.
export const PARTY_ROLES = [
  { value: "main_contractor", label: "Main Contractor" },
  { value: "subcontractor", label: "Subcontractor" },
  { value: "clerk_of_works", label: "Clerk of Works" },
  { value: "client", label: "Client" },
  { value: "consultant", label: "Consultant" },
];
export const PARTY_ROLE_LABEL = Object.fromEntries(PARTY_ROLES.map((r) => [r.value, r.label]));

export function partyRoleText(role, trade) {
  const label = PARTY_ROLE_LABEL[role] || role;
  return trade ? `${label} (${trade})` : label;
}

// Link-only invites: the raw token goes in the URL fragment (never sent
// to a server in a request line or Referer).
export function partyInviteLink(token) {
  return new URL(`invite.html#t=${token}`, window.location.href).href;
}

// True when the database has no v61 yet (RPC missing) — pages hide the
// company features instead of showing an error.
export function isMissingRpcError(err) {
  return !!err && (err.code === "PGRST202" || err.code === "42883" || /Could not find the function|does not exist/i.test(err.message || ""));
}

async function rpcOrThrow(name, args) {
  const { data, error } = await supabase.rpc(name, args);
  if (error) throw error;
  return data;
}

export const getProjectParties = (projectId) => rpcOrThrow("get_project_parties", { p_project_id: projectId }).then((d) => d || []);
export async function createPartyInvite(projectId, email, role, trade = null, parentPartyId = null) {
  const rows = await rpcOrThrow("create_party_invite", { p_project_id: projectId, p_email: email, p_party_role: role, p_trade: trade, p_parent_party_id: parentPartyId });
  return Array.isArray(rows) ? rows[0] : rows;
}
export async function resendPartyInvite(inviteId) {
  const rows = await rpcOrThrow("resend_party_invite", { p_invite_id: inviteId });
  return Array.isArray(rows) ? rows[0] : rows;
}
export const cancelPartyInvite = (inviteId) => rpcOrThrow("cancel_party_invite", { p_invite_id: inviteId });
export async function getPartyInvite(token) {
  const rows = await rpcOrThrow("get_party_invite", { p_token: token });
  return (Array.isArray(rows) ? rows[0] : rows) || null;
}
export const acceptPartyInvite = (token, orgId) => rpcOrThrow("accept_party_invite", { p_token: token, p_org_id: orgId });
// v84: fires the real Supabase account-invite email for a party-invite
// recipient who may not have an account yet (see
// supabase/functions/invite-party-user/ for the why and the
// authorization it re-checks server-side). Deliberately non-fatal by
// design from the caller's side — the manually-shared invite link
// (createPartyInvite/resendPartyInvite's own `token`) still works
// regardless of whether this email could be sent, so a thrown error
// here is something the caller catches and shows as a soft hint, never
// a page-breaking failure.
export async function sendPartyInviteAccountEmail(inviteId, token) {
  const { data, error } = await supabase.functions.invoke("invite-party-user", { body: { invite_id: inviteId, token } });
  if (error) throw error;
  return data;
}
export const addPartyMember = (partyId, userId) => rpcOrThrow("add_party_member", { p_party_id: partyId, p_user_id: userId });
export const removePartyMember = (partyId, userId) => rpcOrThrow("remove_party_member", { p_party_id: partyId, p_user_id: userId });
export const setPartyRole = (partyId, role, trade = null) => rpcOrThrow("set_party_role", { p_party_id: partyId, p_party_role: role, p_trade: trade });
export const removeParty = (partyId) => rpcOrThrow("remove_party", { p_party_id: partyId });
export const addOrgMemberToProject = (projectId, userId, role = "collaborator") => rpcOrThrow("add_org_member_to_project", { p_project_id: projectId, p_user_id: userId, p_role: role });
export const setProjectMemberRole = (projectId, userId, role) => rpcOrThrow("set_project_member_role", { p_project_id: projectId, p_user_id: userId, p_role: role });

// ─── v91: platform admin / invite a new customer ───────────────────
// Server-derived, never a hardcoded email or JS-only check — is_platform_admin()
// is SECURITY DEFINER against the real platform_admins table (see
// sql/schema.sql's own comment). invite-customer.html uses this both
// to decide whether to render at all and dashboard.html uses it to
// decide whether to show the nav link — either page rendering the
// link/form is cosmetic only, since every real action still re-checks
// this same function server-side (the edge function via the caller's
// JWT, the interest_signups read via RLS).
export const isPlatformAdmin = () => rpcOrThrow("is_platform_admin");

// v83's interest_signups, now readable by a platform admin via the
// one SELECT policy v91 added — same supabase.from() shape as every
// other read in this app, not a bespoke RPC.
export async function getRecentInterestSignups(limit = 50) {
  const { data, error } = await supabase.from("interest_signups").select("*").order("created_at", { ascending: false }).limit(limit);
  if (error) throw error;
  return data || [];
}

// Fires the real Supabase account-invite email for a brand-new
// customer (see supabase/functions/invite-customer/ for the why and
// the authorization it re-checks server-side). company is optional
// and purely informational (carried as the invited user's metadata;
// nothing in this app reads it back).
export async function inviteCustomer(email, company = null) {
  const { data, error } = await supabase.functions.invoke("invite-customer", { body: { email, company } });
  if (error) throw error;
  return data;
}
// Companies the caller belongs to (any role) — the ones they can accept
// a company invite for. RLS limits rows to the caller's own.
export async function getMyOrganisations() {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return [];
  const { data, error } = await supabase.from("organisation_members").select("org_id, organisations(id, name)").eq("user_id", user.id);
  if (error) throw error;
  return (data || []).map((r) => r.organisations).filter(Boolean);
}
export async function getPendingPartyInvites(projectId) {
  const { data, error } = await supabase.from("project_party_invites")
    .select("id, invited_email, party_role, trade, status, expires_at, parent_party_id, sent_count")
    .eq("project_id", projectId).eq("status", "pending").order("created_at", { ascending: true });
  if (error) throw error;
  return data || [];
}

// ─── Actions Engine ─────────────────────────────────────────────
// Server-side triggers (sql/schema.sql, v29 — actions_before_write())
// are the real authority for org_id derivation, status-transition
// validity, assignee legitimacy, and created_by/completed_at. These
// helpers exist only so every page uses the same Supabase query shape
// instead of duplicating it — they never substitute for that
// server-side enforcement, and a direct API call bypassing this file
// entirely is still fully covered by the database itself.
export const ACTION_STATUSES = ["open", "in_progress", "blocked", "completed", "cancelled"];
export const ACTION_STATUS_LABEL = { open: "Open", in_progress: "In Progress", blocked: "Blocked", completed: "Completed", cancelled: "Cancelled" };
export const ACTION_STATUS_BADGE = { open: "badge-grey", in_progress: "badge-blue", blocked: "badge-red", completed: "badge-green", cancelled: "badge-grey" };

export const ACTION_PRIORITIES = ["low", "medium", "high", "critical"];
export const ACTION_PRIORITY_LABEL = { low: "Low", medium: "Medium", high: "High", critical: "Critical" };
export const ACTION_PRIORITY_BADGE = { low: "badge-grey", medium: "badge-blue", high: "badge-amber", critical: "badge-red" };

// Mirrors valid_action_status_transition() in sql/schema.sql exactly —
// duplicated here only for immediate UI feedback (e.g. only offering
// valid next statuses in a dropdown). The database is still the real
// authority and independently rejects anything this misses.
const ACTION_STATUS_TRANSITIONS = {
  open: ["in_progress", "completed", "cancelled"],
  in_progress: ["blocked", "completed", "cancelled"],
  blocked: ["in_progress", "cancelled"],
  completed: ["open"],
  cancelled: [],
};
export function validActionStatusTransitions(fromStatus) {
  return ACTION_STATUS_TRANSITIONS[fromStatus] || [];
}

// Due-date state for display. "overdue"/"due_today"/"upcoming" only
// apply while an action is still active work — completed/cancelled are
// their own terminal states regardless of due_date.
export function actionDueState(action, todayStr = todayISO()) {
  if (action.status === "completed") return "completed";
  if (action.status === "cancelled") return "cancelled";
  if (!action.due_date) return "none";
  if (action.due_date < todayStr) return "overdue";
  if (action.due_date === todayStr) return "due_today";
  return "upcoming";
}
export const ACTION_DUE_LABEL = { overdue: "Overdue", due_today: "Due Today", upcoming: "Upcoming", completed: "Completed", cancelled: "Cancelled", none: "" };
export const ACTION_DUE_BADGE = { overdue: "badge-red", due_today: "badge-amber", upcoming: "badge-grey", completed: "badge-green", cancelled: "badge-grey", none: "" };

export async function listActions(projectId) {
  const { data, error } = await supabase.from("actions").select("*").eq("project_id", projectId).order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function getAction(actionId) {
  const { data, error } = await supabase.from("actions").select("*").eq("id", actionId).single();
  if (error) throw error;
  return data;
}

// plotId is deliberately optional and defaults to null — the direct,
// project-level creation flow (actions.html) never passes one, and
// that is correct, not a gap (see the v38 schema comment and
// tracker/README.md). Every "Create Action from X" helper below DOES
// pass one, inherited automatically from its source entity's own
// already-known plot — never asked of the user a second time.
export async function createAction(projectId, { title, description = null, priority = "medium", assignedTo = null, dueDate = null, plotId = null, sourceMeetingNoteId = null, sourceDiaryEntryId = null }) {
  const { data, error } = await supabase.from("actions").insert({
    project_id: projectId,
    title,
    description,
    priority,
    assigned_to: assignedTo,
    due_date: dueDate,
    plot_id: plotId,
    source_meeting_note_id: sourceMeetingNoteId,
    source_diary_entry_id: sourceDiaryEntryId,
  }).select().single();
  if (error) throw error;
  return data;
}

export async function updateAction(actionId, fields) {
  const { data, error } = await supabase.from("actions").update(fields).eq("id", actionId).select().single();
  if (error) throw error;
  return data;
}

export async function changeActionStatus(actionId, status) {
  return updateAction(actionId, { status });
}

export async function assignAction(actionId, userId) {
  return updateAction(actionId, { assigned_to: userId });
}

export async function completeAction(actionId) {
  return updateAction(actionId, { status: "completed" });
}

export async function cancelAction(actionId) {
  return updateAction(actionId, { status: "cancelled" });
}

export async function deleteAction(actionId) {
  const { error } = await supabase.from("actions").delete().eq("id", actionId);
  if (error) throw error;
}

// ─── Inspections ────────────────────────────────────────────────
// Inspection -> Finding -> Evidence -> Action -> Owner -> Due Date ->
// Completion -> Audit Trail. A separate, general-purpose, ad-hoc
// inspection workflow — deliberately independent of hs_audits/
// hs_audit_items (a specific, fixed-checklist MONTHLY H&S compliance
// mechanism that already feeds monthly_reports; a genuinely different
// concept, left untouched). Findings that need follow-up link to the
// EXISTING actions table (Priority 5) via inspection_findings.action_id
// — there is no second task system. Server-side triggers (sql/schema.sql,
// v31) are the real authority for org_id/project_id derivation,
// created_by/created_at immutability, and cross-project linkage
// validation; these helpers exist only so every page shares one query
// shape.
export const INSPECTION_TYPES = ["quality", "health_safety", "progress", "handover", "general"];
export const INSPECTION_TYPE_LABEL = { quality: "Quality", health_safety: "Health & Safety", progress: "Progress", handover: "Handover", general: "General" };

export const INSPECTION_STATUSES = ["draft", "completed", "cancelled"];
export const INSPECTION_STATUS_LABEL = { draft: "Draft", completed: "Completed", cancelled: "Cancelled" };
export const INSPECTION_STATUS_BADGE = { draft: "badge-grey", completed: "badge-green", cancelled: "badge-red" };

// A top-line verdict for the inspection as a whole, separate from any
// individual finding's own status (a Satisfactory inspection can still
// carry low-severity findings; this is the inspector's overall call).
export const INSPECTION_OVERALL_RESULTS = ["satisfactory", "satisfactory_with_observations", "unsatisfactory"];
export const INSPECTION_OVERALL_RESULT_LABEL = { satisfactory: "Satisfactory", satisfactory_with_observations: "Satisfactory with observations", unsatisfactory: "Unsatisfactory" };
export const INSPECTION_OVERALL_RESULT_BADGE = { satisfactory: "badge-green", satisfactory_with_observations: "badge-amber", unsatisfactory: "badge-red" };

// Plant/equipment on site — a lighter sibling to the Labour & Site
// Resource Tracker (RESOURCE_ADEQUACY etc., above weekly_reports'
// labour_records) with no select vocabulary of its own, since nothing
// elsewhere in the app establishes a fixed set of plant status values.
export const PLANT_RECORD_COLUMNS = [
  { key: "item", label: "Item / Equipment", type: "text", placeholder: "e.g. Tower crane, Excavator" },
  { key: "quantity", label: "Quantity", type: "number", placeholder: "No. on site" },
  { key: "location", label: "Location", type: "text", placeholder: "Area / plot" },
  { key: "notes", label: "Notes", type: "text", placeholder: "Notes" },
];

export const FINDING_SEVERITIES = ["low", "medium", "high", "critical"];
export const FINDING_SEVERITY_LABEL = { low: "Low", medium: "Medium", high: "High", critical: "Critical" };
export const FINDING_SEVERITY_BADGE = { low: "badge-grey", medium: "badge-blue", high: "badge-amber", critical: "badge-red" };

export const FINDING_STATUSES = ["open", "action_required", "resolved", "accepted", "cancelled"];
export const FINDING_STATUS_LABEL = { open: "Open", action_required: "Action Required", resolved: "Resolved", accepted: "Accepted", cancelled: "Cancelled" };
export const FINDING_STATUS_BADGE = { open: "badge-red", action_required: "badge-amber", resolved: "badge-green", accepted: "badge-blue", cancelled: "badge-grey" };

// The same badge colours as the ones above, as PDF-usable RGB triples
// (taken straight from app.css's --red/--red-light etc. light-theme
// tokens — a PDF is always rendered on a plain white page, so there's
// no dark-theme variant to pick between) — used by the inspection PDF
// export to colour-code severity/status instead of plain grey text.
const FINDING_SEVERITY_PDF_COLOR = {
  low: { bg: [226, 228, 233], text: [74, 77, 88] },
  medium: { bg: [220, 232, 255], text: [26, 79, 160] },
  high: { bg: [254, 243, 220], text: [138, 85, 0] },
  critical: { bg: [252, 232, 230], text: [192, 57, 43] },
};
const FINDING_STATUS_PDF_COLOR = {
  open: { bg: [252, 232, 230], text: [192, 57, 43] },
  action_required: { bg: [254, 243, 220], text: [138, 85, 0] },
  resolved: { bg: [223, 240, 232], text: [30, 107, 60] },
  accepted: { bg: [220, 232, 255], text: [26, 79, 160] },
  cancelled: { bg: [226, 228, 233], text: [74, 77, 88] },
};

// A finding still counts as outstanding work until it's explicitly
// resolved, accepted, or cancelled — used both for UI and for the
// dashboard-integration counts below.
export function isFindingOutstanding(finding) {
  return !["resolved", "accepted", "cancelled"].includes(finding.status);
}

export async function getInspections(projectId) {
  const { data, error } = await supabase.from("inspections").select("*").eq("project_id", projectId).order("inspection_date", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function getInspection(inspectionId) {
  const { data, error } = await supabase.from("inspections").select("*, projects(name, latitude, longitude)").eq("id", inspectionId).single();
  if (error) throw error;
  return data;
}

export async function createInspection(projectId, { title, inspectionType = "general", inspectionDate = todayISO(), conductedBy = null, description = null }) {
  const { data, error } = await supabase.from("inspections").insert({
    project_id: projectId,
    title,
    inspection_type: inspectionType,
    inspection_date: inspectionDate,
    conducted_by: conductedBy,
    description,
  }).select().single();
  if (error) throw error;
  return data;
}

export async function updateInspection(inspectionId, fields) {
  const { data, error } = await supabase.from("inspections").update(fields).eq("id", inspectionId).select().single();
  if (error) throw error;
  return data;
}

export async function completeInspection(inspectionId) {
  return updateInspection(inspectionId, { status: "completed" });
}

export async function cancelInspection(inspectionId) {
  return updateInspection(inspectionId, { status: "cancelled" });
}

export async function deleteInspection(inspectionId) {
  const { error } = await supabase.from("inspections").delete().eq("id", inspectionId);
  if (error) throw error;
}

export async function getFindings(inspectionId) {
  const { data, error } = await supabase.from("inspection_findings").select("*").eq("inspection_id", inspectionId).order("created_at", { ascending: true });
  if (error) throw error;
  return data || [];
}

// plotId is optional — captured directly on the finding (see the v38
// schema comment for why it lives here, not on the parent inspection),
// via a small "Plot" field on the Add Finding form. An inspection
// spanning several plots (or none) is common; leaving it unset is
// legitimate, not a data-entry failure.
export async function createFinding(inspectionId, projectId, { title, description = null, severity = "medium", plotId = null }) {
  const { data, error } = await supabase.from("inspection_findings").insert({
    inspection_id: inspectionId,
    project_id: projectId,
    title,
    description,
    severity,
    plot_id: plotId,
  }).select().single();
  if (error) throw error;
  return data;
}

// expectedCurrent is an optional { field: currentValue } guard — when
// given, the update only "takes" if the row's live value for that
// field still matches (optimistic concurrency, used by the Undo on a
// finding-status toast; every other caller here omits it and keeps the
// plain by-id update it always had).
export async function updateFinding(findingId, fields, expectedCurrent = null) {
  let query = supabase.from("inspection_findings").update(fields).eq("id", findingId);
  if (!expectedCurrent) {
    const { data, error } = await query.select().single();
    if (error) throw error;
    return data;
  }
  for (const [field, value] of Object.entries(expectedCurrent)) {
    query = value === null ? query.is(field, value) : query.eq(field, value);
  }
  const { data, error } = await query.select();
  if (error) throw error;
  if (!data || !data.length) {
    throw Object.assign(new Error("Couldn't save — someone else has already changed this finding's status since."), { code: "CONCURRENT_UPDATE" });
  }
  return data[0];
}

// Explicit, human-driven only — never called automatically because an
// Action was completed. See createActionFromFinding() below for the
// one deliberate, explicit status side-effect this module makes.
export async function resolveFinding(findingId) {
  return updateFinding(findingId, { status: "resolved" });
}

export async function deleteFinding(findingId) {
  const { error } = await supabase.from("inspection_findings").delete().eq("id", findingId);
  if (error) throw error;
}

// Creates a brand-new Action in the existing Actions Engine and links
// it back to this finding — the ONLY way a finding ever gets an
// action_id; nothing here happens automatically for every finding, only
// when a user explicitly clicks "Create Action". Also moves the finding
// to 'action_required' — a direct, deliberate consequence of that same
// explicit click, not a background workflow — so resolving it later is
// still always a separate, explicit step (resolveFinding() above).
export async function createActionFromFinding(finding, { title, description = null, assignedTo = null, priority = "medium", dueDate = null }) {
  const action = await createAction(finding.project_id, { title, description, priority, assignedTo, dueDate, plotId: finding.plot_id || null });
  const updated = await updateFinding(finding.id, { action_id: action.id, status: "action_required" });
  return { action, finding: updated };
}

export async function getFindingPhotos(findingId) {
  const { data, error } = await supabase.from("inspection_finding_photos").select("*").eq("finding_id", findingId).order("created_at", { ascending: true });
  if (error) throw error;
  return data || [];
}

// v111: description/plotId tag this ONE photo (a finding can cover
// several plots at once, or none — its own single plot_id tags the
// FINDING, not each individual photo under it). Both optional, and
// set once here — there's deliberately no update function, same
// "delete and re-add" convention as every other photo attachment in
// this app (see inspection_finding_photos' own "no update policy"
// comment in schema.sql).
export async function addFindingPhoto(findingId, projectId, file, { description = null, plotId = null } = {}) {
  const url = await uploadImage(file, `${projectId}/inspections`);
  const { data, error } = await supabase.from("inspection_finding_photos").insert({ finding_id: findingId, project_id: projectId, photo_url: url, description, plot_id: plotId }).select().single();
  if (error) {
    await removeSitePhoto(url);
    throw error;
  }
  return data;
}

export async function deleteFindingPhoto(photoId) {
  const { error } = await supabase.from("inspection_finding_photos").delete().eq("id", photoId);
  if (error) throw error;
}

// ─── Snags / Defects (Priority 8) ──────────────────────────────
// snag_items has existed since the very first schema (a defect record:
// location, description, trade, photo, open/closed/rejected status) and
// stays exactly that — this only adds the missing accountability layer
// (assigned_to, due_date, verified_at/verified_by) and two optional
// links to the other control-loop records: inspection_finding_id (the
// snag's origin, if it came from a Finding) and action_id (its
// consequence, if follow-up work was raised). Server-side triggers
// (sql/schema.sql, v32) are the real authority for assignee/action/
// finding legitimacy and verification permission; these helpers exist
// only so every page shares one query shape. RLS on snag_items itself
// is UNCHANGED — still member-level, snagging-only members included,
// exactly as it always has been.
export const SNAG_PRIORITIES = ["low", "medium", "high"];
export const SNAG_PRIORITY_LABEL = { low: "Low", medium: "Medium", high: "High" };
export const SNAG_PRIORITY_BADGE = { low: "badge-grey", medium: "badge-blue", high: "badge-amber" };

export const SNAG_STATUSES = ["open", "pending_review", "closed", "rejected"];
export const SNAG_STATUS_LABEL = { open: "Open", pending_review: "Pending Review", closed: "Closed", rejected: "Rejected" };
export const SNAG_STATUS_BADGE = { open: "badge-red", pending_review: "badge-amber", closed: "badge-green", rejected: "badge-grey" };

// v78: a Room dropdown for a snag's own Location field, in place of a
// fully free-text box. location itself stays a plain text column — no
// schema change, this is a data-entry improvement only — so anything
// typed under "Other" is stored exactly as before, and every snag
// already on the database (whatever it says in that column) keeps
// working, pre-selecting "Other" with its own existing text the first
// time it's opened for edit. Built from what real snag lists on the
// live database already use most, plus the standard UK house/flat
// rooms that list didn't happen to need yet. "External / Engineering
// Works" is the same literal string EXTERNAL_WORKS_TAG uses elsewhere
// in this file, kept as a literal here (not a reference to it) since
// that constant isn't declared until later in module evaluation order.
export const SNAG_ROOMS = [
  "Kitchen", "Living Area", "Bedroom 1", "Bedroom 2", "Bedroom 3", "Bathroom", "En-suite",
  "WC / Cloakroom", "Hallway", "Stairs", "Entrance / Front Door", "Garage",
  "Cupboard / Storage", "Plant Room / Cupboard", "Roof", "Front Garden", "Rear Garden",
  "Throughout", "External / Engineering Works", "Other",
];

// Same dropdown-plus-Other treatment as SNAG_ROOMS, for the "Trade
// responsible" field — trade itself stays the same optional plain
// text column, so Other's own free-text value is what's saved, and a
// snag already on the database (whatever it says here) keeps working,
// pre-selecting Other with its own existing text. Not invented fresh:
// these are the same 9 trades already offered (as a free-text
// datalist, singularised here to match "Trade responsible") on
// inspection-detail.html and weekly-report-form.html, kept consistent
// with that existing list rather than a second, different one.
export const SNAG_TRADES = [
  "Bricklayer", "Carpenter", "Plumber", "Electrician", "Groundworker",
  "Roofer", "Scaffolder", "Painter & Decorator", "Plasterer", "Other",
];

// v80: "+ Add new trade…" on the Trade dropdown — a trade typed once
// is remembered company-wide (organisation-level, not per-project; see
// add_org_custom_trade()'s own comment in sql/schema.sql for why) so
// it doesn't need re-typing via Other on every future snag. These are
// ADDITIONS on top of SNAG_TRADES, never a replacement for it.
export async function getOrgCustomTrades(orgId) {
  if (!orgId) return [];
  const { data, error } = await supabase.from("org_custom_trades").select("trade").eq("org_id", orgId).order("trade");
  if (error) throw error;
  return (data || []).map((r) => r.trade);
}

export async function addOrgCustomTrade(orgId, trade) {
  const { data, error } = await supabase.rpc("add_org_custom_trade", { p_org_id: orgId, p_trade: trade });
  if (error) throw error;
  return data;
}

// v81: "Save as quick-add" on a snag's Description field — the same
// company-wide, no-fixed-baseline pattern as the trade helpers above
// (see add_org_custom_snag_description()'s own comment in
// sql/schema.sql for why).
export async function getOrgCustomSnagDescriptions(orgId) {
  if (!orgId) return [];
  const { data, error } = await supabase.from("org_custom_snag_descriptions").select("description").eq("org_id", orgId).order("description");
  if (error) throw error;
  return (data || []).map((r) => r.description);
}

export async function addOrgCustomSnagDescription(orgId, description) {
  const { data, error } = await supabase.rpc("add_org_custom_snag_description", { p_org_id: orgId, p_description: description });
  if (error) throw error;
  return data;
}

export function isSnagOutstanding(snag) {
  return !["closed", "rejected"].includes(snag.status);
}

// v52: completion evidence. A snag can only be closed directly by
// attaching a completion photo (self-evident, no reviewer needed); with
// no photo it goes to 'pending_review' first, which only a project
// editor can resolve. Pure UI-hint mirror of the real gate enforced in
// snag_items_before_write() (sql/schema.sql, v52) — the database is
// always the real authority, and attempting an illegal move here is
// always re-rejected server-side regardless of what this returns.
export function validSnagStatusTransitions(status) {
  const SNAG_TRANSITIONS = {
    open: ["pending_review", "closed", "rejected"],
    pending_review: ["closed", "open"],
    closed: ["open", "rejected"],
    rejected: ["open", "closed"],
  };
  return SNAG_TRANSITIONS[status] || [];
}

export async function listSnags(projectId) {
  const { data, error } = await supabase.from("snag_items").select("*").eq("project_id", projectId).order("item_no", { ascending: true });
  if (error) throw error;
  return data || [];
}

export async function getSnag(snagId) {
  const { data, error } = await supabase.from("snag_items").select("*, projects(name)").eq("id", snagId).single();
  if (error) throw error;
  return data;
}

// expectedCurrent is an optional { field: currentValue } guard — see
// updateFinding() above for why; used here by assignSnag()'s Undo.
export async function updateSnag(snagId, fields, expectedCurrent = null) {
  let query = supabase.from("snag_items").update(fields).eq("id", snagId);
  if (!expectedCurrent) {
    const { data, error } = await query.select().single();
    if (error) throw error;
    return data;
  }
  for (const [field, value] of Object.entries(expectedCurrent)) {
    query = value === null ? query.is(field, value) : query.eq(field, value);
  }
  const { data, error } = await query.select();
  if (error) throw error;
  if (!data || !data.length) {
    throw Object.assign(new Error("someone else has already changed this snag's assignment since."), { code: "CONCURRENT_UPDATE" });
  }
  return data[0];
}

export async function assignSnag(snagId, userId, expectedCurrentUserId) {
  const expectedCurrent = expectedCurrentUserId !== undefined ? { assigned_to: expectedCurrentUserId } : null;
  return updateSnag(snagId, { assigned_to: userId }, expectedCurrent);
}

// v77: transplants the given snag_items into the target plot's own
// (already-existing, 1:1) snag list — the real authority on
// permission and item renumbering is move_snag_items_to_plot() itself
// (sql/schema.sql), a thin wrapper here for the same reason every
// other RPC call in this file is.
export async function moveSnagItemsToPlot(snagIds, plotId) {
  const { data, error } = await supabase.rpc("move_snag_items_to_plot", { p_snag_ids: snagIds, p_target_plot_id: plotId });
  if (error) throw error;
  return data;
}

// v52: photos attached to a snag beyond the single legacy photo_url
// column — both additional problem photos (several angles of the
// defect) and completion evidence (one or more photos proving the
// fix). snag_photos itself is the real authority for project_id
// (trigger-derived) and for the "does this snag have completion
// evidence" gate snag_items_before_write() enforces; these are thin
// query/mutation wrappers, same convention as every other table here.
export async function getSnagPhotos(snagId) {
  const { data, error } = await supabase.from("snag_photos").select("*").eq("snag_id", snagId).order("created_at", { ascending: true });
  if (error) throw error;
  return data || [];
}

export async function addSnagPhoto(snagId, photoUrl, kind) {
  const { data, error } = await supabase.from("snag_photos").insert({ snag_id: snagId, kind, photo_url: photoUrl }).select().single();
  if (error) throw error;
  return data;
}

export async function deleteSnagPhoto(photoId) {
  const { error } = await supabase.from("snag_photos").delete().eq("id", photoId);
  if (error) throw error;
}

// Bulk lookup for a list view — one query for every snag's completion-
// photo COUNT (not the photos themselves), so a row can decide whether
// "Complete" already has evidence attached without an N+1 fetch. Mirrors
// getRfiLinksForWeeklyReport()'s own bulk-lookup-for-a-list shape.
export async function getSnagCompletionPhotoCounts(snagIds) {
  if (!snagIds.length) return {};
  const { data, error } = await supabase.from("snag_photos").select("snag_id").in("snag_id", snagIds).eq("kind", "completion");
  if (error) throw error;
  const counts = {};
  for (const row of data || []) counts[row.snag_id] = (counts[row.snag_id] || 0) + 1;
  return counts;
}

// v52: the two ways a snag actually gets to 'closed' — mirrors
// resolveCommercialEvent()-style named verbs per lifecycle step rather
// than a page hand-writing the status/field combination itself. Both
// are re-validated server-side (snag_items_before_write()) regardless
// of what's sent here.
//
// completeSnagWithPhoto() is the quick single-photo path: attach the
// one photo just uploaded AND close, in one call — for someone who
// only has one photo and wants to finish in a single step. Someone who
// wants to attach several photos over time uses addSnagPhoto()
// (repeatable, doesn't close) followed by closeSnagWithEvidence() once
// ready — the server accepts either shape identically, since the gate
// only ever checks "does at least one completion photo already exist"
// at the moment status actually flips to closed.
export async function completeSnagWithPhoto(snagId, photoUrl) {
  await addSnagPhoto(snagId, photoUrl, "completion");
  return updateSnag(snagId, { status: "closed" });
}

// Closes a snag whose completion evidence was already attached via
// addSnagPhoto() — the trigger rejects this with a clear error if no
// completion photo actually exists yet, so there's no separate client-
// side check duplicating that rule here.
export async function closeSnagWithEvidence(snagId) {
  return updateSnag(snagId, { status: "closed" });
}

export async function submitSnagForReview(snagId) {
  return updateSnag(snagId, { status: "pending_review" });
}

// Editor-only server-side — approves a pending-review snag exactly as
// if they'd independently verified it (verified_at/by are set by the
// trigger, not here).
export async function approveSnagReview(snagId) {
  return updateSnag(snagId, { status: "closed" });
}

// Editor-only server-side — sends a pending-review snag back to the
// assignee for rework, with an optional reason.
export async function rejectSnagReview(snagId, note = null) {
  return updateSnag(snagId, { status: "open", review_note: note });
}

// Editor-only server-side (enforced by the trigger, not just here) —
// independent confirmation that a closed snag is genuinely fixed.
export async function verifySnag(snagId) {
  return updateSnag(snagId, { verified_at: new Date().toISOString() });
}

export async function unverifySnag(snagId) {
  return updateSnag(snagId, { verified_at: null });
}

// Creates a brand-new Action and links it back to this snag — the ONLY
// way a snag ever gets an action_id; nothing here happens automatically
// for every snag, only when a user explicitly clicks "Create Action".
// Unlike createActionFromFinding(), a snag's own status is left
// untouched (it stays whatever it already was) — snag_items has no
// "action_required" status to move it to, and it must stay open/
// tracked until the defect is actually fixed regardless of whether an
// Action now exists for it.
//
// Plot inheritance: snag_items.plot_id is set directly ONLY for the
// rare general/site-wide list's optional per-item tag — the normal,
// everyday snag (raised against a plot's own auto-seeded snag list)
// leaves it null and carries its real plot on snag_lists.plot_id
// instead (see getPlotSnags()'s own comment; confirmed against real
// production data during Priority 12 Phase 1). Resolving the
// EFFECTIVE plot here, self-contained, means every caller gets correct
// inheritance automatically without having to remember to look this up
// itself — a one-row lookup, negligible cost for a user-initiated,
// one-off action creation.
async function resolveSnagPlotId(snag) {
  if (snag.plot_id) return snag.plot_id;
  if (!snag.snag_list_id) return null;
  const { data } = await supabase.from("snag_lists").select("plot_id").eq("id", snag.snag_list_id).maybeSingle();
  return data?.plot_id || null;
}

export async function createActionFromSnag(snag, { title, description = null, assignedTo = null, priority = "medium", dueDate = null }) {
  const plotId = await resolveSnagPlotId(snag);
  const action = await createAction(snag.project_id, { title, description, priority, assignedTo, dueDate, plotId });
  const updated = await updateSnag(snag.id, { action_id: action.id });
  return { action, snag: updated };
}

// Every snag-viewing page (snag-list-edit.html, snagging.html) filters
// strictly by snag_list_id, so a snag can't just be inserted without one
// or it's invisible in the UI. Findings aren't tied to a plot, so this
// gets-or-creates one general, project-wide list to hold them — the same
// "general list" convention weekly-report-form.html already established
// for its own auto-raised snags (resolveSnagListId(), general list titled
// "Weekly Report Issues"), reused here rather than invented fresh.
const FINDING_SNAG_LIST_TITLE = "Inspection Findings";

async function resolveFindingSnagListId(projectId) {
  const { data: existing, error: findError } = await supabase
    .from("snag_lists")
    .select("id")
    .eq("project_id", projectId)
    .is("plot_id", null)
    .ilike("title", FINDING_SNAG_LIST_TITLE)
    .maybeSingle();
  if (findError) throw findError;
  if (existing) return existing.id;

  const { data: { user } } = await supabase.auth.getUser();
  const { data: created, error: createError } = await supabase
    .from("snag_lists")
    .insert({ project_id: projectId, plot_id: null, title: FINDING_SNAG_LIST_TITLE, created_by: user.id })
    .select()
    .single();
  if (createError) throw createError;
  return created.id;
}

// Creates a brand-new snag from an inspection finding and links it back
// (inspection_finding_id) — the origin references its consequence's
// origin, not the reverse. Also moves the FINDING to 'action_required',
// the same status a finding gets when an Action is created from it —
// reusing that existing vocabulary rather than inventing a new one,
// since a linked snag is exactly the same kind of "this now has
// tracked follow-up" signal.
export async function createSnagFromFinding(finding, { location, description = null, trade = null, priority = "medium" }) {
  const { data: { user } } = await supabase.auth.getUser();
  const snagListId = await resolveFindingSnagListId(finding.project_id);
  const { data: snag, error } = await supabase.from("snag_items").insert({
    project_id: finding.project_id,
    snag_list_id: snagListId,
    location,
    description: description ?? finding.description ?? finding.title,
    trade,
    priority,
    inspection_finding_id: finding.id,
    raised_date: todayISO(),
    created_by: user.id,
  }).select().single();
  if (error) throw error;
  const updatedFinding = await updateFinding(finding.id, { status: "action_required" });
  return { snag, finding: updatedFinding };
}

// ─── Project Control Dashboard ─────────────────────────────────
// "What requires my attention right now?" — built entirely on top of
// Actions (the one genuinely date-driven, unambiguous urgency signal
// this schema has) plus hs_audit_items' real severity column for
// unresolved high-severity H&S issues. Every query below is
// UNFILTERED by project_id and relies entirely on each table's own RLS
// (is_project_editor()) to return only rows the caller can already
// see — the same "broad select, RLS does the real scoping" pattern
// dashboard.html already used for snag_items before this priority
// existed. This is not a security shortcut: RLS is the actual boundary
// either way, and a database view/RPC would enforce nothing more.
export const DUE_SOON_DAYS = 7;

// Independent, non-exclusive category flags for one action — an action
// can be both overdue AND high/critical priority at once. Only active
// (not completed/cancelled) actions ever carry a true flag.
export function categoriseAction(action, todayStr = todayISO()) {
  const cats = { overdue: false, dueToday: false, dueSoon: false, blocked: false, highCritical: false };
  if (["completed", "cancelled"].includes(action.status)) return cats;
  if (action.status === "blocked") cats.blocked = true;
  if (action.priority === "high" || action.priority === "critical") cats.highCritical = true;
  if (action.due_date) {
    if (action.due_date < todayStr) cats.overdue = true;
    else if (action.due_date === todayStr) cats.dueToday = true;
    else {
      const due = new Date(action.due_date + "T00:00:00");
      const today = new Date(todayStr + "T00:00:00");
      const days = Math.round((due - today) / 86400000);
      if (days > 0 && days <= DUE_SOON_DAYS) cats.dueSoon = true;
    }
  }
  return cats;
}

// Rolls a raw actions array into the counts computeControlStatus() and
// the summary cards need. completed/cancelled are excluded from every
// count here (openActions and all category counts alike) — they are
// resolved work, not exceptions.
export function aggregateActionCounts(actions, todayStr = todayISO()) {
  const counts = { openActions: 0, overdue: 0, overdueCritical: 0, dueToday: 0, dueSoon: 0, blocked: 0, highCritical: 0 };
  for (const a of actions) {
    if (!["completed", "cancelled"].includes(a.status)) counts.openActions++;
    const cats = categoriseAction(a, todayStr);
    if (cats.overdue) { counts.overdue++; if (cats.highCritical) counts.overdueCritical++; }
    if (cats.dueToday) counts.dueToday++;
    if (cats.dueSoon) counts.dueSoon++;
    if (cats.blocked) counts.blocked++;
    if (cats.highCritical) counts.highCritical++;
  }
  return counts;
}

export function countHighSeverityHsIssues(hsItems) {
  return (hsItems || []).filter((h) => h.status === "non_compliant" && h.severity === "high").length;
}

// Inspection-finding signals for the dashboard (Priority 7) — only
// rules the actual data model can support cleanly: a critical finding
// is urgent on its own; a high-severity finding only becomes urgent
// once it has a linked Action whose own due_date says so (findings
// themselves have no due date). actionsById must contain every action
// visible to the caller (already fetched for the Actions counts above)
// so this adds no extra query.
export function countFindingSignals(findings, actionsById, todayStr = todayISO()) {
  let criticalOpenFindings = 0;
  let highSeverityOverdueLinkedFindings = 0;
  let highSeverityDueSoonLinkedFindings = 0;
  for (const f of findings || []) {
    if (!isFindingOutstanding(f)) continue;
    if (f.severity === "critical") criticalOpenFindings++;
    if (f.severity === "high" && f.action_id) {
      const linkedAction = actionsById.get(f.action_id);
      if (linkedAction) {
        const cats = categoriseAction(linkedAction, todayStr);
        if (cats.overdue) highSeverityOverdueLinkedFindings++;
        else if (cats.dueSoon) highSeverityDueSoonLinkedFindings++;
      }
    }
  }
  return { criticalOpenFindings, highSeverityOverdueLinkedFindings, highSeverityDueSoonLinkedFindings };
}

// Snag signals (Priority 8) — mirrors categoriseAction()/
// aggregateActionCounts() exactly, on the snag's own due_date, since
// snag_items now carries one just like actions do. A rejected/closed
// snag is resolved work, not an exception, same exclusion rule
// isSnagOutstanding() already uses everywhere else. Priority alone
// (with no due date) only ever reaches Watch, mirroring how an
// action's own high/critical priority works — never Attention on
// priority alone, and never a fabricated numeric score.
export function categoriseSnag(snag, todayStr = todayISO()) {
  const cats = { overdue: false, dueToday: false, dueSoon: false, highPriority: false };
  if (!isSnagOutstanding(snag)) return cats;
  if (snag.priority === "high") cats.highPriority = true;
  if (snag.due_date) {
    if (snag.due_date < todayStr) cats.overdue = true;
    else if (snag.due_date === todayStr) cats.dueToday = true;
    else {
      const due = new Date(snag.due_date + "T00:00:00");
      const today = new Date(todayStr + "T00:00:00");
      const days = Math.round((due - today) / 86400000);
      if (days > 0 && days <= DUE_SOON_DAYS) cats.dueSoon = true;
    }
  }
  return cats;
}

export function countSnagSignals(snags, todayStr = todayISO()) {
  const counts = { overdueSnags: 0, dueTodaySnags: 0, dueSoonSnags: 0, highPrioritySnags: 0 };
  for (const s of snags || []) {
    const cats = categoriseSnag(s, todayStr);
    if (cats.overdue) counts.overdueSnags++;
    if (cats.dueToday) counts.dueTodaySnags++;
    if (cats.dueSoon) counts.dueSoonSnags++;
    if (cats.highPriority) counts.highPrioritySnags++;
  }
  return counts;
}

// ─── Programme Variance (Priority 11, Phase 4) ───────────────────
// Plan -> Forecast -> Actual -> Variance -> Exception -> Action. Pure,
// deterministic, injectable-today functions mirroring
// categoriseAction()/countSnagSignals() exactly, so programme
// exceptions plug into the EXISTING Project Control Dashboard rather
// than becoming a second one. No Gantt, no dependency/critical-path
// engine, no AI, and no numeric "programme health" score — only what
// the real planned/forecast/actual dates already say.

// A forecast slipping by a handful of days is routine, actively-
// managed noise, not something a manager needs alerting on; a slip
// beyond this many calendar days is treated as material (Attention)
// rather than routine (Watch). A DELIBERATELY separate constant from
// DUE_SOON_DAYS (Actions' own "coming up soon" window) — both happen
// to land near a working week, but forecast slippage and action-due
// proximity are different concepts, free to diverge independently
// later. A milestone gets no such allowance at all (see
// categoriseProgrammeActivity below) — any forecast slip on a
// milestone is treated as material on its own, since a milestone is
// typically an externally-significant date (practical completion, a
// statutory test) where "a few days late" is not routine the way it
// can be for an ordinary task.
export const PROGRAMME_MATERIAL_DELAY_DAYS = 5;

// Whole calendar days between two ISO (YYYY-MM-DD) dates, laterStr -
// earlierStr (positive when laterStr is actually later). Both
// operands are parsed as a LOCAL midnight the same way
// categoriseAction()/categoriseSnag() already parse due_date, so the
// two Date constructions' own timezone offsets cancel out in the
// subtraction — this is calendar-date arithmetic, not a wall-clock/
// UTC computation, and deliberately reuses that exact established
// idiom rather than introducing a second one. A boolean "is this
// later/earlier" comparison never needs this at all — two ISO date
// strings already compare correctly with plain </>, since
// YYYY-MM-DD sorts lexicographically the same as chronologically.
function diffCalendarDays(laterStr, earlierStr) {
  const later = new Date(laterStr + "T00:00:00");
  const earlier = new Date(earlierStr + "T00:00:00");
  return Math.round((later - earlier) / 86400000);
}

// Classifies ONE programme activity's variance against `todayStr`
// (injectable for deterministic testing — never a scattered `new
// Date()`). Independent, non-exclusive boolean flags (the same shape
// categoriseAction() already established) plus a single best-fit
// `label` for a one-word UI badge (Overdue/Late/Ahead/On Plan/
// Completed Late/Completed Early/Completed On Plan/Cancelled/No Plan
// Date). A cancelled activity carries no variance judgement at all —
// it was deliberately stopped, not a programme failure. A completed
// activity's variance is permanently historical (actual vs planned)
// and never touches the "still open" fields (overdue/forecastLate) —
// a completed activity can never be "overdue" no matter how late it
// finished.
export function categoriseProgrammeActivity(activity, todayStr = todayISO()) {
  const cats = {
    overdue: false, forecastLate: false, materialForecastDelay: false,
    completedLate: false, completedEarly: false, completedOnPlan: false,
    upcoming: false, forecastVarianceDays: null, actualVarianceDays: null,
    label: "on_plan",
  };

  if (activity.status === "cancelled") { cats.label = "cancelled"; return cats; }

  if (activity.status === "complete") {
    if (activity.planned_finish && activity.actual_finish) {
      cats.actualVarianceDays = diffCalendarDays(activity.actual_finish, activity.planned_finish);
      if (cats.actualVarianceDays > 0) { cats.completedLate = true; cats.label = "completed_late"; }
      else if (cats.actualVarianceDays < 0) { cats.completedEarly = true; cats.label = "completed_early"; }
      else { cats.completedOnPlan = true; cats.label = "completed_on_plan"; }
    } else {
      cats.label = "completed";
    }
    return cats;
  }

  // not_started / in_progress from here on — the only statuses a
  // "still open" variance judgement (overdue/forecast-late/upcoming)
  // can meaningfully apply to.
  if (!activity.planned_finish) {
    cats.label = "no_plan_date";
  } else {
    if (activity.planned_finish < todayStr) { cats.overdue = true; cats.label = "overdue"; }

    if (activity.forecast_finish) {
      cats.forecastVarianceDays = diffCalendarDays(activity.forecast_finish, activity.planned_finish);
      if (activity.forecast_finish > activity.planned_finish) {
        cats.forecastLate = true;
        const threshold = activity.is_milestone ? 0 : PROGRAMME_MATERIAL_DELAY_DAYS;
        if (cats.forecastVarianceDays > threshold) cats.materialForecastDelay = true;
        if (!cats.overdue) cats.label = "late";
      } else if (!cats.overdue) {
        cats.label = activity.forecast_finish < activity.planned_finish ? "ahead" : "on_plan";
      }
    }
  }

  // "Upcoming" is informational only (brief: must not flood the
  // dashboard) — computed here and exposed via countProgrammeSignals()
  // for the Programme page, but computeControlStatus() deliberately
  // never reads it.
  const startRef = activity.forecast_start || activity.planned_start;
  if (startRef) {
    const daysUntilStart = diffCalendarDays(startRef, todayStr);
    if (daysUntilStart >= 0 && daysUntilStart <= DUE_SOON_DAYS) cats.upcoming = true;
  }

  return cats;
}

export const PROGRAMME_VARIANCE_LABEL = {
  overdue: "Overdue", late: "Late", ahead: "Ahead", on_plan: "On Plan",
  completed_late: "Completed Late", completed_early: "Completed Early", completed_on_plan: "Completed On Plan",
  completed: "Completed", cancelled: "Cancelled", no_plan_date: "No Plan Date",
};
export const PROGRAMME_VARIANCE_BADGE = {
  overdue: "badge-red", late: "badge-amber", ahead: "badge-green", on_plan: "badge-grey",
  completed_late: "badge-amber", completed_early: "badge-green", completed_on_plan: "badge-green",
  completed: "badge-green", cancelled: "badge-grey", no_plan_date: "badge-grey",
};

// Rolls a raw programme_activities array (one project's activities, or
// every visible project's activities for the portfolio view) into the
// counts computeControlStatus() and the Programme page both need.
// Mirrors countSnagSignals()'s own shape and "count, don't score"
// philosophy exactly — completedLateProgrammeActivities and
// upcomingProgrammeActivities are deliberately NOT fed into
// computeControlStatus() (see its own comment): a historical late
// completion is not a CURRENT exception, and upcoming work is not an
// exception at all, just useful context for the Programme page.
export function countProgrammeSignals(rows, todayStr = todayISO()) {
  const counts = {
    overdueProgrammeActivities: 0,
    overdueProgrammeMilestones: 0,
    forecastLateProgrammeActivities: 0,
    materialForecastLateProgrammeActivities: 0,
    forecastLateProgrammeMilestones: 0,
    completedLateProgrammeActivities: 0,
    upcomingProgrammeActivities: 0,
  };
  for (const a of rows || []) {
    const cats = categoriseProgrammeActivity(a, todayStr);
    if (cats.overdue) {
      if (a.is_milestone) counts.overdueProgrammeMilestones++;
      else counts.overdueProgrammeActivities++;
    } else if (cats.forecastLate) {
      if (a.is_milestone) counts.forecastLateProgrammeMilestones++;
      else {
        counts.forecastLateProgrammeActivities++;
        if (cats.materialForecastDelay) counts.materialForecastLateProgrammeActivities++;
      }
    }
    if (cats.completedLate) counts.completedLateProgrammeActivities++;
    if (cats.upcoming) counts.upcomingProgrammeActivities++;
  }
  return counts;
}

// A transparent, explainable control status — never a numeric score.
// ATTENTION: overdue actions, blocked actions, overdue snags, or
// unresolved high-severity H&S issues exist — all unambiguous
// exceptions.
// WATCH: nothing above, but something's coming up (due today/soon) or
// there's open high/critical-priority work.
// ON TRACK: no open exception of any kind. `restricted` is a distinct
// 4th level (see getPortfolioControlSummary) for a snagging-only
// member — it is never "on track", since that would misrepresent data
// they simply aren't entitled to see, not data that's actually healthy.
export function computeControlStatus(counts) {
  const attentionReasons = [];
  if (counts.overdue > 0) attentionReasons.push(`${counts.overdue} overdue action${counts.overdue === 1 ? "" : "s"}${counts.overdueCritical ? ` (${counts.overdueCritical} critical)` : ""}`);
  if (counts.blocked > 0) attentionReasons.push(`${counts.blocked} blocked`);
  if (counts.highSeverityHs > 0) attentionReasons.push(`${counts.highSeverityHs} unresolved high-severity H&S issue${counts.highSeverityHs === 1 ? "" : "s"}`);
  if (counts.criticalOpenFindings > 0) attentionReasons.push(`${counts.criticalOpenFindings} critical open inspection finding${counts.criticalOpenFindings === 1 ? "" : "s"}`);
  if (counts.highSeverityOverdueLinkedFindings > 0) attentionReasons.push(`${counts.highSeverityOverdueLinkedFindings} high-severity finding${counts.highSeverityOverdueLinkedFindings === 1 ? "" : "s"} with an overdue Action`);
  if (counts.overdueSnags > 0) attentionReasons.push(`${counts.overdueSnags} overdue snag${counts.overdueSnags === 1 ? "" : "s"}`);
  if (counts.overdueProgrammeActivities > 0) attentionReasons.push(`${counts.overdueProgrammeActivities} programme activit${counts.overdueProgrammeActivities === 1 ? "y is" : "ies are"} overdue`);
  if (counts.overdueProgrammeMilestones > 0) attentionReasons.push(`${counts.overdueProgrammeMilestones} programme milestone${counts.overdueProgrammeMilestones === 1 ? "" : "s"} overdue`);
  if (counts.materialForecastLateProgrammeActivities > 0) attentionReasons.push(`${counts.materialForecastLateProgrammeActivities} programme activit${counts.materialForecastLateProgrammeActivities === 1 ? "y" : "ies"} forecast materially late`);
  if (counts.forecastLateProgrammeMilestones > 0) attentionReasons.push(`${counts.forecastLateProgrammeMilestones} programme milestone${counts.forecastLateProgrammeMilestones === 1 ? "" : "s"} forecast late`);
  if (attentionReasons.length) {
    return { level: "attention", label: "Attention", reason: `Attention — ${attentionReasons.join(", ")}.` };
  }

  const watchReasons = [];
  if (counts.dueToday > 0) watchReasons.push(`${counts.dueToday} due today`);
  if (counts.dueSoon > 0) watchReasons.push(`${counts.dueSoon} due within ${DUE_SOON_DAYS} days`);
  if (counts.highCritical > 0) watchReasons.push(`${counts.highCritical} high/critical priority open`);
  if (counts.highSeverityDueSoonLinkedFindings > 0) watchReasons.push(`${counts.highSeverityDueSoonLinkedFindings} high-severity finding${counts.highSeverityDueSoonLinkedFindings === 1 ? "" : "s"} with an Action due soon`);
  if (counts.dueTodaySnags > 0) watchReasons.push(`${counts.dueTodaySnags} snag${counts.dueTodaySnags === 1 ? "" : "s"} due today`);
  if (counts.dueSoonSnags > 0) watchReasons.push(`${counts.dueSoonSnags} snag${counts.dueSoonSnags === 1 ? "" : "s"} due within ${DUE_SOON_DAYS} days`);
  if (counts.highPrioritySnags > 0) watchReasons.push(`${counts.highPrioritySnags} high-priority snag${counts.highPrioritySnags === 1 ? "" : "s"} open`);
  // Only the ROUTINE (non-material) share of forecast-late activities
  // reaches Watch — the material share was already folded into
  // Attention above, and must never be counted twice.
  const minorForecastLateProgrammeActivities = (counts.forecastLateProgrammeActivities || 0) - (counts.materialForecastLateProgrammeActivities || 0);
  if (minorForecastLateProgrammeActivities > 0) watchReasons.push(`${minorForecastLateProgrammeActivities} programme activit${minorForecastLateProgrammeActivities === 1 ? "y" : "ies"} forecast late`);
  if (watchReasons.length) {
    return { level: "watch", label: "Watch", reason: `Watch — ${watchReasons.join(", ")}.` };
  }

  return counts.openActions > 0
    ? { level: "on_track", label: "On Track", reason: `On track — ${counts.openActions} open action${counts.openActions === 1 ? "" : "s"}, no exceptions.` }
    : { level: "on_track", label: "On Track", reason: "On track — no open actions." };
}

// Audit batch 1 (4c): a control status's own `reason` already repeats
// its `label` ("Watch — 2 due today." under a badge that already
// reads "Watch") — fine on its own, but duplicated verbatim wherever
// a page shows both together. Display-only: strips that leading
// "<label> — " (case-insensitive, so "On Track"/"On track" both
// match) and returns the rest; the stored reason string itself, and
// computeControlStatus() that produces it, are never touched — an
// issued report's frozen reason must read exactly as before anywhere
// this isn't used.
export function controlStatusReasonDetail(status) {
  const label = status?.label || "";
  const reason = status?.reason || "";
  if (!label) return reason;
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const prefix = reason.match(new RegExp(`^${escapedLabel}\\s*—\\s*`, "i"));
  return prefix ? reason.slice(prefix[0].length) : reason;
}

export const CONTROL_LEVEL_BADGE = { attention: "badge-red", watch: "badge-amber", on_track: "badge-green", restricted: "badge-grey" };
export const CONTROL_LEVEL_ORDER = { attention: 0, watch: 1, on_track: 2, restricted: 3 };

// Every project the caller can at least see (RLS: is_project_member),
// plus its role, so a snagging-only project can be labelled honestly
// instead of showing a fabricated "0 exceptions" status for data that
// role was never entitled to see in the first place. Uses ONE bulk
// get_my_project_roles() call rather than one get_my_role() call per
// project — avoids an N+1 pattern that would otherwise scale with the
// number of projects on every dashboard load.
async function getProjectsWithRole() {
  const [{ data: projects, error }, { data: roleRows, error: roleErr }] = await Promise.all([
    supabase.from("projects").select("id, name, status, rag_status").order("name"),
    supabase.rpc("get_my_project_roles"),
  ]);
  if (error) throw error;
  if (roleErr) throw roleErr;
  const roleByProject = {};
  (roleRows || []).forEach((r) => { roleByProject[r.project_id] = r.role; });
  return (projects || []).map((p) => ({ ...p, myRole: roleByProject[p.id] || null }));
}

// One fixed, small number of broad queries (never one per project) —
// actions and hs_audit_items are each fetched ONCE, unfiltered, and
// grouped client-side by project_id. This scales with total row count,
// not project count, and is the same shape dashboard.html already used
// for snag_items/weekly_reports before Actions existed.
export async function getPortfolioControlSummary() {
  // Each of these is portfolio-wide (every project the caller can see,
  // unfiltered) — paged (see fetchAllRows above) since a large enough
  // portfolio can push any one of them past PostgREST's 1,000-row cap.
  const [projects, actions, hsItems, findings, snags, progActivities] = await Promise.all([
    getProjectsWithRole(),
    fetchAllRows(() => supabase.from("actions").select("id, project_id, title, status, priority, due_date, projects(name)").order("id", { ascending: true })),
    fetchAllRows(() => supabase.from("hs_audit_items").select("project_id, status, severity").order("id", { ascending: true })),
    fetchAllRows(() => supabase.from("inspection_findings").select("id, project_id, severity, status, action_id").order("id", { ascending: true })),
    fetchAllRows(() => supabase.from("snag_items").select("project_id, status, priority, due_date").order("id", { ascending: true })),
    fetchAllRows(() => supabase.from("programme_activities").select("id, project_id, title, is_milestone, status, planned_start, planned_finish, forecast_start, forecast_finish, actual_finish, programmes(status), projects(name)").order("id", { ascending: true })),
  ]);

  const todayStr = todayISO();
  const actionsByProject = new Map();
  const actionsById = new Map();
  for (const a of actions || []) {
    if (!actionsByProject.has(a.project_id)) actionsByProject.set(a.project_id, []);
    actionsByProject.get(a.project_id).push(a);
    actionsById.set(a.id, a);
  }
  const hsByProject = new Map();
  for (const h of hsItems || []) {
    if (!hsByProject.has(h.project_id)) hsByProject.set(h.project_id, []);
    hsByProject.get(h.project_id).push(h);
  }
  const findingsByProject = new Map();
  for (const f of findings || []) {
    if (!findingsByProject.has(f.project_id)) findingsByProject.set(f.project_id, []);
    findingsByProject.get(f.project_id).push(f);
  }
  const snagsByProject = new Map();
  for (const s of snags || []) {
    if (!snagsByProject.has(s.project_id)) snagsByProject.set(s.project_id, []);
    snagsByProject.get(s.project_id).push(s);
  }
  // Only the project's ACTIVE programme's activities count toward
  // control status — a draft programme is still being set up (not yet
  // being tracked against) and an archived one is retired history;
  // neither should generate a current exception. Filtered client-side
  // rather than a second, narrower query, matching this function's own
  // "one broad select per table" shape.
  const progActivitiesByProject = new Map();
  for (const a of progActivities || []) {
    if (a.programmes?.status !== "active") continue;
    if (!progActivitiesByProject.has(a.project_id)) progActivitiesByProject.set(a.project_id, []);
    progActivitiesByProject.get(a.project_id).push(a);
  }

  const rows = projects.map((project) => {
    if (project.myRole !== "owner" && project.myRole !== "collaborator") {
      return { project, counts: null, status: { level: "restricted", label: "Snagging Only", reason: "Snagging-only access — control data isn't visible at this role." } };
    }
    const counts = aggregateActionCounts(actionsByProject.get(project.id) || [], todayStr);
    counts.highSeverityHs = countHighSeverityHsIssues(hsByProject.get(project.id) || []);
    Object.assign(counts, countFindingSignals(findingsByProject.get(project.id) || [], actionsById, todayStr));
    Object.assign(counts, countSnagSignals(snagsByProject.get(project.id) || [], todayStr));
    // v96: "Completed sites" — a complete-status site drops out of
    // programme items/exceptions entirely (it's no longer being tracked
    // against a programme), but keeps every snag/action signal above
    // exactly as a live site — snagging is why a complete site is still
    // open at all. Passing countProgrammeSignals() an empty array (the
    // same function every active site's own signals go through) is
    // exactly its own "no countable activities" shape — never a second,
    // bespoke all-zero object that could drift from it.
    Object.assign(counts, countProgrammeSignals(project.status === "complete" ? [] : progActivitiesByProject.get(project.id) || [], todayStr));
    return { project, counts, status: computeControlStatus(counts) };
  });

  rows.sort((a, b) =>
    CONTROL_LEVEL_ORDER[a.status.level] - CONTROL_LEVEL_ORDER[b.status.level]
    || (b.counts?.overdue || 0) - (a.counts?.overdue || 0)
    || a.project.name.localeCompare(b.project.name)
  );

  const totals = rows.reduce((acc, r) => {
    if (!r.counts) return acc;
    acc.openActions += r.counts.openActions;
    acc.overdue += r.counts.overdue;
    acc.dueToday += r.counts.dueToday;
    acc.blocked += r.counts.blocked;
    acc.highCritical += r.counts.highCritical;
    acc.overdueProgrammeActivities += r.counts.overdueProgrammeActivities;
    acc.overdueProgrammeMilestones += r.counts.overdueProgrammeMilestones;
    acc.materialForecastLateProgrammeActivities += r.counts.materialForecastLateProgrammeActivities;
    acc.forecastLateProgrammeMilestones += r.counts.forecastLateProgrammeMilestones;
    return acc;
  }, { openActions: 0, overdue: 0, dueToday: 0, blocked: 0, highCritical: 0, overdueProgrammeActivities: 0, overdueProgrammeMilestones: 0, materialForecastLateProgrammeActivities: 0, forecastLateProgrammeMilestones: 0 });

  // v94: dashboard tile drill-down — every tile's own list, so clicking
  // one always shows exactly what the number counts. Built with the
  // SAME filter predicates already used above to feed `totals` (never
  // a second interpretation of "open" or "active programme"), so each
  // list's length is guaranteed to equal its tile's count by
  // construction — no change to how any number itself is calculated,
  // and no new query (title/projects(name) just ride along on the two
  // selects already made above).
  const nonRestrictedProjectIds = new Set(rows.filter((r) => r.counts).map((r) => r.project.id));
  const openActionsList = (actions || []).filter((a) => nonRestrictedProjectIds.has(a.project_id) && !["completed", "cancelled"].includes(a.status));
  // v96: excludes complete-status projects too, matching the same
  // exclusion the counts above just applied — keeps this list's length
  // equal to the Overdue Programme/Programme Forecast Late tiles' own
  // counts, which a complete site no longer contributes to at all.
  const programmeCountedProjectIds = new Set(rows.filter((r) => r.counts && r.project.status !== "complete").map((r) => r.project.id));
  const activeProgrammeActivities = (progActivities || []).filter((a) => programmeCountedProjectIds.has(a.project_id) && a.programmes?.status === "active");

  return { rows, totals, projectsRequiringAttention: rows.filter((r) => r.status.level === "attention").length, openActionsList, activeProgrammeActivities };
}

export async function getProjectControlSummary(projectId) {
  const [actions, { data: hsItems, error: hsErr }, { data: findings, error: findErr }, { data: snags, error: snagErr }, { data: progActivities, error: progErr }] = await Promise.all([
    listActions(projectId),
    supabase.from("hs_audit_items").select("status, severity").eq("project_id", projectId),
    supabase.from("inspection_findings").select("id, severity, status, action_id").eq("project_id", projectId),
    supabase.from("snag_items").select("status, priority, due_date").eq("project_id", projectId),
    supabase.from("programme_activities").select("is_milestone, status, planned_start, planned_finish, forecast_start, forecast_finish, actual_finish, programmes(status)").eq("project_id", projectId),
  ]);
  if (hsErr) throw hsErr;
  if (findErr) throw findErr;
  if (snagErr) throw snagErr;
  if (progErr) throw progErr;
  const todayStr = todayISO();
  const counts = aggregateActionCounts(actions, todayStr);
  counts.highSeverityHs = countHighSeverityHsIssues(hsItems || []);
  const actionsById = new Map(actions.map((a) => [a.id, a]));
  Object.assign(counts, countFindingSignals(findings || [], actionsById, todayStr));
  Object.assign(counts, countSnagSignals(snags || [], todayStr));
  const activeProgActivities = (progActivities || []).filter((a) => a.programmes?.status === "active");
  Object.assign(counts, countProgrammeSignals(activeProgActivities, todayStr));
  return { actions, counts, status: computeControlStatus(counts) };
}

// Existing counts that support the picture without driving the control
// status itself — their statuses don't carry the same clear "overdue"
// semantics an Action's due_date does (e.g. "pending_client_review" is
// a normal in-flight state, not automatically an exception).
export async function getProjectSupportingSignals(projectId) {
  const [{ data: snags }, { data: gates }, { data: commercial }] = await Promise.all([
    supabase.from("snag_items").select("status").eq("project_id", projectId),
    supabase.from("quality_gates").select("status").eq("project_id", projectId),
    supabase.from("commercial_items").select("status").eq("project_id", projectId),
  ]);
  return {
    // v52: a snag awaiting review is still outstanding work, same
    // rule isSnagOutstanding() already applies everywhere else.
    openSnags: (snags || []).filter((s) => isSnagOutstanding(s)).length,
    outstandingGates: (gates || []).filter((g) => !["approved", "not_applicable"].includes(g.status)).length,
    pendingCommercial: (commercial || []).filter((c) => c.status === "pending_client_review").length,
  };
}

// Actions actually worth surfacing in an "attention" list — overdue,
// due today, due soon, blocked, or high/critical priority, among still-
// active work. Portfolio-wide when no projectId is given (still RLS-
// scoped, same as everything else here); embeds the project name via
// the real actions.project_id -> projects FK relationship PostgREST
// already exposes elsewhere in this app (e.g. weekly-report-view.html).
export async function getAttentionActions({ projectId } = {}) {
  // Portfolio-wide (every project) when no projectId is given — paged
  // (see fetchAllRows above) for the same 1,000-row-cap reason as
  // getPortfolioControlSummary()'s own actions query just above.
  const data = await fetchAllRows(() => {
    let query = supabase.from("actions").select("id, project_id, title, status, priority, assigned_to, due_date, projects(name)");
    if (projectId) query = query.eq("project_id", projectId);
    return query.order("id", { ascending: true });
  });
  const todayStr = todayISO();
  const rank = (x) => (x.categories.overdue ? 0 : x.categories.dueToday ? 1 : x.categories.blocked ? 2 : x.categories.dueSoon ? 3 : 4);
  return (data || [])
    .map((a) => ({ ...a, categories: categoriseAction(a, todayStr) }))
    .filter((a) => a.categories.overdue || a.categories.dueToday || a.categories.dueSoon || a.categories.blocked || a.categories.highCritical)
    .sort((a, b) => rank(a) - rank(b) || (a.due_date || "9999-99-99").localeCompare(b.due_date || "9999-99-99"));
}

// Batches one get_project_members() call per DISTINCT project (never
// per action/row) to resolve assigned_to user ids to display emails —
// already an editor-gated RPC (see sql/schema.sql), so this adds no
// new exposure.
export async function getMemberEmailMap(projectIds) {
  const unique = [...new Set(projectIds)];
  const results = await Promise.all(unique.map((id) => supabase.rpc("get_project_members", { p_project_id: id })));
  const map = {};
  results.forEach(({ data }) => (data || []).forEach((m) => { map[m.user_id] = m.email; }));
  return map;
}

// Site Actual Progress (projects.actual_progress_pct) and each plot's
// progress_pct are worked out by the database since v69
// (recalc_project_progress / recalc_plot_progress in sql/schema.sql),
// so they can't go stale and no page recalculates them in the browser.
// With no external works share set, the site figure is exactly the old
// browser formula: every plot once, each block once per flat (min 1),
// plus external works counted as one plot's worth. With a share set:
// share x external works + (1 - share) x the plots/blocks part.

// ─── Handover Part B: explicit "Mark as Handed Over" confirmation ──
// (Handover Part B, v72) Before this, handed_over_at was stamped
// automatically and silently the instant readiness turned ready/at_risk
// (the old checkAndMarkPlotHandedOver(), called after every gate/
// document status change) — no one ever explicitly decided "this plot
// is handed over", and nothing recorded the state of gates/documents/
// snags, meter readings or a key log at that moment. This replaces
// that auto-stamp with a deliberate, user-initiated action: the caller
// (plot-detail.html's "Mark as Handed Over" button) collects meter
// readings and a key log first, then calls confirmPlotHandover() below.
//
// handed_over_at itself is exactly as immutable as it always was — the
// v39/v53 `plots_before_write` database trigger (sql/schema.sql) is the
// real enforcement boundary (any project editor's RLS lets them update
// handed_over_at directly, bypassing this function entirely) and is
// untouched by this change. confirm_plot_handover() (the RPC this
// calls) does not duplicate that trigger's readiness-blocker checks —
// it issues the same plain `update plots set handed_over_at = now()`
// any other caller could, and relies on the trigger to refuse it if the
// plot genuinely isn't ready.
//
// Returns { id, confirmed_at, signed_by_name, signature_data,
// content_hash, gates_snapshot, documents_snapshot, snags_snapshot,
// meter_readings, key_log } — the exact snapshot just recorded, for
// the caller to render immediately (e.g. before generating the
// handover PDF) without a second read. signerName is required —
// mirrors the internal Sign & Approve pattern, where a typed name
// doubles as the attestation when no drawn signatureData is supplied.
export async function confirmPlotHandover(plotId, { signerName, signatureData = null, meterReadings = [], keyLog = [] } = {}) {
  const { data, error } = await supabase.rpc("confirm_plot_handover", {
    p_plot_id: plotId,
    p_signer_name: signerName,
    p_meter_readings: meterReadings,
    p_key_log: keyLog,
    p_signature_data: signatureData,
  });
  if (error) throw error;
  return data;
}

export async function getPlotHandoverConfirmation(plotId) {
  const { data, error } = await supabase.from("plot_handover_confirmations").select("*").eq("plot_id", plotId).maybeSingle();
  if (error) throw error;
  return data || null;
}

// ─── Handover Part B: optional buyer/solicitor share link ──────────
// Mirrors the Commercial module's external-approval link architecture
// (requestCommercialApproval()/buildCommercialApprovalUrl() above)
// exactly, including the one thing that pattern enforces everywhere in
// this app: the application NEVER sends anything itself. This only
// ever generates a link and (on the calling page) a mailto: draft for
// a human to send from their own email client — see
// tracker/plot-handover-share.html, the page this link opens.
//
// Returns { id, token, expires_at }. The raw token is returned ONCE,
// here, and never again — only its hash is ever stored (see
// plot_handover_share_token_hash() in the schema).
export async function requestPlotHandoverShare(plotId, { recipientName = null, recipientEmail = null, expiryHours = 336 } = {}) {
  const { data, error } = await supabase.rpc("request_plot_handover_share", {
    p_plot_id: plotId,
    p_recipient_name: recipientName || null,
    p_recipient_email: recipientEmail || null,
    p_expiry_hours: expiryHours,
  });
  if (error) throw error;
  return (data && data[0]) || null;
}

export async function revokePlotHandoverShare(shareId) {
  const { error } = await supabase.rpc("revoke_plot_handover_share", { p_share_id: shareId });
  if (error) throw error;
}

export async function getPlotHandoverShares(plotId) {
  const { data, error } = await supabase.from("plot_handover_shares").select("*").eq("plot_id", plotId).order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

// Same-origin URL builder as buildCommercialApprovalUrl() above — works
// identically in any deployment without a hardcoded domain.
export function buildPlotHandoverShareUrl(token) {
  return `${window.location.origin}${window.location.pathname.replace(/[^/]*$/, "")}plot-handover-share.html?token=${encodeURIComponent(token)}`;
}

export const PLOT_HANDOVER_SHARE_STATUS_LABEL = {
  pending: "Pending", viewed: "Viewed", expired: "Expired", revoked: "Revoked",
};
export const PLOT_HANDOVER_SHARE_STATUS_BADGE = {
  pending: "badge-amber", viewed: "badge-amber", expired: "badge-grey", revoked: "badge-grey",
};

// ─── Handover Part B: signed handover PDF ──────────────────────────
// Same split as buildCommercialEventPdfDocument()/
// generateCommercialEventPdfBlob() below: a pure, testable builder
// given a jsPDF constructor and already-resolved plain data, plus an
// async orchestrator that reads the record and dynamically imports
// jsPDF. Reuses the same A4-point page geometry constants (CE_PDF_*) —
// they're generic page layout, not Commercial-specific.
function handoverPdfTableSection(doc, state, title, rows, cols) {
  handoverPdfHeading(doc, state, title);
  if (!rows.length) {
    doc.setFont("helvetica", "italic");
    doc.setFontSize(9.5);
    doc.setTextColor(140, 140, 140);
    handoverPdfEnsureSpace(doc, state, 14);
    doc.text("None recorded.", CE_PDF_MARGIN, state.y);
    state.y += 18;
    return;
  }
  handoverPdfEnsureSpace(doc, state, 18);
  doc.setFillColor(240, 240, 240);
  doc.rect(CE_PDF_MARGIN, state.y - 12, CE_PDF_CONTENT_WIDTH, 18, "F");
  doc.setFont("helvetica", "bold");
  doc.setFontSize(8);
  doc.setTextColor(70, 70, 70);
  cols.forEach((c) => doc.text(c.label, CE_PDF_MARGIN + c.x + 4, state.y));
  state.y += 16;
  for (const row of rows) {
    handoverPdfEnsureSpace(doc, state, 15);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(9);
    doc.setTextColor(40, 40, 40);
    cols.forEach((c) => {
      const value = c.value(row);
      doc.text(String(value === null || value === undefined || value === "" ? "—" : value), CE_PDF_MARGIN + c.x + 4, state.y);
    });
    state.y += 15;
  }
  state.y += 8;
}
function handoverPdfEnsureSpace(doc, state, needed) {
  if (state.y + needed > CE_PDF_PAGE.height - CE_PDF_MARGIN - CE_PDF_FOOTER_RESERVE) {
    doc.addPage();
    state.y = CE_PDF_MARGIN;
  }
}
function handoverPdfHeading(doc, state, text, size = 11.5) {
  handoverPdfEnsureSpace(doc, state, size + 12);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(size);
  doc.setTextColor(20, 20, 20);
  doc.text(text, CE_PDF_MARGIN, state.y);
  state.y += size + 8;
}

export function buildPlotHandoverPdfDocument({ jsPDFCtor, plot, projectName, orgName, confirmation }) {
  if (!confirmation) throw new Error("A handover confirmation is required to generate this PDF.");

  const doc = new jsPDFCtor({ unit: "pt", format: "a4" });
  const state = { y: CE_PDF_MARGIN };

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  doc.setTextColor(130, 130, 130);
  doc.text("HANDOVER RECORD", CE_PDF_MARGIN, state.y);
  state.y += 16;
  doc.setFontSize(18);
  doc.setTextColor(15, 17, 23);
  doc.text(String(plot.plot_number), CE_PDF_MARGIN, state.y);
  state.y += 21;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  doc.setTextColor(100, 100, 100);
  const subLine = [projectName, orgName].filter(Boolean).join("   ·   ");
  if (subLine) { doc.text(subLine, CE_PDF_MARGIN, state.y); state.y += 18; }
  state.y += 4;
  doc.setDrawColor(210, 210, 210);
  doc.line(CE_PDF_MARGIN, state.y, CE_PDF_MARGIN + CE_PDF_CONTENT_WIDTH, state.y);
  state.y += 22;

  handoverPdfEnsureSpace(doc, state, 34);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(7.5);
  doc.setTextColor(140, 140, 140);
  doc.text("HANDED OVER", CE_PDF_MARGIN, state.y);
  doc.setFontSize(10.5);
  doc.setTextColor(20, 20, 20);
  doc.text(formatDateTime(confirmation.confirmed_at), CE_PDF_MARGIN, state.y + 14);
  state.y += 34;

  handoverPdfTableSection(doc, state, "Quality Gates", confirmation.gates_snapshot || [], [
    { label: "GATE", x: 0, value: (r) => r.title },
    { label: "STATUS", x: CE_PDF_CONTENT_WIDTH - 110, value: (r) => (r.status || "").replace(/_/g, " ") },
  ]);
  handoverPdfTableSection(doc, state, "Handover Documents", confirmation.documents_snapshot || [], [
    { label: "DOCUMENT", x: 0, value: (r) => r.title },
    { label: "STATUS", x: CE_PDF_CONTENT_WIDTH - 110, value: (r) => (r.status || "").replace(/_/g, " ") },
  ]);
  const openSnags = (confirmation.snags_snapshot || []).filter((s) => s.status === "open");
  handoverPdfTableSection(doc, state, `Snags at Handover (${openSnags.length} open of ${(confirmation.snags_snapshot || []).length})`, openSnags, [
    { label: "LOCATION", x: 0, value: (r) => r.location },
    { label: "DESCRIPTION", x: 90, value: (r) => r.description },
    { label: "PRIORITY", x: CE_PDF_CONTENT_WIDTH - 60, value: (r) => r.priority },
  ]);
  handoverPdfTableSection(doc, state, "Meter Readings", confirmation.meter_readings || [], [
    { label: "UTILITY", x: 0, value: (r) => r.utility },
    { label: "READING", x: 150, value: (r) => r.reading },
    { label: "UNIT", x: CE_PDF_CONTENT_WIDTH - 60, value: (r) => r.unit },
  ]);
  handoverPdfTableSection(doc, state, "Key Log", confirmation.key_log || [], [
    { label: "ITEM", x: 0, value: (r) => r.item },
    { label: "QTY", x: 220, value: (r) => r.quantity },
    { label: "HELD BY", x: CE_PDF_CONTENT_WIDTH - 110, value: (r) => r.held_by },
  ]);

  handoverPdfHeading(doc, state, "Confirmed By", 13);
  handoverPdfEnsureSpace(doc, state, 60);
  const sigTop = state.y;
  doc.setFont("helvetica", "bold");
  doc.setFontSize(10);
  doc.setTextColor(20, 20, 20);
  doc.text(confirmation.signed_by_name || "", CE_PDF_MARGIN, sigTop);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(8.5);
  doc.setTextColor(110, 110, 110);
  doc.text(formatDateTime(confirmation.confirmed_at), CE_PDF_MARGIN, sigTop + 13);
  const sigX = CE_PDF_MARGIN + 260;
  if (confirmation.signature_data) {
    const fmt = detectImageFormat(confirmation.signature_data);
    try {
      doc.addImage(confirmation.signature_data, fmt, sigX, sigTop - 6, 120, 32);
    } catch {
      doc.setFont("helvetica", "italic");
      doc.setFontSize(8.5);
      doc.setTextColor(180, 60, 60);
      doc.text("(signature image could not be rendered)", sigX, sigTop + 10);
    }
  } else {
    doc.setFont("helvetica", "italic");
    doc.setFontSize(11);
    doc.setTextColor(20, 20, 20);
    doc.text(String(confirmation.signed_by_name || ""), sigX, sigTop + 4);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(7);
    doc.setTextColor(150, 150, 150);
    doc.text("typed-name attestation", sigX, sigTop + 16);
  }
  state.y = sigTop + 46;

  handoverPdfEnsureSpace(doc, state, 30);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(7);
  doc.setTextColor(150, 150, 150);
  doc.text(`Content hash (sha256): ${confirmation.content_hash}`, CE_PDF_MARGIN, state.y);
  state.y += 12;

  const totalPages = doc.internal.getNumberOfPages();
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(150, 150, 150);
    doc.text("Handover record — The Site Office.", CE_PDF_MARGIN, CE_PDF_PAGE.height - 20);
    doc.text(`Page ${i} of ${totalPages}`, CE_PDF_PAGE.width - CE_PDF_MARGIN, CE_PDF_PAGE.height - 20, { align: "right" });
  }

  return doc;
}

export function plotHandoverPdfFilename(plot) {
  return `${sanitizeExportFilename(`Handover - ${plot.plot_number}`)}.pdf`;
}

export async function generatePlotHandoverPdfBlob(plotId) {
  const [{ data: plot, error }, confirmation] = await Promise.all([
    supabase.from("plots").select("*, projects(name, org_id)").eq("id", plotId).single(),
    getPlotHandoverConfirmation(plotId),
  ]);
  if (error) throw error;
  if (!confirmation) throw new Error("This plot has not been handed over yet.");
  const orgName = await getOrganisationName(plot.projects?.org_id);
  // Same CDN-import approach the Commercial/Toolbox Talk PDFs above
  // already use — a pinned exact version, dynamically imported, zero
  // build step.
  const { jsPDF } = await import("./vendor/jspdf/jspdf.min.mjs");
  const doc = buildPlotHandoverPdfDocument({
    jsPDFCtor: jsPDF, plot, projectName: plot.projects?.name || null, orgName, confirmation,
  });
  return { blob: doc.output("blob"), filename: plotHandoverPdfFilename(plot) };
}

// ─── Plot Control / Handover Readiness (Priority 12, Phase 1) ─────
//
// "What is the current control position of this plot, and what known
// items are preventing or threatening handover?" — answered by
// CONNECTING data that already exists and is already plot-linked
// (Quality Gates, Handover Documents, Programme Activities via
// plot_id, Snags via their plot's own snag list) rather than adding a
// new module or a new plot lifecycle. Deliberately does NOT add
// actions.plot_id / inspection_findings.plot_id this phase — see
// tracker/README.md for why, and the Phase 1 report for the decision.
//
// IMPORTANT (confirmed against real production data before writing
// this): snag_items.plot_id is populated ONLY for the rare project-
// wide ("general") snag list where a user optionally tags one item to
// a plot. The normal, everyday case — a snag raised against a plot's
// own auto-seeded snag list — leaves snag_items.plot_id null and
// relies entirely on snag_lists.plot_id instead (of 70 real snag items
// in production, only 4 carried plot_id directly; 60 relied on their
// list's plot_id). Every plot-scoped snag query below accounts for
// BOTH paths — querying snag_items.plot_id alone would silently miss
// the large majority of real plot snags.

// A plot's own snag list (unique per plot, auto-seeded — see
// seed_plot_defaults() in sql/schema.sql), plus any snag items
// directly tagged to this plot from a general/site-wide list, merged
// and deduped by id.
async function getPlotSnags(plotId) {
  const { data: list, error: listErr } = await supabase.from("snag_lists").select("id").eq("plot_id", plotId).maybeSingle();
  if (listErr) throw listErr;
  const [byList, byDirectTag] = await Promise.all([
    list ? supabase.from("snag_items").select("*").eq("snag_list_id", list.id) : Promise.resolve({ data: [] }),
    supabase.from("snag_items").select("*").eq("plot_id", plotId),
  ]);
  if (byList.error) throw byList.error;
  if (byDirectTag.error) throw byDirectTag.error;
  const byId = new Map();
  for (const s of [...(byList.data || []), ...(byDirectTag.data || [])]) byId.set(s.id, s);
  return [...byId.values()];
}

// Quality Gates: "ready" mirrors the server-side plots_before_write()
// blocker rule exactly (approved OR not_applicable) — not a new rule.
// A plot with zero gate rows recorded is neither ready nor outstanding;
// it's simply excluded from the gate consideration (see
// computePlotHandoverReadiness's zero-guard below), the same
// non-alarming posture that server-side rule already takes for a plot
// with nothing recorded yet. There is no "required vs not required"
// flag in this data model beyond not_applicable itself — every gate/
// document row that exists for a plot is implicitly required, exactly
// as the existing handover check already assumes.
export function summarisePlotGates(gates) {
  const total = gates.length;
  const approved = gates.filter((g) => g.status === "approved" || g.status === "not_applicable").length;
  return { total, approved, outstanding: total - approved };
}

// Handover Documents: "ready" mirrors the server-side rule exactly
// (approved_final OR not_applicable — v73 gave documents the same N/A
// option gates already had; see plots_before_write()'s doc blocker
// check).
export function summarisePlotDocuments(docs) {
  const total = docs.length;
  const approved = docs.filter((d) => d.status === "approved_final" || d.status === "not_applicable").length;
  return { total, approved, outstanding: total - approved };
}

// The pure, deterministic readiness calculation — no network calls, no
// Date.now(), an explicit injectable asOfDate exactly like
// categoriseProgrammeActivity()/categoriseSnag() already use. Reuses
// countProgrammeSignals()/categoriseSnag() directly rather than
// reimplementing any date/variance logic — this is NOT a second
// definition of programme or snag health.
//
// "Critical snag" (the brief's own suggested hard-blocker wording)
// cannot be implemented literally: SNAG_PRIORITIES has no tier above
// "high" (unlike FINDING_SEVERITIES' low/medium/high/critical) — there
// is no headroom in this data model for a "critical" tier distinct
// from "high". The nearest defensible, non-invented equivalent —
// combining two fields this codebase already uses together elsewhere
// for exactly this kind of split (see countFindingSignals()'s own
// highSeverityOverdueLinkedFindings vs highSeverityDueSoonLinkedFindings)
// — is an OPEN, HIGH-priority snag that is ALSO overdue. A high-priority
// snag that isn't yet overdue, or an overdue snag that isn't
// high-priority, is a warning, never a blocker on its own.
//
// A historical completed-late programme activity is deliberately never
// a blocker or warning here (see the report) — completedLate/upcoming
// counts are exposed for information only, mirroring Phase 4's own
// computeControlStatus(), which never reads them either.
//
// editorDataVisible must reflect the CALLER's real role (owner/
// collaborator vs snagging-only) — Quality Gates, Handover Documents,
// Programme, Actions and Inspection Findings are all editor-only RLS,
// so a snagging-only caller's arrays for any of them will always arrive
// empty regardless of the real data, and must never be silently read
// as "all clear". Snags remain member-level and are always evaluated
// regardless of role.
//
// Actions/Findings rules (Priority 13) mirror EXISTING project-level
// severity hierarchies exactly, not new inventions:
//   - a BLOCKED action is already its own unconditional Attention-tier
//     reason at project level (computeControlStatus()'s own
//     `counts.blocked` line) — mirrored here unconditionally too.
//   - an overdue action with high/critical priority mirrors the same
//     "severity + lateness" blocker combination Phase 1 established
//     for snags. An overdue low/medium-priority action, or a high/
//     critical-priority action that isn't yet overdue, is a warning.
//   - a finding's severity hierarchy already HAS a real "critical"
//     tier (unlike snags) — countFindingSignals()'s own
//     `criticalOpenFindings` is already project-level Attention-tier
//     on its own; mirrored here as a blocker. An outstanding "high"
//     severity finding (not critical) is a warning, matching that same
//     function's own "high severity" tier being one notch below
//     critical.
//   - completed/cancelled actions and resolved/accepted/cancelled
//     findings never contribute, matching aggregateActionCounts()'s
//     and isFindingOutstanding()'s own exclusion rules exactly.
//
// FALSE-CERTAINTY PROTECTION (brief Step 10): zero plot-linked
// Actions/Findings does NOT prove a plot has no issues — it may mean
// the issue is genuinely project-level, or simply was never tagged to
// this plot (Actions only inherit a plot automatically from a Snag/
// Programme Activity/Finding's own "Create Action" flow; direct Action
// creation and most Finding creation remain optional/manual). This
// function cannot and does not attempt to distinguish those cases —
// see the `actions.total`/`findings.total` counts always exposed
// below, and the UI's own explicit "0 linked, not necessarily clean"
// wording rather than a bare, falsely-reassuring zero.
export function computePlotHandoverReadiness(plot, {
  gates = [], handoverDocuments = [], snags = [], programmeActivities = [], actions = [], findings = [], editorDataVisible = true,
} = {}, asOfDate = todayISO()) {
  const qualityGates = summarisePlotGates(gates);
  const handoverDocumentsSummary = summarisePlotDocuments(handoverDocuments);
  const programmeCounts = countProgrammeSignals(programmeActivities, asOfDate);

  const blockers = [];
  const warnings = [];

  let openSnags = 0, blockingSnags = 0, warningSnags = 0;
  for (const s of snags) {
    if (!isSnagOutstanding(s)) continue;
    openSnags++;
    const cats = categoriseSnag(s, asOfDate);
    if (cats.overdue && cats.highPriority) blockingSnags++;
    else if (cats.overdue || cats.highPriority) warningSnags++;
  }
  if (blockingSnags > 0) {
    blockers.push({ code: "snags_blocking", label: `${blockingSnags} open high-priority snag${blockingSnags === 1 ? "" : "s"} overdue` });
  }
  if (warningSnags > 0) {
    warnings.push({ code: "snags_warning", label: `${warningSnags} open snag${warningSnags === 1 ? "" : "s"} either overdue or high-priority` });
  }

  let openActions = 0, blockingActions = 0, warningActions = 0;
  let openFindings = 0, blockingFindings = 0, warningFindings = 0;

  if (editorDataVisible) {
    for (const a of actions) {
      if (["completed", "cancelled"].includes(a.status)) continue;
      openActions++;
      const cats = categoriseAction(a, asOfDate);
      if (cats.blocked || (cats.overdue && cats.highCritical)) blockingActions++;
      else if (cats.overdue || cats.highCritical) warningActions++;
    }
    if (blockingActions > 0) {
      blockers.push({ code: "actions_blocking", label: `${blockingActions} blocked or high/critical overdue Action${blockingActions === 1 ? "" : "s"}` });
    }
    if (warningActions > 0) {
      warnings.push({ code: "actions_warning", label: `${warningActions} open Action${warningActions === 1 ? "" : "s"} overdue or high/critical priority` });
    }

    for (const f of findings) {
      if (!isFindingOutstanding(f)) continue;
      openFindings++;
      if (f.severity === "critical") blockingFindings++;
      else if (f.severity === "high") warningFindings++;
    }
    if (blockingFindings > 0) {
      blockers.push({ code: "findings_blocking", label: `${blockingFindings} unresolved critical Inspection Finding${blockingFindings === 1 ? "" : "s"}` });
    }
    if (warningFindings > 0) {
      warnings.push({ code: "findings_warning", label: `${warningFindings} unresolved high-severity Inspection Finding${warningFindings === 1 ? "" : "s"}` });
    }
  }

  if (editorDataVisible) {
    if (qualityGates.total > 0 && qualityGates.outstanding > 0) {
      blockers.push({ code: "gates_outstanding", label: `${qualityGates.outstanding} of ${qualityGates.total} Quality Gate${qualityGates.total === 1 ? "" : "s"} not yet approved` });
    }
    if (handoverDocumentsSummary.total > 0 && handoverDocumentsSummary.outstanding > 0) {
      blockers.push({ code: "documents_outstanding", label: `${handoverDocumentsSummary.outstanding} of ${handoverDocumentsSummary.total} Handover Document${handoverDocumentsSummary.total === 1 ? "" : "s"} not yet approved / final` });
    }
    if (programmeCounts.overdueProgrammeActivities > 0) {
      warnings.push({ code: "programme_overdue_activity", label: `${programmeCounts.overdueProgrammeActivities} programme activit${programmeCounts.overdueProgrammeActivities === 1 ? "y is" : "ies are"} overdue` });
    }
    if (programmeCounts.overdueProgrammeMilestones > 0) {
      warnings.push({ code: "programme_overdue_milestone", label: `${programmeCounts.overdueProgrammeMilestones} programme milestone${programmeCounts.overdueProgrammeMilestones === 1 ? "" : "s"} overdue` });
    }
    if (programmeCounts.materialForecastLateProgrammeActivities > 0) {
      warnings.push({ code: "programme_forecast_late_activity", label: `${programmeCounts.materialForecastLateProgrammeActivities} programme activit${programmeCounts.materialForecastLateProgrammeActivities === 1 ? "y" : "ies"} forecast materially late` });
    }
    if (programmeCounts.forecastLateProgrammeMilestones > 0) {
      warnings.push({ code: "programme_forecast_late_milestone", label: `${programmeCounts.forecastLateProgrammeMilestones} programme milestone${programmeCounts.forecastLateProgrammeMilestones === 1 ? "" : "s"} forecast late` });
    }
    // "Approaching handover with unresolved items" (brief) — only
    // meaningful once something is ALREADY outstanding; a plot with
    // nothing outstanding approaching its finish date is simply on
    // schedule, not at risk. Deliberately evaluated last, after every
    // other blocker/warning above has been gathered.
    if (programmeCounts.upcomingProgrammeActivities > 0 && (blockers.length > 0 || warnings.length > 0)) {
      warnings.push({ code: "approaching_with_unresolved", label: `A programme activity is due within ${DUE_SOON_DAYS} days with unresolved items still outstanding` });
    }
  }

  let status;
  if (plot.handed_over_at) status = "handed_over";
  else if (!editorDataVisible) status = "restricted";
  else if (blockers.length > 0) status = "not_ready";
  else if (warnings.length > 0) status = "at_risk";
  else status = "ready";

  return {
    status, asOfDate, editorDataVisible, handedOverAt: plot.handed_over_at || null,
    programme: { hasActivities: programmeActivities.length > 0, total: programmeActivities.length, ...programmeCounts },
    snags: { total: snags.length, open: openSnags, blocking: blockingSnags, warning: warningSnags },
    actions: { total: actions.length, open: openActions, blocking: blockingActions, warning: warningActions },
    findings: { total: findings.length, open: openFindings, blocking: blockingFindings, warning: warningFindings },
    qualityGates, handoverDocuments: handoverDocumentsSummary,
    blockers, warnings,
  };
}

export const PLOT_READINESS_LABEL = {
  handed_over: "Handed Over", restricted: "Restricted", not_ready: "Not Ready", at_risk: "At Risk", ready: "Ready",
};
export const PLOT_READINESS_BADGE = {
  handed_over: "badge-green", restricted: "badge-grey", not_ready: "badge-red", at_risk: "badge-amber", ready: "badge-green",
};
export const PLOT_READINESS_ORDER = { not_ready: 0, at_risk: 1, restricted: 2, ready: 3, handed_over: 4 };

// Single-plot fetch for plot-detail.html — one broad query per
// underlying table, scoped to this one plot, plus the caller's own
// role (needed so Quality Gates/Handover Documents/Programme, all
// editor-only RLS, are never silently read as "all clear" for a
// snagging-only viewer — see computePlotHandoverReadiness's own
// comment on editorDataVisible).
export async function getPlotHandoverReadiness(plotId) {
  const { data: plot, error: plotErr } = await supabase.from("plots").select("*").eq("id", plotId).single();
  if (plotErr) throw plotErr;

  const [{ data: role }, { data: gates, error: gatesErr }, { data: docs, error: docsErr }, snags, { data: progActivities, error: progErr }, { data: actions, error: actionsErr }, { data: findings, error: findingsErr }] = await Promise.all([
    supabase.rpc("get_my_role", { p_project_id: plot.project_id }),
    supabase.from("quality_gates").select("*").eq("plot_id", plotId),
    supabase.from("handover_documents").select("*").eq("plot_id", plotId),
    getPlotSnags(plotId),
    supabase.from("programme_activities").select("*, programmes(status)").eq("plot_id", plotId),
    supabase.from("actions").select("*").eq("plot_id", plotId),
    supabase.from("inspection_findings").select("*").eq("plot_id", plotId),
  ]);
  if (gatesErr) throw gatesErr;
  if (docsErr) throw docsErr;
  if (progErr) throw progErr;
  if (actionsErr) throw actionsErr;
  if (findingsErr) throw findingsErr;

  const editorDataVisible = role === "owner" || role === "collaborator";
  const activeProgActivities = (progActivities || []).filter((a) => a.programmes?.status === "active");
  const readiness = computePlotHandoverReadiness(plot, {
    gates: gates || [], handoverDocuments: docs || [], snags, programmeActivities: activeProgActivities,
    actions: actions || [], findings: findings || [], editorDataVisible,
  }, todayISO());
  return { plot, readiness };
}

// Portfolio (one project's) fetch for plot-handovers.html — a FIXED,
// small number of broad, project_id-scoped queries (never one per
// plot), grouped client-side, the exact same shape
// getPortfolioControlSummary()/getProjectControlSummary() already use.
// One get_my_role() call for the whole project (this page is already
// scoped to one project), never one per plot.
export async function getProjectPlotReadiness(projectId) {
  const [{ data: role }, { data: plots, error: plotsErr }, { data: gates, error: gatesErr }, { data: docs, error: docsErr }, { data: lists, error: listsErr }, { data: snagRows, error: snagErr }, { data: progActivities, error: progErr }, { data: actionRows, error: actionErr }, { data: findingRows, error: findingErr }] = await Promise.all([
    supabase.rpc("get_my_role", { p_project_id: projectId }),
    supabase.from("plots").select("*").eq("project_id", projectId),
    supabase.from("quality_gates").select("plot_id, status").eq("project_id", projectId).not("plot_id", "is", null),
    supabase.from("handover_documents").select("plot_id, status").eq("project_id", projectId).not("plot_id", "is", null),
    supabase.from("snag_lists").select("id, plot_id").eq("project_id", projectId),
    supabase.from("snag_items").select("plot_id, snag_list_id, status, priority, due_date").eq("project_id", projectId),
    supabase.from("programme_activities").select("plot_id, is_milestone, status, planned_start, planned_finish, forecast_start, forecast_finish, actual_finish, programmes(status)").eq("project_id", projectId).not("plot_id", "is", null),
    supabase.from("actions").select("plot_id, status, priority, due_date").eq("project_id", projectId).not("plot_id", "is", null),
    supabase.from("inspection_findings").select("plot_id, severity, status").eq("project_id", projectId).not("plot_id", "is", null),
  ]);
  if (plotsErr) throw plotsErr;
  if (gatesErr) throw gatesErr;
  if (docsErr) throw docsErr;
  if (listsErr) throw listsErr;
  if (snagErr) throw snagErr;
  if (progErr) throw progErr;
  if (actionErr) throw actionErr;
  if (findingErr) throw findingErr;

  const editorDataVisible = role === "owner" || role === "collaborator";
  const todayStr = todayISO();

  const groupByPlot = (rows) => {
    const map = new Map();
    for (const r of rows || []) {
      if (!r.plot_id) continue;
      if (!map.has(r.plot_id)) map.set(r.plot_id, []);
      map.get(r.plot_id).push(r);
    }
    return map;
  };
  const gatesByPlot = groupByPlot(gates);
  const docsByPlot = groupByPlot(docs);

  const listPlotById = new Map((lists || []).map((l) => [l.id, l.plot_id]));
  const snagsByPlot = new Map();
  for (const s of snagRows || []) {
    const effectivePlotId = s.plot_id || listPlotById.get(s.snag_list_id) || null;
    if (!effectivePlotId) continue;
    if (!snagsByPlot.has(effectivePlotId)) snagsByPlot.set(effectivePlotId, []);
    snagsByPlot.get(effectivePlotId).push(s);
  }

  const progByPlot = new Map();
  for (const a of progActivities || []) {
    if (a.programmes?.status !== "active") continue;
    if (!progByPlot.has(a.plot_id)) progByPlot.set(a.plot_id, []);
    progByPlot.get(a.plot_id).push(a);
  }

  const actionsByPlot = groupByPlot(actionRows);
  const findingsByPlot = groupByPlot(findingRows);

  return (plots || []).map((plot) => ({
    plot,
    readiness: computePlotHandoverReadiness(plot, {
      gates: gatesByPlot.get(plot.id) || [],
      handoverDocuments: docsByPlot.get(plot.id) || [],
      snags: snagsByPlot.get(plot.id) || [],
      programmeActivities: progByPlot.get(plot.id) || [],
      actions: actionsByPlot.get(plot.id) || [],
      findings: findingsByPlot.get(plot.id) || [],
      editorDataVisible,
    }, todayStr),
  }));
}

// ─── Portfolio Plot Control Rollup (Priority 15, Phase 2) ─────────
//
// "Which plots require my attention, and why?" across EVERY project
// the caller can see — the exact gap Priority 14's stress test named
// as the single biggest Monday-morning weakness. This is deliberately
// NOT a new control system: it is getProjectPlotReadiness() (above)
// generalised from one project to every project the caller is a
// member of, calling the SAME computePlotHandoverReadiness() per plot
// (a pure, zero-network computation) rather than a second definition
// of readiness. No new table, no new score, no new status.
//
// Query shape: one bulk get_my_project_roles() call (via
// getProjectsWithRole(), already used by getPortfolioControlSummary())
// plus ONE broad, UNFILTERED select per underlying table — plots,
// quality_gates, handover_documents, snag_lists, snag_items,
// programme_activities, actions, inspection_findings — exactly 9
// queries total, regardless of whether the caller has 1 project and
// 5 plots or 50 projects and 1,000 plots. Each table's own RLS policy
// (already proven in Phase 1's security suite and every prior phase)
// is what actually scopes the rows returned — the same "let RLS do
// the filtering, group client-side" pattern getPortfolioControlSummary()
// already established, not a new one invented for this phase. Editor-
// only tables (Quality Gates, Handover Documents, Programme, Actions,
// Inspection Findings) therefore naturally arrive empty for any
// project where the caller is snagging-only, while Snags — member-
// level — still arrive for every project, matching
// computePlotHandoverReadiness()'s own editorDataVisible contract
// exactly. editorDataVisible is resolved PER PLOT from that plot's
// OWN project's role (a single user can be an editor on one project
// and snagging-only on another at the same time), never assumed
// uniform across the whole portfolio.
export async function getPortfolioPlotReadiness() {
  const [projects, { data: plots, error: plotsErr }, { data: gates, error: gatesErr }, { data: docs, error: docsErr }, { data: lists, error: listsErr }, { data: snagRows, error: snagErr }, { data: progActivities, error: progErr }, { data: actionRows, error: actionErr }, { data: findingRows, error: findingErr }] = await Promise.all([
    getProjectsWithRole(),
    supabase.from("plots").select("*"),
    supabase.from("quality_gates").select("project_id, plot_id, status").not("plot_id", "is", null),
    supabase.from("handover_documents").select("project_id, plot_id, status").not("plot_id", "is", null),
    supabase.from("snag_lists").select("id, plot_id"),
    supabase.from("snag_items").select("plot_id, snag_list_id, status, priority, due_date"),
    supabase.from("programme_activities").select("project_id, plot_id, is_milestone, status, planned_start, planned_finish, forecast_start, forecast_finish, actual_finish, programmes(status)").not("plot_id", "is", null),
    supabase.from("actions").select("project_id, plot_id, status, priority, due_date").not("plot_id", "is", null),
    supabase.from("inspection_findings").select("project_id, plot_id, severity, status").not("plot_id", "is", null),
  ]);
  if (plotsErr) throw plotsErr;
  if (gatesErr) throw gatesErr;
  if (docsErr) throw docsErr;
  if (listsErr) throw listsErr;
  if (snagErr) throw snagErr;
  if (progErr) throw progErr;
  if (actionErr) throw actionErr;
  if (findingErr) throw findingErr;

  const todayStr = todayISO();
  const projectById = new Map(projects.map((p) => [p.id, p]));

  const groupByPlot = (rows) => {
    const map = new Map();
    for (const r of rows || []) {
      if (!r.plot_id) continue;
      if (!map.has(r.plot_id)) map.set(r.plot_id, []);
      map.get(r.plot_id).push(r);
    }
    return map;
  };
  const gatesByPlot = groupByPlot(gates);
  const docsByPlot = groupByPlot(docs);

  const listPlotById = new Map((lists || []).map((l) => [l.id, l.plot_id]));
  const snagsByPlot = new Map();
  for (const s of snagRows || []) {
    const effectivePlotId = s.plot_id || listPlotById.get(s.snag_list_id) || null;
    if (!effectivePlotId) continue;
    if (!snagsByPlot.has(effectivePlotId)) snagsByPlot.set(effectivePlotId, []);
    snagsByPlot.get(effectivePlotId).push(s);
  }

  const progByPlot = new Map();
  for (const a of progActivities || []) {
    if (a.programmes?.status !== "active") continue;
    if (!progByPlot.has(a.plot_id)) progByPlot.set(a.plot_id, []);
    progByPlot.get(a.plot_id).push(a);
  }

  const actionsByPlot = groupByPlot(actionRows);
  const findingsByPlot = groupByPlot(findingRows);

  const rows = (plots || [])
    .filter((plot) => projectById.has(plot.project_id)) // defence-in-depth: only plots whose project is itself in the caller's visible set
    .map((plot) => {
      const project = projectById.get(plot.project_id);
      const editorDataVisible = project.myRole === "owner" || project.myRole === "collaborator";
      return {
        plot,
        project,
        readiness: computePlotHandoverReadiness(plot, {
          gates: gatesByPlot.get(plot.id) || [],
          handoverDocuments: docsByPlot.get(plot.id) || [],
          snags: snagsByPlot.get(plot.id) || [],
          programmeActivities: progByPlot.get(plot.id) || [],
          actions: actionsByPlot.get(plot.id) || [],
          findings: findingsByPlot.get(plot.id) || [],
          editorDataVisible,
        }, todayStr),
      };
    });

  return sortPortfolioPlotRows(rows);
}

// Worst-first, exactly mirroring plot-handovers.html's own established
// rule (PLOT_READINESS_ORDER, then a tiebreak) — generalised with two
// EXISTING readiness fields (blockers.length, warnings.length) as a
// secondary/tertiary tiebreak, never an invented score: a Not Ready
// plot with 3 blockers is more urgent than one with 1, using data the
// readiness engine already produces. Final tiebreak is project name
// then plot number, for a fully deterministic order across reloads.
export function sortPortfolioPlotRows(rows) {
  return [...rows].sort((a, b) => {
    const oa = PLOT_READINESS_ORDER[a.readiness.status] ?? 5;
    const ob = PLOT_READINESS_ORDER[b.readiness.status] ?? 5;
    return oa - ob
      || b.readiness.blockers.length - a.readiness.blockers.length
      || b.readiness.warnings.length - a.readiness.warnings.length
      || a.project.name.localeCompare(b.project.name)
      || comparePlotNumbers(a.plot.plot_number, b.plot.plot_number);
  });
}

// Portfolio totals — counts only, straight from the same readiness
// statuses already computed above; no percentages, no weighting.
// "restricted" plots are counted separately, never folded into
// "ready" (that would misrepresent data the caller isn't entitled to
// see as confirmed-clean — the same rule getPortfolioControlSummary()
// already applies to snagging-only PROJECTS, here applied per plot).
export function summarisePortfolioPlotReadiness(rows) {
  const counts = { not_ready: 0, at_risk: 0, ready: 0, handed_over: 0, restricted: 0 };
  for (const r of rows) {
    const status = r.readiness.status;
    if (status in counts) counts[status]++;
  }
  return counts;
}

// ─── Accountability & Work Queue (Priority 16) ─────────────────────
//
// "What do I need to deal with? Who am I waiting on? What's overdue?
// How long has it been outstanding? What has no owner?" — answered by
// CONNECTING ownership/due-date data that already exists (actions.
// assigned_to, snag_items.assigned_to, programme_activities.assigned_to,
// their existing due_date/planned_finish/raised_date/created_at fields)
// rather than inventing a new task/people system. Reuses the exact
// broad-query-then-group-in-memory pattern getPortfolioControlSummary()/
// getPortfolioPlotReadiness() already established — RLS on each table
// (editor-only for actions/programme_activities, member-level for
// snag_items — unchanged, re-verified this phase) is what actually
// scopes the rows returned, never a client-side filter standing in
// for security.
//
// Deliberately excludes Inspection Findings: they have no owner field
// of their own (no inspection_findings.assigned_to — confirmed absent
// on re-inspection), and this phase's own brief is explicit that the
// default assumption is NOT to add one. The existing
// Finding -> Action -> Owner model already gives a Finding an owner
// the moment a human decides it needs one; that Action already
// appears in this work queue in its own right, exactly like every
// other Action does regardless of its origin.

// Ageing — ONE reusable numeric signal layered on top of (never
// replacing) the existing overdue/dueToday/dueSoon booleans
// categoriseAction()/categoriseSnag()/categoriseProgrammeActivity()
// already compute. Per-type due-date and since-date fields are chosen
// to match each type's OWN already-established overdue definition
// exactly, never invented fresh:
//   - Actions: due_date (categoriseAction's own overdue field); when
//     absent, ages from created_at (always present).
//   - Snags: due_date (categoriseSnag's own overdue field); when
//     absent, ages from raised_date (always present — already the
//     "when this became a live issue" concept summariseSnagsForReport()
//     etc. already use, not created_at).
//   - Programme Activities: planned_finish (categoriseProgrammeActivity's
//     own overdue field — deliberately NOT forecast_finish, which
//     drives the separate forecastLate/materialForecastDelay signal);
//     when absent, ages from created_at.
// Never a live Date.now() — asOfDate is always injectable, matching
// every other date-aware function in this file.
export function computeAgeing(dueDate, sinceDate, asOfDate = todayISO()) {
  if (dueDate) {
    if (dueDate < asOfDate) return { state: "overdue", days: diffCalendarDays(asOfDate, dueDate) };
    if (dueDate === asOfDate) return { state: "due_today", days: 0 };
    return { state: "due_future", days: diffCalendarDays(dueDate, asOfDate) };
  }
  if (sinceDate) {
    return { state: "outstanding", days: diffCalendarDays(asOfDate, sinceDate) };
  }
  return { state: "unknown", days: null };
}
export const AGEING_LABEL = {
  overdue: (days) => `${days} day${days === 1 ? "" : "s"} overdue`,
  due_today: () => "Due today",
  due_future: (days) => `Due in ${days} day${days === 1 ? "" : "s"}`,
  outstanding: (days) => `${days} day${days === 1 ? "" : "s"} outstanding`,
  unknown: () => "No due date",
};
export function ageingLabel(ageing) {
  return AGEING_LABEL[ageing.state](ageing.days);
}

const WORK_ITEM_EXCLUDED_ACTION_STATUSES = ["completed", "cancelled"];
const WORK_ITEM_EXCLUDED_PROGRAMME_STATUSES = ["complete", "cancelled"];

// Every genuinely outstanding Action/Snag/Programme Activity the
// caller can see, across every project — a FIXED, small number of
// broad queries (never one per project, one per plot, or one per
// item), exactly the shape §12 of the brief requires. Only the
// project's ACTIVE programme's activities count (matching every other
// programme aggregator in this codebase — a draft programme isn't yet
// being tracked against, an archived one is retired history).
export async function getPortfolioWorkItems() {
  const [projects, { data: plots, error: plotsErr }, { data: actionRows, error: actionErr }, { data: snagRows, error: snagErr }, { data: lists, error: listsErr }, { data: progActivities, error: progErr }] = await Promise.all([
    getProjectsWithRole(),
    supabase.from("plots").select("id, project_id, plot_number"),
    supabase.from("actions").select("id, project_id, plot_id, title, status, priority, assigned_to, due_date, created_at"),
    supabase.from("snag_items").select("id, project_id, plot_id, snag_list_id, description, status, priority, assigned_to, due_date, raised_date"),
    supabase.from("snag_lists").select("id, plot_id"),
    supabase.from("programme_activities").select("id, project_id, plot_id, title, is_milestone, status, assigned_to, planned_start, planned_finish, forecast_start, forecast_finish, actual_finish, created_at, programmes(status)"),
  ]);
  if (plotsErr) throw plotsErr;
  if (actionErr) throw actionErr;
  if (snagErr) throw snagErr;
  if (listsErr) throw listsErr;
  if (progErr) throw progErr;

  const todayStr = todayISO();
  const projectById = new Map(projects.map((p) => [p.id, p]));
  const plotById = new Map((plots || []).map((p) => [p.id, p]));
  const listPlotById = new Map((lists || []).map((l) => [l.id, l.plot_id]));

  // Date-based flags (overdue/dueToday/dueSoon) come from ageing — one
  // consistent, injectable calculation shared by all three types
  // (Programme's own categoriseProgrammeActivity() has no dueToday/
  // dueSoon concept at all, so ageing is the only uniform source for
  // these across every item type). Status-based flags (blocked, high/
  // critical priority, material forecast delay) are taken directly
  // from each type's own EXISTING categorise function — reused, never
  // recomputed by hand.
  const items = [];

  for (const a of actionRows || []) {
    if (WORK_ITEM_EXCLUDED_ACTION_STATUSES.includes(a.status)) continue;
    const project = projectById.get(a.project_id);
    if (!project) continue;
    const plot = a.plot_id ? plotById.get(a.plot_id) : null;
    const cats = categoriseAction(a, todayStr);
    const ageing = computeAgeing(a.due_date, a.created_at ? a.created_at.slice(0, 10) : null, todayStr);
    items.push({
      type: "action", id: a.id, title: a.title, status: a.status, priority: a.priority,
      project_id: a.project_id, project_name: project.name, plot_id: a.plot_id || null, plot_number: plot?.plot_number || null,
      assigned_to: a.assigned_to || null,
      dueDate: a.due_date || null,
      ageing,
      flags: { overdue: ageing.state === "overdue", dueToday: ageing.state === "due_today", dueSoon: ageing.state === "due_future" && ageing.days <= DUE_SOON_DAYS, blocked: cats.blocked, highCritical: cats.highCritical },
      href: `actions.html?project=${a.project_id}`,
    });
  }

  for (const s of snagRows || []) {
    if (!isSnagOutstanding(s)) continue;
    const project = projectById.get(s.project_id);
    if (!project) continue;
    const effectivePlotId = s.plot_id || listPlotById.get(s.snag_list_id) || null;
    const plot = effectivePlotId ? plotById.get(effectivePlotId) : null;
    const cats = categoriseSnag(s, todayStr);
    const ageing = computeAgeing(s.due_date, s.raised_date, todayStr);
    items.push({
      type: "snag", id: s.id, title: s.description, status: s.status, priority: s.priority,
      project_id: s.project_id, project_name: project.name, plot_id: effectivePlotId, plot_number: plot?.plot_number || null,
      assigned_to: s.assigned_to || null,
      dueDate: s.due_date || null,
      ageing,
      flags: { overdue: ageing.state === "overdue", dueToday: ageing.state === "due_today", dueSoon: ageing.state === "due_future" && ageing.days <= DUE_SOON_DAYS, blocked: false, highCritical: cats.highPriority },
      href: `snag-list-edit.html?id=${s.snag_list_id}`,
    });
  }

  for (const p of progActivities || []) {
    if (p.programmes?.status !== "active") continue;
    if (WORK_ITEM_EXCLUDED_PROGRAMME_STATUSES.includes(p.status)) continue;
    const project = projectById.get(p.project_id);
    if (!project) continue;
    const plot = p.plot_id ? plotById.get(p.plot_id) : null;
    const cats = categoriseProgrammeActivity(p, todayStr);
    const ageing = computeAgeing(p.planned_finish, p.created_at ? p.created_at.slice(0, 10) : null, todayStr);
    items.push({
      type: "programme_activity", id: p.id, title: p.title, status: p.status, priority: null,
      project_id: p.project_id, project_name: project.name, plot_id: p.plot_id || null, plot_number: plot?.plot_number || null,
      assigned_to: p.assigned_to || null,
      dueDate: p.planned_finish || null,
      ageing,
      flags: { overdue: ageing.state === "overdue", dueToday: ageing.state === "due_today", dueSoon: ageing.state === "due_future" && ageing.days <= DUE_SOON_DAYS, blocked: false, highCritical: false, materialForecastDelay: cats.materialForecastDelay },
      href: `programme.html?project=${p.project_id}`,
    });
  }

  return items;
}

export const WORK_ITEM_TYPE_LABEL = { action: "Action", snag: "Snag", programme_activity: "Programme" };

// My Work — everything genuinely outstanding assigned to ONE specific
// user, across every project they can see. A pure filter over the
// same items every other view here shares — no separate query.
export function filterMyWorkItems(items, userId) {
  return items.filter((i) => i.assigned_to === userId);
}

// Unassigned Work — "genuinely actionable work with no owner", not
// every unowned row merely because the column allows it. An Action or
// an open Snag is inherently task-shaped — created because something
// specific needs doing — so EVERY outstanding one without an owner is
// an accountability gap. A Programme Activity is different: most
// activities are simply the plan, not yet a problem, and forcing an
// owner onto every planned task would be noise, not signal — so an
// unassigned activity is only surfaced here once it is ALREADY a real
// exception (overdue against its planned_finish, or materially late
// on forecast — both existing, already-established thresholds, never
// invented fresh for this phase).
export function filterUnassignedWorkItems(items) {
  return items.filter((i) => {
    if (i.assigned_to) return false;
    if (i.type === "programme_activity") return i.flags.overdue || i.flags.materialForecastDelay;
    return true;
  });
}

// Who Needs Chasing — one row per owner, counts only (open/overdue/
// due today/high-critical), the single oldest outstanding item's age,
// and which projects their work spans. Sorted worst-first (most
// overdue, then most open) — the same "worst first" convention this
// codebase already uses everywhere else (dashboard project list, plot
// rollup). Unassigned items never appear here — see
// filterUnassignedWorkItems() above for that, deliberately kept as a
// separate, distinct accountability signal rather than an "owner".
export function summariseOwnerAccountability(items) {
  const byOwner = new Map();
  for (const i of items) {
    if (!i.assigned_to) continue;
    if (!byOwner.has(i.assigned_to)) {
      byOwner.set(i.assigned_to, { userId: i.assigned_to, open: 0, overdue: 0, dueToday: 0, highCritical: 0, oldestDays: 0, projectIds: new Set() });
    }
    const bucket = byOwner.get(i.assigned_to);
    bucket.open++;
    if (i.flags.overdue) bucket.overdue++;
    if (i.flags.dueToday) bucket.dueToday++;
    if (i.flags.highCritical) bucket.highCritical++;
    if (i.ageing.state === "overdue" || i.ageing.state === "outstanding") {
      bucket.oldestDays = Math.max(bucket.oldestDays, i.ageing.days);
    }
    bucket.projectIds.add(i.project_id);
  }
  return [...byOwner.values()]
    .map((b) => ({ ...b, projectIds: [...b.projectIds] }))
    .sort((a, b) => b.overdue - a.overdue || b.open - a.open);
}

// A weekly report's plot tag is freetext ("5", "5,6,7") and a plot's own
// name is also freetext ("Plot 5", or just "5") — normalise both to
// their digits where possible so "Plot 5" and "5" are recognised as the
// same plot, falling back to a case-insensitive exact match for
// non-numeric plot names.
export function normalisePlotToken(s) {
  const digits = (s.match(/\d+/) || [])[0];
  return digits || s.trim().toLowerCase();
}

// A site-wide, non-numbered "plot" for civils/drainage/landscaping work
// that isn't any one house or flat. Offered alongside the real plots in
// the weekly report plot picker (see weekly-report-form.html) purely as
// a tag. It never moves a plot stage (resolvePlotTags() below and the
// database's resolve_plot_tags() both skip it); its tasks are shown as
// read-only suggestions beside the external works figure on Site
// Details instead. Matches the wording of that field.
export const EXTERNAL_WORKS_TAG = "External / Engineering Works";

// ─── Shared plot-tag parser (v69) ───────────────────────────────
// A weekly report item's plot tag is free text: "5", "Plot 5", "5,6,7",
// "22-27", "Plots 1-3", a block name ("Flats 14-19"), the site-wide
// EXTERNAL_WORKS_TAG, or something else entirely ("S278"). These rules
// are IDENTICAL to resolve_plot_tags_detail() in sql/schema.sql (which
// raises plot stages from an issued report) and are checked against the
// same case table, tests/lib/plot_tag_cases.json. Whole names and whole
// ranges only; anything unclear is skipped (and, in the database,
// logged), never guessed:
//   * split on commas; trim, lower-case, collapse spaces
//   * the tag or a part equal to a block name or EXTERNAL_WORKS_TAG -> not
//     a plot (skipped, not reported)
//   * a whole-part range "22-27" / "Plots 22-24" / "Plot 22 - Plot 24"
//     (hyphen or en dash, at most 200 apart) -> those numbers
//   * otherwise the part is one plot name
//   * names compare by plotTagKey(): a leading Plot/Flat/Unit/House/
//     Apartment/Apt/No word before a number is dropped, leading zeros are
//     dropped, "22 A" = "22a", any other text is kept whole. So "22" is
//     plot 22 only (never 22A/22B) and "block1" is not flat 1.
//   * a key with no plot -> skipped "unmatched"; the rest still applies
//   * a key with more than one plot -> "ambiguous": the WHOLE tag is skipped
const TAG_SPACE = (x) => String(x ?? "").replace(/^\s+|\s+$/g, "").replace(/\s+/g, " ").toLowerCase();
const PLOT_RANGE_RE = /^(?:(?:plots?|flats?|units?|houses?) ?)?([0-9]{1,6}) ?[-–] ?(?:(?:plots?|flats?|units?|houses?) ?)?([0-9]{1,6})$/;
export function plotTagKey(s) {
  let t = TAG_SPACE(s);
  if (/^(plots?|flats?|units?|houses?|apartments?|apt|no)\.? ?#? ?[0-9]/.test(t)) {
    t = t.replace(/^(plots?|flats?|units?|houses?|apartments?|apt|no)\.? ?#? ?/, "");
  }
  t = t.replace(/^0+([0-9])/, "$1").replace(/^([0-9]+) ([a-z])$/, "$1$2");
  return t === "" ? null : t;
}

// plots: [{ id, plot_number }]; blockNames: the site's block names.
// Returns { ids (matching plot ids, in plot order), skipped: [{ token, reason }] }.
export function resolvePlotTagsDetailed(tag, plots, blockNames = []) {
  const none = { ids: [], skipped: [] };
  if (tag === null || tag === undefined) return none;
  const external = TAG_SPACE(EXTERNAL_WORKS_TAG);
  const whole = TAG_SPACE(tag);
  const blocks = new Set((blockNames || []).map((b) => TAG_SPACE(b)));
  if (!whole || whole === external || blocks.has(whole)) return none;
  const byKey = new Map();
  (plots || []).forEach((p) => {
    const k = plotTagKey(p.plot_number);
    if (k === null) return;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(p.id);
  });
  const found = new Set();
  const skipped = [];
  let ambiguous = false;
  String(tag).split(",").forEach((raw) => {
    const low = TAG_SPACE(raw);
    if (!low || low === external || blocks.has(low)) return;
    const m = low.match(PLOT_RANGE_RE);
    let keys;
    if (m) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      if (Math.abs(b - a) > 200) { skipped.push({ token: low, reason: "range_too_wide" }); return; }
      keys = [];
      for (let n = Math.min(a, b); n <= Math.max(a, b); n++) keys.push(String(n));
    } else {
      keys = [plotTagKey(low)];
    }
    keys.forEach((k) => {
      if (k === null) return;
      const hits = byKey.get(k) || [];
      if (!hits.length) skipped.push({ token: k, reason: "unmatched" });
      else if (hits.length > 1) { ambiguous = true; skipped.push({ token: k, reason: "ambiguous" }); }
      else found.add(hits[0]);
    });
  });
  const dedupe = (list) => list.filter((x, i) => list.findIndex((y) => y.token === x.token && y.reason === x.reason) === i);
  if (ambiguous) return { ids: [], skipped: dedupe(skipped) };
  return { ids: (plots || []).filter((p) => found.has(p.id)).map((p) => p.id), skipped: dedupe(skipped) };
}

export function resolvePlotTags(tag, plots, blockNames = []) {
  return resolvePlotTagsDetailed(tag, plots, blockNames).ids;
}

// ─── Plot progress: automatic vs manual (v69) ───────────────────
// plots.progress_pct = GREATEST(progress_override, progress_calculated),
// kept by the database. "Manual" while an override is above the
// calculated figure; the database drops the override by itself once
// the stages catch up.
export function plotProgressMode(plot) {
  const override = plot?.progress_override;
  if (override === null || override === undefined) return "auto";
  return Number(override) > Number(plot?.progress_calculated || 0) ? "manual" : "auto";
}

export const PLOT_STAGE_SOURCE_LABEL = {
  plot_page: "Plot page",
  report: "Weekly report",
  migration: "Old grid",
  backfill: "Past report",
};

// ─── Block progress (v75) ────────────────────────────────────────
// Mirrors the plot mechanic exactly: blocks.progress_pct =
// GREATEST(progress_override, progress_calculated), kept by the
// database from block_milestones — the shell-only stage subset
// (house_default_applicable AND NOT flat_default_applicable), applied
// once to the block rather than per flat.
export function blockProgressMode(block) {
  const override = block?.progress_override;
  if (override === null || override === undefined) return "auto";
  return Number(override) > Number(block?.progress_calculated || 0) ? "manual" : "auto";
}

// PR2 (make the figures agree): this used to say "Go-live backfill"
// for exactly the same kind of event PLOT_STAGE_SOURCE_LABEL above
// calls "Old grid" — the one-off data migration when this app first
// went live, scoped to a block instead of a plot. Same wording now,
// so the two tables' own stage-source tags never read as two
// different things for the one event.
export const BLOCK_STAGE_SOURCE_LABEL = {
  block_page: "Block page",
  report: "Weekly report",
  migration: "Old grid",
  backfill: "Past report",
};

// resolve_block_tags()'s JS twin (same convention as resolvePlotTags()'s
// own twin of resolve_plot_tags_detail() — both checked against the same
// shape of normalisation, no range support since blocks aren't numbered
// the way plots are: a tag is either one exact block name or it isn't).
export function resolveBlockTags(tag, blockNames) {
  if (tag === null || tag === undefined) return [];
  const external = TAG_SPACE(EXTERNAL_WORKS_TAG);
  const byName = new Map((blockNames || []).map((b) => [TAG_SPACE(b.block_name ?? b), b.id ?? b]));
  const found = [];
  String(tag).split(",").forEach((raw) => {
    const low = TAG_SPACE(raw);
    if (!low || low === external) return;
    if (byName.has(low)) found.push(byName.get(low));
  });
  return found;
}

// PR2 (make the figures agree): "plots" meant two different things on
// two different pages — one page's plot count included every flat
// inside every block (a flat IS a plots row, block_id set — see
// buildPlotGroups()'s own comment), another counted only standalone
// houses (block_id null) and showed its block count separately. A
// 22-flat, zero-standalone-house block site genuinely read as "22
// plots" on one page and "0 plots, 1 block" on the other — both
// correct for what each counted, neither explaining the other. Takes
// the same shape every page already has (plots/blocks arrays with
// each plot's own block_id) and returns one wording every page can
// show, so "plots" never silently means two different things again.
export function siteUnitsSummaryFromCounts(standalone, flats, blockCount) {
  const total = (standalone || 0) + (flats || 0);
  if (!blockCount) return `${total} plot${total === 1 ? "" : "s"}`;
  if (!standalone) return `${total} unit${total === 1 ? "" : "s"} (${blockCount} block${blockCount === 1 ? "" : "s"})`;
  return `${standalone} standalone plot${standalone === 1 ? "" : "s"} + ${flats} flat${flats === 1 ? "" : "s"} in ${blockCount} block${blockCount === 1 ? "" : "s"}`;
}

export function siteUnitsSummary(plots, blocks) {
  const standalone = (plots || []).filter((p) => !p.block_id).length;
  const flats = (plots || []).length - standalone;
  const blockCount = typeof blocks === "number" ? blocks : (blocks || []).length;
  return siteUnitsSummaryFromCounts(standalone, flats, blockCount);
}

// ─── External works (v69) ───────────────────────────────────────
// The figure is never set automatically. Stale when the site isn't
// complete and nothing has been noted for more than 21 days.
export const EXTERNAL_WORKS_STALE_DAYS = 21;

// One line on the first monthly report after a site's go-live (v69).
export const MONTHLY_PROGRESS_BASIS_NOTE = "From this report, site progress is worked out from each plot's build stages (raised by weekly reports). Plots taken over mid-build keep their previous figure as a manual starting point until the stages catch up.";

// Stale only applies once the site's share has been set at least once
// (external_works_share_set_at); before that "Share not set" is the only flag.
export function externalWorksStale(project, now = new Date()) {
  if (!project || project.status === "complete") return false;
  if (!project.external_works_share_set_at) return false;
  const last = project.external_works_updated_at || project.external_works_share_set_at;
  return now.getTime() - new Date(last).getTime() > EXTERNAL_WORKS_STALE_DAYS * 86400000;
}

// Who made a history change. The database stores a display name
// (changed_by_name), never an email. System actions read "Automatic".
export const HISTORY_ACTOR_FALLBACK = "A team member";
export function historyActorName(row) {
  if (!row) return HISTORY_ACTOR_FALLBACK;
  if (row.action === "superseded" || row.action === "carried_over") return "Automatic";
  const name = typeof row.changed_by_name === "string" ? row.changed_by_name.trim() : "";
  return name && !name.includes("@") ? name : HISTORY_ACTOR_FALLBACK;
}

// Package shares are relative weights; this is each one's share of the
// external works as a percentage of the live packages' total.
export function normalisedPackageShare(pkg, packages) {
  const total = (packages || []).reduce((sum, p) => sum + (Number(p.share) || 0), 0);
  if (!total) return 0;
  return Math.round(((Number(pkg?.share) || 0) / total) * 1000) / 10;
}

export function externalWorksShareSet(project) {
  return project?.external_works_share !== null && project?.external_works_share !== undefined;
}

// Read-only suggestions for Site Details: every weekly report task
// tagged EXTERNAL_WORKS_TAG, grouped under the package whose report
// stages include the task's stage, else under "unassigned". Nothing
// here is ever written anywhere.
// reports: [{ week_ending, progress_items }]; packages: [{ id, name, report_stages }]
export function externalWorksSuggestions(reports, packages = []) {
  const byPackage = new Map((packages || []).map((p) => [p.id, []]));
  const unassigned = [];
  const stageToPackage = new Map();
  (packages || []).forEach((p) => (p.report_stages || []).forEach((st) => { if (!stageToPackage.has(st)) stageToPackage.set(st, p.id); }));
  const external = EXTERNAL_WORKS_TAG.toLowerCase();
  (reports || []).forEach((r) => {
    (Array.isArray(r.progress_items) ? r.progress_items : []).forEach((item) => {
      if (!item || typeof item !== "object" || !item.plot) return;
      if (String(item.plot).replace(/^ +| +$/g, "").toLowerCase() !== external) return;
      const entry = {
        week_ending: r.week_ending || null,
        stage: item.milestone || "",
        text: item.text || "",
        percent: typeof item.percent === "number" ? item.percent : Number(item.percent) || 0,
      };
      const pkg = stageToPackage.get(entry.stage);
      if (pkg) byPackage.get(pkg).push(entry);
      else unassigned.push(entry);
    });
  });
  const sortDesc = (a, b) => String(b.week_ending || "").localeCompare(String(a.week_ending || ""));
  byPackage.forEach((list) => list.sort(sortDesc));
  unassigned.sort(sortDesc);
  return { byPackage, unassigned };
}

// Which BUILD_MILESTONES entries make up each standalone-house quality
// gate. Used only to auto-ADVANCE a gate once every milestone in its
// group is logged at 100% against that plot — never to downgrade one,
// and never to set Approved, which always stays a human decision on the
// plot's own page. Flats and block-level gates use different milestone
// sets not covered here.
const GATE_MILESTONES = {
  substructure_drainage: ["Groundworks", "Foundations (Foots)", "Drainage (Below Ground)", "Slab Pour / Oversite"],
  frame_watertight: ["Timber Frame Erect", "Brick & Block Superstructure", "Scaffold Erect", "Roofing", "Windows & External Doors", "Scaffold Drop", "Render", "Cladding / External Finishes"],
  pre_plaster_first_fix: ["1st Fix – Carpentry", "1st Fix – Electrical", "1st Fix – Plumbing & Heating", "1st Fix – Gas", "Plastering / Drylining"],
  pre_handover_pc: ["2nd Fix – Carpentry", "2nd Fix – Electrical", "2nd Fix – Plumbing & Heating", "Kitchen Fit", "Bathroom Fit", "Painting & Decorating", "Flooring", "Testing & Commissioning", "Snagging", "Handover / Practical Completion"],
};

// Call after saving a weekly report, passing the report's own
// progress_items. Advances a house plot's quality gate to "Under
// Review" once every milestone that makes it up has been logged at
// 100% against that plot (highest % ever, across the project's whole
// weekly report history) — a gate already Under Review, Approved, or
// marked N/A is left untouched, and nothing is ever auto-approved or
// downgraded. Plot tags go through resolvePlotTags() (the same parser
// the database uses to raise plot stages), so "22-27" counts for every
// plot from 22 to 27 and block names / External tags count for none.
// Only checks plots actually tagged in `progressItems`, since that's
// the only data this particular save could have changed. Returns the
// number of gates advanced.
export async function syncGateStatusFromMilestones(projectId, progressItems) {
  const items = (progressItems || []).filter((item) => item && item.plot && item.milestone);
  if (!items.length) return 0;

  const [{ data: plots }, { data: blocks }, { data: reports }] = await Promise.all([
    supabase.from("plots").select("id, plot_number").eq("project_id", projectId).is("block_id", null),
    supabase.from("blocks").select("block_name").eq("project_id", projectId),
    supabase.from("weekly_reports").select("progress_items").eq("project_id", projectId),
  ]);
  const housePlots = plots || [];
  const blockNames = (blocks || []).map((b) => b.block_name);

  const taggedIds = new Set();
  items.forEach((item) => resolvePlotTags(item.plot, housePlots, blockNames).forEach((id) => taggedIds.add(id)));
  if (!taggedIds.size) return 0;
  const relevantPlots = housePlots.filter((p) => taggedIds.has(p.id));

  const completionByPlotId = new Map(relevantPlots.map((p) => [p.id, new Map()]));
  (reports || []).forEach((r) => {
    (Array.isArray(r.progress_items) ? r.progress_items : []).forEach((item) => {
      if (typeof item === "string" || !item || !item.milestone || !BUILD_MILESTONES.includes(item.milestone) || !item.plot) return;
      const percent = typeof item.percent === "number" ? item.percent : 0;
      resolvePlotTags(item.plot, relevantPlots, blockNames).forEach((plotId) => {
        const m = completionByPlotId.get(plotId);
        if (!m) return;
        if (!m.has(item.milestone) || percent > m.get(item.milestone)) m.set(item.milestone, percent);
      });
    });
  });

  const { data: gates } = await supabase
    .from("quality_gates")
    .select("id, plot_id, gate_key, status")
    .in("plot_id", relevantPlots.map((p) => p.id));

  const toAdvance = (gates || [])
    .filter((gate) => {
      const milestones = GATE_MILESTONES[gate.gate_key];
      if (!milestones) return false;
      if (gate.status !== "not_started" && gate.status !== "in_progress") return false;
      const completion = completionByPlotId.get(gate.plot_id);
      if (!completion) return false;
      return milestones.every((m) => (completion.get(m) || 0) >= 100);
    })
    .map((gate) => gate.id);

  if (toAdvance.length) {
    await supabase.from("quality_gates").update({ status: "under_review" }).in("id", toAdvance);
  }
  return toAdvance.length;
}

// Tops a project up to `totalPlots` plots, naming any it creates
// "Plot 1", "Plot 2", … and skipping any of those exact names that
// already exist (case-insensitively) — so re-running this after some
// plots already exist only fills the gaps, it never creates duplicates.
// Each new plot row fires the existing seed_plot_defaults() DB trigger,
// which gives it its own quality gates, handover documents, and snag
// list automatically — nothing extra to wire up here. Purely a plot
// count target, unrelated to Actual Progress (which is the average of
// however many plots actually exist, not this target).
export async function generateMissingPlots(projectId, totalPlots) {
  const { data: existing } = await supabase.from("plots").select("plot_number").eq("project_id", projectId);
  const existingNames = new Set((existing || []).map((p) => p.plot_number.trim().toLowerCase()));

  const { data: { user } } = await supabase.auth.getUser();
  const toCreate = [];
  for (let i = 1; i <= totalPlots; i++) {
    const name = `Plot ${i}`;
    if (!existingNames.has(name.toLowerCase())) {
      toCreate.push({ project_id: projectId, plot_number: name, created_by: user.id });
    }
  }
  if (!toCreate.length) return 0;

  const { error } = await supabase.from("plots").insert(toCreate);
  if (error) throw error;
  return toCreate.length;
}

// Parses a flexible flat/plot number spec into an ordered list of
// individual names, each kept exactly as typed — a bare "23" becomes
// plot_number "23", not forced into "Flat 23" or "Plot 23", since a
// block of flats is often numbered to continue the whole site's own
// plot numbering rather than restart at 1. Supports comma-separated
// lists ("23,25,28A") and numeric ranges ("23-30", inclusive, either
// direction); anything that isn't a pure numeric range is kept as its
// own literal entry.
export function parseFlatNumberSpec(spec) {
  const names = [];
  (spec || "").split(",").map((s) => s.trim()).filter(Boolean).forEach((segment) => {
    const rangeMatch = segment.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      const step = start <= end ? 1 : -1;
      for (let i = start; step > 0 ? i <= end : i >= end; i += step) names.push(String(i));
    } else {
      names.push(segment);
    }
  });
  return names;
}

// Creates flats in a block from a number spec (see parseFlatNumberSpec
// above) rather than a plain count, so a block's flats can carry
// whatever plot numbers the site actually uses for them — skips any
// name that already exists on this block (case-insensitively), so
// re-running this after some flats already exist only fills the gaps.
// Each new row gets the project_id (flats are plots under the hood)
// plus this block's id, so seed_plot_defaults() seeds it with the
// reduced flat gate/document set instead of the full house set.
// Returns the created plot rows (not just a count), so a caller adding
// exactly one flat can jump straight to its detail page.
export async function generateFlatsFromSpec(projectId, blockId, spec) {
  const names = parseFlatNumberSpec(spec);
  if (!names.length) return [];

  const { data: existing } = await supabase.from("plots").select("plot_number").eq("block_id", blockId);
  const existingNames = new Set((existing || []).map((p) => p.plot_number.trim().toLowerCase()));

  const { data: { user } } = await supabase.auth.getUser();
  const seen = new Set();
  const toCreate = [];
  names.forEach((name) => {
    const key = name.toLowerCase();
    if (existingNames.has(key) || seen.has(key)) return;
    seen.add(key);
    toCreate.push({ project_id: projectId, block_id: blockId, plot_number: name, created_by: user.id });
  });
  if (!toCreate.length) return [];

  const { data, error } = await supabase.from("plots").insert(toCreate).select();
  if (error) throw error;
  return data || [];
}

// ─── Weather auto-fill (postcodes.io + Open-Meteo) ───────────────
// Leaving a day blank still means "nothing to report" — "Dry" is here
// for when you want that explicitly on record (e.g. confirming a day
// was checked and clear), not because every day needs a condition set.
export const WEATHER_CONDITIONS = ["Dry", "Light Rain", "Heavy Rain", "Snow / Ice"];

// Geocodes a UK postcode via postcodes.io (free, no API key). Returns
// { latitude, longitude } or null if the postcode isn't found or the
// lookup fails for any reason — callers should treat a null result as
// "skip weather auto-fill for this site", never as a hard error.
export async function geocodePostcode(postcode) {
  if (!postcode || !postcode.trim()) return null;
  try {
    const res = await fetch(`https://api.postcodes.io/postcodes/${encodeURIComponent(postcode.trim())}`);
    if (!res.ok) return null;
    const json = await res.json();
    if (!json.result) return null;
    return { latitude: json.result.latitude, longitude: json.result.longitude };
  } catch {
    return null;
  }
}

// v102: judged on SITE hours only (08:00-17:00), never the worst
// moment across the whole 24h day — an overnight shower long finished
// by 08:00 must never mark a working day wet. Snow or frost wins
// outright regardless of how little rain also fell that day; otherwise
// the rain thresholds decide; a day with neither is explicitly "Dry" —
// a real fill, not "nothing to report" (the old WMO-daily-code version
// could only ever fill rain/snow, never Dry, since a clear WMO code
// mapped to "" and was skipped).
export const WEATHER_SITE_START_HOUR = 8;
export const WEATHER_SITE_END_HOUR = 17; // exclusive: site hours are 08:00 up to (not including) 17:00 — hourly indices 8..16 inclusive.
const WEATHER_HEAVY_RAIN_MM = 4;
const WEATHER_LIGHT_RAIN_MM = 0.5;
const WEATHER_FROST_MAX_C = 0;

function siteHourLabel(hour) {
  if (hour === 0) return "12am";
  if (hour === 12) return "12pm";
  return hour < 12 ? `${hour}am` : `${hour - 12}pm`;
}
const WEATHER_SITE_HOURS_LABEL = `${siteHourLabel(WEATHER_SITE_START_HOUR)}-${siteHourLabel(WEATHER_SITE_END_HOUR)}`;

function conditionFromSiteHours({ rainMm, snowSum, minTemp }) {
  if (snowSum > 0 || (Number.isFinite(minTemp) && minTemp <= WEATHER_FROST_MAX_C)) return "Snow / Ice";
  if (rainMm >= WEATHER_HEAVY_RAIN_MM) return "Heavy Rain";
  if (rainMm >= WEATHER_LIGHT_RAIN_MM) return "Light Rain";
  return "Dry";
}

// Europe/London's own calendar date for "now" — deliberately NOT
// todayISO() above, which reads the CALLER's own local timezone (right
// for a form field a UK user is filling in; wrong here, where "has
// this day already finished" must mean the SITE's own timezone, not
// whatever zone a CI runner or a travelling PM's laptop happens to be
// in).
export function londonTodayISO(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const map = {};
  parts.forEach((p) => { map[p.type] = p.value; });
  return `${map.year}-${map.month}-${map.day}`;
}

// Fetches each already-FINISHED day's weather condition + a short
// evidence string for a lat/long + date range from Open-Meteo's
// forecast API (free, no key — it blends recent history and forecast
// in one call, which covers the "this week" / "last week" range weekly
// reports actually need). Pulls HOURLY precipitation/snowfall/
// temperature/wind-gust series (never the single daily "worst code
// over 24h" the old version used) and aggregates each day's own site
// hours only. A day that hasn't finished yet (today or later, Europe/
// London) is left out of the result entirely — its forecast can still
// change, so it must stay blank until a later refresh re-runs this
// once that day is actually over. Returns a Map of date -> {condition,
// evidence}, or an empty Map on any failure (network, no data for the
// range, etc.) — callers must treat that as "no auto-fill available
// this time", never as a blocking error.
export async function fetchWeatherConditions(latitude, longitude, startDate, endDate, todayISODate) {
  if (latitude == null || longitude == null) return new Map();
  try {
    const today = todayISODate || londonTodayISO();
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}&start_date=${startDate}&end_date=${endDate}&hourly=precipitation,snowfall,temperature_2m,wind_gusts_10m&wind_speed_unit=ms&timezone=Europe%2FLondon`;
    const res = await fetch(url);
    if (!res.ok) return new Map();
    const json = await res.json();
    const hourly = json.hourly;
    if (!hourly || !Array.isArray(hourly.time)) return new Map();

    const byDate = new Map();
    hourly.time.forEach((ts, i) => {
      const [date, time] = String(ts).split("T");
      if (!date || date >= today) return;
      const hour = Number(time?.slice(0, 2));
      if (!(hour >= WEATHER_SITE_START_HOUR && hour < WEATHER_SITE_END_HOUR)) return;
      if (!byDate.has(date)) byDate.set(date, { rainMm: 0, snowSum: 0, minTemp: Infinity, maxGust: 0 });
      const day = byDate.get(date);
      day.rainMm += Number(hourly.precipitation?.[i]) || 0;
      day.snowSum += Number(hourly.snowfall?.[i]) || 0;
      const temp = Number(hourly.temperature_2m?.[i]);
      if (Number.isFinite(temp)) day.minTemp = Math.min(day.minTemp, temp);
      const gust = Number(hourly.wind_gusts_10m?.[i]);
      if (Number.isFinite(gust)) day.maxGust = Math.max(day.maxGust, gust);
    });

    const result = new Map();
    byDate.forEach((day, date) => {
      const condition = conditionFromSiteHours(day);
      // v103: gusts in m/s (wind_speed_unit=ms on the request above) —
      // wind is evidence only, never a condition input (see
      // conditionFromSiteHours() above, which never reads maxGust).
      const evidence = `${day.rainMm.toFixed(1)} mm ${WEATHER_SITE_HOURS_LABEL}, gusts ${Math.round(day.maxGust)} m/s, min ${Math.round(day.minTemp)}°C`;
      result.set(date, { condition, evidence });
    });
    return result;
  } catch {
    return new Map();
  }
}

// The one 33-stage list (v69), shared by the weekly report dropdown and
// the plot page grid. MUST stay identical (keys, names, order, house/flat
// N/A defaults) to public.progress_stages in sql/schema.sql — the
// database resolves report stages by these exact names (en dashes
// included); tests/frontend/progress_stages_parity.test.mjs checks it.
// "Other" still lets you type anything not listed (it feeds no stage).
export const PROGRESS_STAGES = [
  { key: "st_site_setup", name: "Site Set-Up / Enabling Works", house: false, flat: false },
  { key: "st_groundworks", name: "Groundworks", house: true, flat: false },
  { key: "st_foundations", name: "Foundations (Foots)", house: true, flat: false },
  { key: "st_drainage", name: "Drainage (Below Ground)", house: true, flat: false },
  { key: "st_slab", name: "Slab Pour / Oversite", house: true, flat: false },
  { key: "st_timber_frame", name: "Timber Frame Erect", house: true, flat: false },
  { key: "st_brick_block", name: "Brick & Block Superstructure", house: true, flat: false },
  { key: "st_scaffold_erect", name: "Scaffold Erect", house: true, flat: false },
  { key: "st_roofing", name: "Roofing", house: true, flat: false },
  { key: "st_windows_doors", name: "Windows & External Doors", house: true, flat: false },
  { key: "st_scaffold_drop", name: "Scaffold Drop", house: true, flat: false },
  { key: "st_render", name: "Render", house: true, flat: false },
  { key: "st_cladding", name: "Cladding / External Finishes", house: true, flat: false },
  { key: "st_1fix_carpentry", name: "1st Fix – Carpentry", house: true, flat: true },
  { key: "st_1fix_electrical", name: "1st Fix – Electrical", house: true, flat: true },
  { key: "st_1fix_plumbing", name: "1st Fix – Plumbing & Heating", house: true, flat: true },
  { key: "st_1fix_gas", name: "1st Fix – Gas", house: true, flat: false },
  { key: "st_plaster_dryline", name: "Plastering / Drylining", house: true, flat: true },
  { key: "st_2fix_carpentry", name: "2nd Fix – Carpentry", house: true, flat: true },
  { key: "st_2fix_electrical", name: "2nd Fix – Electrical", house: true, flat: true },
  { key: "st_2fix_plumbing", name: "2nd Fix – Plumbing & Heating", house: true, flat: true },
  { key: "st_carpentry_finals", name: "Carpentry Finals", house: true, flat: true },
  { key: "st_kitchen", name: "Kitchen Fit", house: true, flat: true },
  { key: "st_bathroom", name: "Bathroom Fit", house: true, flat: true },
  { key: "st_decorating", name: "Painting & Decorating", house: true, flat: true },
  { key: "st_flooring", name: "Flooring", house: true, flat: true },
  { key: "st_mastic", name: "Mastic", house: true, flat: true },
  { key: "st_pv", name: "Solar Panels (PV)", house: true, flat: false },
  { key: "st_external_works", name: "External Works / Landscaping", house: false, flat: false },
  { key: "st_testing", name: "Testing & Commissioning", house: true, flat: true },
  { key: "st_clean", name: "Clean", house: true, flat: true },
  { key: "st_snagging", name: "Snagging", house: true, flat: true },
  { key: "st_handover", name: "Handover / Practical Completion", house: true, flat: true },
];
export const BUILD_MILESTONES = PROGRESS_STAGES.map((s) => s.name);
const MILESTONE_CUSTOM_VALUE = "__custom__";

// ─── H&S Audits ─────────────────────────────────────────────────
// A condensed checklist covering the areas a UK residential site H&S
// audit typically checks — trimmed from a fuller ~80-item third-party
// SHE inspection template down to the items most sites actually need
// to see on a monthly walk-round. Each internal audit gets one
// hs_audit_items row per entry here (section + item_name copied in as
// plain text at creation time, not a foreign key back to this list,
// so editing this constant later never rewrites the wording of an
// already-completed audit).
export const HS_CHECKLIST = [
  { section: "Statutory Documentation", item: "Health & Safety Policy" },
  { section: "Statutory Documentation", item: "Construction Phase Plan" },
  { section: "Statutory Documentation", item: "Site Induction Records" },
  { section: "Statutory Documentation", item: "Risk Assessments" },
  { section: "Statutory Documentation", item: "Method Statements" },
  { section: "Statutory Documentation", item: "F10 Notification" },
  { section: "Statutory Documentation", item: "Insurances" },
  { section: "Statutory Documentation", item: "Plant Inspection Records" },
  { section: "Statutory Documentation", item: "Scaffold Inspection Records" },
  { section: "Statutory Documentation", item: "LOLER / Lifting Equipment Inspections" },
  { section: "General Requirements", item: "Welfare Facilities" },
  { section: "General Requirements", item: "PPE" },
  { section: "General Requirements", item: "Operative Competencies / CSCS" },
  { section: "General Requirements", item: "First Aid Provisions" },
  { section: "General Requirements", item: "Fire Fighting Provisions" },
  { section: "General Requirements", item: "Emergency Procedures" },
  { section: "General Requirements", item: "Site Security" },
  { section: "General Requirements", item: "Walkways / Access Routes" },
  { section: "General Requirements", item: "Traffic Management" },
  { section: "General Requirements", item: "Site Signage" },
  { section: "Site Based Hazards", item: "Working at Height" },
  { section: "Site Based Hazards", item: "Scaffolding" },
  { section: "Site Based Hazards", item: "Ladders" },
  { section: "Site Based Hazards", item: "Excavations" },
  { section: "Site Based Hazards", item: "Plant Operation" },
  { section: "Site Based Hazards", item: "Use of Hand Tools" },
  { section: "Site Based Hazards", item: "Materials Handling" },
  { section: "Site Based Hazards", item: "Storage of Materials" },
  { section: "Site Based Hazards", item: "Housekeeping" },
  { section: "Site Based Hazards", item: "Noise" },
  { section: "Site Based Hazards", item: "Hazardous Substances (COSHH)" },
  { section: "Site Based Hazards", item: "Structural Safety" },
  { section: "Environmental", item: "Emissions to Air" },
  { section: "Environmental", item: "Spill Kits" },
  { section: "Environmental", item: "Waste Storage" },
  { section: "Environmental", item: "Hazardous Waste" },
  { section: "Environmental", item: "Water Courses" },
  { section: "Environmental", item: "Protected Species / Ecology" },
];

export const HS_STATUS_LABEL = { compliant: "Compliant", non_compliant: "Non-Compliant", na: "N/A", good_practice: "Good Practice" };
export const HS_STATUS_BADGE = { compliant: "badge-green", non_compliant: "badge-red", na: "badge-grey", good_practice: "badge-blue" };

// The traffic-light rating for a Non-Compliant item — how serious that
// particular issue is, separate from (and only meaningful alongside)
// its Compliant/Non-Compliant/N/A/Good Practice status above.
export const HS_SEVERITY_LABEL = { low: "Low", medium: "Medium", high: "High" };
export const HS_SEVERITY_BADGE = { low: "badge-green", medium: "badge-amber", high: "badge-red" };

// Score % excludes N/A items from both sides of the fraction, same rule
// as the quality-gates approved ratio — marking something N/A can only
// help a site's score, never hold it back. flaggedCount is just the
// Non-Compliant count, shown alongside the score rather than folded
// into it.
export function hsAuditScore(items) {
  const applicable = (items || []).filter((i) => i.status !== "na");
  const passing = applicable.filter((i) => i.status === "compliant" || i.status === "good_practice").length;
  const flaggedCount = applicable.filter((i) => i.status === "non_compliant").length;
  const scorePct = applicable.length ? Math.round((passing / applicable.length) * 1000) / 10 : null;
  return { scorePct, flaggedCount, applicableCount: applicable.length };
}

// ─── Itemised list editor ────────────────────────────────────────
// Mounts an add/edit/delete list UI into `container`. Each item is
// { id, plot, text } — plot is an optional tag (e.g. "Plot 4"), shown
// alongside the item text. `id` is stable across saves (and across
// reports, when an item is carried forward — see weekly-report-form.html)
// so items can be matched by identity rather than text. Plain-string
// items (from before plot numbers existed) are normalised into
// { id, plot: "", text }.
// Pass { withPercent: true } to add a 0-100 "% complete" field to every
// item (used for progress items; next-week items don't have one).
// Pass { withMilestone: true } to add a build-stage dropdown (from
// BUILD_MILESTONES, plus a free-text "Other" option) to every item.
// Pass { plotOptions: [...] } (a project's plot numbers) to turn the plot
// field from freetext into a multi-select — still stored as the same
// comma-joined string ("Plot 5, Plot 6") the rest of the app already
// expects (resolvePlotTags() splits on commas), so this
// is a pure UI change with no data-shape migration. Falls back to the
// plain text input when omitted/empty.
// Pass { withVerification: true } to add a Clerk of Works "Quality
// Verification & Notes" field to every item (e.g. "Pre-plaster check
// signed off") — used for progress items only, so a report reads as a
// verified works audit rather than just a contractor-reported %.
// Calls onChange(items) whenever the list changes. Returns { getItems }.
export function mountItemListEditor(container, initialItems, onChange, { withPercent = false, withMilestone = false, withVerification = false, plotOptions = [] } = {}) {
  // programme_activity_id (v93) — set only when an item was added from
  // the programme activity picker (weekly-report-form.html), traced
  // back to the programme_activities row it came from. Passed through
  // unconditionally (not gated by any withX flag — it's pure data, not
  // a UI field) so a freetext item simply carries null and manual
  // edits (which spread `...items[i]` below) never drop it.
  function normalise(item) {
    if (typeof item === "string") {
      return { id: crypto.randomUUID(), plot: "", text: item, programme_activity_id: null, ...(withPercent ? { percent: 0 } : {}), ...(withMilestone ? { milestone: "" } : {}), ...(withVerification ? { verification_notes: "" } : {}) };
    }
    return {
      id: item.id || crypto.randomUUID(),
      plot: item.plot || "",
      text: item.text || "",
      programme_activity_id: item.programme_activity_id || null,
      ...(withPercent ? { percent: typeof item.percent === "number" ? item.percent : 0 } : {}),
      ...(withMilestone ? { milestone: item.milestone || "" } : {}),
      ...(withVerification ? { verification_notes: item.verification_notes || "" } : {}),
    };
  }
  let items = (initialItems || []).map(normalise);
  let editingIndex = null;

  function percentBadge(percent) {
    if (!withPercent) return "";
    const cls = percent >= 100 ? "badge-green" : percent > 0 ? "badge-amber" : "badge-grey";
    return `<span class="badge ${cls}" style="flex:0 0 auto;">${percent}%</span>`;
  }

  // Renders a milestone <select> + a companion free-text input that only
  // shows when "Other" is picked. `attrs` distinguishes the always-present
  // add-row instance (ids) from the single edit-row instance (classes).
  function milestoneFieldHtml(attrs, currentValue) {
    if (!withMilestone) return "";
    const isCustom = currentValue && !BUILD_MILESTONES.includes(currentValue);
    return `
      <select ${attrs.select} style="flex:0 0 190px;">
        <option value="">Milestone (optional)</option>
        ${BUILD_MILESTONES.map((m) => `<option value="${escapeHtml(m)}" ${currentValue === m ? "selected" : ""}>${escapeHtml(m)}</option>`).join("")}
        <option value="${MILESTONE_CUSTOM_VALUE}" ${isCustom ? "selected" : ""}>Other (type your own)…</option>
      </select>
      <input type="text" ${attrs.custom} placeholder="Custom milestone" value="${isCustom ? escapeHtml(currentValue) : ""}" style="flex:0 0 160px; display:${isCustom ? "inline-block" : "none"};">
    `;
  }

  function readMilestone(selectEl, customEl) {
    if (!selectEl) return "";
    return selectEl.value === MILESTONE_CUSTOM_VALUE ? customEl.value.trim() : selectEl.value;
  }

  // Multi-select plot picker, falling back to a plain text input when no
  // plotOptions were supplied. Any plot name already on the item that
  // isn't in plotOptions (e.g. typed freetext from before this existed,
  // or a plot since renamed/deleted) is kept as a selected option too,
  // so editing an old item never silently drops it.
  function plotFieldHtml(attrs, currentValue) {
    if (!plotOptions.length) {
      return `<input type="text" ${attrs.plot} placeholder="Plot (optional)" value="${escapeHtml(currentValue)}">`;
    }
    const currentNames = currentValue.split(",").map((s) => s.trim()).filter(Boolean);
    const allOptions = [...new Set([...plotOptions, ...currentNames])];
    return `
      <select ${attrs.plot} multiple size="4" style="flex:0 0 150px;">
        ${allOptions.map((name) => `<option value="${escapeHtml(name)}" ${currentNames.includes(name) ? "selected" : ""}>${escapeHtml(name)}</option>`).join("")}
      </select>
    `;
  }

  function readPlot(el) {
    if (!plotOptions.length) return el.value.trim();
    return Array.from(el.selectedOptions).map((o) => o.value).join(", ");
  }

  function render() {
    container.innerHTML = `
      <ul class="item-list">
        ${items.map((item, i) => editingIndex === i ? `
          <li class="item-row editing">
            ${plotFieldHtml({ plot: 'class="item-edit-plot"' }, item.plot)}
            ${milestoneFieldHtml({ select: 'class="item-edit-milestone"', custom: 'class="item-edit-milestone-custom"' }, item.milestone || "")}
            <input type="text" class="item-edit-input" placeholder="Item (optional if milestone set)" value="${escapeHtml(item.text)}">
            ${withPercent ? `<input type="number" class="item-edit-percent" min="0" max="100" step="5" placeholder="%" value="${item.percent}" style="flex:0 0 80px;">` : ""}
            ${withVerification ? `<input type="text" class="item-edit-verification" placeholder="CoW quality verification &amp; notes" value="${escapeHtml(item.verification_notes)}" style="flex:1 1 100%;">` : ""}
            <button type="button" class="btn btn-sm btn-amber" data-save="${i}">Save</button>
            <button type="button" class="btn btn-sm btn-outline" data-cancel="${i}">Cancel</button>
          </li>
        ` : `
          <li class="item-row" style="${withVerification ? "flex-wrap:wrap;" : ""}">
            ${item.plot ? `<span class="plot-tag">${escapeHtml(item.plot)}</span>` : ""}
            ${item.milestone ? `<span class="milestone-tag">${escapeHtml(item.milestone)}</span>` : ""}
            <span>${escapeHtml(item.text)}</span>
            ${percentBadge(item.percent)}
            <button type="button" class="btn btn-sm btn-outline" data-edit="${i}">Edit</button>
            <button type="button" class="btn btn-sm btn-danger" data-delete="${i}">Delete</button>
            ${withVerification && item.verification_notes ? `<span class="hint" style="flex:1 1 100%;">CoW: ${escapeHtml(item.verification_notes)}</span>` : ""}
          </li>
        `).join("")}
      </ul>
      <div class="item-add-row" style="${withVerification ? "flex-wrap:wrap;" : ""}">
        ${plotFieldHtml({ plot: 'id="itemListNewPlot" class="item-plot-input"' }, "")}
        ${milestoneFieldHtml({ select: 'id="itemListNewMilestone"', custom: 'id="itemListNewMilestoneCustom"' }, "")}
        <input type="text" id="itemListNewInput" placeholder="Add an item… (optional if milestone set)">
        ${withPercent ? `<input type="number" id="itemListNewPercent" min="0" max="100" step="5" placeholder="%" style="flex:0 0 80px;">` : ""}
        ${withVerification ? `<input type="text" id="itemListNewVerification" placeholder="CoW quality verification &amp; notes (optional)" style="flex:1 1 100%;">` : ""}
        <button type="button" class="btn btn-outline btn-sm" id="itemListAddBtn">+ Add</button>
      </div>
    `;

    // Reveal the free-text input only when "Other" is selected in its
    // adjacent milestone dropdown.
    if (withMilestone) {
      [container.querySelector("#itemListNewMilestone"), container.querySelector(".item-edit-milestone")]
        .filter(Boolean)
        .forEach((sel) => {
          sel.addEventListener("change", () => {
            const customInput = sel.nextElementSibling;
            if (sel.value === MILESTONE_CUSTOM_VALUE) {
              customInput.style.display = "inline-block";
              customInput.focus();
            } else {
              customInput.style.display = "none";
              customInput.value = "";
            }
          });
        });
    }

    container.querySelectorAll("[data-edit]").forEach((btn) =>
      btn.addEventListener("click", () => { editingIndex = Number(btn.dataset.edit); render(); })
    );
    container.querySelectorAll("[data-delete]").forEach((btn) =>
      btn.addEventListener("click", () => {
        items.splice(Number(btn.dataset.delete), 1);
        onChange(items);
        render();
      })
    );
    container.querySelectorAll("[data-save]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const i = Number(btn.dataset.save);
        const plotVal = readPlot(container.querySelector(".item-edit-plot"));
        const textVal = container.querySelector(".item-edit-input").value.trim();
        const milestoneVal = withMilestone ? readMilestone(container.querySelector(".item-edit-milestone"), container.querySelector(".item-edit-milestone-custom")) : "";
        if (textVal || milestoneVal) {
          items[i] = { ...items[i], plot: plotVal, text: textVal };
          if (withMilestone) items[i].milestone = milestoneVal;
          if (withPercent) {
            const percentVal = container.querySelector(".item-edit-percent").value;
            items[i].percent = percentVal === "" ? 0 : Math.max(0, Math.min(100, Number(percentVal)));
          }
          if (withVerification) {
            items[i].verification_notes = container.querySelector(".item-edit-verification").value.trim();
          }
        }
        editingIndex = null;
        onChange(items);
        render();
      })
    );
    container.querySelectorAll("[data-cancel]").forEach((btn) =>
      btn.addEventListener("click", () => { editingIndex = null; render(); })
    );

    const addBtn = container.querySelector("#itemListAddBtn");
    const plotInput = container.querySelector("#itemListNewPlot");
    const addInput = container.querySelector("#itemListNewInput");
    const percentInput = container.querySelector("#itemListNewPercent");
    const verificationInput = container.querySelector("#itemListNewVerification");
    function addItem() {
      const textVal = addInput.value.trim();
      const milestoneVal = withMilestone ? readMilestone(container.querySelector("#itemListNewMilestone"), container.querySelector("#itemListNewMilestoneCustom")) : "";
      if (!textVal && !milestoneVal) return;
      const newItem = { id: crypto.randomUUID(), plot: readPlot(plotInput), text: textVal };
      if (withMilestone) newItem.milestone = milestoneVal;
      if (withPercent) {
        const percentVal = percentInput.value;
        newItem.percent = percentVal === "" ? 0 : Math.max(0, Math.min(100, Number(percentVal)));
      }
      if (withVerification) newItem.verification_notes = verificationInput.value.trim();
      items.push(newItem);
      onChange(items);
      render();
      container.querySelector("#itemListNewInput").focus();
    }
    addBtn.addEventListener("click", addItem);
    const enterTriggers = [plotInput, addInput, percentInput, verificationInput, container.querySelector("#itemListNewMilestoneCustom")].filter(Boolean);
    enterTriggers.forEach((el) => el.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); addItem(); }
    }));
  }

  render();
  // addFromActivity (v93) — the programme activity picker's own entry
  // point (weekly-report-form.html), kept separate from addItem()'s
  // DOM-reading internal version above so the picker never has to fake
  // input-element values. Runs the same normalise() every other item
  // goes through, so percent/milestone/verification defaults for this
  // editor's own withX config still apply.
  return {
    getItems: () => items,
    addFromActivity: (partial) => {
      items.push(normalise({ ...partial, id: crypto.randomUUID() }));
      onChange(items);
      render();
    },
  };
}

// ─── Weekly report: Clerk of Works compliance record fields ──────
// Compliance status tagged onto each site photo, alongside a Plot/Area
// and Inspection Category/Element caption — see PHOTO_COMPLIANCE_BADGE
// and the photo gallery in weekly-report-form.html/weekly-report-view.html.
// "RFI Required" (RFI-2) is additive — the existing three values and
// their behaviour (in particular "Action Required"'s auto-raised-snag
// side effect) are completely unchanged.
export const PHOTO_COMPLIANCE_STATUS = ["Approved / Compliant", "Action Required", "Info Only", "RFI Required"];
export const PHOTO_COMPLIANCE_BADGE = { "Approved / Compliant": "badge-green", "Action Required": "badge-red", "Info Only": "badge-blue", "RFI Required": "badge-amber" };

// Resource adequacy rating on the Labour & Site Resource Tracker.
export const RESOURCE_ADEQUACY = ["Adequate", "Low / Risk to Programme"];
export const RESOURCE_ADEQUACY_BADGE = { "Adequate": "badge-green", "Low / Risk to Programme": "badge-red" };

// Impact level on the Risk & Delays Tracker — a traffic light like
// HS_SEVERITY above, but kept as its own constant since it's a
// separate feature (weekly report risks, not H&S audit findings) that
// shouldn't have to change if one or the other's wording ever diverges.
export const RISK_IMPACT_LEVELS = ["Low", "Medium", "High"];
export const RISK_IMPACT_BADGE = { Low: "badge-green", Medium: "badge-amber", High: "badge-red" };

// Suggested (not exhaustive — the owner field stays freetext) action
// owners on the Risk & Delays Tracker.
export const RISK_OWNER_SUGGESTIONS = ["Main Contractor", "Employer's Agent", "Utility Provider", "Client", "Design Team"];

// Statutory Witnessing / Building Control / Warranty inspection types
// and outcomes for the Statutory & Testing Milestones log.
export const STATUTORY_MILESTONE_TYPES = ["Air Permeability Test", "Sound Test", "Drainage Pressure Test", "Building Control Inspection", "NHBC / Premier Warranty Inspection", "Other"];
export const STATUTORY_OUTCOMES = ["Pass", "Fail", "Pending", "Signed Off"];
export const STATUTORY_OUTCOME_BADGE = { Pass: "badge-green", Fail: "badge-red", Pending: "badge-amber", "Signed Off": "badge-blue" };

// ─── RFI (Requests For Information) — RFI-2 UI/workflow ────────────
// Mirrors the Actions Engine's own shape and conventions exactly
// (listX/getX/createX/updateX, STATUS/PRIORITY constants + LABEL/BADGE
// maps, a valid*StatusTransitions() helper duplicating the database
// trigger's own transition table for immediate UI feedback only — see
// validActionStatusTransitions() above for the identical pattern). The
// database (rfis_before_write(), sql/schema.sql v51) remains the sole
// authority; nothing here re-implements org_id derivation, reference
// numbering, or transition validation — it only mirrors the transition
// table so the UI can offer sensible next-status options, and defers
// to the server's own rejection (with its real error message) for
// anything this client-side copy gets wrong. No client-side
// capability/role check is added anywhere below, matching actions.html's
// own existing convention exactly: RLS is the only gate, the UI just
// surfaces whatever error it returns.

export const RFI_STATUSES = ["open", "answered", "closed"];
export const RFI_STATUS_LABEL = { open: "Open", answered: "Answered", closed: "Closed" };
export const RFI_STATUS_BADGE = { open: "badge-red", answered: "badge-amber", closed: "badge-green" };

export const RFI_PRIORITIES = ["low", "medium", "high", "critical"];
export const RFI_PRIORITY_LABEL = { low: "Low", medium: "Medium", high: "High", critical: "Critical" };
export const RFI_PRIORITY_BADGE = { low: "badge-grey", medium: "badge-blue", high: "badge-amber", critical: "badge-red" };

// Mirrors valid_rfi_status_transition() in sql/schema.sql (v51)
// exactly: open->answered, answered->closed, and the one reopen path
// closed->open (mirroring actions' own single completed->open edge).
const RFI_STATUS_TRANSITIONS = {
  open: ["answered"],
  answered: ["closed"],
  closed: ["open"],
};
export function validRfiStatusTransitions(fromStatus) {
  return RFI_STATUS_TRANSITIONS[fromStatus] || [];
}

export async function listRfis(projectId) {
  const { data, error } = await supabase.from("rfis").select("*").eq("project_id", projectId).order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function getRfi(rfiId) {
  const { data, error } = await supabase.from("rfis").select("*, projects(name)").eq("id", rfiId).single();
  if (error) throw error;
  return data;
}

export async function createRfi(projectId, { title, question, priority = "medium", assignedTo = null, dueDate = null, plotId = null }) {
  const { data, error } = await supabase.from("rfis").insert({
    project_id: projectId,
    title,
    question,
    priority,
    assigned_to: assignedTo,
    due_date: dueDate,
    plot_id: plotId,
  }).select().single();
  if (error) throw error;
  return data;
}

export async function updateRfi(rfiId, fields) {
  const { data, error } = await supabase.from("rfis").update(fields).eq("id", rfiId).select().single();
  if (error) throw error;
  return data;
}

export async function answerRfi(rfiId, response) {
  return updateRfi(rfiId, { status: "answered", response });
}

export async function closeRfi(rfiId) {
  return updateRfi(rfiId, { status: "closed" });
}

// Preserves response/answered_at/answered_by exactly as the database
// trigger itself does (rfis_before_write() only clears closed_at on a
// closed->open transition) — this function deliberately never touches
// those fields, so a client can't accidentally clear them either.
export async function reopenRfi(rfiId) {
  return updateRfi(rfiId, { status: "open" });
}

// ─── rfi_evidence_links ──────────────────────────────────────────
// Deliberately thin — RFI-2 only builds the weekly-report-photo path
// end to end (see createRfiFromWeeklyReportPhoto() below); the other
// three source types RFI-1 already validates server-side
// (snag_item / inspection_finding / document) have no creation UI yet,
// matching the brief's explicit "clean UI for the evidence that is
// actually being used" scope.

export async function getRfiEvidence(rfiId) {
  const { data, error } = await supabase.from("rfi_evidence_links").select("*").eq("rfi_id", rfiId).order("linked_at", { ascending: true });
  if (error) throw error;
  return data || [];
}

// One bulk lookup covering every photo in a single weekly report,
// keyed by photo_id — weekly-report-form.html and
// weekly-report-view.html both use this to decide, per photo, whether
// to show "Raise RFI" or "RFI Raised — RFI-00N" without a per-photo
// query. This IS the existing-relationship check the brief asks for
// before inventing any client-side duplicate-prevention rule: a photo
// already linked here already has its RFI — no new rule needed.
export async function getRfiLinksForWeeklyReport(weeklyReportId) {
  const { data, error } = await supabase
    .from("rfi_evidence_links")
    .select("photo_id, rfi_id, rfis(reference, status)")
    .eq("weekly_report_id", weeklyReportId)
    .eq("source_type", "weekly_report_photo");
  if (error) throw error;
  const byPhotoId = {};
  (data || []).forEach((link) => { byPhotoId[link.photo_id] = { rfiId: link.rfi_id, reference: link.rfis?.reference, status: link.rfis?.status }; });
  return byPhotoId;
}

// Creates the RFI, then links it to the exact photo it was raised
// from — mirroring createActionFromFinding()'s own two-step "create
// then link back" shape exactly. Uses the photo's own stable id
// (normalise_weekly_report_photo_ids(), sql/schema.sql v51) as the
// evidence identity, never the photo's url. project_id/org_id
// validation for both the RFI and the link are entirely server-side
// (rfis_before_write() / rfi_evidence_links_before_write()) — this
// function trusts neither the caller's projectId nor plotId beyond
// what those triggers independently re-derive and check.
export async function createRfiFromWeeklyReportPhoto(
  { projectId, weeklyReportId, photoId, caption = null, plotId = null },
  { title, question, priority = "medium", assignedTo = null, dueDate = null }
) {
  const rfi = await createRfi(projectId, { title, question, priority, assignedTo, dueDate, plotId });
  const { data: link, error } = await supabase.from("rfi_evidence_links").insert({
    rfi_id: rfi.id,
    source_type: "weekly_report_photo",
    weekly_report_id: weeklyReportId,
    photo_id: photoId,
    caption,
  }).select().single();
  if (error) throw error;
  return { rfi, evidenceLink: link };
}

// Generic add/edit/delete table-shaped editor, sharing the same
// interaction pattern as mountCommercialEditor but driven by a
// `columns` definition so it can serve several differently-shaped
// tables without re-writing the same render/edit/delete plumbing each
// time — currently the weekly report's Labour & Site Resource Tracker,
// Risk & Delays Tracker, and Statutory & Testing Milestones log.
//
// Each column: { key, label, type: 'text'|'number'|'select'|'date',
// options (for select), placeholder, datalist (id of a <datalist> the
// page itself renders, for freetext suggestions), badgeMap (for
// select columns — value -> badge CSS class, used in the compact
// row view), flex (CSS flex-basis for the input, default varies by
// type) }.
// Calls onChange(rows) whenever the table changes. Returns { getRows }.
export function mountTableEditor(container, initialRows, onChange, { columns }) {
  function normalise(row) {
    const out = { id: row.id || crypto.randomUUID() };
    columns.forEach((col) => { out[col.key] = row[col.key] ?? (col.type === "number" ? null : ""); });
    return out;
  }
  let rows = (initialRows || []).map(normalise);
  let editingId = null;

  function fieldHtml(col, value, cls) {
    const val = value ?? "";
    const flex = col.flex || (col.type === "select" ? "0 0 170px" : col.type === "date" ? "0 0 150px" : col.type === "number" ? "0 0 100px" : "1 1 160px");
    const listAttr = col.datalist ? ` list="${col.datalist}"` : "";
    if (col.type === "select") {
      // A leading blank option so "nothing chosen" is representable —
      // without it a <select> defaults to its first real option, which
      // would make an empty add-row silently pick up e.g. "Adequate" or
      // "Low" and defeat the "ignore an all-blank add" guard below.
      return `<select class="${cls}" data-key="${col.key}" style="flex:${flex};">
        <option value="" ${val === "" ? "selected" : ""}>${escapeHtml(col.placeholder || "—")}</option>
        ${col.options.map((o) => `<option value="${escapeHtml(o)}" ${val === o ? "selected" : ""}>${escapeHtml(o)}</option>`).join("")}
      </select>`;
    }
    if (col.type === "date") {
      return `<input type="date" class="${cls}" data-key="${col.key}" value="${escapeHtml(val)}" style="flex:${flex};">`;
    }
    if (col.type === "number") {
      return `<input type="number" class="${cls}" data-key="${col.key}" value="${val === "" ? "" : val}" placeholder="${escapeHtml(col.placeholder || "")}" style="flex:${flex};">`;
    }
    return `<input type="text" class="${cls}" data-key="${col.key}"${listAttr} value="${escapeHtml(val)}" placeholder="${escapeHtml(col.placeholder || "")}" style="flex:${flex};">`;
  }

  function readFields(scopeEl) {
    const out = {};
    columns.forEach((col) => {
      const el = scopeEl.querySelector(`[data-key="${col.key}"]`);
      const raw = el.value;
      out[col.key] = col.type === "number" ? (raw === "" ? null : Number(raw)) : raw.trim();
    });
    return out;
  }

  function hasAnyValue(fields) {
    return columns.some((col) => fields[col.key] || fields[col.key] === 0);
  }

  function summaryHtml(row) {
    return columns.map((col) => {
      const v = row[col.key];
      if (!v && v !== 0) return "";
      if (col.type === "select" && col.badgeMap) {
        return `<span class="badge ${col.badgeMap[v] || "badge-grey"}" style="flex:0 0 auto;">${escapeHtml(v)}</span>`;
      }
      return `<span>${escapeHtml(col.type === "date" ? formatDate(v) : String(v))}</span>`;
    }).join("");
  }

  function render() {
    container.innerHTML = `
      <ul class="item-list">
        ${rows.map((row) => editingId === row.id ? `
          <li class="item-row editing te-row" style="flex-wrap:wrap;" data-id="${row.id}">
            ${columns.map((col) => fieldHtml(col, row[col.key], "te-field")).join("")}
            <button type="button" class="btn btn-sm btn-amber" data-save="${row.id}">Save</button>
            <button type="button" class="btn btn-sm btn-outline" data-cancel="${row.id}">Cancel</button>
          </li>
        ` : `
          <li class="item-row" style="flex-wrap:wrap;">
            ${summaryHtml(row)}
            <button type="button" class="btn btn-sm btn-outline" data-edit="${row.id}">Edit</button>
            <button type="button" class="btn btn-sm btn-danger" data-delete="${row.id}">Delete</button>
          </li>
        `).join("")}
      </ul>
      <div class="item-add-row te-add-row" style="flex-wrap:wrap;">
        ${columns.map((col) => fieldHtml(col, "", "te-field")).join("")}
        <button type="button" class="btn btn-outline btn-sm" id="teAddBtn">+ Add</button>
      </div>
    `;

    container.querySelectorAll("[data-edit]").forEach((btn) =>
      btn.addEventListener("click", () => { editingId = btn.dataset.edit; render(); })
    );
    container.querySelectorAll("[data-delete]").forEach((btn) =>
      btn.addEventListener("click", () => {
        rows = rows.filter((r) => r.id !== btn.dataset.delete);
        onChange(rows);
        render();
      })
    );
    container.querySelectorAll("[data-cancel]").forEach((btn) =>
      btn.addEventListener("click", () => { editingId = null; render(); })
    );
    container.querySelectorAll("[data-save]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const li = btn.closest(".te-row");
        const fields = readFields(li);
        rows = rows.map((r) => r.id === btn.dataset.save ? { id: r.id, ...fields } : r);
        editingId = null;
        onChange(rows);
        render();
      })
    );

    const addRow = container.querySelector(".te-add-row");
    container.querySelector("#teAddBtn").addEventListener("click", () => {
      const fields = readFields(addRow);
      if (!hasAnyValue(fields)) return;
      rows.push({ id: crypto.randomUUID(), ...fields });
      onChange(rows);
      render();
    });
  }

  render();
  return { getRows: () => rows };
}

// ─── Weekly Reporting: system-generated position (Priority 9) ────
// A weekly report already had a rich HUMAN side — progress, weather,
// labour, risks, commercial items, photos, all pre-existing, all
// exactly what they always were. This section adds the SYSTEM side:
// what Actions/Snags/Inspections/H&S actually say "as of" the report's
// own reporting period, structured the same transparent way
// getProjectControlSummary() (Priority 6) already established — counts
// plus a plain-English Attention/Watch/On Track reason, never a
// numeric score. The one deliberate difference from the Dashboard:
// every calculation here is anchored on the report's own week_ending,
// never the real "today" — a report about a past week must always show
// the same position however long after that week it's actually opened,
// and must be exactly reproducible in a test against fixed dates, never
// the live clock. Server-side triggers (sql/schema.sql, v33 —
// weekly_reports_before_write()) are the real authority for the
// status lifecycle and for locking content once approved/issued; these
// functions exist only so every page shares one query shape and one
// definition of "during this period," same as every prior priority.

// Extracts the calendar-date component of a Postgres timestamptz value
// (e.g. "2026-09-08T14:30:00+00:00" -> "2026-09-08") by slicing the ISO
// string directly — never via `new Date(ts).toLocaleDateString()` or
// toLocalISODate(new Date(ts)), both of which depend on the browser's
// own local timezone offset. Period-membership checks need one fixed,
// deterministic definition regardless of who's viewing the report or
// what timezone a test happens to run in.
export function dateOfTimestamp(ts) {
  return ts ? String(ts).slice(0, 10) : null;
}

// The one, single definition of "happened during this reporting
// period" every function below uses — a plain `date` string (or the
// date component of a timestamp, via dateOfTimestamp() above) falling
// within [weekStarting, weekEnding] inclusive.
export function inPeriod(dateStr, weekStarting, weekEnding) {
  return !!dateStr && dateStr >= weekStarting && dateStr <= weekEnding;
}

// Mirrors categoriseAction()'s own exclusion list — completed/cancelled
// actions are resolved work, not outstanding, regardless of due_date.
function isActionOutstanding(action) {
  return !["completed", "cancelled"].includes(action.status);
}

// ─── Actions ─────────────────────────────────────────────────────
export function summariseActionsForReport(actions, period) {
  const { weekStarting, weekEnding } = period;
  const overdue = actions.filter((a) => categoriseAction(a, weekEnding).overdue);
  const dueDuringPeriod = actions.filter((a) => isActionOutstanding(a) && inPeriod(a.due_date, weekStarting, weekEnding));
  const blocked = actions.filter((a) => a.status === "blocked");
  const highCriticalOpen = actions.filter((a) => isActionOutstanding(a) && ["high", "critical"].includes(a.priority));
  const createdDuringPeriod = actions.filter((a) => inPeriod(dateOfTimestamp(a.created_at), weekStarting, weekEnding));
  const completedDuringPeriod = actions.filter((a) => a.completed_at && inPeriod(dateOfTimestamp(a.completed_at), weekStarting, weekEnding));
  return { overdue, dueDuringPeriod, blocked, highCriticalOpen, createdDuringPeriod, completedDuringPeriod };
}

export async function getWeeklyReportActions(projectId, period) {
  const { data, error } = await supabase.from("actions").select("id, title, status, priority, assigned_to, due_date, created_at, completed_at").eq("project_id", projectId);
  if (error) throw error;
  return summariseActionsForReport(data || [], period);
}

// ─── Snags / Defects ────────────────────────────────────────────
export function summariseSnagsForReport(snags, period) {
  const { weekStarting, weekEnding } = period;
  const overdue = snags.filter((s) => categoriseSnag(s, weekEnding).overdue);
  const highPriorityOpen = snags.filter((s) => isSnagOutstanding(s) && s.priority === "high");
  const raisedDuringPeriod = snags.filter((s) => inPeriod(s.raised_date, weekStarting, weekEnding));
  const closedDuringPeriod = snags.filter((s) => inPeriod(s.closed_date, weekStarting, weekEnding));
  const verifiedDuringPeriod = snags.filter((s) => s.verified_at && inPeriod(dateOfTimestamp(s.verified_at), weekStarting, weekEnding));
  return { overdue, highPriorityOpen, raisedDuringPeriod, closedDuringPeriod, verifiedDuringPeriod };
}

export async function getWeeklyReportSnags(projectId, period) {
  const { data, error } = await supabase.from("snag_items").select("id, item_no, location, description, priority, status, raised_date, closed_date, verified_at, snag_list_id").eq("project_id", projectId);
  if (error) throw error;
  return summariseSnagsForReport(data || [], period);
}

// ─── Inspections / Findings ─────────────────────────────────────
// "Inspections completed during period" uses inspection_date (a real,
// deliberately-set field — when the inspection actually happened) not
// created_at/updated_at, which would only say when the database row was
// last touched. "Findings resolved during period" uses resolved_at
// (v33 — set/cleared on transition into/out of 'resolved', mirroring
// actions.completed_at exactly) rather than updated_at, which any
// unrelated edit (a note, a severity change) would also touch.
export function summariseInspectionsForReport(findings, inspections, period) {
  const { weekStarting, weekEnding } = period;
  const openFindings = findings.filter(isFindingOutstanding);
  const criticalFindings = openFindings.filter((f) => f.severity === "critical");
  const highSeverityFindings = openFindings.filter((f) => f.severity === "high");
  const resolvedDuringPeriod = findings.filter((f) => f.resolved_at && inPeriod(dateOfTimestamp(f.resolved_at), weekStarting, weekEnding));
  const completedDuringPeriod = inspections.filter((i) => i.status === "completed" && inPeriod(i.inspection_date, weekStarting, weekEnding));
  return { openFindings, criticalFindings, highSeverityFindings, resolvedDuringPeriod, completedDuringPeriod };
}

export async function getWeeklyReportInspections(projectId, period) {
  const [{ data: findings, error: findErr }, { data: inspections, error: inspErr }] = await Promise.all([
    supabase.from("inspection_findings").select("id, title, severity, status, action_id, inspection_id, resolved_at").eq("project_id", projectId),
    supabase.from("inspections").select("id, title, status, inspection_date").eq("project_id", projectId),
  ]);
  if (findErr) throw findErr;
  if (inspErr) throw inspErr;
  return summariseInspectionsForReport(findings || [], inspections || [], period);
}

// ─── H&S ──────────────────────────────────────────────────────────
// Only the two signals hs_audits/hs_audit_items can actually support
// reliably: whether the calendar month this reporting period falls in
// has an audit logged yet (the same month-bucket check project.html's
// own "⚠️ No H&S audit logged this month" flag already uses), and the
// existing unresolved-high-severity count the Dashboard already
// computes. hs_audits/hs_audit_items themselves are untouched.
export function summariseHsForReport(hsAudits, hsItems, period) {
  const monthOfPeriod = monthStartISO(new Date(period.weekEnding + "T00:00:00"));
  const auditLoggedThisMonth = (hsAudits || []).some((a) => a.month === monthOfPeriod);
  const highSeverityOpenCount = countHighSeverityHsIssues(hsItems);
  return { auditLoggedThisMonth, highSeverityOpenCount };
}

export async function getWeeklyReportHs(projectId, period) {
  const [{ data: hsAudits, error: auditErr }, { data: hsItems, error: itemsErr }] = await Promise.all([
    supabase.from("hs_audits").select("month").eq("project_id", projectId),
    supabase.from("hs_audit_items").select("status, severity").eq("project_id", projectId),
  ]);
  if (auditErr) throw auditErr;
  if (itemsErr) throw itemsErr;
  return summariseHsForReport(hsAudits || [], hsItems || [], period);
}

// ─── Exceptions (Red / Amber / Green) ───────────────────────────
// Reuses the EXACT SAME counting/status functions the Project Control
// Dashboard (Priority 6-8) already established — aggregateActionCounts(),
// countHighSeverityHsIssues(), countFindingSignals(), countSnagSignals(),
// computeControlStatus() — with one deliberate difference: every one of
// them is called with the report's own week_ending as the reference
// date, never todayISO(). Same transparent Attention/Watch/On Track
// levels, same "never a numeric score, never a manufactured green" rule
// — just anchored to the reporting period instead of the live clock.
export function computeReportExceptions({ actions, snags, findings, hsItems }, period) {
  const referenceDate = period.weekEnding;
  const counts = aggregateActionCounts(actions, referenceDate);
  counts.highSeverityHs = countHighSeverityHsIssues(hsItems);
  const actionsById = new Map(actions.map((a) => [a.id, a]));
  Object.assign(counts, countFindingSignals(findings, actionsById, referenceDate));
  Object.assign(counts, countSnagSignals(snags, referenceDate));
  return { counts, status: computeControlStatus(counts) };
}

// ─── Programme Control Signal (Priority 11, Phase 5) ──────────────
// Reuses countProgrammeSignals() (Phase 4) exactly — no second
// definition of programme health. Deliberately anchored to
// `asOfDate` (the report's own week_ending), never todayISO(), the
// same rule computeReportExceptions() above already established for
// Actions/Snags/Findings/H&S: a historical report must show what the
// programme position genuinely was as of that week, not today's live
// figures silently substituted in. Kept as its OWN plain counts
// object — deliberately NOT folded into computeReportExceptions()'s
// counts/computeControlStatus() call, since the brief asks for a
// clearly separate "Programme Control Signal" block, not a blended
// Attention/Watch judgement; the underlying categorisation logic is
// still the identical Phase 4 function, only the presentation differs.
export function computeWeeklyProgrammeSignal(programme, activities, asOfDate) {
  if (!programme) {
    return {
      hasActiveProgramme: false, programmeName: null, asOfDate, totalActivities: 0,
      overdueProgrammeActivities: 0, forecastLateProgrammeActivities: 0, materialForecastLateProgrammeActivities: 0,
      overdueProgrammeMilestones: 0, forecastLateProgrammeMilestones: 0,
      completedLateProgrammeActivities: 0, upcomingProgrammeActivities: 0,
    };
  }
  const counts = countProgrammeSignals(activities, asOfDate);
  return { hasActiveProgramme: true, programmeName: programme.name, asOfDate, totalActivities: activities.length, ...counts };
}

// Network wrapper mirroring getWeeklyReportExceptions()'s own shape —
// fetches the project's active programme and (if one exists) its
// activities, then hands off to the pure function above. Only ever
// used where the caller needs the programme signal in isolation (e.g.
// a focused test); getWeeklyReportPosition() below folds this into
// its own single Promise.all round rather than calling this wrapper,
// to avoid fetching the active programme twice on a real page load.
export async function getWeeklyReportProgrammeSignal(projectId, asOfDate) {
  const programme = await getActiveProgramme(projectId);
  const activities = programme ? await listProgrammeActivities(programme.id) : [];
  return computeWeeklyProgrammeSignal(programme, activities, asOfDate);
}

export async function getWeeklyReportExceptions(projectId, period) {
  const [{ data: actions, error: actErr }, { data: snags, error: snagErr }, { data: findings, error: findErr }, { data: hsItems, error: hsErr }] = await Promise.all([
    supabase.from("actions").select("id, status, priority, due_date").eq("project_id", projectId),
    supabase.from("snag_items").select("status, priority, due_date").eq("project_id", projectId),
    supabase.from("inspection_findings").select("id, severity, status, action_id").eq("project_id", projectId),
    supabase.from("hs_audit_items").select("status, severity").eq("project_id", projectId),
  ]);
  if (actErr) throw actErr;
  if (snagErr) throw snagErr;
  if (findErr) throw findErr;
  if (hsErr) throw hsErr;
  return computeReportExceptions({ actions: actions || [], snags: snags || [], findings: findings || [], hsItems: hsItems || [] }, period);
}

// ─── Activity ("What changed this week?") ───────────────────────
// Deliberately built only from real existing timestamps (created_at/
// completed_at/raised_date/closed_date/verified_at/resolved_at/
// inspection_date) — never a raw audit_log dump. "Currently blocked" /
// "currently overdue" / "currently high-priority" are STATES, not
// events, and belong in Exceptions above, not here — this section only
// ever answers "what happened," never "what's still wrong."
export function computeReportActivity({ actions, snags, findings, inspections }, period) {
  const a = summariseActionsForReport(actions, period);
  const s = summariseSnagsForReport(snags, period);
  const i = summariseInspectionsForReport(findings, inspections, period);
  return {
    actionsCreated: a.createdDuringPeriod,
    actionsCompleted: a.completedDuringPeriod,
    snagsRaised: s.raisedDuringPeriod,
    snagsClosed: s.closedDuringPeriod,
    snagsVerified: s.verifiedDuringPeriod,
    findingsResolved: i.resolvedDuringPeriod,
    inspectionsCompleted: i.completedDuringPeriod,
  };
}

export async function getWeeklyReportActivity(projectId, period) {
  const [{ data: actions, error: actErr }, { data: snags, error: snagErr }, { data: findings, error: findErr }, { data: inspections, error: inspErr }] = await Promise.all([
    supabase.from("actions").select("id, title, status, priority, created_at, completed_at").eq("project_id", projectId),
    supabase.from("snag_items").select("id, item_no, location, raised_date, closed_date, verified_at, snag_list_id").eq("project_id", projectId),
    supabase.from("inspection_findings").select("id, title, severity, status, resolved_at").eq("project_id", projectId),
    supabase.from("inspections").select("id, title, status, inspection_date").eq("project_id", projectId),
  ]);
  if (actErr) throw actErr;
  if (snagErr) throw snagErr;
  if (findErr) throw findErr;
  if (inspErr) throw inspErr;
  return computeReportActivity({ actions: actions || [], snags: snags || [], findings: findings || [], inspections: inspections || [] }, period);
}

// ─── Early warnings (v97) ─────────────────────────────────────────
// Three independent signals, each comparing THIS report against the
// project's own PREVIOUS report — its latest weekly_reports row with
// an earlier week_starting, whatever that row's own status (draft
// through issued all count; an early warning is about catching a
// problem as it happens, not about the historical record the way
// activity/exceptions elsewhere on this page are). No previous report
// at all (the site's first-ever report) means no warnings from any of
// the three rules, never an error — there's nothing yet to compare
// against, and that's a normal, fully-computed "zero warnings" state,
// not a missing one (see isWeeklyReportEarlyWarningsCalculated() below
// for the actual "missing" case: a report saved before this existed).
//
// 1. Planned but no progress — each item in the previous report's own
//    next_week_items with no matching item in THIS report's
//    progress_items. Matched per pair: by programme_activity_id when
//    BOTH items carry one, otherwise by normalised text (trimmed,
//    case-insensitive) plus the same plot tag (same normalisation) —
//    never globally by id OR text, since a planned item with an id
//    must still be allowed to match a plain-text progress item that
//    was typed instead of picked. One warning per unmatched item, not
//    one bundled warning, so the form can list each by name.
// 2. Behind two weeks running — this report's own programme_status is
//    'behind' AND so was the previous report's.
// 3. Labour and weather — two independent checks, each its own
//    warning when it fires (an "and/or" in the brief, not one merged
//    message, since a reader wants to know WHICH problem it is):
//    total labour headcount (sum of labour_records[].headcount) down
//    25% or more on the previous report's own total (only when that
//    previous total is > 0 — a previous 0 heading into some headcount
//    is progress, never a warning), and/or any weather_days this week
//    with lost_hours > 0 (weather_days' own "lost day" field — see
//    mountWeatherTracker() in weekly-report-form.html).
function normaliseWarningText(s) {
  return String(s || "").trim().toLowerCase();
}
function earlyWarningItemsMatch(planned, progress) {
  if (planned.programme_activity_id && progress.programme_activity_id) {
    return planned.programme_activity_id === progress.programme_activity_id;
  }
  return normaliseWarningText(planned.text) === normaliseWarningText(progress.text)
    && normaliseWarningText(planned.plot) === normaliseWarningText(progress.plot);
}
function totalLabourHeadcount(records) {
  return (Array.isArray(records) ? records : []).reduce((sum, r) => sum + (Number(r.headcount) || 0), 0);
}
// v98: the stable key a warning's early_warning_notes entry is stored
// under — derived once, here, from the same identifying data each
// warning is already matched by, so the UI/storage layer never has to
// re-derive it independently (and can't drift from this). The three
// "singleton" warning types each have exactly one possible occurrence
// per report, so their own `type` string IS already a stable, unique
// key. "planned_no_progress" can fire once per unmatched planned item,
// so it needs a key per SOURCE item: its programme_activity_id when
// the item has one (an id survives the planned item's text/plot being
// edited later), else its normalised text+plot — the exact same
// identity earlyWarningItemsMatch() above uses to match items.
function earlyWarningKey(type, planned) {
  if (type !== "planned_no_progress") return type;
  if (planned.programme_activity_id) return `planned_no_progress:pa:${planned.programme_activity_id}`;
  return `planned_no_progress:tx:${normaliseWarningText(planned.text)}|${normaliseWarningText(planned.plot)}`;
}
export function computeEarlyWarnings(previousReport, currentReport) {
  const warnings = [];
  if (!previousReport) return warnings;

  const plannedItems = Array.isArray(previousReport.next_week_items) ? previousReport.next_week_items : [];
  const progressItems = Array.isArray(currentReport.progress_items) ? currentReport.progress_items : [];
  for (const planned of plannedItems) {
    const matched = progressItems.some((p) => earlyWarningItemsMatch(planned, p));
    if (!matched) {
      const plotSuffix = planned.plot ? ` (${planned.plot})` : "";
      warnings.push({ type: "planned_no_progress", key: earlyWarningKey("planned_no_progress", planned), message: `Planned but no progress: "${planned.text}"${plotSuffix} was in last week's plan but has no matching item in this report.` });
    }
  }

  if (currentReport.programme_status === "behind" && previousReport.programme_status === "behind") {
    warnings.push({ type: "behind_two_weeks", key: earlyWarningKey("behind_two_weeks"), message: "Behind programme for the second week running." });
  }

  const thisHeadcount = totalLabourHeadcount(currentReport.labour_records);
  const prevHeadcount = totalLabourHeadcount(previousReport.labour_records);
  if (prevHeadcount > 0 && thisHeadcount <= prevHeadcount * 0.75) {
    const dropPct = Math.round((1 - thisHeadcount / prevHeadcount) * 100);
    warnings.push({ type: "labour_drop", key: earlyWarningKey("labour_drop"), message: `Labour on site is down to ${thisHeadcount} from ${prevHeadcount} last week (${dropPct}% drop).` });
  }

  const lostDays = (Array.isArray(currentReport.weather_days) ? currentReport.weather_days : []).filter((d) => Number(d.lost_hours) > 0);
  if (lostDays.length) {
    warnings.push({ type: "weather_lost_time", key: earlyWarningKey("weather_lost_time"), message: `Weather lost time this week: ${lostDays.length} day${lostDays.length === 1 ? "" : "s"} affected.` });
  }

  return warnings;
}

// v98: folds a report's edited early-warning reason text back into its
// early_warning_notes object on save. `existingNotes` is the report's
// current early_warning_notes (possibly {}); `currentWarningKeys` is
// every warning.key the just-recalculated system_position actually
// carries right now; `textByKey` is whatever the editor currently has
// typed per key. A note for a key NOT in currentWarningKeys (its
// warning has disappeared on recalculation) is carried over untouched
// — never deleted — so it reappears unchanged if the same warning
// recurs later; a key that IS current is replaced from textByKey,
// written only when non-blank (a blanked textarea clears that key's
// stored reason, same as any other form field).
export function buildEarlyWarningNotes(existingNotes, currentWarningKeys, textByKey, userId, nowIso = new Date().toISOString()) {
  const currentKeySet = new Set(currentWarningKeys);
  const result = {};
  for (const [key, note] of Object.entries(existingNotes || {})) {
    if (!currentKeySet.has(key)) result[key] = note;
  }
  for (const key of currentWarningKeys) {
    const text = String((textByKey || {})[key] || "").trim();
    if (text) result[key] = { text, updated_at: nowIso, updated_by: userId || null };
  }
  return result;
}

// True once a position actually has an earlyWarnings array — false for
// a report saved before v97, whose saved system_position has no such
// key at all. The form/view pages use this (never `warnings.length`
// directly) to tell "genuinely zero warnings" apart from "never
// calculated," so an old report shows neither a false "No early
// warnings this week" nor a misleading 0.
export function isWeeklyReportEarlyWarningsCalculated(position) {
  return Array.isArray(position?.earlyWarnings);
}

// ─── The orchestrator ────────────────────────────────────────────
// The ONE function that actually hits the network for the position as
// a whole — six broad, project-scoped selects (actions, snag_items,
// inspection_findings, inspections, hs_audits, hs_audit_items), each
// issued exactly ONCE via Promise.all, never one per row and never one
// per section re-fetching the same table (getWeeklyReportExceptions()/
// getWeeklyReportActivity()/etc above each do their own single fetch
// too, so they stay independently useful and independently testable,
// but this orchestrator deliberately calls the pure compute functions
// directly instead of those wrappers, to avoid fetching the same six
// tables twice on every real page load). Returns a plain object — not
// yet saved anywhere; the caller (weekly-report-form.html) decides
// when to actually persist it into system_position, and only while the
// report is still draft/reviewed (the v33 trigger enforces this).
//
// `currentReport` (v97) carries the fields early warnings need from
// THIS report's own in-progress form state — progress_items,
// programme_status, labour_records, weather_days — since a brand-new,
// not-yet-saved report has no row of its own in the database yet to
// read them back from; the caller (weekly-report-form.html) passes
// whatever its own editors currently hold. Defaults to {} so an older
// or future caller that never passes it still gets a position back
// (with earlyWarnings computed against an "empty" current report,
// i.e. every one of the previous report's planned items would show as
// unmatched) rather than throwing.
export async function getWeeklyReportPosition(projectId, period, currentReport = {}) {
  const [
    { data: actions, error: actErr },
    { data: snags, error: snagErr },
    { data: findings, error: findErr },
    { data: inspections, error: inspErr },
    { data: hsAudits, error: hsAuditErr },
    { data: hsItems, error: hsItemErr },
    { data: prevReports, error: prevErr },
    activeProgramme,
  ] = await Promise.all([
    supabase.from("actions").select("id, title, status, priority, assigned_to, due_date, created_at, completed_at").eq("project_id", projectId),
    supabase.from("snag_items").select("id, item_no, location, description, priority, status, raised_date, closed_date, verified_at, snag_list_id").eq("project_id", projectId),
    supabase.from("inspection_findings").select("id, title, severity, status, action_id, inspection_id, resolved_at").eq("project_id", projectId),
    supabase.from("inspections").select("id, title, status, inspection_date").eq("project_id", projectId),
    supabase.from("hs_audits").select("month").eq("project_id", projectId),
    supabase.from("hs_audit_items").select("status, severity").eq("project_id", projectId),
    // v97: the project's own PREVIOUS report — the latest row with an
    // earlier week_starting than this one, whatever its status (an
    // early warning cares about catching a problem as it happens, not
    // the historical record). period.weekStarting is this report's
    // own value, so `lt` here naturally excludes this report's own
    // row when editing an existing one — never a special case needed.
    period?.weekStarting
      ? supabase.from("weekly_reports").select("next_week_items, programme_status, labour_records, weather_days").eq("project_id", projectId).lt("week_starting", period.weekStarting).order("week_starting", { ascending: false }).limit(1)
      : Promise.resolve({ data: [], error: null }),
    getActiveProgramme(projectId),
  ]);
  if (actErr) throw actErr;
  if (snagErr) throw snagErr;
  if (findErr) throw findErr;
  if (inspErr) throw inspErr;
  if (hsAuditErr) throw hsAuditErr;
  if (hsItemErr) throw hsItemErr;
  if (prevErr) throw prevErr;

  const data = { actions: actions || [], snags: snags || [], findings: findings || [], inspections: inspections || [], hsAudits: hsAudits || [], hsItems: hsItems || [] };
  // A second, DEPENDENT round (needs the active programme's id first)
  // — only issued when a project actually has one, so a project with
  // no programme yet costs nothing extra beyond the lookup above.
  // v100: importRuns rides alongside the activities fetch for the
  // same reason — one extra query, never one per report.
  const [programmeActivities, importRuns] = activeProgramme
    ? await Promise.all([listProgrammeActivities(activeProgramme.id), listProgrammeImportRuns(activeProgramme.id)])
    : [[], []];

  return {
    period,
    generatedAt: new Date().toISOString(),
    exceptions: computeReportExceptions(data, period),
    activity: computeReportActivity(data, period),
    actionsSummary: summariseActionsForReport(data.actions, period),
    snagsSummary: summariseSnagsForReport(data.snags, period),
    inspectionsSummary: summariseInspectionsForReport(data.findings, data.inspections, period),
    hsSummary: summariseHsForReport(data.hsAudits, data.hsItems, period),
    programmeSummary: computeWeeklyProgrammeSignal(activeProgramme, programmeActivities, period.weekEnding),
    earlyWarnings: computeEarlyWarnings(prevReports?.[0] || null, currentReport),
    programmeRevisions: computeProgrammeRevisionsThisWeek(importRuns, period),
  };
}

// Audit batch 1 (4e): a report's own "On Track" badge is genuinely
// correct for what it measures (Actions, Snags and H&S only — by
// design, see computeControlStatus()/computeReportExceptions() above)
// but can read as a false all-clear when the SAME saved position also
// shows overdue programme activities/milestones, material forecast
// delay, or an unlinked open high-severity inspection finding — none
// of which feed into that status on purpose. Display-only and pure:
// built entirely from the already-saved position, never recomputes or
// changes computeControlStatus(), computeReportExceptions(), or the
// stored system_position itself — so it fixes an already-issued
// report's rendering too, without rewriting its frozen record.
// Returns [] when the position has no such exceptions.
export function weeklyReportPositionCaveats(position) {
  const caveats = [];
  const overdueActivities = position?.programmeSummary?.overdueProgrammeActivities || 0;
  if (overdueActivities > 0) caveats.push(`${overdueActivities} overdue programme activit${overdueActivities === 1 ? "y" : "ies"}`);
  const overdueMilestones = position?.programmeSummary?.overdueProgrammeMilestones || 0;
  if (overdueMilestones > 0) caveats.push(`${overdueMilestones} overdue programme milestone${overdueMilestones === 1 ? "" : "s"}`);
  const materialForecastLate = position?.programmeSummary?.materialForecastLateProgrammeActivities || 0;
  if (materialForecastLate > 0) caveats.push(`${materialForecastLate} programme activit${materialForecastLate === 1 ? "y" : "ies"} forecast materially late`);
  const unlinkedHighFindings = (position?.inspectionsSummary?.highSeverityFindings || []).filter((f) => !f.action_id).length;
  if (unlinkedHighFindings > 0) caveats.push(`${unlinkedHighFindings} open high-severity inspection finding${unlinkedHighFindings === 1 ? "" : "s"}`);
  return caveats;
}

// ─── Report lifecycle (Draft -> Reviewed -> Approved -> Issued) ──
// Server-side triggers (sql/schema.sql, v33) are the real authority —
// these are thin wrappers, plus a client-side mirror of the valid-
// transition table for immediate UI feedback only, same convention as
// validActionStatusTransitions().
export const WEEKLY_REPORT_STATUSES = ["draft", "reviewed", "approved", "issued"];
export const WEEKLY_REPORT_STATUS_LABEL = { draft: "Draft", reviewed: "Reviewed", approved: "Approved", issued: "Issued" };
export const WEEKLY_REPORT_STATUS_BADGE = { draft: "badge-grey", reviewed: "badge-blue", approved: "badge-amber", issued: "badge-green" };

const WEEKLY_REPORT_STATUS_TRANSITIONS = {
  draft: ["reviewed"],
  reviewed: ["approved", "draft"],
  approved: ["issued", "draft"],
  issued: ["draft"],
};
export function validWeeklyReportStatusTransitions(fromStatus) {
  return WEEKLY_REPORT_STATUS_TRANSITIONS[fromStatus] || [];
}

// True once a report is approved/issued — its content (including
// system_position) is locked server-side; only Revise (back to draft)
// can reopen it for further editing.
export function isWeeklyReportLocked(report) {
  return report.status === "approved" || report.status === "issued";
}

async function updateWeeklyReportStatus(reportId, newStatus) {
  const { data, error } = await supabase.from("weekly_reports").update({ status: newStatus }).eq("id", reportId).select().single();
  if (error) throw error;
  return data;
}
export async function reviewWeeklyReport(reportId) { return updateWeeklyReportStatus(reportId, "reviewed"); }
export async function approveWeeklyReport(reportId) { return updateWeeklyReportStatus(reportId, "approved"); }
export async function issueWeeklyReport(reportId) { return updateWeeklyReportStatus(reportId, "issued"); }
export async function reviseWeeklyReport(reportId) { return updateWeeklyReportStatus(reportId, "draft"); }

// ─── Documents (Priority 10) ─────────────────────────────────────
// Organisation -> Project -> Document -> Revision -> File. Server-side
// triggers (sql/schema.sql, v34 — documents_before_write(),
// document_revisions_before_insert/after_insert()) are the real
// authority for org_id/project_id derivation, revision-number
// integrity, and current-revision promotion; these helpers exist only
// so every page shares one query shape, the same convention every
// prior priority's own data-access section already established.
//
// Deliberately separate from every existing file field in this schema
// — see tracker/README.md for the full "why a new table, why NOT
// migrating Handover/evidence into it" design note. drawings/
// specifications are NOT replaced — they keep working exactly as they
// always have (pinpoint snagging depends on drawings.id); this is an
// additive, parallel system, backfilled once from their existing rows.
export const DOCUMENT_TYPES = ["drawing", "specification", "other"];
export const DOCUMENT_TYPE_LABEL = { drawing: "Drawing", specification: "Specification", other: "Other", programme: "Programme" };

export const DOCUMENT_STATUSES = ["draft", "current", "superseded", "archived"];
export const DOCUMENT_STATUS_LABEL = { draft: "Draft", current: "Current", superseded: "Superseded", archived: "Archived" };
export const DOCUMENT_STATUS_BADGE = { draft: "badge-grey", current: "badge-green", superseded: "badge-amber", archived: "badge-grey" };

const CONTROLLED_DOCUMENT_MIME_TYPES = new Set([
  "image/jpeg", "image/png", "image/webp", "image/gif", "image/heic", "image/heif",
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "text/plain", "text/csv",
]);

// Uploads a controlled document's file to the private
// "controlled-documents" bucket — deliberately NO resize/compression
// (unlike uploadImage/uploadDrawing), since a controlled document must
// stay visually byte-faithful to what was actually issued. An IMAGE
// file (CONTROLLED_DOCUMENT_MIME_TYPES allows photos as evidence, not
// just PDFs/Office documents) still goes through stripImageMetadata()
// first — a phone photo's GPS location has no business reaching
// storage just because it came in as "evidence" rather than a plain
// site photo — but a non-image (PDF, Word, Excel, ...) is genuinely
// untouched, exactly as before. Returns the raw object PATH, never a
// public URL — this bucket has no public read policy at all; resolve
// a path via getDocumentFileUrl() or downloadDocumentFile() below
// whenever it's actually needed.
export async function uploadControlledDocument(file, path) {
  file = await stripImageMetadata(file);
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error(`"${file.name}" is ${(file.size / 1024 / 1024).toFixed(1)} MB — the limit is 50 MB.`);
  }
  if (file.type && !CONTROLLED_DOCUMENT_MIME_TYPES.has(file.type)) {
    throw new Error(`"${file.name}" is a ${file.type} file, which isn't a supported type here.`);
  }
  const ext = file.name.split(".").pop();
  const key = `${path}/${crypto.randomUUID()}.${ext}`;
  const { error } = await supabase.storage.from("controlled-documents").upload(key, file, {
    cacheControl: "3600",
    upsert: false,
  });
  if (error) throw error;
  return key;
}

// Every document for a project, plus its current revision's own
// metadata — two broad, project-scoped queries (never one per
// document, and never one per revision), joined client-side by id.
// Matches the established "small fixed number of broad selects"
// convention Actions/Snags/Inspections all already use.
export async function listDocuments(projectId, { documentType, status } = {}) {
  let query = supabase.from("documents").select("*").eq("project_id", projectId);
  if (documentType) query = query.eq("document_type", documentType);
  if (status) query = query.eq("status", status);
  const { data: docs, error } = await query.order("created_at", { ascending: false });
  if (error) throw error;

  const revisionIds = (docs || []).map((d) => d.current_revision_id).filter(Boolean);
  const revisionsById = {};
  if (revisionIds.length) {
    const { data: revisions, error: revError } = await supabase.from("document_revisions").select("*").in("id", revisionIds);
    if (revError) throw revError;
    (revisions || []).forEach((r) => { revisionsById[r.id] = r; });
  }
  return (docs || []).map((d) => ({ ...d, currentRevision: d.current_revision_id ? revisionsById[d.current_revision_id] : null }));
}

export async function getDocument(documentId) {
  const { data: doc, error } = await supabase.from("documents").select("*, projects(name)").eq("id", documentId).single();
  if (error) throw error;
  const { data: revisions, error: revError } = await supabase.from("document_revisions").select("*").eq("document_id", documentId).order("revision_number", { ascending: false });
  if (revError) throw revError;
  const currentRevision = revisions.find((r) => r.id === doc.current_revision_id) || null;
  return { ...doc, revisions: revisions || [], currentRevision };
}

// Creates a document AND its first revision as one logical action —
// there is no "document with zero revisions" state in the normal
// flow, matching the brief's own "Create document -> Document +
// Revision 1 + Current Revision = Revision 1" workflow exactly.
export async function createDocument(projectId, { documentType, title, docNumber = null }, file) {
  // Strip first: an image that can't be stripped is refused BEFORE any
  // documents row exists, and the revision below records the stripped
  // file's real name, size and type rather than the original's.
  file = await stripImageMetadata(file);
  const { data: doc, error } = await supabase.from("documents").insert({
    project_id: projectId,
    document_type: documentType,
    title,
    doc_number: docNumber,
  }).select().single();
  if (error) throw error;
  const path = await uploadControlledDocument(file, `${projectId}/${doc.id}`);
  const { error: revError } = await supabase.from("document_revisions").insert({
    document_id: doc.id,
    storage_bucket: "controlled-documents",
    file_url: path,
    file_name: file.name,
    file_size: file.size,
    mime_type: file.type || null,
  });
  if (revError) throw revError;
  return getDocument(doc.id);
}

// Uploads a new revision for an existing document — the ONLY way its
// content ever changes; there is no "replace the current file" action
// anywhere in this app. The server-side trigger does everything else:
// computes the next revision_number, supersedes the previous current
// revision, and repoints documents.current_revision_id at this one.
export async function addDocumentRevision(documentId, projectId, file) {
  file = await stripImageMetadata(file);
  const path = await uploadControlledDocument(file, `${projectId}/${documentId}`);
  const { error } = await supabase.from("document_revisions").insert({
    document_id: documentId,
    storage_bucket: "controlled-documents",
    file_url: path,
    file_name: file.name,
    file_size: file.size,
    mime_type: file.type || null,
  });
  if (error) throw error;
  return getDocument(documentId);
}

export async function updateDocumentMetadata(documentId, fields) {
  const { data, error } = await supabase.from("documents").update(fields).eq("id", documentId).select().single();
  if (error) throw error;
  return data;
}

// The only way a document is ever retired — never a DELETE (see the
// RLS comment in sql/schema.sql: documents/document_revisions have no
// delete policy at all, a deliberate choice to avoid ever creating a
// storage-orphan problem or losing audit history for a controlled
// document).
export async function archiveDocument(documentId) {
  return updateDocumentMetadata(documentId, { status: "archived" });
}

// Resolves a revision's file to something actually openable. Legacy
// migrated rows (storage_bucket = 'site-photos') hold the old public URL
// of a now-private object (v58) and are signed via getSitePhotoUrl().
// Everything else lives in the private
// 'controlled-documents' bucket and is resolved to a short-lived
// signed URL on demand, never persisted (a stored signed URL would
// just expire) — this IS the real access-control boundary for
// controlled documents, not the URL's obscurity.
export async function getDocumentFileUrl(revision) {
  if (revision.storage_bucket === "site-photos") {
    // Legacy rows store the old public URL; the bucket is private since
    // v58, so it's signed on demand like everything else.
    const url = await getSitePhotoUrl(revision.file_url);
    if (!url) throw new Error(`Could not open "${revision.file_name || "this file"}" — you may not have access to it.`);
    return url;
  }
  const { data, error } = await supabase.storage.from("controlled-documents").createSignedUrl(revision.file_url, 300);
  if (error) throw error;
  return data.signedUrl;
}

// Fetches a revision's actual file content as a Blob — used by bulk
// export, which needs real bytes to zip, not a URL to open in a tab.
// Goes through the same authenticated client + storage RLS as every
// other read in this app; there is no service-role path anywhere here
// — an export can only ever contain a file the signed-in user could
// already open individually.
export async function downloadDocumentFile(revision) {
  if (revision.storage_bucket === "site-photos") {
    const path = sitePhotoPath(revision.file_url);
    if (!path) throw new Error(`Could not download "${revision.file_name}"`);
    const { data, error } = await supabase.storage.from(SITE_PHOTOS_BUCKET).download(path);
    if (error) throw error;
    return data;
  }
  const { data, error } = await supabase.storage.from("controlled-documents").download(revision.file_url);
  if (error) throw error;
  return data;
}

// ─── Bulk export (Microsoft 365 / SharePoint-friendly ZIP) ──────────
// A client-side export, not a server integration — see
// tracker/README.md for why (no Graph/SharePoint API, no service-role
// credential anywhere in this app). Every file this reads comes from
// downloadDocumentFile() above, so export can never surface a document
// the signed-in user's own RLS-scoped queries didn't already return.

// A client-side ZIP must hold every exported file in browser memory at
// once (there is no server to stream through) — this cap keeps that
// bounded and, crucially, FAILS LOUDLY with a clear message rather
// than silently truncating the export when a selection is too large.
export const EXPORT_MAX_TOTAL_BYTES = 150 * 1024 * 1024; // 150MB

export const EXPORT_FOLDER_BY_TYPE = { drawing: "01 Drawings", specification: "02 Specifications", other: "03 Other Documents" };

// Strips characters Windows/SharePoint can't have in a filename or
// folder name, collapses whitespace, and caps length — never trusts a
// document title, doc_number, or original filename as already safe.
export function sanitizeExportFilename(name) {
  const cleaned = String(name || "")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, ""); // Windows disallows a trailing dot or space
  const safe = cleaned || "Untitled";
  return safe.length > 150 ? safe.slice(0, 150).trim() : safe;
}

// "[Doc Number] - [Title] - Rev [N].[ext]", or "[Title] - Rev [N].[ext]"
// with no doc number — never destroys information, just computes a
// clean, human-meaningful export name; the true original filename
// stays visible in the app itself (document_revisions.file_name) and
// in the export manifest.
export function exportFilenameFor(doc, revision) {
  const ext = (revision.file_name.split(".").pop() || "").toLowerCase();
  const base = doc.doc_number ? `${doc.doc_number} - ${doc.title}` : doc.title;
  const safe = sanitizeExportFilename(`${base} - Rev ${revision.revision_number}`);
  return ext && ext !== safe.toLowerCase() ? `${safe}.${ext}` : safe;
}

// Deterministically de-duplicates filenames destined for the SAME
// folder — never silently overwrites two different files in the ZIP.
// Appends " (2)", " (3)", ... to the second and later occurrence of an
// exact name, in stable input order.
export function dedupeExportFilenames(filenames) {
  const seen = new Map();
  return filenames.map((name) => {
    const count = (seen.get(name) || 0) + 1;
    seen.set(name, count);
    if (count === 1) return name;
    const dot = name.lastIndexOf(".");
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    return `${base} (${count})${ext}`;
  });
}

export function buildExportManifestCsv(rows) {
  const header = ["Project", "Document Title", "Document Type", "Document Number", "Revision", "Status", "Original Filename", "Export Filename", "Exported Date"];
  const escapeCsv = (v) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [header.map(escapeCsv).join(",")];
  rows.forEach((r) => lines.push([r.project, r.title, r.type, r.docNumber || "", r.revision, r.status, r.originalFilename, r.exportFilename, r.exportedDate].map(escapeCsv).join(",")));
  return lines.join("\r\n");
}

// Pure planning step — computes every (folder path, filename) entry
// for the export with NO network calls, so filename de-duplication
// happens BEFORE any file is actually fetched. folderPath is an array
// of segment names; joined with "/" it's also this entry's manifest
// grouping key. Exported separately from exportDocumentsZip() so the
// planning logic (folder structure, naming, dedup, manifest rows) can
// be unit-tested without a real ZIP library or network access.
export function planDocumentExport(documents, { includeHistory = false } = {}) {
  const groups = new Map(); // folderPath.join("/") -> [{doc, revision, isCurrent}]
  function addToGroup(folderPath, entry) {
    const key = folderPath.join("/");
    if (!groups.has(key)) groups.set(key, { folderPath, entries: [] });
    groups.get(key).entries.push(entry);
  }

  for (const doc of documents) {
    const typeFolder = EXPORT_FOLDER_BY_TYPE[doc.document_type] || EXPORT_FOLDER_BY_TYPE.other;
    if (!includeHistory) {
      if (!doc.currentRevision) continue;
      addToGroup([typeFolder], { doc, revision: doc.currentRevision, isCurrent: true });
    } else {
      const revisions = (doc.revisions || []).slice().sort((a, b) => b.revision_number - a.revision_number);
      if (!revisions.length) continue;
      const docFolderName = sanitizeExportFilename(doc.doc_number ? `${doc.doc_number} - ${doc.title}` : doc.title);
      for (const rev of revisions) {
        const isCurrent = rev.id === doc.current_revision_id;
        addToGroup([typeFolder, docFolderName, isCurrent ? "Current" : "Revision History"], { doc, revision: rev, isCurrent });
      }
    }
  }

  const plan = [];
  for (const { folderPath, entries } of groups.values()) {
    const filenames = dedupeExportFilenames(entries.map((e) => exportFilenameFor(e.doc, e.revision)));
    entries.forEach((entry, i) => plan.push({ ...entry, folderPath, filename: filenames[i] }));
  }
  return plan;
}

// Builds and downloads a ZIP for the given documents — current
// revision only by default, or every revision (Current/ +
// "Revision History"/ subfolders per document) when includeHistory is
// true. JSZip is loaded on demand, same-origin, from
// js/vendor/jszip/ — see js/vendor/README.md.
export async function exportDocumentsZip(projectName, documents, { includeHistory = false } = {}) {
  const plan = planDocumentExport(documents, { includeHistory });
  const totalBytes = plan.reduce((sum, e) => sum + (e.revision.file_size || 0), 0);
  if (totalBytes > EXPORT_MAX_TOTAL_BYTES) {
    throw new Error(`This export is approximately ${(totalBytes / 1024 / 1024).toFixed(0)} MB, over the ${EXPORT_MAX_TOTAL_BYTES / 1024 / 1024} MB export limit. Narrow your selection or filters and try again.`);
  }
  if (!plan.length) {
    throw new Error("None of the selected documents have a file to export.");
  }

  const { default: JSZip } = await import("./vendor/jszip/jszip.min.mjs");
  const zip = new JSZip();
  const projectFolder = zip.folder(sanitizeExportFilename(projectName));
  const exportedDate = todayISO();
  const manifestRows = [];

  for (const entry of plan) {
    const blob = await downloadDocumentFile(entry.revision);
    let folder = projectFolder;
    entry.folderPath.forEach((seg) => { folder = folder.folder(seg); });
    folder.file(entry.filename, blob);
    manifestRows.push({
      project: projectName,
      title: entry.doc.title,
      type: DOCUMENT_TYPE_LABEL[entry.doc.document_type] || entry.doc.document_type,
      docNumber: entry.doc.doc_number,
      revision: entry.revision.revision_number,
      status: entry.isCurrent ? entry.doc.status : "superseded",
      originalFilename: entry.revision.file_name,
      exportFilename: entry.filename,
      exportedDate,
    });
  }

  projectFolder.file("Export Manifest.csv", buildExportManifestCsv(manifestRows));

  const blob = await zip.generateAsync({ type: "blob" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${sanitizeExportFilename(projectName)} - Documents Export.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}


// ─── Programme Control (Priority 11, Phase 2) ────────────────────
// Project -> Programme -> Programme Activity. Server-side triggers
// (sql/schema.sql, v35 — programmes_before_write(),
// programme_activities_before_write()) are the real authority for
// org_id/project_id derivation, plot/assignee validation, and the
// percent_complete/actual_finish status coupling; these helpers exist
// only so every page shares one query shape, the same convention every
// prior priority's own data-access section already established.
//
// Hybrid architecture: this is NOT a scheduling engine. An external
// programme (MS Project / Asta / Excel) remains the actual planning
// tool — see tracker/README.md for the full design rationale. This
// phase deliberately has no dependency graph, no Gantt, no
// versioning/re-baselining, and no dashboard/weekly-report
// integration yet (those are explicit future phases).
export const PROGRAMME_STATUSES = ["draft", "active", "archived"];
export const PROGRAMME_STATUS_LABEL = { draft: "Draft", active: "Active", archived: "Archived" };
export const PROGRAMME_STATUS_BADGE = { draft: "badge-grey", active: "badge-green", archived: "badge-grey" };

export const ACTIVITY_STATUSES = ["not_started", "in_progress", "complete", "cancelled"];
export const ACTIVITY_STATUS_LABEL = { not_started: "Not Started", in_progress: "In Progress", complete: "Complete", cancelled: "Cancelled" };
export const ACTIVITY_STATUS_BADGE = { not_started: "badge-grey", in_progress: "badge-blue", complete: "badge-green", cancelled: "badge-grey" };

export async function listProgrammes(projectId) {
  const { data, error } = await supabase.from("programmes").select("*").eq("project_id", projectId).order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

// The one row most pages actually want — a project's current active
// programme, or null if it doesn't have one yet (still in draft, or
// never set up). Never assumes there's exactly one; if more than one
// somehow existed it would be a data anomaly the unique partial index
// already prevents at the database level.
export async function getActiveProgramme(projectId) {
  const { data, error } = await supabase.from("programmes").select("*").eq("project_id", projectId).eq("status", "active").maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function createProgramme(projectId, { name } = {}) {
  const { data, error } = await supabase.from("programmes").insert({ project_id: projectId, name: name || "Programme" }).select().single();
  if (error) throw error;
  return data;
}

export async function updateProgrammeStatus(programmeId, status) {
  const { data, error } = await supabase.from("programmes").update({ status }).eq("id", programmeId).select().single();
  if (error) throw error;
  return data;
}
export async function activateProgramme(programmeId) { return updateProgrammeStatus(programmeId, "active"); }
export async function archiveProgramme(programmeId) { return updateProgrammeStatus(programmeId, "archived"); }

export async function updateProgramme(programmeId, fields) {
  const { data, error } = await supabase.from("programmes").update(fields).eq("id", programmeId).select().single();
  if (error) throw error;
  return data;
}

export async function listProgrammeActivities(programmeId, { status } = {}) {
  // Paged (see fetchAllRows above) — a large imported programme can
  // exceed PostgREST's 1,000-row cap. forecast_finish stays the
  // primary, caller-facing sort; id is only a tiebreaker so paging
  // itself is deterministic (ties on forecast_finish, nulls included,
  // would otherwise risk a row landing on the wrong side of a page
  // boundary).
  return fetchAllRows(() => {
    let query = supabase.from("programme_activities").select("*, plots(plot_number)").eq("programme_id", programmeId);
    if (status) query = query.eq("status", status);
    return query.order("forecast_finish", { ascending: true, nullsFirst: false }).order("id", { ascending: true });
  });
}

// "Programme complete" (v93) — a duration-weighted view of progress
// against the contractor's programme, read straight from whatever
// activities the caller already has. Deliberately separate from
// projects.actual_progress_pct (the stored, plot-stage-based site
// figure recalculated server-side — see the Site Actual Progress note
// above): many programmes (Red Dragon's included) tag no activity to
// a plot at all, so that stored figure can sit still while programme
// items are completed. This is shown ALONGSIDE it, never in place of
// it, and nothing here writes back to the database.
//
// Each activity contributes weight x (percent_complete/100), with a
// complete activity always counted as 100 regardless of what
// percent_complete happens to hold — the same coupling
// programme_activities_before_write() enforces server-side on that
// transition. Weight is the planned duration in days (planned_finish
// minus planned_start, at least 1), falling back to the forecast pair
// when planned dates are missing, else a flat weight of 1. Milestones
// are always weight 1 — a point-in-time event has no duration to
// weight by. Cancelled activities are excluded entirely, not weighted
// at 0: abandoned scope shouldn't dilute the denominator either, and
// so (v99) is any activity with exclude_from_progress set — a
// header/summary/resource row (the programme's own title, "Prelims",
// a named site role) that spans most or all of the job and would
// otherwise swamp the real construction activities' own weight. See
// apply_programme_auto_exclude()/compute_programme_complete_pct() in
// sql/schema.sql for the identical server-side rule this mirrors —
// kept in lockstep deliberately (tests/frontend/programme_complete_figure.test.mjs
// asserts the two agree), since this is the same figure shown here
// and recalculated there for progress_source='programme'.
// Returns null, not 0, when there's nothing countable (including no
// activities at all), so a caller with no active programme can pass
// [] and get the same "render nothing" signal.
function programmeActivityDurationWeight(activity) {
  if (activity.planned_start && activity.planned_finish) {
    return Math.max(1, diffCalendarDays(activity.planned_finish, activity.planned_start));
  }
  if (activity.forecast_start && activity.forecast_finish) {
    return Math.max(1, diffCalendarDays(activity.forecast_finish, activity.forecast_start));
  }
  return 1;
}

// v101: is_summary rides along too — a genuine rollup/summary bar
// (flagged by the import, never by the v99 auto/manual tick) must
// never count, the same way a cancelled or already-excluded row
// doesn't. See compute_programme_complete_pct() in sql/schema.sql for
// the identical server-side rule. Shared by computeProgrammeComplete()
// below and describeProgrammeActivityCounting() — one predicate, so
// the two can never quietly drift apart.
export function countableProgrammeActivities(activities) {
  return (activities || []).filter((a) => a.status !== "cancelled" && !a.exclude_from_progress && !a.is_summary);
}

// PR2 (make the figures agree): the "152 activities" a page's own
// tally of ALL activities and the "123 counted" figure
// computeProgrammeComplete() is actually weighted over are two
// genuinely different numbers (152 minus the cancelled/excluded/
// summary rows that don't count towards progress) — this used to
// reach the screen as two unrelated figures with nothing joining them
// up. Returns the three numbers a page needs to say so explicitly,
// e.g. "123 of 152 counted (29 excluded)".
export function describeProgrammeActivityCounting(activities) {
  const total = (activities || []).length;
  const counted = countableProgrammeActivities(activities).length;
  return { total, counted, excluded: total - counted };
}

// Review fix: the first wording here ("N excluded as cancelled/summary
// rows") named only the AUTOMATIC reason — but a row is just as often
// left out because someone manually unticked an otherwise-ordinary row
// in the "Counts?" column (see help.html), which has nothing to do
// with it being cancelled or a summary row. On Red Dragon live, of 29
// not counted only 4 are actually auto-excluded (cancelled/summary);
// the other 25 are manual unticks. One shared sentence, named here
// once, so every page that shows this explanation says the same
// (accurate) thing rather than each guessing at a cause.
export function programmeCountingNote(counting) {
  if (!counting || counting.excluded <= 0) return "";
  return ` — ${counting.counted} of ${counting.total} counted (${counting.excluded} not counted: auto-excluded or unticked in "Counts?")`;
}

export function computeProgrammeComplete(activities) {
  const countable = countableProgrammeActivities(activities);
  if (!countable.length) return null;
  let totalWeight = 0;
  let doneWeight = 0;
  for (const a of countable) {
    const weight = a.is_milestone ? 1 : programmeActivityDurationWeight(a);
    const pct = a.status === "complete" ? 100 : Number(a.percent_complete) || 0;
    totalWeight += weight;
    doneWeight += weight * (pct / 100);
  }
  return totalWeight > 0 ? (doneWeight / totalWeight) * 100 : null;
}

// ─── Friendly check-constraint messages (programme_activities) ─────
// The database stays the authority: these CHECK constraints (sql/
// schema.sql's programme_activities table, plus v99's exclude-source
// check) reject a bad row with Postgres error 23514 and a message like
// 'new row for relation "programme_activities" violates check
// constraint "programme_activities_check"', which means nothing to a
// site manager. Postgres auto-named the three unnamed date checks
// _check/_check1/_check2 in declaration order (confirmed against live).
// Each known constraint gets its own message; anything else falls back
// to a generic one rather than the raw text.
export const PROGRAMME_ACTIVITY_CHECK_MESSAGES = {
  programme_activities_check: "Planned finish can't be before planned start.",
  programme_activities_check1: "Forecast finish can't be before forecast start.",
  programme_activities_check2: "Actual finish can't be before actual start.",
  programme_activities_percent_complete_check: "% complete must be between 0 and 100.",
  programme_activities_status_check: "That isn't a valid activity status.",
  programme_activities_exclude_source_check: "That isn't a valid 'counts towards progress' setting.",
};
export const PROGRAMME_ACTIVITY_CHECK_FALLBACK = "One of this activity's values isn't allowed. Check its dates are in order (each finish on or after its start) and % complete is between 0 and 100.";

// Returns a friendly Error for a 23514 check violation, or the original
// error untouched for anything else (RLS, network, trigger messages
// that are already written for people, etc.).
export function friendlyProgrammeActivityError(err) {
  if (!err) return err;
  const text = `${err.message || ""} ${err.details || ""}`;
  const isCheck = String(err.code || "") === "23514" || /violates check constraint/i.test(text);
  if (!isCheck) return err;
  const m = text.match(/check constraint "([^"]+)"/i);
  const message = (m && PROGRAMME_ACTIVITY_CHECK_MESSAGES[m[1]]) || PROGRAMME_ACTIVITY_CHECK_FALLBACK;
  const friendly = new Error(message);
  friendly.code = err.code || "23514";
  friendly.constraint = m ? m[1] : null;
  friendly.cause = err;
  return friendly;
}

// Client-side mirror of the three date checks, so the form can say
// what's wrong before submitting. `isNew` applies the insert-time
// default programme_activities_before_write() adds (a blank forecast
// start/finish becomes the planned one), and `today` covers the
// trigger stamping a blank actual_finish with today when an activity
// becomes complete — both would otherwise trip a check the user never
// saw. Returns the first problem as a message, or null when the dates
// are fine. The database still decides; this is feedback only.
export function validateProgrammeActivityDates(fields, { isNew = false, becomingComplete = false, today = todayISO() } = {}) {
  const forecastStart = fields.forecast_start || (isNew ? fields.planned_start : null) || null;
  const forecastFinish = fields.forecast_finish || (isNew ? fields.planned_finish : null) || null;
  const actualFinish = fields.actual_finish || (becomingComplete ? today : null) || null;
  if (fields.planned_start && fields.planned_finish && fields.planned_finish < fields.planned_start) {
    return PROGRAMME_ACTIVITY_CHECK_MESSAGES.programme_activities_check;
  }
  if (forecastStart && forecastFinish && forecastFinish < forecastStart) {
    return PROGRAMME_ACTIVITY_CHECK_MESSAGES.programme_activities_check1;
  }
  if (fields.actual_start && actualFinish && actualFinish < fields.actual_start) {
    return fields.actual_finish
      ? PROGRAMME_ACTIVITY_CHECK_MESSAGES.programme_activities_check2
      : "Actual start is in the future, so this can't be marked complete today. Set an actual finish on or after the actual start, or correct the actual start.";
  }
  return null;
}

export async function createProgrammeActivity(programmeId, fields) {
  const { data, error } = await supabase.from("programme_activities").insert({ programme_id: programmeId, ...fields }).select("*, plots(plot_number)").single();
  if (error) throw friendlyProgrammeActivityError(error);
  return data;
}

export async function updateProgrammeActivity(activityId, fields) {
  const { data, error } = await supabase.from("programme_activities").update(fields).eq("id", activityId).select("*, plots(plot_number)").single();
  if (error) throw friendlyProgrammeActivityError(error);
  return data;
}

export async function deleteProgrammeActivity(activityId) {
  const { error } = await supabase.from("programme_activities").delete().eq("id", activityId);
  if (error) throw error;
}

// "Create Action" from a programme exception (Priority 11, Phase 4) —
// an explicit, user-initiated call, never automatic. Automatically
// creating an Action for every overdue/forecast-late activity would
// generate exactly the noise the brief warns against; a person
// decides an exception is worth tracking as accountable work, the
// same judgement createActionFromFinding()/createActionFromSnag()
// already require. Mirrors them exactly: creates the action, then
// links the ORIGIN (the programme activity) back to its CONSEQUENCE
// (the action) via action_id — never the reverse, keeping the Actions
// Engine uncoupled from Programme Control.
export async function createActionFromProgrammeActivity(activity, { title, description = null, assignedTo = null, priority = "medium", dueDate = null }) {
  const action = await createAction(activity.project_id, { title, description, priority, assignedTo, dueDate, plotId: activity.plot_id || null });
  const updated = await updateProgrammeActivity(activity.id, { action_id: action.id });
  return { action, activity: updated };
}

// Pure — builds a human-readable description pre-fill from an
// activity's real planned/forecast/variance data (never a database
// call, never invents a cause). Programme Control can only ever say
// WHAT is late, never WHY — see tracker/README.md's "do not confuse
// programme delay with cause" note; a person fills in the actual
// reason/action required when they create the Action. `cats` is the
// same categoriseProgrammeActivity() result the caller already has
// from rendering the row.
export function buildProgrammeActionContext(activity, cats) {
  const lines = [`Programme activity: ${activity.title}`];
  if (activity.plots?.plot_number) lines.push(`Plot: ${activity.plots.plot_number}`);
  if (activity.planned_finish) lines.push(`Planned finish: ${activity.planned_finish}`);
  if (activity.forecast_finish) lines.push(`Forecast finish: ${activity.forecast_finish}`);
  if (cats.forecastVarianceDays !== null && cats.forecastVarianceDays !== undefined) {
    lines.push(`Forecast variance: ${cats.forecastVarianceDays > 0 ? "+" : ""}${cats.forecastVarianceDays} day${Math.abs(cats.forecastVarianceDays) === 1 ? "" : "s"}`);
  }
  if (cats.overdue) lines.push("Status: overdue against planned finish");
  else if (cats.forecastLate) lines.push("Status: forecast late against planned finish");
  return lines.join("\n");
}

// ─── XLSX import architecture (contract only — no reader/UI yet) ────
// This phase deliberately stops short of a working importer (brief
// section 12: "First establish... the import data contract... do not
// build the complete import UI yet"). What follows is the CONTRACT a
// future importer will implement against — the shape of a valid row,
// how it's validated, and how it's matched against existing activities
// for create-vs-update — all pure, synchronous, and fully testable
// without ever touching XLSX.read() or the network. Reading a real
// workbook (via the xlsx@0.18.5 already used for Export Trackers) and
// the column-mapping/preview UI are Phase 3 work.

// The columns a future importer will recognise. "external_id" is
// deliberately the FIRST-CLASS identity field — see
// matchImportRowToActivity() below for why title alone is never a
// safe key. Column names here are the CONTRACT's own vocabulary, not
// tied to any one spreadsheet's literal header text — column mapping
// (letting a user say "my 'Task Name' column means title") is UI work
// for the actual importer, not this phase.
export const PROGRAMME_IMPORT_COLUMNS = ["external_id", "title", "plot_number", "is_milestone", "planned_start", "planned_finish", "summary", "percent_complete"];

// Accepts a small set of unambiguous shapes a spreadsheet cell might
// actually contain: an ISO date string, an Excel serial date number
// (SheetJS can hand these back as raw numbers depending on cell
// formatting), or a JS Date (SheetJS's own `cellDates: true` option
// would produce this). Anything else is treated as invalid rather than
// guessed at — a wrong silent guess is worse than a row the user has
// to fix by hand.
const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30); // day 0 in Excel's (incorrect but universal) date system

// Validates a real calendar date (rejects e.g. "2026-02-30", which
// plain `new Date()` would silently roll forward into March) and
// formats it as YYYY-MM-DD, entirely via UTC fields — never local
// ones. y/m/d are calendar numbers, not zero-indexed.
function formatCalendarDateUTC(y, m, d) {
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

// Accepts the shapes a real construction-programme spreadsheet cell
// can actually contain: a genuine Excel date cell (arrives as a JS
// Date when the workbook was read with cellDates:true — see
// readWorkbookFile() below), an Excel serial date NUMBER (a cell
// that's a date but wasn't formatted as one, so SheetJS hands back
// the raw serial instead), an ISO date string (optionally with a time
// component, which is truncated — never shifted through a timezone
// conversion), or a UK-style DD/MM/YYYY or DD-MM-YYYY string
// (optionally with a time suffix too). Anything else is treated as
// invalid rather than guessed at — a wrong silent guess is worse than
// a row the user has to fix by hand.
//
// Timezone correctness (the one thing this function has to get
// exactly right, and the one it got backwards until v100 — see the
// `instanceof Date` branch's own note below): Excel date SERIALS — a
// plain number of days since the 1899-12-30 epoch — have no timezone
// concept at all, and are read via UTC fields a few lines down for
// exactly that reason: EXCEL_EPOCH_MS is itself a UTC instant, so
// adding whole days to it and reading the result back with
// getUTCFullYear/Month/Date is the only self-consistent way to turn
// "day N since the epoch" into a calendar date. A JS Date object is a
// different matter entirely once SheetJS has already built one from
// that serial (cellDates:true) — see below.
export function parseImportDate(value) {
  if (value === null || value === undefined || value === "") return { ok: true, value: null };
  if (value instanceof Date) {
    if (isNaN(value.getTime())) return { ok: false };
    // SheetJS's cellDates:true option hands back a Date built via
    // `new Date(y, m-1, d, H, M, S)` — a LOCAL-time constructor call,
    // not a UTC one — so its LOCAL calendar fields (getFullYear/
    // getMonth/getDate) are the exact date the user sees in the
    // sheet. Reading it back with the UTC getters instead (as this
    // function did before v100) re-interprets that local wall-clock
    // instant through whatever UTC offset happens to be in effect at
    // that moment — in BST (Europe/London, UTC+1, April–October)
    // every such Date lands one hour before local midnight in UTC
    // terms, so its UTC calendar date reads one day early. This is
    // the exact bug behind the live Red Dragon programme's April–
    // October rows all importing a day early; see the PR description
    // for why those existing rows are left as-is rather than
    // corrected here.
    const formatted = formatCalendarDateUTC(value.getFullYear(), value.getMonth() + 1, value.getDate());
    return formatted ? { ok: true, value: formatted } : { ok: false };
  }
  if (typeof value === "number" && isFinite(value)) {
    // Floor, not round — a serial's fractional part is a time-of-day
    // within that calendar day (e.g. 46096.75 = 6pm on day 46096);
    // rounding could bump a late-afternoon time into the next day.
    const ms = EXCEL_EPOCH_MS + Math.floor(value) * 86400000;
    const d = new Date(ms);
    if (isNaN(d.getTime())) return { ok: false };
    return { ok: true, value: d.toISOString().slice(0, 10) };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return { ok: true, value: null };
    const iso = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/);
    if (iso) {
      const formatted = formatCalendarDateUTC(Number(iso[1]), Number(iso[2]), Number(iso[3]));
      return formatted ? { ok: true, value: formatted } : { ok: false };
    }
    const uk = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[T ].*)?$/);
    if (uk) {
      const formatted = formatCalendarDateUTC(Number(uk[3]), Number(uk[2]), Number(uk[1]));
      return formatted ? { ok: true, value: formatted } : { ok: false };
    }
    return { ok: false };
  }
  return { ok: false };
}

// A programme import's "Rows that will be skipped" list (brief section
// 2) needs to tell a genuine activity apart from an instruction/legend
// row some exported programmes carry — e.g. a Gantt chart's own
// annotation row explaining how to read a column, prefixed with an
// arrow glyph by convention. Deliberately narrow: only a leading arrow
// glyph disqualifies a row — a missing date, a long title, or a title
// that merely contains words like "note" or "Gantt bar" must never be
// mistaken for this (real activity titles can be up to ~90 characters
// and contain en dashes).
export function isProgrammeInstructionRow(title) {
  const trimmed = typeof title === "string" ? title.trim() : "";
  return trimmed.startsWith("←") || trimmed.startsWith("→");
}

// Validates ONE parsed spreadsheet row against the import contract.
// Returns { valid: true, activity: {...} } with a clean, ready-to-
// insert/update field set, or { valid: false, errors: [...] } with
// every problem found (not just the first) — so a preview UI can show
// a row's full set of issues in one pass rather than a fix-one-see-
// the-next loop. Never touches the network or an existing activity
// list; matching against what already exists is
// matchImportRowToActivity()'s job, kept separate on purpose (the
// same "pure planning, separate from I/O" split planDocumentExport()
// already established for bulk export).
export function validateImportRow(row) {
  const errors = [];
  const title = typeof row.title === "string" ? row.title.trim() : "";
  if (!title) errors.push("Title is required.");
  if (isProgrammeInstructionRow(title)) errors.push("Instruction/legend row, not a programme activity — skipped.");

  const plannedStart = parseImportDate(row.planned_start);
  if (!plannedStart.ok) errors.push(`Invalid planned_start: "${row.planned_start}".`);
  const plannedFinish = parseImportDate(row.planned_finish);
  if (!plannedFinish.ok) errors.push(`Invalid planned_finish: "${row.planned_finish}".`);
  if (plannedStart.ok && plannedFinish.ok && plannedStart.value && plannedFinish.value && plannedFinish.value < plannedStart.value) {
    errors.push("planned_finish cannot be before planned_start.");
  }

  let percentComplete;
  if (row.percent_complete !== undefined && row.percent_complete !== null && row.percent_complete !== "") {
    const n = Number(row.percent_complete);
    if (!isFinite(n) || n < 0 || n > 100) {
      errors.push(`Invalid percent_complete: "${row.percent_complete}" (must be 0-100).`);
    } else {
      percentComplete = n;
    }
  }

  // v101: Summary — OPTIONAL. `summaryProvided` tracks whether this
  // row's payload carries the `summary` key AT ALL (not merely
  // whether its value is truthy) — see mapRowsToImportRows() below,
  // which omits the key entirely (rather than sending it as null)
  // when the user never mapped a Summary column for this import.
  // That distinction is what lets a later import WITHOUT the column
  // leave an existing summary flag alone (brief: "Re-importing
  // without the column must not clear an existing summary flag"),
  // while a MAPPED column's genuinely blank cell for one row still
  // means "not a summary" for that row, same as every other optional
  // column. Accepts Y/yes/true/1 (string or already-typed); anything
  // else is simply "not a summary", the same lenient, no-error
  // precedent is_milestone already sets just above — not every
  // unrecognised value in an optional boolean-ish column is worth
  // blocking an import over.
  const summaryProvided = row.summary !== undefined;
  const isSummary = summaryProvided && ["y", "yes", "true", "1"].includes(String(row.summary).trim().toLowerCase());

  const externalId = typeof row.external_id === "string" ? row.external_id.trim() : (row.external_id ? String(row.external_id).trim() : "");

  if (errors.length) return { valid: false, errors };

  return {
    valid: true,
    activity: {
      externalId: externalId || null,
      title,
      plotNumber: row.plot_number ? String(row.plot_number).trim() : null,
      isMilestone: row.is_milestone === true || row.is_milestone === "true" || row.is_milestone === "TRUE" || row.is_milestone === 1,
      plannedStart: plannedStart.value,
      plannedFinish: plannedFinish.value,
      percentComplete,
      summaryProvided,
      isSummary,
    },
  };
}

// Stable-identity strategy for "is this the same activity I imported
// last week?" (brief section 12's central question):
//   1. external_id, when the source programme provides one (MS
//      Project/Asta/Primavera exports typically carry a stable
//      Activity ID/UID column) — matched within the SAME programme
//      only (document_id-scoped, mirroring how document_revisions'
//      own numbering is scoped to one document, never global).
//   2. Falling back to (plot_number, title) when no external_id is
//      present — the same "match by natural key, case/whitespace-
//      normalised" idiom already used for the Documents backfill
//      (project_id+document_type+title) and the general-snag-list
//      get-or-create in weekly-report-form.html. Title alone is
//      deliberately NOT enough on its own (the brief's own warning) —
//      two different plots very plausibly share an identical activity
//     title ("1st Fix - Electrical"), so plot is required alongside it.
//   3. No match by either method -> this is a new activity (create).
// Never mutates anything — returns the matching existing activity (or
// null), for the caller to decide create vs. update.
export function matchImportRowToActivity(parsedRow, existingActivities) {
  if (parsedRow.externalId) {
    const byExternalId = existingActivities.find((a) => a.external_id === parsedRow.externalId);
    if (byExternalId) return byExternalId;
    return null;
  }
  const normalisedTitle = parsedRow.title.trim().toLowerCase();
  return existingActivities.find((a) =>
    (a.external_id === null || a.external_id === undefined) &&
    (a.title || "").trim().toLowerCase() === normalisedTitle &&
    (a.plotNumber || a.plot_number || null) === (parsedRow.plotNumber || null)
  ) || null;
}

// Fields an import is allowed to touch vs. fields this application
// owns once an activity exists (brief section 13 — "do not allow a
// subsequent import to silently overwrite application-controlled
// forecast or actual fields"). Imported fields describe what the
// EXTERNAL programme says should happen; everything else (forecast,
// actual, status, percent_complete, assigned_to) is this app's own
// control-layer data and must never be clobbered by a re-import.
export const PROGRAMME_IMPORT_OWNED_FIELDS = ["title", "planned_start", "planned_finish", "is_milestone", "external_id", "plot_id"];
export const PROGRAMME_APP_OWNED_FIELDS = ["forecast_start", "forecast_finish", "actual_start", "actual_finish", "status", "percent_complete", "assigned_to"];

// Builds the plan for one import batch: which validated rows become a
// new activity, which match an existing one (an UPDATE touching only
// PROGRAMME_IMPORT_OWNED_FIELDS — never forecast/actual/status), and
// which rows failed validation — all computed with zero network
// access, exactly like planDocumentExport()'s own "plan first, act
// later" split. `plotIdByNumber` resolves a row's plot_number to a
// real plot_id (or null if unmatched/unset) — supplied by the caller,
// since only it can query the project's real plots.
export function planProgrammeImport(rows, existingActivities, plotIdByNumber = {}) {
  const results = rows.map((row, index) => ({ index, row, ...validateImportRow(row) }));

  const seenExternalIds = new Map();
  for (const r of results) {
    if (!r.valid || !r.activity.externalId) continue;
    if (seenExternalIds.has(r.activity.externalId)) {
      const firstIndex = seenExternalIds.get(r.activity.externalId);
      r.valid = false;
      r.errors = [`Duplicate external_id "${r.activity.externalId}" — already used by row ${firstIndex + 1} in this import.`];
      delete r.activity;
    } else {
      seenExternalIds.set(r.activity.externalId, r.index);
    }
  }

  const toCreate = [];
  const toUpdate = [];
  const invalid = [];
  for (const r of results) {
    if (!r.valid) { invalid.push({ index: r.index, errors: r.errors }); continue; }
    const existing = matchImportRowToActivity(r.activity, existingActivities);
    const plotId = r.activity.plotNumber ? (plotIdByNumber[r.activity.plotNumber] || null) : null;
    const fields = {
      title: r.activity.title,
      planned_start: r.activity.plannedStart,
      planned_finish: r.activity.plannedFinish,
      is_milestone: r.activity.isMilestone,
      external_id: r.activity.externalId,
      plot_id: plotId,
    };
    if (existing) {
      toUpdate.push({ index: r.index, activityId: existing.id, fields });
    } else {
      toCreate.push({ index: r.index, fields });
    }
  }

  return { toCreate, toUpdate, invalid };
}

// ─── XLSX Programme Import — workflow (Phase 3) ──────────────────
// A CONTROLLED construction-programme ingestion workflow, not a
// generic spreadsheet importer — see tracker/README.md for the full
// design. Reads the workbook entirely client-side (never sent to any
// external service), reusing the exact xlsx@0.18.5 already loaded
// on-demand for Export Trackers (plot-handovers.html) — no second
// spreadsheet library introduced. The actual write is
// importProgrammeActivities() below, a thin wrapper around the
// confirmed-import transaction (sql/schema.sql v36,
// import_programme_activities()) — that RPC is the real authority;
// everything else here exists to build an accurate PREVIEW of what it
// will do, and to get a real workbook into the plain row-object shape
// validateImportRow()/matchImportRowToActivity() (Phase 2) already
// understand.

// 10MB is generous for a programme workbook; this is a client-side UX
// safeguard for the parsing step (avoid hanging the browser on a huge
// file), not a security boundary — the file is never stored anywhere
// unless the user separately opts to retain it as a controlled
// document (see the optional retention note near the bottom), which
// THEN goes through uploadControlledDocument()'s own real size/MIME
// enforcement.
export const IMPORT_MAX_FILE_BYTES = 10 * 1024 * 1024;

// Pre-network validation of the selected file itself — UX only,
// matching uploadPhoto()'s own "fast, friendly rejection" precedent;
// nothing downstream trusts this alone. readWorkbookFile() below is
// the real check (a file can have a ".xlsx" name and still not
// actually be a workbook).
export function validateImportFile(file) {
  if (!file) return { ok: false, error: "No file selected." };
  if (!/\.xlsx$/i.test(file.name || "")) return { ok: false, error: `"${file.name}" is not an .xlsx file.` };
  if (file.size === 0) return { ok: false, error: `"${file.name}" is empty.` };
  if (file.size > IMPORT_MAX_FILE_BYTES) return { ok: false, error: `"${file.name}" is ${(file.size / 1024 / 1024).toFixed(1)} MB — the limit is ${IMPORT_MAX_FILE_BYTES / 1024 / 1024} MB.` };
  return { ok: true };
}

// Reads a workbook entirely client-side and returns every worksheet's
// data as a plain array-of-arrays (row 0 = header row) — no XLSX
// object survives past this call, so everything downstream is plain,
// testable data. cellDates:true means a real Excel date cell arrives
// as a JS Date rather than a raw serial number, letting
// parseImportDate() handle both shapes uniformly. Throws a clear,
// specific error for a corrupted/non-workbook file or one with no
// worksheets at all — never returns a half-broken result.
export async function readWorkbookFile(file) {
  const XLSX = await import("./vendor/xlsx/xlsx.mjs");
  const buffer = await file.arrayBuffer();
  let workbook;
  try {
    workbook = XLSX.read(buffer, { type: "array", cellDates: true });
  } catch {
    throw new Error(`"${file.name}" could not be read as an Excel workbook — it may be corrupted, password-protected, or not a real .xlsx file.`);
  }
  const sheetNames = workbook.SheetNames || [];
  if (!sheetNames.length) {
    throw new Error(`"${file.name}" has no worksheets.`);
  }
  const sheets = {};
  for (const name of sheetNames) {
    sheets[name] = XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, raw: true, defval: null });
  }
  return { sheetNames, sheets };
}

// Splits a worksheet's raw array-of-arrays into its header row and
// data rows, dropping fully-blank trailing rows (routine in real
// spreadsheets) and normalising every row to the header's own width
// so a downstream lookup by column index is always safe, even for a
// row with trailing blank cells Excel simply omitted.
export function splitSheetHeaderAndRows(sheetAOA) {
  if (!sheetAOA || !sheetAOA.length) return { headers: [], rows: [] };
  const headers = (sheetAOA[0] || []).map((h) => (h === null || h === undefined ? "" : String(h).trim()));
  const rows = sheetAOA.slice(1)
    .filter((row) => (row || []).some((cell) => cell !== null && cell !== undefined && cell !== ""))
    .map((row) => headers.map((_, i) => (row[i] === undefined ? null : row[i])));
  return { headers, rows };
}

// Best-guess column mapping from a worksheet's real header text to
// this app's logical fields — a convenience the user must be able to
// override (brief §5: "Do not build AI-assisted column mapping"; this
// is plain keyword matching, nothing more). Checked in a deliberate
// field order (external_id before title, etc.) so a more specific
// header ("Activity ID") is claimed before a looser one ("Activity")
// can be miscategorised; a header already claimed by one field is
// never offered to another.
const COLUMN_MAPPING_HINTS = {
  external_id: ["activity id", "task id", "id", "ref", "reference", "uid", "unique id"],
  title: ["title", "activity name", "task name", "activity", "task", "description", "name"],
  plot_number: ["plot number", "plot no", "plot", "unit"],
  planned_start: ["planned start", "start date", "start"],
  planned_finish: ["planned finish", "finish date", "completion date", "end date", "finish", "completion", "end"],
  is_milestone: ["milestone"],
  // v101: both optional, matched after every field above so a header
  // this specific (e.g. an exact "Summary" or "% Complete" column) is
  // never miscategorised into a looser-matching field first.
  summary: ["summary", "is summary", "rollup", "summary bar", "summary row"],
  percent_complete: ["% complete", "percent complete", "pct complete", "% done", "percent done", "complete %", "progress", "progress %"],
};
const COLUMN_MAPPING_FIELD_ORDER = ["external_id", "title", "plot_number", "planned_start", "planned_finish", "is_milestone", "summary", "percent_complete"];

export function suggestColumnMapping(headers) {
  const mapping = {};
  const used = new Set();
  const normalised = (headers || []).map((h) => (h || "").toString().trim().toLowerCase());

  for (const field of COLUMN_MAPPING_FIELD_ORDER) {
    const hints = COLUMN_MAPPING_HINTS[field];
    let bestIndex = null;
    for (let i = 0; i < normalised.length; i++) {
      if (used.has(i)) continue;
      if (hints.includes(normalised[i])) { bestIndex = i; break; }
    }
    if (bestIndex === null) {
      for (let i = 0; i < normalised.length; i++) {
        if (used.has(i)) continue;
        if (hints.some((h) => normalised[i].includes(h))) { bestIndex = i; break; }
      }
    }
    if (bestIndex !== null) { mapping[field] = bestIndex; used.add(bestIndex); }
  }
  return mapping;
}

// Reshapes raw (header-indexed) worksheet rows into the plain,
// field-named objects validateImportRow() already understands, using
// the user-confirmed column mapping (a header index per logical
// field, or absent for an unmapped optional field). Purely a reshape
// — no validation happens here.
export function mapRowsToImportRows(rows, mapping) {
  return (rows || []).map((row, i) => ({
    client_row_index: i,
    external_id: mapping.external_id != null ? row[mapping.external_id] : null,
    title: mapping.title != null ? row[mapping.title] : null,
    plot_number: mapping.plot_number != null ? row[mapping.plot_number] : null,
    is_milestone: mapping.is_milestone != null ? row[mapping.is_milestone] : null,
    planned_start: mapping.planned_start != null ? row[mapping.planned_start] : null,
    planned_finish: mapping.planned_finish != null ? row[mapping.planned_finish] : null,
    // v101: `summary` is deliberately left OUT of this object entirely
    // (not set to null) when unmapped — `undefined` is the one value
    // JSON.stringify() drops from an object altogether, which is
    // exactly the "this import never asked about Summary at all"
    // signal validateImportRow()'s own summaryProvided (and, further
    // downstream, import_programme_activities()'s `v_row ? 'summary'`
    // check) relies on to leave an existing flag alone. percent_
    // complete needs no such distinction — a blank cell and an
    // unmapped column both correctly mean "no change" under this
    // column's own raise-only rule, so it's always present, null when
    // either.
    ...(mapping.summary != null ? { summary: row[mapping.summary] } : {}),
    percent_complete: mapping.percent_complete != null ? row[mapping.percent_complete] : null,
  }));
}

// Builds the full reconciliation PREVIEW — a client-side MIRROR of
// import_programme_activities()'s own matching logic (sql/schema.sql
// v36), for immediate feedback only, the same "client-side mirror,
// server stays the real authority" convention
// validActionStatusTransitions() already established for actions. The
// RPC re-validates everything shown here against the real database
// state at confirmation time (which may have changed since this
// preview was built — e.g. someone else imported in the meantime) and
// is the only actual source of truth for what gets written.
//
// Deliberately separate from Phase 2's planProgrammeImport() (left
// completely untouched, still exactly what its own tests exercise) —
// this adds three things that function doesn't do: ambiguous-
// fallback-match detection (never silently picks one), an
// updated-vs-unchanged split (comparing against the real existing
// row, not just "matched -> update"), and "missing from import"
// (existing activities this batch never touched at all — never
// deleted or archived, only flagged).
export function buildImportReconciliation(rows, existingActivities, plotIdByNumber = {}) {
  const results = rows.map((row, index) => ({ index, row, ...validateImportRow(row) }));

  const externalIdCounts = new Map();
  results.forEach((r) => {
    if (r.valid && r.activity.externalId) {
      externalIdCounts.set(r.activity.externalId, (externalIdCounts.get(r.activity.externalId) || 0) + 1);
    }
  });

  const toCreate = [];
  const toUpdate = [];
  const unchanged = [];
  const invalid = [];
  const matchedActivityIds = new Set();

  for (const r of results) {
    if (!r.valid) { invalid.push({ index: r.index, errors: r.errors }); continue; }

    if (r.activity.externalId && externalIdCounts.get(r.activity.externalId) > 1) {
      invalid.push({ index: r.index, errors: [`Duplicate external_id "${r.activity.externalId}" appears more than once in this import.`] });
      continue;
    }

    // A plot_number was supplied but couldn't be confidently resolved
    // to a real plot in this project — never guess (brief §9): the
    // activity is still created/updated, just left unattached, with
    // the ambiguity surfaced via plotUnmatched for the preview to show.
    const plotUnmatched = Boolean(r.activity.plotNumber) && !plotIdByNumber[r.activity.plotNumber];
    const plotId = r.activity.plotNumber ? (plotIdByNumber[r.activity.plotNumber] || null) : null;

    let existing = null;
    if (r.activity.externalId) {
      existing = existingActivities.find((a) => a.external_id === r.activity.externalId) || null;
    } else {
      const candidates = existingActivities.filter((a) =>
        (a.external_id === null || a.external_id === undefined) &&
        (a.title || "").trim().toLowerCase() === r.activity.title.trim().toLowerCase() &&
        (a.plot_id || null) === (plotId || null)
      );
      if (candidates.length > 1) {
        invalid.push({ index: r.index, errors: ["Ambiguous match — more than one existing activity matches this title/plot with no external_id. Add an external_id to disambiguate, or resolve the duplicates manually first."] });
        continue;
      }
      existing = candidates[0] || null;
    }

    // v101: percent_complete is always present (raise-only — a blank
    // cell and an unmapped column both mean "no change", so null is
    // the correct, always-safe value either way). is_summary is only
    // set here when THIS import actually asked about Summary for this
    // row (summaryProvided) — left `undefined` otherwise, which
    // JSON.stringify() drops from the eventual RPC payload entirely,
    // leaving an existing flag exactly as it was (see validateImportRow()'s
    // own comment on summaryProvided for why key-presence, not mere
    // truthiness, is what must survive all the way to the server).
    const fields = {
      title: r.activity.title,
      planned_start: r.activity.plannedStart,
      planned_finish: r.activity.plannedFinish,
      is_milestone: r.activity.isMilestone,
      external_id: r.activity.externalId,
      plot_id: plotId,
      percent_complete: r.activity.percentComplete ?? null,
      is_summary: r.activity.summaryProvided ? r.activity.isSummary : undefined,
    };

    if (!existing) {
      toCreate.push({ index: r.index, fields, plotUnmatched });
      continue;
    }

    matchedActivityIds.add(existing.id);
    // is_summary is deliberately NOT one of PROGRAMME_IMPORT_OWNED_FIELDS
    // checked below — that loop's blanket `?? null` comparison would
    // read an omitted (undefined) fields.is_summary as null and wrongly
    // call that "changed" against an existing `true`, the exact
    // clear-on-re-import bug requirement 2 warns against; checked only
    // when summaryProvided is true instead. A row otherwise IDENTICAL
    // in every import-owned field is still correctly flagged as a
    // pending update when the import would RAISE its % complete (Red
    // Dragon's own real scenario: same title, same dates, only the %
    // needs to catch up) — this only affects the preview's own New/
    // Update/Unchanged label, never whether the row reaches the server
    // (see programme-import.html's confirm handler, which now sends
    // every valid row, not just toCreate/toUpdate, for exactly this
    // reason).
    const summaryChanged = r.activity.summaryProvided && Boolean(existing.is_summary) !== r.activity.isSummary;
    const wouldRaise = r.activity.percentComplete !== undefined && Number(r.activity.percentComplete) > (Number(existing.percent_complete) || 0);
    const changed = PROGRAMME_IMPORT_OWNED_FIELDS.some((key) => (existing[key] ?? null) !== (fields[key] ?? null)) || summaryChanged || wouldRaise;
    if (changed) {
      toUpdate.push({ index: r.index, activityId: existing.id, existing, fields, plotUnmatched });
    } else {
      unchanged.push({ index: r.index, activityId: existing.id, fields });
    }
  }

  const missing = existingActivities.filter((a) => !matchedActivityIds.has(a.id));

  return { toCreate, toUpdate, unchanged, missing, invalid };
}

// The confirmed-import transaction (sql/schema.sql v36,
// import_programme_activities()) — the ONLY code path that actually
// writes an import's rows. Re-validates authorization, duplicate/
// ambiguous matches, and field ownership entirely server-side; this
// wrapper is a thin pass-through, not a second source of truth. Runs
// as one atomic operation (a single plpgsql function body/
// transaction) — a genuinely unexpected failure rolls back everything
// this call attempted; an anticipated per-row problem (duplicate
// external_id, ambiguous match, cross-project plot) is reported back
// in the result's `rejected` array instead, and does not block the
// other rows in the same batch from committing.
export async function importProgrammeActivities(programmeId, rows) {
  const { data, error } = await supabase.rpc("import_programme_activities", { p_programme_id: programmeId, p_rows: rows });
  if (error) {
    // The import runs as one transaction, so a check violation on any
    // row rolls the whole batch back — say so, as well as what's wrong.
    const friendly = friendlyProgrammeActivityError(error);
    if (friendly !== error) friendly.message = `Nothing was imported. ${friendly.message} Fix the dates in the spreadsheet (or on the existing activity) and import again.`;
    throw friendly;
  }
  return data;
}

// ─── Programme revision record (v100) ──────────────────────────────
// Read-only wrappers over programme_import_runs — the row itself is
// ALWAYS written by import_programme_activities() above, in the same
// transaction as the import (sql/schema.sql's own v100 ADDITIONS
// comment explains why); nothing here ever writes to this table.
export async function listProgrammeImportRuns(programmeId) {
  const { data, error } = await supabase.from("programme_import_runs").select("*").eq("programme_id", programmeId).order("imported_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function getProgrammeImportRun(runId) {
  const { data, error } = await supabase.from("programme_import_runs").select("*").eq("id", runId).single();
  if (error) throw error;
  return data;
}

// "Programme revisions this week" (weekly report, v100) — same shape
// of rule as computeEarlyWarnings() (v97): a pure function over
// already-fetched data, called both live (weekly-report-form.html,
// recomputed on every Refresh Position while still draft) and frozen
// into system_position once issued. `period.weekStarting` is always
// a Monday by this app's own convention (see mondayOf() and every
// weekly report's own default week), so the "Mon-Sun" window this
// counts against is [weekStarting, weekStarting+6] inclusive — NOT
// the report's own week_ending, which many reports leave at Friday;
// a revision imported over a weekend still belongs to that week.
// `importRuns` is matched against this window by the LONDON calendar
// date `imported_at` falls on (londonCalendarDate() below) — never a
// plain UTC slice of the timestamp, for the exact same BST-boundary
// reason parseImportDate()'s own v100 fix exists one section up.
function addCalendarDays(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}
export function londonCalendarDate(ts) {
  if (!ts) return null;
  const d = new Date(ts);
  if (isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
  const map = {};
  parts.forEach((p) => { map[p.type] = p.value; });
  return `${map.year}-${map.month}-${map.day}`;
}
// "Top moves" — the biggest finish-date slips, created rows excluded
// (a brand-new row has no "move" to report; it's already counted in
// createdCount) — sorted by the SIZE of the move (a 10-day pull-FORWARD
// is just as worth surfacing as a 10-day slip), biggest first, same
// ordering the change PDF itself uses for its own "dates moved"
// section (buildProgrammeChangesPdfDocument() below) so the two never
// disagree about what counts as "the top move".
const PROGRAMME_REVISIONS_TOP_MOVES = 5;
export function computeProgrammeRevisionsThisWeek(importRuns, period) {
  if (!period?.weekStarting) {
    return { runIds: [], createdCount: 0, updatedCount: 0, unchangedCount: 0, notInImportCount: 0, topMoves: [] };
  }
  const weekEnd = addCalendarDays(period.weekStarting, 6);
  const runsThisWeek = (importRuns || []).filter((r) => {
    const d = londonCalendarDate(r.imported_at);
    return d && d >= period.weekStarting && d <= weekEnd;
  });
  let createdCount = 0, updatedCount = 0, unchangedCount = 0, notInImportCount = 0;
  const allEntries = [];
  for (const run of runsThisWeek) {
    createdCount += run.created_count || 0;
    updatedCount += run.updated_count || 0;
    unchangedCount += run.unchanged_count || 0;
    notInImportCount += run.not_in_import_count || 0;
    const entries = (run.changes && Array.isArray(run.changes.entries)) ? run.changes.entries : [];
    for (const e of entries) allEntries.push({ ...e, runId: run.id });
  }
  const moved = allEntries.filter((e) => !e.created && (Number(e.start_slip_days) || Number(e.finish_slip_days)));
  moved.sort((a, b) => Math.abs(Number(b.finish_slip_days) || 0) - Math.abs(Number(a.finish_slip_days) || 0));
  return {
    runIds: runsThisWeek.map((r) => r.id),
    createdCount, updatedCount, unchangedCount, notInImportCount,
    topMoves: moved.slice(0, PROGRAMME_REVISIONS_TOP_MOVES),
  };
}

// True once a position actually has a programmeRevisions.runIds array
// — false for a report saved before v100, whose stored system_position
// has no such key at all. Same "genuinely zero" vs "never calculated"
// distinction isWeeklyReportEarlyWarningsCalculated() already
// establishes for early warnings — a report with no revisions that
// week must never be confused with an older report this feature
// simply didn't exist for yet.
export function isWeeklyReportProgrammeRevisionsCalculated(position) {
  return Array.isArray(position?.programmeRevisions?.runIds);
}

// ─── Programme change PDF (v100) ───────────────────────────────────
// "programme-changes-<Programme Name>-<imported_at date>.pdf" —
// mirrors toolboxTalkPdfFilename()'s own shape (a human-identifying
// label plus a date, sanitized for a filesystem).
export function programmeChangesPdfFilename(run, programmeName) {
  const dateStr = run.imported_at ? londonCalendarDate(run.imported_at) : "import";
  const label = programmeName ? `${programmeName} – ${dateStr}` : dateStr;
  return `${sanitizeExportFilename(`Programme changes - ${label}`)}.pdf`;
}

const PCR_PDF_PAGE = { width: 595.28, height: 841.89 }; // A4 in points
const PCR_PDF_MARGIN = 42;
const PCR_PDF_CONTENT_WIDTH = PCR_PDF_PAGE.width - PCR_PDF_MARGIN * 2;
const PCR_PDF_FOOTER_RESERVE = 30;

// The pure PDF builder — given a jsPDF constructor and already-
// resolved plain data, it returns a built document with no I/O of its
// own, so it can be exercised directly against the real `jspdf`
// package in tests, the same division generateProgrammeChangesPdfBlob()
// below (the only function here that touches Supabase or the CDN
// import) keeps for every other PDF builder in this file. `run` is
// exactly the programme_import_runs row shape (changes.entries/
// changes.not_in_import as sql/schema.sql's own v100 comment
// documents them); `importedByLabel` is a plain string (an email, or
// null) — this function does no identity lookups of its own.
export function buildProgrammeChangesPdfDocument({ jsPDFCtor, run, projectName, programmeName, importedByLabel }) {
  const doc = new jsPDFCtor({ unit: "pt", format: "a4" });
  let y = PCR_PDF_MARGIN;

  function newPage() {
    doc.addPage();
    y = PCR_PDF_MARGIN;
  }
  function ensureSpace(needed) {
    if (y + needed > PCR_PDF_PAGE.height - PCR_PDF_MARGIN - PCR_PDF_FOOTER_RESERVE) newPage();
  }
  function heading(text, size = 11.5) {
    ensureSpace(size + 12);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(size);
    doc.setTextColor(20, 20, 20);
    doc.text(String(text), PCR_PDF_MARGIN, y);
    y += size + 8;
  }
  function line(text, size = 10) {
    ensureSpace(size + 4);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(size);
    doc.setTextColor(40, 40, 40);
    const lines = doc.splitTextToSize(String(text), PCR_PDF_CONTENT_WIDTH);
    for (const l of lines) {
      ensureSpace(size + 4);
      doc.text(l, PCR_PDF_MARGIN, y);
      y += size + 4;
    }
  }

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  doc.setTextColor(130, 130, 130);
  doc.text("THE SITE OFFICE — PROGRAMME CHANGES", PCR_PDF_MARGIN, y);
  y += 20;

  heading("Programme Changes", 16);
  line(`Project: ${projectName || "—"}`);
  line(`Programme: ${programmeName || "—"}`);
  line(`Imported by: ${importedByLabel || "—"}`);
  line(`Imported at: ${run.imported_at ? formatDateTime(run.imported_at) : "—"}`);
  y += 6;

  heading("Summary", 12.5);
  line(`Created: ${run.created_count || 0}   Updated: ${run.updated_count || 0}   Unchanged: ${run.unchanged_count || 0}   Not in import: ${run.not_in_import_count || 0}`);
  y += 6;

  const entries = (run.changes && Array.isArray(run.changes.entries)) ? run.changes.entries : [];
  const notInImport = (run.changes && Array.isArray(run.changes.not_in_import)) ? run.changes.not_in_import : [];

  const moved = entries
    .filter((e) => !e.created && (Number(e.start_slip_days) || Number(e.finish_slip_days)))
    .sort((a, b) => Math.abs(Number(b.finish_slip_days) || 0) - Math.abs(Number(a.finish_slip_days) || 0));
  heading(`Dates moved (${moved.length})`, 12.5);
  if (moved.length) {
    for (const e of moved) {
      const finishSlip = Number(e.finish_slip_days) || 0;
      const startSlip = Number(e.start_slip_days) || 0;
      let detail = `Planned finish: ${e.old_planned_finish || "—"} to ${e.new_planned_finish || "—"} (${finishSlip > 0 ? "+" : ""}${finishSlip}d)`;
      if (startSlip) detail += `; planned start: ${e.old_planned_start || "—"} to ${e.new_planned_start || "—"} (${startSlip > 0 ? "+" : ""}${startSlip}d)`;
      line(`${e.title || "(untitled)"} — ${detail}`);
    }
  } else {
    line("No dates moved in this import.");
  }
  y += 6;

  const created = entries.filter((e) => e.created);
  heading(`Newly added (${created.length})`, 12.5);
  if (created.length) {
    for (const e of created) {
      const dates = e.new_planned_start || e.new_planned_finish ? ` (${e.new_planned_start || "—"} to ${e.new_planned_finish || "—"})` : "";
      line(`${e.title || "(untitled)"}${dates}`);
    }
  } else {
    line("No new activities in this import.");
  }
  y += 6;

  heading(`Not in this import (${notInImport.length})`, 12.5);
  if (notInImport.length) {
    for (const a of notInImport) {
      line(`${a.title || "(untitled)"}${a.external_id ? ` (${a.external_id})` : ""}`);
    }
  } else {
    line("Every existing activity was present in this import.");
  }

  return doc;
}

// Fetches the run, its project and programme names, and the
// importer's own email (best-effort — getMemberEmailMap() only
// resolves current project members; a user who has since left the
// project shows as "—", never a broken lookup), then hands off to the
// pure builder above. Same CDN-import approach this app already uses
// for the Commercial/Toolbox Talk/Inspection PDFs.
export async function generateProgrammeChangesPdfBlob(runId) {
  const run = await getProgrammeImportRun(runId);
  const [{ data: project, error: projErr }, { data: programme, error: progErr }] = await Promise.all([
    supabase.from("projects").select("name").eq("id", run.project_id).single(),
    supabase.from("programmes").select("name").eq("id", run.programme_id).single(),
  ]);
  if (projErr) throw projErr;
  if (progErr) throw progErr;
  const emailMap = run.imported_by ? await getMemberEmailMap([run.project_id]) : {};

  const { jsPDF } = await import("./vendor/jspdf/jspdf.min.mjs");
  const doc = buildProgrammeChangesPdfDocument({
    jsPDFCtor: jsPDF,
    run,
    projectName: project?.name || null,
    programmeName: programme?.name || null,
    importedByLabel: run.imported_by ? (emailMap[run.imported_by] || null) : null,
  });
  return { blob: doc.output("blob"), filename: programmeChangesPdfFilename(run, programme?.name) };
}

// ─── Module Permissions (project-level) ────────────────────────────
// Per-project, per-module role grants (project_module_roles) are how
// every module built on this pattern — Commercial, Toolbox Talks, and
// any future one — decides who can see and act on it. Being a project
// collaborator does NOT by itself grant any module access; the two are
// deliberately separate (see sql/schema.sql's project_module_roles
// comment). Until now nothing in the app actually let an owner grant
// these — this is that missing piece, built generically against the
// module_roles catalog so a future module needs zero new UI code here.
// Write access is owner-only at the RLS level (project_module_roles'
// own insert/update/delete policies); these functions don't re-check
// that client-side — a non-owner's write attempt fails at the database
// the same way any other RLS-blocked write does.

// The full {module, role, sort_order} catalog — every module/role
// combination that can ever be granted, in this app's intended display
// order per module.
export async function getModuleRolesCatalog() {
  const { data, error } = await supabase.from("module_roles").select("module, role, sort_order").order("module").order("sort_order");
  if (error) throw error;
  return data || [];
}

// Every module-role grant currently in effect on this project — any
// member can read these (matches project_module_roles' own "members
// read" policy), not just the owner managing them.
export async function getProjectModuleRoles(projectId) {
  const { data, error } = await supabase.from("project_module_roles").select("id, user_id, module, role").eq("project_id", projectId);
  if (error) throw error;
  return data || [];
}

// Sets (or, with role=null, removes) one person's role on one module —
// explicit insert-or-update rather than a single upsert, matching this
// file's existing convention elsewhere (no .upsert() call exists
// anywhere else in this codebase).
export async function setProjectModuleRole(projectId, userId, moduleName, role) {
  if (!role) {
    const { error } = await supabase.from("project_module_roles").delete()
      .eq("project_id", projectId).eq("user_id", userId).eq("module", moduleName);
    if (error) throw error;
    return;
  }
  const { data: existing, error: findError } = await supabase.from("project_module_roles").select("id")
    .eq("project_id", projectId).eq("user_id", userId).eq("module", moduleName).maybeSingle();
  if (findError) throw findError;
  if (existing) {
    const { error } = await supabase.from("project_module_roles").update({ role }).eq("id", existing.id);
    if (error) throw error;
  } else {
    const { error } = await supabase.from("project_module_roles").insert({ project_id: projectId, user_id: userId, module: moduleName, role });
    if (error) throw error;
  }
}

// ─── Commercial Module — Phase 1 (Daywork vertical slice) ──────────
// Built on the Phase 0 database foundation (commercial_events shared
// spine, module_roles/project_module_roles, DB-enforced workflow/
// pricing/child-locking) — see sql/schema.sql's "v40 ADDITIONS" and
// "v41 ADDITIONS" blocks. RLS + the commercial_events_before_write()/
// valid_commercial_event_status_transition() triggers remain the real
// enforcement boundary throughout this section: every function below
// is a thin, honest pass-through to Supabase, never a second source of
// truth. Client-side helpers here (capability flags, transition lists,
// the line-total preview) exist ONLY to drive what the UI shows before
// a round-trip confirms it — every value actually persisted or
// displayed as final always comes back from the database.

export const COMMERCIAL_ROLE_LABEL = { viewer: "Viewer", contributor: "Contributor" };

export const COMMERCIAL_STATUS_LABEL = { draft: "Draft", submitted: "Submitted", approved: "Approved", rejected: "Rejected" };
export const COMMERCIAL_STATUS_BADGE = { draft: "badge-grey", submitted: "badge-amber", approved: "badge-green", rejected: "badge-red" };

export const COMMERCIAL_LINE_TYPES = ["labour", "plant", "material", "subcontractor", "other"];
export const COMMERCIAL_LINE_TYPE_LABEL = { labour: "Labour", plant: "Plant", material: "Material", subcontractor: "Subcontractor", other: "Other" };

// The DB-enforced transition set (valid_commercial_event_status_
// transition(), sql/schema.sql) mirrored here ONLY to decide which
// buttons a page offers — attempting an illegal transition is always
// re-rejected server-side regardless of what this returns, so a stale
// or wrong copy here can only ever make the UI too conservative, never
// unsafe.
const COMMERCIAL_TRANSITIONS = { draft: ["submitted"], submitted: ["approved", "rejected"], rejected: ["draft"], approved: [] };
export function validCommercialStatusTransitions(status) {
  return COMMERCIAL_TRANSITIONS[status] || [];
}

// ─── Capability ─────────────────────────────────────────────────
// Asks the database for the caller's OWN Commercial role on a project
// (project_module_role(), granted client EXECUTE in v41 specifically
// for this) — never assumed from project ownership, org admin status,
// or general project-editor status. Returns null when the caller has
// no Commercial grant at all, which is the normal, expected case for
// most project members. This exists purely to drive the UI (show/hide
// the nav entry, buttons, forms); RLS enforces the real boundary
// regardless of what this returns.
//
// v67: asks commercial_access_role() instead, which also treats the
// project owner as Contributor. Until v67 is applied that function
// doesn't exist yet, so this falls back to the explicit grant.
export async function getMyCommercialRole(projectId) {
  const { data, error } = await supabase.rpc("commercial_access_role", { p_project_id: projectId });
  if (!error) return data || null;
  if (!isMissingRpcError(error)) throw error;
  const { data: granted, error: grantError } = await supabase.rpc("project_module_role", { p_project_id: projectId, p_module: "commercial" });
  if (grantError) throw grantError;
  return granted || null;
}

// Which members get Dayworks & Variations automatically as the project
// owner — asked of the database, never inferred from the member list
// alone. The database (v67, commercial_access_role → is_project_owner)
// gives it only to a member whose project role is 'owner' AND who belongs
// to the project's own company. A member list row saying 'owner' isn't
// enough (e.g. an owner row for someone outside the company), so for each
// owner-role member we ask is_owner_side_user(project, user) — the same
// company-membership check is_project_owner makes. commercial_access_role
// itself only answers for the signed-in user, so it can't be used for
// other rows. Fails closed: if the check errors, that member just gets the
// normal grant dropdown. Returns a Set of user ids.
export async function getCommercialOwnerAccessUserIds(projectId, members) {
  const owners = (members || []).filter((m) => m.role === "owner");
  const results = await Promise.all(owners.map(async (m) => {
    const { data, error } = await supabase.rpc("is_owner_side_user", { p_project_id: projectId, p_user_id: m.user_id });
    return !error && data === true ? m.user_id : null;
  }));
  return new Set(results.filter(Boolean));
}

// v67: the redacted, totals-only copy of one record for a Viewer
// (get_commercial_event_view() in sql/schema.sql) — no quantities,
// rates, line totals, markup, line ids or hashes. Returns null if the
// database doesn't have the function yet (before v67).
export async function getCommercialEventView(eventId) {
  const { data, error } = await supabase.rpc("get_commercial_event_view", { p_event_id: eventId });
  if (!error) return data || null;
  if (isMissingRpcError(error)) return null;
  throw error;
}

// Derives the same view/edit/submit/approve capability matrix the
// database enforces (can_view_commercial/can_edit_commercial/
// can_submit_commercial, sql/schema.sql) — kept as one small pure
// function so every page computes it identically.
//
// v48: canApprove matches canSubmit exactly. A real signature is
// mandatory to approve at all (v47) — that signature is the assurance a
// client actually reviewed and signed the record — and the creator may
// approve, since the common case is the raiser's own device being handed
// to the client to sign on the spot.
//
// v66: the 'approver' role is gone; the roles are viewer and contributor.
// Until v66 is applied an old 'approver' grant could still come back from
// the database — it has always had Contributor's powers, so it's read as
// 'contributor' (role is reported as such too).
//
// v67: canSeePrices — only a Contributor (which includes the project
// owner) sees quantities, rates, line totals, markup and the PDF. A
// Viewer sees record totals only.
export function commercialCapabilities(rawRole) {
  const role = rawRole === "approver" ? "contributor" : rawRole;
  return {
    role,
    canView: role === "viewer" || role === "contributor",
    canEdit: role === "contributor",
    canSubmit: role === "contributor",
    canApprove: role === "contributor",
    canSeePrices: role === "contributor",
  };
}

// ─── Error messages ─────────────────────────────────────────────
// Phase 0's own trigger exceptions (invalid transition, locked
// content, submit/approve/reject permission, self-approval, "save
// your changes first") are already written as clear, human-readable
// sentences — passed through unchanged rather than re-worded. Only
// the genuinely raw/unfriendly error shapes (an RLS policy silently
// blocking access, a broken foreign key, a dropped network request)
// get translated. The original error is always still logged to the
// console for diagnosis; nothing here hides it from developer tools.
export function commercialErrorMessage(err) {
  const msg = (err && err.message) ? err.message : String(err);
  console.error("Commercial module error:", err);
  // v59: only a request sent without a user session can hit this — see
  // showError() above.
  if (/permission denied for function|JWT expired/i.test(msg)) {
    return "Your session has expired. Please sign in again.";
  }
  // Everything else raw/unfriendly (RLS, a broken foreign key, a check
  // constraint, a dropped network request) shares the same baseline
  // wording every other form's showError() falls back to.
  return friendlyDbErrorMessage(err);
}

export function showCommercialError(el, err) {
  el.textContent = commercialErrorMessage(err);
  el.style.display = "block";
}

// ─── commercial_events (shared spine) ──────────────────────────────
// One broad, project-scoped select — matches every other module's
// "small fixed number of broad queries, never one per row" convention.
export async function listCommercialEvents(projectId, { type } = {}) {
  let query = supabase.from("commercial_events").select("*").eq("project_id", projectId);
  if (type) query = query.eq("type", type);
  const { data, error } = await query.order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function updateCommercialEvent(eventId, fields) {
  const { data, error } = await supabase.from("commercial_events").update(fields).eq("id", eventId).select().single();
  if (error) throw error;
  return data;
}

// Workflow transitions — each a pure status flip, matching
// commercial_events_before_write()'s own "submitting/approving/
// rejecting must be a pure status change" requirement exactly. Any
// pending content edit must already be saved as a separate prior step.
//
// A signature/typed name is optional here but relayed through to the
// same trigger via pending_signature_data/pending_signature_typed_name
// (v47) — the trigger clears them from the persisted row immediately
// and copies them into the resulting commercial_signatures row instead,
// so they never actually rest on commercial_events itself. Approving
// without either is rejected server-side regardless of what the UI
// does, so this is a genuine requirement, not just a client nicety.
export async function submitCommercialEvent(eventId, { signatureData = null, typedName = null } = {}) {
  return updateCommercialEvent(eventId, { status: "submitted", pending_signature_data: signatureData, pending_signature_typed_name: typedName });
}
export async function approveCommercialEvent(eventId, { signatureData = null, typedName = null } = {}) {
  return updateCommercialEvent(eventId, { status: "approved", pending_signature_data: signatureData, pending_signature_typed_name: typedName });
}
export async function rejectCommercialEvent(eventId, reason = null, { signatureData = null, typedName = null } = {}) {
  return updateCommercialEvent(eventId, { status: "rejected", rejection_reason: reason || null, pending_signature_data: signatureData, pending_signature_typed_name: typedName });
}
export async function reopenCommercialEvent(eventId) {
  return updateCommercialEvent(eventId, { status: "draft" });
}

// ─── Dayworks (1:1 extension of commercial_events) ──────────────────
// A Daywork is always a commercial_events row PLUS its dayworks
// extension row, created together as one logical action — mirrors
// createDocument()'s own "document + first revision, no in-between
// state" precedent.
export async function createDaywork(projectId, { title, plotId = null, dateUndertaken = null }) {
  const { data: event, error } = await supabase.from("commercial_events").insert({
    project_id: projectId,
    type: "daywork",
    title,
    plot_id: plotId || null,
  }).select().single();
  if (error) throw error;
  const { error: dwError } = await supabase.from("dayworks").insert({
    commercial_event_id: event.id,
    date_undertaken: dateUndertaken || null,
  });
  if (dwError) throw dwError;
  return event;
}

export async function getDaywork(eventId) {
  const [{ data: event, error }, { data: dw, error: dwError }] = await Promise.all([
    supabase.from("commercial_events").select("*").eq("id", eventId).eq("type", "daywork").single(),
    supabase.from("dayworks").select("*").eq("commercial_event_id", eventId).single(),
  ]);
  if (error) throw error;
  if (dwError) throw dwError;
  return { ...event, ...dw };
}

export async function updateDaywork(eventId, { title, plotId, dateUndertaken } = {}) {
  const eventFields = {};
  if (title !== undefined) eventFields.title = title;
  if (plotId !== undefined) eventFields.plot_id = plotId || null;
  if (Object.keys(eventFields).length) {
    const { error } = await supabase.from("commercial_events").update(eventFields).eq("id", eventId);
    if (error) throw error;
  }
  if (dateUndertaken !== undefined) {
    const { error } = await supabase.from("dayworks").update({ date_undertaken: dateUndertaken || null }).eq("commercial_event_id", eventId);
    if (error) throw error;
  }
  return getDaywork(eventId);
}

// ─── Line items ─────────────────────────────────────────────────
export async function getCommercialLineItems(eventId) {
  const { data, error } = await supabase.from("commercial_line_items").select("*").eq("commercial_event_id", eventId).order("created_at", { ascending: true });
  if (error) throw error;
  return data || [];
}

export async function addCommercialLineItem(eventId, { lineType, description, trade = null, quantity = 1, unit = null, rate = null }) {
  const { data, error } = await supabase.from("commercial_line_items").insert({
    commercial_event_id: eventId,
    line_type: lineType,
    description,
    trade: trade || null,
    quantity,
    unit: unit || null,
    rate: rate === "" || rate === undefined ? null : rate,
  }).select().single();
  if (error) throw error;
  return data;
}

export async function updateCommercialLineItem(lineItemId, fields) {
  const { data, error } = await supabase.from("commercial_line_items").update(fields).eq("id", lineItemId).select().single();
  if (error) throw error;
  return data;
}

export async function deleteCommercialLineItem(lineItemId) {
  const { error } = await supabase.from("commercial_line_items").delete().eq("id", lineItemId);
  if (error) throw error;
}

// Immediate-feedback-ONLY client-side mirror of the database's own
// generated line_total (quantity * rate, rounded to 2dp) — used purely
// to show a live number as the user types, before the row is even
// saved. Never written back anywhere, never treated as the record of
// truth: every total actually displayed once a line item exists comes
// straight from the database's generated column (or the
// commercial_event_totals view), not from this. A NULL/blank rate
// always previews as "TBC" (null), never silently coerced to zero.
export function previewLineTotal(quantity, rate) {
  if (rate === null || rate === undefined || rate === "") return null;
  const q = Number(quantity);
  const r = Number(rate);
  if (Number.isNaN(q) || Number.isNaN(r)) return null;
  return Math.round(q * r * 100) / 100;
}

// Formats a nullable numeric value (rate or a total) as GBP to 2dp —
// deliberately separate from formatGBP() above, which rounds to whole
// pounds for the summary dashboards that already use it; Commercial
// pricing needs its real pence, never rounded away. NULL reads as
// "TBC" by the caller, never as "£0.00" — this function only ever
// formats a genuinely known number.
export function formatCommercialGBP(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (Number.isNaN(n)) return null;
  return n.toLocaleString("en-GB", { style: "currency", currency: "GBP", minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ─── Evidence (backed by the existing Documents module) ─────────────
// commercial_evidence_links (Phase 0) only accepts source_table values
// from a fixed allow-list — snag_items, inspection_finding_photos,
// documents, actions — deliberately scoped to existing tables that
// already have a stable row and an existing storage path; there is no
// "commercial direct upload" table, on purpose (see the schema
// comment). A freshly-captured Daywork photo is therefore uploaded
// through the SAME createDocument() the Documents module already uses
// (its "controlled-documents" bucket, its existing upload path) as
// document_type 'other', then linked via a commercial_evidence_links
// row with source_table 'documents' — no second storage bucket, no
// second upload path, no duplicate photo entity.
export async function getCommercialEvidence(eventId) {
  const { data: links, error } = await supabase.from("commercial_evidence_links").select("*").eq("commercial_event_id", eventId).order("linked_at", { ascending: true });
  if (error) throw error;
  const documentIds = (links || []).filter((l) => l.source_table === "documents").map((l) => l.source_id);
  let documentsById = {};
  if (documentIds.length) {
    const { data: docs, error: docErr } = await supabase.from("documents").select("id, title, current_revision_id").in("id", documentIds);
    if (docErr) throw docErr;
    const revisionIds = (docs || []).map((d) => d.current_revision_id).filter(Boolean);
    let revisionsById = {};
    if (revisionIds.length) {
      const { data: revs, error: revErr } = await supabase.from("document_revisions").select("*").in("id", revisionIds);
      if (revErr) throw revErr;
      (revs || []).forEach((r) => { revisionsById[r.id] = r; });
    }
    (docs || []).forEach((d) => {
      documentsById[d.id] = { ...d, currentRevision: d.current_revision_id ? revisionsById[d.current_revision_id] : null };
    });
  }
  return (links || []).map((l) => ({ ...l, document: l.source_table === "documents" ? (documentsById[l.source_id] || null) : null }));
}

export async function addCommercialEvidencePhoto(eventId, projectId, file, caption = null) {
  const doc = await createDocument(projectId, {
    documentType: "other",
    title: caption || `Commercial evidence photo — ${todayISO()}`,
  }, file);
  const { data, error } = await supabase.from("commercial_evidence_links").insert({
    commercial_event_id: eventId,
    source_table: "documents",
    source_id: doc.id,
    caption: caption || null,
  }).select().single();
  if (error) throw error;
  return { link: data, document: doc };
}

export async function removeCommercialEvidenceLink(linkId) {
  const { error } = await supabase.from("commercial_evidence_links").delete().eq("id", linkId);
  if (error) throw error;
}

// ─── commercial_signatures (read-only from the client) ─────────────
export async function getCommercialSignatures(eventId) {
  const { data, error } = await supabase.from("commercial_signatures").select("*").eq("commercial_event_id", eventId).order("signed_at", { ascending: true });
  if (error) throw error;
  return data || [];
}

// ─── External Client Approval (P18b) ───────────────────────────────
// commercial_approval_requests has an RLS SELECT policy for internal
// viewers (can_view_commercial), so history/status reads are a normal
// table select — only request/revoke and every external-facing
// operation go through a SECURITY DEFINER RPC (see sql/schema.sql's
// v50 section for the full rationale).
export const COMMERCIAL_APPROVAL_STATUS_LABEL = {
  pending: "Pending", viewed: "Viewed", approved: "Approved",
  rejected: "Rejected", expired: "Expired", revoked: "Revoked",
};
export const COMMERCIAL_APPROVAL_STATUS_BADGE = {
  pending: "badge-amber", viewed: "badge-amber", approved: "badge-green",
  rejected: "badge-red", expired: "badge-grey", revoked: "badge-grey",
};

export async function getCommercialApprovalRequests(eventId) {
  const { data, error } = await supabase.from("commercial_approval_requests").select("*").eq("commercial_event_id", eventId).order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

// Returns { id, token, expires_at }. The raw token is returned ONCE,
// here, and never again — only its hash is ever stored (see
// commercial_approval_token_hash() in the schema). The caller must
// build and hand over the approval link immediately; there is no way
// to retrieve it later.
export async function requestCommercialApproval(eventId, { recipientEmail, recipientName = null, recipientCompany = null, expiryHours = 168 } = {}) {
  const { data, error } = await supabase.rpc("request_commercial_approval", {
    p_event_id: eventId,
    p_recipient_email: recipientEmail,
    p_recipient_name: recipientName || null,
    p_recipient_company: recipientCompany || null,
    p_expiry_hours: expiryHours,
  });
  if (error) throw error;
  return (data && data[0]) || null;
}

export async function revokeCommercialApprovalRequest(requestId) {
  const { error } = await supabase.rpc("revoke_commercial_approval_request", { p_request_id: requestId });
  if (error) throw error;
}

// Builds the exact public URL an internal user hands to the external
// recipient — the same origin this page is served from, so it works
// identically in any deployment (local, staging, production) without
// a hardcoded domain.
export function buildCommercialApprovalUrl(token) {
  return `${window.location.origin}${window.location.pathname.replace(/[^/]*$/, "")}commercial-approval.html?token=${encodeURIComponent(token)}`;
}

// ─── Dashboard — V1, deliberately simple ───────────────────────────
// Three broad, project-scoped queries total (events, line items,
// evidence links — each already carries a denormalized project_id,
// added in Phase 0 for audit-log compatibility, which is what makes a
// single flat filter possible here instead of an N+1 per event).
// Summarised entirely client-side; no analytics engine, no charts.
export async function getCommercialSummary(projectId) {
  const events = await listCommercialEvents(projectId);
  const counts = { draft: 0, submitted: 0, approved: 0, rejected: 0 };
  let approvedValue = 0;
  let submittedValue = 0;
  events.forEach((e) => {
    if (e.status in counts) counts[e.status]++;
    const value = Number(e.total_value) || 0;
    if (e.status === "approved") approvedValue += value;
    if (e.status === "submitted") submittedValue += value;
  });
  return { events, counts, approvedValue, submittedValue };
}

// v67: record ids with at least one unpriced (TBC) line.
export async function getCommercialTbcEventIds(projectId) {
  const { data, error } = await supabase.rpc("commercial_tbc_event_ids", { p_project_id: projectId });
  if (!error) return (data || []).map((r) => (typeof r === "string" ? r : r.commercial_tbc_event_ids || r.commercial_event_id));
  if (!isMissingRpcError(error)) throw error;
  const { data: lineItems, error: liErr } = await supabase.from("commercial_line_items").select("commercial_event_id, rate").eq("project_id", projectId);
  if (liErr) throw liErr;
  return [...new Set((lineItems || []).filter((li) => li.rate === null).map((li) => li.commercial_event_id))];
}

// v67: the Variations list's non-price columns (dates, instruction
// reference) via list_commercial_variation_facts(), since the variations
// table itself (it holds markup_pct) is Contributor/owner only. Before
// v67 it falls back to reading the table.
export async function listCommercialVariationFacts(projectId) {
  const { data, error } = await supabase.rpc("list_commercial_variation_facts", { p_project_id: projectId });
  if (!error) return data || [];
  if (!isMissingRpcError(error)) throw error;
  const { data: rows, error: tableError } = await supabase.from("variations").select("commercial_event_id, date_identified").eq("project_id", projectId);
  if (tableError) throw tableError;
  return rows || [];
}

// Evidence/TBC/rejected warnings for the dashboard's "needs attention"
// panel — computed from the same kind of broad, flat queries as
// everything else in this app, never a per-record round trip.
//
// v67: the TBC list comes from commercial_tbc_event_ids() (record ids
// only), which a Viewer may call; line items themselves are Contributor/
// owner only. Before v67 it falls back to reading the line items.
export async function getCommercialWarnings(projectId) {
  const [tbcIds, { data: evidenceLinks, error: evErr }] = await Promise.all([
    getCommercialTbcEventIds(projectId),
    supabase.from("commercial_evidence_links").select("commercial_event_id").eq("project_id", projectId),
  ]);
  if (evErr) throw evErr;
  const tbcEventIds = new Set(tbcIds);
  const eventsWithEvidence = new Set((evidenceLinks || []).map((l) => l.commercial_event_id));
  return { tbcEventIds, eventsWithEvidence };
}

// ─── Commercial Module — Phase 2 (Variation vertical slice) ────────
// Built on the same Phase 0 spine as Dayworks (Phase 1) — a Variation
// is a commercial_events row (type='variation') + its variations 1:1
// extension row, exactly as a Daywork is commercial_events + dayworks.
// It reuses every Phase 1 workflow/evidence/signature function
// unchanged (submitCommercialEvent/approveCommercialEvent/
// rejectCommercialEvent/reopenCommercialEvent, getCommercialEvidence/
// addCommercialEvidencePhoto/removeCommercialEvidenceLink,
// getCommercialSignatures) — only what's genuinely new to a Variation
// (direct+linked-Dayworks pricing, the variations extension fields,
// and variation_dayworks linking) gets its own functions here.

export const COMMERCIAL_EVENT_TYPE_LABEL = { daywork: "Daywork", variation: "Variation" };

// ─── variations (1:1 extension of commercial_events) ────────────────
export async function createVariation(projectId, {
  title, plotId = null, reason = null, instructionReference = null,
  dateIdentified = null, dateInstructed = null, instructedBy = null, markupPct = 0,
}) {
  const { data: event, error } = await supabase.from("commercial_events").insert({
    project_id: projectId,
    type: "variation",
    title,
    plot_id: plotId || null,
  }).select().single();
  if (error) throw error;
  const { error: vError } = await supabase.from("variations").insert({
    commercial_event_id: event.id,
    reason: reason || null,
    instruction_reference: instructionReference || null,
    date_identified: dateIdentified || null,
    date_instructed: dateInstructed || null,
    instructed_by: instructedBy || null,
    markup_pct: markupPct === "" || markupPct === undefined || markupPct === null ? 0 : markupPct,
  });
  if (vError) throw vError;
  return event;
}

export async function getVariation(eventId) {
  const [{ data: event, error }, { data: v, error: vError }] = await Promise.all([
    supabase.from("commercial_events").select("*").eq("id", eventId).eq("type", "variation").single(),
    supabase.from("variations").select("*").eq("commercial_event_id", eventId).single(),
  ]);
  if (error) throw error;
  if (vError) throw vError;
  return { ...event, ...v };
}

export async function updateVariation(eventId, {
  title, plotId, reason, instructionReference, dateIdentified, dateInstructed, instructedBy, markupPct,
} = {}) {
  const eventFields = {};
  if (title !== undefined) eventFields.title = title;
  if (plotId !== undefined) eventFields.plot_id = plotId || null;
  if (Object.keys(eventFields).length) {
    const { error } = await supabase.from("commercial_events").update(eventFields).eq("id", eventId);
    if (error) throw error;
  }
  const variationFields = {};
  if (reason !== undefined) variationFields.reason = reason || null;
  if (instructionReference !== undefined) variationFields.instruction_reference = instructionReference || null;
  if (dateIdentified !== undefined) variationFields.date_identified = dateIdentified || null;
  if (dateInstructed !== undefined) variationFields.date_instructed = dateInstructed || null;
  if (instructedBy !== undefined) variationFields.instructed_by = instructedBy || null;
  if (markupPct !== undefined) variationFields.markup_pct = markupPct === "" ? 0 : markupPct;
  if (Object.keys(variationFields).length) {
    const { error } = await supabase.from("variations").update(variationFields).eq("commercial_event_id", eventId);
    if (error) throw error;
  }
  return getVariation(eventId);
}

// ─── Linked Dayworks (variation_dayworks) ───────────────────────────
// Eligibility (same project, not already linked, a real Daywork) is
// DB-enforced independently at both the RLS layer and
// variation_dayworks_before_insert() — see sql/schema.sql's "SECURITY
// FIX (Phase 2)" comments. This client-side filter exists purely so
// the picker UI doesn't even OFFER an ineligible Daywork; it grants no
// access and closes no gap the database doesn't already close on its
// own if bypassed.
export async function listEligibleDayworksForLinking(projectId, variationEventId) {
  const [{ data: allDayworks, error }, { data: linked, error: linkErr }] = await Promise.all([
    listCommercialEvents(projectId, { type: "daywork" }),
    supabase.from("variation_dayworks").select("daywork_id").eq("variation_id", variationEventId),
  ]);
  if (error) throw error;
  if (linkErr) throw linkErr;
  const linkedIds = new Set((linked || []).map((l) => l.daywork_id));
  return (allDayworks || []).filter((d) => !linkedIds.has(d.id));
}

export async function getLinkedDayworks(variationEventId) {
  const { data: links, error } = await supabase.from("variation_dayworks").select("*").eq("variation_id", variationEventId).order("linked_at", { ascending: true });
  if (error) throw error;
  const daywork_ids = (links || []).map((l) => l.daywork_id);
  let dayworksById = {};
  if (daywork_ids.length) {
    const { data: events, error: evErr } = await supabase.from("commercial_events").select("*").in("id", daywork_ids);
    if (evErr) throw evErr;
    (events || []).forEach((e) => { dayworksById[e.id] = e; });
  }
  return (links || []).map((l) => ({ ...l, daywork: dayworksById[l.daywork_id] || null }));
}

export async function linkDaywork(variationEventId, daywork_id) {
  const { data, error } = await supabase.from("variation_dayworks").insert({
    variation_id: variationEventId,
    daywork_id,
  }).select().single();
  if (error) throw error;
  return data;
}

export async function unlinkDaywork(variationEventId, daywork_id) {
  const { error } = await supabase.from("variation_dayworks").delete().eq("variation_id", variationEventId).eq("daywork_id", daywork_id);
  if (error) throw error;
}

// For a Daywork's own detail page — "Linked Variation(s)". RLS on
// commercial_events/variation_dayworks means this naturally returns
// nothing for a Variation the caller can't see; no extra filtering
// needed to avoid exposing an out-of-reach record.
export async function getVariationsLinkedToDaywork(daywork_id) {
  const { data: links, error } = await supabase.from("variation_dayworks").select("variation_id").eq("daywork_id", daywork_id);
  if (error) throw error;
  const variationIds = (links || []).map((l) => l.variation_id);
  if (!variationIds.length) return [];
  const { data: events, error: evErr } = await supabase.from("commercial_events").select("*").in("id", variationIds);
  if (evErr) throw evErr;
  return events || [];
}

// Immediate-feedback-ONLY client-side preview of what the authoritative
// total WOULD become for a given direct-subtotal/linked-Dayworks-
// subtotal/markup combination — used only while editing markup_pct
// before saving. The value actually displayed everywhere else always
// comes from the database (commercial_events.total_value or the
// commercial_event_totals view), matching previewLineTotal()'s own
// "never authoritative" precedent exactly.
export function previewVariationTotal(directSubtotal, linkedDayworksSubtotal, markupPct) {
  const direct = Number(directSubtotal) || 0;
  const linked = Number(linkedDayworksSubtotal) || 0;
  const markup = Number(markupPct) || 0;
  return Math.round((direct + linked) * (1 + markup / 100) * 100) / 100;
}

// ─── Toolbox Talks ──────────────────────────────────────────────────
// v46: any project editor (owner/collaborator) gets 'contributor' access
// automatically, without an explicit project_module_roles grant — see
// sql/schema.sql's v46 section for why (H&S content needs broad
// visibility, unlike Commercial). effective_toolbox_talk_role() is the
// single source of truth this and the database's own RLS both read, so
// this never drifts from what the server actually enforces.
export async function getMyToolboxTalkRole(projectId) {
  const { data, error } = await supabase.rpc("effective_toolbox_talk_role", { p_project_id: projectId });
  if (error) throw error;
  return data || null;
}

// Mirrors commercialCapabilities()'s exact shape/reasoning — the same
// view/edit matrix can_view_toolbox_talks()/can_edit_toolbox_talks()
// (sql/schema.sql v44) enforce, computed once so every page agrees.
export function toolboxTalkCapabilities(role) {
  return {
    role,
    canView: role === "viewer" || role === "contributor" || role === "editor",
    canEdit: role === "contributor" || role === "editor", // start talks, manage attendees/signatures
    canEditTemplateLibrary: role === "editor", // project-level signal only — the real authority is canEditToolboxTalkTemplateLibrary(orgId) above
  };
}

export const TOOLBOX_TALK_STATUS_LABEL = { in_progress: "In Progress", completed: "Completed", cancelled: "Cancelled" };
export const TOOLBOX_TALK_STATUS_BADGE = { in_progress: "badge-amber", completed: "badge-green", cancelled: "badge-grey" };
export const ATTENDANCE_STATUS_LABEL = { confirmed: "Confirmed", left_early: "Left Early", excused: "Excused" };

// Every Toolbox Talk template a caller can see: the shared system
// library (org_id null — the imported standard talks) plus their own
// organisation's own templates, exactly what "members read
// toolbox_talk_templates" RLS already scopes this query to — no org_id
// filter needed client-side, matching the same "let RLS do the
// filtering" convention getPortfolioControlSummary() etc. already use.
export async function listToolboxTalkTemplates({ activeOnly = true } = {}) {
  let query = supabase.from("toolbox_talk_templates").select("*").order("title");
  if (activeOnly) query = query.eq("is_active", true);
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

export async function getToolboxTalkTemplate(templateId) {
  const { data, error } = await supabase.from("toolbox_talk_templates").select("*").eq("id", templateId).single();
  if (error) throw error;
  return data;
}

export async function getToolboxTalkTemplateVersion(versionId) {
  const { data, error } = await supabase.from("toolbox_talk_template_versions").select("*").eq("id", versionId).single();
  if (error) throw error;
  return data;
}

export async function listToolboxTalkTemplateVersions(templateId) {
  const { data, error } = await supabase.from("toolbox_talk_template_versions").select("*").eq("template_id", templateId).order("version_number", { ascending: false });
  if (error) throw error;
  return data || [];
}

// Whether the signed-in user may create/edit templates in the given
// organisation's library — org admin, or an 'editor' toolbox_talks grant
// on any of the organisation's projects. Mirrors getMyCommercialRole()'s
// "ask the database, never infer client-side" precedent.
export async function canEditToolboxTalkTemplateLibrary(orgId) {
  const { data, error } = await supabase.rpc("can_edit_toolbox_talk_template_library", { p_org_id: orgId });
  if (error) throw error;
  return !!data;
}

// A template + its first version, created together as one logical
// action — same "no in-between state" precedent as createDocument()/
// createDaywork() above.
export async function createToolboxTalkTemplate(orgId, { title, description = null, content }) {
  const { data: template, error } = await supabase.from("toolbox_talk_templates").insert({
    org_id: orgId, title, description,
  }).select().single();
  if (error) throw error;
  const { error: vError } = await supabase.from("toolbox_talk_template_versions").insert({
    template_id: template.id,
    content: content || {},
  });
  if (vError) throw vError;
  return template;
}

// Saving an edit always creates a NEW version — the template row itself
// only ever gets metadata changes (title/description/active) via
// updateToolboxTalkTemplate() below. This is what "editing must not
// alter historical completed talks" actually means at the API level:
// there is deliberately no "update the content" function at all.
export async function addToolboxTalkTemplateVersion(templateId, content) {
  const { data, error } = await supabase.from("toolbox_talk_template_versions").insert({
    template_id: templateId,
    content,
  }).select().single();
  if (error) throw error;
  return data;
}

export async function updateToolboxTalkTemplate(templateId, { title, description, isActive } = {}) {
  const fields = {};
  if (title !== undefined) fields.title = title;
  if (description !== undefined) fields.description = description;
  if (isActive !== undefined) fields.is_active = isActive;
  if (!Object.keys(fields).length) return;
  const { error } = await supabase.from("toolbox_talk_templates").update(fields).eq("id", templateId);
  if (error) throw error;
}

// ─── Delivered talks ────────────────────────────────────────────────
export async function listToolboxTalks(projectId) {
  const { data, error } = await supabase.from("toolbox_talks").select("*").eq("project_id", projectId).order("started_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function getToolboxTalk(talkId) {
  const { data, error } = await supabase.from("toolbox_talks").select("*").eq("id", talkId).single();
  if (error) throw error;
  return data;
}

// Content, org_id, delivered_by, started_at and status are all derived
// server-side by toolbox_talks_before_write() — this only ever supplies
// the identity of what's being started, never the content itself (see
// sql/schema.sql v44 for why: trusting a client-supplied snapshot would
// let it claim content the referenced version never actually had).
export async function startToolboxTalk(projectId, templateId, templateVersionId) {
  const { data, error } = await supabase.from("toolbox_talks").insert({
    project_id: projectId,
    template_id: templateId,
    template_version_id: templateVersionId,
  }).select().single();
  if (error) throw error;
  return data;
}

export async function updateToolboxTalkSiteNotes(talkId, siteNotes) {
  const { error } = await supabase.from("toolbox_talks").update({ site_notes: siteNotes }).eq("id", talkId);
  if (error) throw error;
}

export async function completeToolboxTalk(talkId) {
  const { data, error } = await supabase.from("toolbox_talks").update({ status: "completed" }).eq("id", talkId).select().single();
  if (error) throw error;
  return data;
}

export async function cancelToolboxTalk(talkId, reason) {
  const { data, error } = await supabase.from("toolbox_talks").update({ status: "cancelled", cancellation_reason: reason }).eq("id", talkId).select().single();
  if (error) throw error;
  return data;
}

// ─── Attendees & signatures ─────────────────────────────────────────
export async function listToolboxTalkAttendees(talkId) {
  const { data, error } = await supabase.from("toolbox_talk_attendees").select("*").eq("toolbox_talk_id", talkId).order("created_at");
  if (error) throw error;
  return data || [];
}

export async function addToolboxTalkAttendee(talkId, { name, company = null, userId = null }) {
  const { data, error } = await supabase.from("toolbox_talk_attendees").insert({
    toolbox_talk_id: talkId, name, company, user_id: userId,
  }).select().single();
  if (error) throw error;
  return data;
}

export async function removeToolboxTalkAttendee(attendeeId) {
  const { error } = await supabase.from("toolbox_talk_attendees").delete().eq("id", attendeeId);
  if (error) throw error;
}

// The signature action itself — signed_at/signed_by are set server-side
// (toolbox_talk_attendees_before_update(), sql/schema.sql v44) the
// instant signed_at is first non-null; this only ever supplies the
// signature artefact itself (a touch-drawn image, and/or a typed-name
// attestation — see tracker/README.md for which the UI offers). Once
// set, the database refuses to let any of these four fields change
// again, silently discarding a second attempt rather than erroring.
export async function signToolboxTalkAttendee(attendeeId, { signatureData = null, typedName = null }) {
  const { data, error } = await supabase.from("toolbox_talk_attendees").update({
    signed_at: new Date().toISOString(), // server-side value wins; this only signals "sign now"
    signature_data: signatureData,
    signature_typed_name: typedName,
  }).eq("id", attendeeId).select().single();
  if (error) throw error;
  return data;
}

export async function recordToolboxTalkAttendeeException(attendeeId, reason) {
  const { data, error } = await supabase.from("toolbox_talk_attendees").update({ exception_reason: reason }).eq("id", attendeeId).select().single();
  if (error) throw error;
  return data;
}

// Pure, display-only helper — never the authority on whether a talk CAN
// complete (the database's own "N attendee(s) have not yet signed"
// exception is, via toolbox_talks_before_write()). Used only to render
// "6 of 8 attendees have signed" before the deliverer even attempts it.
export function toolboxTalkSignatureProgress(attendees) {
  const total = attendees.length;
  const resolved = attendees.filter((a) => a.signed_at || a.exception_reason).length;
  return { total, resolved, outstanding: total - resolved, allResolved: total > 0 && resolved === total };
}

// ─── Toolbox Talk PDF export ──────────────────────────────────────────
// Generated entirely client-side, from data already fetched through the
// same RLS-protected reads (getToolboxTalk/listToolboxTalkAttendees)
// the detail page itself uses — deliberately no server-side PDF
// endpoint/RPC, so there is no second access-control surface to keep in
// sync with the first. The generated file is never stored: a completed
// talk's content_snapshot/attendees/signatures are already immutable
// and durable, so every "Generate PDF" click reproduces the exact same
// evidence rather than reading a second, harder-to-secure copy of it.
//
// The heavy lifting is split in two, matching this file's existing
// pure-function/async-wrapper convention (e.g. computePlotHandoverReadiness
// vs its data-fetching wrapper): buildToolboxTalkPdfDocument() is pure —
// given a jsPDF constructor and already-resolved plain data, it returns
// a built document with no I/O of its own — so it can be exercised
// directly against the real `jspdf` package in tests. Only
// generateToolboxTalkPdfBlob() below touches Supabase, org branding, or
// the CDN import.

export function formatDateTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d)) return "";
  return d.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function formatTimeOnly(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d)) return "";
  return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

// "TT-003 - Working at Height.pdf" (or just the title if no reference
// exists yet — a talk started before this column was backfilled).
export function toolboxTalkPdfFilename(talk) {
  const label = talk.reference ? `${talk.reference} - ${talk.title}` : talk.title;
  return `${sanitizeExportFilename(label)}.pdf`;
}

// jsPDF's addImage() needs an explicit format when it can't infer one;
// both formats this app ever produces (canvas.toDataURL("image/png")
// for signatures, and whatever an uploaded company logo happens to be)
// are covered — anything else is left to jsPDF's own auto-detection.
function detectImageFormat(dataUrl) {
  if (/^data:image\/png/i.test(dataUrl)) return "PNG";
  if (/^data:image\/jpe?g/i.test(dataUrl)) return "JPEG";
  if (/^data:image\/webp/i.test(dataUrl)) return "WEBP";
  return undefined;
}

const TT_PDF_PAGE = { width: 595.28, height: 841.89 }; // A4 in points
const TT_PDF_MARGIN = 42;
const TT_PDF_CONTENT_WIDTH = TT_PDF_PAGE.width - TT_PDF_MARGIN * 2;
const TT_PDF_FOOTER_RESERVE = 30;

// The pure PDF builder. `logo` is `{ dataUrl, width, height } | null`;
// `attendees` and `talk` are exactly the shapes getToolboxTalk()/
// listToolboxTalkAttendees() already return. Refuses to build for
// anything but a completed talk — belt and braces alongside
// generateToolboxTalkPdfBlob()'s own check below, since this function
// can also be called directly (e.g. in tests).
export function buildToolboxTalkPdfDocument({ jsPDFCtor, talk, projectName, orgName, logo, attendees, deliveredByLabel }) {
  if (talk.status !== "completed") {
    throw new Error("Only a completed Toolbox Talk can be exported as a PDF.");
  }

  const doc = new jsPDFCtor({ unit: "pt", format: "a4" });
  let y = TT_PDF_MARGIN;

  function newPage() {
    doc.addPage();
    y = TT_PDF_MARGIN;
  }
  function ensureSpace(needed) {
    if (y + needed > TT_PDF_PAGE.height - TT_PDF_MARGIN - TT_PDF_FOOTER_RESERVE) newPage();
  }
  function heading(text, size = 11.5) {
    ensureSpace(size + 12);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(size);
    doc.setTextColor(20, 20, 20);
    doc.text(text, TT_PDF_MARGIN, y);
    y += size + 8;
  }
  function paragraph(text, size = 10) {
    doc.setFont("helvetica", "normal");
    doc.setFontSize(size);
    doc.setTextColor(40, 40, 40);
    const lines = doc.splitTextToSize(String(text), TT_PDF_CONTENT_WIDTH);
    for (const line of lines) {
      ensureSpace(size + 4);
      doc.text(line, TT_PDF_MARGIN, y);
      y += size + 4;
    }
    y += 6;
  }
  function bulletList(items) {
    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    doc.setTextColor(40, 40, 40);
    for (const item of items) {
      const lines = doc.splitTextToSize(String(item), TT_PDF_CONTENT_WIDTH - 14);
      lines.forEach((line, i) => {
        ensureSpace(14);
        if (i === 0) doc.text("•", TT_PDF_MARGIN, y);
        doc.text(line, TT_PDF_MARGIN + 14, y);
        y += 14;
      });
    }
    y += 4;
  }
  function contentSection(title, kind, data) {
    if (kind === "text" && !data) return;
    if (kind === "list" && (!data || !data.length)) return;
    heading(title);
    if (kind === "text") paragraph(data);
    else bulletList(data);
  }

  // ─── HEADER ─────────────────────────────────────────────────────
  if (logo && logo.dataUrl) {
    const maxH = 36;
    const ratio = logo.width && logo.height ? logo.width / logo.height : 1;
    const h = maxH;
    const w = Math.min(140, h * ratio);
    const fmt = detectImageFormat(logo.dataUrl);
    try { doc.addImage(logo.dataUrl, fmt, TT_PDF_MARGIN, y, w, h); } catch { /* a logo jsPDF can't decode is skipped, never fails the export */ }
    y += maxH + 14;
  }
  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  doc.setTextColor(130, 130, 130);
  doc.text("TOOLBOX TALK", TT_PDF_MARGIN, y);
  y += 16;
  doc.setFontSize(18);
  doc.setTextColor(15, 17, 23);
  const titleLines = doc.splitTextToSize(talk.title, TT_PDF_CONTENT_WIDTH);
  titleLines.forEach((line) => { doc.text(line, TT_PDF_MARGIN, y); y += 21; });
  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  doc.setTextColor(100, 100, 100);
  const subLine = [talk.reference, talk.template_version_number ? `Version ${talk.template_version_number}` : null].filter(Boolean).join("   ·   ");
  if (subLine) { doc.text(subLine, TT_PDF_MARGIN, y); y += 18; }
  y += 4;
  doc.setDrawColor(210, 210, 210);
  doc.line(TT_PDF_MARGIN, y, TT_PDF_MARGIN + TT_PDF_CONTENT_WIDTH, y);
  y += 22;

  // ─── PROJECT DETAILS ────────────────────────────────────────────
  // Only real, non-empty fields — never a placeholder for something
  // this talk genuinely doesn't have.
  const details = [
    ["Project", projectName],
    ["Organisation", orgName],
    ["Date", talk.started_at ? formatDateTime(talk.started_at).split(",")[0] : null],
    ["Start Time", formatTimeOnly(talk.started_at)],
    ["Completion Time", formatTimeOnly(talk.completed_at)],
    ["Delivered By", deliveredByLabel],
  ].filter(([, value]) => value);
  if (details.length) {
    const colW = TT_PDF_CONTENT_WIDTH / 2;
    const rows = Math.ceil(details.length / 2);
    ensureSpace(rows * 34 + 10);
    const gridTop = y;
    details.forEach(([label, value], i) => {
      const col = i % 2;
      const row = Math.floor(i / 2);
      const x = TT_PDF_MARGIN + col * colW;
      const rowY = gridTop + row * 34;
      doc.setFont("helvetica", "normal");
      doc.setFontSize(7.5);
      doc.setTextColor(140, 140, 140);
      doc.text(label.toUpperCase(), x, rowY);
      doc.setFontSize(10.5);
      doc.setTextColor(20, 20, 20);
      doc.text(String(value), x, rowY + 14);
    });
    y = gridTop + rows * 34 + 8;
  }

  // ─── TALK CONTENT ───────────────────────────────────────────────
  // Same section set/order/labels as toolbox-talk-detail.html's own
  // renderContent() — the PDF must read as the same talk, not a
  // reinterpretation of it.
  const c = talk.content_snapshot || {};
  contentSection("Introduction", "text", c.introduction);
  contentSection("Key Message", "text", c.key_message);
  contentSection("Key Points to Cover", "list", c.key_points);
  const hasObservations = c.site_observations && ((c.site_observations.good_practice || []).length || (c.site_observations.warning_signs || []).length);
  if (hasObservations) {
    heading("What to Look For on Site");
    if (c.site_observations.good_practice?.length) {
      ensureSpace(14);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(9.5);
      doc.setTextColor(30, 110, 50);
      doc.text("Good Practice", TT_PDF_MARGIN, y);
      y += 14;
      bulletList(c.site_observations.good_practice);
    }
    if (c.site_observations.warning_signs?.length) {
      ensureSpace(14);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(9.5);
      doc.setTextColor(160, 80, 20);
      doc.text("Warning Signs", TT_PDF_MARGIN, y);
      y += 14;
      bulletList(c.site_observations.warning_signs);
    }
  }
  contentSection("Discussion Questions", "list", c.discussion_questions);
  contentSection("Key Takeaways — What We All Agree To Do", "list", c.key_takeaways);
  contentSection("Pre-Task Safety Check", "list", c.pre_task_checks);

  // ─── SITE-SPECIFIC NOTES (only if present) ──────────────────────
  if (talk.site_notes && talk.site_notes.trim()) {
    heading("Site-Specific Notes");
    paragraph(talk.site_notes.trim());
  }

  // ─── ATTENDANCE ──────────────────────────────────────────────────
  // Always its own page — a half-finished table straddling the talk
  // content above it is exactly the "broken table" look this feature
  // must avoid, and the attendance evidence deserves a clean start.
  newPage();
  const progress = toolboxTalkSignatureProgress(attendees);
  heading("Attendance & Signatures", 13);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  doc.setTextColor(110, 110, 110);
  doc.text(`${progress.resolved} of ${progress.total} attendee(s) resolved`, TT_PDF_MARGIN, y);
  y += 18;

  const col = {
    name: TT_PDF_MARGIN,
    company: TT_PDF_MARGIN + 145,
    evidence: TT_PDF_MARGIN + 270,
    signed: TT_PDF_MARGIN + TT_PDF_CONTENT_WIDTH - 60,
  };
  function tableHeaderRow() {
    ensureSpace(24);
    doc.setFillColor(240, 240, 240);
    doc.rect(TT_PDF_MARGIN, y - 13, TT_PDF_CONTENT_WIDTH, 20, "F");
    doc.setFont("helvetica", "bold");
    doc.setFontSize(8);
    doc.setTextColor(70, 70, 70);
    doc.text("ATTENDEE", col.name + 4, y);
    doc.text("COMPANY", col.company + 4, y);
    doc.text("SIGNATURE / EVIDENCE", col.evidence + 4, y);
    doc.text("SIGNED", col.signed + 4, y);
    y += 18;
  }
  tableHeaderRow();

  const ROW_H = 52;
  if (!attendees.length) {
    doc.setFont("helvetica", "italic");
    doc.setFontSize(9.5);
    doc.setTextColor(140, 140, 140);
    doc.text("No attendees recorded.", TT_PDF_MARGIN, y + 10);
    y += ROW_H;
  }
  for (const a of attendees) {
    if (y + ROW_H > TT_PDF_PAGE.height - TT_PDF_MARGIN - TT_PDF_FOOTER_RESERVE) {
      newPage();
      heading("Attendance & Signatures (continued)", 11);
      tableHeaderRow();
    }
    const rowTop = y;
    doc.setDrawColor(228, 228, 228);
    doc.line(TT_PDF_MARGIN, rowTop + ROW_H - 8, TT_PDF_MARGIN + TT_PDF_CONTENT_WIDTH, rowTop + ROW_H - 8);

    doc.setFont("helvetica", "bold");
    doc.setFontSize(10);
    doc.setTextColor(20, 20, 20);
    const nameLines = doc.splitTextToSize(String(a.name || ""), col.company - col.name - 8);
    doc.text(nameLines.slice(0, 2), col.name + 4, rowTop + 14);

    doc.setFont("helvetica", "normal");
    doc.setFontSize(9);
    doc.setTextColor(90, 90, 90);
    const companyLines = doc.splitTextToSize(String(a.company || "—"), col.evidence - col.company - 8);
    doc.text(companyLines.slice(0, 2), col.company + 4, rowTop + 14);

    if (a.signed_at && a.signature_data) {
      const fmt = detectImageFormat(a.signature_data);
      try {
        doc.addImage(a.signature_data, fmt, col.evidence + 4, rowTop, 90, 34);
      } catch {
        doc.setFont("helvetica", "italic");
        doc.setFontSize(8.5);
        doc.setTextColor(180, 60, 60);
        doc.text("(signature image could not be rendered)", col.evidence + 4, rowTop + 14);
      }
    } else if (a.signed_at && a.signature_typed_name) {
      doc.setFont("helvetica", "italic");
      doc.setFontSize(11);
      doc.setTextColor(20, 20, 20);
      doc.text(String(a.signature_typed_name), col.evidence + 4, rowTop + 20);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(7);
      doc.setTextColor(150, 150, 150);
      doc.text("typed-name attestation", col.evidence + 4, rowTop + 32);
    } else if (a.exception_reason) {
      doc.setFont("helvetica", "italic");
      doc.setFontSize(8.5);
      doc.setTextColor(150, 100, 20);
      const exLines = doc.splitTextToSize(`Exception: ${a.exception_reason}`, col.signed - col.evidence - 8);
      doc.text(exLines.slice(0, 3), col.evidence + 4, rowTop + 14);
    } else {
      doc.setFont("helvetica", "italic");
      doc.setFontSize(9);
      doc.setTextColor(180, 60, 60);
      doc.text("Not resolved", col.evidence + 4, rowTop + 14);
    }

    doc.setFont("helvetica", "normal");
    doc.setFontSize(8.5);
    doc.setTextColor(90, 90, 90);
    const stamp = a.signed_at || a.exception_at;
    doc.text(stamp ? formatTimeOnly(stamp) : "—", col.signed + 4, rowTop + 14);

    y = rowTop + ROW_H;
  }

  // ─── COMPLETION SUMMARY ──────────────────────────────────────────
  ensureSpace(90);
  y += 8;
  doc.setDrawColor(200, 200, 200);
  doc.line(TT_PDF_MARGIN, y, TT_PDF_MARGIN + TT_PDF_CONTENT_WIDTH, y);
  y += 24;
  doc.setFont("helvetica", "bold");
  doc.setFontSize(12.5);
  doc.setTextColor(20, 110, 20);
  doc.text("STATUS: COMPLETED", TT_PDF_MARGIN, y);
  y += 18;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  doc.setTextColor(40, 40, 40);
  doc.text(`Attendance: ${progress.resolved} of ${progress.total} attendee(s) signed or recorded`, TT_PDF_MARGIN, y);
  y += 16;
  if (talk.completed_at) {
    doc.text(`Completed: ${formatDateTime(talk.completed_at)}`, TT_PDF_MARGIN, y);
    y += 16;
  }

  // ─── FOOTER (every page, drawn last since it needs the final page count) ──
  const totalPages = doc.internal.getNumberOfPages();
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(150, 150, 150);
    doc.text("Attendance / acknowledgement record — not a legally binding electronic signature.", TT_PDF_MARGIN, TT_PDF_PAGE.height - 20);
    doc.text(`Page ${i} of ${totalPages}`, TT_PDF_PAGE.width - TT_PDF_MARGIN, TT_PDF_PAGE.height - 20, { align: "right" });
  }

  return doc;
}

// Fetches an image URL and returns a data URL plus its natural pixel
// dimensions (needed to draw the logo at the right aspect ratio) — or
// null on any failure, so a missing/unreachable company logo never
// fails the export. Browser-only (fetch + Image + canvas).
async function loadImageDataUrl(url) {
  try {
    // A stored org logo is a site-photos reference (private since v58).
    if (sitePhotoPath(url)) url = await getSitePhotoUrl(url);
    if (!url) return null;
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
    const { width, height } = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
      img.onerror = reject;
      img.src = dataUrl;
    });
    return { dataUrl, width, height };
  } catch {
    return null;
  }
}

// Returns the organisation's display name, or null — same shape and
// failure mode as getOrgLogoUrl() above.
export async function getOrganisationName(orgId) {
  if (!orgId) return null;
  const { data } = await supabase.from("organisations").select("name").eq("id", orgId).maybeSingle();
  return data?.name || null;
}

// The async orchestrator: every read here goes through the same RLS
// this user's own session already has for viewing the talk — there is
// no separate PDF-generation privilege to grant or misconfigure. Only
// callable for a completed talk (mirrored again, defensively, inside
// buildToolboxTalkPdfDocument() itself above).
export async function generateToolboxTalkPdfBlob(talkId) {
  const talk = await getToolboxTalk(talkId);
  if (talk.status !== "completed") {
    throw new Error("Only a completed Toolbox Talk can be exported as a PDF.");
  }
  const [attendees, project, orgName, version, emailMap] = await Promise.all([
    listToolboxTalkAttendees(talkId),
    supabase.from("projects").select("name").eq("id", talk.project_id).single().then(({ data }) => data),
    getOrganisationName(talk.org_id),
    getToolboxTalkTemplateVersion(talk.template_version_id).catch(() => null),
    getMemberEmailMap([talk.project_id]),
  ]);
  const logoUrl = await getOrgLogoUrl(talk.org_id);
  const logo = logoUrl ? await loadImageDataUrl(logoUrl) : null;

  // Same CDN-import approach this app already uses for SheetJS/JSZip —
  // a pinned exact version, dynamically imported, zero build step.
  const { jsPDF } = await import("./vendor/jspdf/jspdf.min.mjs");

  const doc = buildToolboxTalkPdfDocument({
    jsPDFCtor: jsPDF,
    talk: { ...talk, template_version_number: version?.version_number || null },
    projectName: project?.name || null,
    orgName,
    logo,
    attendees,
    deliveredByLabel: emailMap[talk.delivered_by] || null,
  });
  return { blob: doc.output("blob"), filename: toolboxTalkPdfFilename(talk) };
}

// ─── Commercial (Daywork/Variation) PDF export ─────────────────────
// Same architecture as the Toolbox Talk PDF above: generated entirely
// client-side from data already fetched through the same RLS-protected
// reads the detail page itself uses (no new endpoint, no second
// access-control surface), never stored (a submitted/approved record's
// underlying data is already immutable-or-locked and durable — every
// "Generate PDF" click reproduces the exact same evidence rather than
// reading a second, harder-to-secure copy), and split into a pure
// builder (testable against the real jspdf package) plus a thin async
// I/O wrapper.
//
// Only a 'submitted' or 'approved' record can be exported — a draft may
// still be mid-edit with incomplete/incorrect pricing, and a rejected
// record has been superseded — neither should reach a client looking
// like an authoritative cost sheet. The PDF's own STATUS banner is
// always the record's REAL current status (Pending Approval vs
// Approved), read from the same commercial_events row the rest of the
// app already trusts — never a separate "final" flag that could drift.

// "DW-003 - Formwork strip-out.pdf" / "VAR-002 - Extra drainage.pdf"
export function commercialEventPdfFilename(event) {
  const label = event.reference ? `${event.reference} - ${event.title}` : event.title;
  return `${sanitizeExportFilename(label)}.pdf`;
}

const CE_PDF_PAGE = { width: 595.28, height: 841.89 }; // A4 in points
const CE_PDF_MARGIN = 42;
const CE_PDF_CONTENT_WIDTH = CE_PDF_PAGE.width - CE_PDF_MARGIN * 2;
const CE_PDF_FOOTER_RESERVE = 30;

// The pure PDF builder. `logo` is `{ dataUrl, width, height } | null`.
// `event`/`lineItems`/`linkedDayworks`/`evidence`/`signatures` are
// exactly the shapes getDaywork()/getVariation()/getCommercialLineItems()/
// getLinkedDayworks()/getCommercialEvidence()/getCommercialSignatures()
// already return. `evidenceUploaderLabel`/`signerLabel` are plain
// (userId -> display label) lookup functions, since the raw rows only
// carry user ids. Refuses to build for anything but a submitted or
// approved record — belt and braces alongside
// generateCommercialEventPdfBlob()'s own check below.
export function buildCommercialEventPdfDocument({ jsPDFCtor, event, lineItems, linkedDayworks = [], evidence = [], signatures = [], projectName, orgName, logo, evidenceUploaderLabel = () => null, signerLabel = () => null }) {
  if (event.status !== "submitted" && event.status !== "approved") {
    throw new Error("Only a submitted or approved Commercial record can be exported as a PDF.");
  }

  const doc = new jsPDFCtor({ unit: "pt", format: "a4" });
  let y = CE_PDF_MARGIN;

  function newPage() {
    doc.addPage();
    y = CE_PDF_MARGIN;
  }
  function ensureSpace(needed) {
    if (y + needed > CE_PDF_PAGE.height - CE_PDF_MARGIN - CE_PDF_FOOTER_RESERVE) newPage();
  }
  function heading(text, size = 11.5) {
    ensureSpace(size + 12);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(size);
    doc.setTextColor(20, 20, 20);
    doc.text(text, CE_PDF_MARGIN, y);
    y += size + 8;
  }
  function paragraph(text, size = 10) {
    doc.setFont("helvetica", "normal");
    doc.setFontSize(size);
    doc.setTextColor(40, 40, 40);
    const lines = doc.splitTextToSize(String(text), CE_PDF_CONTENT_WIDTH);
    for (const line of lines) {
      ensureSpace(size + 4);
      doc.text(line, CE_PDF_MARGIN, y);
      y += size + 4;
    }
    y += 6;
  }

  // ─── HEADER ─────────────────────────────────────────────────────
  if (logo && logo.dataUrl) {
    const maxH = 36;
    const ratio = logo.width && logo.height ? logo.width / logo.height : 1;
    const h = maxH;
    const w = Math.min(140, h * ratio);
    const fmt = detectImageFormat(logo.dataUrl);
    try { doc.addImage(logo.dataUrl, fmt, CE_PDF_MARGIN, y, w, h); } catch { /* a logo jsPDF can't decode is skipped, never fails the export */ }
    y += maxH + 14;
  }
  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  doc.setTextColor(130, 130, 130);
  doc.text(event.type === "variation" ? "VARIATION" : "DAYWORK SHEET", CE_PDF_MARGIN, y);
  y += 16;
  doc.setFontSize(18);
  doc.setTextColor(15, 17, 23);
  const titleLines = doc.splitTextToSize(event.title, CE_PDF_CONTENT_WIDTH);
  titleLines.forEach((line) => { doc.text(line, CE_PDF_MARGIN, y); y += 21; });
  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  doc.setTextColor(100, 100, 100);
  const subLine = [event.reference, COMMERCIAL_STATUS_LABEL[event.status]].filter(Boolean).join("   ·   ");
  if (subLine) { doc.text(subLine, CE_PDF_MARGIN, y); y += 18; }
  y += 4;
  doc.setDrawColor(210, 210, 210);
  doc.line(CE_PDF_MARGIN, y, CE_PDF_MARGIN + CE_PDF_CONTENT_WIDTH, y);
  y += 22;

  // ─── DETAILS ────────────────────────────────────────────────────
  const details = [
    ["Project", projectName],
    ["Organisation", orgName],
    ["Date", event.date_undertaken ? formatDate(event.date_undertaken) : (event.date_identified ? formatDate(event.date_identified) : null)],
    ["Instruction / Reference", event.instruction_reference],
    ["Markup", event.type === "variation" ? `${Number(event.markup_pct || 0)}%` : null],
  ].filter(([, value]) => value);
  if (details.length) {
    const colW = CE_PDF_CONTENT_WIDTH / 2;
    const rows = Math.ceil(details.length / 2);
    ensureSpace(rows * 34 + 10);
    const gridTop = y;
    details.forEach(([label, value], i) => {
      const col = i % 2;
      const row = Math.floor(i / 2);
      const x = CE_PDF_MARGIN + col * colW;
      const rowY = gridTop + row * 34;
      doc.setFont("helvetica", "normal");
      doc.setFontSize(7.5);
      doc.setTextColor(140, 140, 140);
      doc.text(label.toUpperCase(), x, rowY);
      doc.setFontSize(10.5);
      doc.setTextColor(20, 20, 20);
      doc.text(String(value), x, rowY + 14);
    });
    y = gridTop + rows * 34 + 8;
  }
  if (event.reason && event.reason.trim()) {
    heading("Reason / Notes");
    paragraph(event.reason.trim());
  }

  // ─── LINKED DAYWORKS (Variations only) ─────────────────────────
  if (linkedDayworks.length) {
    heading("Linked Dayworks");
    const lCol = { ref: CE_PDF_MARGIN, title: CE_PDF_MARGIN + 90, value: CE_PDF_MARGIN + CE_PDF_CONTENT_WIDTH - 80 };
    ensureSpace(20);
    doc.setFillColor(240, 240, 240);
    doc.rect(CE_PDF_MARGIN, y - 12, CE_PDF_CONTENT_WIDTH, 18, "F");
    doc.setFont("helvetica", "bold");
    doc.setFontSize(8);
    doc.setTextColor(70, 70, 70);
    doc.text("REFERENCE", lCol.ref + 4, y);
    doc.text("TITLE", lCol.title + 4, y);
    doc.text("VALUE", lCol.value + 4, y);
    y += 16;
    for (const dw of linkedDayworks) {
      ensureSpace(16);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(9);
      doc.setTextColor(40, 40, 40);
      doc.text(String(dw.reference || "—"), lCol.ref + 4, y);
      const dwTitleLines = doc.splitTextToSize(String(dw.title || ""), lCol.value - lCol.title - 12);
      doc.text(dwTitleLines[0] || "", lCol.title + 4, y);
      doc.text(formatCommercialGBP(dw.total_value) || "—", lCol.value + 4, y);
      y += 15;
    }
    y += 8;
  }

  // ─── LINE ITEMS ─────────────────────────────────────────────────
  heading("Line Items", 13);
  const iCol = {
    type: CE_PDF_MARGIN,
    desc: CE_PDF_MARGIN + 60,
    qty: CE_PDF_MARGIN + CE_PDF_CONTENT_WIDTH - 150,
    rate: CE_PDF_MARGIN + CE_PDF_CONTENT_WIDTH - 100,
    total: CE_PDF_MARGIN + CE_PDF_CONTENT_WIDTH - 50,
  };
  function lineItemHeaderRow() {
    ensureSpace(20);
    doc.setFillColor(240, 240, 240);
    doc.rect(CE_PDF_MARGIN, y - 12, CE_PDF_CONTENT_WIDTH, 18, "F");
    doc.setFont("helvetica", "bold");
    doc.setFontSize(8);
    doc.setTextColor(70, 70, 70);
    doc.text("TYPE", iCol.type + 4, y);
    doc.text("DESCRIPTION", iCol.desc + 4, y);
    doc.text("QTY", iCol.qty + 4, y);
    doc.text("RATE", iCol.rate + 4, y);
    doc.text("TOTAL", iCol.total + 4, y);
    y += 16;
  }
  lineItemHeaderRow();
  if (!lineItems.length) {
    doc.setFont("helvetica", "italic");
    doc.setFontSize(9.5);
    doc.setTextColor(140, 140, 140);
    ensureSpace(16);
    doc.text("No line items recorded.", iCol.type + 4, y);
    y += 16;
  }
  for (const item of lineItems) {
    const descLines = doc.splitTextToSize(String(item.description || ""), iCol.qty - iCol.desc - 8);
    const rowH = Math.max(15, descLines.length * 11 + 4);
    ensureSpace(rowH);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8.5);
    doc.setTextColor(40, 40, 40);
    doc.text(COMMERCIAL_LINE_TYPE_LABEL[item.line_type] || item.line_type, iCol.type + 4, y);
    descLines.forEach((line, i) => doc.text(line, iCol.desc + 4, y + i * 11));
    doc.text(`${Number(item.quantity)}${item.unit ? " " + item.unit : ""}`, iCol.qty + 4, y);
    doc.text(item.rate === null || item.rate === undefined ? "TBC" : formatCommercialGBP(item.rate) || "—", iCol.rate + 4, y);
    doc.text(item.line_total === null || item.line_total === undefined ? "TBC" : formatCommercialGBP(item.line_total) || "—", iCol.total + 4, y);
    y += rowH;
  }
  ensureSpace(20);
  doc.setDrawColor(200, 200, 200);
  doc.line(CE_PDF_MARGIN, y, CE_PDF_MARGIN + CE_PDF_CONTENT_WIDTH, y);
  y += 16;
  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.setTextColor(20, 20, 20);
  doc.text("GRAND TOTAL", iCol.qty - 8, y, { align: "right" });
  doc.text(formatCommercialGBP(event.total_value) || "£0.00", CE_PDF_MARGIN + CE_PDF_CONTENT_WIDTH, y, { align: "right" });
  y += 24;

  // ─── EVIDENCE (referenced, not embedded — proof files may be PDFs) ──
  heading("Evidence");
  if (!evidence.length) {
    doc.setFont("helvetica", "italic");
    doc.setFontSize(9.5);
    doc.setTextColor(140, 140, 140);
    ensureSpace(14);
    doc.text("No evidence attached.", CE_PDF_MARGIN, y);
    y += 18;
  } else {
    for (const ev of evidence) {
      ensureSpace(15);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(9.5);
      doc.setTextColor(40, 40, 40);
      const label = ev.caption || ev.document?.title || "Evidence";
      const uploader = evidenceUploaderLabel(ev.document?.created_by) || null;
      const uploadedDate = ev.document?.created_at ? formatDate(ev.document.created_at.slice(0, 10)) : null;
      const metaParts = [uploader, uploadedDate].filter(Boolean);
      const line = metaParts.length ? `${label}  (${metaParts.join(", ")})` : label;
      const lines = doc.splitTextToSize(`•  ${line}`, CE_PDF_CONTENT_WIDTH);
      lines.forEach((l) => { ensureSpace(13); doc.text(l, CE_PDF_MARGIN, y); y += 13; });
    }
    doc.setFont("helvetica", "italic");
    doc.setFontSize(8);
    doc.setTextColor(140, 140, 140);
    ensureSpace(14);
    doc.text("Full evidence files remain attached and viewable in The Site Office.", CE_PDF_MARGIN, y);
    y += 18;
  }

  // ─── SIGNATURES ─────────────────────────────────────────────────
  const SIG_ACTION_LABEL = { submitted: "Submitted", approved: "Approved", rejected: "Rejected" };
  if (signatures.length) {
    heading("Signatures", 13);
    for (const sig of signatures) {
      ensureSpace(70);
      const rowTop = y;
      doc.setFont("helvetica", "bold");
      doc.setFontSize(10);
      doc.setTextColor(20, 20, 20);
      doc.text(SIG_ACTION_LABEL[sig.action] || sig.action, CE_PDF_MARGIN, rowTop);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(8.5);
      doc.setTextColor(110, 110, 110);
      const who = signerLabel(sig.signed_by_user_id) || sig.signed_by_name;
      doc.text(`${who} — ${formatDateTime(sig.signed_at)}`, CE_PDF_MARGIN, rowTop + 13);

      const sigX = CE_PDF_MARGIN + 260;
      if (sig.signature_data) {
        const fmt = detectImageFormat(sig.signature_data);
        try {
          doc.addImage(sig.signature_data, fmt, sigX, rowTop - 6, 120, 32);
        } catch {
          doc.setFont("helvetica", "italic");
          doc.setFontSize(8.5);
          doc.setTextColor(180, 60, 60);
          doc.text("(signature image could not be rendered)", sigX, rowTop + 10);
        }
      } else if (sig.signature_typed_name) {
        doc.setFont("helvetica", "italic");
        doc.setFontSize(11);
        doc.setTextColor(20, 20, 20);
        doc.text(String(sig.signature_typed_name), sigX, rowTop + 4);
        doc.setFont("helvetica", "normal");
        doc.setFontSize(7);
        doc.setTextColor(150, 150, 150);
        doc.text("typed-name attestation", sigX, rowTop + 16);
      } else {
        doc.setFont("helvetica", "italic");
        doc.setFontSize(8.5);
        doc.setTextColor(150, 150, 150);
        doc.text("(no signature captured — internal attestation only)", sigX, rowTop + 4);
      }
      y = rowTop + 46;
    }
  }

  // ─── STATUS BANNER ──────────────────────────────────────────────
  ensureSpace(50);
  y += 8;
  doc.setDrawColor(200, 200, 200);
  doc.line(CE_PDF_MARGIN, y, CE_PDF_MARGIN + CE_PDF_CONTENT_WIDTH, y);
  y += 24;
  doc.setFont("helvetica", "bold");
  doc.setFontSize(12.5);
  doc.setTextColor(...(event.status === "approved" ? [20, 110, 20] : [160, 110, 20]));
  doc.text(event.status === "approved" ? "STATUS: APPROVED" : "STATUS: PENDING APPROVAL", CE_PDF_MARGIN, y);
  y += 18;
  if (event.approved_at) {
    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    doc.setTextColor(40, 40, 40);
    doc.text(`Approved: ${formatDateTime(event.approved_at)}`, CE_PDF_MARGIN, y);
    y += 16;
  }

  // ─── FOOTER (every page, drawn last since it needs the final page count) ──
  const totalPages = doc.internal.getNumberOfPages();
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(150, 150, 150);
    doc.text("Commercial record export — The Site Office.", CE_PDF_MARGIN, CE_PDF_PAGE.height - 20);
    doc.text(`Page ${i} of ${totalPages}`, CE_PDF_PAGE.width - CE_PDF_MARGIN, CE_PDF_PAGE.height - 20, { align: "right" });
  }

  return doc;
}

// The async orchestrator: every read here goes through the same RLS
// this user's own session already has for viewing the record — no
// separate PDF-generation privilege to grant or misconfigure.
export async function generateCommercialEventPdfBlob(eventId, type) {
  const event = type === "variation" ? await getVariation(eventId) : await getDaywork(eventId);
  if (event.status !== "submitted" && event.status !== "approved") {
    throw new Error("Only a submitted or approved Commercial record can be exported as a PDF.");
  }
  const [lineItems, linkedDayworks, evidence, signatures, project, orgName, emailMap] = await Promise.all([
    getCommercialLineItems(eventId),
    type === "variation" ? getLinkedDayworks(eventId) : Promise.resolve([]),
    getCommercialEvidence(eventId),
    getCommercialSignatures(eventId),
    supabase.from("projects").select("name").eq("id", event.project_id).single().then(({ data }) => data),
    getOrganisationName(event.org_id),
    getMemberEmailMap([event.project_id]),
  ]);
  const logoUrl = await getOrgLogoUrl(event.org_id);
  const logo = logoUrl ? await loadImageDataUrl(logoUrl) : null;

  // Same CDN-import approach this app already uses for SheetJS/JSZip/
  // the Toolbox Talk PDF above — a pinned exact version, dynamically
  // imported, zero build step.
  const { jsPDF } = await import("./vendor/jspdf/jspdf.min.mjs");

  const doc = buildCommercialEventPdfDocument({
    jsPDFCtor: jsPDF,
    event,
    lineItems,
    linkedDayworks,
    evidence,
    signatures,
    projectName: project?.name || null,
    orgName,
    logo,
    evidenceUploaderLabel: (uid) => emailMap[uid] || null,
    signerLabel: (uid) => emailMap[uid] || null,
  });
  return { blob: doc.output("blob"), filename: commercialEventPdfFilename(event) };
}

// ─── Inspection report PDF export ────────────────────────────────────
export function inspectionPdfFilename(inspection) {
  const label = inspection.inspection_date ? `${inspection.inspection_date} - ${inspection.title}` : inspection.title;
  return `${sanitizeExportFilename(label)}.pdf`;
}

const INSP_PDF_PAGE = { width: 595.28, height: 841.89 }; // A4 in points
const INSP_PDF_MARGIN = 42;
const INSP_PDF_CONTENT_WIDTH = INSP_PDF_PAGE.width - INSP_PDF_MARGIN * 2;
const INSP_PDF_FOOTER_RESERVE = 30;

// The pure PDF builder. `inspection` is exactly getInspection()'s own
// shape (including its projects(name) join); `findings` is
// getFindings()'s shape; `findingPhotos` is { [finding.id]: Array<{
// dataUrl, width, height } | null> } — already-loaded image data, one
// entry per photo in the same order getFindingPhotos() returned them,
// with a load failure represented as null (drawn as an empty frame,
// never silently dropped — matches the belt-and-braces addImage
// try/catch pattern the Commercial/Toolbox Talk PDF builders already
// use for a logo/signature jsPDF can't decode). Refuses to build for
// anything but a completed inspection — belt and braces alongside
// generateInspectionPdfBlob()'s own check below, since this function
// can also be called directly (e.g. in tests).
export function buildInspectionPdfDocument({ jsPDFCtor, inspection, findings, findingPhotos = {}, projectName, orgName, logo, plotLabel = () => null }) {
  if (inspection.status !== "completed") {
    throw new Error("Only a completed inspection can be exported as a PDF.");
  }

  const doc = new jsPDFCtor({ unit: "pt", format: "a4" });
  let y = INSP_PDF_MARGIN;

  function newPage() {
    doc.addPage();
    y = INSP_PDF_MARGIN;
  }
  function ensureSpace(needed) {
    if (y + needed > INSP_PDF_PAGE.height - INSP_PDF_MARGIN - INSP_PDF_FOOTER_RESERVE) newPage();
  }
  function heading(text, size = 11.5) {
    ensureSpace(size + 12);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(size);
    doc.setTextColor(20, 20, 20);
    doc.text(text, INSP_PDF_MARGIN, y);
    y += size + 8;
  }
  function paragraph(text, size = 10) {
    doc.setFont("helvetica", "normal");
    doc.setFontSize(size);
    doc.setTextColor(40, 40, 40);
    const lines = doc.splitTextToSize(String(text), INSP_PDF_CONTENT_WIDTH);
    for (const line of lines) {
      ensureSpace(size + 4);
      doc.text(line, INSP_PDF_MARGIN, y);
      y += size + 4;
    }
    y += 6;
  }

  // ─── HEADER ─────────────────────────────────────────────────────
  if (logo && logo.dataUrl) {
    const maxH = 36;
    const ratio = logo.width && logo.height ? logo.width / logo.height : 1;
    const h = maxH;
    const w = Math.min(140, h * ratio);
    const fmt = detectImageFormat(logo.dataUrl);
    try { doc.addImage(logo.dataUrl, fmt, INSP_PDF_MARGIN, y, w, h); } catch { /* a logo jsPDF can't decode is skipped, never fails the export */ }
    y += maxH + 14;
  }
  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  doc.setTextColor(130, 130, 130);
  doc.text("INSPECTION REPORT", INSP_PDF_MARGIN, y);
  y += 16;
  doc.setFontSize(18);
  doc.setTextColor(15, 17, 23);
  const titleLines = doc.splitTextToSize(inspection.title, INSP_PDF_CONTENT_WIDTH);
  titleLines.forEach((line) => { doc.text(line, INSP_PDF_MARGIN, y); y += 21; });
  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  doc.setTextColor(100, 100, 100);
  const subLine = [INSPECTION_TYPE_LABEL[inspection.inspection_type], INSPECTION_STATUS_LABEL[inspection.status]].filter(Boolean).join("   ·   ");
  if (subLine) { doc.text(subLine, INSP_PDF_MARGIN, y); y += 18; }
  y += 4;
  doc.setDrawColor(210, 210, 210);
  doc.line(INSP_PDF_MARGIN, y, INSP_PDF_MARGIN + INSP_PDF_CONTENT_WIDTH, y);
  y += 22;

  // ─── DETAILS ────────────────────────────────────────────────────
  const details = [
    ["Project", projectName],
    ["Organisation", orgName],
    ["Date", inspection.inspection_date ? formatDate(inspection.inspection_date) : null],
    ["Inspector", inspection.conducted_by],
    ["Weather", inspection.weather_conditions],
    ["Accompanied By", inspection.accompanied_by],
    ["Overall Result", INSPECTION_OVERALL_RESULT_LABEL[inspection.overall_result]],
  ].filter(([, value]) => value);
  if (details.length) {
    ensureSpace(14);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(8.5);
    doc.setTextColor(130, 130, 130);
    doc.text("REPORT DETAILS", INSP_PDF_MARGIN, y);
    y += 16;
    const colW = INSP_PDF_CONTENT_WIDTH / 2;
    const rows = Math.ceil(details.length / 2);
    ensureSpace(rows * 34 + 10);
    const gridTop = y;
    details.forEach(([label, value], i) => {
      const col = i % 2;
      const row = Math.floor(i / 2);
      const x = INSP_PDF_MARGIN + col * colW;
      const rowY = gridTop + row * 34;
      doc.setFont("helvetica", "normal");
      doc.setFontSize(7.5);
      doc.setTextColor(140, 140, 140);
      doc.text(label.toUpperCase(), x, rowY);
      doc.setFontSize(10.5);
      doc.setTextColor(20, 20, 20);
      doc.text(String(value), x, rowY + 14);
    });
    y = gridTop + rows * 34 + 8;
  }
  if (inspection.description && inspection.description.trim()) {
    heading("Notes");
    paragraph(inspection.description.trim());
  }

  // ─── LABOUR / PLANT TABLES ────────────────────────────────────────
  // Same shaded-header-row convention as Commercial PDF's Line Items
  // table (plain text rows, no colour pills — the Findings bands'
  // own colour-coding is reserved for severity/status, not reused
  // here to keep these two visually distinct roles apart).
  function recordsTable(title, columns, rows) {
    if (!rows || !rows.length) return;
    heading(title, 11.5);
    const widths = columns.map((c) => c.width);
    const xs = [];
    let cx = INSP_PDF_MARGIN;
    for (const w of widths) { xs.push(cx); cx += w; }
    ensureSpace(20);
    doc.setFillColor(240, 240, 240);
    doc.rect(INSP_PDF_MARGIN, y - 12, INSP_PDF_CONTENT_WIDTH, 18, "F");
    doc.setFont("helvetica", "bold");
    doc.setFontSize(8);
    doc.setTextColor(70, 70, 70);
    columns.forEach((c, i) => doc.text(c.label.toUpperCase(), xs[i] + 4, y));
    y += 16;
    for (const row of rows) {
      ensureSpace(15);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(8.5);
      doc.setTextColor(40, 40, 40);
      columns.forEach((c, i) => doc.text(row[c.key] || row[c.key] === 0 ? String(row[c.key]) : "—", xs[i] + 4, y));
      y += 15;
    }
    y += 8;
  }
  recordsTable("Labour on Site", [
    { key: "trade", label: "Trade", width: 150 },
    { key: "headcount", label: "Headcount", width: 80 },
    { key: "activity_location", label: "Activity / Location", width: 170 },
    { key: "adequacy", label: "Resource Adequacy", width: INSP_PDF_CONTENT_WIDTH - 150 - 80 - 170 },
  ], inspection.labour_records);
  recordsTable("Plant & Equipment on Site", [
    { key: "item", label: "Item / Equipment", width: 170 },
    { key: "quantity", label: "Quantity", width: 70 },
    { key: "location", label: "Location", width: 130 },
    { key: "notes", label: "Notes", width: INSP_PDF_CONTENT_WIDTH - 170 - 70 - 130 },
  ], inspection.plant_records);

  // ─── FINDINGS ───────────────────────────────────────────────────
  heading("Findings", 13);
  if (!findings.length) {
    doc.setFont("helvetica", "italic");
    doc.setFontSize(9.5);
    doc.setTextColor(140, 140, 140);
    ensureSpace(16);
    doc.text("No findings recorded.", INSP_PDF_MARGIN, y);
    y += 16;
  }
  findings.forEach((finding, findingIndex) => {
    // A shaded header band per finding (same visual language as
    // Commercial's table header bars), with a real colour-coded badge
    // for severity and status — not plain grey caption text — so each
    // finding reads as a distinct, structured block rather than
    // free-running prose. Pill labels are drawn in their normal
    // case (not upper-cased) to match FINDING_SEVERITY_LABEL /
    // FINDING_STATUS_LABEL exactly, same text either way.
    const bandHeight = 20;
    ensureSpace(bandHeight + 40);
    const bandTop = y;
    doc.setFillColor(242, 243, 245);
    doc.rect(INSP_PDF_MARGIN, bandTop, INSP_PDF_CONTENT_WIDTH, bandHeight, "F");

    doc.setFont("helvetica", "bold");
    doc.setFontSize(8);
    doc.setTextColor(90, 90, 90);
    doc.text(`FINDING ${findingIndex + 1}`, INSP_PDF_MARGIN + 8, bandTop + bandHeight / 2 + 3);

    let cursorX = INSP_PDF_MARGIN + INSP_PDF_CONTENT_WIDTH - 8;
    function pillRightAligned(label, color) {
      if (!label || !color) return;
      doc.setFont("helvetica", "bold");
      doc.setFontSize(7.5);
      const padX = 6;
      const pillW = doc.getTextWidth(label) + padX * 2;
      const pillH = 14;
      const pillX = cursorX - pillW;
      const pillY = bandTop + (bandHeight - pillH) / 2;
      doc.setFillColor(color.bg[0], color.bg[1], color.bg[2]);
      doc.rect(pillX, pillY, pillW, pillH, "F");
      doc.setTextColor(color.text[0], color.text[1], color.text[2]);
      doc.text(label, pillX + padX, pillY + pillH - 4.2);
      cursorX = pillX - 6;
    }
    pillRightAligned(FINDING_STATUS_LABEL[finding.status], FINDING_STATUS_PDF_COLOR[finding.status]);
    pillRightAligned(FINDING_SEVERITY_LABEL[finding.severity], FINDING_SEVERITY_PDF_COLOR[finding.severity]);

    const plot = plotLabel(finding.plot_id);
    if (plot) {
      doc.setFont("helvetica", "normal");
      doc.setFontSize(8);
      doc.setTextColor(110, 110, 110);
      const plotW = doc.getTextWidth(plot);
      doc.text(plot, cursorX - plotW, bandTop + bandHeight / 2 + 3);
    }
    y = bandTop + bandHeight + 10;

    doc.setFont("helvetica", "bold");
    doc.setFontSize(11);
    doc.setTextColor(20, 20, 20);
    const findingTitleLines = doc.splitTextToSize(finding.title, INSP_PDF_CONTENT_WIDTH);
    findingTitleLines.forEach((line) => { ensureSpace(14); doc.text(line, INSP_PDF_MARGIN, y); y += 14; });
    y += 2;

    if (finding.description && finding.description.trim()) {
      paragraph(finding.description.trim(), 9.5);
    }

    // Photos are embedded (not just referenced, unlike Commercial's
    // evidence) — a finding's photo is always a genuine image, never an
    // arbitrary file type, so there's no format Commercial's "may be a
    // PDF" caveat would apply to here.
    const photos = findingPhotos[finding.id] || [];
    if (photos.length) {
      const thumb = 80;
      const gap = 10;
      const captionH = 20; // v111: reserved per row for each photo's own description/plot tag, even when blank — keeps every row's height uniform
      const perRow = Math.max(1, Math.floor((INSP_PDF_CONTENT_WIDTH + gap) / (thumb + gap)));
      const rows = Math.ceil(photos.length / perRow);
      ensureSpace(rows * (thumb + captionH + gap) + 10);
      const gridTop = y;
      photos.forEach((photo, i) => {
        const col = i % perRow;
        const row = Math.floor(i / perRow);
        const x = INSP_PDF_MARGIN + col * (thumb + gap);
        const py = gridTop + row * (thumb + captionH + gap);
        const fmt = photo && photo.dataUrl ? detectImageFormat(photo.dataUrl) : undefined;
        if (fmt) {
          try {
            doc.addImage(photo.dataUrl, fmt, x, py, thumb, thumb);
          } catch { doc.setDrawColor(210, 210, 210); doc.rect(x, py, thumb, thumb); }
        } else {
          doc.setDrawColor(210, 210, 210);
          doc.rect(x, py, thumb, thumb);
        }
        // v111: this ONE photo's own description/plot tag — a finding's
        // single plot_id (shown in the band above) tags the finding, not
        // each individual photo under it, so this is printed separately.
        const plotName = photo && photo.plot_id ? plotLabel(photo.plot_id) : null;
        const caption = [plotName, photo && photo.description].filter(Boolean).join(" — ");
        if (caption) {
          doc.setFont("helvetica", "normal");
          doc.setFontSize(7);
          doc.setTextColor(110, 110, 110);
          const captionLines = doc.splitTextToSize(caption, thumb).slice(0, 2);
          captionLines.forEach((line, li) => doc.text(line, x, py + thumb + 9 + li * 8));
        }
      });
      y = gridTop + rows * (thumb + captionH + gap) + 6;
    }

    y += 14;
  });

  // ─── FOOTER (every page, drawn last since it needs the final page count) ──
  const totalPages = doc.internal.getNumberOfPages();
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(150, 150, 150);
    doc.text("Inspection report export — The Site Office.", INSP_PDF_MARGIN, INSP_PDF_PAGE.height - 20);
    doc.text(`Page ${i} of ${totalPages}`, INSP_PDF_PAGE.width - INSP_PDF_MARGIN, INSP_PDF_PAGE.height - 20, { align: "right" });
  }

  return doc;
}

// The async orchestrator: every read here goes through the same RLS
// this user's own session already has for viewing the inspection — no
// separate PDF-generation privilege to grant or misconfigure.
export async function generateInspectionPdfBlob(inspectionId) {
  const inspection = await getInspection(inspectionId);
  if (inspection.status !== "completed") {
    throw new Error("Only a completed inspection can be exported as a PDF.");
  }
  const findings = await getFindings(inspectionId);

  const [photoLists, plotsResult, orgName] = await Promise.all([
    Promise.all(findings.map((f) => getFindingPhotos(f.id))),
    supabase.from("plots").select("id, plot_number").eq("project_id", inspection.project_id),
    getOrganisationName(inspection.org_id),
  ]);

  const findingPhotos = {};
  await Promise.all(findings.map(async (f, i) => {
    const photos = photoLists[i] || [];
    // v111: each photo's own description/plot_id carried alongside the
    // loaded image data, so buildInspectionPdfDocument() can print that
    // ONE photo's own tag rather than only the finding's.
    findingPhotos[f.id] = await Promise.all(photos.map(async (p) => ({ ...(await loadImageDataUrl(p.photo_url)), description: p.description, plot_id: p.plot_id })));
  }));

  const plotMap = {};
  for (const p of plotsResult.data || []) plotMap[p.id] = p.plot_number;

  const logoUrl = await getOrgLogoUrl(inspection.org_id);
  const logo = logoUrl ? await loadImageDataUrl(logoUrl) : null;

  // Same CDN-import approach this app already uses for the Commercial/
  // Toolbox Talk/Handover PDFs — a pinned exact version, dynamically
  // imported, zero build step.
  const { jsPDF } = await import("./vendor/jspdf/jspdf.min.mjs");

  const doc = buildInspectionPdfDocument({
    jsPDFCtor: jsPDF,
    inspection,
    findings,
    findingPhotos,
    projectName: inspection.projects?.name || null,
    orgName,
    logo,
    plotLabel: (plotId) => plotMap[plotId] || null,
  });
  return { blob: doc.output("blob"), filename: inspectionPdfFilename(inspection) };
}

// ─── v62: role-based access per company role ─────────────────────────
// Plain-English summary of what each company role can do (mirrors the
// party_role_capabilities table in schema.sql — the database is the
// real gate; this is only for labels).
export const PARTY_ROLE_ACCESS_TEXT = {
  subcontractor: "Your company's snags, RFIs and actions. No commercials or reports.",
  clerk_of_works: "All snags, inspections and site diaries (weekly reports); verifies close-outs. No commercials.",
  main_contractor_full: "Full project access (programme, snags, RFIs, actions, handovers, reports). No commercials or monthly reports.",
  main_contractor_narrow: "Programme, actions, handovers, RFIs, responding to snags and site diaries. No commercials.",
  client: "Read-only: snags, programme, weekly and monthly reports. Variations and dayworks are approved through the approval link.",
  consultant: "Read-only: your company's snags and RFIs, drawings and documents.",
};

export function partyRoleAccessText(partyRole, mcMode) {
  if (partyRole === "main_contractor") return PARTY_ROLE_ACCESS_TEXT[mcMode === "narrow" ? "main_contractor_narrow" : "main_contractor_full"];
  return PARTY_ROLE_ACCESS_TEXT[partyRole] || "";
}

// The signed-in user's company role on each job they reach through a
// company. Returns [] (not an error) where the database predates v62.
export async function getMyJobRoles() {
  const { data, error } = await supabase.rpc("get_my_job_roles");
  if (error) { if (isMissingRpcError(error)) return []; throw error; }
  return data || [];
}

export async function setMainContractorAccess(projectId, mode) {
  return rpcOrThrow("set_main_contractor_access", { p_project_id: projectId, p_mode: mode });
}

// "My company's work": every outstanding item on jobs where the user
// works through a company. The database already limits what a company
// can see to its own rows (or all rows for roles that see everything),
// so this only narrows to those jobs — it never widens access.
export function filterCompanyWorkItems(items, jobRoles) {
  const jobs = new Set((jobRoles || []).map((r) => r.project_id));
  return (items || []).filter((i) => jobs.has(i.project_id));
}

// v62: commercial notes on weekly/monthly reports live in
// report_commercial_notes (owner side only — the database refuses every
// invited-company user). Fills each report's commercial_items from it and
// returns whether this user should see commercial notes at all (false
// for anyone working on the job through a company, so the section is
// left out of the page, print/PDF and email text entirely). On a
// database without v62 the reports are left exactly as loaded.
export async function attachReportCommercialNotes(kind, reports) {
  const list = (reports || []).filter((r) => r && r.id);
  if (!list.length) return true;
  const { data, error } = await supabase.from("report_commercial_notes").select("report_id, items").eq("report_kind", kind).in("report_id", list.map((r) => r.id));
  if (error) {
    if (error.code === "42P01" || error.code === "PGRST205" || /does not exist|Could not find the table/i.test(error.message || "")) return true;
    for (const r of list) r.commercial_items = [];
    return false;
  }
  const byId = new Map((data || []).map((n) => [n.report_id, n.items]));
  for (const r of list) if (byId.has(r.id)) r.commercial_items = byId.get(r.id);
  const jobRoles = await getMyJobRoles().catch(() => []);
  const companyJobs = new Set(jobRoles.map((j) => j.project_id));
  const hidden = list.some((r) => companyJobs.has(r.project_id));
  if (hidden) for (const r of list) r.commercial_items = [];
  return !hidden;
}

// ─── Drawing pins (Priority: drawing-pins, v74) ─────────────────────
// Site/plot/block storey drawings, PDF page rasterisation, pins on
// Snags/RFIs/Quality Gates/general Queries. See handover/NOTES.md
// (19 Oct 2026) for the full plan this implements.

export const DRAWING_STOREYS = [
  { value: "GF", label: "Ground Floor" },
  { value: "FF", label: "First Floor" },
  { value: "SF", label: "Second Floor" },
  { value: "TF", label: "Third Floor" },
  { value: "4F", label: "Fourth Floor" },
];

// Floor order for pin pickers and any other storey lists: GF, FF, SF,
// TF, 4F. Unknown codes sort after the known ones.
export function compareDrawingStoreys(a, b) {
  const rank = (value) => {
    const i = DRAWING_STOREYS.findIndex((s) => s.value === value);
    return i === -1 ? DRAWING_STOREYS.length : i;
  };
  return rank(a) - rank(b);
}

// Does this drawing cover this plot? The one coverage rule every pin
// picker uses (snag-list-edit.html's pinDrawingsFor(), drawing-view.html's
// snag list / open-snag choices): a site drawing covers every plot, a
// plot_storey drawing covers its own plot, a block_storey drawing covers
// the plots in its block. plotBlockId is the plot's plots.block_id (null
// when the plot isn't in a block). No plot → only a site drawing covers it.
// v112 block snag lists: a whole-block scope (no one plot) is
// drawingCoversPlot(drawing, null, blockId) — that block's drawings and
// the site drawing cover it, no plot's own drawing does. With no plot AND
// no block this is unchanged: only a site drawing.
export function drawingCoversPlot(drawing, plotId, plotBlockId) {
  if (!drawing) return false;
  if (drawing.scope === "site") return true;
  if (drawing.scope === "block_storey") return !!drawing.block_id && drawing.block_id === (plotBlockId || null);
  if (!plotId) return false;
  if (drawing.scope === "plot_storey") return !!drawing.plot_id && drawing.plot_id === plotId;
  return false;
}

// v112: how a block reads wherever a block snag list is offered or
// shown — its own name plus the plots in it, from the real plot
// numbers: "Flats 14-19 (Plots 14–19)" for a consecutive run,
// "Block A (Plots 1, 3, 5)" for a short scattered set, "Block 1 (22
// plots)" for a long one. plot_number is free text ("14" or "Plot 14"),
// so any "Plot" prefix is stripped before joining.
export function blockSnagLabel(blockName, plotNumbers = []) {
  const name = blockName || "Block";
  const nums = (plotNumbers || []).map((n) => String(n ?? "").replace(/^\s*plots?\s*/i, "").trim()).filter(Boolean);
  if (!nums.length) return name;
  nums.sort((a, b) => comparePlotNumbers(a, b));
  if (nums.length === 1) return `${name} (Plot ${nums[0]})`;
  const ints = nums.map((n) => (/^\d+$/.test(n) ? Number(n) : NaN));
  const consecutive = ints.every((n, i) => Number.isInteger(n) && (i === 0 || n === ints[i - 1] + 1));
  if (consecutive) return `${name} (Plots ${nums[0]}–${nums[nums.length - 1]})`;
  if (nums.length <= 6) return `${name} (Plots ${nums.join(", ")})`;
  return `${name} (${nums.length} plots)`;
}

// ─── pdf.js loading (vendored same-origin — see js/vendor/pdfjs/) ───
// Loaded from a same-origin file, never a third-party CDN: confirmed
// this sandbox's own egress and the live environment's cannot reach
// the CDN pdfjs-dist would otherwise be loaded from, so a CDN-hosted
// worker can never be verified end-to-end before shipping. Vendoring
// sidesteps the question entirely — 'self' already covers it in the
// CSP (_headers), no new external origin needed. Every other runtime
// library this app loads is vendored the same way — see
// js/vendor/README.md.
// pdfjs-dist is deliberately pinned to 4.10.38, NOT the newest release
// (6.4.299 at the time this was built) — the latest major version uses
// a very new JS engine method (Map.prototype.getOrInsertComputed) that
// a real smoke test under this exact CSP showed isn't yet supported
// even by a fairly recent Chromium build; 4.10.38 is the newest
// version confirmed, by an actual rendering test (not just read from
// docs), to work.
let pdfjsLibPromise = null;
export async function loadPdfJs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import("./vendor/pdfjs/pdf.min.mjs").then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;
      return lib;
    });
  }
  return pdfjsLibPromise;
}

// Renders every page of a PDF File to its own compressed image Blob,
// via the same canvas resize/re-encode step compressDrawing() already
// uses for plain images — so a rasterised PDF page and a plain
// uploaded image end up through an identical compression path. A
// non-PDF file short-circuits to a single-page "render" (just the
// compressed file itself), so callers never need to branch on file
// type themselves.
export async function rasterizePdfPages(file) {
  if (file.type !== "application/pdf") {
    const compressed = await compressDrawing(file);
    return [compressed];
  }
  const pdfjsLib = await loadPdfJs();
  const buffer = await file.arrayBuffer();
  const doc = await pdfjsLib.getDocument({ data: buffer }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const viewport = page.getViewport({ scale: 2 });
    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext("2d");
    await page.render({ canvasContext: ctx, viewport }).promise;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/webp", 0.85));
    const pageFile = new File([blob], `page-${i}.webp`, { type: "image/webp" });
    pages.push(await compressDrawing(pageFile));
  }
  return pages;
}

// ─── Upload + pages ──────────────────────────────────────────────────

export async function createDrawingUpload(projectId, file) {
  const url = await uploadDrawing(file, `${projectId}/uploads`);
  const { data, error } = await supabase.from("drawing_uploads").insert({
    project_id: projectId, source_file_url: url, source_file_name: file.name, source_mime_type: file.type,
  }).select("id").single();
  if (error) throw error;
  return data.id;
}

export async function createDrawingPage(drawingUploadId, pageNumber, pageFile, projectId) {
  const url = await uploadDrawing(pageFile, `${projectId}/uploads/${drawingUploadId}`);
  const dims = await new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
    img.onerror = () => resolve({ w: null, h: null });
    img.src = URL.createObjectURL(pageFile);
  });
  const { data, error } = await supabase.from("drawing_pages").insert({
    drawing_upload_id: drawingUploadId, page_number: pageNumber, image_url: url, width_px: dims.w, height_px: dims.h,
  }).select("id").single();
  if (error) throw error;
  return data.id;
}

// Uploads a file (PDF or image), rasterises every page, and uploads
// each page as its own drawing_pages row — the shared first half of
// the "upload and assign" flow every drawing-owning screen uses.
// Returns [{ pageId, pageNumber, previewUrl }], left entirely
// unassigned to any drawing — the caller decides where each page goes.
export async function uploadAndRasterizeDrawing(projectId, file) {
  const uploadId = await createDrawingUpload(projectId, file);
  const pageFiles = await rasterizePdfPages(file);
  const pages = [];
  for (let i = 0; i < pageFiles.length; i++) {
    const pageId = await createDrawingPage(uploadId, i + 1, pageFiles[i], projectId);
    pages.push({ pageId, pageNumber: i + 1, previewUrl: URL.createObjectURL(pageFiles[i]) });
  }
  return { uploadId, pages };
}

// ─── Drawings (site / plot storey / block storey) ───────────────────

export async function getProjectDrawings(projectId) {
  const { data, error } = await supabase
    .from("drawings")
    .select("*, current_page:drawing_pages!drawings_current_page_id_fkey(id, image_url, width_px, height_px)")
    .eq("project_id", projectId)
    .eq("status", "current")
    .order("scope", { ascending: true });
  if (error) throw error;
  return data || [];
}

export async function getDrawing(drawingId) {
  const { data, error } = await supabase
    .from("drawings")
    .select("*, current_page:drawing_pages!drawings_current_page_id_fkey(id, image_url, width_px, height_px)")
    .eq("id", drawingId)
    .single();
  if (error) throw error;
  return data;
}

export async function getDrawingRevisionHistory(drawingId) {
  const { data, error } = await supabase
    .from("drawing_page_assignments")
    .select("id, assigned_at, superseded_at, drawing_page:drawing_pages(id, image_url, page_number)")
    .eq("drawing_id", drawingId)
    .order("assigned_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

// Finds (or returns null for) the existing current drawing identity
// matching this destination, so the upload-and-assign UI can offer
// "replace the existing one" vs. "this is new" without a separate query.
export async function findExistingDrawing(projectId, { scope, plotId = null, blockId = null, storey = null }) {
  let q = supabase.from("drawings").select("id, title").eq("project_id", projectId).eq("scope", scope).eq("status", "current");
  q = scope === "site" ? q : scope === "plot_storey" ? q.eq("plot_id", plotId).eq("storey", storey) : q.eq("block_id", blockId).eq("storey", storey);
  const { data, error } = await q.maybeSingle();
  if (error) throw error;
  return data;
}

// Assigns one rasterised page to a drawing destination — creates the
// drawing identity the first time, or reassigns (a revision) an
// existing one every time after. This is the one place
// drawing_page_assignments is ever inserted from the client.
export async function assignDrawingPage(projectId, pageId, { scope, plotId = null, blockId = null, storey = null, title }) {
  const existing = await findExistingDrawing(projectId, { scope, plotId, blockId, storey });
  let drawingId = existing?.id;
  if (!drawingId) {
    const { data, error } = await supabase.from("drawings").insert({
      project_id: projectId, scope, plot_id: plotId, block_id: blockId, storey, title,
    }).select("id").single();
    if (error) throw error;
    drawingId = data.id;
  }
  const { error: assignError } = await supabase.from("drawing_page_assignments").insert({ drawing_id: drawingId, drawing_page_id: pageId });
  if (assignError) throw assignError;
  return drawingId;
}

export async function archiveDrawing(drawingId) {
  const { error } = await supabase.from("drawings").update({ status: "archived" }).eq("id", drawingId);
  if (error) throw error;
}

// ─── Pins ────────────────────────────────────────────────────────────

// v88: a pin now reads scoped to the specific drawing it was placed
// on, not the page underneath it — a page can be the current page for
// several drawings at once (multi-assign, identical house types), so
// reading by drawing_page_id would leak another plot's pins onto this
// one. Renamed from the v87 getDrawingPagePins(drawingPageId).
export async function getDrawingPins(drawingId) {
  const { data, error } = await supabase
    .from("drawing_pins")
    .select("id, x_pct, y_pct, snag_item_id, rfi_id, quality_gate_id, query_id")
    .eq("drawing_id", drawingId);
  if (error) throw error;
  return data || [];
}

// owner is exactly one of { snagItemId, rfiId, qualityGateId, queryId }.
// drawingId (v88, required): the drawing the user was actually viewing
// when they placed this pin — never inferred from drawingPageId, since
// one page can now be the current page of more than one drawing.
export async function createDrawingPin(drawingPageId, xPct, yPct, owner, drawingId) {
  const row = { drawing_page_id: drawingPageId, drawing_id: drawingId, x_pct: xPct, y_pct: yPct };
  if (owner.snagItemId) row.snag_item_id = owner.snagItemId;
  else if (owner.rfiId) row.rfi_id = owner.rfiId;
  else if (owner.qualityGateId) row.quality_gate_id = owner.qualityGateId;
  else if (owner.queryId) row.query_id = owner.queryId;
  const { data, error } = await supabase.from("drawing_pins").insert(row).select("id").single();
  if (error) throw error;
  return data.id;
}

// v87: this snag's own pin, if it has one — a snag can have at most
// one in practice (nothing in this app's UI ever offers a second), but
// v74 put no unique constraint on drawing_pins.snag_item_id, so this
// deliberately reads at most one via limit(1) rather than assuming it.
// v74 also added no update/delete policy on drawing_pins ("a pin is a
// one-time placement record") — so once this returns non-null, the
// pin-placement UI shows it read-only; moving/replacing a pin would
// need its own small migration, not built here (see the PR notes).
// v88: also returns drawing_id — the unambiguous way to link back to
// the drawing a pin lives on, now that a page alone can't tell you.
export async function getSnagDrawingPin(snagItemId) {
  const { data, error } = await supabase.from("drawing_pins").select("id, x_pct, y_pct, drawing_page_id, drawing_id").eq("snag_item_id", snagItemId).limit(1).maybeSingle();
  if (error) throw error;
  return data;
}

// v87: the "pinned drawings" section of a printable snag sheet — for a
// given set of snag item ids, every drawing that has a pin on one of
// them, with its current page's image reference (a bare site-photos
// path, same as everywhere else in this app — the caller resolves it
// to a signed URL via getSitePhotoUrls() before printing) and the
// drawing's own title for a caption. Scoped strictly by snag_item_id,
// never by page — a drawing page can hold pins from other snag lists,
// RFIs, Quality Gates and queries too, and this must never surface any
// of those on a sheet for a different list.
// v88: grouped/joined by drawing_id, not drawing_page_id — a page
// shared by several drawings (multi-assign) must only ever show each
// pin against the one drawing it was actually placed on.
export async function getDrawingPinsForSnagItems(snagItemIds) {
  if (!snagItemIds.length) return [];
  const { data: pins, error } = await supabase.from("drawing_pins")
    .select("id, x_pct, y_pct, snag_item_id, drawing_id, drawing_page_id")
    .in("snag_item_id", snagItemIds);
  if (error) throw error;
  if (!pins.length) return [];
  const pageIds = [...new Set(pins.map((p) => p.drawing_page_id))];
  const drawingIds = [...new Set(pins.map((p) => p.drawing_id))];
  const [{ data: pages, error: pagesErr }, { data: drawings, error: drawingsErr }] = await Promise.all([
    supabase.from("drawing_pages").select("id, image_url").in("id", pageIds),
    supabase.from("drawings").select("id, title").in("id", drawingIds),
  ]);
  if (pagesErr) throw pagesErr;
  if (drawingsErr) throw drawingsErr;
  const imageByPage = Object.fromEntries((pages || []).map((p) => [p.id, p.image_url]));
  const titleByDrawing = Object.fromEntries((drawings || []).map((d) => [d.id, d.title]));
  return pins.map((p) => ({ ...p, image_url: imageByPage[p.drawing_page_id] || null, drawing_title: titleByDrawing[p.drawing_id] || null }));
}

// v87: builds the "Pinned Drawings" print section's HTML — one block
// per drawing that has a pin among these snag items, with every pin
// numbered by its snag's own item_no (one number system, matching the
// sheet's own "#" column). Pure/sync: the caller resolves image_url to
// a real signed URL first (getSitePhotoUrls()) and waits for every
// [data-drawing-page-img] to load before printing — this function only
// builds markup, never fetches anything itself. Returns "" for an
// empty pins array so a caller can always concatenate the result
// straight into the rest of the sheet.
// v88: grouped/captioned by drawing_id, not the page-derived title
// v87 used — a page shared by two different drawings (multi-assign)
// must never have their pins merged into one captioned block. Still
// keyed per drawing_page_id WITHIN that (not drawing_id alone): the
// same drawing can have pins on more than one page over its revision
// history (an old pin never moves when a new page is assigned — see
// the v74/v88 schema notes), and those live on different images, so
// collapsing them into a single canvas would plot a pin's coordinates
// against the wrong image.
export function buildPinnedDrawingsHtml(pins, itemNoBySnagId) {
  if (!pins || !pins.length) return "";
  const byDrawingPage = {};
  for (const p of pins) {
    const key = `${p.drawing_id}:${p.drawing_page_id}`;
    (byDrawingPage[key] ||= { image_url: p.image_url, title: p.drawing_title, pins: [] }).pins.push(p);
  }
  const blocks = Object.values(byDrawingPage).map((g) => `
    <div class="drawing-canvas-wrap pinned-drawing-print" style="margin-top:0.8rem;">
      ${g.title ? `<div class="hint" style="margin-bottom:0.4rem;">${escapeHtml(g.title)}</div>` : ""}
      <div class="drawing-canvas">
        <img src="${g.image_url || ""}" data-drawing-page-img alt="">
        ${g.pins.map((p) => `<div class="pin pin-numbered" style="left:${p.x_pct}%; top:${p.y_pct}%;"><span>${escapeHtml(String(itemNoBySnagId[p.snag_item_id] ?? "?"))}</span></div>`).join("")}
      </div>
    </div>`).join("");
  return `<div class="doc-section" style="margin-top:2rem;"><h3>Pinned Drawings</h3>${blocks}</div>`;
}

// ─── General Queries (a new, lighter query type than RFIs) ─────────

export const QUERY_STATUS_LABEL = { open: "Open", answered: "Answered", closed: "Closed" };
export const QUERY_STATUS_BADGE = { open: "badge-red", answered: "badge-amber", closed: "badge-green" };

export async function getProjectQueries(projectId) {
  const { data, error } = await supabase.from("general_queries").select("*").eq("project_id", projectId).order("raised_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function createQuery(projectId, question, { plotId = null, blockId = null } = {}) {
  const { data, error } = await supabase.from("general_queries").insert({
    project_id: projectId, question, plot_id: plotId, block_id: blockId,
  }).select("id").single();
  if (error) throw error;
  return data.id;
}

export async function answerQuery(queryId, response) {
  const { error } = await supabase.from("general_queries").update({ status: "answered", response }).eq("id", queryId);
  if (error) throw error;
}

export async function closeQuery(queryId) {
  const { error } = await supabase.from("general_queries").update({ status: "closed" }).eq("id", queryId);
  if (error) throw error;
}

// ─── v85: Personal diary ────────────────────────────────────────────
// Own entries, newest first — RLS already scopes this to the caller
// regardless of any filter below (user_id = auth.uid() always).
export async function getMyDiaryEntries({ projectId = undefined } = {}) {
  let q = supabase.from("personal_diary_entries").select("*").order("entry_date", { ascending: false }).order("created_at", { ascending: false });
  if (projectId !== undefined) q = q.eq("project_id", projectId);
  const { data, error } = await q;
  if (error) throw error;
  return data || [];
}

export async function createDiaryEntry(fields) {
  const { data, error } = await supabase.from("personal_diary_entries").insert(fields).select().single();
  if (error) throw error;
  return data;
}

export async function updateDiaryEntry(id, fields) {
  const { data, error } = await supabase.from("personal_diary_entries").update(fields).eq("id", id).select().single();
  if (error) throw error;
  return data;
}

export async function deleteDiaryEntry(id) {
  const { error } = await supabase.from("personal_diary_entries").delete().eq("id", id);
  if (error) throw error;
}

// The "site diary" — everyone's entries assigned to one project. RLS
// (read own or contractor-side diary entries) already narrows this to
// exactly who's allowed to see it; this is just the plain query.
// Deliberately NOT a PostgREST embed (`select("*, author:user_id(email)")`,
// as this briefly shipped) — clients can't query auth.users directly
// in this app (same reasoning as get_project_members()/
// getOrganisationMembers() above), so that embed could never resolve,
// cache-fresh or not. The caller resolves the author's email itself
// via getMemberEmailMap(), same as every other page that shows one
// (toolbox talks, dayworks/variations, documents, my-work) — not done
// here, to keep this a plain query like its own name promises.
export async function getSiteDiaryEntries(projectId) {
  const { data, error } = await supabase.from("personal_diary_entries").select("*")
    .eq("project_id", projectId).order("entry_date", { ascending: false }).order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

// ─── v85: Meeting notes ──────────────────────────────────────────────
export async function getOrgMeetingNotes(orgId) {
  const { data, error } = await supabase.from("org_meeting_notes").select("*").eq("org_id", orgId)
    .order("meeting_date", { ascending: false }).order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}
export async function createOrgMeetingNote(fields) {
  const { data, error } = await supabase.from("org_meeting_notes").insert(fields).select().single();
  if (error) throw error;
  return data;
}
export async function updateOrgMeetingNote(id, fields) {
  const { data, error } = await supabase.from("org_meeting_notes").update(fields).eq("id", id).select().single();
  if (error) throw error;
  return data;
}
export async function deleteOrgMeetingNote(id) {
  const { error } = await supabase.from("org_meeting_notes").delete().eq("id", id);
  if (error) throw error;
}

export async function getProjectMeetingNotes(projectId) {
  const { data, error } = await supabase.from("project_meeting_notes").select("*").eq("project_id", projectId)
    .order("meeting_date", { ascending: false }).order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}
export async function createProjectMeetingNote(fields) {
  const { data, error } = await supabase.from("project_meeting_notes").insert(fields).select().single();
  if (error) throw error;
  return data;
}
export async function updateProjectMeetingNote(id, fields) {
  const { data, error } = await supabase.from("project_meeting_notes").update(fields).eq("id", id).select().single();
  if (error) throw error;
  return data;
}
export async function deleteProjectMeetingNote(id) {
  const { error } = await supabase.from("project_meeting_notes").delete().eq("id", id);
  if (error) throw error;
}
// Actions raised from a specific site meeting note.
export async function getActionsForMeetingNote(meetingNoteId) {
  const { data, error } = await supabase.from("actions").select("*").eq("source_meeting_note_id", meetingNoteId).order("created_at");
  if (error) throw error;
  return data || [];
}

// v86: Actions raised from a specific site-assigned diary entry. Same
// shape as getActionsForMeetingNote() — a plain query against
// actions' own existing RLS (editors only), never a join back into
// personal_diary_entries, so this never carries diary content.
export async function getActionsForDiaryEntry(diaryEntryId) {
  const { data, error } = await supabase.from("actions").select("*").eq("source_diary_entry_id", diaryEntryId).order("created_at");
  if (error) throw error;
  return data || [];
}

// ─── v85: Weekly report diary pull-in ───────────────────────────────
// Contractor-side-editor gated server-side (see get_unattached_diary_entries()) —
// an owner-side/client caller gets a thrown error, which the page
// should treat as "this section isn't available to you", not an error banner.
export async function getUnattachedDiaryEntries(projectId, weekStarting, weekEnding) {
  const { data, error } = await supabase.rpc("get_unattached_diary_entries", {
    p_project_id: projectId, p_week_starting: weekStarting, p_week_ending: weekEnding,
  });
  if (error) throw error;
  return data || [];
}
export async function getWeeklyReportDiaryEntries(weeklyReportId) {
  const { data, error } = await supabase.from("weekly_report_diary_entries").select("*").eq("weekly_report_id", weeklyReportId).order("entry_date");
  if (error) throw error;
  return data || [];
}
export async function attachDiaryEntryToReport(weeklyReportId, entry) {
  const { data, error } = await supabase.from("weekly_report_diary_entries").insert({
    weekly_report_id: weeklyReportId,
    diary_entry_id: entry.diary_entry_id,
    entry_date: entry.entry_date,
    author_email: entry.author_email,
    body: entry.body,
    weather: entry.weather,
    labour_count: entry.labour_count,
    visitors: entry.visitors,
    delay_flag: entry.delay_flag,
    delay_reason: entry.delay_reason,
  }).select().single();
  if (error) throw error;
  return data;
}
export async function updateAttachedDiaryEntry(id, fields) {
  const { data, error } = await supabase.from("weekly_report_diary_entries").update(fields).eq("id", id).select().single();
  if (error) throw error;
  return data;
}
export async function removeAttachedDiaryEntry(id) {
  const { error } = await supabase.from("weekly_report_diary_entries").delete().eq("id", id);
  if (error) throw error;
}
