import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { setRosterSort } from "@/lib/fns";
import { ROSTER_SORT_CHOICES, rosterSortLabel, type RosterSort } from "@/lib/roster-sort";

/**
 * Commander-only: pick the shift's roster order. Saves on change; on error the
 * select goes back to the saved value, and the schedule / zones are re-read.
 */
export function RosterSortControl({ shiftId, value }: { shiftId: string; value: RosterSort }) {
  const queryClient = useQueryClient();
  const [shown, setShown] = useState<RosterSort>(value);
  useEffect(() => setShown(value), [value, shiftId]);

  const save = useMutation({
    mutationFn: (sort: RosterSort) => setRosterSort({ data: { sort } }),
    onMutate: (sort) => setShown(sort),
    onError: (err) => {
      setShown(value);
      toast.error(err instanceof Error ? err.message : "Couldn't save the roster sort. Please try again.");
    },
    onSuccess: () => toast.success("Roster sort saved for this shift"),
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["schedule"] }),
        queryClient.invalidateQueries({ queryKey: ["watch"] }),
        queryClient.invalidateQueries({ queryKey: ["calendar"] }),
      ]);
    },
  });

  return (
    <div className="flex items-center gap-3 border-b border-border px-4 py-2">
      <label htmlFor="roster-sort" className="text-micro uppercase tracking-wide text-muted">
        Roster sort
      </label>
      <select
        id="roster-sort"
        className="h-8 rounded-md border border-border-strong bg-background px-2 text-sm text-foreground disabled:opacity-50"
        value={shown}
        disabled={save.isPending}
        onChange={(e) => {
          const next = e.target.value as RosterSort;
          if (next !== shown) save.mutate(next);
        }}
      >
        {ROSTER_SORT_CHOICES.map((s) => (
          <option key={s} value={s}>
            {rosterSortLabel(s)}
          </option>
        ))}
      </select>
    </div>
  );
}
