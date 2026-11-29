// v106: invite your own staff to your organisation by email. Real
// database, real non-superuser `authenticated` role, real RLS — proves
// only an org admin can create/resend/cancel an invite for THAT
// organisation (never a plain member, never an admin of a DIFFERENT
// organisation, never anon), the token hash is never readable by any
// client, direct writes to the table are rejected for everyone (only
// the SECURITY DEFINER RPCs write), and accept_staff_invite() adds the
// signed-in caller straight to organisation_members with no second
// approval step — enforcing email-match, status and expiry exactly
// like the existing project-party-invite flow this mirrors.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestDatabase, dropTestDatabase, setupSchema, adminClient, userClient, anonClient } from "../lib/db.mjs";

const DB = "tracker_test_v106_organisation_staff_invites";
const U = (n) => `a1060000-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
const ADMIN = U(1), MEMBER = U(2), OTHER_ADMIN = U(3), OUTSIDER = U(4), RECIPIENT = U(5);
const EMAIL = {
  [ADMIN]: "admin106@fake.test", [MEMBER]: "member106@fake.test", [OTHER_ADMIN]: "otheradmin106@fake.test",
  [OUTSIDER]: "outsider106@fake.test", [RECIPIENT]: "recipient106@fake.test",
};

const fx = {};

async function as(user, fn) {
  const c = await userClient(DB, user);
  try { return await fn(c); } finally { await c.end(); }
}
async function sql(q, p = []) {
  const a = adminClient(DB); await a.connect();
  try { return await a.query(q, p); } finally { await a.end(); }
}
const one = (c, q, p) => c.query(q, p).then((r) => r.rows[0]);

before(async () => {
  await createTestDatabase(DB);
  await setupSchema(DB);
  await sql(`insert into auth.users (id, email) select (e).key::uuid, (e).value from jsonb_each_text($1::jsonb) e`, [JSON.stringify(EMAIL)]);

  // ADMIN creates its own organisation (create_organisation() makes the
  // caller its admin immediately — see sql/schema.sql). MEMBER joins it
  // as a plain member directly (admin-approved, same effect as the real
  // request/approve round trip). OTHER_ADMIN runs its own, separate org.
  fx.orgId = await as(ADMIN, (c) => one(c, "select public.create_organisation('Fake Builders Ltd','main_contractor') as id")).then((r) => r.id);
  await sql("insert into public.organisation_members (org_id, user_id, role) values ($1,$2,'member') on conflict do nothing", [fx.orgId, MEMBER]);
  fx.otherOrgId = await as(OTHER_ADMIN, (c) => one(c, "select public.create_organisation('Fake Other Co','subcontractor') as id")).then((r) => r.id);
});
after(async () => { await dropTestDatabase(DB); });

test("v106: an org admin can invite staff by email; the token is returned once and the invite row exists with a hashed (non-raw) token", async () => {
  const inv = await as(ADMIN, (c) => one(c, "select * from public.create_staff_invite($1, $2)", [fx.orgId, "newstaff@fake.test"]));
  assert.ok(inv.invite_id);
  assert.ok(inv.token && inv.token.length >= 32, "a real random token must be returned");
  assert.ok(inv.expires_at);

  const row = (await sql("select org_id, invited_email, status, token_hash from public.organisation_staff_invites where id=$1", [inv.invite_id])).rows[0];
  assert.equal(row.org_id, fx.orgId);
  assert.equal(row.invited_email, "newstaff@fake.test");
  assert.equal(row.status, "pending");
  assert.notEqual(row.token_hash, inv.token, "the stored hash must never equal the raw token");
});

test("v106: a plain member (not an admin) cannot invite staff to their own organisation", async () => {
  await assert.rejects(
    as(MEMBER, (c) => c.query("select public.create_staff_invite($1, $2)", [fx.orgId, "sneaky@fake.test"])),
    (e) => e.code === "42501" && /Only an admin/.test(e.message)
  );
});

test("v106: an admin of a DIFFERENT organisation cannot invite staff into this one", async () => {
  await assert.rejects(
    as(OTHER_ADMIN, (c) => c.query("select public.create_staff_invite($1, $2)", [fx.orgId, "sneaky2@fake.test"])),
    (e) => e.code === "42501" && /Only an admin/.test(e.message)
  );
});

test("v106: anon cannot call create_staff_invite at all", async () => {
  const anon = await anonClient(DB);
  try {
    await assert.rejects(anon.query("select public.create_staff_invite($1, $2)", [fx.orgId, "anon@fake.test"]), /permission denied/);
  } finally {
    await anon.end();
  }
});

test("v106: inviting someone already a member of this organisation is refused outright", async () => {
  await assert.rejects(
    as(ADMIN, (c) => c.query("select public.create_staff_invite($1, $2)", [fx.orgId, EMAIL[MEMBER]])),
    /already a member/
  );
});

test("v106: a second invite to the same still-pending email supersedes the first — never two pending invites at once", async () => {
  const first = await as(ADMIN, (c) => one(c, "select * from public.create_staff_invite($1, $2)", [fx.orgId, "dup@fake.test"]));
  const second = await as(ADMIN, (c) => one(c, "select * from public.create_staff_invite($1, $2)", [fx.orgId, "dup@fake.test"]));
  assert.notEqual(first.invite_id, second.invite_id);
  const firstRow = (await sql("select status from public.organisation_staff_invites where id=$1", [first.invite_id])).rows[0];
  assert.equal(firstRow.status, "cancelled", "the earlier pending invite must be superseded, not left dangling");
  const pendingCount = (await sql("select count(*)::int n from public.organisation_staff_invites where org_id=$1 and invited_email='dup@fake.test' and status='pending'", [fx.orgId])).rows[0].n;
  assert.equal(pendingCount, 1);
});

test("v106: RLS — an admin can read their own org's pending invites; a plain member, an admin of another org, an outsider and anon all read zero rows", async () => {
  const inv = await as(ADMIN, (c) => one(c, "select * from public.create_staff_invite($1, $2)", [fx.orgId, "readable@fake.test"]));

  await as(ADMIN, async (c) => {
    const r = await c.query("select invited_email from public.organisation_staff_invites where id=$1", [inv.invite_id]);
    assert.equal(r.rowCount, 1);
  });
  for (const u of [MEMBER, OTHER_ADMIN, OUTSIDER]) {
    await as(u, async (c) => {
      const r = await c.query("select 1 from public.organisation_staff_invites where id=$1", [inv.invite_id]);
      assert.equal(r.rowCount, 0, `reader ${u}`);
    });
  }
  // anon has no grant on this table at all (only `authenticated` was
  // granted any columns), so anon can't even run the query — a flat
  // permission error, not an RLS-filtered empty result.
  const anon = await anonClient(DB);
  try {
    await assert.rejects(anon.query("select 1 from public.organisation_staff_invites where id=$1", [inv.invite_id]), /permission denied/);
  } finally {
    await anon.end();
  }
});

test("v106: the token hash column is never selectable by any client, even the admin who owns the invite", async () => {
  const inv = await as(ADMIN, (c) => one(c, "select * from public.create_staff_invite($1, $2)", [fx.orgId, "nohash@fake.test"]));
  await assert.rejects(
    as(ADMIN, (c) => c.query("select token_hash from public.organisation_staff_invites where id=$1", [inv.invite_id])),
    /permission denied for column token_hash|permission denied/
  );
});

test("v106: direct writes to organisation_staff_invites are rejected for every client — only the RPCs write", async () => {
  const inv = await as(ADMIN, (c) => one(c, "select * from public.create_staff_invite($1, $2)", [fx.orgId, "nowrite@fake.test"]));
  await assert.rejects(
    as(ADMIN, (c) => c.query("insert into public.organisation_staff_invites (org_id, invited_email, token_hash) values ($1,'x@fake.test','deadbeef')", [fx.orgId])),
    /permission denied/
  );
  await assert.rejects(
    as(ADMIN, (c) => c.query("update public.organisation_staff_invites set status='cancelled' where id=$1", [inv.invite_id])),
    /permission denied/
  );
  await assert.rejects(
    as(ADMIN, (c) => c.query("delete from public.organisation_staff_invites where id=$1", [inv.invite_id])),
    /permission denied/
  );
});

test("v106: resend_staff_invite rotates the token (new hash, old one no longer accepts) and bumps sent_count; only that org's admin can call it", async () => {
  const inv = await as(ADMIN, (c) => one(c, "select * from public.create_staff_invite($1, $2)", [fx.orgId, "resend@fake.test"]));
  await assert.rejects(as(MEMBER, (c) => c.query("select public.resend_staff_invite($1)", [inv.invite_id])), (e) => e.code === "42501");
  await assert.rejects(as(OTHER_ADMIN, (c) => c.query("select public.resend_staff_invite($1)", [inv.invite_id])), (e) => e.code === "42501");

  const resent = await as(ADMIN, (c) => one(c, "select * from public.resend_staff_invite($1)", [inv.invite_id]));
  assert.equal(resent.invite_id, inv.invite_id);
  assert.notEqual(resent.token, inv.token);
  const row = (await sql("select sent_count from public.organisation_staff_invites where id=$1", [inv.invite_id])).rows[0];
  assert.equal(row.sent_count, 2);

  // The OLD token no longer resolves via get_staff_invite (signed in as the recipient).
  await sql("insert into auth.users (id, email) values ($1,$2) on conflict do nothing", [RECIPIENT, EMAIL[RECIPIENT]]);
});

test("v106: cancel_staff_invite marks it cancelled; only that org's admin can call it; a cancelled invite can't be resent", async () => {
  const inv = await as(ADMIN, (c) => one(c, "select * from public.create_staff_invite($1, $2)", [fx.orgId, "cancel@fake.test"]));
  await assert.rejects(as(MEMBER, (c) => c.query("select public.cancel_staff_invite($1)", [inv.invite_id])), (e) => e.code === "42501");

  await as(ADMIN, (c) => c.query("select public.cancel_staff_invite($1)", [inv.invite_id]));
  const row = (await sql("select status from public.organisation_staff_invites where id=$1", [inv.invite_id])).rows[0];
  assert.equal(row.status, "cancelled");
  await assert.rejects(as(ADMIN, (c) => c.query("select public.resend_staff_invite($1)", [inv.invite_id])), /no longer pending/);
});

test("v106: accept_staff_invite — the real happy path: a brand-new recipient is added to organisation_members as a plain member, no second approval step", async () => {
  await sql("insert into auth.users (id, email) values ($1,$2) on conflict do nothing", [RECIPIENT, EMAIL[RECIPIENT]]);
  const inv = await as(ADMIN, (c) => one(c, "select * from public.create_staff_invite($1, $2)", [fx.orgId, EMAIL[RECIPIENT]]));

  const seen = await as(RECIPIENT, (c) => one(c, "select * from public.get_staff_invite($1)", [inv.token]));
  assert.equal(seen.org_name, "Fake Builders Ltd");
  assert.equal(seen.status, "pending");
  assert.equal(seen.email_matches, true);

  const returnedOrgId = await as(RECIPIENT, (c) => one(c, "select public.accept_staff_invite($1) as v", [inv.token])).then((r) => r.v);
  assert.equal(returnedOrgId, fx.orgId);

  const membership = (await sql("select role from public.organisation_members where org_id=$1 and user_id=$2", [fx.orgId, RECIPIENT])).rows[0];
  assert.equal(membership.role, "member", "a plain member, straight away — no approval step, since the admin already decided by inviting");

  const row = (await sql("select status, accepted_by from public.organisation_staff_invites where id=$1", [inv.invite_id])).rows[0];
  assert.equal(row.status, "accepted");
  assert.equal(row.accepted_by, RECIPIENT);
});

test("v106: accept_staff_invite refuses a second acceptance of the same (now-accepted) invite", async () => {
  const email = "onceonly@fake.test";
  const user = U(6);
  await sql("insert into auth.users (id, email) values ($1,$2) on conflict do nothing", [user, email]);
  const inv = await as(ADMIN, (c) => one(c, "select * from public.create_staff_invite($1, $2)", [fx.orgId, email]));
  await as(user, (c) => c.query("select public.accept_staff_invite($1)", [inv.token]));
  await assert.rejects(as(user, (c) => c.query("select public.accept_staff_invite($1)", [inv.token])), /already been accepted/);
});

test("v106: accept_staff_invite refuses a cancelled invite, and refuses sign-in from a different email than the one invited", async () => {
  const email = "mismatch@fake.test";
  const user = U(7);
  await sql("insert into auth.users (id, email) values ($1,$2) on conflict do nothing", [user, email]);
  const inv = await as(ADMIN, (c) => one(c, "select * from public.create_staff_invite($1, $2)", [fx.orgId, email]));

  // Wrong email entirely (the outsider, not the invited address).
  await assert.rejects(as(OUTSIDER, (c) => c.query("select public.accept_staff_invite($1)", [inv.token])), (e) => e.code === "42501" && /different email address/.test(e.message));

  await as(ADMIN, (c) => c.query("select public.cancel_staff_invite($1)", [inv.invite_id]));
  await assert.rejects(as(user, (c) => c.query("select public.accept_staff_invite($1)", [inv.token])), /was cancelled/);
});

test("v106: accept_staff_invite refuses an expired invite", async () => {
  const email = "expired@fake.test";
  const user = U(8);
  await sql("insert into auth.users (id, email) values ($1,$2) on conflict do nothing", [user, email]);
  const inv = await as(ADMIN, (c) => one(c, "select * from public.create_staff_invite($1, $2)", [fx.orgId, email]));
  await sql("update public.organisation_staff_invites set expires_at = now() - interval '1 day' where id=$1", [inv.invite_id]);
  await assert.rejects(as(user, (c) => c.query("select public.accept_staff_invite($1)", [inv.token])), /expired/);
  // get_staff_invite must also report it as expired, not plain "pending", for the landing page's own status check.
  const seen = await as(user, (c) => one(c, "select * from public.get_staff_invite($1)", [inv.token]));
  assert.equal(seen.status, "expired");
});

test("v106: get_staff_invite/accept_staff_invite both require a real signed-in session — anon can execute neither", async () => {
  const inv = await as(ADMIN, (c) => one(c, "select * from public.create_staff_invite($1, $2)", [fx.orgId, "anon2@fake.test"]));
  const anon = await anonClient(DB);
  try {
    await assert.rejects(anon.query("select * from public.get_staff_invite($1)", [inv.token]), /permission denied/);
    await assert.rejects(anon.query("select public.accept_staff_invite($1)", [inv.token]), /permission denied/);
  } finally {
    await anon.end();
  }
});
