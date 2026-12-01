// v111: inspection-detail.html — each finding photo can carry its own
// description and plot number, set at the moment it's uploaded (read
// from the pair of fields sitting next to "Add Photo"), mirroring
// weekly report's own photo-gallery convention. A finding's existing
// single plot_id (tested in inspections_workflow.test.mjs) tags the
// FINDING; this is a separate, per-photo tag. There's deliberately no
// edit-after-upload here — same "delete and re-add" rule as every
// other photo attachment in this app — so these tests only cover
// upload-time tagging and display, not editing an existing photo's tag.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, wait, loadFillSitePhotoImages } from "../lib/jsdom-harness.mjs";

const HTML = new URL("../../tracker/inspection-detail.html", import.meta.url).pathname;

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");
function extractConst(name) {
  const m = APP_JS.match(new RegExp(`(?:export )?const ${name} = [\\s\\S]*?;\\n`));
  assert.ok(m, `${name} not found in app.js`);
  return new Function(`${m[0].replace(/^export /, "")} return ${name};`)();
}
const INSPECTION_TYPES = extractConst("INSPECTION_TYPES");
const INSPECTION_TYPE_LABEL = extractConst("INSPECTION_TYPE_LABEL");
const INSPECTION_STATUSES = extractConst("INSPECTION_STATUSES");
const INSPECTION_STATUS_LABEL = extractConst("INSPECTION_STATUS_LABEL");
const INSPECTION_STATUS_BADGE = extractConst("INSPECTION_STATUS_BADGE");
const INSPECTION_OVERALL_RESULTS = extractConst("INSPECTION_OVERALL_RESULTS");
const INSPECTION_OVERALL_RESULT_LABEL = extractConst("INSPECTION_OVERALL_RESULT_LABEL");
const INSPECTION_OVERALL_RESULT_BADGE = extractConst("INSPECTION_OVERALL_RESULT_BADGE");
const WEATHER_CONDITIONS = extractConst("WEATHER_CONDITIONS");
const RESOURCE_ADEQUACY = extractConst("RESOURCE_ADEQUACY");
const RESOURCE_ADEQUACY_BADGE = extractConst("RESOURCE_ADEQUACY_BADGE");
const PLANT_RECORD_COLUMNS = extractConst("PLANT_RECORD_COLUMNS");
const FINDING_SEVERITIES = extractConst("FINDING_SEVERITIES");
const FINDING_SEVERITY_LABEL = extractConst("FINDING_SEVERITY_LABEL");
const FINDING_SEVERITY_BADGE = extractConst("FINDING_SEVERITY_BADGE");
const FINDING_STATUSES = extractConst("FINDING_STATUSES");
const FINDING_STATUS_LABEL = extractConst("FINDING_STATUS_LABEL");
const FINDING_STATUS_BADGE = extractConst("FINDING_STATUS_BADGE");
const ACTION_PRIORITIES = extractConst("ACTION_PRIORITIES");
const ACTION_PRIORITY_LABEL = extractConst("ACTION_PRIORITY_LABEL");
const ACTION_STATUS_LABEL = extractConst("ACTION_STATUS_LABEL");
const ACTION_STATUS_BADGE = extractConst("ACTION_STATUS_BADGE");
const SNAG_PRIORITIES = extractConst("SNAG_PRIORITIES");
const SNAG_PRIORITY_LABEL = extractConst("SNAG_PRIORITY_LABEL");
const SNAG_STATUS_LABEL = extractConst("SNAG_STATUS_LABEL");
const SNAG_STATUS_BADGE = extractConst("SNAG_STATUS_BADGE");

const PROJECT_ID = "p1";

function fakeFileInput(file) {
  return { files: [file] };
}
function isOutstanding(f) { return !["resolved", "accepted", "cancelled"].includes(f.status); }

function makeStore({ photoUrl } = {}) {
  const inspection = { id: "insp1", project_id: PROJECT_ID, title: "Roofing walk-round", inspection_type: "quality", status: "draft", inspection_date: "2026-09-01", conducted_by: "Jane", description: null, projects: { name: "Test Site" } };
  const findings = [{ id: "f1", inspection_id: "insp1", project_id: PROJECT_ID, title: "Loose handrail", description: null, severity: "high", status: "open", action_id: null, plot_id: null }];
  const photos = [];
  const store = {
    inspection, findings, photos, uploadCalls: [],
    async getInspection() { return { ...inspection }; },
    async updateInspection() {},
    async deleteInspection() {},
    async getFindings() { return findings.map((f) => ({ ...f })); },
    async createFinding() {},
    async updateFinding() {},
    async resolveFinding() {},
    async deleteFinding() {},
    async createActionFromFinding() {},
    async getFindingPhotos(findingId) { return photos.filter((p) => p.finding_id === findingId).map((p) => ({ ...p })); },
    async addFindingPhoto(findingId, projectId, file, options = {}) {
      const p = { id: `photo${photos.length + 1}`, finding_id: findingId, project_id: projectId, photo_url: photoUrl ? photoUrl(file) : `https://example.com/${file.name}`, description: options.description ?? null, plot_id: options.plotId ?? null };
      photos.push(p);
      store.uploadCalls.push({ findingId, projectId, file, options });
      return { ...p };
    },
    async deleteFindingPhoto() {},
    async createSnagFromFinding() {},
  };
  return store;
}

async function run({ plots = [], photoUrl, fillSitePhotoImages } = {}) {
  const store = makeStore({ photoUrl });
  const supabase = {
    rpc: async () => ({ data: [], error: null }),
    from(table) {
      const api = {
        select() { return api; },
        eq() { return api; },
        in() { return api; },
        single: async () => ({ data: null, error: null }),
        then(resolve) {
          if (table === "plots") return resolve({ data: plots, error: null });
          resolve({ data: [], error: null });
        },
      };
      return api;
    },
  };
  const page = await runPage(HTML, extractScript(HTML), {
    __url: "https://example.com/inspection-detail.html?id=insp1",
    supabase,
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    getParam: () => "insp1",
    escapeHtml: (s) => String(s ?? ""),
    formatDate: (d) => d || "",
    showError: (el, err) => { el.textContent = err?.message || String(err); el.style.display = "block"; },
    clearError: (el) => { el.textContent = ""; el.style.display = "none"; },
    getInspection: store.getInspection, updateInspection: store.updateInspection, deleteInspection: store.deleteInspection,
    getFindings: store.getFindings, createFinding: store.createFinding, updateFinding: store.updateFinding,
    resolveFinding: store.resolveFinding, deleteFinding: store.deleteFinding, createActionFromFinding: store.createActionFromFinding,
    getFindingPhotos: store.getFindingPhotos, addFindingPhoto: store.addFindingPhoto, deleteFindingPhoto: store.deleteFindingPhoto,
    createSnagFromFinding: store.createSnagFromFinding,
    INSPECTION_TYPES, INSPECTION_TYPE_LABEL, INSPECTION_STATUSES, INSPECTION_STATUS_LABEL, INSPECTION_STATUS_BADGE,
    INSPECTION_OVERALL_RESULTS, INSPECTION_OVERALL_RESULT_LABEL, INSPECTION_OVERALL_RESULT_BADGE,
    WEATHER_CONDITIONS, RESOURCE_ADEQUACY, RESOURCE_ADEQUACY_BADGE, PLANT_RECORD_COLUMNS,
    FINDING_SEVERITIES, FINDING_SEVERITY_LABEL, FINDING_SEVERITY_BADGE, FINDING_STATUSES, FINDING_STATUS_LABEL, FINDING_STATUS_BADGE, isFindingOutstanding: isOutstanding,
    ACTION_PRIORITIES, ACTION_PRIORITY_LABEL, ACTION_STATUS_LABEL, ACTION_STATUS_BADGE,
    SNAG_PRIORITIES, SNAG_PRIORITY_LABEL, SNAG_STATUS_LABEL, SNAG_STATUS_BADGE,
    comparePlotNumbers: (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }),
    alert: () => {}, confirm: () => true,
    saveFileToDevice: async () => ({ method: "share", status: "saved" }),
    deviceSavePhotoFilename: () => "site-photo-test.jpg",
    deviceSaveStatusLabel: (s) => (s ? `STATUS:${s}` : ""),
    mountTableEditor: () => ({ getRows: () => [] }),
    fetchWeatherConditions: async () => new Map(),
    ...(fillSitePhotoImages ? { fillSitePhotoImages } : {}),
  });
  return { ...page, store };
}

test("inspection-detail.html: the per-photo plot picker lists the project's real plots, sorted, with a blank default", async () => {
  const plots = [{ id: "pl-2", plot_number: "Plot 2" }, { id: "pl-10", plot_number: "Plot 10" }, { id: "pl-1", plot_number: "Plot 1" }];
  const { document } = await run({ plots });
  await wait(30);
  const select = document.getElementById("photo-plot-f1");
  assert.ok(select, "each finding must get its own per-photo plot picker");
  const options = [...select.options].map((o) => o.textContent);
  assert.deepEqual(options, ["Plot (optional)", "Plot 1", "Plot 2", "Plot 10"], "numerically sorted, same comparePlotNumbers() the Add Finding plot picker already uses");
});

test("inspection-detail.html: filling in a description and picking a plot before choosing a file passes BOTH through to addFindingPhoto()", async () => {
  const plots = [{ id: "pl-7", plot_number: "Plot 7" }];
  const { document, window, store } = await run({ plots });
  await wait(30);

  document.getElementById("photo-desc-f1").value = "Crack above the window reveal";
  document.getElementById("photo-plot-f1").value = "pl-7";
  const file = { name: "evidence.jpg", type: "image/jpeg", size: 100 };
  await window.uploadFindingPhoto("f1", fakeFileInput(file));
  await wait(30);

  assert.equal(store.uploadCalls.length, 1);
  // Individual properties, not a whole-object deepEqual — `options` was
  // constructed as an object literal INSIDE the page's own vm context,
  // so it's a different realm's Object than this test's; Node's
  // assert.deepStrictEqual treats that as unequal even with identical
  // own properties, the same reason every other cross-realm check in
  // this test suite compares primitives, not whole objects.
  assert.equal(store.uploadCalls[0].options.description, "Crack above the window reveal");
  assert.equal(store.uploadCalls[0].options.plotId, "pl-7");
});

test("inspection-detail.html: leaving the description/plot fields blank uploads with both null, not empty strings", async () => {
  const { window, store } = await run();
  await wait(30);
  const file = { name: "evidence.jpg", type: "image/jpeg", size: 100 };
  await window.uploadFindingPhoto("f1", fakeFileInput(file));
  await wait(30);
  assert.equal(store.uploadCalls[0].options.description, null);
  assert.equal(store.uploadCalls[0].options.plotId, null);
});

test("inspection-detail.html: a photo's own description and plot render under its thumbnail, distinct from the finding's own plot line", async () => {
  const plots = [{ id: "pl-7", plot_number: "Plot 7" }];
  const { document, window } = await run({ plots });
  await wait(30);

  document.getElementById("photo-desc-f1").value = "Crack above the window reveal";
  document.getElementById("photo-plot-f1").value = "pl-7";
  await window.uploadFindingPhoto("f1", fakeFileInput({ name: "evidence.jpg", type: "image/jpeg", size: 100 }));
  await wait(30);

  const html = document.getElementById("findingsWrap").innerHTML;
  assert.match(html, /photo-caption/);
  const captionEl = document.querySelector(".photo-caption");
  assert.ok(captionEl, "the uploaded photo must render its own caption element");
  assert.match(captionEl.textContent, /Plot 7/);
  assert.match(captionEl.textContent, /Crack above the window reveal/);
});

test("inspection-detail.html: a photo with no description or plot renders no caption at all", async () => {
  const { document, window } = await run();
  await wait(30);
  await window.uploadFindingPhoto("f1", fakeFileInput({ name: "evidence.jpg", type: "image/jpeg", size: 100 }));
  await wait(30);
  assert.equal(document.querySelector(".photo-caption"), null, "no description and no plot means no caption element at all");
});

test("inspection-detail.html: uploading a second photo with DIFFERENT tags doesn't carry over the first photo's description/plot — each photo's tag is independent", async () => {
  const plots = [{ id: "pl-1", plot_number: "Plot 1" }, { id: "pl-2", plot_number: "Plot 2" }];
  const { document, window } = await run({ plots });
  await wait(30);

  document.getElementById("photo-desc-f1").value = "First photo's own note";
  document.getElementById("photo-plot-f1").value = "pl-1";
  await window.uploadFindingPhoto("f1", fakeFileInput({ name: "one.jpg", type: "image/jpeg", size: 100 }));
  await wait(30);

  // renderFindings() rebuilds the card from scratch — the fields must
  // already read back blank for the next photo, with no extra reset step.
  assert.equal(document.getElementById("photo-desc-f1").value, "");
  assert.equal(document.getElementById("photo-plot-f1").value, "");

  document.getElementById("photo-desc-f1").value = "Second photo's own note";
  document.getElementById("photo-plot-f1").value = "pl-2";
  await window.uploadFindingPhoto("f1", fakeFileInput({ name: "two.jpg", type: "image/jpeg", size: 100 }));
  await wait(30);

  const captions = [...document.querySelectorAll(".photo-caption")].map((el) => el.textContent);
  assert.equal(captions.length, 2);
  assert.ok(captions.some((c) => c.includes("Plot 1") && c.includes("First photo's own note")));
  assert.ok(captions.some((c) => c.includes("Plot 2") && c.includes("Second photo's own note")));
  assert.ok(!captions.some((c) => c.includes("Plot 1") && c.includes("Second photo's own note")), "the second upload must never pick up the first photo's own tags");
});

// v111 on top of #110: the per-photo caption sits alongside #110's signed
// rendering — a stored key is only ever shown through its signed URL
// (never the raw key in img src / a href), and an unsignable photo shows
// "Image unavailable" while its caption still renders.
const RAW_KEY = "5fca74f2-976a-47f1-9cd3-f68e655d5e41/inspections/78b4346f-11c5-45ce-81af-400000000001.jpg";
test("inspection-detail.html: a captioned photo's img/link use the SIGNED url, never the raw storage key", async () => {
  const signed = `https://signed.example/${RAW_KEY}?token=t`;
  const { document, window } = await run({
    plots: [{ id: "pl-7", plot_number: "Plot 7" }],
    photoUrl: () => RAW_KEY,
    fillSitePhotoImages: loadFillSitePhotoImages(async (refs) => new Map(refs.map((r) => [r, signed]))),
  });
  await wait(30);
  document.getElementById("photo-desc-f1").value = "Crack above the window reveal";
  document.getElementById("photo-plot-f1").value = "pl-7";
  await window.uploadFindingPhoto("f1", fakeFileInput({ name: "evidence.jpg", type: "image/jpeg", size: 100 }));
  await wait(30);
  const img = document.querySelector("#findingsWrap img");
  assert.equal(img.getAttribute("src"), signed);
  assert.equal(img.closest("a").getAttribute("href"), signed);
  assert.match(document.querySelector(".photo-caption").textContent, /Plot 7 — Crack above the window reveal/);
  const raw = [...document.querySelectorAll("#findingsWrap img, #findingsWrap a")].filter((el) => el.getAttribute("src") === RAW_KEY || el.getAttribute("href") === RAW_KEY);
  assert.equal(raw.length, 0, "no raw key in any src/href");
});

test("inspection-detail.html: an unsignable captioned photo shows 'Image unavailable' and keeps its caption — still never the raw key", async () => {
  const { document, window } = await run({
    plots: [{ id: "pl-7", plot_number: "Plot 7" }],
    photoUrl: () => RAW_KEY,
    fillSitePhotoImages: loadFillSitePhotoImages(async () => new Map()),
  });
  await wait(30);
  document.getElementById("photo-desc-f1").value = "Crack";
  document.getElementById("photo-plot-f1").value = "pl-7";
  await window.uploadFindingPhoto("f1", fakeFileInput({ name: "evidence.jpg", type: "image/jpeg", size: 100 }));
  await wait(30);
  assert.equal(document.querySelectorAll("#findingsWrap img").length, 0);
  assert.equal(document.querySelector("#findingsWrap .image-unavailable").textContent, "Image unavailable");
  assert.match(document.querySelector(".photo-caption").textContent, /Plot 7 — Crack/);
  assert.equal(document.querySelector("#findingsWrap a").hasAttribute("href"), false);
});
