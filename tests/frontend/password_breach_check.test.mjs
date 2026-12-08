// Have I Been Pwned k-anonymity check (checkPasswordBreached in app.js)
// and how the two password-setting pages use it. The helper under test is
// the real function text extracted from app.js (app.js itself can't be
// imported here: it pulls the Supabase client from a CDN); only `fetch`
// is mocked. Real Web Crypto computes the real SHA-1.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";

const APP_JS = fs.readFileSync(new URL("../../tracker/js/app.js", import.meta.url).pathname, "utf8");
const m = APP_JS.match(/export async function checkPasswordBreached\([\s\S]*?\n\}\n/);
assert.ok(m, "checkPasswordBreached not found in app.js");
const checkPasswordBreached = new Function("globalThis", `${m[0].replace(/^export /, "")}; return checkPasswordBreached;`)(globalThis);

const sha1 = (pw) => crypto.createHash("sha1").update(pw).digest("hex").toUpperCase();

// A range response like the real API's, including Add-Padding's zero-count filler rows.
function rangeBody(pw, count, { includeMatch = true } = {}) {
  const suffix = sha1(pw).slice(5);
  const rows = ["0018A45C4D1DEF81644B54AB7F969B88D65:3", "00D4F6E8FA6EECAD2A3AA415EEC418D38EC:2", "011053FD0102E94D6AE2F8B83D76FAF94F6:1"];
  const fillerSameShape = "ABCDEF0123456789ABCDEF0123456789ABC:0";
  if (includeMatch) rows.splice(1, 0, `${suffix}:${count}`);
  rows.push(fillerSameShape);
  return rows.join("\r\n");
}

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, opts) => { calls.push({ url: String(url), opts }); return handler(url, opts); };
  fn.calls = calls;
  return fn;
}
const ok = (body) => ({ ok: true, status: 200, text: async () => body });

test("a password in the breach list is reported as breached, with its count", async () => {
  const f = fakeFetch(() => ok(rangeBody("Password12345!", 4242)));
  const r = await checkPasswordBreached("Password12345!", { fetchImpl: f });
  assert.deepEqual(r, { status: "breached", count: 4242 });
});

test("a password whose suffix is not in the returned range is ok", async () => {
  const f = fakeFetch(() => ok(rangeBody("a-long-unusual-passphrase", 0, { includeMatch: false })));
  assert.deepEqual(await checkPasswordBreached("a-long-unusual-passphrase", { fetchImpl: f }), { status: "ok" });
});

test("a zero-count padding row that happens to carry the password's own suffix is NOT a match", async () => {
  const pw = "padding-row-collision-test";
  const f = fakeFetch(() => ok(rangeBody(pw, 0)));
  assert.deepEqual(await checkPasswordBreached(pw, { fetchImpl: f }), { status: "ok" });
});

test("privacy: exactly one request, the URL carries only the 5-character SHA-1 prefix, Add-Padding is on, and neither the password nor the full hash is sent anywhere", async () => {
  const pw = "correct horse battery staple";
  const f = fakeFetch(() => ok(rangeBody(pw, 9)));
  await checkPasswordBreached(pw, { fetchImpl: f });
  assert.equal(f.calls.length, 1);
  const { url, opts } = f.calls[0];
  const prefix = sha1(pw).slice(0, 5);
  assert.equal(url, `https://api.pwnedpasswords.com/range/${prefix}`);
  assert.match(url, /\/range\/[0-9A-F]{5}$/);
  assert.equal(opts.headers["Add-Padding"], "true");
  const everything = JSON.stringify([url, opts.headers, opts.body ?? null, opts.method ?? "GET"]);
  assert.ok(!everything.includes(pw), "the password must not appear in the request");
  assert.ok(!everything.toUpperCase().includes(sha1(pw).slice(5)), "the hash suffix must not appear in the request");
  assert.ok(!opts.body, "a GET with no body");
});

test("failure modes all fail open as 'unchecked': network error, HTTP 500, 429, and a timeout", async () => {
  assert.deepEqual(await checkPasswordBreached("whatever long password", { fetchImpl: fakeFetch(() => { throw new TypeError("Failed to fetch"); }) }), { status: "unchecked" });
  assert.deepEqual(await checkPasswordBreached("whatever long password", { fetchImpl: fakeFetch(() => ({ ok: false, status: 500, text: async () => "" })) }), { status: "unchecked" });
  assert.deepEqual(await checkPasswordBreached("whatever long password", { fetchImpl: fakeFetch(() => ({ ok: false, status: 429, text: async () => "" })) }), { status: "unchecked" });
  const hang = fakeFetch((_u, o) => new Promise((_res, rej) => o.signal.addEventListener("abort", () => rej(new Error("aborted")))));
  assert.deepEqual(await checkPasswordBreached("whatever long password", { fetchImpl: hang, timeoutMs: 20 }), { status: "unchecked" });
});

test("no Web Crypto available -> unchecked, and no request is made", async () => {
  const f = fakeFetch(() => ok(""));
  const noCrypto = new Function("globalThis", `${m[0].replace(/^export /, "")}; return checkPasswordBreached;`)({ ...globalThis, crypto: undefined, fetch: f });
  assert.deepEqual(await noCrypto("whatever long password", { fetchImpl: f }), { status: "unchecked" });
  assert.equal(f.calls.length, 0);
});

// ---- the two pages, with the real helper and a mocked fetch ----
const PAGES = [
  { name: "invite-password.html", file: "../../tracker/invite-password.html", form: "setPasswordForm", event: "SIGNED_IN", url: "https://example.com/invite-password.html?t=" + "a".repeat(64) },
  { name: "reset-password.html", file: "../../tracker/reset-password.html", form: "resetForm", event: "PASSWORD_RECOVERY", url: "https://example.com/reset-password.html" },
];

async function openWith(page, fetchImpl) {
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
    __url: page.url, supabase,
    checkPasswordBreached: (pw) => checkPasswordBreached(pw, { fetchImpl }),
    showError: (el, err) => { el.textContent = (err && err.message) || String(err); el.style.display = "block"; },
    clearError: (el) => { el.textContent = ""; el.style.display = "none"; },
    getParam: (n) => (n === "t" ? "a".repeat(64) : null),
  });
  await wait(100);
  return { document, updates };
}
async function submit(document, form, pw) {
  document.getElementById("password").value = pw;
  document.getElementById("confirmPassword").value = pw;
  fireEvent(document.getElementById(form), "submit");
  await wait(60);
}

for (const page of PAGES) {
  test(`${page.name}: a breached password is blocked and never sent to Supabase`, async () => {
    const pw = "Password12345!";
    const { document, updates } = await openWith(page, fakeFetch(() => ok(rangeBody(pw, 100))));
    await submit(document, page.form, pw);
    assert.equal(updates.length, 0);
    assert.match(document.getElementById("errorBox").textContent, /known data breach/);
    assert.equal(document.getElementById("submitBtn").disabled, false, "the button is usable again so a different password can be tried");
  });

  test(`${page.name}: a password not in the list goes through to updateUser`, async () => {
    const pw = "an unusual four word phrase";
    const { document, updates } = await openWith(page, fakeFetch(() => ok(rangeBody(pw, 0, { includeMatch: false }))));
    await submit(document, page.form, pw);
    assert.deepEqual(updates, [pw]);
  });

  test(`${page.name}: when the check can't run, the first press shows a warning, the second press goes through (fail open)`, async () => {
    const pw = "an unusual four word phrase";
    const { document, updates } = await openWith(page, fakeFetch(() => { throw new TypeError("Failed to fetch"); }));
    await submit(document, page.form, pw);
    assert.equal(updates.length, 0, "not saved on the first press");
    assert.match(document.getElementById("errorBox").textContent, /couldn't check this password/);
    await submit(document, page.form, pw);
    assert.deepEqual(updates, [pw], "saved on the second press");
  });

  test(`${page.name}: the unchecked warning is per password — changing it triggers a fresh check`, async () => {
    let n = 0;
    const { document, updates } = await openWith(page, fakeFetch(() => { n++; throw new TypeError("offline"); }));
    await submit(document, page.form, "first long passphrase here");
    await submit(document, page.form, "second long passphrase here");
    assert.equal(updates.length, 0);
    assert.equal(n, 2);
  });

  test(`${page.name}: a too-short password is rejected before any request to the breach API`, async () => {
    const f = fakeFetch(() => ok(""));
    const { document } = await openWith(page, f);
    await submit(document, page.form, "short");
    assert.equal(f.calls.length, 0);
  });
}

test("_headers: the /tracker/* connect-src allows api.pwnedpasswords.com, and the public-page policy does not", () => {
  const h = fs.readFileSync(new URL("../../_headers", import.meta.url).pathname, "utf8");
  const trackerBlock = h.slice(h.indexOf("\n/tracker/*\n"));
  assert.match(trackerBlock.match(/connect-src[^;]*/)[0], /https:\/\/api\.pwnedpasswords\.com/);
  const publicBlock = h.slice(0, h.indexOf("\n/tracker/*\n"));
  assert.ok(!publicBlock.includes("pwnedpasswords"));
});
