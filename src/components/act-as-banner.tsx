import { UserRound } from "lucide-react";

/** Plain banner while the owner is acting as an officer: "Acting as J. DENSON — Stop". */
export function ActAsBanner({ name, onStop }: { name: string; onStop: () => void }) {
  return (
    <div
      role="status"
      className="flex items-center gap-2 border-b border-primary/40 bg-primary/10 px-3 py-1.5 text-xs text-foreground"
    >
      <UserRound className="size-3.5 shrink-0 text-primary" aria-hidden />
      <span className="min-w-0 flex-1 truncate">
        Acting as <span className="font-medium">{name}</span>
      </span>
      <button
        type="button"
        onClick={onStop}
        className="min-h-[32px] shrink-0 px-2 text-xs font-medium uppercase tracking-wide text-primary"
      >
        Stop
      </button>
    </div>
  );
}
