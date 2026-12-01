// Stored file keys (H&S external audit files, handover documents,
// specifications, the monthly report's H&S audit files) are signed
// BEFORE any <a> gets an href — a raw key ("<project>/hs-audits/<uuid>.pdf")
// in href resolves against /tracker/ and 404s, and a legacy public URL
// no longer serves anything. Same pattern as #110's photos: the page
// renders data-site-photo-href, then app.js's REAL fillSitePhotoImages()
// (loaded via the harness, with a fake signer standing in for Storage's
// createSignedUrls) turns it into a signed href, or a visibly
// unavailable link with no href. Real inline page scripts under jsdom.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";
import { extractScript, runPage, wait, loadFillSitePhotoImages } from "../lib/jsdom-harness.mjs";
import { progressHelpers } from "../lib/progress_helpers.mjs";

const PROJECT = "5fca74f2-976a-47f1-9cd3-f68e655d5e41";
const KEY = (folder, n) => `${PROJECT}/${folder}/78b4346f-11c5-45ce-81af-40000000000${n}.pdf`;
const LEGACY = (k) => `https://abc.supabase.co/storage/v1/object/public/site-photos/${k}`;
const signedFor = (ref) => `https://signed.example/${encodeURIComponent(ref)}?token=t`;
const signAll = async (refs) => new Map(refs.map((r) => [r, signedFor(r)]));
const signNone = async () => new Map();
const isRawRef = (href) => typeof href === "string" && (href.startsWith(`${PROJECT}/`) || href.includes("/object/public/site-photos/"));

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");
const extractConst = (name) => {
  const m = APP_JS.match(new RegExp(`export const ${name} = [\\s\\S]*?;\\n`));
  assert.ok(m, `${name} not found in app.js`);
  return new Function(`${m[0].replace(/^export /, "")} return ${name};`)();
};
function escapeHtml(str) { return String(str ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
const common = {
  requireAuth: async () => ({ id: "u1" }), renderHeader: () => {}, escapeHtml,
  showError: (el, e) => { el.textContent = e?.message || String(e); }, clearError: (el) => { el.textContent = ""; },
  formatDate: (d) => d || "", formatDateTime: (d) => d || "", todayISO: () => "2026-12-01", uploadImage: async () => "",
};

// Supabase stub: rows per table; .single()/.maybeSingle() return singles[table].
function supabaseMock(rows = {}, singles = {}) {
  return {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    from(table) {
      const api = {
        select() { return api; }, eq() { return api; }, neq() { return api; }, in() { return api; }, not() { return api; }, is() { return api; },
        order() { return api; }, limit() { return api; },
        single: async () => ({ data: singles[table] ?? null, error: null }),
        maybeSingle: async () => ({ data: singles[table] ?? null, error: null }),
        then(resolve) { return resolve({ data: rows[table] || [], error: null }); },
      };
      return api;
    },
  };
}

// Runs a page with a recorder of every href any <a> ever carries, from
// before the page script starts — not just the final DOM.
async function runRecorded(htmlPath, context) {
  let seen = [];
  const body = extractScript(htmlPath).replace(/^\s*import\s*\{[\s\S]*?\}\s*from\s*"[^"]+";\s*$/m, "");
  const { document, window } = await runPage(htmlPath, `__rec(window);\n${body}`, {
    ...context,
    __rec: (win) => {
      const note = (el) => { if (el.tagName === "A" && el.hasAttribute("href")) seen.push(el.getAttribute("href")); };
      new win.MutationObserver((records) => {
        for (const r of records) {
          if (r.type === "attributes") note(r.target);
          for (const n of r.addedNodes || []) { if (n.nodeType === 1) { note(n); n.querySelectorAll("a").forEach(note); } }
        }
      }).observe(win.document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["href"] });
    },
  });
  await wait(30);
  return { document, window, seen };
}

// ─── the shared helper's file-link behaviour ─────────────────────────

test("fillSitePhotoImages: a file link that can't be signed loses its href and says 'File unavailable' visibly", async () => {
  const doc = new JSDOM(`<div id="root"><a id="f" data-site-photo-href="${KEY("handover", 1)}" data-unavailable-text="File unavailable">📄 cert.pdf</a></div>`).window.document;
  await loadFillSitePhotoImages(signNone)(doc.getElementById("root"));
  const a = doc.getElementById("f");
  assert.equal(a.hasAttribute("href"), false);
  assert.equal(a.getAttribute("title"), "File unavailable");
  assert.ok(a.classList.contains("link-unavailable"));
  assert.match(a.textContent, /cert\.pdf \(File unavailable\)/);
  assert.ok(!doc.getElementById("root").innerHTML.includes(`${PROJECT}/handover`), "the raw key is not left in the markup");
});

test("fillSitePhotoImages: a legacy public-URL file is signed too, and signing throwing is just 'unavailable'", async () => {
  const legacy = LEGACY(KEY("hs-audits", 1));
  const doc = new JSDOM(`<div id="root"><a id="f" data-site-photo-href="${legacy}" data-unavailable-text="File unavailable">x</a></div>`).window.document;
  await loadFillSitePhotoImages(signAll)(doc.getElementById("root"));
  assert.equal(doc.getElementById("f").getAttribute("href"), signedFor(legacy));
  const doc2 = new JSDOM(`<div id="root"><a id="f" data-site-photo-href="${legacy}" data-unavailable-text="File unavailable">x</a></div>`).window.document;
  await loadFillSitePhotoImages(async () => { throw new Error("offline"); })(doc2.getElementById("root"));
  assert.equal(doc2.getElementById("f").hasAttribute("href"), false);
});

// ─── H&S audits list ─────────────────────────────────────────────────

const HS_LIST = new URL("../../tracker/hs-audits.html", import.meta.url).pathname;
function hsListContext(sign, audits) {
  return {
    ...common,
    __url: `https://example.com/tracker/hs-audits.html?project=${PROJECT}`,
    getParam: () => PROJECT, monthStartISO: () => "2026-12-01", HS_CHECKLIST: [],
    hsAuditScore: () => ({ scorePct: null, flaggedCount: 0 }),
    supabase: supabaseMock({ hs_audits: audits }, { projects: { name: "Red Dragon" } }),
    fillSitePhotoImages: loadFillSitePhotoImages(sign),
  };
}
const extAudit = (id, file_url) => ({ id, project_id: PROJECT, audit_type: "external", month: "2026-11-01", conducted_by: "SHE Ltd", conducted_date: "2026-11-20", file_url, file_name: `${id}.pdf` });

test("hs-audits.html: external audit files (raw key and legacy URL) get signed hrefs, never the stored value", async () => {
  const audits = [extAudit("a1", KEY("hs-audits", 1)), extAudit("a2", LEGACY(KEY("hs-audits", 2)))];
  const { document, seen } = await runRecorded(HS_LIST, hsListContext(signAll, audits));
  const hrefs = [...document.querySelectorAll("#auditRows a")].map((a) => a.getAttribute("href"));
  assert.deepEqual(hrefs, [signedFor(KEY("hs-audits", 1)), signedFor(LEGACY(KEY("hs-audits", 2)))]);
  assert.equal(seen.filter(isRawRef).length, 0, `saw: ${seen.join(", ")}`);
});

test("hs-audits.html: an audit file that can't be signed is shown as unavailable, with no href", async () => {
  const { document, seen } = await runRecorded(HS_LIST, hsListContext(signNone, [extAudit("a1", KEY("hs-audits", 1))]));
  const a = document.querySelector("#auditRows a");
  assert.equal(a.hasAttribute("href"), false);
  assert.match(a.textContent, /File unavailable/);
  assert.equal(seen.length, 0);
});

// ─── H&S audit detail (external) ─────────────────────────────────────

const HS_DETAIL = new URL("../../tracker/hs-audit-detail.html", import.meta.url).pathname;
function hsDetailContext(sign, file_url) {
  return {
    ...common,
    __url: "https://example.com/tracker/hs-audit-detail.html?id=a1",
    getParam: () => "a1",
    HS_STATUS_LABEL: {}, HS_STATUS_BADGE: {}, HS_SEVERITY_LABEL: {}, HS_SEVERITY_BADGE: {},
    hsAuditScore: () => ({ scorePct: null, flaggedCount: 0 }),
    supabase: supabaseMock({}, { hs_audits: { ...extAudit("a1", file_url), notes: "", projects: { id: PROJECT, name: "Red Dragon" } } }),
    fillSitePhotoImages: loadFillSitePhotoImages(sign),
  };
}

test("hs-audit-detail.html: the external audit's file link is signed before use", async () => {
  const { document, seen } = await runRecorded(HS_DETAIL, hsDetailContext(signAll, KEY("hs-audits", 3)));
  assert.equal(document.querySelector("#externalFileRow a").getAttribute("href"), signedFor(KEY("hs-audits", 3)));
  assert.equal(seen.filter(isRawRef).length, 0, `saw: ${seen.join(", ")}`);
});

test("hs-audit-detail.html: an unsignable audit file shows 'File unavailable' and no href", async () => {
  const { document, seen } = await runRecorded(HS_DETAIL, hsDetailContext(signNone, KEY("hs-audits", 3)));
  const a = document.querySelector("#externalFileRow a");
  assert.equal(a.hasAttribute("href"), false);
  assert.match(a.textContent, /File unavailable/);
  assert.equal(seen.length, 0);
});

// ─── Handover documents (plot-detail) ────────────────────────────────

const PLOT_DETAIL = new URL("../../tracker/plot-detail.html", import.meta.url).pathname;
const SAMPLE_PLOT = { id: "plot1", project_id: PROJECT, plot_number: "Plot 5", block_id: null, progress_pct: 40, handed_over_at: null, projects: { id: PROJECT, name: "Red Dragon" }, blocks: null };
function plotDetailContext(sign, docs) {
  return {
    ...common,
    ...progressHelpers,
    __url: "https://example.com/tracker/plot-detail.html?id=plot1",
    supabase: supabaseMock({ handover_documents: docs }, { plots: SAMPLE_PLOT, snag_lists: { id: "list1" } }),
    getParam: () => "plot1",
    comparePlotNumbers: (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }),
    suggestPlotProgress: async () => 50, recalculateActualProgress: async () => {},
    getPlotHandoverReadiness: async () => ({ plot: SAMPLE_PLOT, readiness: null }),
    PLOT_READINESS_LABEL: extractConst("PLOT_READINESS_LABEL"), PLOT_READINESS_BADGE: extractConst("PLOT_READINESS_BADGE"),
    confirmPlotHandover: async () => ({}), getPlotHandoverConfirmation: async () => null,
    requestPlotHandoverShare: async () => ({}), revokePlotHandoverShare: async () => {}, getPlotHandoverShares: async () => [],
    buildPlotHandoverShareUrl: (t) => t,
    PLOT_HANDOVER_SHARE_STATUS_LABEL: extractConst("PLOT_HANDOVER_SHARE_STATUS_LABEL"), PLOT_HANDOVER_SHARE_STATUS_BADGE: extractConst("PLOT_HANDOVER_SHARE_STATUS_BADGE"),
    generatePlotHandoverPdfBlob: async () => ({}), saveFileToDevice: async () => ({}), deviceSaveStatusLabel: () => "",
    fillSitePhotoImages: loadFillSitePhotoImages(sign),
  };
}
const hDoc = (id, file_url) => ({ id, plot_id: "plot1", project_id: PROJECT, doc_key: id, title: `Doc ${id}`, status: "draft_received", is_custom: false, file_url, file_name: `${id}.pdf` });

test("plot-detail.html: handover document files get signed hrefs; one that can't be signed is unavailable, never the raw key", async () => {
  const docs = [hDoc("d1", KEY("handover", 1)), hDoc("d2", KEY("handover", 2)), hDoc("d3", null)];
  const sign = async (refs) => new Map(refs.filter((r) => r === KEY("handover", 1)).map((r) => [r, signedFor(r)]));
  const { document, seen } = await runRecorded(PLOT_DETAIL, plotDetailContext(sign, docs));
  const links = [...document.querySelectorAll("#docRows a.file-link")];
  assert.equal(links.length, 2, "a document with no file has no link");
  assert.equal(links[0].getAttribute("href"), signedFor(KEY("handover", 1)));
  assert.equal(links[1].hasAttribute("href"), false);
  assert.match(links[1].textContent, /File unavailable/);
  assert.equal(seen.filter(isRawRef).length, 0, `saw: ${seen.join(", ")}`);
});

// ─── Specifications (drawings.html) ──────────────────────────────────

const DRAWINGS = new URL("../../tracker/drawings.html", import.meta.url).pathname;
test("drawings.html: specification file links are signed before use, never the raw key", async () => {
  const specs = [
    { id: "s1", spec_name: "M&E spec", spec_url: `drawings/${PROJECT}/specifications/78b4346f-11c5-45ce-81af-400000000001.pdf`, created_at: "2026-11-01" },
    { id: "s2", spec_name: "Finishes", spec_url: `drawings/${PROJECT}/specifications/78b4346f-11c5-45ce-81af-400000000002.pdf`, created_at: "2026-11-02" },
  ];
  const sign = async (refs) => new Map(refs.filter((r) => r === specs[0].spec_url).map((r) => [r, signedFor(r)]));
  const { document, seen } = await runRecorded(DRAWINGS, {
    ...common,
    __url: `https://example.com/tracker/drawings.html?project=${PROJECT}`,
    supabase: supabaseMock({ specifications: specs }, { projects: { id: PROJECT, name: "Red Dragon" } }),
    getParam: () => PROJECT, uploadDrawing: async () => "", getProjectDrawings: async () => [],
    uploadAndRasterizeDrawing: async () => ({ pages: [] }), assignDrawingPage: async () => {},
    DRAWING_STOREYS: extractConst("DRAWING_STOREYS"), getSitePhotoUrls: signAll,
    fillSitePhotoImages: loadFillSitePhotoImages(sign),
  });
  const links = [...document.querySelectorAll("#specRows a.file-link")];
  assert.equal(links.length, 2);
  assert.equal(links[0].getAttribute("href"), signedFor(specs[0].spec_url));
  assert.equal(links[1].hasAttribute("href"), false);
  assert.match(links[1].textContent, /File unavailable/);
  assert.equal(seen.filter((h) => h.startsWith("drawings/")).length, 0, `saw: ${seen.join(", ")}`);
});

// ─── Regression guard over every page ────────────────────────────────

test("no tracker page interpolates a stored file field (file_url / spec_url) straight into an href", () => {
  const dir = new URL("../../tracker/", import.meta.url).pathname;
  const offenders = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".html"))) {
    fs.readFileSync(path.join(dir, f), "utf8").split("\n").forEach((line, i) => {
      if (/\shref="\$\{\s*[\w.]*(?:file_url|spec_url)\s*\}"/.test(line)) offenders.push(`${f}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test("every page that renders a data-site-photo-href file link also imports and calls fillSitePhotoImages", () => {
  const dir = new URL("../../tracker/", import.meta.url).pathname;
  for (const f of ["hs-audits.html", "hs-audit-detail.html", "plot-detail.html", "block-detail.html", "drawings.html", "monthly-report-view.html"]) {
    const src = fs.readFileSync(path.join(dir, f), "utf8");
    assert.match(src, /data-unavailable-text="File unavailable"/, `${f} renders file links through the signing path`);
    assert.match(src, /import\s*\{[^}]*\bfillSitePhotoImages\b[^}]*\}\s*from\s*"\.\/js\/app\.js(?:\?v=[0-9a-z]+)?"/, `${f} imports fillSitePhotoImages`);
    assert.match(src, /fillSitePhotoImages\(/, `${f} calls fillSitePhotoImages`);
  }
});
