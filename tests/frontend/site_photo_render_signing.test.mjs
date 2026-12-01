// Batch A item 7 — stored site-photos keys are signed BEFORE any element
// gets a src/href, so a raw key (e.g. "<project>/reports/<uuid>.jpg") is
// never resolved relative to the page (/tracker/<project>/reports/... ->
// 404, Red Dragon weekly report f244c517, 23-27 Nov). Runs the REAL
// fillSitePhotoImages()/sitePhotoPath() from app.js (via the harness
// loader) with a fake signer standing in for Storage's createSignedUrls.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";
import { loadFillSitePhotoImages } from "../lib/jsdom-harness.mjs";

const KEY = (n) => `5fca74f2-976a-47f1-9cd3-f68e655d5e41/reports/78b4346f-11c5-45ce-81af-40000000000${n}.jpg`;

function dom(html) {
  return new JSDOM(`<div id="root">${html}</div>`, { url: "https://thesiteoffice.uk/tracker/weekly-report-view.html" }).window.document;
}

test("fillSitePhotoImages: a raw report-photo key gets a signed src, never the key itself", async () => {
  const doc = dom(`<img data-site-photo-src="${KEY(1)}" alt="">`);
  const signedCalls = [];
  await loadFillSitePhotoImages(async (refs) => { signedCalls.push(refs); return new Map(refs.map((r) => [r, `https://signed.example/${r}?token=t`])); })(doc.getElementById("root"));
  const img = doc.querySelector("img");
  assert.equal(img.getAttribute("src"), `https://signed.example/${KEY(1)}?token=t`);
  assert.equal(img.getAttribute("data-site-photo-ref"), KEY(1));
  assert.equal(img.hasAttribute("data-site-photo-src"), false);
  assert.deepEqual(signedCalls, [[KEY(1)]], "signed in one batch");
});

test("fillSitePhotoImages: several photos are signed in ONE batch call", async () => {
  const doc = dom([1, 2, 3].map((n) => `<img data-site-photo-src="${KEY(n)}">`).join(""));
  let calls = 0;
  await loadFillSitePhotoImages(async (refs) => { calls++; return new Map(refs.map((r) => [r, `https://signed.example/${r}`])); })(doc.getElementById("root"));
  assert.equal(calls, 1);
  assert.equal(doc.querySelectorAll("img[src^='https://signed.example/']").length, 3);
});

test("fillSitePhotoImages: a key that can't be signed shows 'Image unavailable', never the raw key in src", async () => {
  const doc = dom(`<img data-site-photo-src="${KEY(1)}"><img data-site-photo-src="${KEY(2)}">`);
  await loadFillSitePhotoImages(async () => new Map())(doc.getElementById("root"));
  assert.equal(doc.querySelectorAll("img").length, 0);
  const boxes = [...doc.querySelectorAll(".image-unavailable")];
  assert.equal(boxes.length, 2);
  assert.ok(boxes.every((b) => b.textContent === "Image unavailable"));
  assert.ok(!doc.getElementById("root").innerHTML.includes("5fca74f2"), "the raw key must not be left anywhere in the markup");
});

test("fillSitePhotoImages: signing throwing (network) is treated as unavailable, not an uncaught error", async () => {
  const doc = dom(`<img data-site-photo-src="${KEY(1)}">`);
  await loadFillSitePhotoImages(async () => { throw new Error("offline"); })(doc.getElementById("root"));
  assert.equal(doc.querySelector(".image-unavailable").textContent, "Image unavailable");
});

test("fillSitePhotoImages: a legacy public site-photos URL is signed; an ordinary https/data: image URL is used as it is; junk is unavailable", async () => {
  const legacy = `https://abc.supabase.co/storage/v1/object/public/site-photos/${KEY(1)}`;
  const doc = dom(`<img id="a" data-site-photo-src="${legacy}"><img id="b" data-site-photo-src="https://example.com/p.jpg"><img id="c" data-site-photo-src="data:image/png;base64,AAAA"><img id="d" data-site-photo-src="not-a-key.jpg">`);
  const asked = [];
  await loadFillSitePhotoImages(async (refs) => { asked.push(...refs); return new Map(refs.map((r) => [r, "https://signed.example/x"])); })(doc.getElementById("root"));
  assert.equal(doc.getElementById("a").getAttribute("src"), "https://signed.example/x");
  assert.equal(doc.getElementById("b").getAttribute("src"), "https://example.com/p.jpg");
  assert.equal(doc.getElementById("c").getAttribute("src"), "data:image/png;base64,AAAA");
  assert.equal(doc.getElementById("d"), null, "a relative non-key reference is never put in src");
  assert.deepEqual(asked, [legacy], "only site-photos references are sent for signing");
});

test("fillSitePhotoImages: links get a signed href; an unsignable link loses its href instead of pointing at the raw key", async () => {
  const doc = dom(`<a id="ok" data-site-photo-href="${KEY(1)}">📷</a><a id="bad" data-site-photo-href="${KEY(2)}">📷</a>`);
  await loadFillSitePhotoImages(async (refs) => new Map([[KEY(1), "https://signed.example/1"]]))(doc.getElementById("root"));
  assert.equal(doc.getElementById("ok").getAttribute("href"), "https://signed.example/1");
  assert.equal(doc.getElementById("bad").hasAttribute("href"), false);
  assert.equal(doc.getElementById("bad").getAttribute("title"), "Image unavailable");
});

// Regression guard: no tracker page interpolates a stored photo field
// straight into an <img src> or <a href> any more. Each of these was
// found by this audit and moved onto data-site-photo-src/-href.
test("no tracker page puts a stored photo reference straight into <img src> or a photo link's href", () => {
  const dir = new URL("../../tracker/", import.meta.url).pathname;
  const pages = fs.readdirSync(dir).filter((f) => f.endsWith(".html"));
  const offenders = [];
  const patterns = [
    /<img[^>]*\ssrc="\$\{\s*(?:p|s|item|link|photo)\.(?:url|photo_url)\s*\}"/,
    /<img[^>]*\ssrc="\$\{\s*photoUrl\s*\}"/,
    /<a[^>]*\shref="\$\{\s*(?:p|item)\.photo_url\s*\}"/,
    /sourcePhotoImg"\)\.src\s*=/,
  ];
  for (const f of pages) {
    const src = fs.readFileSync(path.join(dir, f), "utf8");
    src.split("\n").forEach((line, i) => { if (patterns.some((re) => re.test(line))) offenders.push(`${f}:${i + 1}: ${line.trim()}`); });
  }
  assert.deepEqual(offenders, []);
});
