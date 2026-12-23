/**
 * Shift-level roster sort (shifts.roster_sort). The shift's commander picks
 * "seniority" (earliest hire date first) or "unit" (lowest unit number first).
 * Unset / unknown = "seniority" (the default): earliest hire date first.
 * Pure and client-safe.
 */
import type { Officer } from "@/lib/types";

export const ROSTER_SORTS = ["seniority", "unit"] as const;
export type RosterSort = (typeof ROSTER_SORTS)[number];
/** What a commander may choose. */
export const ROSTER_SORT_CHOICES = ROSTER_SORTS;

export function parseRosterSort(value: unknown): RosterSort {
  return value === "unit" ? "unit" : "seniority";
}

export function isRosterSortChoice(value: unknown): value is RosterSort {
  return typeof value === "string" && (ROSTER_SORTS as readonly string[]).includes(value);
}

export function rosterSortLabel(sort: RosterSort): string {
  return sort === "unit" ? "Unit number" : "Seniority";
}

function unitNumber(unit: string | null | undefined): number | null {
  const t = (unit ?? "").trim();
  if (!/^\d+$/.test(t)) return null;
  return Number(t);
}

/** Numeric units ascending; blank / non-numeric units last, then text order. */
export function compareUnit(a: string | null | undefined, b: string | null | undefined): number {
  const na = unitNumber(a);
  const nb = unitNumber(b);
  if (na !== null && nb !== null && na !== nb) return na - nb;
  if (na !== null && nb === null) return -1;
  if (na === null && nb !== null) return 1;
  return (a ?? "").trim().localeCompare((b ?? "").trim());
}

function hireKey(d: string | null | undefined): string | null {
  const t = (d ?? "").trim();
  return /^\d{4}-\d{2}-\d{2}/.test(t) ? t.slice(0, 10) : null;
}

function byName(a: Officer, b: Officer): number {
  return (a.lastName || a.name).localeCompare(b.lastName || b.name) || a.name.localeCompare(b.name);
}

/** Earliest hire date first; no / invalid hire date last; ties by unit, then name. */
export function compareSeniority(a: Officer, b: Officer): number {
  const ha = hireKey(a.hireDate);
  const hb = hireKey(b.hireDate);
  if (ha && hb && ha !== hb) return ha < hb ? -1 : 1;
  if (ha && !hb) return -1;
  if (!ha && hb) return 1;
  return compareUnit(a.unit, b.unit) || byName(a, b);
}

/** Lowest unit first; ties by name. */
export function compareByUnit(a: Officer, b: Officer): number {
  return compareUnit(a.unit, b.unit) || byName(a, b);
}

/** Apply the shift's roster sort to a copy of the list. */
export function sortRosterBy<T extends Officer>(officers: T[], sort: RosterSort): T[] {
  return [...officers].sort(sort === "unit" ? compareByUnit : compareSeniority);
}

export type RosterSortActor = {
  permission: string;
  isOwner: boolean;
  agencyAdmin: boolean;
  unassigned: boolean;
  agencyId: string | null;
  /** The shift this login is working (activeShiftIdFor). */
  currentShiftId: string | null;
};

/**
 * Who may change a shift's roster sort:
 * - an admin (shift commander) or supervisor whose current shift is that shift,
 *   in the same agency;
 * - a division leader (captain / agency admin) in the same agency, on the shift
 *   they are browsing;
 * - the owner, on the shift they are browsing.
 */
export function canSetRosterSort(
  actor: RosterSortActor,
  shift: { id: string | null; agencyId: string | null },
): boolean {
  if (actor.unassigned || !shift.id || !actor.currentShiftId) return false;
  if (actor.currentShiftId !== shift.id) return false;
  if (actor.isOwner) return true;
  if (!actor.agencyId || !shift.agencyId || actor.agencyId !== shift.agencyId) return false;
  if (actor.permission === "captain" || actor.agencyAdmin) return true;
  return actor.permission === "admin" || actor.permission === "supervisor";
}
