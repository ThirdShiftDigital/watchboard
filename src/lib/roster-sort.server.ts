/** Server-only helpers for the shift roster sort. */
import { parseRosterSort, type RosterSort, type RosterSortActor } from "@/lib/roster-sort";

/** Read shifts.roster_sort; missing column / shift = seniority. */
export async function loadRosterSort(shiftId: string): Promise<RosterSort> {
  if (!shiftId) return "seniority";
  try {
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    const rows = await sql<{ roster_sort: string | null }>`select roster_sort from shifts where id = ${shiftId}`;
    return parseRosterSort(rows[0]?.roster_sort);
  } catch {
    return "seniority";
  }
}

export async function rosterSortActor(userId: string): Promise<RosterSortActor> {
  const { accessFor } = await import("@/lib/staff");
  const { activeShiftIdFor } = await import("@/lib/shifts");
  const { currentAgencyIdFor } = await import("@/lib/agencies");
  const access = await accessFor(userId);
  const agencyId = access.isOwner ? (await currentAgencyIdFor(userId)) || null : access.agencyId;
  return {
    permission: access.permission,
    isOwner: access.isOwner,
    agencyAdmin: access.agencyAdmin,
    unassigned: access.unassigned,
    agencyId,
    currentShiftId: (await activeShiftIdFor(userId)) || null,
  };
}
