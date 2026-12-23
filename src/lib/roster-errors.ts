/**
 * Plain messages for failed roster / RDO saves. Never shows raw database text.
 * Client-safe (no server imports).
 */

export type RosterAction = "add" | "update" | "remove" | "rdo";

export function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  return (
    e?.code === "23505" || /duplicate key value|unique constraint/i.test(String(e?.message ?? ""))
  );
}

/** Messages the server throws on purpose; safe to show as-is. */
const PLAIN = [
  /^Unit .+ is already on the roster\.$/,
  /^Officer not found\.$/,
  /^You do not have permission for that\.$/,
  /^Pick a shift under WatchBoard first\.$/,
  /^That officer is not on this shift/,
  /^Your account/,
  /awaiting assignment/i,
];

function label(name?: string | null): string {
  const n = (name ?? "").trim().toUpperCase();
  return n || "that officer";
}

export function rosterErrorMessage(
  action: RosterAction,
  err: unknown,
  name?: string | null,
): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (raw && PLAIN.some((re) => re.test(raw))) return raw;
  if (isUniqueViolation(err)) {
    return action === "add"
      ? `Couldn't add ${label(name)}: that ID is already used, try again`
      : `Couldn't save ${label(name)}: that ID is already used, try again`;
  }
  switch (action) {
    case "add":
      return `Couldn't add ${label(name)}. Please try again.`;
    case "update":
      return `Couldn't save ${label(name)}. Please try again.`;
    case "remove":
      return `Couldn't remove ${label(name)}. Please try again.`;
    case "rdo":
      return `Couldn't change RDOs for ${label(name)}. Please try again.`;
  }
}

export function rosterError(action: RosterAction, err: unknown, name?: string | null): Error {
  return new Error(rosterErrorMessage(action, err, name));
}
