// Offline Capture Stage 1: tracker/js/offline-queue.js, the shared
// IndexedDB outbox module (real module import — it has zero
// dependencies on supabase or any page). Node/jsdom have no IndexedDB,
// so every call here injects the in-memory fake from
// tests/lib/fake-indexeddb.mjs via `idbFactory` instead of a new npm
// dependency.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isNetworkError,
  isAuthError,
  enqueueOfflineItem,
  listOfflineItems,
  removeOfflineItem,
  updateOfflineItem,
  flushOfflineQueue,
} from "../../tracker/js/offline-queue.js";
import { createFakeIndexedDB, createBlockedIndexedDB } from "../lib/fake-indexeddb.mjs";

test("isNetworkError: true for a fetch/network failure", () => {
  assert.equal(isNetworkError(new TypeError("Failed to fetch")), true);
  assert.equal(isNetworkError(new TypeError("Load failed")), true); // Safari's wording
  assert.equal(isNetworkError(new Error("NetworkError when attempting to fetch resource")), true);
  assert.equal(isNetworkError(new Error("fetch failed")), true); // Node/undici's wording
});

test("isNetworkError: true for Supabase JS v2's AuthRetryableFetchError, even when navigator.onLine is true", () => {
  const err = Object.assign(new Error("fetch failed"), { name: "AuthRetryableFetchError" });
  assert.equal(isNetworkError(err), true);
  // Must win over any status it happens to also carry — it's never a
  // real server answer, whatever shape supabase-js gives it.
  const withStatus = Object.assign(new Error("network error"), { name: "AuthRetryableFetchError", status: 401 });
  assert.equal(isNetworkError(withStatus), true);
});

test("isNetworkError: true when the browser reports offline, whatever the error looks like", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { onLine: false }, configurable: true });
  try {
    assert.equal(isNetworkError(new Error("anything")), true);
  } finally {
    Object.defineProperty(globalThis, "navigator", original);
  }
});

test("isNetworkError: false for Postgres/PostgREST/RLS/validation errors", () => {
  assert.equal(isNetworkError({ message: "new row violates row-level security policy", code: "42501" }), false);
  assert.equal(isNetworkError({ message: "duplicate key value violates unique constraint", code: "23505" }), false);
  assert.equal(isNetworkError({ message: "Choose which company this snag is for.", status: 400 }), false);
  assert.equal(isNetworkError({ message: "Not found", status: 404 }), false);
});

test("isNetworkError: false for no error at all", () => {
  assert.equal(isNetworkError(null), false);
  assert.equal(isNetworkError(undefined), false);
});

test("isAuthError: true for an expired/missing session", () => {
  assert.equal(isAuthError({ message: "JWT expired" }), true);
  assert.equal(isAuthError({ message: "Unauthorized", status: 401 }), true);
  assert.equal(isAuthError({ name: "AuthSessionMissingError", message: "Auth session missing!" }), true);
  assert.equal(isAuthError({ message: "permission denied for function get_project_members" }), true);
});

test("isAuthError: false for an ordinary network or validation error", () => {
  assert.equal(isAuthError(new TypeError("Failed to fetch")), false);
  assert.equal(isAuthError({ message: "duplicate key value violates unique constraint", code: "23505" }), false);
  assert.equal(isAuthError(null), false);
});

test("enqueueOfflineItem/listOfflineItems: round-trips a record, oldest-first", async () => {
  const idbFactory = createFakeIndexedDB();
  await enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "list1", createdAt: "2026-01-01T00:00:00.000Z", payload: { description: "first" } }, { idbFactory });
  await enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "list1", createdAt: "2026-01-02T00:00:00.000Z", payload: { description: "second" } }, { idbFactory });
  await enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "list1", createdAt: "2025-12-31T00:00:00.000Z", payload: { description: "third but earliest" } }, { idbFactory });

  const items = await listOfflineItems({ userId: "u1", kind: "snag_item", targetId: "list1", idbFactory });
  assert.deepEqual(items.map((i) => i.payload.description), ["third but earliest", "first", "second"]);
  for (const item of items) {
    assert.equal(item.status, "pending");
    assert.equal(item.lastError, null);
    assert.ok(item.id);
  }
});

test("listOfflineItems: isolates by userId so a shared device never cross-submits another account's queue", async () => {
  const idbFactory = createFakeIndexedDB();
  await enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "list1", payload: {} }, { idbFactory });
  await enqueueOfflineItem({ kind: "snag_item", userId: "u2", targetId: "list1", payload: {} }, { idbFactory });

  const u1Items = await listOfflineItems({ userId: "u1", idbFactory });
  const u2Items = await listOfflineItems({ userId: "u2", idbFactory });
  assert.equal(u1Items.length, 1);
  assert.equal(u1Items[0].userId, "u1");
  assert.equal(u2Items.length, 1);
  assert.equal(u2Items[0].userId, "u2");
});

test("listOfflineItems: isolates by targetId (one snag list's queue doesn't leak into another's)", async () => {
  const idbFactory = createFakeIndexedDB();
  await enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "listA", payload: {} }, { idbFactory });
  await enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "listB", payload: {} }, { idbFactory });

  const listAItems = await listOfflineItems({ userId: "u1", targetId: "listA", idbFactory });
  assert.equal(listAItems.length, 1);
  assert.equal(listAItems[0].targetId, "listA");
});

test("removeOfflineItem: deletes one item, leaving the rest", async () => {
  const idbFactory = createFakeIndexedDB();
  const a = await enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "list1", payload: { n: "a" } }, { idbFactory });
  await enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "list1", payload: { n: "b" } }, { idbFactory });

  await removeOfflineItem(a.id, { idbFactory });
  const remaining = await listOfflineItems({ userId: "u1", idbFactory });
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].payload.n, "b");
});

test("updateOfflineItem: patches status/lastError on a replay failure", async () => {
  const idbFactory = createFakeIndexedDB();
  const item = await enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "list1", payload: {} }, { idbFactory });

  const updated = await updateOfflineItem(item.id, { status: "error", lastError: "That value isn't valid." }, { idbFactory });
  assert.equal(updated.status, "error");
  assert.equal(updated.lastError, "That value isn't valid.");

  const [stored] = await listOfflineItems({ userId: "u1", idbFactory });
  assert.equal(stored.status, "error");
  assert.equal(stored.lastError, "That value isn't valid.");
});

test("flushOfflineQueue: an in-flight mutex means overlapping calls never replay the same item twice", async () => {
  const idbFactory = createFakeIndexedDB();
  await enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "list1", payload: { n: 1 } }, { idbFactory });
  await enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "list1", payload: { n: 2 } }, { idbFactory });

  const replayed = [];
  const replayItem = async (item) => {
    await new Promise((r) => setTimeout(r, 5));
    replayed.push(item.payload.n);
  };

  const [resultA, resultB] = await Promise.all([
    flushOfflineQueue({ userId: "u1", idbFactory, replayItem }),
    flushOfflineQueue({ userId: "u1", idbFactory, replayItem }),
  ]);

  assert.deepEqual(replayed.sort(), [1, 2]);
  assert.equal(resultA, resultB, "the second overlapping call joins the first call's own result rather than starting a second pass");
  assert.equal(resultA.synced, 2);
  assert.equal((await listOfflineItems({ userId: "u1", idbFactory })).length, 0);
});

test("flushOfflineQueue: stops cleanly on a network error, leaving remaining items pending", async () => {
  const idbFactory = createFakeIndexedDB();
  await enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "list1", createdAt: "2026-01-01T00:00:00.000Z", payload: { n: 1 } }, { idbFactory });
  await enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "list1", createdAt: "2026-01-02T00:00:00.000Z", payload: { n: 2 } }, { idbFactory });

  const replayItem = async (item) => {
    if (item.payload.n === 1) return; // first one syncs fine
    throw new TypeError("Failed to fetch"); // the second one drops mid-sync
  };

  const result = await flushOfflineQueue({ userId: "u1", idbFactory, replayItem });
  assert.equal(result.synced, 1);
  assert.equal(result.pending, 1);
  assert.equal(result.authRequired, false);

  const remaining = await listOfflineItems({ userId: "u1", idbFactory });
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].payload.n, 2);
  assert.equal(remaining[0].status, "pending", "a network failure must never mark the item as errored");
});

test("flushOfflineQueue: pauses with authRequired on an expired session, leaving the whole queue intact", async () => {
  const idbFactory = createFakeIndexedDB();
  await enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "list1", payload: { n: 1 } }, { idbFactory });
  await enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "list1", payload: { n: 2 } }, { idbFactory });

  const replayItem = async () => { throw new Error("JWT expired"); };

  const result = await flushOfflineQueue({ userId: "u1", idbFactory, replayItem });
  assert.equal(result.authRequired, true);
  assert.equal(result.synced, 0);
  assert.equal(result.pending, 2);

  const remaining = await listOfflineItems({ userId: "u1", idbFactory });
  assert.equal(remaining.length, 2, "nothing is lost while the user signs back in");
});

test("flushOfflineQueue: a per-item server error is marked and the loop continues to the next item", async () => {
  const idbFactory = createFakeIndexedDB();
  await enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "list1", createdAt: "2026-01-01T00:00:00.000Z", payload: { n: 1 } }, { idbFactory });
  await enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "list1", createdAt: "2026-01-02T00:00:00.000Z", payload: { n: 2 } }, { idbFactory });

  const replayItem = async (item) => {
    if (item.payload.n === 1) throw { message: "That value isn't valid.", code: "23514" }; // one bad item...
    return; // ...never poisons the rest of the queue
  };

  const result = await flushOfflineQueue({ userId: "u1", idbFactory, replayItem });
  assert.equal(result.errored, 1);
  assert.equal(result.synced, 1);
  assert.equal(result.pending, 0);

  const remaining = await listOfflineItems({ userId: "u1", idbFactory });
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].payload.n, 1);
  assert.equal(remaining[0].status, "error");
  assert.equal(remaining[0].lastError, "That value isn't valid.");
});

test("graceful degradation: a blocked/unavailable IndexedDB surfaces a clear error instead of throwing something cryptic", async () => {
  await assert.rejects(
    enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "list1", payload: {} }, { idbFactory: createBlockedIndexedDB() }),
    /blocked by another open tab/,
  );
  await assert.rejects(
    enqueueOfflineItem({ kind: "snag_item", userId: "u1", targetId: "list1", payload: {} }, { idbFactory: null }),
    /offline storage isn't available/i,
  );
});
