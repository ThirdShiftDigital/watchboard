import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { addDays, parseRdoDays, serializeRdoDays, startOfWeek, todayISO, weekdayOf } from "@/lib/dates";
import { normalizeFeedUrl } from "@/lib/ics";
import type {
  CalendarState,
  Officer,
  OfficerRole,
  RequestKind,
  RequestStatus,
  TimeOffRequest,
  WatchBoard,
  ZoneAssignment,
} from "@/lib/types";
import { buildRows, deriveLastName, leaveEventDescription, leaveEventSummary, statusForOfficer } from "@/lib/watch-logic";
import { applySeniority, normalizeZoneOrder, sortRoster } from "@/lib/types";
import { sortRosterBy } from "@/lib/roster-sort";
import { defaultCapsFor, requestForBlock } from "@/lib/access";
import { isMissingTable, loadOverrides } from "@/lib/overrides-db";
import { portalTimeOff, recordOffAudit, withActingNotes, withAuditStamps } from "@/lib/off-audit";
import { cleanDenialReason, decisionBlock, visibleDenialReason } from "@/lib/request-decision";
import { authMiddleware } from "@/lib/auth/middleware";
import { isUniqueViolation, rosterError } from "@/lib/roster-errors";
import { requireCap, accessFor, officerPlacement } from "@/lib/staff";
import { activeShiftIdFor, currentShiftFor, ensureShifts, loadShift, requireCurrentShift } from "@/lib/shifts";
import {
  connectShiftGoogle,
  disconnectShiftGoogle,
  selectShiftGoogleCalendar,
  loadShiftCalendar,
  peekCalendarCache,
  readShiftCalendarCache,
  refreshShiftCalendarCache,
  purgeCachedEvent,
  removeApprovedLeave,
  shortenApprovedLeave,
  writeApprovedLeave,
  type LeaveCalendarWrite,
} from "@/lib/calendar-sync";

type OfficerRow = {
  id: string;
  name: string;
  unit: string;
  rank_sort: number;
  role: string;
  hire_date: string | null;
  tmt: boolean;
  radio_num: number | null;
  rdo_days: string;
  default_zone: string | null;
  last_name: string;
};

type AssignmentRow = {
  id: number;
  date: string;
  officer_id: string;
  zone: string;
};

type RequestRow = {
  id: number;
  officer_id: string;
  start_date: string;
  end_date: string;
  kind: string;
  reason: string;
  status: string;
  created_at: string;
  calendar_event_id?: string | null;
  calendar_label?: string | null;
  denial_reason?: string | null;
  decided_at?: string | null;
};

function mapOfficer(row: OfficerRow): Officer {
  return {
    id: row.id,
    name: row.name,
    unit: row.unit,
    rankSort: Number(row.rank_sort),
    role: row.role as OfficerRole,
    hireDate: row.hire_date,
    tmt: Boolean(row.tmt),
    radioNum: row.radio_num === null ? null : Number(row.radio_num),
    rdoDays: parseRdoDays(row.rdo_days),
    defaultZone: row.default_zone,
    lastName: row.last_name,
  };
}

function mapAssignment(row: AssignmentRow): ZoneAssignment {
  return {
    id: Number(row.id),
    date: row.date,
    officerId: row.officer_id,
    zone: row.zone,
  };
}

function mapRequest(row: RequestRow): TimeOffRequest {
  return {
    id: Number(row.id),
    officerId: row.officer_id,
    startDate: row.start_date,
    endDate: row.end_date,
    kind: row.kind as RequestKind,
    reason: row.reason ?? "",
    status: row.status as RequestStatus,
    createdAt:
      typeof row.created_at === "string"
        ? row.created_at
        : new Date(row.created_at).toISOString(),
    calendarEventId: row.calendar_event_id ?? null,
    denialReason: visibleDenialReason(row.status, row.denial_reason),
    decidedAt: row.decided_at ?? null,
  };
}

async function loadOfficers(shiftId: string) {
  if (!shiftId) return [];
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  const rows = await sql<OfficerRow>`
    select id, name, unit, rank_sort, role, hire_date, tmt, radio_num, rdo_days, default_zone, last_name
    from officers
    where shift_id = ${shiftId}
    order by rank_sort asc, unit asc
  `;
  const officers = sortRoster(applySeniority(rows.map(mapOfficer)));
  // Shift roster sort chosen by the shift's commander (unit number by default).
  const { loadRosterSort } = await import("@/lib/roster-sort.server");
  return sortRosterBy(officers, await loadRosterSort(shiftId));
}

async function loadRequests(shiftId: string) {
  if (!shiftId) return [];
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  const rows = await sql<RequestRow>`
    select r.id, r.officer_id, r.start_date, r.end_date, r.kind, r.reason, r.status,
           to_char(r.created_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as created_at,
           r.calendar_event_id, r.denial_reason,
           to_char(r.decided_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as decided_at
    from time_off_requests r
    join officers o on o.id = r.officer_id
    where o.shift_id = ${shiftId}
    order by
      case r.status when 'pending' then 0 when 'approved' then 1 when 'denied' then 2 else 3 end,
      r.created_at asc,
      r.id asc
  `;
  return rows.map(mapRequest);
}

async function loadAssignments(date: string, shiftId: string) {
  if (!shiftId) return [];
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  const rows = await sql<AssignmentRow>`
    select a.id, a.date, a.officer_id, a.zone
    from zone_assignments a
    join officers o on o.id = a.officer_id
    where a.date = ${date} and o.shift_id = ${shiftId}
    order by a.id asc
  `;
  return rows.map(mapAssignment);
}

async function fetchCalendar(
  officers: Officer[],
  timeMin: string,
  timeMax: string,
  shift: { id: string; calendarFeedUrl: string; googleCalendar?: boolean },
  canConnect: boolean,
): Promise<CalendarState> {
  return loadShiftCalendar({
    shift: {
      id: shift.id,
      calendarFeedUrl: shift.calendarFeedUrl,
      googleCalendar: Boolean(shift.googleCalendar),
    },
    officers,
    timeMin,
    timeMax,
    canConnect,
  });
}

const dateInput = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });

export const getWatch = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(dateInput)
  .handler(async ({ data, context }): Promise<WatchBoard> => {
    await ensureShifts();
    await requireCap(context.userId, "viewBoard");
    const shift = await currentShiftFor(context.userId);
    const date = data.date;
    const weekday = weekdayOf(date);
    const [officers, requests, existing, access, overrides] = await Promise.all([
      loadOfficers(shift.id),
      loadRequests(shift.id),
      loadAssignments(date, shift.id),
      accessFor(context.userId),
      loadOverrides(shift.id, date, date),
    ]);
    // Google shifts: calendar_cache only — Zones load and the post-Save refetch
    // must never wait on Google (token refresh / events.list). A stale cache is
    // refreshed in the background by the client via refreshWatchCalendar.
    const calendar: CalendarState = shift.googleCalendar
      ? await readShiftCalendarCache({ shiftId: shift.id, officers, timeMin: date, timeMax: date })
      : await fetchCalendar(officers, date, date, shift, access.caps.editWatch);
    let assignments = existing;
    let rows = buildRows(officers, weekday, date, requests, calendar.events, assignments, overrides);
    const statusById = new Map(rows.map((r) => [r.officer.id, r.status]));
    // Drop zones for officers who are off — but never on the strength of a
    // stale calendar cache alone (the event may already be gone in Google).
    const stale = assignments.filter((a) => {
      const status = statusById.get(a.officerId);
      if (status === "working") return false;
      if (status === "calendar" && calendar.stale) return false;
      return true;
    });
    if (stale.length) {
      const { getSql } = await import("@/lib/db");
      const sql = await getSql();
      await sql`
        delete from zone_assignments
        where date = ${date} and officer_id = any(${stale.map((a) => a.officerId)}::text[])
      `;
      const staleIds = new Set(stale.map((a) => a.officerId));
      assignments = assignments.filter((a) => !staleIds.has(a.officerId));
      rows = buildRows(officers, weekday, date, requests, calendar.events, assignments, overrides);
    }
    const workingCount = rows.filter((r) => r.status === "working").length;
    if (!access.caps.viewCalendar) {
      // No shift-calendar access (dispatch by default): keep who is on/off,
      // drop the calendar event list and titles.
      rows = rows.map((r) => (r.eventTitle ? { ...r, eventTitle: undefined } : r));
    }
    // Audit stamps: shift commander of this shift only (else omitted entirely).
    const visibleOverrides = await withAuditStamps(
      access,
      shift.id,
      "override",
      access.caps.overtimeSwaps ? overrides : overrides.map((o) => ({ ...o, reason: "" })),
    );
    const visibleLeave = access.caps.approveRequests
      ? await withAuditStamps(
          access,
          shift.id,
          "request",
          requests
            .filter((r) => r.status === "approved" && r.startDate <= date && r.endDate >= date)
            .map((r) => ({ id: r.id, startDate: r.startDate, endDate: r.endDate })),
        )
      : [];
    return {
      date,
      weekday,
      officers,
      rows,
      workingCount,
      rdoCount: rows.filter((r) => r.status === "rdo").length,
      leaveCount: rows.filter((r) => r.status === "leave").length,
      calendarOffCount: rows.filter((r) => r.status === "calendar").length,
      assignedCount: rows.filter((r) => r.status === "working" && r.zone).length,
      calendar: access.caps.viewCalendar ? calendar : { ...calendar, events: [] },
      effectiveDate: shift.effectiveDate,
      generated: true,
      zoneOrder: shift.zoneOrder,
      minWorking: shift.minWorking,
      shiftName: shift.name,
      overrides: visibleOverrides,
      leave: visibleLeave,
    };
  });

/**
 * Background Google refresh for the Zones board. The client calls this after
 * getWatch reports `calendar.stale`; it never blocks Zones load or Save.
 */
export const refreshWatchCalendar = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(dateInput)
  .handler(async ({ data, context }) => {
    await requireCap(context.userId, "viewBoard");
    const shift = await currentShiftFor(context.userId);
    if (!shift.googleCalendar) return { refreshed: false };
    const [officers, access] = await Promise.all([
      loadOfficers(shift.id),
      accessFor(context.userId),
    ]);
    return refreshShiftCalendarCache({
      shift: {
        id: shift.id,
        calendarFeedUrl: shift.calendarFeedUrl,
        googleCalendar: true,
      },
      officers,
      timeMin: data.date,
      timeMax: data.date,
      canConnect: access.caps.editWatch,
    }).catch((e: unknown) => {
      console.error("[calendar] background refresh failed", {
        shiftId: shift.id,
        error: e instanceof Error ? e.message.slice(0, 200) : String(e),
      });
      return { refreshed: false };
    });
  });

export const rebuildWatch = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(dateInput)
  .handler(async ({ data, context }) => {
    await requireCap(context.userId, "editWatch");
    const shift = await requireCurrentShift(context.userId);
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    await sql`
      delete from zone_assignments
      where date = ${data.date}
        and officer_id in (select id from officers where shift_id = ${shift.id})
    `;
    return { saved: 0 };
  });

export const getZoneOrder = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    await requireCap(context.userId, "viewBoard");
    const shift = await currentShiftFor(context.userId);
    return { order: shift.zoneOrder };
  });

export const setZoneOrder = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object({ order: z.array(z.string().min(1)).min(1) }))
  .handler(async ({ data, context }) => {
    await requireCap(context.userId, "editWatch");
    const order = normalizeZoneOrder(data.order);
    const shift = await requireCurrentShift(context.userId);
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    await sql`
      update shifts set zone_order = ${order.join(",")} where id = ${shift.id}
    `;
    return { order };
  });

export const upsertAssignment = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(
    z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      officerId: z.string().min(1),
      zone: z.string().min(1),
    }),
  )
  .handler(({ data, context }) => assignZoneFor(context.userId, data));

/** Zone Save core (also used by the integration tests). DB only — never Google. */
export async function assignZoneFor(
  userId: string,
  data: { date: string; officerId: string; zone: string },
) {
  await requireCap(userId, "editWatch");
  const shift = await requireCurrentShift(userId);
  // Duty gate from DB only — Save must not wait on Google/ICS.
  const [officers, requests, overrides] = await Promise.all([
    loadOfficers(shift.id),
    loadRequests(shift.id),
    loadOverrides(shift.id, data.date, data.date),
  ]);
  const officer = officers.find((o) => o.id === data.officerId);
  if (!officer) throw new Error("That officer is not on this shift’s schedule.");
  const weekday = weekdayOf(data.date);
  const events = await peekCalendarCache(shift.id, officers);
  const duty = statusForOfficer(officer, weekday, data.date, requests, events, overrides);
  if (duty.status !== "working") {
    throw new Error("Zones only assign people working today on the schedule.");
  }
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  await sql`
    insert into zone_assignments (date, officer_id, zone)
    values (${data.date}, ${data.officerId}, ${data.zone})
    on conflict (date, officer_id) do update set zone = excluded.zone
  `;
  return { ok: true };
}

export const deleteAssignment = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(
    z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      officerId: z.string().min(1),
    }),
  )
  .handler(async ({ data, context }) => {
    await requireCap(context.userId, "editWatch");
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    await sql`
      delete from zone_assignments
      where date = ${data.date} and officer_id = ${data.officerId}
    `;
    return { ok: true };
  });

/** Other officers' reasons/notes are private to approvers. */
function hideOthersReasons(
  requests: TimeOffRequest[],
  access: { caps: { approveRequests: boolean }; officerId: string | null },
): TimeOffRequest[] {
  if (access.caps.approveRequests) return requests;
  return requests.map((r) =>
    r.officerId === access.officerId ? r : { ...r, reason: "", denialReason: null },
  );
}

export const listRequests = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(({ context }) => listRequestsFor(context.userId));

export async function listRequestsFor(userId: string) {
  const context = { userId };
  {
    // Full list (with reasons) is the Requests page — approvers only.
    const access = await requireCap(context.userId, "approveRequests");
    const shift = await currentShiftFor(context.userId);
    const [rawRequests, officers] = await Promise.all([
      loadRequests(shift.id),
      loadOfficers(shift.id),
    ]);
    const requests = await withActingNotes(await withAuditStamps(access, shift.id, "request", rawRequests));
    return { requests, officers, googleCalendar: Boolean(shift.googleCalendar) };
  }
}

export const getOfficerPortal = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object({ officerId: z.string().min(1).optional(), actingOfficerId: z.string().min(1).optional() }))
  .handler(({ data, context }) => getOfficerPortalFor(context.userId, data));

export async function getOfficerPortalFor(
  userId: string,
  data: { officerId?: string; actingOfficerId?: string },
) {
  const context = { userId };
  {
    await ensureShifts();
    const access = await accessFor(context.userId);
    const today = todayISO();
    const weekStart = startOfWeek(today);
    // Owner "Act as officer": validated server-side; the portal then answers
    // exactly as it would for that officer (officer-level view).
    const { resolveActingOfficer } = await import("@/lib/act-as.server");
    const acting = await resolveActingOfficer(context.userId, data.actingOfficerId);
    if (access.unassigned) {
      // Awaiting assignment: no roster, no calendar, nothing to request against.
      return {
        officers: [],
        officer: null,
        requests: [],
        today,
        weekStart,
        todayRow: null,
        linked: false,
        unassigned: true,
        calendar: { kind: "not_connected", events: [] } as CalendarState,
      };
    }
    const shift = await currentShiftFor(context.userId);
    const officers = await loadOfficers(shift.id);
    // Only approvers may look at another officer's page; everyone else sees the
    // roster name their login is tied to (linkMyOfficer checks the shift).
    const officerId = acting
      ? acting.id
      : (access.officerId ?? (access.caps.approveRequests ? (data.officerId ?? null) : null));
    // While acting, use the officer role's default capabilities for this view.
    const viewCaps = acting ? defaultCapsFor("officer") : access.caps;
    const fullCalendar = await fetchCalendar(
      officers,
      weekStart,
      addDays(weekStart, 27),
      shift,
      viewCaps.editWatch,
    );
    // Without shift-calendar access, only events about the viewer's own officer.
    const calendar = viewCaps.viewCalendar
      ? fullCalendar
      : {
          ...fullCalendar,
          events: officerId
            ? fullCalendar.events.filter((e) => e.matchedOfficerIds.includes(officerId))
            : [],
        };
    if (!officerId) {
      return {
        officers,
        officer: null,
        requests: [],
        today,
        weekStart,
        todayRow: null,
        linked: false,
        unassigned: false,
        calendar,
      };
    }
    const officer = officers.find((o) => o.id === officerId) ?? null;
    const requests = officer
      ? (await loadRequests(shift.id)).filter((r) => r.officerId === officer.id)
      : [];
    const overrides = officer
      ? (await loadOverrides(shift.id, weekStart, addDays(weekStart, 27))).filter(
          (o) => o.officerId === officer.id,
        )
      : [];
    let todayRow = null;
    if (officer) {
      const assignments = await loadAssignments(today, shift.id);
      const mine = assignments.filter((a) => a.officerId === officer.id);
      const rows = buildRows(
        [officer],
        weekdayOf(today),
        today,
        requests,
        calendar.events,
        mine,
        overrides,
      );
      todayRow = rows[0] ?? null;
    }
    const timeOff = officer && !acting ? await portalTimeOff(access, officer.id, today) : null;
    return {
      ...(acting ? { actingAs: { id: acting.id, name: acting.name }, officerCaps: defaultCapsFor("officer") } : {}),
      ...(timeOff ? { timeOff } : {}),
      officers,
      officer,
      requests,
      today,
      weekStart,
      todayRow,
      linked: acting ? true : Boolean(access.officerId),
      unassigned: false,
      calendar,
      overrides,
      // Shift commander of this officer's shift only; omitted for everyone else.
    };
  }
}

/**
 * Upcoming (today onward, Central) pending + approved requests from everyone on
 * the viewer's shift, read-only, so officers know who is already off. Name,
 * dates, type and status only — never another officer's reason/notes.
 */
export const listShiftLeave = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object({ actingOfficerId: z.string().min(1).optional() }).optional())
  .handler(({ data, context }) => listShiftLeaveFor(context.userId, data));

export async function listShiftLeaveFor(userId: string, data?: { actingOfficerId?: string }) {
  const context = { userId };
  {
    const { resolveActingOfficer } = await import("@/lib/act-as.server");
    const acting = await resolveActingOfficer(context.userId, data?.actingOfficerId);
    const access = acting ? null : await requireCap(context.userId, "viewShiftRequests");
    if (acting && !defaultCapsFor("officer").viewShiftRequests) {
      return { today: todayISO(), requests: [] };
    }
    const shift = await currentShiftFor(context.userId);
    const today = todayISO();
    const officers = await loadOfficers(shift.id);
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    const rows = await sql<{
      id: number;
      officer_id: string;
      start_date: string;
      end_date: string;
      kind: string;
      status: string;
    }>`
      select r.id, r.officer_id, r.start_date, r.end_date, r.kind, r.status
      from time_off_requests r
      join officers o on o.id = r.officer_id
      where o.shift_id = ${shift.id}
        and r.status in ('pending', 'approved')
        and r.end_date >= ${today}
      order by r.start_date asc, r.end_date asc, r.id asc
      limit 300
    `;
    const nameById = new Map(officers.map((o) => [o.id, o.name]));
    return {
      today,
      requests: rows
        .filter((r) => nameById.has(r.officer_id))
        .map((r) => ({
          id: Number(r.id),
          officerId: r.officer_id,
          officerName: nameById.get(r.officer_id) ?? "",
          startDate: r.start_date,
          endDate: r.end_date,
          kind: r.kind as RequestKind,
          status: r.status as "pending" | "approved",
          mine: acting ? r.officer_id === acting.id : Boolean(access?.officerId) && r.officer_id === access?.officerId,
        })),
    };
  }
}

export const createRequest = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(
    z.object({
      officerId: z.string().min(1),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      kind: z.enum(["vacation", "sick", "training", "court", "other"]),
      reason: z.string().max(280),
      actingOfficerId: z.string().min(1).optional(),
    }),
  )
  .handler(({ data, context }) => createRequestFor(context.userId, data));

export async function createRequestFor(
  userId: string,
  data: {
    officerId: string;
    startDate: string;
    endDate: string;
    kind: "vacation" | "sick" | "training" | "court" | "other";
    reason: string;
    actingOfficerId?: string;
  },
) {
  const context = { userId };
  {
    const { resolveActingOfficer, actingRequestBlock, actingAudit } = await import("@/lib/act-as.server");
    const acting = await resolveActingOfficer(context.userId, data.actingOfficerId);
    const actingBlock = actingRequestBlock(acting, data.officerId);
    if (actingBlock) throw new Error(actingBlock);
    const access = await accessFor(context.userId);
    const block = acting
      ? requestForBlock({
          caps: defaultCapsFor("officer"),
          linkedOfficerId: acting.id,
          officerId: data.officerId,
          officer: await officerPlacement(data.officerId),
          actorAgencyId: null,
          actorShiftId: acting.shiftId,
        })
      : requestForBlock({
      caps: access.caps,
      linkedOfficerId: access.officerId,
      officerId: data.officerId,
      officer: await officerPlacement(data.officerId),
      actorAgencyId: access.agencyId,
      actorShiftId: (await activeShiftIdFor(context.userId)) || null,
    });
    if (block) throw new Error(block);
    if (data.endDate < data.startDate) {
      throw new Error("End date must be on or after the start date.");
    }
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    const rows = await sql<{ id: number }>`
      insert into time_off_requests (officer_id, start_date, end_date, kind, reason, status)
      values (${data.officerId}, ${data.startDate}, ${data.endDate}, ${data.kind}, ${data.reason}, 'pending')
      returning id
    `;
    const id = Number(rows[0]?.id);
    const base = `Requested ${data.kind} ${data.startDate}${data.endDate !== data.startDate ? ` to ${data.endDate}` : ""}`;
    const audit = await actingAudit(context.userId, acting, base);
    await recordOffAudit({
      entityType: "request",
      entityId: id,
      officerId: data.officerId,
      action: "created",
      actorUserId: context.userId,
      actorName: audit.actorName,
      after: {
        status: "pending",
        kind: data.kind,
        startDate: data.startDate,
        endDate: data.endDate,
        ...(audit.actingAs ? { actingAs: audit.actingAs } : {}),
      },
      summary: audit.summary,
    });
    return { id };
  }
}

type CalendarOutcome = {
  /** True when the leave is on Google Calendar (written now or earlier). */
  written: boolean;
  /** Why it is not — shown to the approver. Null when written or not connected. */
  message: string | null;
  reason: string | null;
};

function calendarOutcome(write: LeaveCalendarWrite): CalendarOutcome {
  if (write.status === "written") return { written: true, message: null, reason: null };
  // Shift never connected Google: nothing to warn about.
  if (write.status === "skipped") return { written: false, message: null, reason: write.reason };
  return { written: false, message: write.message, reason: write.reason };
}

export const setRequestStatus = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(
    z.object({
      id: z.number().int(),
      status: z.enum(["approved", "denied", "pending"]),
      /** Deny only; trimmed to 300 characters server-side. */
      denialReason: z.string().max(2000).optional(),
    }),
  )
  .handler(({ data, context }) => setRequestStatusFor(context.userId, data));

/** Approve / deny / restore core (also used by the integration tests). */
export async function setRequestStatusFor(
  userId: string,
  data: { id: number; status: "approved" | "denied" | "pending"; denialReason?: string },
) {
  const access = await requireCap(userId, "approveRequests");
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  const existing = await sql<RequestRow>`
    select id, officer_id, start_date, end_date, kind, reason, status, created_at::text as created_at, calendar_event_id, calendar_label
    from time_off_requests
    where id = ${data.id}
    limit 1
  `;
  const row = existing[0];
  if (!row) throw new Error("Request not found.");
  // Only approvers within their scope (own shift; division leaders: agency).
  const block = decisionBlock({
    caps: access.caps,
    officer: await officerPlacement(row.officer_id),
    actorAgencyId: access.agencyId,
    actorShiftId: (await activeShiftIdFor(userId)) || null,
  });
  if (block) throw new Error(block);
  // Use the requesting officer's shift (its Google connection + calendar),
  // not whatever shift the approver happens to have active.
  const ownerShift = await sql<{ shift_id: string | null }>`
    select shift_id from officers where id = ${row.officer_id} limit 1
  `;
  const shift =
    (ownerShift[0]?.shift_id ? await loadShift(ownerShift[0].shift_id) : null) ??
    (await currentShiftFor(userId));
  const officers = await loadOfficers(shift.id);
  const officer = officers.find((o) => o.id === row.officer_id);
  // Deny with an optional note for the officer. Approve / Restore keep any old
  // note as history; it is only shown while the request is denied.
  if (data.status === "denied") {
    await sql`
      update time_off_requests
      set status = 'denied', denial_reason = ${cleanDenialReason(data.denialReason)},
          decided_by = ${userId}, decided_at = now()
      where id = ${data.id}
    `;
  } else {
    await sql`
      update time_off_requests
      set status = ${data.status}, decided_by = ${userId}, decided_at = now()
      where id = ${data.id}
    `;
  }
  await recordOffAudit({
    entityType: "request",
    entityId: data.id,
    officerId: row.officer_id,
    shiftId: shift.id,
    action: data.status === "approved" ? "approved" : data.status === "denied" ? "denied" : "restored",
    actorUserId: userId,
    before: { status: row.status },
    after: { status: data.status },
    summary: `${row.status} → ${data.status} (${row.kind} ${row.start_date}${row.end_date !== row.start_date ? ` to ${row.end_date}` : ""})`,
  });
  let calendar: CalendarOutcome = { written: false, message: null, reason: null };
  if (data.status === "approved") {
    await sql`
      delete from zone_assignments
      where officer_id = ${row.officer_id}
        and date >= ${row.start_date}
        and date <= ${row.end_date}
    `;
    if (row.calendar_event_id) {
      // Already on Google Calendar — don't create a duplicate.
      calendar = { written: true, message: null, reason: null };
    } else {
      const write = await writeApprovedLeave({
        shiftId: shift.id,
        googleCalendar: Boolean(shift.googleCalendar),
        summary: officer
          ? leaveEventSummary(officer, officers, row.kind, row.calendar_label)
          : "LEAVE",
        startDate: row.start_date,
        endDate: row.end_date,
        reason: leaveEventDescription(row.kind, row.reason),
      }).catch((e: unknown) => ({
        status: "failed" as const,
        reason: "error" as const,
        message: e instanceof Error ? e.message : "unexpected error writing to Google Calendar",
      }));
      calendar = calendarOutcome(write);
      if (write.status === "written") {
        await sql`update time_off_requests set calendar_event_id = ${write.eventId} where id = ${data.id}`;
      }
    }
  } else if (row.calendar_event_id) {
    const removed = await removeApprovedLeave(shift.id, row.calendar_event_id);
    if (removed.ok) {
      // Gone from Google: forget the id and drop the cached copy now, so Zones
      // (cache-only) puts the officer back without waiting for a refresh.
      await sql`
        update time_off_requests set calendar_event_id = null where id = ${data.id}
      `;
      await purgeCachedEvent(shift.id, row.calendar_event_id);
    } else {
      // Keep the id: the event is still on Google, and statusForOfficer ignores
      // WatchBoard's own events, so the officer is still back on the board.
      calendar = { written: false, message: removed.message, reason: "error" };
    }
  }
  return { ok: true, startDate: row.start_date, endDate: row.end_date, calendar };
}

/** Retry writing an approved request to Google Calendar (no roster changes). */
export const retryLeaveCalendar = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object({ id: z.number().int() }))
  .handler(async ({ data, context }) => {
    await requireCap(context.userId, "approveRequests");
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    const existing = await sql<RequestRow>`
      select id, officer_id, start_date, end_date, kind, reason, status, created_at::text as created_at, calendar_event_id, calendar_label
      from time_off_requests
      where id = ${data.id}
      limit 1
    `;
    const row = existing[0];
    if (!row) throw new Error("Request not found.");
    if (row.status !== "approved") throw new Error("Only approved requests go on the calendar.");
    if (row.calendar_event_id) {
      return { calendar: { written: true, message: null, reason: null } satisfies CalendarOutcome };
    }
    const ownerShift = await sql<{ shift_id: string | null }>`
      select shift_id from officers where id = ${row.officer_id} limit 1
    `;
    const shift =
      (ownerShift[0]?.shift_id ? await loadShift(ownerShift[0].shift_id) : null) ??
      (await currentShiftFor(context.userId));
    const officers = await loadOfficers(shift.id);
    const officer = officers.find((o) => o.id === row.officer_id);
    const write = await writeApprovedLeave({
      shiftId: shift.id,
      googleCalendar: Boolean(shift.googleCalendar),
      summary: officer
            ? leaveEventSummary(officer, officers, row.kind, row.calendar_label)
            : "LEAVE",
      startDate: row.start_date,
      endDate: row.end_date,
      reason: leaveEventDescription(row.kind, row.reason),
    }).catch((e: unknown) => ({
      status: "failed" as const,
      reason: "error" as const,
      message: e instanceof Error ? e.message : "unexpected error writing to Google Calendar",
    }));
    if (write.status === "written") {
      await sql`update time_off_requests set calendar_event_id = ${write.eventId} where id = ${data.id}`;
    }
    const calendar = calendarOutcome(write);
    if (write.status === "skipped") {
      return { calendar: { ...calendar, message: write.message } };
    }
    return { calendar };
  });

export const cancelMyRequest = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object({ id: z.number().int(), actingOfficerId: z.string().min(1).optional() }))
  .handler(({ data, context }) => cancelMyRequestFor(context.userId, data));

export async function cancelMyRequestFor(userId: string, data: { id: number; actingOfficerId?: string }) {
  const context = { userId };
  {
    const { resolveActingOfficer, actingAudit } = await import("@/lib/act-as.server");
    const acting = await resolveActingOfficer(context.userId, data.actingOfficerId);
    const access = await accessFor(context.userId);
    // While acting, officer rules only: may cancel the acting officer's own pending request.
    const isSupervisor = !acting && Boolean(access.caps.approveRequests);
    const isOwner = acting ? true : Boolean(access.officerId);
    const ownOfficerId = acting ? acting.id : access.officerId;
    if (!isSupervisor && !isOwner) {
      throw new Error("Link your deputy profile before cancelling a request.");
    }
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    const existing = await sql<RequestRow>`
      select id, officer_id, start_date, end_date, kind, reason, status,
             created_at::text as created_at, calendar_event_id, calendar_label
      from time_off_requests
      where id = ${data.id}
      limit 1
    `;
    const row = existing[0];
    if (!row) throw new Error("Request not found.");
    if (!isSupervisor && row.officer_id !== ownOfficerId) {
      throw new Error("You can only cancel your own requests.");
    }
    if (row.status !== "pending") {
      throw new Error("Only pending requests can be cancelled.");
    }
    await sql`
      update time_off_requests set status = 'cancelled' where id = ${data.id}
    `;
    const cancelBase = `Cancelled pending ${row.kind} ${row.start_date}${row.end_date !== row.start_date ? ` to ${row.end_date}` : ""}`;
    const cancelAudit = await actingAudit(context.userId, acting, cancelBase);
    await recordOffAudit({
      entityType: "request",
      entityId: data.id,
      officerId: row.officer_id,
      action: "cancelled",
      actorUserId: context.userId,
      actorName: cancelAudit.actorName,
      before: { status: row.status },
      after: { status: "cancelled", ...(cancelAudit.actingAs ? { actingAs: cancelAudit.actingAs } : {}) },
      summary: cancelAudit.summary.replace("submitted by", "cancelled by"),
    });
    return { ok: true as const };
  }
}

export const callInLeave = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(
    z.object({
      officerId: z.string().min(1),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      kind: z.enum(["vacation", "sick", "training", "court", "other"]),
      reason: z.string().max(280),
      calendarLabel: z.string().max(40).optional(),
    }),
  )
  .handler(async ({ data, context }) => {
    await requireCap(context.userId, "callIn");
    if (data.endDate < data.startDate) {
      throw new Error("End date must be on or after the start date.");
    }
    const shift = await requireCurrentShift(context.userId);
    const officers = await loadOfficers(shift.id);
    const officer = officers.find((o) => o.id === data.officerId);
    if (!officer) throw new Error("Officer not found.");
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    const note = data.reason.trim() || "Called in";
    const rows = await sql<{ id: number }>`
      insert into time_off_requests (officer_id, start_date, end_date, kind, reason, status, calendar_label)
      values (${data.officerId}, ${data.startDate}, ${data.endDate}, ${data.kind}, ${note}, 'approved', ${data.calendarLabel?.trim() || null})
      returning id
    `;
    const id = Number(rows[0]?.id);
    await recordOffAudit({
      entityType: "request",
      entityId: id,
      officerId: data.officerId,
      shiftId: shift.id,
      action: "created",
      actorUserId: context.userId,
      after: { status: "approved", kind: data.kind, startDate: data.startDate, endDate: data.endDate, callIn: true },
      summary: `Called in ${data.kind} ${data.startDate}${data.endDate !== data.startDate ? ` to ${data.endDate}` : ""}`,
    });
    await sql`
      delete from zone_assignments
      where officer_id = ${data.officerId}
        and date >= ${data.startDate}
        and date <= ${data.endDate}
    `;
    const write = await writeApprovedLeave({
      shiftId: shift.id,
      googleCalendar: Boolean(shift.googleCalendar),
      summary: leaveEventSummary(officer, officers, data.kind, data.calendarLabel),
      startDate: data.startDate,
      endDate: data.endDate,
      reason: leaveEventDescription(data.kind, note),
    }).catch((e: unknown) => ({
      status: "failed" as const,
      reason: "error" as const,
      message: e instanceof Error ? e.message : "unexpected error writing to Google Calendar",
    }));
    if (write.status === "written") {
      await sql`update time_off_requests set calendar_event_id = ${write.eventId} where id = ${id}`;
    }
    return { id, calendar: calendarOutcome(write) };
  });

export const toggleRdo = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(
    z.object({
      officerId: z.string().min(1),
      weekday: z.number().int().min(0).max(6),
    }),
  )
  .handler(async ({ data, context }) => {
    await requireCap(context.userId, "manageRoster");
    const shift = await requireCurrentShift(context.userId);
    const officers = await loadOfficers(shift.id);
    const officer = officers.find((o) => o.id === data.officerId);
    if (!officer) throw new Error("Officer not found.");
    const next = officer.rdoDays.includes(data.weekday)
      ? officer.rdoDays.filter((d) => d !== data.weekday)
      : [...officer.rdoDays, data.weekday];
    const who = officer.name;
    try {
      const { getSql } = await import("@/lib/db");
      const sql = await getSql();
      await sql`
        update officers set rdo_days = ${serializeRdoDays(next)} where id = ${data.officerId}
      `;
      return { rdoDays: next };
    } catch (err) {
      console.error("[roster] rdo failed", err instanceof Error ? err.message.slice(0, 200) : String(err));
      throw rosterError("rdo", err, who);
    }
  });

export const setRdoDays = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(
    z.object({
      officerId: z.string().min(1),
      rdoDays: z.array(z.number().int().min(0).max(6)).max(7),
    }),
  )
  .handler(async ({ data, context }) => {
    await requireCap(context.userId, "manageRoster");
    const shift = await requireCurrentShift(context.userId);
    const officers = await loadOfficers(shift.id);
    if (!officers.some((o) => o.id === data.officerId)) {
      throw new Error("Officer not found.");
    }
    const who = await officerNameFor(data.officerId);
    try {
      const { getSql } = await import("@/lib/db");
      const sql = await getSql();
      await sql`
        update officers set rdo_days = ${serializeRdoDays(data.rdoDays)} where id = ${data.officerId}
      `;
      return { rdoDays: data.rdoDays };
    } catch (err) {
      console.error("[roster] rdo failed", err instanceof Error ? err.message.slice(0, 200) : String(err));
      throw rosterError("rdo", err, who);
    }
  });

const officerInput = z.object({
  name: z.string().min(2).max(80),
  unit: z.string().min(1).max(8),
  role: z.enum(["lt", "sgt", "cpl", "fto", "deputy"]),
  hireDate: z.string(),
  tmt: z.boolean(),
  radioNum: z.number().int().min(0).max(9999).nullable(),
  rdoDays: z.array(z.number().int().min(0).max(6)).max(7),
  defaultZone: z.string().max(24).nullable(),
});

async function officerNameFor(id: string): Promise<string | null> {
  try {
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    const rows = await sql<{ name: string }>`select name from officers where id = ${id}`;
    return rows[0]?.name ?? null;
  } catch {
    return null;
  }
}

export function slugOfficerId(name: string, unit: string, taken: Set<string>): string {
  const last = name
    .replace(/[.,]/g, " ")
    .trim()
    .split(/\s+/)
    .pop()
    ?.toLowerCase()
    .replace(/[^a-z0-9]/g, "") ?? "officer";
  const base = last || "officer";
  if (!taken.has(base)) return base;
  const withUnit = `${base}-${unit.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
  if (!taken.has(withUnit)) return withUnit;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

function displayOfficerName(name: string): string {
  return name.trim().replace(/\s+/g, " ").toUpperCase();
}

function rankSortFor(unit: string): number {
  const n = Number(unit);
  return Number.isFinite(n) ? n : 900;
}

export const createOfficer = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(officerInput)
  .handler(async ({ data, context }) => {
    await requireCap(context.userId, "manageRoster");
    const shift = await requireCurrentShift(context.userId);
    const officers = await loadOfficers(shift.id);
    const unit = data.unit.trim();
    if (officers.some((o) => o.unit === unit)) {
      throw new Error(`Unit ${unit} is already on the roster.`);
    }
    const name = displayOfficerName(data.name);
    const lastName = deriveLastName(name);
    const hireDate = data.hireDate && /^\d{4}-\d{2}-\d{2}$/.test(data.hireDate) ? data.hireDate : null;
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    // Ids are unique across ALL shifts, not just this one.
    return insertOfficerWithFreeId(sql, {
      name,
      unit,
      lastName,
      role: data.role,
      hireDate,
      tmt: data.tmt,
      radioNum: data.radioNum,
      rdoDays: serializeRdoDays(data.rdoDays),
      defaultZone: data.defaultZone,
      shiftId: shift.id,
    });
  });

type NewOfficerRow = {
  name: string;
  unit: string;
  lastName: string;
  role: string;
  hireDate: string | null;
  tmt: boolean;
  radioNum: number | null;
  rdoDays: string;
  defaultZone: string | null;
  shiftId: string;
};

type SqlTag = {
  <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]>;
};

/**
 * Insert a new officer with an id no other officer uses on ANY shift (the id is
 * the primary key of the whole officers table). If a concurrent add takes the
 * id first, the unique violation is caught and the next suffix is tried.
 */
export async function insertOfficerWithFreeId(sql: SqlTag, row: NewOfficerRow): Promise<{ id: string }> {
  let taken: Set<string>;
  try {
    taken = new Set((await sql<{ id: string }>`select id from officers`).map((o) => o.id));
  } catch (err) {
    console.error("[roster] add officer failed", err instanceof Error ? err.message.slice(0, 200) : String(err));
    throw rosterError("add", err, row.name);
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const id = slugOfficerId(row.name, row.unit, taken);
    try {
      await sql`
        insert into officers (id, name, unit, rank_sort, role, hire_date, tmt, radio_num, rdo_days, default_zone, last_name, shift_id)
        values (
          ${id},
          ${row.name},
          ${row.unit},
          ${rankSortFor(row.unit)},
          ${row.role},
          ${row.hireDate},
          ${row.tmt},
          ${row.radioNum},
          ${row.rdoDays},
          ${row.defaultZone},
          ${row.lastName},
          ${row.shiftId}
        )
      `;
      return { id };
    } catch (err) {
      if (!isUniqueViolation(err)) {
        console.error("[roster] add officer failed", err instanceof Error ? err.message.slice(0, 200) : String(err));
        throw rosterError("add", err, row.name);
      }
      taken.add(id);
    }
  }
  throw new Error(`Couldn't add ${row.name}: that ID is already used, try again`);
}

export const updateOfficer = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(officerInput.extend({ id: z.string().min(1) }))
  .handler(async ({ data, context }) => {
    await requireCap(context.userId, "manageRoster");
    const shift = await requireCurrentShift(context.userId);
    const officers = await loadOfficers(shift.id);
    const current = officers.find((o) => o.id === data.id);
    if (!current) throw new Error("Officer not found.");
    const unit = data.unit.trim();
    if (officers.some((o) => o.unit === unit && o.id !== data.id)) {
      throw new Error(`Unit ${unit} is already on the roster.`);
    }
    const name = displayOfficerName(data.name);
    const lastName = deriveLastName(name);
    const hireDate = data.hireDate && /^\d{4}-\d{2}-\d{2}$/.test(data.hireDate) ? data.hireDate : null;
    const who = name;
    try {
      const { getSql } = await import("@/lib/db");
      const sql = await getSql();
      await sql`
        update officers
        set
          name = ${name},
          unit = ${unit},
          rank_sort = ${rankSortFor(unit)},
          role = ${data.role},
          hire_date = ${hireDate},
          tmt = ${data.tmt},
          radio_num = ${data.radioNum},
          rdo_days = ${serializeRdoDays(data.rdoDays)},
          default_zone = ${data.defaultZone},
          last_name = ${lastName}
        where id = ${data.id}
      `;
      return { ok: true };
    } catch (err) {
      console.error("[roster] update failed", err instanceof Error ? err.message.slice(0, 200) : String(err));
      throw rosterError("update", err, who);
    }
  });

export const deleteOfficer = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object({ id: z.string().min(1) }))
  .handler(async ({ data, context }) => {
    await requireCap(context.userId, "manageRoster");
    const who = await officerNameFor(data.id);
    try {
      const { getSql } = await import("@/lib/db");
      const sql = await getSql();
      await sql`delete from zone_assignments where officer_id = ${data.id}`;
      // Audit what goes with the officer (recorded before the rows disappear).
      const gone = await sql<{ id: number; kind: string; start_date: string; end_date: string; status: string }>`
        select id, kind, start_date, end_date, status from time_off_requests where officer_id = ${data.id}
      `;
      for (const r of gone) {
        await recordOffAudit({
          entityType: "request",
          entityId: r.id,
          officerId: data.id,
          action: "removed",
          actorUserId: context.userId,
          before: { status: r.status, kind: r.kind, startDate: r.start_date, endDate: r.end_date },
          summary: `Removed with the officer's roster entry (${r.kind} ${r.start_date})`,
        });
      }
      const goneOverrides = await sql<{ id: number; officer_id: string; date: string; status: string; kind: string }>`
        select id, officer_id, date, status, kind from duty_overrides
        where officer_id = ${data.id}
           or swap_group in (select swap_group from duty_overrides where officer_id = ${data.id} and swap_group is not null)
      `.catch((err: unknown) => {
        if (!isMissingTable(err)) throw err;
        return [] as Array<{ id: number; officer_id: string; date: string; status: string; kind: string }>;
      });
      for (const o of goneOverrides) {
        await recordOffAudit({
          entityType: "override",
          entityId: o.id,
          officerId: o.officer_id,
          action: "removed",
          actorUserId: context.userId,
          before: { date: o.date, status: o.status, kind: o.kind },
          summary: `Removed with a deleted roster entry (${o.kind} ${o.status} ${o.date})`,
        });
      }
      await sql`delete from time_off_requests where officer_id = ${data.id}`;
      // Their overtime entries and both sides of any swap they were in.
      await sql`
        delete from duty_overrides
        where officer_id = ${data.id}
           or swap_group in (select swap_group from duty_overrides where officer_id = ${data.id} and swap_group is not null)
      `.catch((err: unknown) => {
        if (!isMissingTable(err)) throw err;
      });
      await sql`delete from officers where id = ${data.id}`;
      return { ok: true };
    } catch (err) {
      console.error("[roster] remove failed", err instanceof Error ? err.message.slice(0, 200) : String(err));
      throw rosterError("remove", err, who);
    }
  });

export const getSchedule = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object({ weekStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }))
  .handler(async ({ data, context }) => {
    await requireCap(context.userId, "viewBoard");
    const shift = await currentShiftFor(context.userId);
    const weekStart = startOfWeek(data.weekStart);
    const weekEnd = addDays(weekStart, 6);
    const [officers, requests, rawOverrides] = await Promise.all([
      loadOfficers(shift.id),
      loadRequests(shift.id),
      loadOverrides(shift.id, weekStart, weekEnd),
    ]);
    const access = await accessFor(context.userId);
    // Reasons on overtime / swaps are for the people who enter them.
    const overrides = access.caps.overtimeSwaps
      ? rawOverrides
      : rawOverrides.map((o) => ({ ...o, reason: "" }));
    const fullCalendar = await fetchCalendar(officers, weekStart, weekEnd, shift, access.caps.editWatch);
    // Schedule editors need calendar leave for coverage; others need calendar access.
    const calendar =
      access.caps.viewCalendar || access.caps.manageRoster
        ? fullCalendar
        : { ...fullCalendar, events: [] };
    const { loadAgency } = await import("@/lib/agencies");
    const agency = shift.agencyId ? await loadAgency(shift.agencyId) : null;
    return {
      weekStart,
      officers,
      requests: await withAuditStamps(access, shift.id, "request", hideOthersReasons(requests, access)),
      overrides: await withAuditStamps(access, shift.id, "override", overrides),
      calendar,
      effectiveDate: shift.effectiveDate,
      minWorking: shift.minWorking,
      shift,
      agency,
      canSetRosterSort: await rosterSortAllowed(context.userId, shift),
    };
  });

export const setMinWorking = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object({ min: z.number().int().min(1).max(30) }))
  .handler(async ({ data, context }) => {
    await requireCap(context.userId, "manageRoster");
    const shift = await requireCurrentShift(context.userId);
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    await sql`
      update shifts set min_working = ${data.min} where id = ${shift.id}
    `;
    return { min: data.min };
  });

export const getCalendarMonth = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(
    z.object({
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }),
  )
  .handler(async ({ data, context }) => {
    const access = await requireCap(context.userId, "viewCalendar");
    const shift = await currentShiftFor(context.userId);
    const [officers, allRequests, rawOverrides] = await Promise.all([
      loadOfficers(shift.id),
      loadRequests(shift.id),
      loadOverrides(shift.id, data.from, data.to),
    ]);
    const overrides = rawOverrides.map((o) => ({ ...o, reason: "" }));
    const requests = access.caps.approveRequests
      ? allRequests
      : hideOthersReasons(
          allRequests.filter((r) => r.status === "approved"),
          access,
        );
    const calendar = await fetchCalendar(officers, data.from, data.to, shift, access.caps.editWatch);
    return {
      officers,
      requests: await withAuditStamps(access, shift.id, "request", requests),
      calendar,
      overrides: await withAuditStamps(access, shift.id, "override", overrides),
    };
  });

export const getCalendarFeed = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const access = await requireCap(context.userId, "viewCalendar");
    const shift = await currentShiftFor(context.userId);
    const url = shift.calendarFeedUrl;
    let googleCalendarId = "primary";
    if (access.caps.editWatch) {
      const { getSql } = await import("@/lib/db");
      const sql = await getSql();
      const rows = await sql<{ google_calendar_id: string | null }>`
        select google_calendar_id from shifts where id = ${shift.id}
      `;
      googleCalendarId = rows[0]?.google_calendar_id || "primary";
    }
    return {
      url: access.caps.editWatch ? url : "",
      connected: Boolean(url) || Boolean(shift.googleCalendar),
      ics: Boolean(url),
      google: Boolean(shift.googleCalendar),
      googleCalendarId: access.caps.editWatch ? googleCalendarId : "",
      canConnect: access.caps.editWatch,
    };
  });

export const setCalendarFeed = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object({ url: z.string().max(2000) }))
  .handler(async ({ data, context }) => {
    await requireCap(context.userId, "editWatch");
    const shift = await requireCurrentShift(context.userId);
    const raw = data.url.trim();
    const url = raw ? normalizeFeedUrl(raw) : "";
    if (url) {
      const probe = await fetch(url, {
        headers: { Accept: "text/calendar, text/plain, */*" },
        redirect: "follow",
        signal: AbortSignal.timeout(8000),
      });
      if (!probe.ok) {
        throw new Error(`Could not read that feed (${probe.status}). Check the secret iCal link.`);
      }
    }
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    await sql`
      update shifts set calendar_feed_url = ${url} where id = ${shift.id}
    `;
    return { url };
  });

export const connectGoogleCalendar = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    await requireCap(context.userId, "editWatch");
    const shift = await requireCurrentShift(context.userId);
    return connectShiftGoogle(shift.id, context.userId);
  });

export const setGoogleCalendarId = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object({ calendarId: z.string().max(2000) }))
  .handler(async ({ data, context }) => {
    await requireCap(context.userId, "editWatch");
    const shift = await requireCurrentShift(context.userId);
    return selectShiftGoogleCalendar(shift.id, data.calendarId);
  });

export const disconnectGoogleCalendar = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    await requireCap(context.userId, "editWatch");
    const shift = await requireCurrentShift(context.userId);
    await disconnectShiftGoogle(shift.id);
    return { connected: false };
  });

// Shared with overrides-fns.ts (Overtime & swaps) without changing these declarations.
export { loadOfficers as loadShiftOfficers, loadRequests as loadShiftRequests };

/**
 * Return to duty: end an approved leave early. Leave now ends the day before
 * `returnDate`; if that is on/before the first day, the leave is cancelled.
 * Google: shorten (PATCH) or delete the event; the cached copy is dropped at
 * once so Zones shows the officer without a Google round trip.
 */
export async function returnToDutyFor(userId: string, data: { id: number; returnDate: string }) {
  const access = await requireCap(userId, "approveRequests");
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  const rows = await sql<RequestRow>`
    select id, officer_id, start_date, end_date, kind, reason, status, created_at::text as created_at, calendar_event_id, calendar_label
    from time_off_requests where id = ${data.id} limit 1
  `;
  const row = rows[0];
  if (!row) throw new Error("Request not found.");
  const block = decisionBlock({
    caps: access.caps,
    officer: await officerPlacement(row.officer_id),
    actorAgencyId: access.agencyId,
    actorShiftId: (await activeShiftIdFor(userId)) || null,
  });
  if (block) throw new Error(block);
  if (row.status !== "approved") throw new Error("Only approved leave can be ended early.");
  if (data.returnDate > row.end_date) {
    throw new Error("That leave already ends before the return date.");
  }
  const ownerShift = await sql<{ shift_id: string | null }>`
    select shift_id from officers where id = ${row.officer_id} limit 1
  `;
  const shiftId = ownerShift[0]?.shift_id ?? (await requireCurrentShift(userId)).id;
  const removeAll = data.returnDate <= row.start_date;
  const newEnd = addDays(data.returnDate, -1);
  let message: string | null = null;
  await recordOffAudit({
    entityType: "request",
    entityId: data.id,
    officerId: row.officer_id,
    shiftId,
    action: "ended_early",
    actorUserId: userId,
    before: { status: row.status, endDate: row.end_date },
    after: removeAll ? { status: "cancelled" } : { status: row.status, endDate: newEnd },
    summary: removeAll
      ? `Return to duty ${data.returnDate}: ${row.kind} leave removed`
      : `Return to duty ${data.returnDate}: ${row.kind} now ends ${newEnd} (was ${row.end_date})`,
  });
  if (removeAll) {
    await sql`
      update time_off_requests
      set status = 'cancelled', decided_by = ${userId}, decided_at = now()
      where id = ${data.id}
    `;
    if (row.calendar_event_id) {
      const removed = await removeApprovedLeave(shiftId, row.calendar_event_id);
      if (removed.ok) {
        await sql`update time_off_requests set calendar_event_id = null where id = ${data.id}`;
        await purgeCachedEvent(shiftId, row.calendar_event_id);
      } else {
        message = removed.message;
      }
    }
  } else {
    await sql`
      update time_off_requests
      set end_date = ${newEnd}, decided_by = ${userId}, decided_at = now()
      where id = ${data.id}
    `;
    if (row.calendar_event_id) {
      const res = await shortenApprovedLeave(shiftId, row.calendar_event_id, newEnd);
      if (!res.ok && "gone" in res) {
        await sql`update time_off_requests set calendar_event_id = null where id = ${data.id}`;
      } else if (!res.ok) {
        message = res.message;
      }
      // The request row is the truth for WatchBoard's own events either way.
      await purgeCachedEvent(shiftId, row.calendar_event_id);
    }
  }
  return {
    ok: true as const,
    removed: removeAll,
    endDate: removeAll ? null : newEnd,
    calendar: { message },
  };
}

export const returnToDuty = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object({ id: z.number().int().positive(), returnDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }))
  .handler(({ data, context }) => returnToDutyFor(context.userId, data));

async function rosterSortAllowed(userId: string, shift: { id: string; agencyId?: string }) {
  const { rosterSortActor } = await import("@/lib/roster-sort.server");
  const { canSetRosterSort } = await import("@/lib/roster-sort");
  if (!shift.id) return false;
  return canSetRosterSort(await rosterSortActor(userId), { id: shift.id, agencyId: shift.agencyId ?? null });
}

export const ROSTER_SORT_DENIED = "Only the shift commander can change the roster sort.";

/** Commander sets the shift's roster order. Server checks who and the allowlist. */
export async function setRosterSortFor(userId: string, data: { sort: unknown }) {
  const { isRosterSortChoice, canSetRosterSort } = await import("@/lib/roster-sort");
  const { rosterSortActor } = await import("@/lib/roster-sort.server");
  const shift = await requireCurrentShift(userId);
  const actor = await rosterSortActor(userId);
  if (!canSetRosterSort(actor, { id: shift.id, agencyId: shift.agencyId ?? null })) {
    throw new Error(ROSTER_SORT_DENIED);
  }
  if (!isRosterSortChoice(data.sort)) {
    throw new Error("Pick Seniority or Unit number.");
  }
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  await sql`update shifts set roster_sort = ${data.sort} where id = ${shift.id}`;
  return { sort: data.sort, shiftId: shift.id };
}

export const setRosterSort = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: { sort: string }) => input)
  .handler(({ data, context }) => setRosterSortFor(context.userId, data ?? { sort: undefined }));
