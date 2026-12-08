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
import fs from "node:fs";

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");

function extractFn(pattern, name) {
  const m = APP_JS.match(pattern);
  assert.ok(m, `${name} not found in app.js`);
  return m[0].replace(/^export /, "");
}
const RESIZE_AND_ENCODE = extractFn(/async function resizeAndEncode\([\s\S]*?\n\}\n/, "resizeAndEncode");
const STRIP_IMAGE_METADATA = extractFn(/export async function stripImageMetadata\([\s\S]*?\n\}\n/, "stripImageMetadata");
const UPLOAD_CONTROLLED_DOCUMENT = extractFn(/export async function uploadControlledDocument\([\s\S]*?\n\}\n/, "uploadControlledDocument");
const CONTROLLED_DOCUMENT_MIME_TYPES_SRC = extractFn(/const CONTROLLED_DOCUMENT_MIME_TYPES = new Set\(\[[\s\S]*?\]\);\n/, "CONTROLLED_DOCUMENT_MIME_TYPES");
const MAX_UPLOAD_BYTES_SRC = extractFn(/export const MAX_UPLOAD_BYTES = [^\n]*\n/, "MAX_UPLOAD_BYTES");

// A fake canvas/document: real jsdom's getContext("2d") returns null
// without the native `canvas` npm package (not installed here), so a
// real canvas round-trip can't run under jsdom at all — this fake
// still exercises the REAL resizeAndEncode control flow (decode check,
// resize-skip with maxDimension:Infinity, re-encode, new File/name),
// just with a stand-in pixel pipeline. The real pixel-level stripping
// claim is proven separately, against a real browser, in
// strip_image_metadata_real_fixture.test.mjs.
function makeFakeDocument() {
  return {
    createElement(tag) {
      assert.equal(tag, "canvas");
      return {
        width: 0, height: 0,
        getContext() { return { drawImage() {} }; },
        toBlob(cb, mimeType) { cb(new Blob(["stripped-bytes"], { type: mimeType })); },
      };
    },
  };
}
const fakeCreateImageBitmap = async () => ({ width: 10, height: 10, close() {} });

function loadUploadControlledDocument({ supabase, document = makeFakeDocument(), createImageBitmap = fakeCreateImageBitmap } = {}) {
  return new Function(
    "document", "createImageBitmap", "supabase", "crypto", "File", "Blob",
    `
    ${CONTROLLED_DOCUMENT_MIME_TYPES_SRC}
    ${MAX_UPLOAD_BYTES_SRC}
    ${RESIZE_AND_ENCODE}
    ${STRIP_IMAGE_METADATA}
    ${UPLOAD_CONTROLLED_DOCUMENT}
    return uploadControlledDocument;
    `
  )(document, createImageBitmap, supabase, crypto, File, Blob);
}

function makeSupabase(uploads) {
  return {
    storage: {
      from(bucket) {
        return {
          upload: async (key, file, opts) => { uploads.push({ bucket, key, file, opts }); return { error: null }; },
        };
      },
    },
  };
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
