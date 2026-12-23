import assert from "node:assert/strict";
import { test } from "node:test";
import { isUniqueViolation, rosterErrorMessage } from "./roster-errors.ts";

test("unique violation maps to the plain ID message", () => {
  const e = Object.assign(new Error('duplicate key value violates unique constraint "officers_pkey"'), { code: "23505" });
  assert.equal(isUniqueViolation(e), true);
  assert.equal(
    rosterErrorMessage("add", e, "J. SCOTT"),
    "Couldn't add J. SCOTT: that ID is already used, try again",
  );
});

test("raw DB text is never shown", () => {
  const e = new Error('null value in column "name" of relation "officers" violates not-null constraint');
  assert.equal(rosterErrorMessage("update", e, "a. newhire"), "Couldn't save A. NEWHIRE. Please try again.");
  assert.equal(rosterErrorMessage("remove", e, null), "Couldn't remove that officer. Please try again.");
  assert.equal(rosterErrorMessage("rdo", e, "SGT J. DENSON"), "Couldn't change RDOs for SGT J. DENSON. Please try again.");
});

test("intentional plain messages pass through", () => {
  assert.equal(rosterErrorMessage("add", new Error("Unit 209 is already on the roster."), "X"), "Unit 209 is already on the roster.");
  assert.equal(rosterErrorMessage("rdo", new Error("Officer not found."), "X"), "Officer not found.");
});
