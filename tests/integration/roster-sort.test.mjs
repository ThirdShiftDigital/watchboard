/** Shift roster sort: server permission + allowlist, and the schedule order. In-memory PGLite only. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { seedBoard, seedLogin, startApp } from "./harness.mjs";

let app;
let fns;

before(async () => {
  app = await startApp();
  await seedBoard(app);
  fns = await app.load("/src/lib/fns.ts");
  await seedLogin(app.sql, { id: "sup2", permission: "supervisor", agencyId: "home", shiftId: "second-shift" });
  await seedLogin(app.sql, { id: "adm2", permission: "admin", agencyId: "home", shiftId: "second-shift" });
  await seedLogin(app.sql, { id: "sup3", permission: "supervisor", agencyId: "home", shiftId: "third-shift" });
  await seedLogin(app.sql, { id: "off2", permission: "officer", agencyId: "home", shiftId: "second-shift" });
  await seedLogin(app.sql, { id: "disp2", permission: "dispatcher", agencyId: "home", shiftId: "second-shift" });
});
after(async () => {
  await app?.close();
});

const sortOf = async (shift) => (await app.sql`select roster_sort from shifts where id = ${shift}`)[0].roster_sort;

const checkSeniority = (officers) => {
  const hires = officers.map((o) => o.hireDate ?? "9999");
  assert.deepEqual(hires, [...hires].sort());
};

test("column exists after startup ensure; unset means seniority (most senior first)", async () => {
  assert.equal(await sortOf("second-shift"), null);
  const officers = await fns.loadShiftOfficers("second-shift");
  assert.equal(officers[0].unit, "206"); // earliest hire date 2008-07-21, ahead of the LT
  checkSeniority(officers);
});

test("second-shift supervisor and admin can set it", async () => {
  assert.deepEqual(await fns.setRosterSortFor("sup2", { sort: "unit" }), { sort: "unit", shiftId: "second-shift" });
  assert.equal(await sortOf("second-shift"), "unit");
  const byUnit = await fns.loadShiftOfficers("second-shift");
  const units = byUnit.map((o) => Number(o.unit));
  assert.deepEqual(units, [...units].sort((a, b) => a - b));
  await fns.setRosterSortFor("adm2", { sort: "seniority" });
  assert.equal(await sortOf("second-shift"), "seniority");
  checkSeniority(await fns.loadShiftOfficers("second-shift"));
  await fns.setRosterSortFor("adm2", { sort: "unit" });
  assert.equal(await sortOf("second-shift"), "unit");
});

test("an officer and dispatch are denied", async () => {
  for (const id of ["off2", "disp2"]) {
    await assert.rejects(() => fns.setRosterSortFor(id, { sort: "seniority" }), /Only the shift commander can change the roster sort\./);
  }
  assert.equal(await sortOf("second-shift"), "unit");
});

test("another shift's supervisor only changes their own shift", async () => {
  // The server writes the caller's current shift; there is no shift id in the input.
  await fns.setRosterSortFor("sup2", { sort: "seniority" });
  const out = await fns.setRosterSortFor("sup3", { sort: "unit" });
  assert.equal(out.shiftId, "third-shift");
  assert.equal(await sortOf("third-shift"), "unit");
  assert.equal(await sortOf("second-shift"), "seniority");
});

test("an officer with no hire date sorts last under seniority", async () => {
  await app.sql`insert into officers (id, name, unit, rank_sort, role, hire_date, tmt, rdo_days, last_name, shift_id)
    values ('nodate-2', 'X NODATE', '201', 5, 'deputy', null, false, '{}', 'NODATE', 'second-shift')`;
  const officers = await fns.loadShiftOfficers("second-shift");
  assert.equal(officers.at(-1).id, "nodate-2");
  await app.sql`delete from officers where id = 'nodate-2'`;
});

test("allowlist rejects anything else", async () => {
  for (const bad of ["default", "name", "rank", "", null, undefined, "unit; drop table shifts", 7]) {
    await assert.rejects(() => fns.setRosterSortFor("sup2", { sort: bad }), /Pick Seniority or Unit number\./);
  }
  assert.equal(await sortOf("second-shift"), "seniority");
});
