/** Owner "Act as officer": server permission, filing as the officer, audit. In-memory PGLite only. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { seedBoard, seedLogin, startApp } from "./harness.mjs";

let app;
let fns;
let staff;
let ownerId;
let second;
let third;

before(async () => {
  app = await startApp();
  const b = await seedBoard(app);
  ownerId = b.ownerId;
  second = b.onShift("second-shift");
  third = b.onShift("third-shift");
  fns = await app.load("/src/lib/fns.ts");
  staff = await app.load("/src/lib/staff.ts");
  await app.sql`update staff_accounts set active_shift_id = 'second-shift', name = 'C. Keyes' where user_id = ${ownerId}`;
  await seedLogin(app.sql, { id: "adm2", permission: "admin", agencyId: "home", shiftId: "second-shift" });
  await seedLogin(app.sql, { id: "sup2", permission: "supervisor", agencyId: "home", shiftId: "second-shift" });
  await seedLogin(app.sql, { id: "capt", permission: "captain", agencyId: "home", shiftId: "second-shift" });
  await seedLogin(app.sql, {
    id: "off2",
    permission: "officer",
    agencyId: "home",
    shiftId: "second-shift",
    officerId: second[3],
  });
});
after(async () => {
  await app?.close();
});

const auditFor = (id) =>
  app.sql`select action, actor_user_id, actor_name, summary, after from off_audit where entity_type = 'request' and entity_id = ${String(id)} order by id`;

let filedId;

test("owner can act as an officer on the viewed shift and sees that officer's portal", async () => {
  const portal = await fns.getOfficerPortalFor(ownerId, { actingOfficerId: second[1] });
  assert.equal(portal.actingAs.id, second[1]);
  assert.equal(portal.officer.id, second[1]);
  assert.equal(portal.linked, true);
  assert.equal(portal.officerCaps.approveRequests, false);
  assert.equal(portal.officerCaps.manageRoster, false);
  assert.equal(portal.officerCaps.submitRequests, true);
  assert.equal(portal.timeOff, undefined, "no commander-only totals while acting");
});

test("owner files a request while acting; it is the officer's request, audited with the real actor", async () => {
  const res = await fns.createRequestFor(ownerId, {
    officerId: second[1],
    actingOfficerId: second[1],
    startDate: "2027-01-05",
    endDate: "2027-01-06",
    kind: "vacation",
    reason: "demo",
  });
  filedId = res.id;
  const row = (await app.sql`select officer_id, status from time_off_requests where id = ${filedId}`)[0];
  assert.equal(row.officer_id, second[1]);
  assert.equal(row.status, "pending", "acting does not auto-approve");
  const audit = await auditFor(filedId);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, "created");
  assert.equal(audit[0].actor_user_id, ownerId);
  assert.match(audit[0].actor_name, /^C\. Keyes \(acting as .+\)$/);
  assert.match(audit[0].summary, /submitted by C\. Keyes \(acting as /);
  assert.equal(audit[0].after.actingAs.officerId, second[1]);
  const portal = await fns.getOfficerPortalFor(ownerId, { actingOfficerId: second[1] });
  assert.ok(portal.requests.some((r) => r.id === filedId), "shows in the acting officer's My requests");
});

test("approvals list shows 'Submitted by ... (acting as ...)'", async () => {
  const filed = await fns.createRequestFor(ownerId, {
    officerId: second[1],
    actingOfficerId: second[1],
    startDate: "2027-02-02",
    endDate: "2027-02-02",
    kind: "court",
    reason: "",
  });
  const plain = await fns.createRequestFor("off2", {
    officerId: second[3],
    startDate: "2027-02-03",
    endDate: "2027-02-03",
    kind: "court",
    reason: "",
  });
  const list = await fns.listRequestsFor("sup2");
  const a = list.requests.find((r) => r.id === filed.id);
  const b = list.requests.find((r) => r.id === plain.id);
  assert.match(a.submittedBy, /^Submitted by C\. Keyes \(acting as .+\)$/);
  assert.equal(b.submittedBy, undefined, "an officer's own request has no acting note");
});

test("while acting, the owner can only file for the acting officer", async () => {
  await assert.rejects(
    () =>
      fns.createRequestFor(ownerId, {
        officerId: second[2],
        actingOfficerId: second[1],
        startDate: "2027-01-07",
        endDate: "2027-01-07",
        kind: "sick",
        reason: "",
      }),
    /only file for that officer/,
  );
});

test("owner cannot act as an officer on another shift, or a missing officer", async () => {
  await assert.rejects(() => fns.getOfficerPortalFor(ownerId, { actingOfficerId: third[0] }), /no longer on this shift/);
  await assert.rejects(() => fns.getOfficerPortalFor(ownerId, { actingOfficerId: "nobody-here" }), /no longer on this shift/);
});

test("non-owner admin, captain, supervisor and officer are rejected when sending an acting id", async () => {
  for (const id of ["adm2", "capt", "sup2", "off2"]) {
    await assert.rejects(() => fns.getOfficerPortalFor(id, { actingOfficerId: second[1] }), /Only the owner can act as an officer\./, id);
    await assert.rejects(
      () =>
        fns.createRequestFor(id, {
          officerId: second[1],
          actingOfficerId: second[1],
          startDate: "2027-01-08",
          endDate: "2027-01-08",
          kind: "sick",
          reason: "",
        }),
      /Only the owner can act as an officer\./,
      id,
    );
    await assert.rejects(() => fns.cancelMyRequestFor(id, { id: filedId, actingOfficerId: second[1] }), /Only the owner can act as an officer\./, id);
    await assert.rejects(() => fns.listShiftLeaveFor(id, { actingOfficerId: second[1] }), /Only the owner can act as an officer\./, id);
  }
  const row = (await app.sql`select status from time_off_requests where id = ${filedId}`)[0];
  assert.equal(row.status, "pending");
});

test("a regular officer still cannot file for someone else", async () => {
  await assert.rejects(
    () =>
      fns.createRequestFor("off2", {
        officerId: second[1],
        startDate: "2027-01-09",
        endDate: "2027-01-09",
        kind: "sick",
        reason: "",
      }),
    /only request days off for your own name/,
  );
});

test("capabilities aren't escalated: acting grants nothing, and the owner's own access is unchanged", async () => {
  const before = await staff.accessFor(ownerId);
  await fns.getOfficerPortalFor(ownerId, { actingOfficerId: second[1] });
  const after = await staff.accessFor(ownerId);
  assert.deepEqual(after.caps, before.caps);
  assert.equal(after.officerId, before.officerId, "acting does not link the owner to the officer");
  // Acting as a supervisor-rank officer gives no approval power through the acting path:
  // decisions are separate server functions that never read an acting id.
});

test("while acting, cancel follows officer rules and is audited with acting-as", async () => {
  const other = await fns.createRequestFor("adm2", {
    officerId: second[2],
    startDate: "2027-01-10",
    endDate: "2027-01-10",
    kind: "sick",
    reason: "",
  });
  await assert.rejects(
    () => fns.cancelMyRequestFor(ownerId, { id: other.id, actingOfficerId: second[1] }),
    /only cancel your own requests/,
  );
  await fns.cancelMyRequestFor(ownerId, { id: filedId, actingOfficerId: second[1] });
  const audit = await auditFor(filedId);
  const c = audit.find((a) => a.action === "cancelled");
  assert.equal(c.actor_user_id, ownerId);
  assert.match(c.actor_name, /\(acting as /);
  assert.match(c.summary, /cancelled by C\. Keyes \(acting as /);
});

test("owner not acting: normal behaviour unchanged, no acting note", async () => {
  const portal = await fns.getOfficerPortalFor(ownerId, {});
  assert.equal(portal.actingAs, undefined);
  const res = await fns.createRequestFor(ownerId, {
    officerId: second[2],
    startDate: "2027-01-12",
    endDate: "2027-01-12",
    kind: "other",
    reason: "",
  });
  const audit = await auditFor(res.id);
  assert.equal(audit[0].actor_name, "C. Keyes");
  assert.doesNotMatch(audit[0].summary, /acting as/);
});
