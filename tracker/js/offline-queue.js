// ─── Offline capture outbox (Offline Capture Stage 1) ──────────────
// A zero-dependency IndexedDB queue for capturing data while offline
// (or when a network request drops mid-walk) and replaying it once the
// connection is back. Stage 1 wires this into snag-list-edit.html for
// new snag items only; Stage 2 is expected to reuse it unchanged for
// Plot Photos and Weekly Reports (hence `kind` on every queued item).
//
// Every exported function takes an optional `idbFactory` (defaulting to
// the browser's own `indexedDB`) so tests can inject an in-memory fake
// — see tests/lib/fake-indexeddb.mjs — since neither Node nor jsdom
// implement IndexedDB, and this module intentionally adds no npm
// dependency to get one.

const DB_NAME = "thesiteoffice-offline-v1";
const DB_VERSION = 1;
const STORE_NAME = "outbox";

function newId() {
  return (typeof crypto !== "undefined" && crypto.randomUUID) ? crypto.randomUUID() : `offline-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function openDB(idbFactory) {
  return new Promise((resolve, reject) => {
    if (!idbFactory) {
      reject(new Error("Offline storage isn't available in this browser (private browsing can block it)."));
      return;
    }
    let req;
    try {
      req = idbFactory.open(DB_NAME, DB_VERSION);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Couldn't open the offline queue."));
    req.onblocked = () => reject(new Error("The offline queue is blocked by another open tab — close it and try again."));
  });
}

function promisifyRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Offline queue storage error."));
  });
}

async function runTransaction(idbFactory, mode, fn) {
  const db = await openDB(idbFactory);
  try {
    const store = db.transaction(STORE_NAME, mode).objectStore(STORE_NAME);
    return await fn(store);
  } finally {
    if (typeof db.close === "function") db.close();
  }
}

// ─── Error classification ──────────────────────────────────────────
// Shared by the page wiring: decides whether a failed save should be
// queued for later (network drop), paused for re-auth (expired
// session), or shown to the user as a real error (RLS/validation).

// A Postgres SQLSTATE, a PostgREST error code, or an HTTP 4xx status
// means the request reached the server and was answered — never a
// network failure, whatever its message happens to also contain.
function isServerAnswered(err) {
  if (!err) return false;
  if (err.code) return true;
  const status = typeof err.status === "number" ? err.status : (typeof err.statusCode === "number" ? err.statusCode : null);
  return status !== null && status >= 400 && status < 500;
}

export function isNetworkError(err) {
  // Supabase JS v2 wraps a dropped fetch during an auth call (getUser(),
  // refreshSession(), ...) as this named error — never a server answer,
  // whatever status/code it happens to also carry — so it's checked
  // before isServerAnswered() rather than after.
  if (err && err.name === "AuthRetryableFetchError") return true;
  if (isServerAnswered(err)) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  if (!err) return false;
  const msg = String((err && err.message) || err);
  return /Failed to fetch|Load failed|NetworkError|ERR_INTERNET|ERR_NETWORK|network request failed|network connection was lost|fetch failed|\bnetwork\b/i.test(msg);
}

const AUTH_ERROR_RE = /permission denied for function|JWT expired|PGRST301|PGRST303|AuthSessionMissingError|AuthApiError|invalid (?:jwt|refresh token)|refresh_token_not_found|no active session|not authenticated/i;

export function isAuthError(err) {
  if (!err) return false;
  const status = typeof err.status === "number" ? err.status : (typeof err.statusCode === "number" ? err.statusCode : null);
  if (status === 401) return true;
  const name = err.name ? String(err.name) : "";
  const msg = String((err && err.message) || err);
  const code = err.code != null ? String(err.code) : "";
  return AUTH_ERROR_RE.test(`${name} ${msg} ${code}`);
}

// ─── Queue storage ──────────────────────────────────────────────────

// Stores a new queued record. Only `kind`/`userId`/`projectId`/`targetId`/
// `payload`/`blobs` are ever read from `record` — `id`/`createdAt`/
// `status`/`lastError` are always assigned fresh here (a caller-supplied
// `createdAt` is honoured too, only so tests can control ordering
// deterministically without a fake clock).
export async function enqueueOfflineItem(record, { idbFactory = globalThis.indexedDB } = {}) {
  const item = {
    id: record.id || newId(),
    kind: record.kind,
    userId: record.userId ?? null,
    projectId: record.projectId ?? null,
    targetId: record.targetId ?? null,
    createdAt: record.createdAt || new Date().toISOString(),
    payload: record.payload || {},
    blobs: record.blobs || [],
    status: "pending",
    lastError: null,
  };
  await runTransaction(idbFactory, "readwrite", (store) => promisifyRequest(store.add(item)));
  return item;
}

// Matching queued items, oldest-first. Filtering by userId keeps a
// shared device from ever leaking or cross-submitting another
// account's queued items when someone else signs in on the same
// browser.
export async function listOfflineItems({ userId, kind, targetId, idbFactory = globalThis.indexedDB } = {}) {
  const all = await runTransaction(idbFactory, "readonly", (store) => promisifyRequest(store.getAll()));
  return all
    .filter((item) => userId === undefined || item.userId === userId)
    .filter((item) => kind === undefined || item.kind === kind)
    .filter((item) => targetId === undefined || item.targetId === targetId)
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
}

export async function removeOfflineItem(id, { idbFactory = globalThis.indexedDB } = {}) {
  await runTransaction(idbFactory, "readwrite", (store) => promisifyRequest(store.delete(id)));
}

export async function updateOfflineItem(id, patch, { idbFactory = globalThis.indexedDB } = {}) {
  return runTransaction(idbFactory, "readwrite", async (store) => {
    const existing = await promisifyRequest(store.get(id));
    if (!existing) return null;
    const updated = { ...existing, ...patch };
    await promisifyRequest(store.put(updated));
    return updated;
  });
}

// ─── Replay ─────────────────────────────────────────────────────────

// Only one flush ever runs at a time — a second call (another "online"
// event firing while a manual "Sync now" click is still in flight, say)
// just joins the one already running instead of starting a second pass
// over the same items.
let flushInFlight = null;

export function flushOfflineQueue(options = {}) {
  if (flushInFlight) return flushInFlight;
  flushInFlight = runFlush(options).finally(() => { flushInFlight = null; });
  return flushInFlight;
}

async function runFlush({ userId, kind, targetId, replayItem, onProgress, idbFactory = globalThis.indexedDB } = {}) {
  const result = { synced: 0, errored: 0, pending: 0, authRequired: false, error: null };
  let items;
  try {
    items = await listOfflineItems({ userId, kind, targetId, idbFactory });
  } catch (err) {
    result.error = err;
    return result;
  }
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    try {
      await replayItem(item);
      await removeOfflineItem(item.id, { idbFactory });
      result.synced++;
      onProgress?.({ item, status: "synced" });
    } catch (err) {
      if (isAuthError(err)) {
        result.authRequired = true;
        result.pending += items.length - i;
        onProgress?.({ item, status: "auth-required", error: err });
        return result;
      }
      if (isNetworkError(err)) {
        result.pending += items.length - i;
        onProgress?.({ item, status: "network-stopped", error: err });
        return result;
      }
      // A real server/validation error: this one item is broken, but it
      // must never poison the rest of the queue — mark it and move on.
      try {
        await updateOfflineItem(item.id, { status: "error", lastError: (err && err.message) || String(err) }, { idbFactory });
      } catch { /* best-effort — the item just stays "pending" if this fails too */ }
      result.errored++;
      onProgress?.({ item, status: "error", error: err });
    }
  }
  return result;
}
