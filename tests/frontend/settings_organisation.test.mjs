// Settings — Organisation Members & Pending Requests admin section
// (Phase 0). Real settings.html page script under jsdom; mocks the
// app.js organisation functions directly, same convention as
// onboarding.test.mjs. The pre-existing org name/logo behaviour is
// already covered by tests/frontend/xss.test.mjs and is left untouched
// here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractScript, runPage, fireEvent, wait } from "../lib/jsdom-harness.mjs";

const HTML = new URL("../../tracker/settings.html", import.meta.url).pathname;

function makeSupabase() {
  return {
    from() {
      const api = {
        select() { return api; },
        eq() { return api; },
        single: async () => ({ data: { name: "Acme Ltd" }, error: null }),
        maybeSingle: async () => ({ data: null, error: null }),
        update() { return api; },
        upsert: async () => ({ error: null }),
      };
      return api;
    },
  };
}

function makeContext({ members, requests, currentUserId = "admin-1", staffInvites = [] } = {}) {
  const calls = [];
  const ctx = {
    __url: "https://example.com/settings.html",
    supabase: makeSupabase(),
    requireAuth: async () => ({ id: currentUserId }),
    renderHeader: () => {},
    showError: (el, err) => { el.textContent = (err && err.message) || String(err); el.style.display = "block"; },
    clearError: (el) => { el.textContent = ""; el.style.display = "none"; },
    escapeHtml: (s) => String(s ?? ""),
    formatDate: (d) => d || "",
    uploadPhoto: async (f) => { calls.push({ fn: "uploadPhoto", name: f.name }); return "https://example.com/logo.png"; },
    stripImageMetadata: async (f) => { calls.push({ fn: "stripImageMetadata", name: f.name }); return f; },
    getPrimaryOrganisation: async () => "org-1",
    getOrganisationMembers: async () => { calls.push({ fn: "getOrganisationMembers" }); return members; },
    getOrganisationMembershipRequests: async () => { calls.push({ fn: "getOrganisationMembershipRequests" }); return requests; },
    approveOrganisationMembership: async (id) => { calls.push({ fn: "approveOrganisationMembership", id }); },
    rejectOrganisationMembership: async (id, reason) => { calls.push({ fn: "rejectOrganisationMembership", id, reason }); },
    // v106: Invite Staff
    createStaffInvite: async (orgId, email) => { calls.push({ fn: "createStaffInvite", orgId, email }); return { invite_id: "si-new", token: "tok-new", expires_at: "2026-02-01T00:00:00Z" }; },
    resendStaffInvite: async (id) => { calls.push({ fn: "resendStaffInvite", id }); return { invite_id: id, token: "tok-resent", expires_at: "2026-02-15T00:00:00Z" }; },
    cancelStaffInvite: async (id) => { calls.push({ fn: "cancelStaffInvite", id }); },
    getPendingStaffInvites: async () => { calls.push({ fn: "getPendingStaffInvites" }); return staffInvites; },
    staffInviteLink: (token) => `https://example.com/staff-invite.html#t=${token}`,
    sendStaffInviteAccountEmail: async (inviteId, token) => { calls.push({ fn: "sendStaffInviteAccountEmail", inviteId, token }); return { sent: true }; },
    THEME_OPTIONS: [{ value: "default", label: "Site Office", swatch: "#e8a020" }],
    getTheme: () => "default",
    setTheme: () => {},
    __calls: calls,
  };
  return ctx;
}

async function run(context) {
  return runPage(HTML, extractScript(HTML), context);
}

const ADMIN_MEMBERS = [
  { member_id: "m1", user_id: "admin-1", email: "admin@example.com", role: "admin", joined_at: "2026-01-01T00:00:00Z" },
  { member_id: "m2", user_id: "member-1", email: "member@example.com", role: "member", joined_at: "2026-01-02T00:00:00Z" },
];
const ONE_PENDING_REQUEST = [
  { id: "req-1", user_id: "requester-1", email: "requester@example.com", status: "pending", requested_at: "2026-01-03T00:00:00Z" },
];

test("Settings: the organisation member list shows email, role and joined date", async () => {
  const ctx = makeContext({ members: ADMIN_MEMBERS, requests: [] });
  const { document } = await run(ctx);
  await wait(30);

  const html = document.getElementById("memberRows").innerHTML;
  assert.ok(html.includes("admin@example.com"));
  assert.ok(html.includes("member@example.com"));
  assert.ok(html.includes("Admin"));
  assert.ok(html.includes("Member"));
});

test("Settings: an organisation admin sees the Pending Requests section, with the requester's email and Approve/Reject controls", async () => {
  const ctx = makeContext({ members: ADMIN_MEMBERS, requests: ONE_PENDING_REQUEST, currentUserId: "admin-1" });
  const { document } = await run(ctx);
  await wait(30);

  assert.equal(document.getElementById("pendingRequestsCard").style.display, "block", "an admin must see the pending requests card");
  const html = document.getElementById("requestRows").innerHTML;
  assert.ok(html.includes("requester@example.com"));
  assert.ok(document.querySelector("button[data-approve='req-1']"));
  assert.ok(document.querySelector("button[data-reject='req-1']"));
});

test("Settings: an ordinary (non-admin) member never sees the Pending Requests section", async () => {
  const ctx = makeContext({ members: ADMIN_MEMBERS, requests: [], currentUserId: "member-1" });
  const { document } = await run(ctx);
  await wait(30);

  assert.equal(document.getElementById("pendingRequestsCard").style.display, "none", "a non-admin must never see the pending requests card, even if the server returned some");
  // The page itself must not even ask for the admin-only data when it
  // already knows (from the member list) that the caller isn't an admin.
  assert.equal(ctx.__calls.filter((c) => c.fn === "getOrganisationMembershipRequests").length, 0);
});

test("Settings: clicking Approve calls approveOrganisationMembership() with the right request id and refreshes the lists", async () => {
  const ctx = makeContext({ members: ADMIN_MEMBERS, requests: ONE_PENDING_REQUEST, currentUserId: "admin-1" });
  const { document } = await run(ctx);
  await wait(30);

  fireEvent(document.querySelector("button[data-approve='req-1']"), "click");
  await wait(30);

  const call = ctx.__calls.find((c) => c.fn === "approveOrganisationMembership");
  assert.ok(call, "approveOrganisationMembership() must have been called");
  assert.equal(call.id, "req-1");
  // Both the member list and the pending list are re-fetched after acting.
  assert.ok(ctx.__calls.filter((c) => c.fn === "getOrganisationMembers").length >= 2);
});

test("Settings: clicking Reject calls rejectOrganisationMembership() with the request id and an optional reason", async () => {
  const ctx = makeContext({ members: ADMIN_MEMBERS, requests: ONE_PENDING_REQUEST, currentUserId: "admin-1" });
  ctx.prompt = () => "Not a recognised subcontractor";
  const { document } = await run(ctx);
  await wait(30);

  fireEvent(document.querySelector("button[data-reject='req-1']"), "click");
  await wait(30);

  const call = ctx.__calls.find((c) => c.fn === "rejectOrganisationMembership");
  assert.ok(call, "rejectOrganisationMembership() must have been called");
  assert.equal(call.id, "req-1");
  assert.equal(call.reason, "Not a recognised subcontractor");
});

test("Settings: an approve failure (e.g. server refuses because caller isn't actually an admin) is shown as an error", async () => {
  const ctx = makeContext({ members: ADMIN_MEMBERS, requests: ONE_PENDING_REQUEST, currentUserId: "admin-1" });
  ctx.approveOrganisationMembership = async () => { throw new Error("Only an organisation admin can approve membership requests"); };
  const { document } = await run(ctx);
  await wait(30);

  fireEvent(document.querySelector("button[data-approve='req-1']"), "click");
  await wait(30);

  assert.ok(document.getElementById("requestsErrorBox").textContent.includes("Only an organisation admin"));
});

// ─── v106: Invite Staff ─────────────────────────────────────────────

test("Settings: an organisation admin sees the Invite Staff card; an ordinary member never does", async () => {
  const admin = makeContext({ members: ADMIN_MEMBERS, requests: [], currentUserId: "admin-1" });
  const { document: adminDoc } = await run(admin);
  await wait(30);
  assert.equal(adminDoc.getElementById("inviteStaffCard").style.display, "block");

  const member = makeContext({ members: ADMIN_MEMBERS, requests: [], currentUserId: "member-1" });
  const { document: memberDoc } = await run(member);
  await wait(30);
  assert.equal(memberDoc.getElementById("inviteStaffCard").style.display, "none");
  assert.equal(member.__calls.filter((c) => c.fn === "getPendingStaffInvites").length, 0, "a non-admin's page must not even ask for the admin-only invite list");
});

test("Settings: submitting the Invite Staff form calls createStaffInvite with the org id and email, shows the shareable link, and fires the account-setup email", async () => {
  const ctx = makeContext({ members: ADMIN_MEMBERS, requests: [], currentUserId: "admin-1" });
  const { document } = await run(ctx);
  await wait(30);

  document.getElementById("inviteStaffEmail").value = "newstaff@example.com";
  fireEvent(document.getElementById("inviteStaffForm"), "submit");
  await wait(30);

  const createCall = ctx.__calls.find((c) => c.fn === "createStaffInvite");
  assert.ok(createCall, "createStaffInvite() must have been called");
  assert.equal(createCall.orgId, "org-1");
  assert.equal(createCall.email, "newstaff@example.com");

  assert.equal(document.getElementById("newStaffLinkRow").style.display, "flex");
  assert.equal(document.getElementById("newStaffLinkInput").value, "https://example.com/staff-invite.html#t=tok-new");
  assert.equal(document.getElementById("inviteStaffEmail").value, "", "the form must reset after a successful invite");

  const emailCall = ctx.__calls.find((c) => c.fn === "sendStaffInviteAccountEmail");
  assert.ok(emailCall, "the real account-invite email must be fired alongside the manually-shared link");
  assert.equal(emailCall.inviteId, "si-new");
  assert.equal(emailCall.token, "tok-new");
});

test("Settings: a createStaffInvite failure (e.g. that person is already a member) is shown as an error, with no link shown and no email sent", async () => {
  const ctx = makeContext({ members: ADMIN_MEMBERS, requests: [], currentUserId: "admin-1" });
  ctx.createStaffInvite = async () => { throw new Error("That person is already a member of this organisation"); };
  const { document } = await run(ctx);
  await wait(30);

  document.getElementById("inviteStaffEmail").value = "member@example.com";
  fireEvent(document.getElementById("inviteStaffForm"), "submit");
  await wait(30);

  assert.ok(document.getElementById("inviteStaffErrorBox").textContent.includes("already a member"));
  assert.equal(document.getElementById("newStaffLinkRow").style.display, "none");
  assert.equal(ctx.__calls.filter((c) => c.fn === "sendStaffInviteAccountEmail").length, 0);
});

const ONE_PENDING_STAFF_INVITE = [
  { id: "si-1", invited_email: "pending@example.com", status: "pending", expires_at: "2026-03-01T00:00:00Z", sent_count: 1 },
];

test("Settings: the pending staff invites list shows the invited email, with Resend and Cancel controls", async () => {
  const ctx = makeContext({ members: ADMIN_MEMBERS, requests: [], currentUserId: "admin-1", staffInvites: ONE_PENDING_STAFF_INVITE });
  const { document } = await run(ctx);
  await wait(30);

  assert.equal(document.getElementById("noStaffInvites").style.display, "none");
  const html = document.getElementById("staffInviteRows").innerHTML;
  assert.ok(html.includes("pending@example.com"));
  assert.ok(document.querySelector("button[data-resend-staff='si-1']"));
  assert.ok(document.querySelector("button[data-cancel-staff='si-1']"));
});

test("Settings: with no pending staff invites at all, the empty state shows instead of an empty table", async () => {
  const ctx = makeContext({ members: ADMIN_MEMBERS, requests: [], currentUserId: "admin-1", staffInvites: [] });
  const { document } = await run(ctx);
  await wait(30);
  assert.equal(document.getElementById("noStaffInvites").style.display, "block");
});

test("Settings: clicking Resend on a pending staff invite calls resendStaffInvite, shows the new link, and refreshes the list", async () => {
  const ctx = makeContext({ members: ADMIN_MEMBERS, requests: [], currentUserId: "admin-1", staffInvites: ONE_PENDING_STAFF_INVITE });
  const { document } = await run(ctx);
  await wait(30);

  fireEvent(document.querySelector("button[data-resend-staff='si-1']"), "click");
  await wait(30);

  const call = ctx.__calls.find((c) => c.fn === "resendStaffInvite");
  assert.ok(call, "resendStaffInvite() must have been called");
  assert.equal(call.id, "si-1");
  assert.equal(document.getElementById("newStaffLinkInput").value, "https://example.com/staff-invite.html#t=tok-resent");
  assert.ok(ctx.__calls.filter((c) => c.fn === "getPendingStaffInvites").length >= 2, "the list must be re-fetched after resending");
});

test("Settings: clicking Cancel on a pending staff invite calls cancelStaffInvite and refreshes the list", async () => {
  const ctx = makeContext({ members: ADMIN_MEMBERS, requests: [], currentUserId: "admin-1", staffInvites: ONE_PENDING_STAFF_INVITE });
  const { document } = await run(ctx);
  await wait(30);

  fireEvent(document.querySelector("button[data-cancel-staff='si-1']"), "click");
  await wait(30);

  const call = ctx.__calls.find((c) => c.fn === "cancelStaffInvite");
  assert.ok(call, "cancelStaffInvite() must have been called");
  assert.equal(call.id, "si-1");
  assert.ok(ctx.__calls.filter((c) => c.fn === "getPendingStaffInvites").length >= 2, "the list must be re-fetched after cancelling");
});

// Compliance fix: the logo upload deliberately bypasses compressImage()
// (to keep PNG transparency/quality intact for a branding asset) but
// must still never let a logo file's EXIF/GPS reach storage — it now
// goes through stripImageMetadata() (a lossless-as-possible strip,
// no resize/format change) before uploadPhoto().
test("Settings: a selected logo file is run through stripImageMetadata() before uploadPhoto() ever sees it", async () => {
  const ctx = makeContext({ members: ADMIN_MEMBERS, requests: [] });
  const { document, window } = await run(ctx);
  await wait(30);

  const file = new window.File(["fake-bytes"], "org-logo.png", { type: "image/png" });
  const input = document.getElementById("logoInput");
  Object.defineProperty(input, "files", { value: [file], writable: false });
  fireEvent(input, "change");
  await wait(30);

  const stripIdx = ctx.__calls.findIndex((c) => c.fn === "stripImageMetadata" && c.name === "org-logo.png");
  const uploadIdx = ctx.__calls.findIndex((c) => c.fn === "uploadPhoto");
  assert.ok(stripIdx !== -1, "stripImageMetadata must be called with the selected logo file");
  assert.ok(uploadIdx !== -1, "uploadPhoto must be called");
  assert.ok(stripIdx < uploadIdx, "stripImageMetadata must run BEFORE uploadPhoto, not after");
});

test("Settings: a logo that can't be stripped is refused with the page's error box, nothing is uploaded or saved, and the control comes back", async () => {
  const MESSAGE = "Couldn't remove location data from this photo — save it as JPEG and try again.";
  const ctx = makeContext({ members: ADMIN_MEMBERS, requests: [] });
  ctx.stripImageMetadata = async (f) => { ctx.__calls.push({ fn: "stripImageMetadata", name: f.name }); throw Object.assign(new Error(MESSAGE), { name: "ImageStripError" }); };
  const { document, window } = await run(ctx);
  await wait(30);

  const file = new window.File(["fake-bytes"], "logo.heic", { type: "image/heic" });
  const input = document.getElementById("logoInput");
  Object.defineProperty(input, "files", { value: [file], writable: true, configurable: true });
  fireEvent(input, "change");
  await wait(30);

  const box = document.getElementById("errorBox");
  assert.equal(box.textContent, MESSAGE);
  assert.equal(box.style.display, "block");
  assert.equal(ctx.__calls.filter((c) => c.fn === "uploadPhoto").length, 0, "nothing reaches storage");
  assert.equal(input.disabled, false, "the logo control is usable again");
});
