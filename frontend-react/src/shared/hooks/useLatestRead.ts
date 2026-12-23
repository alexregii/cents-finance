import {useCallback, useLayoutEffect, useState} from "react";
import {errorMessage} from "../lib/errors";

// A new intent invalidates all older callbacks, even when the key changes A → B → A.
export function useRequestScope() {
  const [scope] = useState(() => {
    let controller = new AbortController();
    const invalidate = () => {
      controller.abort();
      controller = new AbortController();
    };
    const snapshot = () => {
      const {signal} = controller;
      return () => !signal.aborted;
    };
    return {
      get signal() {return controller.signal;},
      snapshot,
      invalidate,
      begin() {
        invalidate();
        return snapshot();
      },
    };
  });
  useLayoutEffect(() => scope.invalidate, [scope]);
  return scope;
}

export async function readLatest<T>(scope: ReturnType<typeof useRequestScope>, read: (signal: AbortSignal) => Promise<T>,
  apply: (result: T) => void | Promise<void>) {
  const current = scope.begin();
  try {
    const payload = await read(scope.signal);
    if (current()) await apply(payload);
  } catch (reason) {
    if (current()) throw reason;
  }
}

export function useLatestTask(initiallyLoading = false) {
  const scope = useRequestScope();
  const [loading, setLoading] = useState(initiallyLoading);
  const cancel = useCallback(() => {
    scope.invalidate();
    setLoading(false);
  }, [scope]);

  const read = useCallback(async (work: (isCurrent: () => boolean, signal: AbortSignal) => Promise<void>) => {
    const isCurrent = scope.begin();
    setLoading(true);
    try {
      await work(isCurrent, scope.signal);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [scope]);

  return {loading, read, cancel, snapshot: scope.snapshot};
}

// The feature supplies the request and how to publish a successful result.
// Only the latest request may update either the result or the error message.
export function useLatestRead(fallback: string, initiallyLoading = false) {
  const {loading, read: run, cancel, snapshot} = useLatestTask(initiallyLoading);
  const [error, setError] = useState("");
  const read = useCallback(<T>(request: (signal: AbortSignal) => Promise<T>, publish: (result: T) => void) => {
    setError("");
    return run(async (current, signal) => {
      try {
        const result = await request(signal);
        if (current()) publish(result);
      } catch (reason) {
        if (current()) setError(errorMessage(reason, fallback));
      }
    });
  }, [fallback, run]);

  return {loading, error, setError, read, cancel, snapshot};
}
