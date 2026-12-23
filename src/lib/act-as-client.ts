import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ACT_AS_KEY } from "@/lib/act-as";

function read(): string | null {
  try {
    return window.localStorage.getItem(ACT_AS_KEY) || null;
  } catch {
    return null;
  }
}

function write(id: string | null) {
  try {
    if (id) window.localStorage.setItem(ACT_AS_KEY, id);
    else window.localStorage.removeItem(ACT_AS_KEY);
  } catch {
    /* storage blocked: acting just won't persist */
  }
  window.dispatchEvent(new Event("watchboard:act-as"));
}

/** Clear the acting-officer selection (used on Stop and on sign-out). */
export function clearActAs() {
  if (typeof window === "undefined") return;
  write(null);
}

/**
 * The owner's acting-officer choice (localStorage, a UI selection only).
 * Shared by the Officer page and the officer request form.
 */
export function useActAs() {
  const queryClient = useQueryClient();
  const [actingId, setActingId] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const sync = () => setActingId(read());
    sync();
    setReady(true);
    window.addEventListener("watchboard:act-as", sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("watchboard:act-as", sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["officer-portal"] }),
      queryClient.invalidateQueries({ queryKey: ["requests"] }),
    ]);

  return {
    actingId,
    ready,
    start: async (id: string) => {
      write(id);
      await refresh();
    },
    stop: async () => {
      write(null);
      await refresh();
    },
  };
}
