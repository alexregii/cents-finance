import {useCallback, useRef, useState} from "react";

type Work<T> = () => Promise<T>;

// Acquire synchronously. Two submissions can arrive before React renders the busy state.
export function useNamedAction<Key>(idle: Key) {
  const [pending, setPending] = useState(idle);
  const busy = useRef(false);

  const run = useCallback(async <T>(key: Key, work: Work<T>) => {
    if (busy.current) return;
    busy.current = true;
    setPending(key);
    try {
      return await work();
    } finally {
      busy.current = false;
      setPending(idle);
    }
  }, [idle]);

  const isPending = useCallback(() => busy.current, []);
  return [pending, run, isPending] as const;
}

export function useAsyncAction() {
  const [pending, run, isPending] = useNamedAction<boolean>(false);
  const execute = useCallback(<T>(work: Work<T>) => run(true, work), [run]);
  return [pending, execute, isPending] as const;
}

// Independent rows may run together. An optional batch key locks the whole list.
export function useRowActions<Key>(batch?: Key) {
  const pending = useRef(new Set<Key>());
  const [ids, setPendingIds] = useState<ReadonlySet<Key>>(new Set());

  const run = useCallback(async <T>(id: Key, work: Work<T>) => {
    if (pending.current.has(id)) return;
    if (batch !== undefined && (pending.current.has(batch) || (id === batch && pending.current.size))) return;
    pending.current.add(id);
    setPendingIds(new Set(pending.current));
    try {
      return await work();
    } finally {
      pending.current.delete(id);
      setPendingIds(new Set(pending.current));
    }
  }, [batch]);

  const isPending = useCallback((id: Key) => pending.current.has(id), []);
  return [ids, run, isPending] as const;
}
