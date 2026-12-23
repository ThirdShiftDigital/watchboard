import assert from "node:assert/strict";
import { test } from "node:test";
import { actingLabel, canActAsOfficer } from "./act-as.ts";
// actingRequestBlock is covered by the integration test (server module uses the @/ alias).

test("only the owner may act as an officer", () => {
  assert.equal(canActAsOfficer({ isOwner: true }), true);
  assert.equal(canActAsOfficer({ isOwner: true, unassigned: true }), false);
  assert.equal(canActAsOfficer({ isOwner: false }), false);
  assert.equal(canActAsOfficer({}), false);
  assert.equal(canActAsOfficer(null), false);
});


test("acting label names the real actor and the officer", () => {
  assert.equal(actingLabel("C. Keyes", "SGT J. DENSON"), "C. Keyes (acting as SGT J. DENSON)");
  assert.equal(actingLabel("", "X"), "Owner (acting as X)");
});
