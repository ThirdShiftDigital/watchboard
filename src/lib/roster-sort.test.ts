import assert from "node:assert/strict";
import { test } from "node:test";
import type { Officer } from "./types.ts";
import {
  canSetRosterSort,
  compareByUnit,
  compareSeniority,
  isRosterSortChoice,
  parseRosterSort,
  sortRosterBy,
} from "./roster-sort.ts";

function o(p: Partial<Officer> & { id: string }): Officer {
  return {
    name: p.id.toUpperCase(),
    unit: "200",
    rankSort: 0,
    role: "deputy",
    hireDate: null,
    tmt: false,
    radioNum: null,
    rdoDays: [],
    defaultZone: null,
    lastName: p.id.toUpperCase(),
    ...p,
  };
}
const ids = (xs: Officer[]) => xs.map((x) => x.id);

const roster: Officer[] = [
  o({ id: "lt", unit: "205", role: "lt", hireDate: "2011-01-11" }),
  o({ id: "sgt", unit: "206", role: "sgt", hireDate: "2008-07-21" }),
  o({ id: "new", unit: "223", hireDate: "2025-06-09" }),
  o({ id: "mid", unit: "211", hireDate: "2013-01-16" }),
  o({ id: "nodate", unit: "209", hireDate: null }),
  o({ id: "tie-b", unit: "215", name: "B TIE", lastName: "TIE", hireDate: "2020-01-01" }),
  o({ id: "tie-a", unit: "212", name: "A TIE", lastName: "TIE", hireDate: "2020-01-01" }),
];

test("seniority: supervisors first, then deputies by earliest hire date", () => {
  assert.deepEqual(ids(sortRosterBy(roster, "seniority")), ["lt", "sgt", "mid", "tie-a", "tie-b", "new", "nodate"]);
});

test("seniority: supervisors by rank (LT, SGT, CPL), even if hired later", () => {
  const xs = [
    o({ id: "dep-old", unit: "230", hireDate: "2001-01-01" }),
    o({ id: "fto-old", unit: "231", role: "fto", hireDate: "2002-01-01" }),
    o({ id: "cpl", unit: "207", role: "cpl", hireDate: "2024-07-29" }),
    o({ id: "sgt", unit: "206", role: "sgt", hireDate: "2020-01-01" }),
    o({ id: "lt", unit: "205", role: "lt", hireDate: "2022-01-01" }),
  ];
  assert.deepEqual(ids(sortRosterBy(xs, "seniority")), ["lt", "sgt", "cpl", "dep-old", "fto-old"]);
});

test("seniority: same supervisor rank orders by hire date, earliest first; no hire date last in rank", () => {
  const xs = [
    o({ id: "cpl-late", unit: "207", role: "cpl", hireDate: "2018-10-22" }),
    o({ id: "cpl-none", unit: "203", role: "cpl", hireDate: null }),
    o({ id: "cpl-early", unit: "208", role: "cpl", hireDate: "2017-10-01" }),
    o({ id: "sgt", unit: "206", role: "sgt", hireDate: "2023-01-01" }),
    o({ id: "dep", unit: "211", hireDate: "2013-01-16" }),
  ];
  assert.deepEqual(ids(sortRosterBy(xs, "seniority")), ["sgt", "cpl-early", "cpl-late", "cpl-none", "dep"]);
});

test("seniority: supervisor with no hire date stays above deputies", () => {
  const xs = [
    o({ id: "dep", unit: "211", hireDate: "2013-01-16" }),
    o({ id: "sgt-none", unit: "206", role: "sgt", hireDate: null }),
  ];
  assert.deepEqual(ids(sortRosterBy(xs, "seniority")), ["sgt-none", "dep"]);
});

test("seniority: no hire date goes last, even with a low unit", () => {
  const xs = [o({ id: "none", unit: "1" }), o({ id: "dated", unit: "999", hireDate: "2024-01-01" })];
  assert.deepEqual(ids([...xs].sort(compareSeniority)), ["dated", "none"]);
  const bad = [o({ id: "bad", unit: "1", hireDate: "unknown" }), o({ id: "ok", unit: "5", hireDate: "2024-01-01" })];
  assert.deepEqual(ids([...bad].sort(compareSeniority)), ["ok", "bad"]);
});

test("seniority ties: same hire date breaks by unit, then name", () => {
  const xs = [
    o({ id: "c", unit: "210", hireDate: "2020-01-01", lastName: "ZEBRA" }),
    o({ id: "b", unit: "210", hireDate: "2020-01-01", lastName: "ALPHA" }),
    o({ id: "a", unit: "208", hireDate: "2020-01-01", lastName: "ZULU" }),
  ];
  assert.deepEqual(ids([...xs].sort(compareSeniority)), ["a", "b", "c"]);
  const none = [o({ id: "n2", unit: "30" }), o({ id: "n1", unit: "4" })];
  assert.deepEqual(ids([...none].sort(compareSeniority)), ["n1", "n2"], "undated ties by unit");
});

test("unit: lowest unit number first, numeric not text", () => {
  const xs = [o({ id: "u100", unit: "100" }), o({ id: "u21", unit: "21" }), o({ id: "u9", unit: "9" })];
  assert.deepEqual(ids([...xs].sort(compareByUnit)), ["u9", "u21", "u100"]);
  assert.deepEqual(ids(sortRosterBy(roster, "unit")), ["lt", "sgt", "nodate", "mid", "tie-a", "tie-b", "new"]);
});

test("unit: blank or non-numeric units go last; ties by name", () => {
  const xs = [
    o({ id: "blank", unit: "" }),
    o({ id: "text", unit: "K9" }),
    o({ id: "n", unit: "300" }),
    o({ id: "same-b", unit: "207", lastName: "BRAVO" }),
    o({ id: "same-a", unit: "207", lastName: "ALFA" }),
  ];
  const got = ids([...xs].sort(compareByUnit));
  assert.deepEqual(got.slice(0, 3), ["same-a", "same-b", "n"]);
  assert.deepEqual(new Set(got.slice(3)), new Set(["blank", "text"]));
});

test("sorting does not mutate input", () => {
  const copy = [...roster];
  sortRosterBy(roster, "seniority");
  sortRosterBy(roster, "unit");
  assert.deepEqual(roster, copy);
});

test("stored value parsing: null / unset falls back to unit (the default)", () => {
  assert.equal(parseRosterSort("seniority"), "seniority");
  assert.equal(parseRosterSort("unit"), "unit");
  assert.equal(parseRosterSort(null), "unit");
  assert.equal(parseRosterSort(undefined), "unit");
  assert.equal(parseRosterSort(""), "unit");
  assert.equal(parseRosterSort("default"), "unit");
  assert.equal(parseRosterSort("SENIORITY"), "unit");
  assert.equal(parseRosterSort("name; drop table"), "unit");
  assert.equal(parseRosterSort(3), "unit");
});

test("allowlist validation", () => {
  for (const v of ["seniority", "unit"]) assert.equal(isRosterSortChoice(v), true);
  for (const v of ["default", "name", "rank", "", null, undefined, 1, "unit desc"]) assert.equal(isRosterSortChoice(v), false);
});

const shift2 = { id: "second-shift", agencyId: "home" };
const base = { isOwner: false, agencyAdmin: false, unassigned: false, agencyId: "home" };

test("permission rule", () => {
  assert.equal(canSetRosterSort({ ...base, permission: "admin", currentShiftId: "second-shift" }, shift2), true);
  assert.equal(canSetRosterSort({ ...base, permission: "supervisor", currentShiftId: "second-shift" }, shift2), true);
  assert.equal(canSetRosterSort({ ...base, permission: "supervisor", currentShiftId: "third-shift" }, shift2), false);
  assert.equal(canSetRosterSort({ ...base, permission: "admin", currentShiftId: "third-shift" }, shift2), false);
  assert.equal(canSetRosterSort({ ...base, permission: "officer", currentShiftId: "second-shift" }, shift2), false);
  assert.equal(canSetRosterSort({ ...base, permission: "dispatcher", currentShiftId: "second-shift" }, shift2), false);
  assert.equal(canSetRosterSort({ ...base, permission: "captain", currentShiftId: "second-shift" }, shift2), true);
  assert.equal(canSetRosterSort({ ...base, permission: "officer", agencyAdmin: true, currentShiftId: "second-shift" }, shift2), true);
  assert.equal(canSetRosterSort({ ...base, permission: "captain", currentShiftId: "third-shift" }, shift2), false);
  assert.equal(canSetRosterSort({ ...base, permission: "admin", isOwner: true, currentShiftId: "second-shift" }, shift2), true);
  assert.equal(canSetRosterSort({ ...base, permission: "admin", agencyId: "other", currentShiftId: "second-shift" }, shift2), false);
  assert.equal(canSetRosterSort({ ...base, permission: "admin", unassigned: true, currentShiftId: "second-shift" }, shift2), false);
});
