// v113: drawings.storey accepts Third (TF) and Fourth (4F) floor as
// well as Ground, First and Second, and still refuses anything else.
// Real database, real non-superuser `authenticated` role, real RLS.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestDatabase, dropTestDatabase, setupSchema, adminClient, userClient } from "../lib/db.mjs";

const DB = "tracker_test_v113_drawing_storeys";
const OWNER = "a1130000-0000-0000-0000-000000000001";
const fx = {};

before(async () => {
  await createTestDatabase(DB);
  await setupSchema(DB);
  const admin = adminClient(DB);
  await admin.connect();
  await admin.query(`insert into auth.users (id, email) values ($1,'v113owner@example.com')`, [OWNER]);
  await admin.end();

  const owner = await userClient(DB, OWNER);
  fx.org = (await owner.query("select public.create_organisation('V113 Org', 'main_contractor') as id")).rows[0].id;
  fx.proj = (await owner.query("insert into public.projects (name, org_id, created_by) values ('V113 Site', $1, $2) returning id", [fx.org, OWNER])).rows[0].id;
  fx.plot = (await owner.query("insert into public.plots (project_id, plot_number, created_by) values ($1,'V113-P1',$2) returning id", [fx.proj, OWNER])).rows[0].id;
  fx.block = (await owner.query("insert into public.blocks (project_id, block_name, created_by) values ($1,'V113-B1',$2) returning id", [fx.proj, OWNER])).rows[0].id;
  await owner.end();
});

after(async () => {
  await dropTestDatabase(DB);
});

test("an editor can insert TF and 4F drawings for a plot and a block; a bogus storey is refused", async () => {
  const owner = await userClient(DB, OWNER);
  try {
    for (const storey of ["TF", "4F"]) {
      const plot = (await owner.query(
        "insert into public.drawings (project_id, scope, plot_id, storey, title) values ($1,'plot_storey',$2,$3,$4) returning id, storey",
        [fx.proj, fx.plot, storey, `Plot ${storey}`]
      )).rows[0];
      assert.equal(plot.storey, storey, `plot ${storey} must be accepted`);
      const block = (await owner.query(
        "insert into public.drawings (project_id, scope, block_id, storey, title) values ($1,'block_storey',$2,$3,$4) returning id, storey",
        [fx.proj, fx.block, storey, `Block ${storey}`]
      )).rows[0];
      assert.equal(block.storey, storey, `block ${storey} must be accepted`);
    }
    await assert.rejects(
      owner.query("insert into public.drawings (project_id, scope, plot_id, storey, title) values ($1,'plot_storey',$2,'XF','nope')", [fx.proj, fx.plot]),
      /drawings_storey_check|check/i,
      "a storey outside GF/FF/SF/TF/4F is refused"
    );
  } finally {
    await owner.end();
  }
});
