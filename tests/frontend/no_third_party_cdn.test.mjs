// Compliance: this app must load zero third-party runtime code or
// fonts from a CDN — every library (Supabase client, jsPDF, JSZip, the
// XLSX reader/writer) is vendored same-origin under
// tracker/js/vendor/, and Barlow/Barlow Condensed are self-hosted
// under tracker/css/fonts/ (see tracker/js/vendor/README.md and the
// @font-face block at the top of tracker/css/app.css). This test
// fails if a future change reintroduces a CDN reference in any page
// or in app.js/supabase-client.js itself — the same file set
// referencingFiles() already uses for the asset-version stamp check.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT, referencingFiles } from "../../scripts/stamp-asset-version.mjs";

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const FORBIDDEN = [
  { label: "esm.sh", re: /esm\.sh/i },
  { label: "unpkg.com", re: /unpkg\.com/i },
  { label: "cdn.jsdelivr.net", re: /cdn\.jsdelivr\.net/i },
  { label: "fonts.googleapis.com", re: /fonts\.googleapis\.com/i },
  { label: "fonts.gstatic.com", re: /fonts\.gstatic\.com/i },
];

test("no page or shared script references esm.sh, unpkg, jsdelivr or Google Fonts", () => {
  const offenders = [];
  for (const rel of referencingFiles()) {
    const content = read(rel);
    for (const { label, re } of FORBIDDEN) {
      if (re.test(content)) offenders.push(`${rel}: matches "${label}"`);
    }
  }
  assert.deepEqual(offenders, [], `found third-party CDN references:\n${offenders.join("\n")}`);
});
