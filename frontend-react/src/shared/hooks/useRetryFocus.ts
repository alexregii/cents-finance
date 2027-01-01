import {useEffect, useRef} from "react";

// A retry usually unmounts its button. Respect a user who moved on during the read.
export function useRetryFocus(retry: () => void, {active, loading, target}: {
  active: boolean;
  loading: boolean;
  target: string;
}) {
  const pending = useRef(false);
  useEffect(() => {
    if (!active) pending.current = false;
    if (!pending.current || loading) return;
    pending.current = false;
    if (document.activeElement !== document.body) return;
    for (const element of document.querySelectorAll<HTMLElement>(target)) {
      if (element.closest("[hidden], [inert]")) continue;
      element.focus();
      if (document.activeElement === element) break;
    }
  });
  return () => {
    pending.current = true;
    retry();
  };
}
