// The real-browser proof. Every other image test in this repo runs under
// jsdom, which has no canvas pixel pipeline, so nothing there can prove
// the byte-level claims that matter: that the createImageBitmap ->
// canvas -> toBlob round-trip really removes EXIF/GPS, that an image the
// browser can't open is refused instead of uploaded as-is, and that an
// EXIF orientation tag isn't applied twice. This file drives a real
// Chrome (via playwright-core, which downloads nothing) against the REAL
// tracker/js/app.js, loaded as an ES module from a throwaway local http
// server — not extracted or reimplemented.
//
// Finding Chrome, in order: CHROME_PATH / PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
// Playwright's own default browser if it's installed, then the usual
// system locations (GitHub's ubuntu-latest image ships google-chrome).
// If none is found the tests SKIP locally but FAIL when CI is set — a
// silent skip on CI is how the previous version of this file proved
// nothing for weeks.
//
// Fixtures (tests/fixtures/):
//   gps-exif-sample.jpg      real JPEG with GPS EXIF (see make-gps-exif-fixture.mjs)
//   plain-sample.jpg         the same image with no EXIF (negative control)
//   orientation6-gps.jpg     400x200 JPEG, left half red / right half blue, EXIF
//                            orientation 6 (rotate 90° clockwise) plus GPS —
//                            displayed upright it is 200x400, red on top
//   undecodable.heic         a few bytes with a HEIC `ftyp` header that no browser can decode
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const REPO_ROOT = new URL("../../", import.meta.url).pathname;
const FIXTURES = path.join(REPO_ROOT, "tests/fixtures");
const fx = (name) => fs.readFileSync(path.join(FIXTURES, name));

const MESSAGE = "Couldn't remove location data from this photo — save it as JPEG and try again.";
const hasExif = (buf) => buf.includes(Buffer.from([0xff, 0xe1])) || buf.includes(Buffer.from("Exif\0\0", "latin1"));

function findChrome() {
  const candidates = [process.env.CHROME_PATH, process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH];
  try { candidates.push(require("playwright-core").chromium.executablePath()); } catch { /* not installed */ }
  candidates.push(
    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  );
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

const CHROME = findChrome();
let playwrightCore = null;
try { playwrightCore = require("playwright-core"); } catch { /* reported by the tests */ }

let server, browser, page;

const MIME = { ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html", ".json": "application/json", ".css": "text/css" };

before(async () => {
  if (!CHROME || !playwrightCore) return;
  server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/__blank.html") { res.setHeader("content-type", "text/html"); return res.end("<!doctype html><title>blank</title>"); }
    const file = path.normalize(path.join(REPO_ROOT, decodeURIComponent(url.pathname)));
    if (!file.startsWith(REPO_ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.statusCode = 404; return res.end(); }
    res.setHeader("content-type", MIME[path.extname(file)] || "application/octet-stream");
    res.end(fs.readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  browser = await playwrightCore.chromium.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`http://127.0.0.1:${server.address().port}/__blank.html`);
  // The REAL app.js, as a module, exactly as the pages load it.
  await page.evaluate(async () => { window.app = await import("/tracker/js/app.js"); });
});

after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
});

// Skip locally, FAIL on CI, when there's no browser to run in.
function needBrowser(t) {
  if (page) return true;
  const why = !playwrightCore ? "playwright-core is not installed (npm ci)" : "no Chrome/Chromium found (set CHROME_PATH)";
  if (process.env.CI) assert.fail(`The real-browser image test cannot run on CI: ${why}. It must not be skipped on CI.`);
  t.skip(why);
  return false;
}

// Runs app.<fn>(new File(bytes, name, {type})) in the real page. Returns
// the produced file's bytes/type/name/decoded size, or the thrown error.
async function run(fn, bytes, name, type) {
  return page.evaluate(async ({ fn, b64, name, type }) => {
    const input = new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name, { type });
    try {
      const out = await window.app[fn](input);
      const buf = new Uint8Array(await out.arrayBuffer());
      let dims = null;
      let px = null;
      if (out.type.startsWith("image/")) {
        const bm = await createImageBitmap(out).catch(() => null);
        if (bm) {
          dims = [bm.width, bm.height];
          const c = document.createElement("canvas");
          c.width = bm.width; c.height = bm.height;
          const ctx = c.getContext("2d");
          ctx.drawImage(bm, 0, 0);
          const at = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data);
          px = { top: at(Math.floor(bm.width / 2), 10), bottom: at(Math.floor(bm.width / 2), bm.height - 10) };
        }
      }
      let binary = "";
      for (let i = 0; i < buf.length; i += 0x8000) binary += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      return { ok: true, same: out === input, name: out.name, type: out.type, size: out.size, b64: btoa(binary), dims, px };
    } catch (e) {
      return { ok: false, errName: e.name, errMessage: e.message };
    }
  }, { fn, b64: Buffer.from(bytes).toString("base64"), name, type });
}
const outBytes = (r) => Buffer.from(r.b64, "base64");
const isRed = ([r, g, b]) => r > 200 && g < 60 && b < 60;
const isBlue = ([r, g, b]) => b > 200 && r < 60 && g < 60;

test("fixture sanity: the GPS fixtures really carry EXIF (and GPS), the plain one really doesn't", () => {
  for (const name of ["gps-exif-sample.jpg", "orientation6-gps.jpg"]) {
    const buf = fx(name);
    assert.ok(hasExif(buf), `${name} must contain an EXIF block to begin with`);
    // 0x8825 = the GPSInfo pointer tag (either byte order)
    assert.ok(buf.includes(Buffer.from([0x25, 0x88])) || buf.includes(Buffer.from([0x88, 0x25])), `${name} must carry a GPS IFD pointer`);
  }
  assert.ok(!hasExif(fx("plain-sample.jpg")), "negative control: the plain fixture has no EXIF");
});

test("real browser: a JPEG with GPS EXIF comes out of stripImageMetadata, compressImage and compressDrawing with no EXIF bytes", async (t) => {
  if (!needBrowser(t)) return;
  for (const fn of ["stripImageMetadata", "compressImage", "compressDrawing"]) {
    const r = await run(fn, fx("gps-exif-sample.jpg"), "gps-exif-sample.jpg", "image/jpeg");
    assert.ok(r.ok, `${fn} must succeed on a normal JPEG (${r.errMessage})`);
    assert.ok(r.size > 0);
    assert.ok(!hasExif(outBytes(r)), `${fn}: output must contain no EXIF/GPS`);
    assert.ok(r.dims, `${fn}: output must still be a decodable image`);
  }
  const clean = await run("stripImageMetadata", fx("plain-sample.jpg"), "plain-sample.jpg", "image/jpeg");
  assert.ok(clean.ok && !hasExif(outBytes(clean)), "an already-clean image still works");
});

test("real browser: a JPEG with GPS and NO file type (empty file.type) is detected from its bytes and stripped, not uploaded raw", async (t) => {
  if (!needBrowser(t)) return;
  for (const name of ["IMG_0001", "IMG_0001.jpg", "IMG_0001.dat"]) {
    const r = await run("stripImageMetadata", fx("gps-exif-sample.jpg"), name, "");
    assert.ok(r.ok, `${name}: ${r.errMessage}`);
    assert.equal(r.same, false, "the original must not be returned");
    assert.ok(!hasExif(outBytes(r)), `${name}: no EXIF in the output`);
    assert.equal(r.type, "image/jpeg");
    assert.match(r.name, /\.jpg$/);
  }
  const viaCompress = await run("compressImage", fx("gps-exif-sample.jpg"), "IMG_0001", "");
  assert.ok(viaCompress.ok && !hasExif(outBytes(viaCompress)));
});

test("real browser: an image the browser can't open is REFUSED with the exact message (HEIC-typed, empty-typed .heic, HEIC bytes with no extension) by every function", async (t) => {
  if (!needBrowser(t)) return;
  const heic = fx("undecodable.heic");
  for (const [name, type] of [["IMG_0001.HEIC", "image/heic"], ["IMG_0001.heic", ""], ["IMG_0001", ""], ["IMG_0001.jpg", "image/jpeg"]]) {
    for (const fn of ["stripImageMetadata", "compressImage", "compressDrawing"]) {
      const r = await run(fn, heic, name, type);
      assert.equal(r.ok, false, `${fn}(${name}, "${type}") must refuse, not return the original`);
      assert.equal(r.errName, "ImageStripError");
      assert.equal(r.errMessage, MESSAGE);
    }
  }
});

test("real browser: files that are not images are untouched, whatever their type — including with no type at all", async (t) => {
  if (!needBrowser(t)) return;
  const pdf = Buffer.from("%PDF-1.7\n1 0 obj<<>>endobj\n");
  for (const [name, type] of [["spec.pdf", "application/pdf"], ["spec.pdf", ""], ["plan.svg", "image/svg+xml"], ["plan.svg", ""], ["README", ""]]) {
    const r = await run("stripImageMetadata", name === "plan.svg" ? Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>") : pdf, name, type);
    assert.ok(r.ok, `${name}: ${r.errMessage}`);
    assert.equal(r.same, true, `${name} (${type || "no type"}) must come back as the exact same File`);
  }
});

test("real browser: orientation 6 is applied once — the output is upright (200x400, red on top) with no orientation tag, from every function and with an empty type", async (t) => {
  if (!needBrowser(t)) return;
  for (const [fn, type] of [["stripImageMetadata", "image/jpeg"], ["compressImage", "image/jpeg"], ["stripImageMetadata", ""], ["compressDrawing", "image/jpeg"]]) {
    const r = await run(fn, fx("orientation6-gps.jpg"), "orientation6-gps.jpg", type);
    assert.ok(r.ok, `${fn}: ${r.errMessage}`);
    assert.ok(!hasExif(outBytes(r)), `${fn}: no EXIF (so no orientation tag left to be applied a second time)`);
    assert.deepEqual(r.dims, [200, 400], `${fn}: rotated once. 400x200 here would mean it was not rotated, 200x400 with blue on top would mean it was rotated twice`);
    assert.ok(isRed(r.px.top), `${fn}: red must be on top, got ${r.px.top}`);
    assert.ok(isBlue(r.px.bottom), `${fn}: blue must be at the bottom, got ${r.px.bottom}`);
  }
});

test("real browser: the stored type and name match the format that was actually written (GIF becomes PNG; a drawing is WebP or PNG, never mislabelled)", async (t) => {
  if (!needBrowser(t)) return;
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  const g = await run("stripImageMetadata", gif, "anim.gif", "image/gif");
  assert.ok(g.ok, g.errMessage);
  assert.equal(g.type, "image/png");
  assert.equal(g.name, "anim.png");
  assert.deepEqual([...outBytes(g).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], "the bytes really are a PNG");

  const d = await run("compressDrawing", fx("plain-sample.jpg"), "plan.jpg", "image/jpeg");
  assert.ok(d.ok, d.errMessage);
  const bytes = outBytes(d);
  const isWebp = bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP";
  const isPng = bytes[0] === 0x89 && bytes.subarray(1, 4).toString("latin1") === "PNG";
  assert.ok(isWebp || isPng);
  assert.equal(d.type, isWebp ? "image/webp" : "image/png");
  assert.match(d.name, isWebp ? /\.webp$/ : /\.png$/);

  const j = await run("compressImage", fx("orientation6-gps.jpg"), "IMG_0003.HEIC", "image/heic");
  assert.ok(j.ok, j.errMessage);
  assert.equal(j.type, "image/jpeg", "a decodable 'HEIC' is written as JPEG and labelled as one");
  assert.equal(j.name, "IMG_0003.jpg");
});
