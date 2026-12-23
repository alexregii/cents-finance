import {useCallback, useLayoutEffect, useRef, useState} from "react";

// Keep visited rows mounted when a refresh reorders the list, including their drafts.
export function usePlanningPage<T>(items: T[], size: number, controlId: (item: T) => string) {
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set());
  const firstNew = useRef<string | null>(null);
  const visible: T[] = [];
  const next: string[] = [];
  for (const item of items) {
    const id = controlId(item);
    if (visible.length < size || visited.has(id)) visible.push(item);
    else if (next.length < size) next.push(id);
  }
  const keep = useCallback((id: string) => {
    setVisited((current) => current.has(id) ? current : new Set(current).add(id));
  }, []);

  const showMore = () => {
    firstNew.current = next[0];
    setVisited(new Set([...visited, ...next]));
  };
  useLayoutEffect(() => {
    if (!firstNew.current) return;
    document.getElementById(firstNew.current)?.focus();
    firstNew.current = null;
  }, [visited]);

  return {visible, more: next.length, showMore, keep};
}
