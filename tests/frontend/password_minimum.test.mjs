// Password minimum length: the real inline scripts of the two pages that
// SET a password (invite-password.html, reset-password.html), run under
// jsdom. There is no self-service sign-up and no change-password page, so
// these are the only places a password is chosen. This is UX only — the
// enforcing minimum is the Supabase Auth setting (see the PR notes).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";

const PAGES = [
  { name: "invite-password.html", file: "../../tracker/invite-password.html", form: "setPasswordForm", event: "SIGNED_IN", url: "https://example.com/invite-password.html?t=" + "a".repeat(64) },
  { name: "reset-password.html", file: "../../tracker/reset-password.html", form: "resetForm", event: "PASSWORD_RECOVERY", url: "https://example.com/reset-password.html" },
];

async function open(page) {
  const path = new URL(page.file, import.meta.url).pathname;
  const updates = [];
  const supabase = {
    auth: {
      onAuthStateChange: (cb) => { setTimeout(() => cb(page.event), 5); return { data: { subscription: { unsubscribe() {} } } }; },
      getSession: async () => ({ data: { session: null } }),
      updateUser: async ({ password }) => { updates.push(password); return { error: null }; },
    },
  };
  const { document } = await runPage(path, extractScript(path), {
    __url: page.url,
    supabase,
    checkPasswordBreached: async () => ({ status: "ok" }),
    showError: (el, err) => { el.textContent = (err && err.message) || String(err); el.style.display = "block"; },
    clearError: (el) => { el.textContent = ""; el.style.display = "none"; },
    getParam: (n) => (n === "t" ? "a".repeat(64) : null),
  });
  await wait(100);
  return { document, updates, path };
}

async function submit(document, form, pw, confirm = pw) {
  document.getElementById("password").value = pw;
  document.getElementById("confirmPassword").value = confirm;
  fireEvent(document.getElementById(form), "submit");
  await wait(30);
}

for (const page of PAGES) {
  test(`${page.name}: both inputs require 12 characters and the helper text says so`, async () => {
    const { document } = await open(page);
    assert.equal(document.getElementById("password").getAttribute("minlength"), "12");
    assert.equal(document.getElementById("confirmPassword").getAttribute("minlength"), "12");
    const hint = document.getElementById("passwordHint");
    assert.match(hint.textContent, /At least 12 characters/);
    assert.equal(document.getElementById("password").getAttribute("aria-describedby"), "passwordHint");
  });

  test(`${page.name}: an 11-character password is refused with a friendly message and never sent to Supabase`, async () => {
    const { document, updates } = await open(page);
    await submit(document, page.form, "elevenchars"); // 11
    assert.equal(updates.length, 0);
    assert.match(document.getElementById("errorBox").textContent, /needs at least 12 characters/);
  });

  test(`${page.name}: the old 6-character minimum no longer gets through`, async () => {
    const { document, updates } = await open(page);
    await submit(document, page.form, "abc123");
    assert.equal(updates.length, 0);
  });

  test(`${page.name}: exactly 12 characters is accepted and sent to updateUser`, async () => {
    const { document, updates } = await open(page);
    await submit(document, page.form, "twelve chars"); // 12, spaces allowed
    assert.deepEqual(updates, ["twelve chars"]);
    assert.doesNotMatch(document.getElementById("errorBox").textContent, /12 characters/);
  });

  test(`${page.name}: a long enough but mismatched pair still reports the mismatch, not a length error`, async () => {
    const { document, updates } = await open(page);
    await submit(document, page.form, "a long passphrase one", "a long passphrase two");
    assert.equal(updates.length, 0);
    assert.match(document.getElementById("errorBox").textContent, /don't match/);
  });

  test(`${page.name}: a server-side rejection (e.g. the Auth setting is stricter) is shown, not swallowed`, async () => {
    const path = new URL(page.file, import.meta.url).pathname;
    const supabase = {
      auth: {
        onAuthStateChange: (cb) => { setTimeout(() => cb(page.event), 5); return { data: { subscription: { unsubscribe() {} } } }; },
        getSession: async () => ({ data: { session: null } }),
        updateUser: async () => ({ error: { message: "Password is known to be weak and easy to guess, please choose a different one." } }),
      },
    };
    const { document } = await runPage(path, extractScript(path), {
      __url: page.url, supabase,
      checkPasswordBreached: async () => ({ status: "ok" }),
      showError: (el, err) => { el.textContent = (err && err.message) || String(err); el.style.display = "block"; },
      clearError: (el) => { el.textContent = ""; el.style.display = "none"; },
      getParam: (n) => (n === "t" ? "a".repeat(64) : null),
    });
    await wait(100);
    await submit(document, page.form, "a perfectly long passphrase");
    assert.match(document.getElementById("errorBox").textContent, /known to be weak/);
  });
}

test("login.html keeps its sign-in password field free of a 12-character minimum, so existing users with shorter passwords can still sign in", () => {
  const html = fs.readFileSync(new URL("../../tracker/login.html", import.meta.url).pathname, "utf8");
  const input = html.match(/<input type="password" id="password"[^>]*>/)[0];
  assert.doesNotMatch(input, /minlength="(?:[7-9]|\d{2,})"/, "raising the sign-in field's minlength would lock out existing 6-11 character passwords");
});

test("no page that sets a password still carries the old minlength=\"6\" on a new-password input", () => {
  const dir = new URL("../../tracker/", import.meta.url).pathname;
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".html"))) {
    const html = fs.readFileSync(dir + f, "utf8");
    for (const m of html.match(/<input[^>]*autocomplete="new-password"[^>]*>/g) || []) {
      assert.match(m, /minlength="12"/, `${f}: every new-password input needs minlength=12: ${m}`);
    }
  }
});
