/** Server-only checks for owner "Act as officer". */
import { ACT_AS_DENIED, ACT_AS_GONE, ACT_AS_OTHER, actingLabel, canActAsOfficer } from "./act-as";

export type ActingOfficer = { id: string; name: string; shiftId: string };

/**
 * Validate an acting-officer id sent by the client. Returns null when none was
 * sent. Throws unless the caller is the owner and the officer exists on the
 * shift the owner is viewing (active_shift_id).
 */
export async function resolveActingOfficer(
  userId: string,
  actingOfficerId: string | null | undefined,
): Promise<ActingOfficer | null> {
  const id = (actingOfficerId ?? "").trim();
  if (!id) return null;
  const { accessFor } = await import("@/lib/staff");
  const access = await accessFor(userId);
  if (!canActAsOfficer(access)) throw new Error(ACT_AS_DENIED);
  const { currentShiftFor } = await import("@/lib/shifts");
  const shift = await currentShiftFor(userId);
  if (!shift.id) throw new Error(ACT_AS_GONE);
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  const rows = await sql<{ id: string; name: string; shift_id: string | null }>`
    select id, name, shift_id from officers where id = ${id} limit 1
  `;
  const row = rows[0];
  if (!row || row.shift_id !== shift.id) throw new Error(ACT_AS_GONE);
  return { id: row.id, name: row.name, shiftId: shift.id };
}

/** While acting, requests may only be for the acting officer. */
export function actingRequestBlock(acting: ActingOfficer | null, officerId: string): string | null {
  return acting && acting.id !== officerId ? ACT_AS_OTHER : null;
}

type Sql = Awaited<ReturnType<typeof import("@/lib/db").getSql>>;

/**
 * Audit fields for a row written while acting: the real actor's user id stays
 * in actor_user_id; actor_name becomes "<actor> (acting as <officer>)".
 */
export async function actingAudit(
  userId: string,
  acting: ActingOfficer | null,
  summary: string,
): Promise<{ actorName?: string; summary: string; actingAs?: { officerId: string; officerName: string } }> {
  if (!acting) return { summary };
  const { getSql } = await import("@/lib/db");
  const sql: Sql = await getSql();
  const rows = await sql<{ name: string | null }>`select name from staff_accounts where user_id = ${userId} limit 1`;
  const actor = (rows[0]?.name ?? "").trim() || "Owner";
  const label = actingLabel(actor, acting.name);
  return {
    actorName: label,
    summary: `${summary} — submitted by ${label}`,
    actingAs: { officerId: acting.id, officerName: acting.name },
  };
}
