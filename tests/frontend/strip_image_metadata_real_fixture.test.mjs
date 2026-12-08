// Compliance fix — the real-fixture proof. Every other test in this
// repo runs under jsdom, which has no real HTMLCanvasElement pixel
// pipeline at all (getContext("2d") returns null without the native
// `canvas` npm package, which is deliberately not installed here) —
// so nothing under jsdom can prove the actual byte-level claim this
// PR makes: that stripImageMetadata()/resizeAndEncode()'s
// createImageBitmap -> canvas -> toBlob round-trip genuinely removes
// EXIF/GPS metadata, not just that the function was called. Only a
// real browser can decode a real JPEG and redraw it through a real
// Canvas 2D context. This file is therefore the one place in the
// whole suite that needs a real browser (Playwright + the Chromium
// this environment already ships, not a new dependency) — it will be
// the slowest test in the suite (spinning up a real browser process),
// which is expected and fine.
//
// Runs the REAL stripImageMetadata()/resizeAndEncode() source,
// extracted verbatim from tracker/js/app.js (never reimplemented),
// inside that real Chromium page against tests/fixtures/gps-exif-sample.jpg
// — a genuine, piexif-round-trip-verified JPEG with real GPS EXIF —
// and asserts the output has zero EXIF marker bytes.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");
function extractFn(pattern, name) {
  const m = APP_JS.match(pattern);
  assert.ok(m, `${name} not found in app.js`);
  return m[0].replace(/^export /, "");
}
const RESIZE_AND_ENCODE = extractFn(/async function resizeAndEncode\([\s\S]*?\n\}\n/, "resizeAndEncode");
const STRIP_IMAGE_METADATA = extractFn(/export async function stripImageMetadata\([\s\S]*?\n\}\n/, "stripImageMetadata");

const FIXTURES_DIR = new URL("../fixtures/", import.meta.url).pathname;
const GPS_FIXTURE = path.join(FIXTURES_DIR, "gps-exif-sample.jpg");
const PLAIN_FIXTURE = path.join(FIXTURES_DIR, "plain-sample.jpg");

const EXIF_MARKER = Buffer.from([0xff, 0xe1]);

function hasExifMarker(buf) {
  return buf.includes(EXIF_MARKER);
}

// Sanity-check the fixtures themselves before trusting the real test.
test("fixture sanity: gps-exif-sample.jpg genuinely has an EXIF marker, plain-sample.jpg genuinely doesn't", () => {
  assert.ok(hasExifMarker(fs.readFileSync(GPS_FIXTURE)), "the GPS fixture must contain a real EXIF marker to begin with");
  assert.ok(!hasExifMarker(fs.readFileSync(PLAIN_FIXTURE)), "the plain fixture must have no EXIF marker at all (negative control)");
});

test("stripImageMetadata(): a real JPEG with genuine GPS EXIF comes out with zero EXIF bytes, via a real browser's Canvas round-trip", async (t) => {
  let chromium;
  try {
    ({ chromium } = require("/opt/node-tools/node_modules/playwright"));
  } catch {
    t.skip("Playwright not available in this environment");
    return;
  }

  const browser = await chromium.launch({ executablePath: "/opt/pw-browsers/chromium", headless: true, args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage();
    const gpsB64 = fs.readFileSync(GPS_FIXTURE).toString("base64");
    const plainB64 = fs.readFileSync(PLAIN_FIXTURE).toString("base64");

    const run = async (b64, filename) => {
      const outBytes = await page.evaluate(
        async ({ b64, filename, resizeAndEncodeSrc, stripImageMetadataSrc }) => {
          // Reconstruct the REAL extracted functions in the page's own
          // global scope — not a reimplementation, the literal source
          // pulled from tracker/js/app.js.
          // eslint-disable-next-line no-eval
          eval(resizeAndEncodeSrc);
          // eslint-disable-next-line no-eval
          eval(stripImageMetadataSrc);
          const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
          const file = new File([bytes], filename, { type: "image/jpeg" });
          // eslint-disable-next-line no-undef
          const out = await stripImageMetadata(file);
          const buf = await out.arrayBuffer();
          return Array.from(new Uint8Array(buf));
        },
        { b64, filename, resizeAndEncodeSrc: RESIZE_AND_ENCODE, stripImageMetadataSrc: STRIP_IMAGE_METADATA }
      );
      return Buffer.from(outBytes);
    };

    const gpsOutput = await run(gpsB64, "gps-exif-sample.jpg");
    assert.ok(gpsOutput.length > 0, "stripImageMetadata must produce real output bytes, not an empty/failed result");
    assert.ok(!hasExifMarker(gpsOutput), "the output of a real GPS-EXIF JPEG must have NO EXIF marker bytes at all after stripImageMetadata()");

    const plainOutput = await run(plainB64, "plain-sample.jpg");
    assert.ok(plainOutput.length > 0, "stripImageMetadata must not error on an already-clean image");
    assert.ok(!hasExifMarker(plainOutput));
  } finally {
    await browser.close();
  }
});
