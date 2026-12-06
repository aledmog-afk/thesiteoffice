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

// Review fix: the menu's left/right placement had the room-check
// backwards — a right-edge button pushed the menu off the RIGHT of the
// screen, and a left-edge button pushed it off the LEFT. jsdom computes
// no real layout, so getBoundingClientRect() is stubbed per element to
// stand in for a real render at the given viewport width.
function makeRowMenuDomAt(viewportWidth, btnRect) {
  const document = makeDom();
  const window = document.defaultView;
  Object.defineProperty(window, "innerWidth", { value: viewportWidth, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
  const menu = document.querySelectorAll(".row-menu")[0];
  const btn = menu.querySelector(".row-menu-btn");
  const list = menu.querySelector(".row-menu-list");
  btn.getBoundingClientRect = () => ({ ...btnRect, top: 40, bottom: 70, height: 30 });
  list.getBoundingClientRect = () => ({ left: 0, right: 150, top: 0, bottom: 200, width: 150, height: 200 });
  return { document, window, menu, btn, list };
}

function openAndGetMenuLeft(document, window, menu, btn) {
  const { wireRowMenus } = loadRowMenuHelpers(document, window);
  wireRowMenus(document.getElementById("rows"));
  btn.dispatchEvent(new window.Event("click", { bubbles: true }));
  return parseFloat(window.getComputedStyle ? menu.querySelector(".row-menu-list").style.left : "0");
}

test("positionRowMenuList(): a right-edge button at 1280px opens leftward, fully on screen", () => {
  const { document, window, menu, btn, list } = makeRowMenuDomAt(1280, { left: 1190, right: 1250, width: 60 });
  openAndGetMenuLeft(document, window, menu, btn);
  const left = parseFloat(list.style.left);
  assert.ok(left >= 0, `left edge off-screen: ${left}`);
  assert.ok(left + 150 <= 1280, `right edge off-screen: ${left + 150}`);
});

test("positionRowMenuList(): a left-edge button at 1280px opens rightward, fully on screen", () => {
  const { document, window, menu, btn, list } = makeRowMenuDomAt(1280, { left: 20, right: 80, width: 60 });
  openAndGetMenuLeft(document, window, menu, btn);
  const left = parseFloat(list.style.left);
  assert.ok(left >= 0, `left edge off-screen: ${left}`);
  assert.ok(left + 150 <= 1280, `right edge off-screen: ${left + 150}`);
});

test("positionRowMenuList(): a right-edge button at 320px opens leftward, fully on screen", () => {
  const { document, window, menu, btn, list } = makeRowMenuDomAt(320, { left: 260, right: 300, width: 40 });
  openAndGetMenuLeft(document, window, menu, btn);
  const left = parseFloat(list.style.left);
  assert.ok(left >= 0, `left edge off-screen: ${left}`);
  assert.ok(left + 150 <= 320, `right edge off-screen: ${left + 150}`);
});

test("positionRowMenuList(): a left-edge button at 320px opens rightward, fully on screen", () => {
  const { document, window, menu, btn, list } = makeRowMenuDomAt(320, { left: 10, right: 50, width: 40 });
  openAndGetMenuLeft(document, window, menu, btn);
  const left = parseFloat(list.style.left);
  assert.ok(left >= 0, `left edge off-screen: ${left}`);
  assert.ok(left + 150 <= 320, `right edge off-screen: ${left + 150}`);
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
