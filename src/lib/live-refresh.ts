import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";

/** How often an open, visible screen re-reads shared shift data. */
export const LIVE_REFRESH_MS = 20_000;

/**
 * Other people's changes (zones, off/leave, swaps, requests) used to show up
 * only after a reload or leaving and coming back to the page: nothing pushed
 * updates, and returning to the app did not refetch. Re-read the queries on
 * screen every LIVE_REFRESH_MS while the app is visible, and right away when
 * it comes back to the foreground. Skips while a save is in flight so an
 * optimistic zone is not overwritten by the older board.
 */
export function useLiveRefresh() {
  const queryClient = useQueryClient();
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      if (queryClient.isMutating() > 0) return;
      void queryClient.refetchQueries({ type: "active" });
    };
    const onWake = () => refresh();
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("focus", onWake);
    window.addEventListener("pageshow", onWake);
    window.addEventListener("online", onWake);
    const timer = window.setInterval(refresh, LIVE_REFRESH_MS);
    return () => {
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("focus", onWake);
      window.removeEventListener("pageshow", onWake);
      window.removeEventListener("online", onWake);
      window.clearInterval(timer);
    };
  }, [queryClient]);
}
