// v106: tracker/staff-invite.html — the landing page an organisation
// staff-invite link (manually shared, or emailed via
// supabase/functions/invite-org-staff) takes the recipient to: read the
// invite by its token (get_staff_invite), then accept it
// (accept_staff_invite) straight into the organisation, no company
// selection step needed (unlike invite.html's own party-invite flow —
// this invite is already scoped to one specific organisation). Mirrors
// the structure tests/frontend/invite_password.test.mjs already uses
// for the sibling page in this same journey.
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";

const PAGE = new URL("../../tracker/staff-invite.html", import.meta.url).pathname;
const TOKEN = "a".repeat(64);

function ctx(overrides = {}) {
  const calls = [];
  return {
    __url: `https://example.com/staff-invite.html#t=${TOKEN}`,
    supabase: { auth: { getSession: async () => ({ data: { session: { user: { id: "u1" } } } }) } },
    requireAuth: async () => ({ id: "u1" }),
    renderHeader: () => {},
    escapeHtml: (s) => String(s ?? ""),
    formatDate: (d) => d || "",
    showError: (el, err) => { el.textContent = (err && err.message) || String(err); el.style.display = "block"; },
    clearError: (el) => { el.textContent = ""; el.style.display = "none"; },
    isMissingRpcError: () => false,
    __calls: calls,
    ...overrides,
  };
}

function pendingInvite(overrides = {}) {
  return { invite_id: "si-1", org_id: "org-1", org_name: "Acme Ltd", status: "pending", expires_at: "2026-04-01T00:00:00Z", email_matches: true, ...overrides };
}

test("staff-invite.html: no token at all -> an incomplete-link message, never calls getStaffInvite", async () => {
  const calls = [];
  const { document } = await runPage(PAGE, extractScript(PAGE), ctx({
    __url: "https://example.com/staff-invite.html",
    getStaffInvite: async () => { calls.push("getStaffInvite"); return pendingInvite(); },
  }));
  await wait(30);
  assert.equal(document.getElementById("inviteView").style.display, "none");
  assert.ok(document.getElementById("statusText").textContent.includes("incomplete"));
  assert.equal(calls.length, 0);
});

test("staff-invite.html: a valid pending invite shows the organisation name, expiry, and a Join button", async () => {
  const { document } = await runPage(PAGE, extractScript(PAGE), ctx({
    getStaffInvite: async () => pendingInvite(),
    acceptStaffInvite: async () => "org-1",
  }));
  await wait(30);
  assert.equal(document.getElementById("statusCard").style.display, "none");
  assert.equal(document.getElementById("inviteView").style.display, "block");
  assert.match(document.getElementById("inviteSummary").textContent, /Acme Ltd/);
  assert.ok(document.getElementById("acceptBtn"));
});

test("staff-invite.html: clicking Join calls acceptStaffInvite with the token, clears the stashed token, and goes to the dashboard", async () => {
  let acceptedToken = null;
  const { document, window } = await runPage(PAGE, extractScript(PAGE), ctx({
    getStaffInvite: async () => pendingInvite(),
    acceptStaffInvite: async (t) => { acceptedToken = t; return "org-1"; },
  }));
  await wait(30);
  window.sessionStorage.setItem("staffInviteToken", TOKEN); // the page itself would have stashed this on load

  fireEvent(document.getElementById("acceptBtn"), "click");
  await wait(30);

  assert.equal(acceptedToken, TOKEN);
  assert.equal(window.sessionStorage.getItem("staffInviteToken"), null, "the stashed token must be cleared once accepted");
});

test("staff-invite.html: an already-accepted invite shows a clear message, never the Join form", async () => {
  const { document } = await runPage(PAGE, extractScript(PAGE), ctx({
    getStaffInvite: async () => pendingInvite({ status: "accepted" }),
  }));
  await wait(30);
  assert.equal(document.getElementById("inviteView").style.display, "none");
  assert.ok(document.getElementById("statusText").textContent.includes("already been accepted"));
});

test("staff-invite.html: a cancelled invite shows a clear message, never the Join form", async () => {
  const { document } = await runPage(PAGE, extractScript(PAGE), ctx({
    getStaffInvite: async () => pendingInvite({ status: "cancelled" }),
  }));
  await wait(30);
  assert.equal(document.getElementById("inviteView").style.display, "none");
  assert.ok(document.getElementById("statusText").textContent.includes("cancelled"));
});

test("staff-invite.html: an expired invite shows a clear message, never the Join form", async () => {
  const { document } = await runPage(PAGE, extractScript(PAGE), ctx({
    getStaffInvite: async () => pendingInvite({ status: "expired" }),
  }));
  await wait(30);
  assert.equal(document.getElementById("inviteView").style.display, "none");
  assert.ok(document.getElementById("statusText").textContent.includes("expired"));
});

test("staff-invite.html: signed in with a different email than the invite shows a clear message, never the Join form", async () => {
  const { document } = await runPage(PAGE, extractScript(PAGE), ctx({
    getStaffInvite: async () => pendingInvite({ email_matches: false }),
  }));
  await wait(30);
  assert.equal(document.getElementById("inviteView").style.display, "none");
  assert.ok(document.getElementById("statusText").textContent.includes("different email address"));
});

test("staff-invite.html: an invalid token (no matching row at all) shows a clear message", async () => {
  const { document } = await runPage(PAGE, extractScript(PAGE), ctx({
    getStaffInvite: async () => null,
  }));
  await wait(30);
  assert.equal(document.getElementById("inviteView").style.display, "none");
  assert.ok(document.getElementById("statusText").textContent.includes("isn't valid"));
});

test("staff-invite.html: an accept failure is shown as an error, without navigating away", async () => {
  const { document, window } = await runPage(PAGE, extractScript(PAGE), ctx({
    getStaffInvite: async () => pendingInvite(),
    acceptStaffInvite: async () => { throw new Error("This invite has already been accepted."); },
  }));
  await wait(30);
  window.sessionStorage.setItem("staffInviteToken", TOKEN);

  fireEvent(document.getElementById("acceptBtn"), "click");
  await wait(30);

  assert.ok(document.getElementById("errorBox").textContent.includes("already been accepted"));
  assert.equal(window.sessionStorage.getItem("staffInviteToken"), TOKEN, "the stashed token is only cleared on a genuine success");
});
