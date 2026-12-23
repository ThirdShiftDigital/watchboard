/**
 * Roster edits must stick: startup seeds never overwrite or delete officers,
 * and new officer ids are unique across all shifts. In-memory PGLite only.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { seedBoard, startApp } from "./harness.mjs";

let app;
let fns;

before(async () => {
  app = await startApp();
  await seedBoard(app);
  fns = await app.load("/src/lib/fns.ts");
});

after(async () => {
  await app?.close();
});

async function rerunSeeds() {
  const first = await app.load("/src/lib/first-shift-roster.ts");
  const second = await app.load("/src/lib/second-shift-roster.ts");
  const third = await app.load("/src/lib/third-shift-roster.ts");
  await first.seedFirstShiftRoster();
  await second.seedSecondShiftRoster();
  await third.seedThirdShiftRoster();
}

test("fresh DB gets the three September rosters once", async () => {
  const rows = await app.sql`select shift_id, count(*)::int as n from officers group by shift_id order by shift_id`;
  const by = Object.fromEntries(rows.map((r) => [r.shift_id, r.n]));
  // Fresh in-memory DB: the original shift keeps id 'default' (named "Watch").
  assert.equal(by["default"], 16);
  assert.equal(by["second-shift"], 16);
  assert.equal(by["third-shift"], 16);
  // The first-shift seed only acts when a shift is named "First Shift"; this
  // fresh DB keeps the original shift as "Watch", so only second/third mark.
  const marks = await app.sql`select key from schedule_meta where key like 'roster_seed_done:%' order by key`;
  assert.deepEqual(
    marks.map((m) => m.key),
    ["roster_seed_done:second-shift", "roster_seed_done:third-shift"],
  );
});

test("seeds leave edited RDOs alone and do not delete an added officer", async () => {
  const denson = (await app.sql`select id from officers where shift_id = 'second-shift' and unit = '206'`)[0];
  assert.ok(denson);
  await app.sql`update officers set rdo_days = '2,3', name = 'SGT J. DENSON EDITED' where id = ${denson.id}`;
  await app.sql`
    insert into officers (id, name, unit, rank_sort, role, hire_date, tmt, radio_num, rdo_days, default_zone, last_name, shift_id)
    values ('newhire209', 'A. NEWHIRE', '209', 209, 'deputy', null, false, null, '1,2', null, 'NEWHIRE', 'second-shift')
  `;
  await app.sql`update shifts set min_working = 7, effective_date = '2026-12-01' where id = 'second-shift'`;
  // Simulate a removed seeded officer on third shift: must not come back.
  await app.sql`delete from officers where shift_id = 'third-shift' and unit = '320'`;

  await rerunSeeds();
  await rerunSeeds();

  const d = (await app.sql`select rdo_days, name from officers where id = ${denson.id}`)[0];
  assert.equal(d.rdo_days, "2,3");
  assert.equal(d.name, "SGT J. DENSON EDITED");
  const added = await app.sql`select id from officers where id = 'newhire209'`;
  assert.equal(added.length, 1);
  const s = (await app.sql`select min_working, effective_date from shifts where id = 'second-shift'`)[0];
  assert.equal(Number(s.min_working), 7);
  assert.equal(s.effective_date, "2026-12-01");
  const gone = await app.sql`select id from officers where shift_id = 'third-shift' and unit = '320'`;
  assert.equal(gone.length, 0);
});

test("existing roster without a marker is marked, not re-seeded", async () => {
  await app.sql`delete from schedule_meta where key like 'roster_seed_done:%'`;
  await app.sql`delete from officers where shift_id = 'third-shift' and unit = '319'`;
  await rerunSeeds();
  const back = await app.sql`select id from officers where shift_id = 'third-shift' and unit = '319'`;
  assert.equal(back.length, 0, "a removed seeded officer must not be re-inserted on an existing roster");
  const added = await app.sql`select id from officers where id = 'newhire209'`;
  assert.equal(added.length, 1);
});

test("new officer id is unique across all shifts", async () => {
  // 'scott' exists on third shift. Adding J. SCOTT on second shift must not reuse it.
  const scott = (await app.sql`select shift_id from officers where id = 'scott'`)[0];
  assert.ok(scott && scott.shift_id !== "second-shift", "scott exists on another shift");
  const scottShift = scott.shift_id;
  const sql = app.sql;
  const res = await fns.insertOfficerWithFreeId(sql, {
    name: "J. SCOTT",
    unit: "216",
    lastName: "SCOTT",
    role: "deputy",
    hireDate: null,
    tmt: false,
    radioNum: null,
    rdoDays: "0,1",
    defaultZone: null,
    shiftId: "second-shift",
  });
  assert.notEqual(res.id, "scott");
  assert.equal(res.id, "scott-216");
  const rows = await sql`select id, shift_id from officers where id in ('scott', 'scott-216') order by id`;
  assert.deepEqual(
    rows.map((r) => [r.id, r.shift_id]),
    [
      ["scott", scottShift],
      ["scott-216", "second-shift"],
    ],
  );
});

test("unique-violation race retries with the next suffix", async () => {
  // Wrap sql so the first insert loses a race: another writer takes the id first.
  const real = app.sql;
  let raced = false;
  const racing = (strings, ...values) => real(strings, ...values);
  racing.calls = 0;
  const proxy = new Proxy(racing, {
    apply: async (target, _this, args) => {
      const text = args[0].join("?");
      if (!raced && /insert into officers/.test(text)) {
        raced = true;
        const err = new Error('duplicate key value violates unique constraint "officers_pkey"');
        err.code = "23505";
        throw err;
      }
      return real(...args);
    },
  });
  const res = await fns.insertOfficerWithFreeId(proxy, {
    name: "T. PAUL",
    unit: "221",
    lastName: "PAUL",
    role: "deputy",
    hireDate: null,
    tmt: false,
    radioNum: null,
    rdoDays: "",
    defaultZone: null,
    shiftId: "first-shift",
  });
  assert.equal(raced, true);
  assert.notEqual(res.id, "paul");
  const row = (await real`select shift_id from officers where id = ${res.id}`)[0];
  assert.equal(row.shift_id, "first-shift");
});

test("non-unique DB errors become a plain message", async () => {
  const boom = () => Promise.reject(new Error(`relation "officers" does not exist at character 13`));
  await assert.rejects(
    fns.insertOfficerWithFreeId(boom, {
      name: "X. TESTER",
      unit: "299",
      lastName: "TESTER",
      role: "deputy",
      hireDate: null,
      tmt: false,
      radioNum: null,
      rdoDays: "",
      defaultZone: null,
      shiftId: "second-shift",
    }),
    (err) => {
      assert.equal(err.message, "Couldn't add X. TESTER. Please try again.");
      return true;
    },
  );
});
