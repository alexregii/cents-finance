import {t} from "../../shared/i18n/catalog";
import {useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore} from "react";
import {errorMessage} from "../../shared/lib/errors";
import {bootstrapApi, cachedBootstrap} from "../bootstrapApi";
import {bankingApi} from "../../shared/api/banking";
import {ApiError, dataLifetime, hasPendingInvalidations, sessionLifetime, setCsrfToken} from "../../shared/api/client";
import type {BootstrapPayload, OptionsPayload} from "../../shared/model/bootstrap";
export type AppBootstrapController = ReturnType<typeof useAppBootstrap>;

const REVALIDATE_COOLDOWN_MS = 30_000;
const AUTO_SYNC_STALE_MS = 3 * 60 * 60 * 1000;
const AUTO_SYNC_CHECK_COOLDOWN_MS = 10 * 60 * 1000;
const AUTO_SYNC_REFRESH_DELAY_MS = 6_000;

function hasStaleBankConnection(bootstrap: BootstrapPayload | null): boolean {
  if (!bootstrap?.connections?.length) return false;
  const now = Date.now();
  return bootstrap.connections.some((connection) => {
    if (!connection.can_sync || connection.sync_status === "syncing") return false;
    if (!connection.last_synced_at) return true;
    const syncedAt = Date.parse(connection.last_synced_at);
    return Number.isFinite(syncedAt) && now - syncedAt >= AUTO_SYNC_STALE_MS;
  });
}

type Read<T> = {
  signal: AbortSignal;
  lifetime: AbortSignal;
  cancel: () => void;
  pending?: Promise<T>;
};

function beginRead<T>(): Read<T> {
  const controller = new AbortController();
  const {signal} = controller;
  const cancel = () => controller.abort();
  sessionLifetime().addEventListener("abort", cancel, {once: true, signal});
  return {signal, lifetime: dataLifetime(), cancel};
}

function isCurrent<T>(read?: Read<T>): read is Read<T> {
  return !!read && !read.signal.aborted && !read.lifetime.aborted;
}

// This instance belongs to one app mount. Only the snapshot stores successful data.
function createBootstrapReads(reportError: (message: string) => void) {
  let boot: Read<void> | undefined;
  let options: Read<OptionsPayload> | undefined;
  let lastLoadedAt = 0;
  const cached = cachedBootstrap();
  let snapshot: {bootstrap: BootstrapPayload | null; options: OptionsPayload | null; validatingCache: boolean} = {
    bootstrap: cached, options: null, validatingCache: !!cached,
  };
  const listeners = new Set<() => void>();
  const publish = (next: typeof snapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };

  function ensureOptions(refresh = false): Promise<OptionsPayload> {
    if (!listeners.size) return Promise.reject(new DOMException("Vista cerrada.", "AbortError"));
    if (!refresh && isCurrent(options)) {
      if (options.pending) return options.pending;
      if (snapshot.options) return Promise.resolve(snapshot.options);
    }
    options?.cancel();
    const current = beginRead<OptionsPayload>();
    options = current;
    const {signal} = current;
    current.pending = bootstrapApi.options({signal, track: current, cache: refresh ? "no-cache" : undefined}).then(({value, lifetime}) => {
      signal.throwIfAborted();
      if (lifetime.aborted) return ensureOptions();
      current.lifetime = lifetime;
      publish({...snapshot, options: value});
      return value;
    }, (reason) => {
      signal.throwIfAborted();
      current.cancel();
      if (reason instanceof ApiError && reason.status === 403) publish({...snapshot, options: null});
      throw reason;
    }).finally(() => { current.pending = undefined; });
    return current.pending;
  }

  function reload(onStart?: () => void) {
    if (!listeners.size) return Promise.resolve();
    if (isCurrent(boot) && boot.pending) return boot.pending;
    boot?.cancel();
    const current = beginRead<void>();
    boot = current;
    onStart?.();
    const load = async () => {
      while (!current.signal.aborted) {
        const {value, lifetime} = await bootstrapApi.bootstrap(current.signal, current);
        if (lifetime.aborted) continue;
        current.lifetime = lifetime;
        lastLoadedAt = Date.now();
        if (!current.signal.aborted) publish({...snapshot, bootstrap: value, validatingCache: false});
        return;
      }
    };
    const bootstrap = load().catch((reason) => {
      if (!current.signal.aborted && reason instanceof ApiError && reason.status === 403) {
        options?.cancel();
        reportError(reason.message);
        publish({bootstrap: null, options: null, validatingCache: false});
      } else if (!current.signal.aborted && snapshot.validatingCache) {
        publish({...snapshot, validatingCache: false});
      }
      throw reason;
    });
    // The resources renew independently. A failed bootstrap must never leave
    // the first Movements visit waiting for a replacement that won't start.
    const renewal = options && Promise.resolve().then(() => !current.signal.aborted ? ensureOptions(true) : undefined);
    current.pending = Promise.all([bootstrap, renewal]).then(() => {}, (reason) => {
      if (!current.signal.aborted) throw reason;
    }).finally(() => { current.pending = undefined; });
    return current.pending;
  }

  return {
    reload, ensureOptions,
    canRevalidate: (force = false) =>
      !hasPendingInvalidations()
      && navigator.onLine !== false
      && (force || (Boolean(snapshot.bootstrap) && Date.now() - lastLoadedAt >= REVALIDATE_COOLDOWN_MS)),
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          boot?.cancel();
          options?.cancel();
          options = undefined;
        }
      };
    },
  };
}

export function useAppBootstrap(onReloadStart?: () => void) {
  const [error, setError] = useState("");
  const [reads] = useState(() => createBootstrapReads(setError));
  const {bootstrap, options, validatingCache} = useSyncExternalStore(reads.subscribe, reads.snapshot);
  const clearError = useCallback(() => setError(""), []);
  const reload = useCallback(() => reads.reload(onReloadStart), [reads, onReloadStart]);

  useLayoutEffect(() => {
    if (bootstrap) setCsrfToken(bootstrap.csrf_token);
  }, [bootstrap]);

  const load = useEffectEvent(() => {
    reload().catch((reason) => setError(errorMessage(reason, t("app.loadErrorDetail"))));
  });
  useEffect(() => { load(); }, []);

  const revalidate = useEffectEvent((force = false) => {
    if (!reads.canRevalidate(force)) return;
    reload().catch(() => {});
  });
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible") revalidate();
    };
    const onOnline = () => revalidate(true);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  const lastAutoSyncCheck = useRef(0);
  const autoSyncTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    if (autoSyncTimer.current !== undefined) window.clearTimeout(autoSyncTimer.current);
  }, []);

  const maybeAutoSync = useEffectEvent(() => {
    if (validatingCache || navigator.onLine === false || !hasStaleBankConnection(bootstrap)) return;
    const now = Date.now();
    if (now - lastAutoSyncCheck.current < AUTO_SYNC_CHECK_COOLDOWN_MS) return;
    lastAutoSyncCheck.current = now;
    void bankingApi.autoSyncBanks().then((res) => {
      if (!res?.started) return;
      if (autoSyncTimer.current !== undefined) window.clearTimeout(autoSyncTimer.current);
      autoSyncTimer.current = window.setTimeout(() => {
        autoSyncTimer.current = undefined;
        reload().catch(() => {});
      }, AUTO_SYNC_REFRESH_DELAY_MS);
    }).catch(() => {});
  });
  useEffect(() => { maybeAutoSync(); }, [bootstrap, validatingCache]);

  return {bootstrap, options, validatingCache, loading: !bootstrap, error, reload, ensureOptions: reads.ensureOptions, clearError, reportError: setError};
}
