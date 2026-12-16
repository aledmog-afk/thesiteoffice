// Compliance: an image must never reach storage with its original bytes
// (and so its EXIF/GPS). Every path through compressImage /
// compressDrawing / stripImageMetadata / uploadImage / uploadDrawing /
// uploadControlledDocument / createDocument / addDocumentRevision fails
// CLOSED: if the browser can't decode or re-encode an image, the call
// throws ImageStripError with a message the user can act on, and
// nothing is uploaded or inserted.
//
// The real functions are sliced out of tracker/js/app.js by
// tests/lib/image_strip_loader.mjs and run against a fake canvas — see
// strip_image_metadata_real_fixture.test.mjs for the same behaviour
// against a real browser and real JPEG bytes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadImageFunctions, makeFakeDocument, makeSupabase, decodes, cannotDecode, JPEG_BYTES, pdfFile } from "../lib/image_strip_loader.mjs";

const MESSAGE = "Couldn't remove location data from this photo — save it as JPEG and try again.";
const refused = (err) => err.name === "ImageStripError" && err.message === MESSAGE;

const heic = () => new File(["not-really-heic"], "IMG_0001.HEIC", { type: "image/heic" });

test("the user-facing message is exactly the agreed wording", () => {
  assert.equal(loadImageFunctions().IMAGE_STRIP_FAILED_MESSAGE, MESSAGE);
});

for (const [label, make] of [
  ["decode fails", () => ({ createImageBitmap: cannotDecode })],
  ["toBlob returns null", () => ({ document: makeFakeDocument({ toBlobResult: null }) })],
  ["no 2d context", () => ({ document: makeFakeDocument({ context: { contextNull: true } }) })],
  ["the encoder writes a format that isn't a writable image type", () => ({ document: makeFakeDocument({ toBlobResult: { type: "image/x-unknown" } }) })],
]) {
  test(`fail closed when ${label}: every function that touches an image refuses, and nothing is uploaded or inserted`, async () => {
    const supabase = makeSupabase();
    const f = loadImageFunctions({ ...make(), supabase });
    const calls = {
      compressImage: () => f.compressImage(heic()),
      compressDrawing: () => f.compressDrawing(heic()),
      stripImageMetadata: () => f.stripImageMetadata(heic()),
      uploadImage: () => f.uploadImage(heic(), "p1/snags"),
      uploadDrawing: () => f.uploadDrawing(heic(), "p1"),
      uploadControlledDocument: () => f.uploadControlledDocument(heic(), "p1/d1"),
      createDocument: () => f.createDocument("p1", { documentType: "photo", title: "T" }, heic()),
      addDocumentRevision: () => f.addDocumentRevision("d1", "p1", heic()),
    };
    for (const [name, call] of Object.entries(calls)) {
      await assert.rejects(call(), refused, `${name} must refuse with the exact message`);
    }
    assert.equal(supabase.uploads.length, 0, "nothing reaches storage");
    assert.equal(supabase.inserts.length, 0, "no documents / document_revisions row is created for a refused photo");
  });
}

test("an undecodable PNG/JPEG/WebP/GIF (a corrupt or unsupported file with a normal image type) is refused too, not passed through", async () => {
  const f = loadImageFunctions({ createImageBitmap: cannotDecode });
  for (const [name, type] of [["a.jpg", "image/jpeg"], ["a.png", "image/png"], ["a.webp", "image/webp"], ["a.gif", "image/gif"], ["a.tif", "image/tiff"], ["a.avif", "image/avif"]]) {
    await assert.rejects(f.compressImage(new File(["x"], name, { type })), refused, type);
  }
});

test("SVG and non-image documents are NOT treated as undecodable images — they pass through untouched, even when decoding is impossible", async () => {
  const f = loadImageFunctions({ createImageBitmap: cannotDecode });
  const svg = new File(["<svg/>"], "plan.svg", { type: "image/svg+xml" });
  assert.strictEqual(await f.compressImage(svg), svg);
  assert.strictEqual(await f.compressDrawing(svg), svg);
  assert.strictEqual(await f.stripImageMetadata(svg), svg);
  const pdf = pdfFile();
  assert.strictEqual(await f.compressDrawing(pdf), pdf);
});

// ── Files with no type ─────────────────────────────────────────────
test("an EMPTY-type file with image bytes (JPEG magic) and no useful extension is detected and stripped, not uploaded raw", async () => {
  const supabase = makeSupabase();
  const f = loadImageFunctions({ supabase });
  const raw = new File([new Uint8Array(JPEG_BYTES)], "IMG_0001", { type: "" });
  await f.uploadImage(raw, "p1/snags");
  assert.equal(supabase.uploads.length, 1);
  const sent = supabase.uploads[0].file;
  assert.notStrictEqual(sent, raw, "the original must not be uploaded");
  assert.equal(sent.type, "image/jpeg");
  assert.match(sent.name, /\.jpg$/);
});

for (const [label, bytes] of [
  ["PNG", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ["GIF", [...Buffer.from("GIF89a")]],
  ["WebP", [...Buffer.from("RIFF\0\0\0\0WEBPVP8 ")]],
  ["HEIC", [0, 0, 0, 0x18, ...Buffer.from("ftypheic")]],
  ["HEIF (mif1)", [0, 0, 0, 0x18, ...Buffer.from("ftypmif1")]],
  ["AVIF", [0, 0, 0, 0x18, ...Buffer.from("ftypavif")]],
  ["TIFF (little endian)", [...Buffer.from("II*\0")]],
  ["TIFF (big endian)", [...Buffer.from("MM\0*")]],
]) {
  test(`empty-type file whose bytes are ${label} is recognised as an image: refused when it can't be decoded`, async () => {
    const f = loadImageFunctions({ createImageBitmap: cannotDecode });
    await assert.rejects(f.stripImageMetadata(new File([new Uint8Array(bytes)], "photo", { type: "" })), refused);
  });
}

for (const ext of ["jpg", "jpeg", "png", "heic", "heif", "webp", "gif", "avif", "tif", "tiff", "JPG", "HEIC"]) {
  test(`empty-type file named .${ext} (bytes unrecognisable) is treated as an image: refused when undecodable, stripped when decodable`, async () => {
    const name = `photo.${ext}`;
    const bad = loadImageFunctions({ createImageBitmap: cannotDecode });
    await assert.rejects(bad.stripImageMetadata(new File(["???"], name, { type: "" })), refused);
    const supabase = makeSupabase();
    const good = loadImageFunctions({ supabase });
    const out = await good.stripImageMetadata(new File(["???"], name, { type: "" }));
    assert.match(out.type, /^image\/(jpeg|png|webp)$/);
  });
}

test("empty-type NON-images behave exactly as before: same File reference, nothing decoded", async () => {
  let decodeCalls = 0;
  const f = loadImageFunctions({ createImageBitmap: async () => { decodeCalls++; return { width: 1, height: 1 }; } });
  for (const file of [
    new File(["%PDF-1.7 ..."], "drawing.pdf", { type: "" }),
    new File([new Uint8Array([0x50, 0x4b, 3, 4])], "spec.docx", { type: "" }),
    new File([new Uint8Array([0xd0, 0xcf, 0x11, 0xe0])], "legacy.xls", { type: "" }),
    new File(["<svg xmlns='http://www.w3.org/2000/svg'/>"], "plan.svg", { type: "" }),
    new File(["a,b,c"], "data.csv", { type: "" }),
    new File(["no extension at all"], "README", { type: "" }),
  ]) {
    assert.strictEqual(await f.stripImageMetadata(file), file, file.name);
    assert.strictEqual(await f.compressImage(file), file, file.name);
  }
  assert.equal(decodeCalls, 0);
});

test("an empty-type PDF still uploads byte-for-byte through uploadControlledDocument and uploadPhoto's no-type allowance", async () => {
  const supabase = makeSupabase();
  const f = loadImageFunctions({ supabase });
  const pdf = new File(["%PDF-1.7 ..."], "drawing.pdf", { type: "" });
  await f.uploadControlledDocument(pdf, "p1/d1");
  assert.strictEqual(supabase.uploads[0].file, pdf);
});

// ── Stored type and extension match what was actually written ──────
test("a GIF is stored as the PNG that was written: .png name and image/png type, not .gif / image/gif", async () => {
  const f = loadImageFunctions();
  const out = await f.stripImageMetadata(new File(["GIF89a"], "anim.gif", { type: "image/gif" }));
  assert.equal(out.type, "image/png");
  assert.equal(out.name, "anim.png");
});

test("a HEIC the browser can decode is stored as the JPEG that was written: .jpg name and image/jpeg type", async () => {
  const f = loadImageFunctions();
  const out = await f.compressImage(new File(["x"], "IMG_0001.HEIC", { type: "image/heic" }));
  assert.equal(out.type, "image/jpeg");
  assert.equal(out.name, "IMG_0001.jpg");
});

test("compressDrawing on a browser that can't write WebP (Safari writes PNG) stores .png / image/png, not .webp", async () => {
  const f = loadImageFunctions({ document: makeFakeDocument({ toBlobResult: { type: "image/png" } }) });
  const out = await f.compressDrawing(new File(["x"], "floor-plan.png", { type: "image/png" }));
  assert.equal(out.type, "image/png");
  assert.equal(out.name, "floor-plan.png");
});

test("the stored key's extension comes from the written file, so the object is named for its real format", async () => {
  const supabase = makeSupabase();
  const f = loadImageFunctions({ supabase });
  await f.uploadImage(new File(["x"], "IMG_0002.HEIC", { type: "image/heic" }), "p1/snags");
  assert.match(supabase.uploads[0].key, /^p1\/snags\/[0-9a-f-]+\.jpg$/);
  assert.equal(supabase.uploads[0].file.type, "image/jpeg");
});

test("createDocument records the stripped file's name, size and type in the revision (not the original's)", async () => {
  const supabase = makeSupabase();
  const f = loadImageFunctions({ supabase });
  await f.createDocument("p1", { documentType: "photo", title: "T" }, new File(["x".repeat(500)], "evidence.HEIC", { type: "image/heic" }));
  const rev = supabase.inserts.find((i) => i.table === "document_revisions").row;
  assert.equal(rev.file_name, "evidence.jpg");
  assert.equal(rev.mime_type, "image/jpeg");
  assert.equal(rev.file_size, "re-encoded-bytes".length);
  assert.match(rev.file_url, /\.jpg$/);
});

test("an image is resized to the requested bound by compressImage (1920) and compressDrawing (2560), and not at all by stripImageMetadata", async () => {
  const document = makeFakeDocument();
  const f = loadImageFunctions({ document, createImageBitmap: decodes(4000, 3000) });
  await f.compressImage(new File(["x"], "a.jpg", { type: "image/jpeg" }));
  await f.compressDrawing(new File(["x"], "b.png", { type: "image/png" }));
  await f.stripImageMetadata(new File(["x"], "c.jpg", { type: "image/jpeg" }));
  const [a, b, c] = document.created;
  assert.deepEqual([a.width, a.height], [1920, 1440]);
  assert.deepEqual([b.width, b.height], [2560, 1920]);
  assert.deepEqual([c.width, c.height], [4000, 3000]);
});

test("a second stripImageMetadata() on an already-stripped file doesn't re-encode it (createDocument → uploadControlledDocument)", async () => {
  const document = makeFakeDocument();
  const f = loadImageFunctions({ document });
  const once = await f.stripImageMetadata(new File(["x"], "a.jpg", { type: "image/jpeg" }));
  const twice = await f.stripImageMetadata(once);
  assert.strictEqual(twice, once);
  assert.equal(document.created.length, 1);
});

test("the real showError()/friendlyDbErrorMessage() show the refusal message verbatim (no translation, no session-expiry redirect)", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url), "utf8");
  const grab = (re) => src.match(re)[0].replace(/^export /, "");
  const code = [
    grab(/const SESSION_LOST_ERROR_RE = [^\n]*\n/),
    grab(/export function showError\([\s\S]*?\n\}\n/),
    grab(/export function friendlyDbErrorMessage\([\s\S]*?\n\}\n/),
  ].join("\n");
  const showError = new Function("supabase", "window", "console", `${code}\nreturn showError;`)({}, {}, { error() {} });
  const f = loadImageFunctions({ createImageBitmap: cannotDecode });
  const err = await f.compressImage(heic()).catch((e) => e);
  const el = { textContent: "", style: {} };
  showError(el, err);
  assert.equal(el.textContent, MESSAGE);
  assert.equal(el.style.display, "block");
});
