// Review fix on In-app Photo Annotation PR 2: removeSitePhoto() (used by
// plot-detail.html/snag-list-edit.html's inline cleanup from PR #139, and
// directly by inspection-detail.html/hs-audit-detail.html/my-diary.html
// from PR 2) now runs `path` through the real sitePhotoPath() before
// calling storage.remove() — without this, a row still carrying its
// pre-v58 full public URL shape would pass that whole URL as the "key"
// to remove(), which silently no-ops and leaves the object behind
// forever. Exercises the REAL removeSitePhoto()/sitePhotoPath(), loaded
// from tracker/js/app.js, never a reimplementation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadRemoveSitePhoto } from "../lib/jsdom-harness.mjs";

const UUID = "5fca74f2-976a-47f1-9cd3-f68e655d5e41";
const BARE_PATH = `${UUID}/inspections/78b4346f-11c5-45ce-81af-400000000001.jpg`;
const LEGACY_PUBLIC_URL = `https://example.supabase.co/storage/v1/object/public/site-photos/${BARE_PATH}`;

function makeSupabase() {
  const removedKeys = [];
  return {
    removedKeys,
    storage: {
      from(bucket) {
        assert.equal(bucket, "site-photos");
        return { remove: async (keys) => { removedKeys.push(...keys); return { error: null }; } };
      },
    },
  };
}

test("removeSitePhoto: a bare object path is removed as-is", async () => {
  const supabase = makeSupabase();
  const removeSitePhoto = loadRemoveSitePhoto(supabase);
  await removeSitePhoto(BARE_PATH);
  assert.deepEqual(supabase.removedKeys, [BARE_PATH]);
});

test("removeSitePhoto: a legacy pre-v58 public URL is stripped to its bare storage key before removal", async () => {
  const supabase = makeSupabase();
  const removeSitePhoto = loadRemoveSitePhoto(supabase);
  await removeSitePhoto(LEGACY_PUBLIC_URL);
  assert.deepEqual(supabase.removedKeys, [BARE_PATH], "removeSitePhoto must pass the bare key, never the whole legacy URL, to storage.remove()");
});

test("removeSitePhoto: a falsy path is a no-op", async () => {
  const supabase = makeSupabase();
  const removeSitePhoto = loadRemoveSitePhoto(supabase);
  await removeSitePhoto(null);
  await removeSitePhoto(undefined);
  await removeSitePhoto("");
  assert.deepEqual(supabase.removedKeys, []);
});

test("removeSitePhoto: a reference that isn't a recognisable site-photos path (another bucket, a data: URL, an already-signed URL) is a no-op, never passed to storage.remove()", async () => {
  const supabase = makeSupabase();
  const removeSitePhoto = loadRemoveSitePhoto(supabase);
  await removeSitePhoto("https://signed.example.com/already-signed?token=abc");
  await removeSitePhoto("data:image/png;base64,aaaa");
  await removeSitePhoto("not-a-uuid-prefixed/path.jpg");
  assert.deepEqual(supabase.removedKeys, []);
});

test("removeSitePhoto: never throws, even if the underlying storage call fails", async () => {
  const supabase = {
    storage: { from() { return { remove: async () => { throw new Error("network down"); } }; } },
  };
  const removeSitePhoto = loadRemoveSitePhoto(supabase);
  await assert.doesNotReject(removeSitePhoto(BARE_PATH));
});
