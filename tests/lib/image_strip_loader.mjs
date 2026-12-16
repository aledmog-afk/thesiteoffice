// Loads the REAL image-handling functions from tracker/js/app.js (never a
// reimplementation) for tests that don't need a browser: the image
// re-encode/strip block, uploadPhoto/uploadImage/uploadDrawing,
// uploadControlledDocument and createDocument/addDocumentRevision. jsdom
// has no canvas pixel pipeline, so the caller supplies fake
// `document.createElement("canvas")` and `createImageBitmap` — the control
// flow (classify, decode, encode, refuse) is the real code; the real
// byte-level proof lives in tests/frontend/strip_image_metadata_real_fixture.test.mjs.
import fs from "node:fs";
import assert from "node:assert/strict";

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");

function between(startMarker, endMarker) {
  const a = APP_JS.indexOf(startMarker);
  const b = APP_JS.indexOf(endMarker, a);
  assert.ok(a !== -1 && b !== -1, `couldn't find ${startMarker} … ${endMarker} in app.js`);
  return APP_JS.slice(a, b).replace(/^export /gm, "");
}
function fn(pattern, name) {
  const m = APP_JS.match(pattern);
  assert.ok(m, `${name} not found in app.js`);
  return m[0].replace(/^export /, "");
}

const SOURCE = [
  fn(/export const MAX_UPLOAD_BYTES = [^\n]*\n/, "MAX_UPLOAD_BYTES"),
  fn(/const ALLOWED_UPLOAD_MIME_TYPES = new Set\(\[[\s\S]*?\]\);\n/, "ALLOWED_UPLOAD_MIME_TYPES"),
  fn(/const CONTROLLED_DOCUMENT_MIME_TYPES = new Set\(\[[\s\S]*?\]\);\n/, "CONTROLLED_DOCUMENT_MIME_TYPES"),
  fn(/export async function uploadPhoto\([\s\S]*?\n\}\n/, "uploadPhoto"),
  between("// ─── Image compression and metadata stripping", "// Compresses (if it's an image) then uploads to the \"site-photos\" bucket."),
  fn(/export async function uploadImage\([\s\S]*?\n\}\n/, "uploadImage"),
  fn(/export async function uploadDrawing\([\s\S]*?\n\}\n/, "uploadDrawing"),
  fn(/export async function uploadControlledDocument\([\s\S]*?\n\}\n/, "uploadControlledDocument"),
  fn(/export async function createDocument\([\s\S]*?\n\}\n/, "createDocument"),
  fn(/export async function addDocumentRevision\([\s\S]*?\n\}\n/, "addDocumentRevision"),
].join("\n");

// A fake canvas: records what was asked for and writes whatever blob the
// test says the browser's encoder produced (null = toBlob gave nothing;
// a { type } override = the encoder wrote a different format than asked).
export function makeFakeDocument({ context = {}, toBlobResult } = {}) {
  const created = [];
  return {
    created,
    createElement(tag) {
      assert.equal(tag, "canvas");
      const canvas = {
        width: 0, height: 0,
        getContext() { return "contextNull" in context ? null : { drawImage() {} }; },
        toBlob(cb, mimeType, quality) {
          created.push({ width: canvas.width, height: canvas.height, mimeType, quality });
          if (toBlobResult === null) return cb(null);
          const type = (toBlobResult && toBlobResult.type) || mimeType;
          cb(new Blob(["re-encoded-bytes"], { type }));
        },
      };
      return canvas;
    },
  };
}

export const decodes = (w = 10, h = 10) => async () => ({ width: w, height: h, close() {} });
export const cannotDecode = async () => { throw new Error("The source image could not be decoded."); };

export function loadImageFunctions({ document = makeFakeDocument(), createImageBitmap = decodes(), supabase = {}, getDocument = async (id) => ({ id }) } = {}) {
  return new Function(
    "document", "createImageBitmap", "supabase", "crypto", "File", "Blob", "getDocument",
    `${SOURCE}
     return { uploadPhoto, uploadImage, uploadDrawing, uploadControlledDocument, createDocument, addDocumentRevision,
              compressImage, compressDrawing, stripImageMetadata, ImageStripError, IMAGE_STRIP_FAILED_MESSAGE };`
  )(document, createImageBitmap, supabase, crypto, File, Blob, getDocument);
}

// A supabase stub that records storage uploads and table inserts.
export function makeSupabase(uploads = [], inserts = []) {
  return {
    uploads, inserts,
    storage: { from: (bucket) => ({ upload: async (key, file, opts) => { uploads.push({ bucket, key, file, opts }); return { error: null }; } }) },
    from: (table) => ({
      insert: (row) => {
        inserts.push({ table, row });
        const done = { data: { id: "doc-1", ...row }, error: null };
        const q = { select: () => q, single: async () => done, then: (res) => res({ error: null }) };
        return q;
      },
    }),
  };
}

export const JPEG_BYTES = [0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00];
export const pdfFile = (name = "spec.pdf", type = "application/pdf") => new File(["%PDF-1.4 fake pdf bytes"], name, { type });
