/**
 * Owner "Act as officer" (pure, client-safe).
 *
 * The owner (operator) can open the Officer screens as any officer on the
 * shift they are viewing, to demo or troubleshoot the officer side. The
 * chosen officer id is a UI selection kept in localStorage and sent with each
 * officer-screen request; the server re-checks it every time (act-as.server.ts).
 */

/** Only the owner may act as an officer. Captains are not included. */
export function canActAsOfficer(
  access: { isOwner?: boolean | null; unassigned?: boolean | null } | null | undefined,
): boolean {
  return Boolean(access?.isOwner) && !access?.unassigned;
}

export const ACT_AS_DENIED = "Only the owner can act as an officer.";
export const ACT_AS_GONE = "That officer is no longer on this shift. Pick another officer.";
export const ACT_AS_OTHER = "While acting as an officer you can only file for that officer.";

export const ACT_AS_KEY = "watchboard.actAsOfficerId";

/** "C. Keyes (acting as Denson)" style label. */
export function actingLabel(actorName: string, officerName: string): string {
  return `${actorName || "Owner"} (acting as ${officerName})`;
}
