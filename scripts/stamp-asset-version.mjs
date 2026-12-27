#!/usr/bin/env node
// Stamps every reference to the app's shared JS/CSS with ?v=<content
// hash>, so a deploy that changes any of them always changes the URL a
// browser asks for.
//
// Why this exists: _headers asks for `Cache-Control: no-cache` on
// /tracker/js/* and /tracker/css/*, and Cloudflare Pages does send that
// (check https://thesiteoffice.pages.dev/tracker/js/app.js), but the
// thesiteoffice.uk zone's Browser Cache TTL (4 hours) rewrites it to
// `max-age=14400` on the custom domain. A browser then keeps using an
// old app.js for up to 4 hours against a freshly fetched page that
// imports a name only the new app.js exports, and the page's module
// fails to link with no visible error (1 Dec 2026: every snag list
// stuck on "Loading…" after #110/#111 added fillSitePhotoImages and
// drawingCoversPlot). A new URL can't be served from an old cache entry,
// whatever the zone does.
//
// Usage: `npm run stamp` (or `node scripts/stamp-asset-version.mjs`)
// after changing any file in ASSETS. `--check` only reports, and exits 1
// if anything is out of date. tests/frontend/asset_version.test.mjs
// fails until this has been run.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The versioned files, relative to tracker/. vendor/ is excluded: those
// files are pinned third-party builds that never change in place.
export const ASSETS = ["js/app.js", "js/supabase-client.js", "js/config.js", "js/theme-init.js", "js/export-planner.js", "js/project-export.js", "js/photo-annotator.js", "js/offline-queue.js", "css/app.css"];

// A quoted reference to one of ASSETS, with or without an existing
// ?v= stamp: "./js/app.js", "js/theme-init.js", "/tracker/css/app.css",
// and app.js's own "./supabase-client.js", supabase-client.js's
// "./config.js".
const NAMES = "app\\.js|supabase-client\\.js|config\\.js|theme-init\\.js|export-planner\\.js|project-export\\.js|photo-annotator\\.js|offline-queue\\.js|app\\.css";
export const REF_RE = new RegExp(`(["'])((?:\\.\\/|\\/tracker\\/)?(?:js\\/|css\\/)?(?:${NAMES}))(?:\\?v=([0-9a-z]*))?\\1`, "g");

const STAMP_RE = /\?v=[0-9a-z]*/g;

// Files that can reference the assets: every HTML page (root + tracker/)
// and the versioned JS files themselves (their own static imports).
export function referencingFiles() {
  const html = (dir) => fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith(".html")).map((f) => path.join(dir, f));
  return [...html("."), ...html("tracker"), ...ASSETS.filter((a) => a.endsWith(".js")).map((a) => path.join("tracker", a))];
}

// Hash of the assets' content with every ?v= stamp removed, so the
// stamps inside app.js/supabase-client.js don't feed back into the hash.
export function computeVersion() {
  const h = crypto.createHash("sha256");
  for (const a of ASSETS) {
    h.update(a + "\0");
    h.update(fs.readFileSync(path.join(ROOT, "tracker", a), "utf8").replace(REF_RE, (m, q, p) => `${q}${p}${q}`));
    h.update("\0");
  }
  return h.digest("hex").slice(0, 10);
}

export function stamp(src, version) {
  return src.replace(REF_RE, (m, q, p) => `${q}${p}?v=${version}${q}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--check");
  const version = computeVersion();
  const stale = [];
  for (const rel of referencingFiles()) {
    const file = path.join(ROOT, rel);
    const src = fs.readFileSync(file, "utf8");
    const out = stamp(src, version);
    if (out !== src) {
      stale.push(rel);
      if (!check) fs.writeFileSync(file, out);
    }
  }
  if (check) {
    if (stale.length) { console.error(`Asset version out of date (want ?v=${version}) in:\n  ${stale.join("\n  ")}\nRun: npm run stamp`); process.exit(1); }
    console.log(`Asset version ?v=${version} is up to date.`);
  } else {
    console.log(`Stamped ?v=${version} into ${stale.length} file(s).`);
  }
}
