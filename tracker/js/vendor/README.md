# Vendored third-party runtime libraries

Every file under this directory is a pinned, exact-version build of a
third-party library, served from the same origin as the rest of this
app (never a CDN) — see `_headers`' CSP comments for why. None of
these are rebuilt at deploy time; the committed file IS the artifact
that ships. To bump a version, rebuild with the same command below,
replace the file, and re-run the full test suite plus a real-browser
smoke test (`npm test` alone can't exercise a real PDF/XLSX binary
output or a real dynamic ESM import of a large bundle — see
`tests/README.md`).

## pdfjs/

`pdf.min.mjs`, `pdf.worker.min.mjs` — pdfjs-dist 4.10.38 (Apache-2.0).
Pinned deliberately below the newest release — see the comment above
`loadPdfJs()` in `tracker/js/app.js` for why. Pre-built by the
pdfjs-dist package itself; vendored as published, no rebuild step.

## supabase-js/

`supabase-js.min.mjs` — `@supabase/supabase-js@2.116.0` (MIT), bundled
from the real npm package (it ships only Node-style relative-import
ESM, not a single browser-ready file) with:

```
npm install @supabase/supabase-js@2.116.0 esbuild --no-save   # in a scratch dir, never inside this repo
npx esbuild node_modules/@supabase/supabase-js/dist/index.mjs \
  --bundle --format=esm --minify --platform=browser \
  --outfile=supabase-js.min.mjs
```

Used by every page via `tracker/js/supabase-client.js`.

## jspdf/

`jspdf.min.mjs` — `jspdf@2.5.2` (MIT). jsPDF's own ESM build
(`dist/jspdf.es.js`) has two bare `import` specifiers (`fflate`,
`@babel/runtime/helpers/typeof`) that only resolve via a bundler —
esbuild pulls both in from node_modules automatically:

```
npm install jspdf@2.5.2 esbuild --no-save
npx esbuild node_modules/jspdf/dist/jspdf.es.js \
  --bundle --format=esm --minify --platform=browser \
  --outfile=jspdf.min.mjs
```

Exports `jsPDF` (named). Used for every generated PDF (plot handover
pack, programme change log, toolbox talk, commercial event,
inspection, plot handover share link).

## jszip/

`jszip.min.mjs` — `jszip@3.10.1` (MIT or GPL-3.0-or-later; MIT
chosen). JSZip's own browser UMD build (`dist/jszip.js`) has no ES
`export` at all — esbuild detects the UMD factory pattern and
synthesizes a real `export default` for us:

```
npm install jszip@3.10.1 esbuild --no-save
npx esbuild node_modules/jszip/dist/jszip.js \
  --bundle --format=esm --minify --platform=browser \
  --outfile=jszip.min.mjs
```

Do NOT bundle jszip's own `lib/index.js` (the CommonJS source) — it
has a conditional `require("stream")` for optional Node streaming
support that esbuild can't resolve for a browser target; `dist/jszip.js`
is JSZip's own already-browser-safe build and avoids this entirely.

Used by the "Bulk Export (Documents → Microsoft 365 / SharePoint)"
feature to build the downloaded ZIP.

## xlsx/

`xlsx.mjs` — `@e965/xlsx@0.20.3` (Apache-2.0), vendored byte-for-byte,
unmodified, straight from the npm tarball:

```
npm pack @e965/xlsx@0.20.3
tar xzf e965-xlsx-0.20.3.tgz
cp package/xlsx.mjs tracker/js/vendor/xlsx/xlsx.mjs
```

**Why `@e965/xlsx` and not the `xlsx` package on npm:** the real
SheetJS project stopped publishing to npm after 0.18.5 — which has
known prototype-pollution and ReDoS CVEs — and now only publishes
patched releases via their own CDN (unreachable from some build
environments, including this one). `@e965/xlsx@0.20.3` is an unmodified republish of SheetJS 0.20.3
(confirmed: the vendored file is byte-identical to the official
`xlsx-0.20.3` tarball on cdn.sheetjs.com, and the file's own header
comment reads `/*! xlsx.js (C) 2013-present SheetJS -- http://sheetjs.com */`). Same `XLSX.read`/`XLSX.utils.*`/`XLSX.writeFile` API as the
old `xlsx@0.18.5`, so no call-site code changed, only the import path.
Not re-bundled or minified deliberately, so it stays byte-diffable
against upstream.

Used to read an uploaded programme-import workbook (`tracker/js/app.js`)
and to write the "Export Trackers" and "download template" workbooks
(`tracker/plot-handovers.html`, `tracker/programme-import.html`).

## LICENSES/

Licence texts copied verbatim from the npm packages the vendored files
were built from (exact versions above), plus the bundled dependencies
that esbuild pulled into each bundle:

- `supabase-js-MIT.txt` — @supabase/supabase-js and its @supabase/* sub-packages (auth-js, functions-js, postgrest-js, realtime-js, storage-js; identical MIT text)
- `phoenix-MIT.md`, `tslib-0BSD.txt`, `iceberg-js-MIT.txt` — bundled into supabase-js
- `xlsx-Apache-2.0.txt` — @e965/xlsx 0.20.3 (SheetJS)
- `jspdf-MIT.txt` — jspdf 2.5.2
- `html2canvas-MIT.txt`, `canvg-MIT.txt`, `dompurify-Apache-2.0-or-MPL-2.0.txt`, `fflate-MIT.txt`, `core-js-MIT.txt`, `babel-runtime-MIT.txt`, `rgbcolor-MIT.md`, `stackblur-canvas-MIT.txt`, `svg-pathdata-MIT.txt`, `performance-now-MIT.txt`, `raf-MIT.txt` — bundled into jspdf
- `jszip-MIT-or-GPL-3.0.md` — jszip 3.10.1 (used under MIT)
- `pako-MIT.txt`, `lie-MIT.md` — bundled inside jszip's own browser build

The Barlow / Barlow Condensed fonts' licence is `tracker/css/fonts/OFL.txt`.
