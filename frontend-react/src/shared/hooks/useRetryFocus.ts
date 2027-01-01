import {useEffect, useRef} from "react";

// A retry usually unmounts its button. Respect a user who moved on during the read.
export function useRetryFocus(retry: () => void, {active, loading, target, pendingTarget}: {
  active: boolean;
  loading: boolean;
  target: string;
  pendingTarget?: string;
}) {
  const pending = useRef(false);
  useEffect(() => {
    if (!active) pending.current = false;
    if (!pending.current) return;
    const waiting = pendingTarget ? document.querySelector<HTMLElement>(pendingTarget) : null;
    if (loading) {
      if (document.activeElement === document.body) waiting?.focus({preventScroll: true});
      return;
    }
    pending.current = false;
    if (document.activeElement !== document.body && document.activeElement !== waiting) return;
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
