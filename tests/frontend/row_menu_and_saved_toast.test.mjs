// PR4 (safer delete and status changes) — the two small shared helpers
// this PR added to app.js: wireRowMenus()/closeAllRowMenus() (the
// "More" menu that keeps Delete off a plain row of buttons next to
// Edit) and showSavedToast() (feedback for a dropdown that saves the
// instant it changes). Extracted via the same regex approach every
// other app.js-logic test file here uses — never reimplemented.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { JSDOM } from "jsdom";
import { loadRowMenuHelpers, loadShowSavedToast } from "../lib/jsdom-harness.mjs";

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");

test("app.js exports wireRowMenus, closeAllRowMenus and showSavedToast", () => {
  assert.match(APP_JS, /export function wireRowMenus\(container\)/);
  assert.match(APP_JS, /export function closeAllRowMenus\(\)/);
  assert.match(APP_JS, /export function showSavedToast\(message, undoFn\)/);
});

function makeDom() {
  const dom = new JSDOM(`
    <table><tbody id="rows">
      <tr>
        <td>
          <span class="row-menu">
            <button type="button" class="row-menu-btn">More</button>
            <span class="row-menu-list"><button type="button" class="danger" id="del1">Delete</button></span>
          </span>
        </td>
      </tr>
      <tr>
        <td>
          <span class="row-menu">
            <button type="button" class="row-menu-btn">More</button>
            <span class="row-menu-list"><button type="button" class="danger" id="del2">Delete</button></span>
          </span>
        </td>
      </tr>
    </tbody></table>
  `);
  return dom.window.document;
}

test("wireRowMenus(): clicking a row's More button opens only that row's menu", () => {
  const document = makeDom();
  const { wireRowMenus } = loadRowMenuHelpers(document);
  wireRowMenus(document.getElementById("rows"));

  const menus = document.querySelectorAll(".row-menu");
  menus[0].querySelector(".row-menu-btn").dispatchEvent(new document.defaultView.Event("click", { bubbles: true }));

  assert.equal(menus[0].classList.contains("open"), true);
  assert.equal(menus[1].classList.contains("open"), false);
});

test("wireRowMenus(): opening a second row's menu closes the first (only one open at a time)", () => {
  const document = makeDom();
  const { wireRowMenus } = loadRowMenuHelpers(document);
  wireRowMenus(document.getElementById("rows"));

  const menus = document.querySelectorAll(".row-menu");
  const Event = document.defaultView.Event;
  menus[0].querySelector(".row-menu-btn").dispatchEvent(new Event("click", { bubbles: true }));
  menus[1].querySelector(".row-menu-btn").dispatchEvent(new Event("click", { bubbles: true }));

  assert.equal(menus[0].classList.contains("open"), false);
  assert.equal(menus[1].classList.contains("open"), true);
});

test("wireRowMenus(): clicking its own open button again closes it (toggle)", () => {
  const document = makeDom();
  const { wireRowMenus } = loadRowMenuHelpers(document);
  wireRowMenus(document.getElementById("rows"));

  const menu = document.querySelectorAll(".row-menu")[0];
  const Event = document.defaultView.Event;
  const btn = menu.querySelector(".row-menu-btn");
  btn.dispatchEvent(new Event("click", { bubbles: true }));
  assert.equal(menu.classList.contains("open"), true);
  btn.dispatchEvent(new Event("click", { bubbles: true }));
  assert.equal(menu.classList.contains("open"), false);
});

test("wireRowMenus(): clicking anywhere outside closes whichever menu is open", () => {
  const document = makeDom();
  const { wireRowMenus } = loadRowMenuHelpers(document);
  wireRowMenus(document.getElementById("rows"));

  const menu = document.querySelectorAll(".row-menu")[0];
  const Event = document.defaultView.Event;
  menu.querySelector(".row-menu-btn").dispatchEvent(new Event("click", { bubbles: true }));
  assert.equal(menu.classList.contains("open"), true);

  document.body.dispatchEvent(new Event("click", { bubbles: true }));
  assert.equal(menu.classList.contains("open"), false);
});

test("closeAllRowMenus(): closes every open menu in the document, not just one", () => {
  const document = makeDom();
  const { wireRowMenus, closeAllRowMenus } = loadRowMenuHelpers(document);
  wireRowMenus(document.getElementById("rows"));
  const menus = document.querySelectorAll(".row-menu");
  menus.forEach((m) => m.classList.add("open"));

  closeAllRowMenus();

  menus.forEach((m) => assert.equal(m.classList.contains("open"), false));
});

function makeToastDom() {
  return new JSDOM(`<body></body>`).window.document;
}

test("showSavedToast(): appends a toast with the given message to the page", () => {
  const document = makeToastDom();
  const showSavedToast = loadShowSavedToast(document);
  showSavedToast("Gate status saved.");

  const toast = document.querySelector(".saved-toast");
  assert.ok(toast, "a .saved-toast element must be added to the page");
  assert.match(toast.textContent, /Gate status saved\./);
});

test("showSavedToast(): with no undoFn, shows no Undo button", () => {
  const document = makeToastDom();
  const showSavedToast = loadShowSavedToast(document);
  showSavedToast("Saved.");

  assert.equal(document.querySelector(".saved-toast button"), null);
});

test("showSavedToast(): with an undoFn, clicking Undo calls it and removes the toast", () => {
  const document = makeToastDom();
  let undone = false;
  const showSavedToast = loadShowSavedToast(document);
  showSavedToast("Assignee saved.", () => { undone = true; });

  const undoBtn = document.querySelector(".saved-toast button");
  assert.ok(undoBtn, "an Undo button must be shown when an undoFn is passed");
  undoBtn.dispatchEvent(new document.defaultView.Event("click", { bubbles: true }));

  assert.equal(undone, true);
  assert.equal(document.querySelector(".saved-toast"), null, "the toast must be removed once dismissed");
});

test("showSavedToast(): a second toast replaces the first, rather than stacking", () => {
  const document = makeToastDom();
  const showSavedToast = loadShowSavedToast(document);
  showSavedToast("First.");
  showSavedToast("Second.");

  const toasts = document.querySelectorAll(".saved-toast");
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].textContent, /Second\./);
});

test("showSavedToast(): schedules its own auto-dismiss via setTimeout, so it doesn't sit on screen forever if Undo is never clicked", () => {
  const document = makeToastDom();
  let scheduledMs = null;
  const showSavedToast = loadShowSavedToast(document, (fn, ms) => { scheduledMs = ms; return 1; }, () => {});
  showSavedToast("Saved.");

  assert.equal(document.querySelectorAll(".saved-toast").length, 1, "the toast is still shown — nothing dismissed it early");
  assert.equal(scheduledMs, 6000);
});
