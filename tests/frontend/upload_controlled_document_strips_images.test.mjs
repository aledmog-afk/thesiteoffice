// Compliance fix: uploadControlledDocument() uploads to the private
// "controlled-documents" bucket, used for Documents revisions
// (document-detail.html/documents.html) and — via createDocument() —
// commercial evidence photos (daywork-detail.html/variation-detail.html).
// It is deliberately byte-faithful for genuine documents (PDF, Word,
// Excel, ...), but CONTROLLED_DOCUMENT_MIME_TYPES also allows plain
// image types as "evidence" photos, and those must still never ship a
// phone photo's GPS location to storage. uploadControlledDocument()
// now runs every file through stripImageMetadata() first — a no-op
// pass-through for anything that isn't an image (resizeAndEncode's own
// early return), and a canvas redraw (which can never carry EXIF
// forward) for anything that is.
//
// Exercises the REAL functions from tracker/js/app.js (resizeAndEncode/
// stripImageMetadata/uploadControlledDocument), extracted the same
// source-regex way every other real-app.js-logic test in this repo
// does — never reimplemented. jsdom has no real createImageBitmap or
// canvas pixel pipeline (see tests/frontend/strip_image_metadata_real_fixture.test.mjs
// for the real-browser proof that the actual byte-level strip works),
// so this file injects fake createImageBitmap/canvas implementations
// that still exercise the REAL control flow: an image file provably
// takes a different path (a new File reaches the upload call) than a
// non-image file (the exact same File reference reaches the upload
// call, untouched).
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadImageFunctions, makeSupabase, makeFakeDocument } from "../lib/image_strip_loader.mjs";

// The real functions come from tests/lib/image_strip_loader.mjs, which
// slices them straight out of tracker/js/app.js (never reimplements
// them) and gives them a fake canvas + createImageBitmap — jsdom has no
// canvas pixel pipeline. The control flow under test (classify, decode,
// re-encode, new File vs the untouched original) is the real code.
function loadUploadControlledDocument({ supabase }) {
  return loadImageFunctions({ supabase, document: makeFakeDocument() }).uploadControlledDocument;
}

test("uploadControlledDocument(): an image file is run through stripImageMetadata — a genuinely different File reaches the upload call", async () => {
  const uploads = [];
  const supabase = makeSupabase(uploads);
  const uploadControlledDocument = loadUploadControlledDocument({ supabase });
  const original = new File(["original-jpeg-bytes-with-exif"], "evidence.jpg", { type: "image/jpeg" });

  await uploadControlledDocument(original, "p1/d1");

  assert.equal(uploads.length, 1);
  const uploaded = uploads[0].file;
  assert.notStrictEqual(uploaded, original, "the uploaded file must not be the same object reference — it must have gone through the canvas strip");
  assert.equal(uploaded.type, "image/jpeg", "format is preserved — stripImageMetadata never forces a conversion");
});

test("uploadControlledDocument(): a PDF reaches the upload call completely untouched — byte-identical, same object reference", async () => {
  const uploads = [];
  const supabase = makeSupabase(uploads);
  const uploadControlledDocument = loadUploadControlledDocument({ supabase });
  const original = new File(["%PDF-1.4 fake pdf bytes"], "spec.pdf", { type: "application/pdf" });

  await uploadControlledDocument(original, "p1/d1");

  assert.equal(uploads.length, 1);
  assert.strictEqual(uploads[0].file, original, "a non-image document must reach the upload call as the EXACT same File reference — stripImageMetadata's early return must not even construct a new object");
});

test("uploadControlledDocument(): a Word document also reaches the upload call untouched (not just PDF)", async () => {
  const uploads = [];
  const supabase = makeSupabase(uploads);
  const uploadControlledDocument = loadUploadControlledDocument({ supabase });
  const original = new File(["fake docx bytes"], "spec.docx", { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });

  await uploadControlledDocument(original, "p1/d1");

  assert.strictEqual(uploads[0].file, original);
});

test("uploadControlledDocument(): still rejects an unsupported file type, after stripping (which is a no-op for it anyway)", async () => {
  const uploads = [];
  const supabase = makeSupabase(uploads);
  const uploadControlledDocument = loadUploadControlledDocument({ supabase });
  const original = new File(["bytes"], "clip.mp4", { type: "video/mp4" });

  await assert.rejects(uploadControlledDocument(original, "p1/d1"), /isn't a supported type here/);
  assert.equal(uploads.length, 0);
});
