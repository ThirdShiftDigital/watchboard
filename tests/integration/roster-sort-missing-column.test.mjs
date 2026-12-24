/** Regression: a missing shifts.roster_sort column (0017 not applied) must never blank the schedule. In-memory PGLite only. */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { seedBoard, seedLogin, startApp } from './harness.mjs';

let app;
let fns;
let shifts;

before(async () => {
  app = await startApp();
  await seedBoard(app);
  fns = await app.load('/src/lib/fns.ts');
  shifts = await app.load('/src/lib/shifts.ts');
  await seedLogin(app.sql, { id: 'sup2', permission: 'supervisor', agencyId: 'home', shiftId: 'second-shift' });
  // Second shift with hand-added officers like the ones added from the officer form.
  await app.sql.query(
    "insert into officers (id, name, unit, rank_sort, role, hire_date, tmt, rdo_days, last_name, shift_id) values " +
    "('jones', 'A. JONES', '216', 216, 'deputy', null, false, '', 'JONES', 'second-shift'), " +
    "('scott-221', 'SCOTT', '221', 221, 'deputy', null, false, '0,1', 'SCOTT', 'second-shift'), " +
    "('smith-224a', 'T. SMITH', '224A', 900, 'fto', null, false, '', 'SMITH', 'second-shift')",
  );
});
after(async () => {
  await app?.close();
});

test('without shifts.roster_sort, shift reads still work and fall back to unit order', async () => {
  await app.sql.query('alter table shifts drop column roster_sort');
  await assert.rejects(() => app.sql.query('select roster_sort from shifts'), /roster_sort/);

  for (const id of ['second-shift', 'third-shift', 'default']) {
    const shift = await shifts.loadShift(id);
    assert.ok(shift, id + ' loads');
    assert.equal(shift.rosterSort, 'unit');
  }
  const rows = await shifts.listShiftRows('home');
  assert.ok(rows.length >= 3);
  assert.ok(rows.every((s) => s.rosterSort === 'unit'));

  const second = await fns.loadShiftOfficers('second-shift');
  assert.equal(second.length, 19);
  assert.ok(second.some((o) => o.id === 'scott-221'));
  assert.equal((await fns.loadShiftOfficers('third-shift')).length, 16);
});

test('once the column is back, the commander sort still applies', async () => {
  await app.sql.query('alter table shifts add column if not exists roster_sort text');
  await fns.setRosterSortFor('sup2', { sort: 'seniority' });
  const second = await fns.loadShiftOfficers('second-shift');
  assert.equal(second.length, 19);
  assert.equal((await shifts.loadShift('second-shift')).rosterSort, 'seniority');
  assert.equal(second[0].role, 'lt');
  await fns.setRosterSortFor('sup2', { sort: 'unit' });
  const byUnit = await fns.loadShiftOfficers('second-shift');
  assert.equal(byUnit[0].unit, '205');
});
