// 1 Dec 2026: every snag list page stuck on "Loading…" after #110/#111.
// The code on live was correct. _headers asks for `Cache-Control:
// no-cache` on /tracker/js/* and /tracker/css/*, and Cloudflare Pages
// sends that, but the thesiteoffice.uk zone's 4-hour Browser Cache TTL
// rewrites it to `max-age=14400`. Browsers kept the morning's app.js,
// which has no fillSitePhotoImages or drawingCoversPlot, and ran it
// against the afternoon's snag-list-edit.html, which imports both. A
// module whose import names a missing export never runs at all.
//
// The fix is to stamp every reference to the shared JS/CSS with a hash
// of their content (scripts/stamp-asset-version.mjs). A changed app.js
// then always gets a URL no cache has seen. These tests fail when a
// change to any of those files hasn't been restamped (`npm run stamp`),
// which would have failed #110 and #111 in CI.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT, ASSETS, REF_RE, referencingFiles, computeVersion, stamp } from "../../scripts/stamp-asset-version.mjs";

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const VERSION = computeVersion();

test("asset version: every reference to the shared JS/CSS carries the current content-hash stamp (run `npm run stamp` if this fails)", () => {
  const wrong = [];
  let refs = 0;
  for (const rel of referencingFiles()) {
    for (const m of read(rel).matchAll(REF_RE)) {
      refs++;
      if (m[3] !== VERSION) wrong.push(`${rel}: ${m[0]} (want ?v=${VERSION})`);
    }
  }
  assert.ok(refs > 200, `expected every page to reference the shared assets, found only ${refs}`);
  assert.deepEqual(wrong, [], "stale or missing ?v= stamp. Run `npm run stamp` and commit the result");
});

test("asset version: every tracker page loads app.css, theme-init.js and its modules through a stamped URL, never a bare one", () => {
  const bare = /(["'])(?:\.\/js\/|js\/|css\/|\/tracker\/css\/)(?:app|supabase-client|config|theme-init|export-planner)\.(?:js|css)\1/;
  for (const rel of referencingFiles()) assert.doesNotMatch(read(rel), bare, rel);
});

test("asset version: the hash ignores its own stamps (stamping is idempotent) and changes when an asset's content changes", () => {
  const app = read("tracker/js/app.js");
  assert.equal(stamp(app, VERSION), app, "app.js is already stamped with the current version");
  assert.equal(stamp(stamp(app, "abc"), VERSION), app, "restamping only swaps the version");
  // Same hash recipe as computeVersion(), over app.js with one byte changed.
  const original = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => (String(p).endsWith(path.join("tracker", "js", "app.js")) ? app + "\n// changed" : original(p, ...rest));
  try { assert.notEqual(computeVersion(), VERSION, "a change to app.js must produce a new version"); }
  finally { fs.readFileSync = original; }
});

test("asset version: a page and app.js resolve supabase-client.js to the SAME URL, so there's only ever one Supabase client", () => {
  const base = "https://thesiteoffice.uk/tracker/";
  const fromApp = [...read("tracker/js/app.js").matchAll(/from\s+"([^"]*supabase-client\.js[^"]*)"/g)].map((m) => new URL(m[1], base + "js/app.js").href);
  assert.equal(fromApp.length, 1);
  for (const f of fs.readdirSync(path.join(ROOT, "tracker")).filter((f) => f.endsWith(".html"))) {
    for (const m of read(`tracker/${f}`).matchAll(/from\s+"([^"]*supabase-client\.js[^"]*)"/g)) {
      assert.equal(new URL(m[1], base + f).href, fromApp[0], `${f} imports a different supabase-client URL from app.js's own`);
    }
  }
});

// The failure Aled saw is a module that fails to link because it
// imports a name its target doesn't export. Check the same thing
// statically on every page: each named import from app.js,
// supabase-client.js or config.js must exist as an export there.
function exportsOf(src) {
  const names = new Set();
  for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z0-9_$]+)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s*\{([^}]*)\}/g)) for (const s of m[1].split(",")) { const n = s.trim().split(/\s+as\s+/).pop(); if (n) names.add(n); }
  return names;
}

test("every tracker page's named imports exist as exports of the module they import from (otherwise the whole page script never runs)", () => {
  const exportsByFile = Object.fromEntries(ASSETS.filter((a) => a.endsWith(".js")).map((a) => [path.basename(a), exportsOf(read(`tracker/${a}`))]));
  const missing = [];
  for (const f of fs.readdirSync(path.join(ROOT, "tracker")).filter((f) => f.endsWith(".html"))) {
    for (const m of read(`tracker/${f}`).matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\/js\/([a-z-]+\.js)(?:\?v=[0-9a-z]*)?"/g)) {
      const exp = exportsByFile[m[2]];
      assert.ok(exp, `${f} imports unknown module ${m[2]}`);
      for (const s of m[1].split(",")) {
        const name = s.trim().split(/\s+as\s+/)[0];
        if (name && !exp.has(name)) missing.push(`${f}: ${name} from ${m[2]}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

// Export PR 2 (#132): export-planner.js imports app.js. If that import
// is unstamped while every page loads app.js?v=<hash>, the browser
// treats them as two different modules: a second copy of app.js, which
// can be served stale for up to 4 hours. Same cause as 1 Dec 2026.
test("asset version: export-planner.js is a stamped asset, so references to it get ?v=", () => {
  assert.ok(ASSETS.includes("js/export-planner.js"), "js/export-planner.js is missing from ASSETS in scripts/stamp-asset-version.mjs");
  assert.ok(referencingFiles().includes("tracker/js/export-planner.js"), "export-planner.js's own imports are not checked by the stamp script");
  assert.equal(stamp(`import("./js/export-planner.js")`, VERSION), `import("./js/export-planner.js?v=${VERSION}")`, "references to export-planner.js are not stamped");
});

test("asset version: export-planner.js imports app.js through the same stamped URL the pages load, so there is only ever one app.js", () => {
  const plannerImports = [...read("tracker/js/export-planner.js").matchAll(/from\s+"([^"]*\/app\.js[^"]*)"/g)].map((m) => m[1]);
  assert.equal(plannerImports.length, 1, "expected exactly one static import of app.js in export-planner.js");
  assert.equal(plannerImports[0], `./app.js?v=${VERSION}`, `export-planner.js imports ${plannerImports[0]}, want ./app.js?v=${VERSION}. Run \`npm run stamp\``);
  const base = "https://thesiteoffice.uk/tracker/";
  const plannerUrl = new URL(plannerImports[0], base + "js/export-planner.js").href;
  let pageRefs = 0;
  for (const f of fs.readdirSync(path.join(ROOT, "tracker")).filter((f) => f.endsWith(".html"))) {
    for (const m of read(`tracker/${f}`).matchAll(/from\s+"([^"]*\/js\/app\.js[^"]*)"/g)) {
      pageRefs++;
      assert.equal(new URL(m[1], base + f).href, plannerUrl, `${f} loads a different app.js URL from export-planner.js's import`);
    }
  }
  assert.ok(pageRefs > 0, "no page imports app.js?");
});
