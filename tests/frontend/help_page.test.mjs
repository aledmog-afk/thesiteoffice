// PR1 (open bugs): there was no help.html at all — every page's header
// now links to one (renderHeader() in tracker/js/app.js), and the page
// itself is a plain-English glossary of the jargon scattered around
// the app (COW, quality gates, Control Summary, the "Counts?" column,
// RFI vs. a general query, and more). Two things proven here: the
// shared header really does carry the new Help link (extracting the
// REAL renderHeader(), not a mock, so this fails if the link is ever
// removed), and help.html itself renders for a signed-in user and
// explains the terms the task asked for.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage } from "../lib/jsdom-harness.mjs";

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");

function extractFn(name) {
  const re = new RegExp(`export function ${name}\\([\\s\\S]*?\\n\\}`);
  const match = APP_JS.match(re);
  assert.ok(match, `${name} not found in app.js`);
  return match[0].replace(/^export /, "");
}

test("renderHeader(): every page's header now includes a Help link to help.html, alongside Settings and Sign out", () => {
  const src = extractFn("renderHeader");
  const el = { innerHTML: "" };
  const document = {
    getElementById: (id) => {
      if (id === "site-header") return el;
      if (id === "signOutBtn") return { addEventListener() {} };
      return null;
    },
  };
  const renderHeader = new Function("document", "escapeHtml", "signOut", `${src}\nreturn renderHeader;`)(
    document,
    (s) => String(s ?? ""),
    () => {}
  );
  renderHeader([{ label: "Dashboard" }]);
  assert.match(el.innerHTML, /href="help\.html"[^>]*>Help</, "the header must link to help.html");
  assert.match(el.innerHTML, /href="settings\.html"/, "Settings must still be there");
});

const PAGE_HTML = new URL("../../tracker/help.html", import.meta.url).pathname;

async function run() {
  return runPage(PAGE_HTML, extractScript(PAGE_HTML), {
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
  });
}

test("help.html: renders for a signed-in user (awaits requireAuth, never throws)", async () => {
  const { document } = await run();
  assert.ok(document.querySelector(".page-title").textContent.includes("Help"));
});

for (const term of ["COW", "Quality Gates", "Control Summary", "\"Counts?\"", "RFI", "General query", "RAG status"]) {
  test(`help.html: explains "${term}"`, async () => {
    const { document } = await run();
    assert.ok(document.body.textContent.includes(term), `expected the glossary to mention ${term}`);
  });
}
